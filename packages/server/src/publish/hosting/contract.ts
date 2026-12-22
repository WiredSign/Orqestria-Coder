/**
 * The hosting API contract v1 as Orqestria reads it (orqestria-account docs/api/hosting-v1.md; the
 * shared fixture is test/fixtures/hosting/v1.json). The account server is the authority: it writes
 * every field, a missing value as null and every time as a UTC instant, and the client only formats
 * what it reads.
 *
 * - An answer that leaves out a field is not read at all (null), so a missing `paymentLock` is never
 *   taken for "unlocked". Fields this version does not know are ignored: a newer server may add them.
 * - A status, state or kind from a newer version reads as `unknown`. It is not terminal and means
 *   neither success nor failure: the caller shows a neutral state and keeps polling.
 * - A refusal is its code. A code this version does not know, or a body that is not the contract's,
 *   reads as `unknown`.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const OPERATION_KINDS = ['create', 'deploy', 'start', 'stop', 'archive', 'delete', 'restore'] as const;
export const OPERATION_STATUSES = ['awaiting_artifact', 'accepted', 'running', 'reconciling', 'succeeded', 'failed', 'cancelled'] as const;
export const TERMINAL_STATUSES = ['succeeded', 'failed', 'cancelled'] as const;
export const TARGET_STATES = ['reserved', 'provisioning', 'live', 'stopped', 'archived'] as const;
/** The steps a runner is given: install a release and switch to it, or switch back to the one before. */
export const CLAIM_STEPS = ['deploy_release', 'restore_release'] as const;
export const HOSTING_ERRORS = {
  unauthenticated: 401,
  forbidden: 403,
  target_not_found: 404,
  quota_unavailable: 409,
  payment_locked: 409,
  admin_locked: 409,
  approval_changed: 409,
  idempotency_conflict: 409,
  confirmation_required: 409,
  invalid_request: 422,
  recovery_code_invalid: 422,
  rate_limited: 429,
} as const;

/** The headers of a signed call, and how far its time may lie from the server's clock. */
export const SIGNATURE_HEADERS = { subject: 'X-Orqestria-Subject', timestamp: 'X-Orqestria-Timestamp', signature: 'X-Orqestria-Signature' } as const;
export const SIGNATURE_WINDOW_SECONDS = 300;

const PREFIX = 'orqestria-hosting-v1';
const message = (...lines: string[]): string => [PREFIX, ...lines].join('\n');

/** What a signed call signs: method, path with query as sent, Unix seconds and the body's SHA-256. */
export function requestMessage(method: string, path: string, timestamp: number, body: string): string {
  return message('request', method.toUpperCase(), path, String(timestamp), createHash('sha256').update(body, 'utf8').digest('hex'));
}

export function challengeMessage(licenceId: string, publicKey: string, signedAt: number): string {
  return message('challenge', licenceId, publicKey, String(signedAt));
}

export function redeemMessage(challengeId: string, signedAt: number): string {
  return message('redeem', challengeId, String(signedAt));
}

/** What a person compares between Orqestria and the licence page: 12 hex digits of the key's SHA-256. */
export function fingerprint(publicKey: string): string {
  return createHash('sha256').update(publicKey, 'utf8').digest('hex').slice(0, 12).replace(/(.{4})(?!$)/g, '$1 ');
}

export type OperationKind = (typeof OPERATION_KINDS)[number];
export type OperationStatus = (typeof OPERATION_STATUSES)[number];
export type TargetState = (typeof TARGET_STATES)[number];
export type HostingErrorCode = keyof typeof HOSTING_ERRORS;

export interface HostingScope {
  paymentLock: boolean;
  adminLock: boolean;
  dueAt: string | null;
  graceEndsAt: string | null;
  stoppedAt: string | null;
  archiveEligibleAt: string | null;
}

export interface HostingTarget extends HostingScope {
  targetId: string;
  projectId: string | null;
  hostname: string | null;
  state: TargetState | 'unknown';
}

