import { antigravity } from './adapters/antigravity.ts';
import { claudeCode } from './adapters/claude.ts';
import { codex } from './adapters/codex.ts';
import { familiesOf, lightModel } from './modelFamilies.ts';
import { runProcess, whichBinary } from './process.ts';
import { parseJsonLines } from './stream.ts';
import type { ModelList, ProbeResult, ProviderAdapter, ProviderId, SmokeResult, StreamEvent } from './types.ts';

export * from './types.ts';
export * from './mcp.ts';
export * from './mcpInstall.ts';
export * from './mcpConfig.ts';
export { CLI_CONTRACTS, contractMissing, contractSnapshot } from './cliContract.ts';
export type { CliContract } from './cliContract.ts';
export { parseJsonLines, findRateLimitNodes, classifyText, compactStreamLog } from './stream.ts';
export { cmdQuote, groupAlive, parseNpmShim, processStartTime, resolveCommand, runProcess, stopGroup, whichBinary, windowsPowerShellEnv } from './process.ts';
export type { LineDriver, ResolvedCommand, RunOptions, RunResult } from './process.ts';
export { isAbsoluteAny, samePath } from './platform.ts';
export { RunClock } from './runClock.ts';
export { gitDirsOf } from './gitDirs.ts';
export { linuxSandboxBinaryName, linuxSandboxSource, shippedLinuxSandbox } from './linuxSandbox.ts';
export { claudeCode, codex, antigravity };
export { codexMcpArgs, isChatGptAuth } from './adapters/codex.ts';
export { foldEffortVariants, modelLabel, orderEfforts } from './modelOptions.ts';
export { compareVersions, familiesOf, lightModel, resolveEngineModel, resolveFamily, resolveModelSelection, resolveAutomaticModelSelection, modelRequirementsFailure } from './modelFamilies.ts';
export type { ModelIntelligenceLevel, ModelRequirements, ModelSelectionDecision, ModelSelectionFailure } from './modelFamilies.ts';
export { ANTIGRAVITY_USAGE_ARGS, codexQuotaFromSession, parseAntigravityUsage, probeQuota, readCodexQuota } from './quota.ts';

export const adapters: Record<ProviderId, ProviderAdapter> = {
  'claude-code': claudeCode,
  codex,
  antigravity,
};

export const SMOKE_PROMPT = 'Reply with exactly the word OK and nothing else.';

/** probe_installation + version + auth_probe. Never consumes model quota. */
export async function probe(adapter: ProviderAdapter, cwd: string, options: { run?: typeof runProcess } = {}): Promise<ProbeResult> {
  const binaryPath = await whichBinary(adapter.binary);
  if (!binaryPath) {
    return { provider: adapter.id, installed: false, auth: { state: 'unknown', source: 'not installed' }, error: `${adapter.binary} not found on PATH` };
  }
  const run = options.run ?? runProcess;
  const result: ProbeResult = {
    provider: adapter.id,
    installed: true,
    binaryPath,
    auth: { state: 'unknown', source: 'no auth command' },
  };
  try {
    const version = await run(binaryPath, ['--version'], { cwd, timeoutMs: 20_000 });
    const versionText = version.stdout.trim().split('\n')[0];
    if (version.exitCode === 0 && !version.timedOut && !version.cancelled && versionText) result.version = versionText;
  } catch {
    // Version discovery is independent of authentication and must not discard a valid check.
  }
  const authArgs = adapter.authArgs();
  if (authArgs) {
    const source = [adapter.binary, ...authArgs].join(' ');
    result.auth = { state: 'error', source };
    // Why a failed check failed: never the CLI's output, which may carry an account or a key. That goes
    // redacted into errorDetail, which only the runtime's log and a problem report read.
    const failed = (why: string) => { result.error = `${source}: ${why}`; };
    try {
      const auth = await run(binaryPath, authArgs, { cwd, timeoutMs: 30_000 });
      if (auth.loginMissing) result.auth = { state: 'logged_out', source };
      else if (auth.timedOut) failed('timed out after 30 s');
      else if (auth.cancelled) failed('cancelled');
      else if (auth.signal) failed(`killed by ${auth.signal}`);
      else if (auth.truncated) failed('output truncated');
      else if (auth.exitCode === null) failed('no exit code');
      else {
        // Codex writes status to stderr; a warning on stdout must not hide it. Parse streams
        // separately so diagnostic text cannot invalidate a structured status on the other one.
        const evidence = [auth.stdout, auth.stderr].map((text) => adapter.parseAuth(text, auth.exitCode))
          .filter((parsed) => parsed.state === 'logged_in' || parsed.state === 'logged_out');
        if (evidence[0] && evidence.every((parsed) => parsed.state === evidence[0]!.state)) {
          result.auth = auth.loginEndsAt && evidence[0].state === 'logged_in' ? { ...evidence[0], endsAt: new Date(auth.loginEndsAt).toISOString() } : evidence[0];
        }
        else {
          failed(`exit ${auth.exitCode}, ${evidence.length ? 'contradictory' : 'unreadable'} status (${auth.stdout.length} B stdout, ${auth.stderr.length} B stderr)`);
          // Redacted before it is cut, so a cut cannot leave half a secret that no longer looks like one.
          const said = redact(auth.stderr.trim() || auth.stdout.trim()).replace(/\s+/g, ' ').slice(-400);
          if (said) result.errorDetail = said;
        }
      }
    } catch {
      // Preserve the check error without exposing raw process errors or breaking other probes.
      failed('could not start');
    }
  }
  return result;
}

