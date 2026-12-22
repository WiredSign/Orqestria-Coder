/**
 * "No old call broke": whether an installed CLI is still signed in, still shows every flag, feature and method
 * Orqestria relies on (CLI_CONTRACTS), and still answers one tiny real call started the way a task run is.
 * The first two cost no model call; the third is only made when they pass.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { contractMissing, SMOKE_PROMPT, type ProbeResult, type ProviderId } from '@orqestria/providers';
import { cortexAgent } from '../chat.ts';
import type { ExecutionBackend } from '../execution/backend.ts';

export interface CheckResult {
  ok: boolean;
  failed?: 'auth' | 'contract' | 'live';
  /** What the baseline showed and this version lacks. */
  missing: string[];
  /** What this version shows; empty when it could not be read. */
  snapshot: string[];
  /** Deprecation lines the CLI printed during the tiny call: logged and shown, never a failure. */
  warnings: string[];
  /** Why a part failed, when that is not a missing item: machine text, not for translation. */
  error?: string;
}

export interface CheckDeps {
  /** Version and sign-in, read with providers' probe() directly: it must not wait on the update hold it runs under. */
  probe(provider: ProviderId): Promise<ProbeResult>;
  /** contractSnapshot of the installed program; throws when a subcommand is gone or an answer cannot be read. */
  contract(provider: ProviderId, binary: string): Promise<string[]>;
  /** The adapter's small model as the CLI lists it now; null leaves the model to the CLI. */
  model(provider: ProviderId): Promise<string | null>;
  /** The execution backend without the monitor's wrapper, which would wait on the hold. */
  backend: ExecutionBackend;
  /** Where the empty folder for the tiny call is made. */
  scratchDir: string;
}

export const LIVE_TIMEOUT_MS = 180_000;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** `baseline`: what the version before showed; null compares the version with itself, so only an unreadable help fails. */
export async function checkCli(provider: ProviderId, baseline: string[] | null, deps: CheckDeps): Promise<CheckResult> {
  const fail = (failed: CheckResult['failed'], rest: Partial<CheckResult> = {}): CheckResult =>
    ({ ok: false, failed, missing: [], snapshot: [], warnings: [], ...rest });

  const probed = await deps.probe(provider);
  if (!probed.installed || !probed.binaryPath) return fail('contract', { error: probed.error ?? 'not installed' }); // i18n-ignore: machine detail
  if (probed.auth.state !== 'logged_in') return fail('auth', { error: probed.auth.state });

  let snapshot: string[];
  try {
    snapshot = await deps.contract(provider, probed.binaryPath);
  } catch (error) {
    return fail('contract', { error: message(error) });
  }
  const missing = contractMissing(baseline ?? snapshot, snapshot);
  if (missing.length) return fail('contract', { missing, snapshot });

  const scratch = await mkdtemp(join(deps.scratchDir, 'cli-check-'));
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const model = await deps.model(provider).catch(() => null);
    const expired = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, LIVE_TIMEOUT_MS);
    });
    const result = await Promise.race([
      deps.backend.run({
        agent: cortexAgent(provider), model, mode: 'read_only', cwd: scratch, prompt: SMOKE_PROMPT,
        role: 'lead', phase: 'chat', signal: controller.signal, timeoutMs: LIVE_TIMEOUT_MS, webSearch: false,
      }),
      expired,
    ]);
    // keyword-ok: CLI stderr, machine text
    const warnings = (result?.stderr ?? '').split(/\r?\n/).map((line) => line.trim()).filter((line) => /deprecat/i.test(line));
    // keyword-ok: the one word the smoke prompt asks for
    if (!result?.ok || !result.answer?.includes('OK')) {
      return fail('live', { snapshot, warnings, error: result ? (result.errorClass ?? result.failureDetail ?? 'no OK in the answer') : 'timed out' }); // i18n-ignore: machine detail
    }
    return { ok: true, missing: [], snapshot, warnings };
  } catch (error) {
    return fail('live', { snapshot, error: message(error) });
  } finally {
    clearTimeout(timer);
    controller.abort();
    await rm(scratch, { recursive: true, force: true });
  }
}
