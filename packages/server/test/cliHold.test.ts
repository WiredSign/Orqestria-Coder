/** Holding a CLI for its update (docs/superpowers/specs, automatic checked CLI updates): new work queues, nothing moves off it. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunResult } from '@orqestria/providers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExecutionBackend, ExecutionRequest, ExecutionResult } from '../src/execution/backend.ts';
import { ProviderProbeRunner } from '../src/execution/providerProbe.ts';
import { LiveVoice, type VoicePeer } from '../src/liveVoice.ts';
import { RuntimePower } from '../src/power.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
const temps: string[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
  await Promise.all(temps.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function setup(): Runtime {
  dir ??= scratchDir();
  const rt = makeRuntime(dir);
  runtimes.push(rt);
  return rt;
}

/** Whether a promise has settled after the queued callbacks ran. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  return done;
}

describe('holding a CLI for an update', () => {
  it('refuses the hold while a run is on the CLI', async () => {
    const rt = setup();
    const release = await rt.monitor.acquire('codex', new AbortController().signal);
    expect(rt.monitor.holdForUpdate('codex')).toBeNull();
    // Another CLI is not busy.
    const other = rt.monitor.holdForUpdate('claude-code');
    expect(other).toBeTypeOf('function');
    other!();
    release();
    const hold = rt.monitor.holdForUpdate('codex');
    expect(hold).toBeTypeOf('function');
    // One hold at a time.
    expect(rt.monitor.holdForUpdate('codex')).toBeNull();
    hold!();
  });

  it('refuses the hold while background work or a call outside a slot is on the CLI', async () => {
    const rt = setup();
    const background = rt.monitor.tryAcquire('codex', { leaveFree: 0 });
    expect(background).toBeTypeOf('function');
    expect(rt.monitor.holdForUpdate('codex')).toBeNull();
    background!();
    const call = await rt.monitor.use('codex');
    expect(rt.monitor.holdForUpdate('codex')).toBeNull();
    call();
    call(); // twice is harmless
    const hold = rt.monitor.holdForUpdate('codex');
    expect(hold).toBeTypeOf('function');
    hold!();
  });

  it('queues a new run while held and lets it go on release, without unavailability', async () => {
    const rt = setup();
    const release = rt.monitor.holdForUpdate('codex')!;
    expect(rt.monitor.isAvailable('codex')).toBe(true);
    expect(rt.engines.blockOf('codex')).toBeNull();
    expect(rt.monitor.tryAcquire('codex', { leaveFree: 0 })).toBeNull();
    // A chat run that would stop on an unavailable CLI waits instead.
    const queued = rt.monitor.acquire('codex', new AbortController().signal, { returnIfUnavailable: true });
    const call = rt.monitor.use('codex');
    expect(await settled(queued)).toBe(false);
    expect(await settled(call)).toBe(false);
    // Other CLIs go on.
    (await rt.monitor.acquire('claude-code', new AbortController().signal))();
    release();
    const slot = await queued;
    expect(slot).toBeTypeOf('function');
    (await call)();
    // Releasing twice does not end a later hold.
    slot!();
    const second = rt.monitor.holdForUpdate('codex')!;
    release();
    expect(await settled(rt.monitor.acquire('codex', new AbortController().signal))).toBe(false);
    second();
  });

  it('lets a waiter go when its signal is aborted while held', async () => {
    const rt = setup();
    const release = rt.monitor.holdForUpdate('codex')!;
    const run = new AbortController();
    const call = new AbortController();
    const waitingRun = rt.monitor.acquire('codex', run.signal);
    const waitingCall = rt.monitor.use('codex', call.signal);
    run.abort(); call.abort();
    await expect(waitingRun).rejects.toThrow();
    await expect(waitingCall).rejects.toThrow();
    // The aborted waiters took nothing: a new hold is possible after this one.
    release();
    const again = rt.monitor.holdForUpdate('codex');
    expect(again).toBeTypeOf('function');
    again!();
  });

  it('counts a live voice session as use', async () => {
    const rt = setup();
    let notify: (method: string, params: Record<string, unknown>) => void = () => {};
    const rpc = vi.fn(async (method: string): Promise<any> => {
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      if (method === 'config/read') return { config: {} };
      if (method === 'thread/start') return { thread: { id: 'thread' } };
      if (method === 'thread/realtime/start') notify('thread/realtime/sdp', { threadId: 'thread', sdp: 'answer' });
      return {};
    });
    const peer: VoicePeer = { rpc, notify: vi.fn(), close: vi.fn() };
    const factory = vi.fn(async (listener: typeof notify) => { notify = listener; return peer; });
    const voice = new LiveVoice({ enabled: true, factory, use: (provider) => rt.monitor.use(provider) });
    const input = { id: 'session', projectId: 'project', agent: { id: 'a', name: 'Mira', role: 'Developer', persona: {} }, sdp: 'offer', locale: 'en' };
    try {
      await voice.start(input);
      expect(rt.monitor.holdForUpdate('codex')).toBeNull();
      voice.stop('project', 'session');
      const hold = rt.monitor.holdForUpdate('codex')!;
      expect(hold).toBeTypeOf('function');
      // A voice start while held waits for the update, then starts.
      const started = voice.start({ ...input, id: 'second' });
      expect(await settled(started)).toBe(false);
      expect(factory).toHaveBeenCalledTimes(1);
      hold();
      await started;
      expect(factory).toHaveBeenCalledTimes(2);
    } finally { voice.close(); }
    const after = rt.monitor.holdForUpdate('codex');
    expect(after).toBeTypeOf('function');
    after!();
  });

  it('holds work through the monitored backend that took no slot', async () => {
    const rt = setup();
    const ran: string[] = [];
    let finish: () => void = () => {};
    const inner: ExecutionBackend = { name: 'fake', run: async (request) => {
      ran.push(request.agent.provider);
      await new Promise<void>((resolve) => { finish = resolve; });
      return { ok: true, exitCode: 0, cancelled: false, timedOut: false, quota: [], durationMs: 1, log: '' } satisfies ExecutionResult;
    } };
    const backend = rt.monitor.backend(inner);
    const request = (signal: AbortSignal) => ({ agent: { provider: 'codex' }, signal }) as unknown as ExecutionRequest;
    const release = rt.monitor.holdForUpdate('codex')!;
    const held = backend.run(request(new AbortController().signal));
    expect(await settled(held)).toBe(false);
    expect(ran).toEqual([]);
    const abort = new AbortController();
    const given = backend.run(request(abort.signal));
    abort.abort();
    expect(await given).toMatchObject({ ok: false, cancelled: true, processStarted: false });
    release();
    await vi.waitFor(() => expect(ran).toEqual(['codex']));
    // The running call keeps the hold off until it ends.
    expect(rt.monitor.holdForUpdate('codex')).toBeNull();
    finish();
    expect(await held).toMatchObject({ ok: true });
    const again = rt.monitor.holdForUpdate('codex');
    expect(again).toBeTypeOf('function');
    again!();
  });

  it('does not start a queued run on a CLI that became unavailable during the update', async () => {
    const rt = setup();
    const inner: ExecutionBackend = { name: 'fake', run: vi.fn(async () => ({ ok: true, exitCode: 0, cancelled: false, timedOut: false, quota: [], durationMs: 1, log: '' }) satisfies ExecutionResult) };
    const backend = rt.monitor.backend(inner);
    const release = rt.monitor.holdForUpdate('codex')!;
    const queued = backend.run({ agent: { provider: 'codex' }, signal: new AbortController().signal } as unknown as ExecutionRequest);
    expect(await settled(queued)).toBe(false);
    rt.monitor.setPaused('codex', true, 'person');
    release();
    expect(await queued).toMatchObject({ ok: false, processStarted: false, errorClass: 'provider_unavailable' });
    expect(inner.run).not.toHaveBeenCalled();
    // The refused run took no use with it.
    rt.monitor.setPaused('codex', false, 'person');
    const again = rt.monitor.holdForUpdate('codex');
    expect(again).toBeTypeOf('function');
    again!();
  });
});

describe('CLI calls outside agent slots', () => {
  // A sandbox that passes the call through: what these tests watch is the wait, not the protection.
  const sandboxed = {
    probeIsolation: async () => ({ supported: true as const, kind: 'macos-sandbox' as const, launcher: '/usr/bin/sandbox-exec' }),
    isolate: async (input: { binary: string; args: string[] }) => ({ ok: true as const, kind: 'macos-sandbox' as const, binary: input.binary, args: input.args, env: {} }),
  };
  const ok = (stdout = ''): RunResult => ({ exitCode: 0, signal: null, stdout, stderr: '', durationMs: 1, timedOut: false, cancelled: false, truncated: false });

  async function runner(rt: Runtime) {
    const home = await mkdtemp(join(tmpdir(), 'orqestria-cli-hold-')); temps.push(home);
    const run = vi.fn(async () => ok('done'));
    const probes = new ProviderProbeRunner({ home }, {
      run, ...sandboxed,
      authenticate: async () => ({ ok: true as const, env: {}, secrets: [] }),
      use: (provider, signal) => rt.monitor.use(provider, signal),
    });
    return { probes, run, home };
  }

  it('wait for a held CLI, except its version and sign-in checks', async () => {
    const rt = setup();
    const { probes, run, home } = await runner(rt);
    const release = rt.monitor.holdForUpdate('codex')!;
    // The health check and the updater's own checks never wait.
    expect((await probes.run('codex', 'codex', ['--version'], { cwd: home, timeoutMs: 1000 })).exitCode).toBe(0);
    expect((await probes.run('codex', 'codex', ['login', 'status'], { cwd: home, timeoutMs: 1000 })).exitCode).toBe(0);
    expect((await probes.run('claude-code', 'claude', ['auth', 'status', '--json'], { cwd: home, timeoutMs: 1000 })).exitCode).toBe(0);
    expect(run).toHaveBeenCalledTimes(3);
    // A listing, a quota check or an MCP change waits.
    const listing = probes.run('codex', 'codex', ['debug', 'models'], { cwd: home, timeoutMs: 1000 });
    expect(await settled(listing)).toBe(false);
    expect(run).toHaveBeenCalledTimes(3);
    const abort = new AbortController();
    const cancelled = probes.run('codex', 'codex', ['mcp', 'list'], { cwd: home, timeoutMs: 1000, signal: abort.signal });
    abort.abort();
    expect(await cancelled).toMatchObject({ cancelled: true });
    release();
    expect((await listing).exitCode).toBe(0);
    expect(run).toHaveBeenCalledTimes(4);
    const again = rt.monitor.holdForUpdate('codex');
    expect(again).toBeTypeOf('function');
    again!();
  });

  it('let a call waiting for an update go when the runtime is turned off, and pass on its refusal', async () => {
    const rt = setup();
    let enabled = true;
    const power = new RuntimePower(() => enabled, (value) => { enabled = value; });
    const home = await mkdtemp(join(tmpdir(), 'orqestria-cli-hold-')); temps.push(home);
    const run = vi.fn(async () => ok('done'));
    const probes = new ProviderProbeRunner({ home }, {
      run, ...sandboxed,
      authenticate: async () => ({ ok: true as const, env: {}, secrets: [] }),
      // As the runtime wires it: the wait is work the power switch owns.
      use: (provider, signal) => power.run(signal, (owned) => rt.monitor.use(provider, owned)),
    });
    const release = rt.monitor.holdForUpdate('codex')!;
    const listing = probes.run('codex', 'codex', ['debug', 'models'], { cwd: home, timeoutMs: 1000 });
    expect(await settled(listing)).toBe(false);
    await power.set(false);
    expect(await listing).toMatchObject({ cancelled: true });
    // Turned off, a new call is refused with the runtime's own message, not started.
    const refused = await probes.run('codex', 'codex', ['debug', 'models'], { cwd: home, timeoutMs: 1000 });
    expect(refused).toMatchObject({ exitCode: 1, cancelled: false });
    expect(refused.stderr).toBeTruthy();
    expect(run).not.toHaveBeenCalled();
    release();
  });
});
