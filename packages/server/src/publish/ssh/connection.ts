/** Public connection identity. Private credentials never form part of this object. */
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { DomainError } from '../../errors.ts';
import { m } from '@orqestria/i18n';
import type { DeploymentTarget, Json } from '../types.ts';

export interface SshConnection { host: string; port: number; username: string; fingerprint: string; keyRef: string; targetId: string }
export interface SshInspection {
  authenticated: true; runnerVersion: string; targetId: string;
  os: { id: string; version: string; supported: boolean }; docker: boolean; compose: boolean;
  freeBytes: number; ports: { http: boolean; https: boolean }; activeRelease: string | null;
  previousRelease: string | null; ready: boolean; database?: {kind: string; ready: boolean; initializing?: boolean} | null;
  /** Security facts; a runner installed before them answers without. `securityUpdates` is null when apt could not be read. */
  environment?: SshEnvironment;
}
export type SshRuntime = 'php' | 'node' | 'python';
export interface SshEnvironment {
  kernel: string | null; rebootRequired: boolean;
  securityUpdates: Array<{ name: string; version: string }> | null;
  runtimes: Partial<Record<SshRuntime, string>>;
}
const SSH_RUNTIMES: readonly SshRuntime[] = ['php', 'node', 'python'];
const FACT = /^[0-9A-Za-z][0-9A-Za-z.:~+_-]{0,99}$/;
function parseEnvironment(value: unknown): SshEnvironment | undefined {
  if (!isObject(value) || typeof value['rebootRequired'] !== 'boolean') return undefined;
  const kernel = typeof value['kernel'] === 'string' && FACT.test(value['kernel']) ? value['kernel'] : null;
  const updates = Array.isArray(value['securityUpdates'])
    ? value['securityUpdates'].filter((entry): entry is { name: string; version: string } => isObject(entry) && typeof entry['name'] === 'string' && FACT.test(entry['name']) && typeof entry['version'] === 'string' && FACT.test(entry['version']))
      .slice(0, 200).map(({ name, version }) => ({ name, version }))
    : null;
  const raw = isObject(value['runtimes']) ? value['runtimes'] : {};
  const runtimes: Partial<Record<SshRuntime, string>> = {};
  for (const name of SSH_RUNTIMES) {
    const version = raw[name];
    if (typeof version === 'string' && /^\d+(?:\.\d+){0,2}[0-9A-Za-z.~+-]{0,30}$/.test(version)) runtimes[name] = version;
  }
  return { kernel, rebootRequired: value['rebootRequired'], securityUpdates: updates, runtimes };
}
export interface SshSourceFile { path: string; content: string; executable: boolean }
export interface SshRunnerRequest {
  operation: string; operationId: string; targetId: string; planDigest?: string; policyVersion?: number;
  payload?: Record<string, Json>;
}
export interface SshRunnerResult {
  ok: boolean; operationId: string; state: 'succeeded' | 'failed' | 'running' | 'unknown';
  result: Record<string, Json>; error?: string;
}
export const SSH_RUNNER_VERSION = '2';
export const sshNamespace = (targetId: string): string => createHash('sha256').update(targetId).digest('hex').slice(0, 24);
export const sshPrincipal = (targetId: string): string => `oq-${sshNamespace(targetId).slice(0, 20)}`;
export const sshOperationId = (value: string): string => createHash('sha256').update(value).digest('hex');
export function parseSshConnection(value: unknown): SshConnection | null {
  if (!isObject(value)) return null;
  const { host, port, username, fingerprint, keyRef, targetId } = value;
  if (typeof host !== 'string' || host.length > 253 || !(isIP(host) || /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(host))) return null;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (typeof username !== 'string' || !/^[a-z_][a-z0-9_-]{0,31}$/.test(username)) return null;
  if (typeof fingerprint !== 'string' || (fingerprint !== '' && !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint))) return null;
  if (typeof keyRef !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(keyRef)) return null;
  if (typeof targetId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(targetId)) return null;
  return { host, port, username, fingerprint, keyRef, targetId };
}
export function sshConfiguration(target: DeploymentTarget): Record<string, Json> {
  return isObject(target.configuration) && isObject(target.configuration['ssh']) ? target.configuration['ssh'] as Record<string, Json> : {};
}
export function connectionOf(target: DeploymentTarget): SshConnection {
  const connection = parseSshConnection(sshConfiguration(target)['connection']);
  if (!connection || connection.targetId !== target.id || !connection.fingerprint || connection.username !== sshPrincipal(target.id)) {
    throw new DomainError('validation_error', m.srv_ssh_configuration_invalid());
  }
  return connection;
}
export function isObject(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }

/** Parse only public facts; unexpected server output never becomes persisted setup configuration. */
export function parseSshInspection(value: unknown, targetId: string): SshInspection | null {
  if (!isObject(value) || value['authenticated'] !== true || value['targetId'] !== targetId || typeof value['runnerVersion'] !== 'string') return null;
  const os = value['os']; const ports = value['ports'];
  if (!isObject(os) || typeof os['id'] !== 'string' || typeof os['version'] !== 'string' || typeof os['supported'] !== 'boolean' || !isObject(ports) || typeof ports['http'] !== 'boolean' || typeof ports['https'] !== 'boolean') return null;
  if (typeof value['docker'] !== 'boolean' || typeof value['compose'] !== 'boolean' || typeof value['ready'] !== 'boolean' || typeof value['freeBytes'] !== 'number' || !Number.isSafeInteger(value['freeBytes']) || value['freeBytes'] < 0) return null;
  const release = (entry: unknown): entry is string | null => entry === null || (typeof entry === 'string' && /^[a-f0-9]{12,64}$/.test(entry));
  if (!release(value['activeRelease']) || !release(value['previousRelease'])) return null;
  if (value['ready'] && (!value['docker'] || !value['compose'] || !os['supported'])) return null;
  const result: SshInspection = { authenticated: true, targetId, runnerVersion: value['runnerVersion'], os: { id: os['id'], version: os['version'], supported: os['supported'] }, ports: { http: ports['http'], https: ports['https'] }, docker: value['docker'], compose: value['compose'], freeBytes: value['freeBytes'], activeRelease: value['activeRelease'], previousRelease: value['previousRelease'], ready: value['ready'] };
  const environment = parseEnvironment(value['environment']);
  if (environment) result.environment = environment;
  if (value['database'] === null) result.database = null;
  else if (value['database'] !== undefined) {
    const db = value['database']; if (!isObject(db) || !['postgres','mysql'].includes(String(db['kind'])) || typeof db['ready'] !== 'boolean') return null;
    result.database = {kind: String(db['kind']), ready: db['ready'], initializing: db['initializing'] === true};
  }
  return result;
}
