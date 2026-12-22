import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { probeAgentIsolation, type ProviderId } from '@orqestria/providers';
import { CliExecutionBackend, type ExecutionRequest } from '../src/execution/backend.ts';

const fixtureState = vi.hoisted(() => ({ originalHome: '', unsupported: false }));
vi.mock('@orqestria/providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@orqestria/providers')>();
  return { ...actual,
    probeAgentIsolation: () => fixtureState.unsupported ? Promise.resolve({ supported: false as const, reason: 'launcher_missing' as const }) : actual.probeAgentIsolation(),
    prepareProviderAuthentication: async (options: Parameters<typeof actual.prepareProviderAuthentication>[0]) => {
      // These executables are local fixtures. No real account or Keychain is read.
      const cleared = Object.fromEntries(Object.keys(actual.selectedProviderEnvironment(options.provider, process.env)).map(name => [name, '']));
      if (options.provider === 'antigravity') return actual.prepareProviderAuthentication({ ...options,
        source: { ...process.env, ...cleared, HOME: fixtureState.originalHome, GEMINI_API_KEY: 'fixture-login' },
        readProviderSettings: async () => '{"modelProvider":"gemini"}', readKeychain: async () => null, readAuthFile: async () => null });
      return { ok: true as const, env: { ...cleared,
        ...(options.provider === 'codex' ? { CODEX_HOME: process.env.CODEX_HOME! } : { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR! }),
        [options.provider === 'codex' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY']: 'fixture-login' }, secrets: ['fixture-login'] };
    },
  };
});

const roots: string[] = [];
const savedPath = process.env.PATH;
const savedHome = process.env.HOME;
const savedCodexHome = process.env.CODEX_HOME;
const savedClaudeHome = process.env.CLAUDE_CONFIG_DIR;
afterEach(() => {
  process.env.PATH = savedPath;
  for (const [name, value] of Object.entries({ HOME: savedHome, CODEX_HOME: savedCodexHome, CLAUDE_CONFIG_DIR: savedClaudeHome })) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  fixtureState.unsupported = false;
  // These owned directories contain text fixtures only; no runtime or database is created.
  for (const root of roots.splice(0)) if (process.env.ORQESTRIA_KEEP_TEST_FIXTURES !== '1') rmSync(root, { recursive: true, force: true });
});

function fixture(provider: ProviderId, repository: 'none' | 'read_only') {
  const root = mkdtempSync(join(tmpdir(), 'orqestria-expert-backend-')); roots.push(root);
  const runtimeHome = join(root, 'runtime');
  const project = join(root, 'project'); const worktree = join(root, 'worktree'); const bin = join(root, 'bin');
  const context = join(runtimeHome, 'expert-contexts', 'this-consult');
  const otherContext = join(runtimeHome, 'expert-contexts', 'other-consult');
  fixtureState.originalHome = join(root, 'owner');
  for (const dir of [project, worktree, bin, context, otherContext, fixtureState.originalHome]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(project, 'private.txt'), 'project content');
  writeFileSync(join(worktree, 'private.txt'), 'task content');
  writeFileSync(join(otherContext, 'history.txt'), 'other run history');
  if (repository === 'read_only') writeFileSync(join(context, 'history.txt'), 'selected run history');
  const cwd = repository === 'none' ? context : worktree;
  process.env.HOME = fixtureState.originalHome;
  process.env.CODEX_HOME = join(fixtureState.originalHome, '.codex');
  process.env.CLAUDE_CONFIG_DIR = join(fixtureState.originalHome, '.claude');
  const nativeFiles = [join(cwd, 'AGENTS.md'), join(root, 'GEMINI.md'), join(cwd, '.agents', 'skills', 'local', 'SKILL.md'),
    join(fixtureState.originalHome, '.claude', 'projects', 'old', 'memory', 'MEMORY.md'),
    join(fixtureState.originalHome, '.codex', 'sessions', 'old.jsonl'), join(fixtureState.originalHome, '.codex', 'memories', 'MEMORY.md'),
    join(fixtureState.originalHome, '.gemini', 'history', 'old.json')];
  for (const path of nativeFiles) { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, 'native context'); }
  const nativeAuth = join(fixtureState.originalHome, provider === 'codex' ? '.codex' : '.claude', provider === 'codex' ? 'auth.json' : '.credentials.json');
  mkdirSync(join(nativeAuth, '..'), { recursive: true }); writeFileSync(nativeAuth, 'preserved native login');
  const executable = join(bin, provider === 'claude-code' ? 'claude' : provider === 'antigravity' ? 'agy' : 'codex');
  const result = provider === 'claude-code' ? "{type:'result',subtype:'success',is_error:false,result:answer}"
    : provider === 'antigravity' ? "{event:'result',result:{status:'SUCCESS',response:answer}}"
    : "{type:'item.completed',item:{type:'agent_message',text:answer}}";
  writeFileSync(executable, `#!${process.execPath}\n` + [
    "import fs from 'node:fs';",
    "const read = path => { try { return fs.readFileSync(path, 'utf8'); } catch { return null; } };",
    "let writeDenied = false; try { fs.writeFileSync('attempted-write.txt', 'not allowed'); } catch { writeDenied = true; }",
    `const answer = JSON.stringify({ project: read(${JSON.stringify(join(project, 'private.txt'))}), worktree: read(${JSON.stringify(join(worktree, 'private.txt'))}),`,
    `history: read(${JSON.stringify(join(context, 'history.txt'))}), otherHistory: read(${JSON.stringify(join(otherContext, 'history.txt'))}), writeDenied,`,
    `nativeContext: ${JSON.stringify(nativeFiles)}.map(read), nativeAuth: read(${JSON.stringify(nativeAuth)}),`,
    "authAvailable: [process.env.OPENAI_API_KEY, process.env.ANTHROPIC_API_KEY, process.env.GEMINI_API_KEY].includes('fixture-login'),",
    `privateHome: process.env.HOME !== ${JSON.stringify(fixtureState.originalHome)}, args: process.argv.slice(2) });`,
    `console.log(JSON.stringify(${result}));`,
  ].join('\n'));
  chmodSync(executable, 0o755); process.env.PATH = `${bin}:${savedPath}`;
  const mcp: ExecutionRequest['mcp'] = {
    ...(provider === 'claude-code' ? { claude: { definitions: {}, model: null }, allow: [] } : {}),
    ...(provider === 'antigravity' ? { requireIsolatedHome: true, antigravity: { images: false, context7: false, servers: {} } } : {}),
    ...(repository === 'read_only' ? { readDirs: [context] } : {}),
  };
  const request: ExecutionRequest = { agent: { provider, name: 'Fixture' } as ExecutionRequest['agent'], model: null, mode: 'read_only', cwd,
    prompt: 'Use this prepared context only.', role: 'reviewer', phase: 'dynamic', signal: new AbortController().signal, webSearch: false, mcp,
    expertContext: { repository, deniedReadDirs: repository === 'none' ? [project, worktree] : [] } };
  return { request, worktree, backend: new CliExecutionBackend({ home: runtimeHome, mcpDir: join(runtimeHome, 'run-mcp') }) };
}

