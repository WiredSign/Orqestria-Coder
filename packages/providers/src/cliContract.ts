/**
 * What Orqestria relies on in each CLI: the flags of every command it runs, the Codex features it
 * switches and the app-server methods it speaks. A snapshot says which of these an installed version
 * shows, without any model call; an update that loses one of them can then be taken back.
 * A new flag, feature or method at a call site is declared here (test/cliContract.test.ts).
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CODEX_EXPERT_DISABLED_FEATURES, CODEX_PROMPT_ONLY_DISABLED_FEATURES } from './adapters/codex.ts';
import { CODEX_GOAL_QUIET } from './codexGoal.ts';
import { runProcess } from './process.ts';
import type { ProviderId } from './types.ts';

export interface CliContract {
  /** Flags per help invocation, e.g. { 'exec': [...], 'exec resume': [...], 'app-server': [...] }; '' is the root command. */
  flags: Record<string, readonly string[]>;
  features: readonly string[];   // codex only
  methods: readonly string[];    // codex app-server only
}

export const CLI_CONTRACTS: Record<ProviderId, CliContract> = {
  'claude-code': {
    flags: {
      '': [
        '-p', '--version', '--output-format', '--verbose', '--model', '--tools', '--allowedTools', '--permission-prompts',
        '--permission-mode', '--no-session-persistence', '--safe-mode', '--setting-sources', '--strict-mcp-config', '--mcp-config',
        '--disable-slash-commands', '--append-system-prompt-file', '--add-dir', '--settings', '--effort', '--resume',
      ],
      'auth status': ['--json'],
      'auth login': [],
      'mcp add': ['-s', '--transport', '-H', '-e'],
      'mcp list': [],
      'mcp remove': ['-s'],
    },
    features: [],
    methods: [],
  },
  codex: {
    flags: {
      '': ['--version'],
      exec: [
        '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '--model', '-c',
        '--sandbox', '-s', '--cd', '-C', '--enable', '--disable', '--image', '-i',
      ],
      // `exec resume` takes neither a sandbox nor a folder.
      'exec resume': ['--json', '--skip-git-repo-check', '--model', '-c', '--image'],
      'app-server': ['--listen', '-c', '--enable'],
      login: [],
      'login status': [],
      'debug models': [],
      'mcp add': ['--url', '--env'],
      'mcp get': ['--json'],
      'mcp list': ['--json'],
      'mcp remove': [],
    },
    // Read on use: these lists come from modules that reach index.ts again (mcp.ts takes redact there),
    // so they may not be there yet while this module loads.
    get features() { return [...CODEX_EXPERT_DISABLED_FEATURES, ...CODEX_PROMPT_ONLY_DISABLED_FEATURES, 'image_generation', 'realtime_conversation']; },
    get methods() { return [
      // The goal run (codexGoal.ts, parsed in adapters/codex.ts).
      'initialize', 'initialized', 'thread/start', 'thread/goal/set', 'thread/started', 'thread/goal/updated',
      'thread/tokenUsage/updated', 'turn/started', 'turn/completed', 'item/started', 'item/completed',
      ...CODEX_GOAL_QUIET,
      // The live voice (server liveVoice.ts).
      'account/read', 'config/read', 'thread/realtime/start', 'thread/realtime/stop', 'thread/realtime/appendText', 'thread/realtime/sdp',
      'thread/realtime/error', 'thread/realtime/closed', 'thread/realtime/transcript/delta', 'thread/realtime/transcript/done',
    ]; },
  },
  antigravity: {
    flags: {
      '': [
        '-p', '--version', '--output-format', '--mode', '--model', '--print-timeout', '--sandbox', '--add-dir',
        '--disable-slash-commands', '--settings', '--effort', '--conversation',
      ],
      models: [],
      'mcp add': ['--env', '--header'],
      'mcp list': [],
      'mcp remove': [],
    },
    features: [],
    methods: [],
  },
};

/**
 * Declared flags a CLI takes but leaves out of its help; each takes a file. Asked for with a file that
 * is not there and `-p` with no prompt, claude ends before any model call whatever it makes of the flag.
 */
const HIDDEN_FILE_FLAGS: Partial<Record<ProviderId, readonly string[]>> = { 'claude-code': ['--append-system-prompt-file'] };

/** The name each CLI gives itself on its usage line. */
const NAMES: Record<ProviderId, string> = { 'claude-code': 'claude', codex: 'codex', antigravity: 'agy' };

