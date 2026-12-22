/**
 * The CLI updater in the runtime (docs/superpowers/specs/2026-12-13-cli-auto-update-design.md): its switch, its
 * status route, its notice (which belongs to no project), the notices table that now takes one, the rule that only
 * the installed app runs a vendor's update, and the health check that keeps a CLI's last entry while it is updated.
 * Nothing here runs a real CLI, installer or lookup; every runtime has a scratch home.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import type { ProbeResult, ProviderId } from '@orqestria/providers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CheckResult } from '../src/cliUpdate/check.ts';
import { migrate, openDatabase } from '../src/db.ts';
import { createHttpServer } from '../src/http.ts';
import { migrations } from '../src/migrations.ts';
import type { Notice } from '../src/notices.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, fakeListModels, makeRuntime, scratchDir } from './helpers.ts';
import type { ExecutionBackend } from '../src/execution/backend.ts';

const dirs: string[] = [];
const runtimes: Runtime[] = [];

afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    await rt.chat.idle();
    rt.close();
  }
  for (const dir of dirs.splice(0)) cleanup(dir);
});

function runtime(deps: Parameters<typeof makeRuntime>[2] = {}): Runtime {
  const dir = scratchDir();
  dirs.push(dir);
  const rt = makeRuntime(dir, {}, deps);
  runtimes.push(rt);
  return rt;
}

async function serve(rt: Runtime) {
  const server = createHttpServer(rt, { token: 'tok' });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() as any };
  };
  return { call, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const cliNotice = (provider: ProviderId = 'codex'): Extract<Notice, { type: 'cli' }> => ({
  type: 'cli', what: 'rolled_back', version: '0.200.0', missing: ['--sandbox'],
  subject: { kind: 'cli', projectId: null, provider, title: 'Codex' },
});

describe('GET /api/cli-updates', () => {
  it('lists the three CLIs, with the switch on by default and off after a PATCH', async () => {
    const rt = runtime();
    const http = await serve(rt);
    try {
      const first = await http.call('GET', '/api/cli-updates');
      expect(first.status).toBe(200);
      expect(first.body.enabled).toBe(true);
      expect(first.body.clis.map((c: { provider: string }) => c.provider)).toEqual(['claude-code', 'codex', 'antigravity']);
      expect(first.body.clis[0]).toEqual({ provider: 'claude-code', version: null, outcome: null, at: null, detail: [] });
      expect(rt.settings.get('cli.autoUpdate')).toBe(true);

      const patched = await http.call('PATCH', '/api/settings', { 'cli.autoUpdate': false });
      expect(patched.status).toBe(200);
      expect((await http.call('GET', '/api/cli-updates')).body.enabled).toBe(false);
    } finally {
      await http.close();
    }
  });

  it('says a runtime that is not the installed app may not update', async () => {
    const rt = runtime({ setup: { shell: 'mac' } });
    const http = await serve(rt);
    try {
      // A test runtime runs from the checkout: its version comes from Git, not a release.
      expect((await http.call('GET', '/api/cli-updates')).body.mayUpdate).toBe(false);
    } finally {
      await http.close();
    }
    expect(runtime({ setup: { shell: 'mac' }, cliUpdates: { source: 'release' } }).cliUpdatesState().mayUpdate).toBe(true);
    expect(runtime({ setup: { shell: null }, cliUpdates: { source: 'release' } }).cliUpdatesState().mayUpdate).toBe(false);
  });
});

describe('the vendor update', () => {
  /** A CLI at 1.0.0 with 2.0.0 out, an install Orqestria can restore, and checks that pass. */
  function outside(run: ReturnType<typeof vi.fn>) {
    const probe = async (provider: ProviderId): Promise<ProbeResult> => ({ provider, installed: true, binaryPath: `/home/.local/bin/${provider}`, version: '1.0.0', auth: { state: 'logged_in', source: 'test' } });
    const pass: CheckResult = { ok: true, missing: [], snapshot: ['--flag'], warnings: [] };
    return {
      providers: ['codex'] as ProviderId[],
      probe,
      latest: async () => '2.0.0',
      layout: async () => ({ snapshot: async () => ({ kind: 'file' as const, path: '/x', copy: '/y' }) }),
      restore: async () => undefined,
      check: async () => pass,
      run: run as never,
    };
  }
  const ran = () => vi.fn(async () => ({ exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, cancelled: false, durationMs: 0, truncated: false }));

  it('never runs in a development or test runtime, whatever the CLI and the release source say', async () => {
    const run = ran();
    const rt = runtime({ setup: { shell: 'mac' }, cliUpdates: outside(run) });
    await rt.cliUpdates.tick();
    await rt.cliUpdates.tick();
    expect(run).not.toHaveBeenCalled();
  });

  it('runs in the installed app (a release inside its shell)', async () => {
    const run = ran();
    const rt = runtime({ setup: { shell: 'mac' }, cliUpdates: { ...outside(run), source: 'release' } });
    await rt.cliUpdates.tick();
    expect(run).toHaveBeenCalledWith('/home/.local/bin/codex', ['update'], expect.anything());
  });

  it('never runs with the switch off or the runtime turned off', async () => {
    const run = ran();
    const rt = runtime({ setup: { shell: 'mac' }, cliUpdates: { ...outside(run), source: 'release' } });
    rt.settings.update({ 'cli.autoUpdate': false }, 'test');
    await rt.cliUpdates.tick();
    expect(run).not.toHaveBeenCalled();
  });

  it('only updates Claude Code and Codex, and only on a Mac: elsewhere it checks and says not managed', async () => {
    for (const [provider, platform] of [['codex', 'linux'], ['claude-code', 'linux'], ['antigravity', 'darwin']] as const) {
      const run = ran();
      const rt = runtime({ setup: { shell: 'mac' }, cliUpdates: { ...outside(run), providers: [provider], source: 'release', platform } });
      await rt.cliUpdates.tick();
      expect(run, `${provider} on ${platform}`).not.toHaveBeenCalled();
      expect(rt.cliUpdatesState().clis.find((c) => c.provider === provider)?.outcome, `${provider} on ${platform}`).toBe('not_managed');
    }
    for (const provider of ['claude-code', 'codex'] as const) {
      const run = ran();
      const rt = runtime({ setup: { shell: 'mac' }, cliUpdates: { ...outside(run), providers: [provider], source: 'release', platform: 'darwin' } });
      await rt.cliUpdates.tick();
      expect(run, provider).toHaveBeenCalledTimes(1);
    }
  });

  it('holds a CLI with an update left open from the moment the runtime is built, so recovery cannot take it first', async () => {
    const dir = scratchDir();
    dirs.push(dir);
    const stateDir = join(dir, 'home', 'cli-updates');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'state.json'), JSON.stringify({ codex: {
      version: '1.0.0', snapshot: ['--flag'], bad: [], lookedAt: null, latest: '2.0.0', outcome: null, at: null, detail: [],
      inProgress: { from: '1.0.0', to: '2.0.0', restore: { kind: 'file', path: '/x', copy: '/y' }, baseline: ['--flag'] },
    } }));
    const backend: ExecutionBackend = { name: 'cli', run: async () => { throw new Error('no agent runs in this test'); } };
    let version = '2.0.0';
    const restore = vi.fn(async () => { version = '1.0.0'; });
    const rt = makeRuntime(dir, {}, { backend, setup: { shell: 'mac' }, cliUpdates: { ...outside(ran()), restore,
      check: async () => ({ ok: version === '1.0.0', failed: version === '1.0.0' ? undefined : 'contract', missing: [], snapshot: ['--flag'], warnings: [] }) as CheckResult,
      probe: async (provider) => ({ provider, installed: true, binaryPath: `/home/.local/bin/${provider}`, version, auth: { state: 'logged_in', source: 'test' } }) } });
    runtimes.push(rt);
    expect(rt.monitor.heldForUpdate('codex')).toBe(true);
    expect(rt.monitor.heldForUpdate('claude-code')).toBe(false);
    await rt.cliUpdates.tick();
    expect(restore).toHaveBeenCalledTimes(1);
    expect(rt.monitor.heldForUpdate('codex')).toBe(false);
  });

  it('lets go of the hold it took for an open update when the runtime closes without a tick', async () => {
    const dir = scratchDir();
    dirs.push(dir);
    const stateDir = join(dir, 'home', 'cli-updates');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'state.json'), JSON.stringify({ codex: {
      version: '1.0.0', snapshot: null, bad: [], lookedAt: null, latest: null, outcome: null, at: null, detail: [],
      inProgress: { from: '1.0.0', to: '2.0.0', restore: { kind: 'file', path: '/x', copy: '/y' }, baseline: [] },
    } }));
    const backend: ExecutionBackend = { name: 'cli', run: async () => { throw new Error('no agent runs in this test'); } };
    const rt = makeRuntime(dir, {}, { backend, cliUpdates: { providers: ['codex'] } });
    expect(rt.monitor.heldForUpdate('codex')).toBe(true);
    const monitor = rt.monitor;
    await rt.chat.idle();
    rt.close();
    expect(monitor.heldForUpdate('codex')).toBe(false);
  });

  /** A codex whose `update` installs 2.0.0, and a check given per call. */
  function updating(checks: Array<(rt: Runtime) => Promise<CheckResult>>) {
    let version = '1.0.0';
    const run = vi.fn(async () => { version = '2.0.0'; return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, cancelled: false, durationMs: 0, truncated: false }; });
    const restore = vi.fn(async () => { version = '1.0.0'; });
    const pass: CheckResult = { ok: true, missing: [], snapshot: ['--flag'], warnings: [] };
    let rt!: Runtime;
    const check = vi.fn(async () => (checks.shift() ?? (async () => pass))(rt));
    rt = runtime({ setup: { shell: 'mac' }, cliUpdates: { ...outside(run), source: 'release', run: run as never, restore, check,
      probe: async (provider) => ({ provider, installed: true, binaryPath: `/home/.local/bin/${provider}`, version, auth: { state: 'logged_in', source: 'test' } }) } });
    const state = () => JSON.parse(readFileSync(join(rt.config.home, 'cli-updates', 'state.json'), 'utf8')).codex;
    return { rt, run, restore, check, state };
  }
  const pass: CheckResult = { ok: true, missing: [], snapshot: ['--flag'], warnings: [] };
  const live = (error: string): CheckResult => ({ ok: false, failed: 'live', missing: [], snapshot: ['--flag'], warnings: [], error });

  for (const error of ['quota_exhausted', 'rate_limited', 'licence', 'provider_unavailable']) {
    it(`keeps an update open, without a restore or a bad version, when the check after it meets ${error}`, async () => {
      const { rt, run, restore, state } = updating([async () => pass, async () => live(error)]);
      await rt.cliUpdates.tick();
      expect(run).toHaveBeenCalledTimes(1);
      expect(restore).not.toHaveBeenCalled();
      expect(state().inProgress).toMatchObject({ from: '1.0.0', to: '2.0.0' });
      expect(state().inProgress.failed).toBeUndefined();
      expect(state().bad).toEqual([]);

      await rt.cliUpdates.tick();
      expect(restore).not.toHaveBeenCalled();
      expect(state().inProgress).toBeUndefined();
      expect(rt.cliUpdatesState().clis.find((c) => c.provider === 'codex')?.outcome).toBe('updated');
    });
  }

  it('gives no verdict when the licence stops allowing agents or the CLI becomes unavailable during the check', async () => {
    const licence = updating([async (rt) => { vi.spyOn(rt.licence, 'allowsAgents').mockReturnValueOnce(false); return pass; }]);
    await licence.rt.cliUpdates.tick();
    expect(licence.run).not.toHaveBeenCalled();
    expect(licence.state().outcome).not.toBe('postponed');

    const paused = updating([async (rt) => { rt.monitor.setPaused('codex', true, 'test'); return pass; }]);
    await paused.rt.cliUpdates.tick();
    expect(paused.run).not.toHaveBeenCalled();
    expect(paused.state().outcome).not.toBe('postponed');
  });

  it('gives no verdict on a check the power switch cut across, and updates on a later tick', async () => {
    const { rt, run } = updating([async (rt) => { await rt.power.set(false); await rt.power.set(true); return live('timed out'); }]);
    await rt.cliUpdates.tick();
    expect(run).not.toHaveBeenCalled();
    expect(rt.cliUpdatesState().clis.find((c) => c.provider === 'codex')?.outcome).not.toBe('postponed');
    await rt.cliUpdates.tick();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('does not update while the licence does not allow agents', async () => {
    const { rt, run } = updating([]);
    vi.spyOn(rt.licence, 'allowsAgents').mockReturnValue(false);
    await rt.cliUpdates.tick();
    expect(run).not.toHaveBeenCalled();
  });

  it('is stopped when the runtime is turned off and when it closes', async () => {
    const rt = runtime();
    const stop = vi.spyOn(rt.cliUpdates, 'stop');
    await rt.power.set(false);
    expect(stop).toHaveBeenCalledTimes(1);
    await rt.power.set(true);
    rt.close();
    runtimes.splice(runtimes.indexOf(rt), 1);
    expect(stop).toHaveBeenCalledTimes(2);
  });
});

