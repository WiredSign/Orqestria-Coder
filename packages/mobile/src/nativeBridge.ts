/**
 * Native bridge wiring iOS Keychain / Android Keystore, Face ID / Touch ID (`LAError` / `BiometricPrompt`),
 * `ASWebAuthenticationSession` OAuth 2.0 PKCE S256 challenge generation, native QR scanner,
 * and APNs / FCM push registration into `NativeMobileHostAdapter`.
 */
import { generateEd25519Identity, toBase64Url, utf8Encode, type Ed25519Identity } from '@orqestria/remote-protocol';
import { NativeMobileHostAdapter } from '@orqestria/remote-ui';

export interface SecureStoragePlugin {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface BiometricPlugin {
  verifyIdentity(): Promise<boolean>;
}

export interface QrScannerPlugin {
  scan(): Promise<string | null>;
}

export interface MobileNativePlugins {
  platform: 'ios' | 'android';
  apiBaseUrl?: string;
  secureStorage: SecureStoragePlugin;
  biometrics: BiometricPlugin;
  qrScanner?: QrScannerPlugin;
  fetchImpl?: typeof fetch;
}

const CONTROLLER_SECRET_KEY = 'orqestria.controller.ed25519';
const CONTROLLER_SUBJECT_KEY = 'orqestria.controller.subject';
const PINNED_DEVICE_PREFIX = 'orqestria.device.pk.';

export async function createPkcePair(): Promise<{ codeVerifier: string; codeChallenge: string }> {
  const random = new Uint8Array(32);
  crypto.getRandomValues(random);
  const codeVerifier = toBase64Url(random);
  const digest = await crypto.subtle.digest('SHA-256', utf8Encode(codeVerifier));
  const codeChallenge = toBase64Url(new Uint8Array(digest));
  return { codeVerifier, codeChallenge };
}

export function buildAuthorizeUrl(params: {
  apiBaseUrl: string;
  codeChallenge: string;
  redirectUri: string;
  state: string;
}): string {
  const url = new URL('/account/remote/authorize', params.apiBaseUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('state', params.state);
  return url.toString();
}

export function createMobileHostAdapter(plugins: MobileNativePlugins): NativeMobileHostAdapter {
  let cachedIdentity: Ed25519Identity | null = null;

  const getControllerIdentity = async (): Promise<Ed25519Identity> => {
    if (cachedIdentity) return cachedIdentity;
    const saved = await plugins.secureStorage.get(CONTROLLER_SECRET_KEY);
    if (saved) {
      const [, publicKey] = saved.split('.');
      if (publicKey) {
        cachedIdentity = { secret: saved, publicKey };
        return cachedIdentity;
      }
    }
    const created = await generateEd25519Identity();
    await plugins.secureStorage.set(CONTROLLER_SECRET_KEY, created.secret);
    cachedIdentity = created;
    return created;
  };

  return new NativeMobileHostAdapter({
    platform: plugins.platform,
    apiBaseUrl: plugins.apiBaseUrl ?? 'https://orqestria.com',
    getControllerIdentity,
    getSubjectId: () => plugins.secureStorage.get(CONTROLLER_SUBJECT_KEY),
    setSubjectId: (id) => plugins.secureStorage.set(CONTROLLER_SUBJECT_KEY, id),
    getPinnedDeviceKey: (deviceId) => plugins.secureStorage.get(`${PINNED_DEVICE_PREFIX}${deviceId}`),
    setPinnedDeviceKey: (deviceId, pk) => plugins.secureStorage.set(`${PINNED_DEVICE_PREFIX}${deviceId}`, pk),
    biometricUnlock: () => plugins.biometrics.verifyIdentity(),
    ...(plugins.qrScanner ? { scanQr: () => plugins.qrScanner!.scan() } : {}),
    ...(plugins.fetchImpl ? { fetchImpl: plugins.fetchImpl } : {}),
  });
}
