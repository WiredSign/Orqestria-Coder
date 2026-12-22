import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildAuthorizeUrl, createMobileHostAdapter, createPkcePair } from '../src/nativeBridge.ts';

describe('Mobile Companion Native Bridge (PKCE S256 + Keychain + App Store 3.1.1)', () => {
  it('generates RFC 7636 S256 PKCE verifier/challenge pairs and authorize URLs', async () => {
    const { codeVerifier, codeChallenge } = await createPkcePair();
    expect(codeVerifier.length).toBeGreaterThanOrEqual(43);
    const expected = createHash('sha256').update(codeVerifier, 'utf8').digest('base64url');
    expect(codeChallenge).toBe(expected);

    const url = buildAuthorizeUrl({
      apiBaseUrl: 'https://orqestria.com',
      codeChallenge,
      redirectUri: 'orqestria://auth/callback',
      state: 'st-123',
    });
    expect(url).toContain('https://orqestria.com/account/remote/authorize?');
    expect(url).toContain('code_challenge_method=S256');
  });

  it('persists Ed25519 controller identity in SecureStorage and keeps allowBillingLinks = false', async () => {
    const store = new Map<string, string>();
    const adapter = createMobileHostAdapter({
      platform: 'ios',
      apiBaseUrl: 'https://orqestria.com',
      secureStorage: {
        get: async (k) => store.get(k) ?? null,
        set: async (k, v) => { store.set(k, v); },
        remove: async (k) => { store.delete(k); },
      },
      biometrics: { verifyIdentity: async () => true },
    });

    expect(adapter.allowBillingLinks).toBe(false);
    expect(await adapter.unlockSession()).toBe(true);
    await adapter.pinDevicePublicKey('dev-1', 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB');
    expect(await adapter.resolveDevicePublicKey('dev-1')).toEqual({
      publicKey: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      keyChanged: false,
    });
  });
});
