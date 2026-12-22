/** Checked CLI updates (docs/superpowers/specs/2026-12-13-cli-auto-update-design.md): the check, and one update with its way back. */
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { SMOKE_PROMPT, type ProbeResult, type ProviderId, type RunResult } from '@orqestria/providers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkCli, type CheckDeps, type CheckResult } from '../src/cliUpdate/check.ts';
import type { Layout, Snapshot } from '../src/cliUpdate/layout.ts';
import { CliUpdateService, type CliUpdateDeps, type CliUpdateNotice } from '../src/cliUpdate/service.ts';
import type { ExecutionRequest, ExecutionResult } from '../src/execution/backend.ts';

const temps: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(temps.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'orq-cli-update-'));
  temps.push(dir);
  return dir;
}

const BINARY = '/home/me/.local/bin/codex';
const probeOf = (version: string | null, auth: ProbeResult['auth']['state'] = 'logged_in'): ProbeResult => ({
  provider: 'codex',
  installed: version !== null,
  ...(version !== null ? { binaryPath: BINARY, version: `codex-cli ${version}` } : {}),
  auth: { state: auth, source: 'codex login status' },
});
const ran = (over: Partial<RunResult> = {}): RunResult =>
  ({ exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, cancelled: false, truncated: false, durationMs: 1, ...over }) as RunResult;

// ---------------------------------------------------------------------------------------------------
// The check

describe('checkCli', () => {
  function checkDeps(over: Partial<CheckDeps> & { answer?: string; stderr?: string } = {}) {
    const requests: ExecutionRequest[] = [];
    const deps: CheckDeps = {
      probe: async () => probeOf('1.0.0'),
      contract: async () => ['flag::--version', 'flag:exec:--json'],
      model: async () => 'small-model',
      backend: {
        name: 'cli',
        run: async (request) => {
          requests.push(request);
          expect(await readdir(request.cwd)).toEqual([]);
          return { ok: true, exitCode: 0, cancelled: false, timedOut: false, quota: [], durationMs: 1, log: '',
            answer: over.answer ?? 'OK', stderr: over.stderr ?? '' } satisfies ExecutionResult;
        },
      },
      scratchDir: '',
      ...over,
    };
    return { deps, requests };
  }

  it('passes a signed-in CLI that keeps its calls and answers the tiny call, with deprecations as warnings', async () => {
    const { deps, requests } = checkDeps({ stderr: 'note: loading\nwarning: --foo is deprecated, use --bar\n' });
    deps.scratchDir = await temp();
    const result = await checkCli('codex', ['flag::--version'], deps);
    expect(result).toEqual({ ok: true, missing: [], snapshot: ['flag::--version', 'flag:exec:--json'], warnings: ['warning: --foo is deprecated, use --bar'] });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ mode: 'read_only', prompt: SMOKE_PROMPT, model: 'small-model', timeoutMs: 180_000 });
    expect(requests[0]!.agent.provider).toBe('codex');
    // The scratch folder is gone afterwards.
    expect(await readdir(deps.scratchDir)).toEqual([]);
  });

  it('fails a signed-out CLI without asking it anything else', async () => {
    const contract = vi.fn(async () => []);
    const { deps, requests } = checkDeps({ probe: async () => probeOf('1.0.0', 'logged_out'), contract });
    deps.scratchDir = await temp();
    expect(await checkCli('codex', null, deps)).toMatchObject({ ok: false, failed: 'auth' });
    expect(contract).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
  });

  it('fails on what the old version showed and the new one lacks, and on help it cannot read, without a model call', async () => {
    const { deps, requests } = checkDeps();
    deps.scratchDir = await temp();
    const dropped = await checkCli('codex', ['flag::--version', 'flag:exec:--json', 'flag:exec:--ephemeral'], deps);
    expect(dropped).toMatchObject({ ok: false, failed: 'contract', missing: ['flag:exec:--ephemeral'] });
    deps.contract = async () => { throw new Error('codex exec --help: nothing readable in the answer'); };
    const unreadable = await checkCli('codex', ['flag::--version'], deps);
    expect(unreadable).toMatchObject({ ok: false, failed: 'contract', error: 'codex exec --help: nothing readable in the answer' });
    expect(requests).toHaveLength(0);
  });

  it('fails when the tiny call does not answer OK', async () => {
    const { deps } = checkDeps({ answer: 'I cannot help with that.' });
    deps.scratchDir = await temp();
    expect(await checkCli('codex', null, deps)).toMatchObject({ ok: false, failed: 'live' });
  });
});

// ---------------------------------------------------------------------------------------------------
// The service, against a fake machine

