import { createHash, randomUUID } from 'node:crypto';
import type { DeploymentTarget } from '../publish/types.ts';
import type { SshTransport } from '../publish/ssh/transport.ts';
import type { FileTransport } from '../publish/fileHosting/types.ts';
import { isObject, parseSshConnection, sshConfiguration, sshOperationId, sshPrincipal } from '../publish/ssh/connection.ts';
import { parseSshPolicy } from '../publish/ssh/permissions.ts';
import { fileCredentials, fileSettings, parseFileConnection } from '../publish/fileHosting/connection.ts';
import type { CollectionResult, MetricReading, SourceReason } from './types.ts';

/** Public responses contain only a typed reason; never credentials or remote error output. */
export class CollectionError extends Error {
  readonly reason: SourceReason;
  constructor(reason: SourceReason) {
    super('project_status_collection_failed'); // i18n-ignore internal marker; status UI localizes the reason
    this.reason = reason;
  }
}
const unavailable = (reason: SourceReason, state: 'denied' | 'unsupported' = 'denied'): CollectionResult => ({ state, reason, readings: [] });
function number(value: unknown, integer = true): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (integer && !Number.isSafeInteger(value))) throw new CollectionError('invalid_response');
  return value;
}
function filesystem(value: unknown): MetricReading[] {
  if (!isObject(value)) throw new CollectionError('invalid_response');
  const total = number(value.totalBytes), used = number(value.usedBytes), available = number(value.availableBytes);
  if (total <= 0 || used > total || available > total - used) throw new CollectionError('invalid_response');
  const readings: MetricReading[] = [
    { key: 'disk.total', scope: 'filesystem', value: total, unit: 'bytes' },
    { key: 'disk.used', scope: 'filesystem', value: used, unit: 'bytes' },
    { key: 'disk.available', scope: 'filesystem', value: available, unit: 'bytes' },
  ];
  if (value.totalInodes !== undefined || value.usedInodes !== undefined) {
    const totalInodes = number(value.totalInodes), usedInodes = number(value.usedInodes);
    if (usedInodes > totalInodes) throw new CollectionError('invalid_response');
    if (totalInodes > 0) readings.push({ key: 'disk.inodesTotal', scope: 'filesystem', value: totalInodes, unit: 'count' }, { key: 'disk.inodesUsed', scope: 'filesystem', value: usedInodes, unit: 'count' });
  }
  return readings;
}

