/**
 * The account server's `/api/v1/remote/host` endpoints, called as this computer (Ed25519-signed through
 * RemoteControlService.accountCall): the computer's own hostname and relay token, and the ACME DNS-01 TXT
 * values for its certificate. Errors carry only a kind; tokens never reach an error or a log.
 */
const HOSTNAME_RE = /^[a-z0-9]{16}\.[a-z0-9][a-z0-9.-]{0,200}$/;
const RELAY_TOKEN_RE = /^[0-9a-f]{32,128}$/;
const TXT_VALUE_RE = /^[A-Za-z0-9_-]{43}$/;

export type HostClientErrorKind = 'licence_ineligible' | 'unauthenticated' | 'no_remote_host' | 'rate_limited' | 'invalid_value' | 'unavailable';

export class HostClientError extends Error {
  readonly kind: HostClientErrorKind;
  constructor(kind: HostClientErrorKind) {
    super(`remote-host:${kind}`);
    this.name = 'HostClientError';
    this.kind = kind;
  }
}

export type RemoteHost = { hostname: string; relayToken: string };

export interface HostClient {
  register(): Promise<RemoteHost>;
  check(): Promise<string | null>;
  setAcmeTxt(values: string[]): Promise<void>;
  clearAcmeTxt(): Promise<void>;
  release(): Promise<void>;
}

export type AccountCall = (method: 'POST' | 'PUT' | 'DELETE', path: string, payload?: Record<string, unknown>) => Promise<{ status: number; json: unknown }>;

function failure(status: number): HostClientError {
  if (status === 401) return new HostClientError('unauthenticated');
  if (status === 402 || status === 403) return new HostClientError('licence_ineligible');
  if (status === 409) return new HostClientError('no_remote_host');
  if (status === 422) return new HostClientError('invalid_value');
  if (status === 429) return new HostClientError('rate_limited');
  return new HostClientError('unavailable');
}

export function createHostClient(call: AccountCall): HostClient {
  return {
    async check() {
      const r = await call('POST', '/api/v1/remote/access');
      const grant = r.json as { plan?: unknown; subjectId?: unknown } | null;
      const plan = grant?.plan;
      if (r.status !== 200 || (plan !== 'remote' && plan !== 'team')) throw failure(r.status);
      return plan === 'team' && typeof grant?.subjectId === 'string' ? grant.subjectId : null;
    },
    async register() {
      const r = await call('POST', '/api/v1/remote/host');
      if (r.status !== 200 && r.status !== 201) throw failure(r.status);
      const j = r.json as Record<string, unknown> | null;
      const hostname = j?.hostname;
      const relayToken = j?.relay_token;
      if (typeof hostname !== 'string' || !HOSTNAME_RE.test(hostname)) throw new HostClientError('unavailable');
      if (typeof relayToken !== 'string' || !RELAY_TOKEN_RE.test(relayToken)) throw new HostClientError('unavailable');
      return { hostname, relayToken };
    },
    async setAcmeTxt(values) {
      if (!values.length || values.length > 2 || values.some((v) => !TXT_VALUE_RE.test(v))) throw new HostClientError('invalid_value');
      const r = await call('PUT', '/api/v1/remote/host/acme', { values });
      if (r.status !== 204) throw failure(r.status);
    },
    async clearAcmeTxt() {
      const r = await call('DELETE', '/api/v1/remote/host/acme');
      if (r.status !== 204) throw failure(r.status);
    },
    async release() {
      const r = await call('DELETE', '/api/v1/remote/host');
      if (r.status !== 204) throw failure(r.status);
    },
  };
}
