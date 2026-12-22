/**
 * Licence-protection incidents (AI reverse-engineering & licence protection). A scratch data folder, a
 * fake clock and an in-memory send stand in for the disk, time and the network, so nothing leaves the
 * machine. Covers: recording and the local log, offline queue and retry, per-release dedup, the canary,
 * the licence-anomaly mapping, and that only the activation-equivalent data is reported.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Codesign } from '../src/licence/integrity.ts';
import { licenceSignal, ProtectionService, releaseProvenance, type IncidentReport } from '../src/licence/protection.ts';
import type { LicenceState } from '../src/licence/service.ts';
import type { RuntimeVersion } from '../src/version.ts';
import { cleanup, scratchDir } from './helpers.ts';

const release: RuntimeVersion = { version: '0.5.1203', commit: '10effbe', label: '0.5.1203 (10effbe)', source: 'release', date: '2026-10-30' };
const device = () => ({ id: 'dev-1', name: "Gábor's Mac", os: 'macOS 15.1', appVersion: '0.5.1203' });
const state = (status: LicenceState['status']): LicenceState => ({ status, required: true, serial: null, name: null, channel: null, endsAt: null, plan: null, supportUntil: null, code4: null, lastCovered: null });

let dir: string | undefined;
afterEach(() => { if (dir) cleanup(dir); dir = undefined; });

function make(o: { send?: (r: IncidentReport) => Promise<boolean>; now?: () => number; codesign?: Codesign; licenceText?: () => string | null; runtimeDir?: string } = {}) {
  dir ??= scratchDir();
  let n = 0;
  const service = new ProtectionService({
    dir,
    version: release,
    platform: 'darwin',
    send: o.send ?? (async () => true),
    licenceText: o.licenceText ?? (() => 'ORQ1.key'),
    describe: device,
    now: o.now ?? (() => 1_700_000_000_000),
    uuid: () => `id-${++n}`,
    ...(o.codesign ? { codesign: o.codesign } : {}),
    ...(o.runtimeDir !== undefined ? { runtimeDir: o.runtimeDir } : {}),
  });
  return service;
}

describe('ProtectionService', () => {
  it('records an incident to the local log and reports it', async () => {
    const sent: IncidentReport[] = [];
    const s = make({ send: async (r) => { sent.push(r); return true; } });
    s.record({ type: 'integrity', signal: 'signature_invalid', severity: 'critical', confidence: 'high', detail: 'exit 1' });
    await s.flush();
    expect(s.log()).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ v: 1, type: 'integrity', signal: 'signature_invalid', release: '0.5.1203', provenance: releaseProvenance(release), licence: 'ORQ1.key', device: { id: 'dev-1' } });
  });

  it('reports only the activation-equivalent data, nothing more', async () => {
    const sent: IncidentReport[] = [];
    const s = make({ send: async (r) => { sent.push(r); return true; } });
    s.canary('decoy_touched');
    await s.flush();
    expect(Object.keys(sent[0]!).sort()).toEqual(['at', 'confidence', 'detail', 'device', 'eventId', 'licence', 'provenance', 'release', 'severity', 'signal', 'type', 'v']);
    expect(Object.keys(sent[0]!.device).sort()).toEqual(['appVersion', 'id', 'name', 'os']);
  });

  it('keeps an unsent incident queued and retries it on the next flush', async () => {
    let online = false;
    const s = make({ send: async () => online });
    s.record({ type: 'licence', signal: 'withdrawn', severity: 'critical', confidence: 'high' });
    await s.flush();
    expect(s.log()).toHaveLength(1); // still logged though the send failed
    online = true;
    await s.flush();
    const stored = JSON.parse(readFileSync(join(dir!, 'incidents.json'), 'utf8')) as { entries: Array<{ sent: boolean }> };
    expect(stored.entries[0]!.sent).toBe(true);
  });

  it('does not report the same signal for the same release twice within a day', async () => {
    let now = 1_700_000_000_000;
    const sent: IncidentReport[] = [];
    const s = make({ send: async (r) => { sent.push(r); return true; }, now: () => now });
    s.record({ type: 'integrity', signal: 'signature_invalid', severity: 'critical', confidence: 'high' });
    await s.flush();
    now += 3_600_000; // an hour later, same signal
    s.record({ type: 'integrity', signal: 'signature_invalid', severity: 'critical', confidence: 'high' });
    await s.flush();
    expect(sent).toHaveLength(1);
    expect(s.log()).toHaveLength(2); // both are in the local log
  });

  it('records a canary at low confidence', () => {
    const s = make();
    const incident = s.canary('fake_unlock', 'export called');
    expect(incident).toMatchObject({ type: 'canary', signal: 'fake_unlock', severity: 'warning', confidence: 'low', detail: 'export called' });
  });

  it('maps a withdrawn licence to a critical incident and another Mac to a warning', () => {
    expect(licenceSignal(state('withdrawn'))).toEqual({ signal: 'withdrawn', severity: 'critical' });
    expect(licenceSignal(state('other_device'))).toEqual({ signal: 'other_device', severity: 'warning' });
    expect(licenceSignal(state('valid'))).toBeNull();
  });

  it('records nothing from a healthy licence state', () => {
    const s = make();
    s.onLicenceState(state('valid'));
    expect(s.log()).toHaveLength(0);
  });

  it('records a critical integrity incident when the signature is invalid', async () => {
    const codesign: Codesign = { verify: async () => 1, team: async () => null };
    const s = make({ codesign, runtimeDir: '/Applications/Orqestria.app/Contents/Resources/runtime' });
    await s.checkIntegrity();
    expect(s.log()[0]).toMatchObject({ type: 'integrity', signal: 'signature_invalid', severity: 'critical' });
  });

  it('records nothing when the integrity check passes', async () => {
    const codesign: Codesign = { verify: async () => 0, team: async () => '43X585QJL4' };
    const s = make({ codesign, runtimeDir: '/Applications/Orqestria.app/Contents/Resources/runtime' });
    await s.checkIntegrity();
    expect(s.log()).toHaveLength(0);
  });

  it('surfaces the neutral notice only when a component has activated, and exposes the state', async () => {
    dir ??= scratchDir();
    const emitted: string[] = [];
    const codesign: Codesign = { verify: async () => 1, team: async () => null };
    const s = new ProtectionService({
      dir, version: release, platform: 'darwin', codesign,
      runtimeDir: '/Applications/Orqestria.app/Contents/Resources/runtime',
      send: async () => true, licenceText: () => null, describe: device,
      now: () => 1_700_000_000_000, uuid: () => 'id', notice: () => 'SECURITY NOTICE', emit: (t) => emitted.push(t),
    });
    expect(s.securityState().ok).toBe(true);
    expect(s.securityState().notice).toBeNull();
    await s.checkIntegrity();
    expect(emitted).toEqual(['SECURITY NOTICE']);
    const state = s.securityState();
    expect(state).toMatchObject({ ok: false, notice: 'SECURITY NOTICE', lastSignal: 'integrity:signature_invalid' });
    expect(state.incidents).toHaveLength(1);
  });

  it('survives a restart: the log and the reported-at memory reload', async () => {
    const s1 = make({ send: async () => true });
    s1.record({ type: 'integrity', signal: 'signature_invalid', severity: 'critical', confidence: 'high' });
    await s1.flush();
    const s2 = make({ send: async () => true });
    expect(s2.log()).toHaveLength(1);
    // The signal is remembered as reported, so it is not re-sent after the restart.
    const sent: IncidentReport[] = [];
    const s3 = make({ send: async (r) => { sent.push(r); return true; } });
    s3.record({ type: 'integrity', signal: 'signature_invalid', severity: 'critical', confidence: 'high' });
    await s3.flush();
    expect(sent).toHaveLength(0);
  });
});
