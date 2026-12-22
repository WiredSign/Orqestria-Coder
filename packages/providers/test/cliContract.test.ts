import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CLI_CONTRACTS, contractMissing, contractSnapshot } from '../src/cliContract.ts';
import type { RunResult } from '../src/process.ts';
import type { ProviderId } from '../src/types.ts';

const ALL: ProviderId[] = ['claude-code', 'codex', 'antigravity'];

/**
 * Every file that runs a CLI, with the CLIs it runs. A new call site joins this list.
 * The scan checks that a flag is declared for that CLI, not that it is under the right subcommand.
 */
const CALL_SITES: Record<string, ProviderId[]> = {
  '../src/adapters/claude.ts': ['claude-code'],
  '../src/adapters/codex.ts': ['codex'],
  '../src/adapters/antigravity.ts': ['antigravity'],
  '../src/codexGoal.ts': ['codex'],
  '../src/quota.ts': ALL,
  '../src/providerAuth.ts': ['claude-code'],
  '../src/mcp.ts': ALL,
  '../src/mcpInstall.ts': ALL,
  '../../server/src/liveVoice.ts': ['codex'],
  '../../server/src/liveVoiceAntigravity.ts': ['antigravity'],
  '../../server/src/images/engine.ts': ['codex'],
  '../../server/src/mcpTools.ts': ['claude-code'],
  '../../server/src/mcpToolLoad.ts': ['codex'],
  '../../server/src/mcpReadme.ts': ['claude-code'],
  '../../server/src/mcpInstall.ts': ALL,
  '../../server/src/execution/backend.ts': ['codex', 'antigravity'],
  '../../server/src/execution/consultProgress.ts': ['codex'],
  '../../server/src/setupInstall.ts': ALL,
};

/** Files that speak to codex's app-server or read its events: there every `word/word` literal is a method. */
const APP_SERVER = [
  '../src/adapters/codex.ts', '../src/codexGoal.ts', '../../server/src/liveVoice.ts', '../../server/src/liveVoiceAntigravity.ts',
  '../../server/src/execution/backend.ts', '../../server/src/execution/consultProgress.ts',
];

/** Literals that look like a flag or a method but never reach that CLI, each with the reason. */
const NOT_CLI = [
  // macOS `security` reads the Keychain login.
  '../src/providerAuth.ts: -a',
  '../src/providerAuth.ts: -w',
  // python3's own flags; it opens the terminal agy runs in.
  '../../server/src/liveVoiceAntigravity.ts: -u',
  '../../server/src/liveVoiceAntigravity.ts: -c',
  // Events this file makes itself, under codex's names, so both voices read alike.
  '../../server/src/liveVoiceAntigravity.ts: thread/realtime/transcript/delta',
  '../../server/src/liveVoiceAntigravity.ts: thread/realtime/transcript/done',
  // git's flag.
  '../../server/src/mcpToolLoad.ts: --error-unmatch',
  // The peers' own words: a dead process, and agy's cleared screen.
  '../../server/src/liveVoice.ts: process/closed',
  '../../server/src/liveVoiceAntigravity.ts: process/closed',
  '../../server/src/liveVoiceAntigravity.ts: voice/clear',
  // macOS `open` and `xcode-select`, which setup runs for the person.
  '../../server/src/setupInstall.ts: -a',
  '../../server/src/setupInstall.ts: --install',
];

const declared = (provider: ProviderId) => new Set([...Object.values(CLI_CONTRACTS[provider].flags).flat(), ...CLI_CONTRACTS[provider].methods]);