/** All authority is read again for each sample; this collector never creates a publish plan. */
export function createHostCollector(options: { sshTransport: SshTransport; fileTransport: FileTransport; secrets: { get(ref: string): string | null }; now?: () => number }) {
  const hostPrevious = new Map<string, { at: number; bootId: string; total: number; idle: number }>();
  const hostReadings = (value: unknown, identity: string): MetricReading[] => {
    const now = options.now?.() ?? Date.now();
    for (const [key, previous] of hostPrevious) if (now - previous.at > 300_000 || now < previous.at) hostPrevious.delete(key);
    if (value === undefined) { hostPrevious.delete(identity); return []; }
    if (!isObject(value)) throw new CollectionError('invalid_response');
    const readings: MetricReading[] = [];
    if (value.memoryUsedBytes !== undefined || value.memoryTotalBytes !== undefined) {
      const memory = number(value.memoryUsedBytes), total = number(value.memoryTotalBytes);
      if (total <= 0 || memory > total) throw new CollectionError('invalid_response');
      readings.push({ key: 'memory.used', scope: 'host', value: memory, unit: 'bytes' }, { key: 'memory.limit', scope: 'host', value: total, unit: 'bytes' });
    }
    if (value.cpuTotalTicks === undefined && value.cpuIdleTicks === undefined && value.bootId === undefined) { hostPrevious.delete(identity); return readings; }
    const total = number(value.cpuTotalTicks), idle = number(value.cpuIdleTicks), bootId = value.bootId;
    if (total <= 0 || idle > total || typeof bootId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(bootId)) throw new CollectionError('invalid_response');
    const previous = hostPrevious.get(identity);
    if (previous && previous.bootId === bootId && now > previous.at && now - previous.at <= 90_000) {
      const totalDelta = total - previous.total, idleDelta = idle - previous.idle;
      // Reboot, regressing iowait counters or impossible deltas start a new baseline without zeroes.
      if (totalDelta > 0 && idleDelta >= 0 && idleDelta <= totalDelta) readings.push({ key: 'cpu.percent', scope: 'host', value: (totalDelta - idleDelta) * 100 / totalDelta, unit: 'percent' });
    }
    hostPrevious.delete(identity);
    if (hostPrevious.size >= 64) hostPrevious.delete(hostPrevious.keys().next().value!);
    hostPrevious.set(identity, { at: now, bootId, total, idle });
    return readings;
  };
  const credential = (ref: string): string => {
    const value = options.secrets.get(ref);
    if (!value) throw new CollectionError('credentials');
    return value;
  };
  return async (target: DeploymentTarget, signal: AbortSignal): Promise<CollectionResult> => {
    if (target.state === 'archived') return unavailable('target_not_ready');
    let hostIdentity: string | undefined;
    try {
      signal.throwIfAborted();
      if (target.provider === 'ssh_docker') {
        const settings = sshConfiguration(target);
        const policy = parseSshPolicy(settings.policy);
        if (!policy || settings.policyConfirmed !== true || policy.operations['server.inspect'] !== 'allow') return unavailable('permission');
        const connection = parseSshConnection(settings.connection);
        if (settings.ready !== true || settings.hostChanged === true || !connection?.fingerprint || connection.targetId !== target.id || connection.username !== sshPrincipal(target.id)
          || settings.inspectionConnection !== JSON.stringify(settings.connection) || !isObject(settings.inspection) || settings.inspection.targetId !== target.id) return unavailable('target_not_ready');
        // Older runners treat unknown operations as writes and create receipts. Do not dispatch to them.
        if (settings.inspection.runnerVersion !== '2') return unavailable('runner_update', 'unsupported');
        hostIdentity = createHash('sha256').update(JSON.stringify([target.projectId, target.id, target.environment, target.remoteResourceId, connection, policy])).digest('hex');
        const response = await options.sshTransport.execute(connection, credential(connection.keyRef), { operation: 'server.metrics', operationId: sshOperationId(randomUUID()), targetId: target.id }, signal);
        signal.throwIfAborted();
        if (!response.ok || response.state !== 'succeeded') {
          hostPrevious.delete(hostIdentity);
          if (response.error === 'operation_not_supported') return unavailable('runner_update', 'unsupported');
          throw new CollectionError('connection');
        }
        const value = response.result;
        if (value.targetId !== target.id || value.metricsVersion !== 1) throw new CollectionError('invalid_response');
        const readings = filesystem(value.filesystem);
        if (value.container !== undefined) {
          if (!isObject(value.container)) throw new CollectionError('invalid_response');
          const cpu = number(value.container.cpuPercent, false), memory = number(value.container.memoryUsedBytes), limit = number(value.container.memoryLimitBytes);
          if (limit <= 0 || memory > limit || cpu > 100_000) throw new CollectionError('invalid_response');
          readings.push({ key: 'cpu.percent', scope: 'container', value: cpu, unit: 'percent' }, { key: 'memory.used', scope: 'container', value: memory, unit: 'bytes' }, { key: 'memory.limit', scope: 'container', value: limit, unit: 'bytes' });
        }
        readings.push(...hostReadings(value.host, hostIdentity));
        return { state: 'ready', readings };
      }
      if (target.provider === 'sftp') {
        const settings = fileSettings(target);
        const connection = parseFileConnection(settings.connection);
        if (settings.ready !== true || settings.folderVerified !== true || settings.policyConfirmed !== true || !connection?.credentialRef) return unavailable('target_not_ready');
        if (connection.protocol !== 'sftp') return unavailable('unsupported', 'unsupported');
        if (!connection.fingerprint) return unavailable('target_not_ready');
        const capacity = await options.fileTransport.withSession(connection, fileCredentials(connection, credential), session => session.statvfs ? session.statvfs() : Promise.resolve(null), signal);
        return capacity ? { state: 'ready', readings: filesystem(capacity) } : unavailable('unsupported', 'unsupported');
      }
      return unavailable('unsupported', 'unsupported');
    } catch (failure) {
      if (hostIdentity) hostPrevious.delete(hostIdentity);
      if (failure instanceof CollectionError) throw failure;
      const reason = isObject(failure) ? failure.reason : undefined;
      if (reason === 'authentication') throw new CollectionError('credentials');
      if (reason === 'permission_denied' || reason === 'host_changed') throw new CollectionError('permission');
      if (reason === 'invalid_response' || reason === 'invalid_path' || reason === 'too_large') throw new CollectionError('invalid_response');
      throw new CollectionError('connection');
    }
  };
}
