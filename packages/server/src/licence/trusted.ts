/**
 * The licence key issuers this Orqestria trusts (licence keys design): the public half of each
 * issuer key, by `kid`. The private halves never come here; `npm run licence -- init` prints the
 * line to add. A new or replacement issuer reaches the apps with an update.
 */
import type { TrustedKey } from './key.ts';

export const TRUSTED_KEYS: TrustedKey[] = [
  // Made 2026-10-23 on Gábor's Mac (Keychain: orqestria-licence-issuer); the account server takes it over.
  { kid: 'orq-1', publicKey: 'jvRLlFCMnl-c0z8UqqnsfR-El-uC747h0V2kbuNdVms' },
];
