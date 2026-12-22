/** Typed SSH authority. Neither an agent's description nor a shell command is an operation. */
import { createHash } from 'node:crypto';
import { canonicalJson } from '../approvals.ts';
import type { DeploymentTarget } from '../types.ts';

export const SSH_OPERATIONS = [
  'server.inspect', 'app.logs', 'app.restart', 'app.publish', 'app.rollback',
  'release.cleanup', 'files.delete', 'app.remove', 'db.read', 'db.write', 'db.delete',
  'db.schema', 'db.backup', 'db.restore', 'db.drop', 'volume.delete', 'server.bootstrap', 'domain.configure',
] as const;
export type SshOperation = typeof SSH_OPERATIONS[number];
export type SshPermission = 'allow' | 'ask' | 'deny';
export interface SshOperationPolicy {
  version: number;
  operations: Record<SshOperation, SshPermission>;
  backupBeforeMutation: boolean;
}
const OPERATIONS = new Set<string>(SSH_OPERATIONS);
const READ = new Set<SshOperation>(['server.inspect', 'app.logs']);
const ROUTINE = new Set<SshOperation>(['server.inspect', 'app.logs', 'app.restart', 'release.cleanup', 'db.backup']);
const FORBIDDEN_BY_DEFAULT = new Set<SshOperation>(['db.drop', 'volume.delete']);
const DESTRUCTIVE_DATABASE = new Set<SshOperation>(['db.delete', 'db.restore', 'db.drop']);
const BACKUP_REQUIRED = new Set<SshOperation>(['db.write', 'db.delete', 'db.schema', 'db.restore', 'db.drop']);

export function defaultSshPolicy(preset: 'recommended' | 'always_ask' = 'recommended', version = 1): SshOperationPolicy {
  return {
    version,
    operations: Object.fromEntries(SSH_OPERATIONS.map((operation) => [operation,
      FORBIDDEN_BY_DEFAULT.has(operation) ? 'deny' : (preset === 'always_ask' ? READ : ROUTINE).has(operation) ? 'allow' : 'ask',
    ])) as Record<SshOperation, SshPermission>,
    backupBeforeMutation: true,
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A persisted or HTTP policy must name every known operation, without additional authority. */
export function parseSshPolicy(value: unknown): SshOperationPolicy | null {
  if (!record(value) || Object.keys(value).some((key) => !['version', 'operations', 'backupBeforeMutation'].includes(key))) return null;
  if (!Number.isSafeInteger(value.version) || Number(value.version) < 1 || typeof value.backupBeforeMutation !== 'boolean' || !record(value.operations)) return null;
  const operations = value.operations;
  if (Object.keys(operations).length !== SSH_OPERATIONS.length || Object.keys(operations).some((key) => !OPERATIONS.has(key))) return null;
  if (SSH_OPERATIONS.some((key) => !Object.hasOwn(operations, key) || (typeof operations[key] !== 'string' || !['allow', 'ask', 'deny'].includes(operations[key])))) return null;
  return { version: Number(value.version), backupBeforeMutation: value.backupBeforeMutation,
    operations: Object.fromEntries(SSH_OPERATIONS.map((key) => [key, operations[key]])) as Record<SshOperation, SshPermission> };
}

export interface SshPolicyDecision {
  decision: SshPermission;
  denied: SshOperation[];
  ask: SshOperation[];
  unknown: string[];
  requiresBackup: boolean;
}

/** Unknown or missing authority is refused even if all recognized operations are automatic. */
export function evaluateSshPolicy(policy: SshOperationPolicy, operations: readonly string[]): SshPolicyDecision {
  const requested = [...new Set(operations)];
  const unknown = requested.filter((operation) => !OPERATIONS.has(operation));
  const known = requested.filter((operation): operation is SshOperation => OPERATIONS.has(operation));
  const valid = parseSshPolicy(policy);
  const denied = known.filter((operation) => !valid || valid.operations[operation] === 'deny' || operation === 'volume.delete');
  // Generic settings never approve data loss. Volumes have no verified recovery primitive yet.
  const ask = known.filter((operation) => !denied.includes(operation) && (valid?.operations[operation] === 'ask' || DESTRUCTIVE_DATABASE.has(operation)));
  return {
    decision: !valid || !requested.length || unknown.length || denied.length ? 'deny' : ask.length ? 'ask' : 'allow',
    denied, ask, unknown,
    requiresBackup: known.some((operation) => DESTRUCTIVE_DATABASE.has(operation)) || ((valid?.backupBeforeMutation ?? true) && known.some((operation) => BACKUP_REQUIRED.has(operation))),
  };
}

/** Includes values as well as the version: accidental in-place edits cannot preserve an old grant. */
export function sshPolicyDigest(policy: SshOperationPolicy): string {
  return createHash('sha256').update(canonicalJson(policy)).digest('hex');
}

export interface SshIdentitySnapshot {
  host: string;
  port: number;
  username: string;
  hostKeyFingerprint: string;
  connectionId: string;
  keyId: string;
  runnerVersion: string;
  scope: { projectId: string; targetId: string; environment: string; resourceIds: string[] };
  policyVersion: number;
  policyDigest: string;
}

export function sshIdentityOf(
  target: Pick<DeploymentTarget, 'id' | 'projectId' | 'environment'>,
  connection: { host: string; port: number; username?: string; fingerprint: string; keyRef: string; runnerVersion?: string },
  policy: SshOperationPolicy,
): SshIdentitySnapshot {
  return {
    host: connection.host, port: connection.port, username: connection.username ?? '', hostKeyFingerprint: connection.fingerprint,
    connectionId: target.id, keyId: connection.keyRef, runnerVersion: connection.runnerVersion ?? '1',
    scope: { projectId: target.projectId, targetId: target.id, environment: target.environment, resourceIds: [target.id] },
    policyVersion: policy.version, policyDigest: sshPolicyDigest(policy),
  };
}

/** Strict identity includes scope and policy; changing any of them requires a newly planned operation. */
export function checkSshIdentity(snapshot: unknown, expected: SshIdentitySnapshot): boolean {
  return record(snapshot) && canonicalJson(snapshot) === canonicalJson(expected);
}