describe('a CLI notice', () => {
  it('is kept with no project, listed, and told in the current language', async () => {
    const rt = runtime();
    rt.notices.notify(cliNotice());
    const page = rt.notices.inbox.page({});
    expect(page.notices).toHaveLength(1);
    expect(page.notices[0]).toMatchObject({ projectId: null, notice: cliNotice(), readAt: null });
    expect(page.unread).toBe(1);
    const told = rt.notices.describe(cliNotice());
    expect(told.title).toBe(m.srv_core_notice_cli_rolled_back_title({ cli: 'Codex' }));
    expect(told.body).toContain('0.200.0');
    expect(told.body).toContain('--sandbox');

    const http = await serve(rt);
    try {
      const listed = await http.call('GET', '/api/notices');
      expect(listed.body.notices[0]).toMatchObject({ projectId: null, notice: { type: 'cli' } });
    } finally {
      await http.close();
    }
  });
});

describe('the migration that lets a notice have no project', () => {
  it('keeps every notice, its id, read state and the unread index', () => {
    const id = migrations.find((entry) => entry.sql.includes('notices_new'))?.id;
    expect(id).toBeDefined();
    const db = openDatabase(':memory:', { migrations: migrations.filter((entry) => entry.id !== id) });
    db.prepare("INSERT INTO projects (id, name, repo_path, default_branch, created_at, updated_at) VALUES ('p1', 'Portal', '/tmp/portal', 'main', 'then', 'then')").run();
    const rows: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 5; i++) {
      const notice = JSON.stringify({ type: 'resumed', agent: 'Leo', subject: { kind: 'chat', projectId: 'p1', conversationId: `c${i}`, messageId: `m${i}` } });
      const event = db.prepare("INSERT INTO events (project_id, project_seq, type, payload, payload_hash, actor, created_at) VALUES ('p1', ?, 'notice.posted', ?, ?, 'system', ?) RETURNING id")
        .get(i, JSON.stringify({ notice: JSON.parse(notice) }), `h${i}`, `2026-12-0${i}T10:00:00.000Z`) as { id: number };
      const row = { id: event.id, project_id: 'p1', notice, created_at: `2026-12-0${i}T10:00:00.000Z`, read_at: i % 2 ? null : `2026-12-0${i}T11:00:00.000Z` };
      db.prepare('INSERT INTO notices (id, project_id, notice, created_at, read_at) VALUES (?, ?, ?, ?, ?)').run(row.id, row.project_id, row.notice, row.created_at, row.read_at);
      rows.push(row);
    }

    expect(migrate(db)).toEqual([id]);
    expect(db.prepare('SELECT id, project_id, notice, created_at, read_at FROM notices ORDER BY id').all()).toEqual(rows);
    const index = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'notices_unread'").get() as { sql: string } | undefined;
    expect(index?.sql).toContain('WHERE read_at IS NULL');

    const event = db.prepare("INSERT INTO events (project_id, project_seq, type, payload, payload_hash, actor, created_at) VALUES (NULL, NULL, 'notice.posted', '{}', 'h9', 'system', 'now') RETURNING id").get() as { id: number };
    db.prepare("INSERT INTO notices (id, project_id, notice, created_at) VALUES (?, NULL, '{}', 'now')").run(event.id);
    expect(db.prepare('SELECT COUNT(*) AS n FROM notices WHERE read_at IS NULL').get()).toEqual({ n: 4 });
    db.close();
  });
});

