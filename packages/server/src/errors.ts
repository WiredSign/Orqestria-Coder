import type { LocalizedString } from '@orqestria/i18n';
// Installs the per-request locale before any message is rendered.
import './locale.ts';

export type ErrorCode =
  | 'validation_error'
  | 'not_found'
  | 'conflict'
  | 'invalid_transition'
  | 'version_conflict'
  | 'forbidden_path'
  | 'not_a_repository'
  | 'requires_approval'
  | 'idempotency_conflict'
  | 'git_error'
  | 'unauthorized'
  | 'forbidden'
  | 'folder_access_denied'
  | 'payload_too_large'
  | 'internal_error';

const STATUS: Record<ErrorCode, number> = {
  validation_error: 400,
  not_found: 404,
  conflict: 409,
  invalid_transition: 409,
  version_conflict: 409,
  forbidden_path: 422,
  not_a_repository: 422,
  requires_approval: 409,
  idempotency_conflict: 409,
  git_error: 500,
  unauthorized: 401,
  forbidden: 403,
  folder_access_denied: 403,
  payload_too_large: 413,
  internal_error: 500,
};

/**
 * Expected failure with a stable code; the HTTP layer maps it to a status. The message is a
 * LocalizedString (m.srv_…() from @orqestria/i18n, rendered in the request's language), so a raw
 * string literal does not compile; text that cannot be translated goes through verbatim().
 */
export class DomainError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: LocalizedString, details?: Record<string, unknown>) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }

  get status(): number {
    return STATUS[this.code];
  }
}
