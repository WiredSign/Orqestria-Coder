/* eslint-disable @typescript-eslint/no-explicit-any -- the shared fixture is read field by field */
/**
 * The hosting API contract v1 (orqestria-account docs/api/hosting-v1.md) against the fixture both
 * repositories share; the account server writes the same examples in tests/Feature/HostingContractTest.php.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  HOSTING_ERRORS,
  OPERATION_KINDS,
  OPERATION_STATUSES,
  SIGNATURE_HEADERS,
  SIGNATURE_WINDOW_SECONDS,
  TARGET_STATES,
  TERMINAL_STATUSES,
  challengeMessage,
  fingerprint,
  isTerminal,
  readHostingError,
  readHostingOperation,
  readHostingOverview,
  readCheckoutHandoff,
  readHostingTarget,
  readRunnerClaim,
  redeemMessage,
  requestMessage,
} from '../src/publish/hosting/contract.ts';
import { publicKeyOf, signWith } from '../src/publish/hosting/keys.ts';

/** The fixture's SHA-256, pinned here and in the account server's contract test. */
const FIXTURE_SHA256 = '45e6c757aaf3b3155df0bf885130d0407b7882d234fe9668b7d75a3ee0ee2304';
const FIXTURE_URL = new URL('./fixtures/hosting/v1.json', import.meta.url);
const fixture = JSON.parse(readFileSync(FIXTURE_URL, 'utf8')) as Record<string, any>;
const copy = <T>(value: T): T => structuredClone(value);

