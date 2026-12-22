import { createHash } from 'node:crypto';
import { canonicalJson } from '../approvals.ts';
import { isObject } from '../service/core.ts';
import type { DeploymentTarget } from '../types.ts';
import { fileConnection, fileSettings } from './connection.ts';
import type { FilePermission, FilePolicy } from './types.ts';

export interface FilePolicyDecision { decision: FilePermission; denied: string[]; ask: string[]; unknown: string[]; requiresBackup: boolean }
export const FILE_OPERATIONS = ['files.inspect', 'files.publish', 'files.overwrite', 'files.rollback'] as const;
export function defaultFilePolicy(): FilePolicy { return { version: 1, publish: 'ask', overwrite: 'ask', rollback: 'ask' }; }
export function parseFilePolicy(value: unknown): FilePolicy | null {
  if (!isObject(value) || Object.keys(value).length !== 4 || !Number.isSafeInteger(value.version) || Number(value.version) < 1
    || !['publish', 'overwrite', 'rollback'].every(key => ['allow', 'ask', 'deny'].includes(String(value[key])))) return null;
  return { version: Number(value.version), publish: value.publish as FilePermission, overwrite: value.overwrite as FilePermission, rollback: value.rollback as FilePermission };
}
export function filePolicyDecision(target: DeploymentTarget, operations: readonly string[]): FilePolicyDecision {
  const settings = fileSettings(target); const policy = parseFilePolicy(settings.policy);
  const requested = [...new Set(operations)]; const unknown = requested.filter(op => !(FILE_OPERATIONS as readonly string[]).includes(op));
  const permission = (op: string): FilePermission => op === 'files.inspect' ? 'allow' : policy?.[op.slice(6) as 'publish' | 'overwrite' | 'rollback'] ?? 'deny';
  const denied = requested.filter(op => permission(op) === 'deny'); const ask = requested.filter(op => permission(op) === 'ask');
  return { decision: !policy || !settings.policyConfirmed || unknown.length || denied.length ? 'deny' : ask.length ? 'ask' : 'allow', denied, ask, unknown, requiresBackup: false };
}
export function fileIdentity(target: DeploymentTarget): string {
  const settings = fileSettings(target);
  return createHash('sha256').update(canonicalJson({ provider: target.provider, id: target.id, projectId: target.projectId,
    environment: target.environment, connection: fileConnection(target), policy: settings.policy, policyConfirmed: settings.policyConfirmed === true })).digest('hex');
}