describe('the health check of a CLI held for its update', () => {
  it('keeps the last entry instead of a probe of a half-installed program', async () => {
    let held = false;
    let broken = false;
    const probeFn = vi.fn(async (adapter: { id: ProviderId }) => ({
      provider: adapter.id, installed: !(broken && adapter.id === 'codex'), version: '1.0.0', auth: { state: 'logged_in' as const, source: 'test' },
    }));
    const dir = scratchDir();
    dirs.push(dir);
    const health = new ProviderHealthService({ cwd: dir, probeFn: probeFn as never, listModelsFn: fakeListModels!, ttlMs: 0, held: (provider) => held && provider === 'codex' });
    expect((await health.get()).find((h) => h.provider === 'codex')?.installed).toBe(true);

    held = true;
    broken = true;
    expect((await health.get(true)).find((h) => h.provider === 'codex')?.installed).toBe(true);
    expect((await health.probeOne('codex')).installed).toBe(true);

    held = false;
    expect((await health.get(true)).find((h) => h.provider === 'codex')?.installed).toBe(false);
  });

  it('does not log a kept entry\'s failed sign-in check again while the CLI is held', async () => {
    let held = false;
    const probeFn = async (adapter: { id: ProviderId }) => ({ provider: adapter.id, installed: true, version: '1.0.0', auth: { state: 'error' as const, source: 'test' }, error: 'boom' });
    const dir = scratchDir();
    dirs.push(dir);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const health = new ProviderHealthService({ cwd: dir, probeFn: probeFn as never, listModelsFn: fakeListModels!, ttlMs: 0, held: (provider) => held && provider === 'codex' });
      await health.get();
      const before = warn.mock.calls.filter((call) => String(call[0]).includes('boom')).length;
      held = true;
      await health.get(true);
      expect(warn.mock.calls.filter((call) => String(call[0]).includes('boom')).length).toBe(before + 2);
    } finally {
      warn.mockRestore();
    }
  });
});