/** One CLI on a fake machine: what is installed, what `update` brings, and which versions fail the check. */
class Machine {
  version: string | null = '1.0.0';
  auth: ProbeResult['auth']['state'] = 'logged_in';
  next = '1.1.0';
  latest: string | null = '1.1.0';
  /** Versions that fail the check. */
  broken = new Set<string>();
  available = true;
  holdFree = true;
  may = true;
  snapshotFails = false;
  restoreFails = 0;
  clock = Date.parse('2026-12-13T10:00:00Z');
  readonly log: string[] = [];
  readonly notices: CliUpdateNotice[] = [];
  holds = 0;
  released = 0;
  /** Set by `update`: whether it hangs after installing (a restart in the middle). */
  hangAfterUpdate = false;
  /** Run inside `restore`, after the old version is back. */
  onRestore?: () => void;
  /** `update` exits with this code (and still installs `next`). */
  updateExit = 0;
  /** `restore` waits for this before it does anything. */
  restoreGate?: Promise<void>;
  /** Run when the hold is granted. */
  onHold?: () => void;
  /** The next probes answer with a failed sign-in check. */
  probeErrors = 0;
  /** Run after `update` installed `next`, with how many updates ran. */
  afterUpdate?: (count: number) => void;
}

function deps(machine: Machine, stateFile: string, over: Partial<CliUpdateDeps> = {}): CliUpdateDeps {
  const layout: Layout = {
    async snapshot() {
      machine.log.push('snapshot');
      if (machine.snapshotFails) throw new Error('no room to keep the old version');
      return { kind: 'link', link: '/home/me/.local/bin/codex', target: `/versions/${machine.version}` } satisfies Snapshot;
    },
  };
  return {
    providers: ['codex'],
    probe: async (provider: ProviderId) => {
      machine.log.push(`probe:${provider}`);
      if (machine.probeErrors > 0) {
        machine.probeErrors--;
        return probeOf(machine.version, 'error');
      }
      return probeOf(machine.version, machine.auth);
    },
    monitor: {
      isAvailable: () => machine.available,
      holdForUpdate: () => {
        if (!machine.holdFree) return null;
        machine.holds++;
        machine.onHold?.();
        return () => { machine.released++; };
      },
    },
    layout: async () => layout,
    restore: async (snapshot) => {
      machine.log.push('restore');
      if (machine.restoreGate) await machine.restoreGate;
      if (machine.restoreFails > 0) {
        machine.restoreFails--;
        throw new Error('the kept copy is gone');
      }
      if (snapshot.kind === 'link') machine.version = basename(snapshot.target);
      machine.onRestore?.();
    },
    latest: async () => {
      machine.log.push('latest');
      return machine.latest;
    },
    check: async (_provider, baseline): Promise<CheckResult> => {
      machine.log.push(`check:${machine.version}`);
      const snapshot = ['flag::--version', 'flag:exec:--json'];
      if (machine.version && machine.broken.has(machine.version)) {
        return { ok: false, failed: 'contract', missing: ['flag:exec:--json'], snapshot: ['flag::--version'], warnings: [] };
      }
      return { ok: true, missing: [], snapshot: baseline ? [...new Set([...baseline, ...snapshot])] : snapshot, warnings: [] };
    },
    run: async (binary, args) => {
      machine.log.push(`run:${basename(binary)} ${args.join(' ')}`);
      if (args[0] === 'update') {
        machine.version = machine.next;
        machine.afterUpdate?.(machine.log.filter((line) => line.endsWith(' update')).length);
        if (machine.hangAfterUpdate) return new Promise<RunResult>(() => undefined);
        if (machine.updateExit) return ran({ exitCode: machine.updateExit, stderr: 'download failed' });
      }
      return ran();
    },
    notify: (notice) => { machine.notices.push(notice); },
    stateFile,
    cwd: '/tmp',
    mayUpdate: () => machine.may,
    now: () => machine.clock,
    ...over,
  };
}

async function service(machine: Machine, over: Partial<CliUpdateDeps> = {}): Promise<{ svc: CliUpdateService; stateFile: string }> {
  const stateFile = join(await temp(), 'cli-updates', 'state.json');
  return { svc: new CliUpdateService(deps(machine, stateFile, over)), stateFile };
}
const DAY = 24 * 60 * 60_000;
const codex = (svc: CliUpdateService) => svc.status().find((status) => status.provider === 'codex')!;
const updates = (machine: Machine) => machine.log.filter((line) => line === 'run:codex update').length;