export interface HostingOverview extends HostingScope {
  licenceId: string;
  quota: { entitled: number; available: number; reserved: number; used: number };
  targets: HostingTarget[];
}

export interface HostingOperation {
  operationId: string;
  targetId: string;
  kind: OperationKind | 'unknown';
  status: OperationStatus | 'unknown';
  step: string | null;
  updatedAt: string;
  errorCode: string | null;
  retryAt: string | null;
}

/** A runner's permit for one step of one operation (contract "Runners, packages and permits"). */
export interface RunnerClaim {
  claimId: string;
  operationId: string;
  targetId: string;
  step: (typeof CLAIM_STEPS)[number] | 'unknown';
  expiresAt: string;
  hostname: string;
  machine: { privateIpv4: string; hostKey: string };
  release: { artifactRef: string | null; digest: string; previousDigest: string | null };
}

/** A single-use link for the licence's owner to buy server places (contract "Buying server places"). */
export interface CheckoutHandoff {
  checkoutUrl: string;
  expiresAt: string;
}

export interface HostingRefusal {
  code: HostingErrorCode | 'unknown';
  operationId: string | null;
}

/** One of `known`, or `unknown` for a value a newer contract version added. */
function known<const T extends readonly string[]>(values: T) {
  return z.string().transform((value): T[number] | 'unknown' => ((values as readonly string[]).includes(value) ? value : 'unknown'));
}

const id = z.string().min(1);
const instant = z.iso.datetime();
const count = z.number().int().nonnegative();
const scope = {
  paymentLock: z.boolean(),
  adminLock: z.boolean(),
  dueAt: instant.nullable(),
  graceEndsAt: instant.nullable(),
  stoppedAt: instant.nullable(),
  archiveEligibleAt: instant.nullable(),
};
const target = z.object({ targetId: id, projectId: id.nullable(), hostname: z.string().min(1).nullable(), state: known(TARGET_STATES), ...scope });
const overview = z.object({
  licenceId: id,
  quota: z.object({ entitled: count, available: count, reserved: count, used: count }),
  ...scope,
  targets: z.array(target),
});
const operation = z.object({
  operationId: id,
  targetId: id,
  kind: known(OPERATION_KINDS),
  status: known(OPERATION_STATUSES),
  step: z.string().min(1).nullable(),
  updatedAt: instant,
  errorCode: z.string().min(1).nullable(),
  retryAt: instant.nullable(),
});
const refusal = z.object({ error: z.string(), operationId: id.optional() });
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const claim = z.object({
  claimId: id,
  operationId: id,
  targetId: id,
  step: known(CLAIM_STEPS),
  expiresAt: instant,
  hostname: z.string().min(1),
  machine: z.object({ privateIpv4: z.ipv4(), hostKey: z.string().min(1) }),
  release: z.object({ artifactRef: z.string().min(1).nullable(), digest, previousDigest: digest.nullable() }),
});

export function readHostingOverview(value: unknown): HostingOverview | null {
  const parsed = overview.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function readHostingTarget(value: unknown): HostingTarget | null {
  const parsed = target.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function readHostingOperation(value: unknown): HostingOperation | null {
  const parsed = operation.safeParse(value);
  return parsed.success ? parsed.data : null;
}

const checkoutHandoff = z.object({ checkoutUrl: z.url({ protocol: /^https?$/ }), expiresAt: instant });

export function readCheckoutHandoff(value: unknown): CheckoutHandoff | null {
  const parsed = checkoutHandoff.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function readRunnerClaim(value: unknown): RunnerClaim | null {
  const parsed = claim.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function readHostingError(value: unknown): HostingRefusal {
  const parsed = refusal.safeParse(value);
  const error = parsed.success ? parsed.data.error : null;
  const code = error !== null && Object.hasOwn(HOSTING_ERRORS, error) ? (error as HostingErrorCode) : 'unknown';
  return { code, operationId: (parsed.success ? parsed.data.operationId : undefined) ?? null };
}

/** Finished for good: succeeded, failed or cancelled. An unknown status is not. */
export function isTerminal(operation: HostingOperation): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(operation.status);
}