async function undeclaredIn(sites: Record<string, ProviderId[]>): Promise<string[]> {
  const found: string[] = [];
  for (const [file, providers] of Object.entries(sites)) {
    const text = await readFile(new URL(file, import.meta.url), 'utf8');
    const known = providers.map(declared);
    const literals = [
      ...text.matchAll(/['"`](--[a-z][a-z-]+|--?[A-Za-z])(?=['"`=])/g),
      ...(APP_SERVER.includes(file) ? text.matchAll(/['"`]([a-z][A-Za-z]*(?:\/[A-Za-z]+)+)['"`]/g) : []),
    ].map((match) => match[1]!);
    for (const literal of new Set(literals)) {
      if (!NOT_CLI.includes(`${file}: ${literal}`) && !known.some((set) => set.has(literal))) found.push(`${file}: ${literal}`);
    }
  }
  return found;
}

/** Codex feature names a file switches: `'--enable', 'x'`, `features.x=` and a list mapped to the flag. */
function switchedFeatures(text: string): string[] {
  return [
    ...[...text.matchAll(/'--(?:enable|disable)',\s*'([a-z0-9_]+)'|features\.([a-z0-9_]+)=/g)].map((match) => match[1] ?? match[2]!),
    ...[...text.matchAll(/\[((?:\s*'[a-z0-9_]+',?)+\s*)\]\.flatMap\(\(?\w+\)? => \['--(?:enable|disable)'/g)]
      .flatMap((match) => [...match[1]!.matchAll(/'([a-z0-9_]+)'/g)].map((name) => name[1]!)),
  ];
}

const result = (stdout: string, stderr = ''): RunResult =>
  ({ exitCode: 0, signal: null, timedOut: false, cancelled: false, durationMs: 1, stdout, stderr, truncated: false });

const options = (lines: string[]) => lines.map((line) => `      ${line}`).join('\n');

/** A CLI that answers from memory: the help, feature and schema formats of codex 0.177.4. */
const fakeCodex = async (_binary: string, args: string[]): Promise<RunResult> => {
  if (args.includes('generate-json-schema')) {
    const out = args[args.indexOf('--out') + 1]!;
    await mkdir(join(out, 'v2'), { recursive: true });
    await writeFile(join(out, 'v2', 'ClientRequest.json'), '{"enum":["thread/goal/set"]}');
    return result('');
  }
  if (args.join(' ') === 'features list') {
    return result('multi_agent                      deprecated         true\nhooks                            stable             false\n');
  }
  const sub = args.slice(0, -1).join(' ');
  return result(`Usage: codex ${sub ? `${sub} ` : ''}[OPTIONS]\n\nOptions:\n${options([
    '--json',
    '    Print events; see also --ephemeral',
  ])}\n  -c, --config <key=value>\n          Mentions --sandbox in a description\n`);
};

describe('CLI contract', () => {
  it('declares every flag and method the call sites use', async () => {
    expect(await undeclaredIn(CALL_SITES)).toEqual([]);
  });

  it('declares every codex feature the call sites switch', async () => {
    const found = (await Promise.all(Object.entries(CALL_SITES).filter(([, providers]) => providers.includes('codex'))
      .map(async ([file]) => switchedFeatures(await readFile(new URL(file, import.meta.url), 'utf8'))))).flat();
    expect(found).toEqual(expect.arrayContaining(['image_generation', 'realtime_conversation', 'shell_tool', 'computer_use']));
    expect(found.filter((feature) => !CLI_CONTRACTS.codex.features.includes(feature))).toEqual([]);
  });

  it('declares every sign-in command setup runs', async () => {
    const setup = await readFile(new URL('../../server/src/setupInstall.ts', import.meta.url), 'utf8');
    const ids: Record<string, ProviderId> = { claude: 'claude-code', codex: 'codex', agy: 'antigravity' };
    const commands = [...setup.matchAll(/binary: '(claude|codex|agy)',[\s\S]*?signInArgs: \[([^\]]*)\]/g)]
      .map((match) => ({ provider: ids[match[1]!]!, sub: [...match[2]!.matchAll(/'([^']+)'/g)].map((arg) => arg[1]).join(' ') }));
    expect(commands).toHaveLength(3);
    expect(commands.filter(({ provider, sub }) => sub && !(sub in CLI_CONTRACTS[provider].flags))).toEqual([]);
  });

  it('reports only what the old version showed and the new one lacks', () => {
    expect(contractMissing(['flag::--a', 'feature:x'], ['flag::--a', 'feature:y'])).toEqual(['feature:x']);
  });

  it('snapshots codex from help, features and schema', async () => {
    const snapshot = await contractSnapshot('codex', { cwd: dirname(process.execPath), binary: 'codex', run: fakeCodex });
    expect(snapshot).toEqual(expect.arrayContaining(['flag:exec:--json', 'flag:exec:-c', 'feature:multi_agent', 'feature:hooks', 'method:thread/goal/set']));
    // Named in a description only, or not at all: not shown.
    expect(snapshot).not.toContain('flag:exec:--sandbox');
    expect(snapshot).not.toContain('flag:exec:--ephemeral');
    expect(snapshot).not.toContain('method:thread/start');
    expect(snapshot).not.toContain('feature:goals');
  });

  it('reads option lines from stderr, where agy writes its help', async () => {
    const run = async (_binary: string, args: string[]) => {
      const sub = args.slice(0, -1).join(' ');
      return result('', `${sub ? `Usage: agy ${sub} [flags]` : 'Usage of agy:'}\nFlags:\n  --env     Environment variable\n  -p        Short alias for --print\n`);
    };
    const snapshot = await contractSnapshot('antigravity', { cwd: '.', binary: '/x/agy', run });
    expect(snapshot).toContain('flag:mcp add:--env');
    expect(snapshot).toContain('flag::-p');
    expect(snapshot).not.toContain('flag::--print');
  });

  it('throws when a help invocation fails', async () => {
    const failing = async (): Promise<RunResult> => ({ ...result(''), exitCode: 2 });
    await expect(contractSnapshot('codex', { cwd: '.', binary: 'codex', run: failing })).rejects.toThrow();
  });

  it.each([
    ['timed out', { timedOut: true }],
    ['truncated', { truncated: true }],
    ['cancelled', { cancelled: true }],
  ])('throws when an invocation %s', async (_name, broken) => {
    const run = async (binary: string, args: string[]) => ({ ...await fakeCodex(binary, args), ...broken });
    await expect(contractSnapshot('codex', { cwd: '.', binary: 'codex', run })).rejects.toThrow();
  });

  it.each([
    ['help', (args: string[]) => args.at(-1) === '--help'],
    ['feature list', (args: string[]) => args[0] === 'features'],
    ['schema', (args: string[]) => args.includes('generate-json-schema')],
  ])('throws when the %s succeeds but says nothing', async (_name, silent) => {
    const run = async (binary: string, args: string[]) => (silent(args) ? result('') : fakeCodex(binary, args));
    await expect(contractSnapshot('codex', { cwd: '.', binary: 'codex', run })).rejects.toThrow();
  });

  /** claude, whose help leaves out `--append-system-prompt-file`; `probe` is what it says on stderr when asked to use it. */
  const fakeClaude = (probe: string, asked: string[][] = []) => async (_binary: string, args: string[]): Promise<RunResult> => {
    if (args.at(-1) !== '--help') {
      asked.push(args);
      return { ...result('', probe), exitCode: 1 };
    }
    const sub = args.slice(0, -1).join(' ');
    return result(`Usage: claude ${sub ? `${sub} ` : ''}[options]\n\nOptions:\n  -p, --print  Print\n`);
  };
  const hidden = 'flag::--append-system-prompt-file';
  const claude = { cwd: '.', binary: 'claude' };

  it('asks for a flag the help hides, with no prompt and a file that is not there', async () => {
    const asked: string[][] = [];
    const snapshot = await contractSnapshot('claude-code', { ...claude, run: fakeClaude('Error: Append system prompt file not found: /x', asked) });
    expect(snapshot).toContain(hidden);
    expect(asked).toEqual([['--safe-mode', '--append-system-prompt-file', expect.stringContaining('no-such-file'), '-p']]);
  });

  it('counts a hidden flag as known when claude only misses the prompt', async () => {
    const run = fakeClaude('Error: Input must be provided either through stdin or as a prompt argument when using --print');
    expect(await contractSnapshot('claude-code', { ...claude, run })).toContain(hidden);
  });

  it('leaves out a hidden flag claude no longer knows', async () => {
    const run = fakeClaude("error: unknown option '--append-system-prompt-file'");
    expect(await contractSnapshot('claude-code', { ...claude, run })).not.toContain(hidden);
  });

  it.each([
    ['says something else', fakeClaude('Error: not signed in')],
    ['does not know another flag of the probe', fakeClaude("error: unknown option '--safe-mode'")],
    ['is not answered in time', async (binary: string, args: string[]) => ({
      ...await fakeClaude('Error: Append system prompt file not found: /x')(binary, args), timedOut: args.at(-1) === '-p',
    })],
  ])('throws when the probe for a hidden flag %s', async (_name, run) => {
    await expect(contractSnapshot('claude-code', { ...claude, run })).rejects.toThrow();
  });

  it("throws when a CLI answers an unknown subcommand with its parent's help", async () => {
    const run = async () => result('Usage: claude [options] [command] [prompt]\n\nOptions:\n  -p, --print  Print\n');
    await expect(contractSnapshot('claude-code', { cwd: '.', binary: 'claude', run })).rejects.toThrow();
  });
});