describe('CliUpdateService', () => {
  it('updates an idle CLI and keeps a version that passes', async () => {
    const machine = new Machine();
    const { svc, stateFile } = await service(machine);
    await svc.tick();
    expect(machine.version).toBe('1.1.0');
    expect(codex(svc)).toMatchObject({ provider: 'codex', version: '1.1.0', outcome: 'updated', at: new Date(machine.clock).toISOString() });
    // The old version was checked first, kept, then the update ran and the new one was checked.
    expect(machine.log.filter((line) => !line.startsWith('probe'))).toEqual(['latest', 'check:1.0.0', 'snapshot', 'run:codex update', 'check:1.1.0']);
    expect(machine.holds).toBe(1);
    expect(machine.released).toBe(1);
    expect(machine.notices).toEqual([]);
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    expect(state.codex).toMatchObject({ version: '1.1.0', bad: [], outcome: 'updated' });
    expect(state.codex.inProgress).toBeUndefined();
    // Nothing newer the next day: nothing runs.
    machine.clock += DAY + 1;
    machine.log.length = 0;
    await svc.tick();
    expect(updates(machine)).toBe(0);
    expect(codex(svc).outcome).toBe('updated');
  });

  it('restores and marks bad a version that drops a flag, and tries the next one', async () => {
    const machine = new Machine();
    machine.broken.add('1.1.0');
    const { svc } = await service(machine);
    await svc.tick();
    expect(machine.version).toBe('1.0.0');
    expect(codex(svc)).toMatchObject({ version: '1.0.0', outcome: 'rolled_back' });
    expect(codex(svc).detail).toContain('flag:exec:--json');
    expect(machine.notices).toEqual([{ provider: 'codex', what: 'rolled_back', version: '1.1.0', missing: ['flag:exec:--json'] }]);
    expect(machine.released).toBe(machine.holds);
    // The bad version is not tried again.
    machine.clock += DAY + 1;
    machine.log.length = 0;
    await svc.tick();
    expect(updates(machine)).toBe(0);
    // A later one is.
    machine.clock += DAY + 1;
    machine.latest = machine.next = '1.2.0';
    await svc.tick();
    expect(machine.version).toBe('1.2.0');
    expect(codex(svc).outcome).toBe('updated');
  });

  it('goes forward again when the restored old version also fails', async () => {
    const machine = new Machine();
    machine.broken.add('1.1.0');
    machine.onRestore = () => machine.broken.add('1.0.0');
    const { svc, stateFile } = await service(machine);
    await svc.tick();
    expect(machine.version).toBe('1.1.0');
    expect(updates(machine)).toBe(2);
    expect(codex(svc)).toMatchObject({ version: '1.1.0', outcome: 'went_forward' });
    expect(machine.notices).toEqual([{ provider: 'codex', what: 'went_forward', version: '1.1.0', missing: ['flag:exec:--json'] }]);
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    expect(state.codex.bad).toEqual([]);
    expect(state.codex.inProgress).toBeUndefined();
    expect(machine.released).toBe(machine.holds);
  });

  it('does not revert a change it did not make, and says what failed', async () => {
    const machine = new Machine();
    machine.latest = '1.0.0';
    const { svc } = await service(machine);
    await svc.tick();
    expect(codex(svc).version).toBe('1.0.0');
    // The CLI's own updater, or the person, installs a version that fails the check.
    machine.version = '1.1.0';
    machine.broken.add('1.1.0');
    machine.log.length = 0;
    await svc.tick();
    expect(machine.log).not.toContain('restore');
    expect(machine.version).toBe('1.1.0');
    expect(codex(svc)).toMatchObject({ version: '1.1.0', outcome: 'broken_elsewhere' });
    expect(codex(svc).detail).toEqual(expect.arrayContaining(['contract', 'flag:exec:--json']));
    expect(machine.notices).toEqual([{ provider: 'codex', what: 'broken_elsewhere', version: '1.1.0', missing: ['flag:exec:--json'] }]);
    // Told once, not on every tick.
    await svc.tick();
    expect(machine.notices).toHaveLength(1);
  });

  it('keeps a downgrade until something newer than the version left', async () => {
    const machine = new Machine();
    machine.version = '1.2.0';
    machine.latest = '1.2.0';
    const { svc } = await service(machine);
    await svc.tick();
    // The person goes back to 1.0.0.
    machine.version = '1.0.0';
    machine.clock += DAY + 1;
    machine.log.length = 0;
    await svc.tick();
    expect(machine.log).toContain('check:1.0.0');
    expect(updates(machine)).toBe(0);
    expect(machine.notices).toEqual([]);
    expect(codex(svc).version).toBe('1.0.0');
    // 1.2.0 is what they left: not brought back. 1.3.0 is newer.
    machine.clock += DAY + 1;
    await svc.tick();
    expect(updates(machine)).toBe(0);
    machine.clock += DAY + 1;
    machine.latest = machine.next = '1.3.0';
    await svc.tick();
    expect(machine.version).toBe('1.3.0');
    expect(codex(svc).outcome).toBe('updated');
  });

  it('restores after a restart in the middle of an update', async () => {
    const machine = new Machine();
    machine.broken.add('1.1.0');
    machine.hangAfterUpdate = true;
    const { svc, stateFile } = await service(machine);
    void svc.tick();
    await vi.waitFor(() => expect(machine.version).toBe('1.1.0'));
    // The runtime ends here. A new one on the same state finds the update in progress.
    machine.hangAfterUpdate = false;
    machine.log.length = 0;
    const again = new CliUpdateService(deps(machine, stateFile));
    await again.tick();
    expect(machine.log).not.toContain('snapshot');
    expect(machine.log).toContain('restore');
    expect(machine.version).toBe('1.0.0');
    expect(codex(again)).toMatchObject({ version: '1.0.0', outcome: 'rolled_back' });
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    expect(state.codex.bad).toEqual(['1.1.0']);
    expect(state.codex.inProgress).toBeUndefined();
  });

  it('does not swallow a restore that fails: reports it, keeps the update open and restores on a later tick', async () => {
    const machine = new Machine();
    machine.broken.add('1.1.0');
    machine.restoreFails = 1;
    const { svc, stateFile } = await service(machine);
    await svc.tick();
    expect(codex(svc).outcome).toBe('broken_elsewhere');
    expect(codex(svc).detail.join(' ')).toContain('the kept copy is gone');
    expect(machine.notices.map((notice) => notice.what)).toEqual(['broken_elsewhere']);
    expect(JSON.parse(await readFile(stateFile, 'utf8')).codex.inProgress).toMatchObject({ from: '1.0.0', to: '1.1.0' });
    expect(machine.released).toBe(machine.holds);
    // The next tick goes straight to the restore: the new version already failed, no second check of it.
    machine.log.length = 0;
    await svc.tick();
    expect(machine.log).not.toContain('check:1.1.0');
    expect(machine.log).not.toContain('snapshot');
    expect(machine.version).toBe('1.0.0');
    expect(codex(svc).outcome).toBe('rolled_back');
    expect(JSON.parse(await readFile(stateFile, 'utf8')).codex.bad).toEqual(['1.1.0']);
  });

  it('never runs update when the snapshot cannot be made', async () => {
    const machine = new Machine();
    machine.snapshotFails = true;
    const { svc, stateFile } = await service(machine);
    await svc.tick();
    expect(updates(machine)).toBe(0);
    expect(machine.version).toBe('1.0.0');
    expect(codex(svc).outcome).toBe('postponed');
    expect(codex(svc).detail.join(' ')).toContain('no room to keep the old version');
    expect(JSON.parse(await readFile(stateFile, 'utf8')).codex.inProgress).toBeUndefined();
    expect(machine.released).toBe(machine.holds);
  });

  it('postpones for a paused, held or signed-out CLI without marking anything', async () => {
    const machine = new Machine();
    machine.available = false;
    const { svc, stateFile } = await service(machine);
    await svc.tick();
    expect(codex(svc).outcome).toBe('postponed');
    expect(machine.holds).toBe(0);
    expect(machine.log.some((line) => line.startsWith('check'))).toBe(false);
    machine.available = true;
    machine.auth = 'logged_out';
    await svc.tick();
    expect(codex(svc).outcome).toBe('postponed');
    expect(machine.holds).toBe(0);
    // Busy: the hold is refused, so it waits for the next tick.
    machine.auth = 'logged_in';
    machine.holdFree = false;
    await svc.tick();
    expect(updates(machine)).toBe(0);
    expect(JSON.parse(await readFile(stateFile, 'utf8')).codex.bad).toEqual([]);
    // Idle again, within the same day: it goes ahead without looking the version up again.
    machine.holdFree = true;
    await svc.tick();
    expect(machine.log.filter((line) => line === 'latest')).toHaveLength(1);
    expect(machine.version).toBe('1.1.0');
  });

  it('waits a day after a baseline that fails', async () => {
    const machine = new Machine();
    machine.broken.add('1.0.0');
    const { svc } = await service(machine);
    await svc.tick();
    expect(codex(svc).outcome).toBe('postponed');
    expect(updates(machine)).toBe(0);
    expect(machine.log).not.toContain('snapshot');
    machine.broken.clear();
    machine.clock += 60 * 60_000;
    await svc.tick();
    expect(updates(machine)).toBe(0);
    machine.clock += DAY;
    await svc.tick();
    expect(machine.version).toBe('1.1.0');
  });

  it('records not_updated when the version did not change', async () => {
    const machine = new Machine();
    machine.next = '1.0.0';
    const { svc, stateFile } = await service(machine);
    await svc.tick();
    expect(codex(svc)).toMatchObject({ version: '1.0.0', outcome: 'not_updated' });
    expect(machine.log).not.toContain('restore');
    expect(JSON.parse(await readFile(stateFile, 'utf8')).codex.inProgress).toBeUndefined();
    // The next hourly tick neither holds the CLI, checks it nor runs the update again: that waits for the next lookup.
    const holds = machine.holds;
    machine.clock += 60 * 60_000;
    machine.log.length = 0;
    await svc.tick();
    expect(machine.holds).toBe(holds);
    expect(machine.log.filter((line) => !line.startsWith('probe'))).toEqual([]);
    machine.clock += DAY;
    await svc.tick();
    expect(machine.log).toContain('latest');
    expect(updates(machine)).toBe(1);
  });

  it('waits for the next lookup after an open update ended without a new version', async () => {
    for (const where of ['restart', 'restore'] as const) {
      const machine = new Machine();
      machine.next = '1.0.0';
      let svc: CliUpdateService;
      if (where === 'restart') {
        const { again } = await interrupted(machine);
        svc = again();
      } else {
        machine.updateExit = 1;
        machine.restoreFails = 1;
        svc = (await service(machine)).svc;
        await svc.tick();
        expect(codex(svc).outcome, where).toBe('broken_elsewhere');
      }
      await svc.tick();
      expect(codex(svc).outcome, where).toBe('not_updated');
      const holds = machine.holds;
      machine.clock += 60 * 60_000;
      machine.log.length = 0;
      await svc.tick();
      expect(machine.holds, where).toBe(holds);
      expect(machine.log.filter((line) => !line.startsWith('probe')), where).toEqual([]);
    }
  });

  it('does not look up or update on a runtime that may not update, but still checks a change', async () => {
    const machine = new Machine();
    machine.may = false;
    const { svc } = await service(machine);
    await svc.tick();
    expect(machine.log).not.toContain('latest');
    expect(updates(machine)).toBe(0);
    machine.version = '1.1.0';
    machine.broken.add('1.1.0');
    await svc.tick();
    expect(codex(svc).outcome).toBe('broken_elsewhere');
    expect(machine.log).not.toContain('restore');
    expect(machine.notices).toHaveLength(1);
  });

  it('says not_managed for an install it cannot restore', async () => {
    const machine = new Machine();
    const { svc } = await service(machine, { layout: async () => null });
    await svc.tick();
    expect(codex(svc).outcome).toBe('not_managed');
    expect(machine.holds).toBe(0);
    expect(updates(machine)).toBe(0);
  });

  it('releases the hold and ends the tick when a step under it hangs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const machine = new Machine();
    const hanging: Layout = { snapshot: () => new Promise<Snapshot>(() => undefined) };
    const { svc } = await service(machine, { layout: async () => hanging });
    const tick = svc.tick();
    await vi.waitFor(() => expect(machine.holds).toBe(1));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await tick;
    expect(machine.released).toBe(1);
    expect(updates(machine)).toBe(0);
    expect(codex(svc).outcome).toBe('postponed');
  });

  it('does nothing on a state file it cannot read, which may record an open update', async () => {
    const machine = new Machine();
    const stateFile = join(await temp(), 'cli-updates', 'state.json');
    await mkdir(join(stateFile, '..'), { recursive: true });
    await writeFile(stateFile, '{"codex":{"inProgress":');
    const svc = new CliUpdateService(deps(machine, stateFile));
    await svc.tick();
    expect(machine.log).toEqual([]);
    expect(await readFile(stateFile, 'utf8')).toBe('{"codex":{"inProgress":');
    expect(codex(svc).detail.join(' ')).toContain(stateFile);
  });

  /** An update interrupted after it installed `next`, and a fresh service on its state. */
  async function interrupted(machine: Machine): Promise<{ again: () => CliUpdateService; stateFile: string }> {
    machine.hangAfterUpdate = true;
    const { svc, stateFile } = await service(machine);
    void svc.tick();
    await vi.waitFor(() => expect(machine.log).toContain('run:codex update'));
    machine.hangAfterUpdate = false;
    machine.log.length = 0;
    return { again: () => new CliUpdateService(deps(machine, stateFile)), stateFile };
  }

  it('restores without a check a CLI the interrupted update left uninstalled or failing its sign-in check', async () => {
    for (const leave of ['uninstalled', 'error'] as const) {
      const machine = new Machine();
      const { again, stateFile } = await interrupted(machine);
      if (leave === 'uninstalled') machine.version = null; else machine.auth = 'error';
      machine.onRestore = () => { machine.auth = 'logged_in'; };
      const svc = again();
      await svc.tick();
      expect(machine.log, leave).toContain('restore');
      expect(machine.log, leave).not.toContain('check:1.1.0');
      expect(machine.version, leave).toBe('1.0.0');
      expect(codex(svc).outcome, leave).toBe('rolled_back');
      expect(JSON.parse(await readFile(stateFile, 'utf8')).codex.inProgress, leave).toBeUndefined();
    }
  });

  it('waits, without a notice, when the interrupted update left a readable new version signed out', async () => {
    const machine = new Machine();
    const { again, stateFile } = await interrupted(machine);
    machine.auth = 'logged_out';
    const svc = again();
    await svc.tick();
    await svc.tick();
    expect(machine.log).not.toContain('restore');
    // Signing in is the person's own step; no notice says the version may fail Orqestria's check.
    expect(machine.notices).toEqual([]);
    expect(codex(svc).outcome).toBe('postponed');
    expect(JSON.parse(await readFile(stateFile, 'utf8')).codex.inProgress).toMatchObject({ from: '1.0.0', to: '1.1.0' });
  });

  it('finishes an open update on a runtime that may not update, without going forward', async () => {
    const machine = new Machine();
    machine.broken.add('1.1.0');
    const { again } = await interrupted(machine);
    machine.may = false;
    const svc = again();
    await svc.tick();
    expect(machine.version).toBe('1.0.0');
    expect(codex(svc).outcome).toBe('rolled_back');
    // The old one failing too: put back, told, but not updated again here.
    const other = new Machine();
    other.broken.add('1.1.0');
    other.onRestore = () => other.broken.add('1.0.0');
    const second = await interrupted(other);
    other.may = false;
    const svc2 = second.again();
    await svc2.tick();
    expect(updates(other)).toBe(0);
    expect(other.version).toBe('1.0.0');
    expect(codex(svc2).outcome).toBe('broken_elsewhere');
  });

  it('restores after an update that failed without changing the version', async () => {
    const machine = new Machine();
    machine.next = '1.0.0';
    machine.updateExit = 1;
    const { svc, stateFile } = await service(machine);
    await svc.tick();
    expect(machine.log).toContain('restore');
    expect(codex(svc).outcome).toBe('not_updated');
    expect(codex(svc).detail.join(' ')).toContain('exit 1');
    expect(JSON.parse(await readFile(stateFile, 'utf8')).codex.inProgress).toBeUndefined();
  });

  it('keeps the update open when going forward again does not leave a new version', async () => {
    const machine = new Machine();
    machine.broken.add('1.1.0');
    machine.onRestore = () => { machine.broken.add('1.0.0'); machine.next = '1.0.0'; };
    const { svc, stateFile } = await service(machine);
    await svc.tick();
    expect(machine.log).not.toContain('run: update');
    expect(codex(svc).outcome).toBe('broken_elsewhere');
    expect(JSON.parse(await readFile(stateFile, 'utf8')).codex.inProgress).toMatchObject({ from: '1.0.0', to: '1.1.0' });
  });

  it('does not start another file step on a CLI while one that timed out still runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const machine = new Machine();
    machine.broken.add('1.1.0');
    let open!: () => void;
    machine.restoreGate = new Promise<void>((resolve) => { open = resolve; });
    const { svc } = await service(machine);
    const tick = svc.tick();
    await vi.waitFor(() => expect(machine.log).toContain('restore'));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await tick;
    expect(codex(svc).outcome).toBe('broken_elsewhere');
    await svc.tick();
    expect(machine.log.filter((line) => line === 'restore')).toHaveLength(1);
    open();
    machine.restoreGate = undefined;
    await vi.waitFor(() => expect(machine.version).toBe('1.0.0'));
    await new Promise((resolve) => setImmediate(resolve));
    await svc.tick();
    expect(codex(svc).outcome).toBe('rolled_back');
  });

  it('checks again a day after going forward, and clears it when the check passes', async () => {
    const machine = new Machine();
    machine.broken.add('1.1.0');
    machine.onRestore = () => machine.broken.add('1.0.0');
    const { svc } = await service(machine);
    await svc.tick();
    expect(codex(svc).outcome).toBe('went_forward');
    machine.broken.clear();
    machine.clock += 60 * 60_000;
    machine.log.length = 0;
    await svc.tick();
    expect(machine.log.some((line) => line.startsWith('check'))).toBe(false);
    machine.clock += DAY;
    await svc.tick();
    expect(machine.log).toContain('check:1.1.0');
    expect(codex(svc).outcome).toBe('current');
  });

  it('looks up again only a day after a lookup that failed', async () => {
    const machine = new Machine();
    let calls = 0;
    const { svc } = await service(machine, { latest: async () => { calls++; throw new Error('offline'); } });
    await svc.tick();
    machine.clock += 60 * 60_000;
    await svc.tick();
    expect(calls).toBe(1);
  });

  it('does not update when the CLI changed between the look and the hold', async () => {
    const machine = new Machine();
    machine.onHold = () => { machine.version = '1.0.5'; };
    const { svc } = await service(machine);
    await svc.tick();
    expect(updates(machine)).toBe(0);
    expect(machine.log).not.toContain('snapshot');
    expect(machine.released).toBe(machine.holds);
  });

  it('starts at once when the state holds an open update', async () => {
    const machine = new Machine();
    machine.broken.add('1.1.0');
    const { again } = await interrupted(machine);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const svc = again();
    svc.start();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(machine.log).toContain('restore'));
    svc.stop();
  });

  it('lets go of an open update when someone else installed a newer version meanwhile', async () => {
    const machine = new Machine();
    machine.broken.add('1.1.0');
    machine.restoreFails = 1;
    const { svc, stateFile } = await service(machine);
    await svc.tick();
    expect(codex(svc).outcome).toBe('broken_elsewhere');
    machine.version = '1.2.0';
    machine.log.length = 0;
    await svc.tick();
    expect(machine.log).not.toContain('restore');
    expect(machine.version).toBe('1.2.0');
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    expect(state.codex.inProgress).toBeUndefined();
    expect(state.codex.bad).toEqual([]);
    await svc.tick();
    expect(machine.log).toContain('check:1.2.0');
  });

  it('checks a failing CLI again the next day even when a later outcome replaced it', async () => {
    const machine = new Machine();
    machine.latest = '1.2.0';
    const { svc } = await service(machine, { layout: async () => null });
    await svc.tick();
    machine.version = '1.1.0';
    machine.broken.add('1.1.0');
    await svc.tick();
    expect(codex(svc).outcome).toBe('broken_elsewhere');
    await svc.tick();
    expect(codex(svc).outcome).toBe('not_managed');
    machine.broken.clear();
    machine.clock += DAY + 1;
    machine.log.length = 0;
    await svc.tick();
    expect(machine.log).toContain('check:1.1.0');
    machine.clock += DAY + 1;
    machine.log.length = 0;
    await svc.tick();
    expect(machine.log).not.toContain('check:1.1.0');
  });

  it('does not mark bad or report a rollback of a version that never installed', async () => {
    const machine = new Machine();
    machine.next = '1.0.0';
    machine.updateExit = 1;
    machine.restoreFails = 1;
    const { svc, stateFile } = await service(machine);
    await svc.tick();
    expect(codex(svc).outcome).toBe('broken_elsewhere');
    await svc.tick();
    expect(codex(svc).outcome).toBe('not_updated');
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    expect(state.codex.bad).toEqual([]);
    expect(state.codex.inProgress).toBeUndefined();
    expect(machine.notices.map((notice) => notice.what)).toEqual(['broken_elsewhere']);
  });

  it('probes again before treating a CLI found after a restart as broken', async () => {
    const machine = new Machine();
    const { again, stateFile } = await interrupted(machine);
    machine.probeErrors = 1;
    const svc = again();
    await svc.tick();
    expect(machine.log).not.toContain('restore');
    expect(codex(svc)).toMatchObject({ version: '1.1.0', outcome: 'updated' });
    expect(JSON.parse(await readFile(stateFile, 'utf8')).codex.bad).toEqual([]);
  });

  it('tries going forward again at most once a day', async () => {
    const machine = new Machine();
    machine.broken.add('1.1.0');
    machine.onRestore = () => { machine.broken.add('1.0.0'); machine.next = '1.0.0'; };
    const { svc } = await service(machine);
    await svc.tick();
    expect(codex(svc).outcome).toBe('broken_elsewhere');
    machine.onRestore = undefined;
    machine.clock += 60 * 60_000;
    machine.log.length = 0;
    await svc.tick();
    expect(machine.log.filter((line) => line === 'restore' || line.startsWith('check') || line === 'run:codex update')).toEqual([]);
    machine.clock += DAY;
    machine.next = '1.2.0';
    await svc.tick();
    expect(updates(machine)).toBe(1);
    expect(codex(svc)).toMatchObject({ version: '1.2.0', outcome: 'went_forward' });
  });

  it('does not mark bad a version a restarted update never installed, also when the first restore fails', async () => {
    const machine = new Machine();
    machine.next = '1.0.0';
    const { again, stateFile } = await interrupted(machine);
    machine.restoreFails = 1;
    const svc = again();
    await svc.tick();
    expect(codex(svc).outcome).toBe('broken_elsewhere');
    await svc.tick();
    expect(codex(svc).outcome).toBe('not_updated');
    expect(JSON.parse(await readFile(stateFile, 'utf8')).codex.bad).toEqual([]);
    expect(machine.notices.map((notice) => notice.what)).not.toContain('rolled_back');
  });

  it('keeps an open update whose new version is still installed after a restore failed on restart', async () => {
    const machine = new Machine();
    const { again, stateFile } = await interrupted(machine);
    machine.auth = 'error';
    machine.restoreFails = 1;
    machine.onRestore = () => { machine.auth = 'logged_in'; };
    const svc = again();
    await svc.tick();
    expect(codex(svc).outcome).toBe('broken_elsewhere');
    expect(machine.version).toBe('1.1.0');
    await svc.tick();
    expect(machine.version).toBe('1.0.0');
    expect(codex(svc).outcome).toBe('rolled_back');
    expect(JSON.parse(await readFile(stateFile, 'utf8')).codex.bad).toEqual(['1.1.0']);
  });

  it('puts the old version back right after going forward again fails, and keeps that recorded first', async () => {
    const machine = new Machine();
    machine.broken.add('1.1.0');
    machine.onRestore = () => machine.broken.add('1.0.0');
    let installedDuringForward: unknown = 'unread';
    const { svc, stateFile } = await service(machine);
    machine.afterUpdate = (count) => {
      if (count !== 2) return;
      installedDuringForward = JSON.parse(readFileSync(stateFile, 'utf8')).codex.inProgress.installed;
      machine.version = null;
    };
    await svc.tick();
    expect(installedDuringForward).toBe('1.0.0');
    expect(machine.version).toBe('1.0.0');
    expect(machine.log.filter((line) => line === 'restore')).toHaveLength(2);
    expect(codex(svc).outcome).toBe('broken_elsewhere');
    expect(JSON.parse(await readFile(stateFile, 'utf8')).codex.inProgress).toMatchObject({ installed: '1.0.0' });
  });

  it('retries the restore next tick when going forward again leaves the old version and the restore after it fails', async () => {
    const machine = new Machine();
    machine.broken.add('1.1.0');
    machine.onRestore = () => machine.broken.add('1.0.0');
    const { svc } = await service(machine);
    machine.afterUpdate = (count) => {
      if (count !== 2) return;
      // The forward attempt pruned files but the version still reads as the old one; the restore after it fails.
      machine.version = '1.0.0';
      machine.restoreFails = 1;
      machine.onRestore = undefined;
      machine.broken.delete('1.0.0');
    };
    await svc.tick();
    expect(codex(svc).outcome).toBe('broken_elsewhere');
    expect(machine.log.filter((line) => line === 'restore')).toHaveLength(2);
    await svc.tick();
    expect(machine.log.filter((line) => line === 'restore')).toHaveLength(3);
    expect(codex(svc).outcome).toBe('rolled_back');
  });

  it('marks bad, and names, the version the update actually installed', async () => {
    const machine = new Machine();
    machine.latest = '1.1.0';
    machine.next = '1.1.5';
    machine.broken.add('1.1.5');
    const { svc, stateFile } = await service(machine);
    await svc.tick();
    expect(machine.version).toBe('1.0.0');
    expect(JSON.parse(await readFile(stateFile, 'utf8')).codex.bad).toEqual(['1.1.5']);
    expect(machine.notices).toEqual([{ provider: 'codex', what: 'rolled_back', version: '1.1.5', missing: ['flag:exec:--json'] }]);
    expect(codex(svc).detail[0]).toBe('1.1.5');
  });

  it('does not let a postponed update hide a CLI that fails its check', async () => {
    const machine = new Machine();
    machine.latest = '1.0.0';
    const { svc } = await service(machine);
    await svc.tick();
    machine.version = '1.1.0';
    machine.broken.add('1.1.0');
    await svc.tick();
    expect(codex(svc).outcome).toBe('broken_elsewhere');
    // A newer release is out, but the CLI is busy elsewhere: postponed, the failure stays what is shown.
    machine.latest = '1.2.0';
    machine.next = '1.2.0';
    machine.available = false;
    machine.clock += DAY + 1;
    await svc.tick();
    expect(codex(svc).outcome).toBe('broken_elsewhere');
    // Free again a day later, the baseline fails (the CLI is still broken): still the failure.
    machine.available = true;
    machine.clock += DAY + 1;
    await svc.tick();
    expect(updates(machine)).toBe(0);
    expect(codex(svc).outcome).toBe('broken_elsewhere');
  });

  it('does not go forward again where the install is no longer one it updates', async () => {
    const machine = new Machine();
    machine.broken.add('1.1.0');
    machine.onRestore = () => machine.broken.add('1.0.0');
    let managed = true;
    const layout: Layout = { snapshot: async () => ({ kind: 'link', link: BINARY, target: `/versions/${machine.version}` }) };
    const { svc, stateFile } = await service(machine, { layout: async () => (managed ? layout : null) });
    machine.afterUpdate = () => { managed = false; };
    await svc.tick();
    expect(updates(machine)).toBe(1);
    expect(machine.version).toBe('1.0.0');
    expect(codex(svc).outcome).toBe('broken_elsewhere');
    expect(JSON.parse(await readFile(stateFile, 'utf8')).codex.inProgress).toBeUndefined();
  });

  describe('an update left open by a crash or quit', () => {
    it('holds the CLI from construction, before anything else can take it, and its first tick uses that hold', async () => {
      const machine = new Machine();
      machine.broken.add('1.1.0');
      const { again } = await interrupted(machine);
      // The interrupted runtime's own hold ended with it; only the new one's are counted.
      const [holds, released] = [machine.holds, machine.released];
      const svc = again();
      svc.holdOpenUpdates();
      expect(machine.holds).toBe(holds + 1);
      // Something else asking now is refused: the monitor's hold is taken.
      machine.holdFree = false;
      await svc.tick();
      expect(machine.log).toContain('restore');
      expect(machine.version).toBe('1.0.0');
      expect(machine.holds).toBe(holds + 1);
      expect(machine.released).toBe(released + 1);
    });

    it('lets go of that hold when the CLI is not available, when stopped, and when no tick comes', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      for (const end of ['unavailable', 'stop', 'no tick'] as const) {
        const machine = new Machine();
        const { again } = await interrupted(machine);
        const svc = again();
        const released = machine.released;
        svc.holdOpenUpdates();
        expect(machine.released, end).toBe(released);
        if (end === 'unavailable') {
          machine.available = false;
          await svc.tick();
          expect(machine.log, end).not.toContain('restore');
        } else if (end === 'stop') svc.stop();
        else await vi.advanceTimersByTimeAsync(15 * 60_000);
        expect(machine.released, end).toBe(released + 1);
      }
    });

    it('takes no hold without an open update or on a state it cannot read', async () => {
      const machine = new Machine();
      const { svc } = await service(machine);
      svc.holdOpenUpdates();
      expect(machine.holds).toBe(0);
      const stateFile = join(await temp(), 'state.json');
      await writeFile(stateFile, '{"codex":{"inProgress":');
      new CliUpdateService(deps(machine, stateFile)).holdOpenUpdates();
      expect(machine.holds).toBe(0);
    });

    it('tries again within minutes while the update stays open, hourly once it is done', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const machine = new Machine();
      machine.broken.add('1.1.0');
      const { again, stateFile } = await interrupted(machine);
      machine.holdFree = false;
      const svc = again();
      svc.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(machine.log).not.toContain('restore');
      machine.holdFree = true;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(() => expect(codex(svc).outcome).toBe('rolled_back'));
      await vi.waitFor(async () => expect(JSON.parse(await readFile(stateFile, 'utf8')).codex.inProgress).toBeUndefined());
      await new Promise((resolve) => setImmediate(resolve));
      machine.log.length = 0;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(machine.log).toEqual([]);
      svc.stop();
    });
  });

  it('never throws from a tick, and runs one at a time', async () => {
    const machine = new Machine();
    const { svc } = await service(machine, { latest: async () => { throw new Error('offline'); } });
    await expect(Promise.all([svc.tick(), svc.tick()])).resolves.toBeDefined();
    expect(machine.log.filter((line) => line.startsWith('probe'))).toHaveLength(1);
    expect(machine.released).toBe(machine.holds);
  });
});
