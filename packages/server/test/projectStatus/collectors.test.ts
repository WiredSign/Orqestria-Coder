import { describe, expect, it, vi } from 'vitest';
import { createHostCollector } from '../../src/projectStatus/collectors.ts';
import { defaultSshPolicy } from '../../src/publish/ssh/permissions.ts';
import { sshPrincipal } from '../../src/publish/ssh/connection.ts';
import type { SshTransport } from '../../src/publish/ssh/transport.ts';
import type { FileSession, FileTransport } from '../../src/publish/fileHosting/types.ts';
import type { DeploymentTarget, Json } from '../../src/publish/types.ts';

const connection = { host: 'example.test', port: 22, username: sshPrincipal('target'), fingerprint: 'SHA256:' + 'a'.repeat(43), keyRef: 'file:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', targetId: 'target' };
function target(configuration: Json, provider: DeploymentTarget['provider'] = 'ssh_docker'): DeploymentTarget {
  return { id: 'target', projectId: 'project', environment: 'test', component: 'web', provider, state: 'ready', accountRef: null, remoteResourceId: 'target', region: null, configuration, secretRefs: {}, capabilitySnapshot: null, wizard: { version: 1, answers: {}, history: [], current: null }, analysisId: null, createdAt: '', updatedAt: '' };
}
function ssh(extra: Record<string, unknown> = {}): DeploymentTarget {
  return target({ ssh: { connection, inspectionConnection: JSON.stringify(connection), inspection: { runnerVersion: '2', targetId: 'target' }, ready: true, policyConfirmed: true, policy: defaultSshPolicy(), ...extra } } as unknown as Json);
}
function fixture(result: Record<string, Json> = { targetId: 'target', metricsVersion: 1, filesystem: { totalBytes: 1000, usedBytes: 400, availableBytes: 550, totalInodes: 100, usedInodes: 10 }, container: { cpuPercent: 25, memoryUsedBytes: 128, memoryLimitBytes: 1024 } }, now = Date.now) {
  const execute = vi.fn(async (_c, _k, request) => ({ ok: true, state: 'succeeded', operationId: request.operationId, result }));
  const inspect = vi.fn(); const get = vi.fn(() => 'private-test-value');
  const statvfs = vi.fn(async () => ({ totalBytes: 1000, usedBytes: 400, availableBytes: 550, totalInodes: 100, usedInodes: 10 }));
  const withSession = vi.fn(async (_c, _credentials, work) => work({ statvfs } as unknown as FileSession));
  const collect = createHostCollector({ sshTransport: { execute, inspect } as unknown as SshTransport, fileTransport: { withSession } as unknown as FileTransport, secrets: { get }, now });
  return { collect, execute, inspect, get, statvfs, withSession };
}
const signal = () => new AbortController().signal;
describe('remote project metrics collectors', () => {
  it('reports real host memory immediately and CPU only from two valid same-boot samples, separately from the container', async () => {
    let now=0;const host={bootId:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',cpuTotalTicks:1000,cpuIdleTicks:600,memoryUsedBytes:4096,memoryTotalBytes:8192};
    const response={targetId:'target',metricsVersion:1,filesystem:{totalBytes:1000,usedBytes:400,availableBytes:550},host,container:{cpuPercent:25,memoryUsedBytes:128,memoryLimitBytes:1024}};
    const f=fixture(response,()=>now);const first=await f.collect(ssh(),signal());
    expect(first.readings).toContainEqual({key:'memory.used',scope:'host',value:4096,unit:'bytes'});
    expect(first.readings).toContainEqual({key:'memory.limit',scope:'host',value:8192,unit:'bytes'});
    expect(first.readings.some(r=>r.scope==='host' && r.key==='cpu.percent')).toBe(false);
    now+=60_000;host.cpuTotalTicks+=400;host.cpuIdleTicks+=100;
    const next=await f.collect(ssh(),signal());
    expect(next.readings).toContainEqual({key:'cpu.percent',scope:'host',value:75,unit:'percent'});
    expect(next.readings).toContainEqual({key:'cpu.percent',scope:'container',value:25,unit:'percent'});
  });
  it('resets the host CPU baseline after gaps, counter regressions and changed boot or connection identity', async () => {
    let now=0;const host={bootId:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',cpuTotalTicks:1000,cpuIdleTicks:600,memoryUsedBytes:4096,memoryTotalBytes:8192};
    const f=fixture({targetId:'target',metricsVersion:1,filesystem:{totalBytes:1000,usedBytes:400,availableBytes:550},host},()=>now);
    const hasCpu=(result:Awaited<ReturnType<typeof f.collect>>)=>result.readings.some(r=>r.scope==='host' && r.key==='cpu.percent');
    await f.collect(ssh(),signal());now+=90_001;host.cpuTotalTicks+=400;host.cpuIdleTicks+=100;
    expect(hasCpu(await f.collect(ssh(),signal()))).toBe(false);
    now+=60_000;host.cpuTotalTicks+=400;host.cpuIdleTicks+=100;expect(hasCpu(await f.collect(ssh(),signal()))).toBe(true);
    now+=60_000;host.bootId='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';host.cpuTotalTicks+=400;host.cpuIdleTicks+=100;
    expect(hasCpu(await f.collect(ssh(),signal()))).toBe(false);
    now+=60_000;host.cpuTotalTicks=100;host.cpuIdleTicks=60;expect(hasCpu(await f.collect(ssh(),signal()))).toBe(false);
    now+=60_000;host.cpuTotalTicks+=400;host.cpuIdleTicks+=100;
    const changed={...connection,fingerprint:'SHA256:'+'b'.repeat(43)};
    expect(hasCpu(await f.collect(ssh({connection:changed,inspectionConnection:JSON.stringify(changed)}),signal()))).toBe(false);
    now+=60_000;host.cpuTotalTicks+=400;host.cpuIdleTicks+=100;
    expect(hasCpu(await f.collect({...ssh(),projectId:'other-project'},signal()))).toBe(false);
  });
  it('omits unavailable host capabilities and rejects malformed available measurements', async () => {
    const base={targetId:'target',metricsVersion:1,filesystem:{totalBytes:1000,usedBytes:400,availableBytes:550}};
    expect((await fixture(base).collect(ssh(),signal())).readings.some(r=>r.scope==='host')).toBe(false);
    const memory=await fixture({...base,host:{memoryUsedBytes:1024,memoryTotalBytes:8192}}).collect(ssh(),signal());
    expect(memory.readings.filter(r=>r.scope==='host')).toHaveLength(2);
    for(const host of [{memoryUsedBytes:9000,memoryTotalBytes:8192},{bootId:'invalid',cpuTotalTicks:100,cpuIdleTicks:10},{bootId:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',cpuTotalTicks:100,cpuIdleTicks:101}] as Record<string,Json>[]){
      await expect(fixture({...base,host}).collect(ssh(),signal())).rejects.toMatchObject({reason:'invalid_response'});
    }
  });
  it('bounds host CPU baselines to 64 target identities and clears a failed collection before recovery', async () => {
    let now=0;const host={bootId:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',cpuTotalTicks:1000,cpuIdleTicks:600,memoryUsedBytes:4096,memoryTotalBytes:8192};
    const f=fixture({targetId:'target',metricsVersion:1,filesystem:{totalBytes:1000,usedBytes:400,availableBytes:550},host},()=>now);
    const hasCpu=(result:Awaited<ReturnType<typeof f.collect>>)=>result.readings.some(r=>r.scope==='host' && r.key==='cpu.percent');
    for(let i=0;i<65;i++)await f.collect({...ssh(),projectId:'project-'+i},signal());
    now+=60_000;host.cpuTotalTicks+=400;host.cpuIdleTicks+=100;
    expect(hasCpu(await f.collect({...ssh(),projectId:'project-0'},signal()))).toBe(false);
    expect(hasCpu(await f.collect({...ssh(),projectId:'project-64'},signal()))).toBe(true);
    now+=10_000;f.execute.mockRejectedValueOnce({reason:'network'});
    await expect(f.collect({...ssh(),projectId:'project-64'},signal())).rejects.toMatchObject({reason:'connection'});
    now+=10_000;host.cpuTotalTicks+=400;host.cpuIdleTicks+=100;
    expect(hasCpu(await f.collect({...ssh(),projectId:'project-64'},signal()))).toBe(false);
  });
  it('uses only the lightweight fixed SSH read with target, fingerprint and current inspect permission', async () => {
    const f = fixture(); const result = await f.collect(ssh(), signal());
    expect(result.state).toBe('ready'); expect(f.inspect).not.toHaveBeenCalled();
    expect(f.execute).toHaveBeenCalledWith(connection, 'private-test-value', expect.objectContaining({ operation: 'server.metrics', targetId: 'target' }), expect.any(AbortSignal));
    expect(result.readings).toContainEqual({ key: 'disk.available', scope: 'filesystem', value: 550, unit: 'bytes' });
    expect(result.readings).toContainEqual({ key: 'cpu.percent', scope: 'container', value: 25, unit: 'percent' });
    expect(JSON.stringify(result)).not.toContain('private-test-value');
  });
  it('refuses unknown, asking or revoked policies before credentials or remote calls', async () => {
    const f = fixture();
    for (const permission of ['ask', 'deny']) {
      const policy = defaultSshPolicy(); policy.operations['server.inspect'] = permission as 'ask' | 'deny';
      expect(await f.collect(ssh({ policy }), signal())).toMatchObject({ state: 'denied', reason: 'permission', readings: [] });
    }
    expect(await f.collect(ssh({ policy: {} }), signal())).toMatchObject({ state: 'denied', reason: 'permission' });
    expect(f.get).not.toHaveBeenCalled(); expect(f.execute).not.toHaveBeenCalled();
  });
  it('does not call unready, changed-identity or old-runner targets', async () => {
    const f = fixture();
    expect(await f.collect(ssh({ ready: false }), signal())).toMatchObject({ reason: 'target_not_ready' });
    expect(await f.collect(ssh({ inspectionConnection: 'changed' }), signal())).toMatchObject({ reason: 'target_not_ready' });
    expect(await f.collect(ssh({ inspection: { runnerVersion: '1', targetId: 'target' } }), signal())).toMatchObject({ state: 'unsupported', reason: 'runner_update' });
    expect(await f.collect(ssh({ connection: { ...connection, targetId: 'other' } }), signal())).toMatchObject({ reason: 'target_not_ready' });
    expect(f.execute).not.toHaveBeenCalled();
  });
  it('never turns invalid or mismatched measurements and transport failures into healthy zeroes', async () => {
    for (const result of [{ targetId: 'other', metricsVersion: 1 }, { targetId: 'target', metricsVersion: 1, filesystem: { totalBytes: 100, usedBytes: 101, availableBytes: 0 } }] as Record<string, Json>[]) {
      await expect(fixture(result).collect(ssh(), signal())).rejects.toMatchObject({ reason: 'invalid_response' });
    }
    const f = fixture(); f.execute.mockRejectedValueOnce({ reason: 'network', message: 'remote-secret' });
    await expect(f.collect(ssh(), signal())).rejects.toMatchObject({ reason: 'connection', message: 'project_status_collection_failed' });
  });
  it('collects only SFTP filesystem capacity, never enumerating files or inventing CPU metrics', async () => {
    const f = fixture(); const connection = { protocol: 'sftp', host: 'example.test', port: 22, username: 'owner', root: '/web', publicUrl: 'https://example.test/', auth: 'password', credentialRef: 'file:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', fingerprint: 'SHA256:' + 'a'.repeat(43), allowPlainFtp: false };
    const t = target({ files: { connection, ready: true, folderVerified: true, policyConfirmed: true } }, 'sftp');
    const result = await f.collect(t, signal());
    expect(result.state).toBe('ready'); expect(result.readings).toHaveLength(5); expect(f.statvfs).toHaveBeenCalledWith();
    expect(result.readings.every(r => r.scope === 'filesystem')).toBe(true);
    f.statvfs.mockResolvedValueOnce(null as never);
    expect(await f.collect(t, signal())).toMatchObject({ state: 'unsupported', reason: 'unsupported', readings: [] });
    expect(await f.collect(target({ files: { connection: { ...connection, protocol: 'ftps', fingerprint: '' }, ready: true, folderVerified: true, policyConfirmed: true } }, 'sftp'), signal())).toMatchObject({ state: 'unsupported', reason: 'unsupported' });
    (t.configuration as { files: { ready: boolean } }).files.ready = false;
    expect(await f.collect(t, signal())).toMatchObject({ reason: 'target_not_ready' }); expect(f.withSession).toHaveBeenCalledTimes(2);
  });
  it('reports provider-native metrics honestly unsupported without credentials or traffic', async () => {
    const f = fixture();
    for (const provider of ['vercel', 'do_app'] as const) expect(await f.collect(target({}, provider), signal())).toMatchObject({ state: 'unsupported', readings: [] });
    expect(f.get).not.toHaveBeenCalled(); expect(f.execute).not.toHaveBeenCalled(); expect(f.withSession).not.toHaveBeenCalled();
  });
});