/**
 * The models the installed CLI offers, from its own listing. Falls back to the adapter's known
 * models when the CLI has no listing, is missing, fails (logged out) or times out; `reason`
 * says which. Never consumes model quota.
 */
export async function listModels(adapter: ProviderAdapter, cwd: string, options: { timeoutMs?: number; run?: typeof runProcess } = {}): Promise<ModelList> {
  const fallback = (reason: string, command?: string): ModelList => ({
    provider: adapter.id,
    models: [...adapter.knownModels],
    source: 'fallback',
    ...(command ? { command } : {}),
    reason,
    options: adapter.modelOptions([...adapter.knownModels]),
    families: familiesOf(adapter.id, adapter.knownModels),
  });
  const args = adapter.modelArgs();
  if (!args) return fallback(`${adapter.displayName} has no model listing command`);
  const binaryPath = await whichBinary(adapter.binary);
  if (!binaryPath) return fallback(`${adapter.binary} not found on PATH`);
  const command = [adapter.binary, ...args].join(' ');
  const run = await (options.run ?? runProcess)(binaryPath, args, { cwd, timeoutMs: options.timeoutMs ?? 20_000 });
  if (run.timedOut) return fallback(`${command} timed out`, command);
  if (run.exitCode !== 0) {
    const said = redact((run.stderr.trim() || run.stdout.trim()).split('\n').at(-1) ?? '').slice(0, 200);
    return fallback(`${command} exited with ${run.exitCode ?? run.signal}${said ? `: ${said}` : ''}`, command);
  }
  const models = [...new Set(adapter.parseModels(run.stdout))];
  if (!models.length) return fallback(`${command} listed no models`, command);
  return { provider: adapter.id, models, source: 'live', command, options: adapter.modelOptions(models, run.stdout), families: familiesOf(adapter.id, models) };
}

/**
 * The adapter's small model as its CLI lists it now (`lightModel`); null leaves the model to the CLI.
 * Asks the CLI for its list, which consumes no model quota.
 */
export async function cheapModelOf(adapter: ProviderAdapter, cwd: string, options: { run?: typeof runProcess } = {}): Promise<string | null> {
  return adapter.cheapModel ? lightModel(adapter.id, adapter.cheapModel, await listModels(adapter, cwd, options)) : null;
}

export interface SmokeOptions {
  cwd: string;
  timeoutMs?: number;
  prompt?: string;
  /** The `--model` value, null for the CLI's default; left out, the adapter's small model as the CLI lists it now. */
  model?: string | null;
  /** Runtime-owned process boundary; omitted by standalone CLI diagnostics. */
  run?: typeof runProcess;
  /** Called with the raw stdout/stderr so callers can keep them outside the repository. */
  onRaw?: (stdout: string, stderr: string) => void | Promise<void>;
}

/** smoke_test: one real, tool-less prompt through the CLI's non-interactive JSON interface. */
export async function smokeTest(adapter: ProviderAdapter, options: SmokeOptions): Promise<SmokeResult> {
  const prompt = options.prompt ?? SMOKE_PROMPT;
  const model = options.model !== undefined ? options.model : await cheapModelOf(adapter, options.cwd, options.run ? { run: options.run } : {});
  const args = adapter.smokeArgs(prompt, options.cwd, model);
  const observedAt = new Date().toISOString();
  const run = await (options.run ?? runProcess)(adapter.binary, args, { cwd: options.cwd, timeoutMs: options.timeoutMs ?? 180_000 });
  await options.onRaw?.(run.stdout, run.stderr);
  return summarize(adapter, args, run, parseJsonLines(run.stdout), observedAt);
}

