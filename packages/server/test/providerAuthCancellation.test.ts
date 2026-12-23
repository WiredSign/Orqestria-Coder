import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentIsolationInput, ProviderAuthentication, ProviderAuthenticationOptions } from '@orqestria/providers';
import { CliExecutionBackend, type ExecutionRequest } from '../src/execution/backend.ts';
import { ProviderProbeRunner } from '../src/execution/providerProbe.ts';

const mocked = vi.hoisted(() => ({ authenticate: vi.fn(), isolate: vi.fn(), run: vi.fn(), probe: vi.fn() }));
vi.mock('@orqestria/providers', async importOriginal => ({
  ...await importOriginal<typeof import('@orqestria/providers')>(),
  prepareProviderAuthentication: mocked.authenticate, isolateAgentCommand: mocked.isolate,
  runProcess: mocked.run, probeAgentIsolation: mocked.probe,
}));

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
beforeEach(() => {
  vi.resetAllMocks();
  mocked.authenticate.mockResolvedValue({ ok: true, env: {}, secrets: [] });
  mocked.probe.mockResolvedValue({ supported: true, kind: 'macos-sandbox', launcher: '/usr/bin/sandbox-exec' });
  mocked.isolate.mockImplementation(async (input: AgentIsolationInput) => ({ ok: true, kind: 'macos-sandbox',
    binary: '/sandbox', args: [input.binary, ...input.args], env: input.env ?? {} }));
  mocked.run.mockResolvedValue({ exitCode: 0, signal: null, stdout: '', stderr: '', durationMs: 1,
    timedOut: false, cancelled: false, truncated: false });
});

async function fixture(kind: 'agent' | 'probe') {
  const dir = await mkdtemp(join(tmpdir(), 'orqestria-auth-cancel-')); dirs.push(dir);
  const home = join(dir, 'runtime'); const cwd = join(dir, 'work'); await mkdir(home); await mkdir(cwd);
  const controller = new AbortController();
  const backend = new CliExecutionBackend({ home, mcpDir: join(home, 'run-mcp'), timeoutMs: 1000 });
  const runner = new ProviderProbeRunner({ home, originalHome: dir });
  const run = () => kind === 'agent' ? backend.run({
    agent: { provider: 'claude-code' } as ExecutionRequest['agent'], model: 'haiku', mode: 'read_only',
    cwd, prompt: 'fixture', role: 'lead', phase: 'chat', signal: controller.signal,
  }) : runner.forProvider('claude-code')('claude', ['auth', 'status', '--json'], { cwd, timeoutMs: 1000, signal: controller.signal });
  return { controller, run };
}

describe.each(['agent', 'probe'] as const)('%s cancellation while preparing provider authentication', kind => {
  it('does not inspect credentials or start a process for an already cancelled request', async () => {
    const f = await fixture(kind); f.controller.abort();
    expect(await f.run()).toMatchObject({ cancelled: true, timedOut: false, exitCode: null });
    expect(mocked.authenticate).not.toHaveBeenCalled(); expect(mocked.run).not.toHaveBeenCalled();
  });

  it.each(['ready', 'refused', 'throws'] as const)('passes cancellation into authentication and never spawns after an aborted %s preparation', async outcome => {
    const f = await fixture(kind); const cleanup = vi.fn(async () => {});
    let resolveAuth!: (value: ProviderAuthentication) => void; let rejectAuth!: (error: Error) => void;
    let entered!: () => void; const waiting = new Promise<void>(resolve => { entered = resolve; });
    mocked.authenticate.mockImplementation((_options: ProviderAuthenticationOptions) => {
      entered(); return new Promise<ProviderAuthentication>((resolve, reject) => { resolveAuth = resolve; rejectAuth = reject; });
    });
    const pending = f.run(); await waiting; f.controller.abort();
    if (outcome === 'throws') rejectAuth(new Error('cancelled preparation'));
    else resolveAuth(outcome === 'ready' ? { ok: true, env: {}, secrets: [], cleanup } : { ok: false, reason: 'login_unavailable' });
    expect(await pending).toMatchObject({ cancelled: true, timedOut: false, exitCode: null });
    expect(mocked.authenticate.mock.calls[0]?.[0].signal).toBe(f.controller.signal);
    expect(mocked.isolate).not.toHaveBeenCalled(); expect(mocked.run).not.toHaveBeenCalled();
    if (outcome === 'ready') expect(cleanup).toHaveBeenCalledOnce();
  });

  it('releases the sandbox without spawning if cancellation arrives during isolation preparation', async () => {
    const f = await fixture(kind); const cleanup = vi.fn(async () => {});
    mocked.isolate.mockImplementation(async (input: AgentIsolationInput) => {
      f.controller.abort(); return { ok: true, kind: 'macos-sandbox', binary: '/sandbox', args: input.args, env: {}, cleanup };
    });
    expect(await f.run()).toMatchObject({ cancelled: true, timedOut: false, exitCode: null });
    expect(mocked.run).not.toHaveBeenCalled(); expect(cleanup).toHaveBeenCalledOnce();
  });
});

describe('a login that ran out during a run', () => {
  it.each([[Date.now() - 1, true], [Date.now() + 3_600_000, undefined]])('is told apart from a refused one (ends at %s)', async (lapsesAt, lapsed) => {
    const f = await fixture('agent');
    mocked.authenticate.mockResolvedValue({ ok: true, env: {}, secrets: [], lapsesAt });
    mocked.run.mockResolvedValue({ exitCode: 1, signal: null, stdout: '', stderr: 'API Error: 401 OAuth token has expired. Please run /login', durationMs: 1,
      timedOut: false, cancelled: false, truncated: false });
    const result = await f.run() as { errorClass?: string; loginLapsed?: boolean };
    expect(result.errorClass).toBe('auth');
    expect(result.loginLapsed).toBe(lapsed);
  });
});
