import { describe, expect, it } from 'vitest';
import { checkSshIdentity, defaultSshPolicy, evaluateSshPolicy, parseSshPolicy, SSH_OPERATIONS, sshIdentityOf, sshPolicyDigest } from '../src/publish/ssh/permissions.ts';

describe('SSH operation authority', () => {
  it('defaults to routine automation, explicit publish and DB decisions, and denied whole-store deletion', () => {
    const policy = defaultSshPolicy();
    expect(Object.keys(policy.operations)).toEqual([...SSH_OPERATIONS]);
    expect(policy.operations['app.restart']).toBe('allow');
    expect(policy.operations['app.publish']).toBe('ask');
    expect(policy.operations['db.read']).toBe('ask');
    expect(policy.operations['db.write']).toBe('ask');
    expect(policy.operations['db.drop']).toBe('deny');
    expect(policy.operations['volume.delete']).toBe('deny');
    expect(policy.backupBeforeMutation).toBe(true);
    expect(defaultSshPolicy('always_ask').operations['app.restart']).toBe('ask');
    expect(defaultSshPolicy('always_ask').operations['server.inspect']).toBe('allow');
  });
  it('uses the intersection for compound work; a publish allowance never implies DB authority', () => {
    const policy = defaultSshPolicy();
    policy.operations['app.publish'] = 'allow';
    expect(evaluateSshPolicy(policy, ['app.publish', 'db.schema'])).toMatchObject({ decision: 'ask', ask: ['db.schema'], requiresBackup: true });
    expect(evaluateSshPolicy(policy, ['app.publish', 'db.drop'])).toMatchObject({ decision: 'deny', denied: ['db.drop'] });
  });
  it('fails closed for unknown, empty and malformed authority', () => {
    const policy = defaultSshPolicy();
    expect(evaluateSshPolicy(policy, ['shell.exec'])).toMatchObject({ decision: 'deny', unknown: ['shell.exec'] });
    expect(evaluateSshPolicy(policy, [])).toMatchObject({ decision: 'deny' });
    expect(parseSshPolicy({ ...policy, version: 1.1 })).toBeNull();
    expect(parseSshPolicy({ ...policy, version: 0 })).toBeNull();
    expect(parseSshPolicy({ ...policy, operations: { ...policy.operations, 'shell.exec': 'allow' } })).toBeNull();
    const { 'app.publish': _omitted, ...missing } = policy.operations;
    expect(parseSshPolicy({ ...policy, operations: missing })).toBeNull();
    expect(parseSshPolicy({ ...policy, operations: { ...policy.operations, 'app.publish': { toString: () => 'allow' } } })).toBeNull();
    expect(parseSshPolicy(policy)).toEqual(policy);
  });
  it('invalidates identity on policy edits, host changes, resource changes and key changes', () => {
    const policy = defaultSshPolicy();
    const target = { id: 'target', projectId: 'project', environment: 'live' as const };
    const connection = { host: 'example.test', port: 22, fingerprint: 'SHA256:known', keyRef: 'secret:one' };
    const original = sshIdentityOf(target, connection, policy);
    expect(checkSshIdentity(structuredClone(original), original)).toBe(true);
    expect(checkSshIdentity({ ...original, hostKeyFingerprint: 'SHA256:other' }, original)).toBe(false);
    expect(checkSshIdentity({ ...original, username: 'root' }, original)).toBe(false);
    expect(checkSshIdentity({ ...original, keyId: 'secret:two' }, original)).toBe(false);
    expect(checkSshIdentity({ ...original, scope: { ...original.scope, resourceIds: ['other'] } }, original)).toBe(false);
    policy.operations['app.publish'] = 'deny';
    expect(checkSshIdentity(original, sshIdentityOf(target, connection, policy))).toBe(false);
    const digest = sshPolicyDigest(policy);
    policy.version += 1;
    expect(sshPolicyDigest(policy)).not.toBe(digest);
  });
});

describe('destructive database authority', () => {
  it('refuses volume deletion until a verified volume recovery path is available', () => {
    const policy = defaultSshPolicy();
    for (const permission of ['allow', 'ask', 'deny'] as const) {
      policy.operations['volume.delete'] = permission;
      expect(evaluateSshPolicy(policy, ['volume.delete']).decision).toBe('deny');
    }
  });
  it.each(['db.delete', 'db.restore', 'db.drop'] as const)('requires a concrete approval and recovery for %s even with broad allow', operation => {
    const policy = defaultSshPolicy();
    policy.operations[operation] = 'allow';
    policy.backupBeforeMutation = false;
    expect(evaluateSshPolicy(policy, [operation])).toMatchObject({ decision: 'ask', ask: [operation], requiresBackup: true });
    policy.operations[operation] = 'deny';
    expect(evaluateSshPolicy(policy, [operation]).decision).toBe('deny');
  });
});