/** Rebuilds a smoke result from saved raw output (used to refine parsers without re-running). */
export function summarizeRaw(
  adapter: ProviderAdapter,
  stdout: string,
  stderr: string,
  meta: { exitCode: number | null; durationMs: number; timedOut: boolean; observedAt: string },
): SmokeResult {
  return summarize(adapter, adapter.smokeArgs(SMOKE_PROMPT, '<cwd>', adapter.cheapModel), { ...meta, stderr }, parseJsonLines(stdout), meta.observedAt);
}

function summarize(
  adapter: ProviderAdapter,
  args: string[],
  run: { exitCode: number | null; timedOut: boolean; durationMs: number; stderr: string },
  events: StreamEvent[],
  observedAt: string,
): SmokeResult {
  const parsed = adapter.parseRun(events, observedAt);
  const answerOk = /^\W*ok\W*$/i.test(parsed.answer?.trim() ?? '');
  const ok = run.exitCode === 0 && !run.timedOut && !parsed.isError && answerOk;
  const result: SmokeResult = {
    provider: adapter.id,
    ok,
    argv: [adapter.binary, ...args],
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    durationMs: run.durationMs,
    quota: parsed.quota,
    eventTypes: [...new Set(events.map((e) => e.type))],
  };
  if (parsed.answer !== undefined) result.answer = parsed.answer;
  if (parsed.model) result.model = parsed.model;
  const modelFlag = args.indexOf('--model');
  if (modelFlag !== -1 && args[modelFlag + 1]) result.requestedModel = args[modelFlag + 1];
  if (parsed.sessionId) result.sessionId = parsed.sessionId;
  if (parsed.usage) result.usage = parsed.usage;
  if (!ok) {
    result.errorClass = run.timedOut
      ? 'timeout'
      : run.exitCode === 0 && !parsed.isError && !answerOk
        ? 'invalid_output'
        : adapter.classifyError(run.stderr, events, run.exitCode);
  }
  const tail = redact(run.stderr.trim()).slice(-600);
  if (tail) result.stderrTail = tail;
  return result;
}

/** What follows a host label of a Vercel address to the end of the host: `.vercel.app`, maybe after more labels. */
const VERCEL_HOST_END = /(?:\.[A-Za-z0-9-]{1,63})*\.vercel\.app(?![A-Za-z0-9-]|\.[A-Za-z0-9])/y;
/** A host label is at most 63 characters (RFC 1035): a longer token is never one. */
const MAX_HOST_LABEL = 63;

/** A long token that is a host label of a `*.vercel.app` address: a deployment's or an alias's name, no credential. */
function vercelHostLabel(token: string, offset: number, text: string): boolean {
  if (token.length > MAX_HOST_LABEL) return false;
  VERCEL_HOST_END.lastIndex = offset + token.length;
  return VERCEL_HOST_END.test(text);
}

/**
 * Removes credentials and e-mail addresses from text that is stored or shown (execution logs,
 * stderr tails, Sentry data). Specific formats first, then the generic long-token rule, which keeps
 * the host label of a `*.vercel.app` address (`<project>-<hash>-<scope>.vercel.app`): a publish log
 * names its deployments by it.
 */
export function redact(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '<private-key>')
    .replace(/\b(https?|git|ssh|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?|amqp):\/\/[^\s:@\/]+:[^\s@\/]+@/gi, '$1://<credentials>@')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '<jwt>')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/g, '<github-token>')
    .replace(/\bglpat-[A-Za-z0-9_-]{20,}\b/g, '<gitlab-token>')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '<aws-key>')
    .replace(/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, '<slack-token>')
    .replace(/\bsntry[su]_[A-Za-z0-9_=+/-]{20,}/g, '<sentry-token>')
    .replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, '<google-key>')
    .replace(/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, '<stripe-key>')
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, '<secret>')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/g, '$1 <token>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, (token: string, offset: number, whole: string) => (vercelHostLabel(token, offset, whole) ? token : '<token>'));
}

export { allowedProjectKey, desktopAppRefusals, isolateAgentCommand, isolatedAgentEnvironment, macAgentSandboxProfile, probeAgentIsolation, protectedAgentFilesSafe, serviceRefusal } from './isolation.ts';
export type { AgentIsolationFailure, AgentIsolationInput, AgentIsolationKind, AgentIsolationStatus, IsolatedAgentCommand } from './isolation.ts';

export { prepareProviderAuthentication, selectedProviderEnvironment } from './providerAuth.ts';
export { hostFaultCode } from './hostFault.ts';
export type { ProviderAuthentication, ProviderAuthenticationOptions } from './providerAuth.ts';

export { claudeMcpAllowedTools, codexMcpAllowedTools } from './mcpConfig.ts';