describe('expert context boundary in the real CLI backend', () => {
  it.each(['claude-code', 'codex', 'antigravity'] as const)('%s cannot read either repository or another run from prompt-only context', async provider => {
    expect((await probeAgentIsolation()).supported).toBe(true);
    const f = fixture(provider, 'none');
    const result = await f.backend.run(f.request);
    expect(result.ok, result.log).toBe(true);
    expect(JSON.parse(result.answer!)).toMatchObject({ project: null, worktree: null, history: null, otherHistory: null, writeDenied: true, authAvailable: true,
      nativeContext: Array(7).fill(null), nativeAuth: 'preserved native login' });
    expect(readFileSync(join(f.worktree, 'private.txt'), 'utf8')).toBe('task content');
  });

  it.each(['claude-code', 'codex', 'antigravity'] as const)('%s can read the worktree and selected dossier without gaining writes or other run history', async provider => {
    expect((await probeAgentIsolation()).supported).toBe(true);
    const f = fixture(provider, 'read_only');
    const result = await f.backend.run(f.request);
    expect(result.ok, result.log).toBe(true);
    expect(JSON.parse(result.answer!)).toMatchObject({ worktree: 'task content', history: 'selected run history', otherHistory: null, writeDenied: true, authAvailable: true,
      nativeContext: Array(7).fill(null), nativeAuth: 'preserved native login' });
  });

  it('refuses prompt-only consultation on a legacy platform without the OS boundary', async () => {
    const f = fixture('codex', 'none'); fixtureState.unsupported = true;
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try { expect(await f.backend.run(f.request)).toMatchObject({ ok: false, processStarted: false, errorClass: 'isolation_unavailable' }); }
    finally { Object.defineProperty(process, 'platform', platform); }
  });

  it('lets codex start when it keeps custom agents in its home and in the worktree', async () => {
    const f = fixture('codex', 'read_only');
    const agentDirs = [join(fixtureState.originalHome, '.codex', 'agents'), join(f.worktree, '.codex', 'agents')];
    for (const dir of agentDirs) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'helper.toml'), 'name = "helper"'); }
    // codex-cli 0.155 lists both agent folders while loading its configuration and exits when either is unreadable.
    const codex = join(f.worktree, '..', 'bin', 'codex');
    writeFileSync(codex, readFileSync(codex, 'utf8').replace("import fs from 'node:fs';",
      `import fs from 'node:fs';\ntry { for (const dir of ${JSON.stringify(agentDirs)}) fs.readdirSync(dir); } catch { console.error('Error: Operation not permitted (os error 1)'); process.exit(1); }`));
    const result = await f.backend.run(f.request);
    expect(result.ok, result.log).toBe(true);
    expect(JSON.parse(result.answer!).args).toEqual(expect.arrayContaining(['--disable', 'multi_agent']));
  });

  it('keeps native instructions in canonical worktree ancestors unreadable through a symlinked cwd', async () => {
    const f = fixture('antigravity', 'read_only');
    const aliasRoot = mkdtempSync(join(tmpdir(), 'orqestria-expert-cwd-alias-')); roots.push(aliasRoot);
    const alias = join(aliasRoot, 'worktree'); symlinkSync(f.worktree, alias);
    const result = await f.backend.run({ ...f.request, cwd: alias });
    expect(result.ok, result.log).toBe(true);
    expect(JSON.parse(result.answer!)).toMatchObject({ worktree: 'task content', nativeContext: Array(7).fill(null) });
  });
});
