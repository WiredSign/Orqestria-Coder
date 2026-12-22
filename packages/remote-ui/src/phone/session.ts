/** Phone session: the token (this tab only), the signed strings of the device key, and the gateway calls. */
import { getLocale, m } from '@orqestria/i18n';

export const TOKEN_KEY = 'orqestria.phoneSession';
export const LOCKED_KEY = 'orqestria.phoneLocked';
/** Which passkey this phone uses, so one keychain with several pairings offers the right one. */
export const CREDENTIAL_KEY = 'orqestria.phoneCredential';

// Domain prefixes of the device-key signatures; the gateway verifies the same strings.
export const pairSignedData = (challenge: string): string => `orqestria-phone-pair:${challenge}`;
export const loginSignedData = (challenge: string): string => `orqestria-phone-login:${challenge}`;
export const installSignedData = (challenge: string): string => `orqestria-phone-install:${challenge}`;
export const prepareSignedData = (token: string): string => `orqestria-phone-prepare:${token}`;

export function phoneToken(): string | null {
  try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; }
}

export function setToken(token: string | null): void {
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch { /* storage blocked: the token lives for this page load only */ }
}

export class PhoneError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/** Calls a `/remote/*` route; 502/503/504 or a failed fetch means the computer cannot be reached. */
export async function call<T>(path: string, body?: unknown, token?: string, method: 'GET' | 'POST' = 'POST'): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: {
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        'accept-language': getLocale(),
        ...(token ? { authorization: `Bearer ${token}` } : {}), // i18n-ignore: machine text or product name
      },
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    });
  } catch {
    throw new PhoneError(m.phone_unreachable(), 0);
  }
  if (res.status === 502 || res.status === 503 || res.status === 504) throw new PhoneError(m.phone_unreachable(), res.status);
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try { json = text ? (JSON.parse(text) as Record<string, unknown>) : {}; } catch { /* not JSON */ }
  if (!res.ok) {
    const error = json.error;
    const message = typeof error === 'string' ? error
      : error && typeof (error as { message?: unknown }).message === 'string' ? (error as { message: string }).message
        : m.phone_pair_failed();
    throw new PhoneError(message, res.status);
  }
  return json as T;
}

/** A short, recognisable name for the question shown on the computer: "iPhone (Safari)". */
export function deviceName(ua: string = navigator.userAgent): string {
  const device = /iPad/.test(ua) ? 'iPad' : /iPhone/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'Phone'; // i18n-ignore: machine text or product name
  const browser = /EdgA?\//.test(ua) ? 'Edge' : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /CriOS|Chrome/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : ''; // i18n-ignore: machine text or product name
  return browser ? `${device} (${browser})` : device;
}
