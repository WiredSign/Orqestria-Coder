import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ManagedSshAgentGate, managedSshAgentGate } from '../src/execution/sshIsolation.ts';
import type { AgentIsolationStatus } from '@orqestria/providers';
const dirs: string[] = [];
async function home(): Promise<string> { const path = await mkdtemp(join(tmpdir(), 'orqestria-ssh-gate-')); dirs.push(path); return path; }
const supported = async (): Promise<AgentIsolationStatus> => ({ supported: true, kind: 'macos-sandbox', launcher: '/usr/bin/sandbox-exec' });
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

describe('managed SSH CLI launch gate', () => {
  it('waits for all unconfined runs and does not silently terminate them', async () => {
    const gate = new ManagedSshAgentGate(await home(), supported);
    const first = gate.acquireRun(); const second = gate.acquireRun();
    expect(first.managed).toBe(false);
    expect(await gate.enableManaged()).toEqual({ ok: false, reason: 'active_agents' });
    first.release(); first.release();
    expect(await gate.enableManaged()).toEqual({ ok: false, reason: 'active_agents' });
    second.release();
    expect(await gate.enableManaged()).toEqual({ ok: true });
    expect(gate.acquireRun().managed).toBe(true);
  });
  it('closes the race before asynchronous capability proof and preserves the marker across restart', async () => {
    let complete!: (status: AgentIsolationStatus) => void;
    const path = await home();
    const gate = new ManagedSshAgentGate(path, () => new Promise((resolve) => { complete = resolve; }));
    const enabled = gate.enableManaged();
    const concurrent = gate.acquireRun();
    expect(concurrent.managed).toBe(true);
    complete(await supported());
    expect(await enabled).toEqual({ ok: true });
    expect(new ManagedSshAgentGate(path, supported).acquireRun().managed).toBe(true);
  });
  it('fails closed when the platform cannot prove isolation', async () => {
    const gate = new ManagedSshAgentGate(await home(), async () => ({ supported: false, reason: 'launcher_missing' }));
    expect(await gate.enableManaged()).toEqual({ ok: false, reason: 'isolation_unavailable' });
    expect(gate.isManaged()).toBe(false);
  });
  it('shares a gate between setup and separate backend instances', async () => {
    const path = await home(); expect(managedSshAgentGate(path)).toBe(managedSshAgentGate(join(path, '.')));
  });
  it('stops counting a proven confined run, without releasing other pending launches', async () => {
    const gate = new ManagedSshAgentGate(await home(), supported);
    const confined = gate.acquireRun(), pending = gate.acquireRun();
    expect(await gate.enableManaged()).toEqual({ ok: false, reason: 'active_agents' });
    confined.markConfined(); confined.markConfined();
    expect(await gate.enableManaged()).toEqual({ ok: false, reason: 'active_agents' });
    pending.release();
    expect(await gate.enableManaged()).toEqual({ ok: true });
    confined.release(); confined.release();
    expect(gate.acquireRun().managed).toBe(true);
  });
});