describe('hosting contract v1', () => {
  it('uses the fixture both repositories pinned', () => {
    expect(createHash('sha256').update(readFileSync(FIXTURE_URL)).digest('hex')).toBe(FIXTURE_SHA256);
  });

  it('knows the vocabulary of the contract', () => {
    expect([...OPERATION_KINDS]).toEqual(fixture.operationKinds);
    expect([...OPERATION_STATUSES]).toEqual(fixture.operationStatuses);
    expect([...TERMINAL_STATUSES]).toEqual(fixture.terminalStatuses);
    expect([...TARGET_STATES]).toEqual(fixture.targetStates);
    expect(HOSTING_ERRORS).toEqual(fixture.errors);
  });

  it('reads an overview as the server writes it, nulls and UTC times kept', () => {
    expect(readHostingOverview(copy(fixture.overview))).toEqual(fixture.overview);
    expect(readHostingOverview(copy(fixture.overviewLocked))).toEqual(fixture.overviewLocked);
  });

  it('refuses an overview that leaves out a field rather than guessing it', () => {
    const withoutLock = copy(fixture.overviewLocked);
    delete withoutLock.targets[0].paymentLock;
    const withoutDue = copy(fixture.overview);
    delete withoutDue.dueAt;

    expect(readHostingOverview(withoutLock)).toBeNull();
    expect(readHostingOverview(withoutDue)).toBeNull();
  });

  it('refuses a time that is not a UTC instant', () => {
    const local = copy(fixture.overview);
    local.dueAt = '2026-12-01T01:00:00+01:00';

    expect(readHostingOverview(local)).toBeNull();
  });

  it('reads an operation as the server writes it', () => {
    expect(readHostingOperation(copy(fixture.operationRunning))).toEqual(fixture.operationRunning);
    expect(readHostingOperation(copy(fixture.operationReconciling))).toEqual(fixture.operationReconciling);
    expect(isTerminal(readHostingOperation(copy(fixture.operationReconciling))!)).toBe(false);
  });

  it('reads a status from a newer version as unknown, never as finished', () => {
    const operation = readHostingOperation(copy(fixture.operationFutureStatus));

    expect(operation).toEqual({ ...fixture.operationFutureStatus, status: 'unknown' });
    expect(isTerminal(operation!)).toBe(false);
  });

  it('reads a target state or operation kind from a newer version as unknown', () => {
    const overview = copy(fixture.overview);
    overview.targets[0].state = 'migrating';
    const operation = copy(fixture.operationRunning);
    operation.kind = 'resize';

    expect(readHostingOverview(overview)?.targets[0]?.state).toBe('unknown');
    expect(readHostingOperation(operation)?.kind).toBe('unknown');
  });

  it('reads a foreign target as the plain not-found refusal', () => {
    expect(readHostingError(fixture.foreignTarget.body)).toEqual({ code: 'target_not_found', operationId: null });
  });

  it('reads an idempotency conflict with the original operation', () => {
    expect(readHostingError(fixture.idempotencyConflict.body)).toEqual({ code: 'idempotency_conflict', operationId: fixture.operationRunning.operationId });
  });

  it('reads a code it does not know, or no JSON at all, as a generic refusal', () => {
    expect(readHostingError({ error: 'region_full' })).toEqual({ code: 'unknown', operationId: null });
    expect(readHostingError(null)).toEqual({ code: 'unknown', operationId: null });
  });

  it('signs a request over the contract message, byte for byte like the server', () => {
    const { request, testOnlySeed, publicKey } = fixture.signing;
    const secret = `${Buffer.from(testOnlySeed, 'hex').toString('base64url')}.${publicKey}`;

    expect(requestMessage(request.method, request.path, request.timestamp, request.body)).toBe(fixture.signing.message);
    expect(signWith(secret, fixture.signing.message)).toBe(fixture.signing.signature);
    expect(publicKeyOf(secret)).toBe(publicKey);
    expect(fingerprint(publicKey)).toBe(fixture.signing.fingerprint);
    expect(SIGNATURE_HEADERS).toEqual(fixture.signing.headers);
    expect(SIGNATURE_WINDOW_SECONDS).toBe(fixture.signing.windowSeconds);
  });

  it('proves the new key for a device challenge and its redemption', () => {
    const { licenceId, publicKey, signedAt, proof } = fixture.deviceChallengeRequest;
    const secret = `${Buffer.from(fixture.signing.testOnlySeed, 'hex').toString('base64url')}.${publicKey}`;

    expect(challengeMessage(licenceId, publicKey, signedAt)).toBe(fixture.deviceChallengeMessage);
    expect(signWith(secret, fixture.deviceChallengeMessage)).toBe(proof);
    expect(redeemMessage(fixture.deviceChallenge.challengeId, fixture.redeemRequest.signedAt)).toBe(fixture.redeemMessage);
    expect(signWith(secret, fixture.redeemMessage)).toBe(fixture.redeemRequest.proof);
  });

  it('reads a checkout link as the server writes it', () => {
    expect(readCheckoutHandoff(copy(fixture.checkoutHandoff))).toEqual(fixture.checkoutHandoff);
    expect(readCheckoutHandoff({ checkoutUrl: 'not a url', expiresAt: fixture.checkoutHandoff.expiresAt })).toBeNull();
    expect(Object.keys(fixture.checkoutHandoffRequest)).toEqual(['licenceId']);
  });

  it('reads a runner permit as the server writes it, a step of a newer version as unknown', () => {
    expect(readRunnerClaim(copy(fixture.runnerClaim))).toEqual(fixture.runnerClaim);
    expect(readRunnerClaim(copy(fixture.runnerClaimRestore))).toEqual(fixture.runnerClaimRestore);
    const newer = copy(fixture.runnerClaim);
    newer.step = 'migrate_data';
    expect(readRunnerClaim(newer)?.step).toBe('unknown');
    const broken = copy(fixture.runnerClaim);
    broken.release.digest = 'sha256:short';
    expect(readRunnerClaim(broken)).toBeNull();
    expect(fixture.artifactReceipt.digest).toBe(fixture.runnerClaim.release.digest);
  });

  it('reads a reconnected target and the takeover refusal', () => {
    expect(readHostingTarget(copy(fixture.reconnected))).toEqual(fixture.reconnected);
    expect(readHostingError(fixture.confirmationRequired.body)).toEqual({ code: 'confirmation_required', operationId: null });
  });
});