/** An option's own line in a help text: indented a little. A description that names a flag is indented further. */
const OPTION_LINE = /^ {0,6}(-.*)$/;

/** The declared items the installed version shows, as `flag:<sub>:--x`, `feature:x`, `method:x`. */
export async function contractSnapshot(provider: ProviderId, options: { cwd: string; binary: string; run?: typeof runProcess }): Promise<string[]> {
  const run = options.run ?? runProcess;
  const contract = CLI_CONTRACTS[provider];
  const call = (args: string[]) => run(options.binary, args, { cwd: options.cwd, timeoutMs: 60_000 });
  const failed = (args: string[], answer: Awaited<ReturnType<typeof runProcess>>) =>
    new Error(`${NAMES[provider]} ${args.join(' ')} failed (exit ${answer.exitCode ?? answer.signal})`);
  // A failed or empty answer is no evidence: it must never read as "the CLI lost everything".
  const ask = async (args: string[]) => {
    const answer = await call(args);
    if (answer.exitCode !== 0 || answer.timedOut || answer.cancelled || answer.truncated) throw failed(args, answer);
    return answer;
  };
  // Whether a flag the help leaves out is still taken (claude 2.1.346, checked 2026-12-13).
  const takes = async (flag: string) => {
    const args = ['--safe-mode', flag, join(tmpdir(), `orqestria-no-such-file-${randomUUID()}`), '-p'];
    const answer = await call(args);
    if (answer.exitCode !== 0 && answer.exitCode !== null && !answer.timedOut && !answer.cancelled) {
      if (answer.stderr.includes(`unknown option '${flag}'`)) return false;
      // keyword-ok: CLI output, machine text
      if (/system prompt file not found|Input must be provided/i.test(answer.stderr)) return true;
    }
    throw failed(args, answer);
  };
  const unreadable = (what: string) => new Error(`${NAMES[provider]} ${what}: nothing readable in the answer`);
  const shown: string[] = [];

  for (const [sub, declared] of Object.entries(contract.flags)) {
    const args = [...(sub ? sub.split(' ') : []), '--help'];
    const answer = await ask(args);
    const help = `${answer.stdout}\n${answer.stderr}`; // agy writes its help to stderr
    // claude and agy answer an unknown subcommand with their parent's help and exit 0.
    if (sub && !new RegExp(`^Usage: ${NAMES[provider]} ${sub}(?![\\w-])`, 'm').test(help)) throw unreadable(args.join(' '));
    const flags = new Set(help.split(/\r?\n/).flatMap((line) => {
      // The flags stand before the description, which two spaces or more set apart.
      const spec = OPTION_LINE.exec(line)?.[1]?.split(/\s{2,}/)[0];
      return spec?.match(/(?<![\w-])--?[A-Za-z][\w-]*/g) ?? [];
    }));
    if (!flags.size) throw unreadable(args.join(' '));
    for (const flag of HIDDEN_FILE_FLAGS[provider] ?? []) {
      if (declared.includes(flag) && !flags.has(flag) && await takes(flag)) flags.add(flag);
    }
    shown.push(...declared.filter((flag) => flags.has(flag)).map((flag) => `flag:${sub}:${flag}`));
  }

  if (contract.features.length) {
    const rows = (await ask(['features', 'list'])).stdout.split(/\r?\n/);
    const listed = new Set(rows.flatMap((row) => /^([a-z][\w.]*)\s{2,}\S/.exec(row)?.[1] ?? []));
    if (!listed.size) throw unreadable('features list');
    shown.push(...contract.features.filter((feature) => listed.has(feature)).map((feature) => `feature:${feature}`));
  }

  if (contract.methods.length) {
    const out = await mkdtemp(join(tmpdir(), 'orqestria-cli-schema-'));
    try {
      await ask(['app-server', 'generate-json-schema', '--experimental', '--out', out]);
      const files = (await readdir(out, { recursive: true })).filter((file) => file.endsWith('.json'));
      if (!files.length) throw unreadable('app-server generate-json-schema');
      const schema = (await Promise.all(files.map((file) => readFile(join(out, file), 'utf8')))).join('\n');
      shown.push(...contract.methods.filter((method) => schema.includes(`"${method}"`)).map((method) => `method:${method}`));
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  }
  return shown;
}

/** What the old version showed and the new one lacks. */
export function contractMissing(before: readonly string[], after: readonly string[]): string[] {
  const present = new Set(after);
  return before.filter((item) => !present.has(item));
}
