/**
 * Capacitor native mobile entrypoint (`com.orqestria.remote`) for iOS App Store & Google Play.
 *
 * Bridges Capacitor native plugins (Keychain/Keystore, Face ID / BiometricPrompt, Camera QR scanner,
 * ASWebAuthenticationSession / Custom Tabs OAuth 2.0 PKCE S256, and APNs / FCM push registration)
 * into `createMobileHostAdapter` + `mountRemoteApp`, while keeping `allowBillingLinks = false`
 * in strict compliance with Apple App Store Review Guideline 3.1.1.
 */
import '@orqestria/remote-ui/styles.css';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { m, setLocale } from '@orqestria/i18n';
import { mountRemoteApp, type RemoteAppHandle, type RemoteDeviceRecord } from '@orqestria/remote-ui';
import { buildAuthorizeUrl, createMobileHostAdapter, createPkcePair, type SecureStoragePlugin } from './nativeBridge.ts';

interface NativeKeychainBridge {
  get(opts: { key: string }): Promise<{ value: string | null }>;
  set(opts: { key: string; value: string }): Promise<void>;
  remove(opts: { key: string }): Promise<void>;
}

interface NativeBiometricBridge {
  verify(): Promise<{ verified: boolean }>;
}

interface NativeScannerBridge {
  scan(): Promise<{ content: string | null }>;
}

interface NativePushBridge {
  register(): Promise<void>;
  addListener(
    eventName: 'registration',
    listenerFunc: (token: { value: string }) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

interface NativeAppUrlBridge {
  addListener(
    eventName: 'appUrlOpen',
    listenerFunc: (event: { url: string }) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  openAuthSession?(opts: { url: string; callbackScheme: string }): Promise<{ url?: string | null }>;
}

const KeychainPlugin = registerPlugin<NativeKeychainBridge>('OrqestriaKeychain');
const BiometricPlugin = registerPlugin<NativeBiometricBridge>('OrqestriaBiometrics');
const ScannerPlugin = registerPlugin<NativeScannerBridge>('OrqestriaScanner');
const PushPlugin = registerPlugin<NativePushBridge>('PushNotifications');
const AppPlugin = registerPlugin<NativeAppUrlBridge>('App'); // i18n-ignore: Capacitor plugin name

const REDIRECT_URI = 'orqestria://auth/callback'; // i18n-ignore: custom URI scheme
const PKCE_VERIFIER_STORAGE = 'orqestria.pkce.verifier'; // i18n-ignore: storage key
const PKCE_STATE_STORAGE = 'orqestria.pkce.state'; // i18n-ignore: storage key

function detectLocale(): 'en' | 'hu' | 'de' {
  const lang = (navigator.language || 'en').slice(0, 2).toLowerCase();
  if (lang === 'hu' || lang === 'de') return lang;
  return 'en';
}

function createSecureStorage(): SecureStoragePlugin {
  if (Capacitor.isNativePlatform()) {
    return {
      get: async (key) => {
        try {
          const out = await KeychainPlugin.get({ key });
          return out.value ?? null;
        } catch {
          return localStorage.getItem(key);
        }
      },
      set: async (key, value) => {
        try {
          await KeychainPlugin.set({ key, value });
        } catch {
          localStorage.setItem(key, value);
        }
      },
      remove: async (key) => {
        try {
          await KeychainPlugin.remove({ key });
        } catch {
          localStorage.removeItem(key);
        }
      },
    };
  }
  return {
    get: async (key) => localStorage.getItem(key),
    set: async (key, value) => {
      localStorage.setItem(key, value);
    },
    remove: async (key) => {
      localStorage.removeItem(key);
    },
  };
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: Array<Node | string>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  for (const child of children) {
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

async function bootMobileCompanion(): Promise<void> {
  const locale = detectLocale();
  setLocale(locale, { reload: false });
  document.documentElement.lang = locale;

  const root = document.getElementById('orqestria-mobile-root');
  if (!root) return;

  const platform: 'ios' | 'android' = Capacitor.getPlatform() === 'android' ? 'android' : 'ios';
  const secureStorage = createSecureStorage();
  const adapter = createMobileHostAdapter({
    platform,
    apiBaseUrl: 'https://orqestria.com',
    secureStorage,
    biometrics: {
      verifyIdentity: async () => {
        if (!Capacitor.isNativePlatform()) return true;
        try {
          const res = await BiometricPlugin.verify();
          return res.verified;
        } catch {
          return false;
        }
      },
    },
    qrScanner: {
      scan: async () => {
        if (!Capacitor.isNativePlatform()) return null;
        const res = await ScannerPlugin.scan();
        return res.content ?? null;
      },
    },
  });

  let activeWorkspace: RemoteAppHandle | null = null;

  const setupPushIfAuthorized = async (): Promise<void> => {
    if (!Capacitor.isNativePlatform()) return;
    try {
      await PushPlugin.addListener('registration', (token) => {
        void adapter.registerPushToken(token.value, platform);
      });
      await PushPlugin.register();
    } catch {
      // Push permission declined or simulator
    }
  };

  const openDevice = async (device: RemoteDeviceRecord, hintedPublicKey?: string | null): Promise<void> => {
    activeWorkspace?.destroy();
    root.replaceChildren();
    activeWorkspace = await mountRemoteApp(root, {
      deviceId: device.id,
      deviceName: device.deviceName,
      hintedPublicKey: hintedPublicKey ?? device.publicKey ?? null,
      locale,
      adapter,
    });
  };

  const handleIncomingUrl = async (rawUrl: string): Promise<void> => {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'orqestria:' || parsed.pathname === '/mobile/callback') {
      const code = parsed.searchParams.get('code');
      const state = parsed.searchParams.get('state');
      const expectedState = await secureStorage.get(PKCE_STATE_STORAGE);
      const verifier = await secureStorage.get(PKCE_VERIFIER_STORAGE);
      if (code && verifier && expectedState && state === expectedState) {
        await adapter.exchangePkceCode({
          code,
          codeVerifier: verifier,
          redirectUri: REDIRECT_URI,
          deviceLabel: platform === 'ios' ? 'iPhone' : 'Android', // i18n-ignore: product model label
        });
        await secureStorage.remove(PKCE_VERIFIER_STORAGE);
        await secureStorage.remove(PKCE_STATE_STORAGE);
        await setupPushIfAuthorized();
        await renderHome();
      }
      return;
    }

    if (
      parsed.pathname.startsWith('/r/') ||
      parsed.pathname.startsWith('/account/remote/pair/') ||
      parsed.pathname.startsWith('/account/remote/devices/')
    ) {
      const paired = await adapter.approvePairingFromQr(rawUrl);
      await openDevice(paired);
    }
  };

  if (Capacitor.isNativePlatform()) {
    void AppPlugin.addListener('appUrlOpen', ({ url }) => {
      void handleIncomingUrl(url);
    });
  }

  const startPkceSignIn = async (): Promise<void> => {
    const { codeVerifier, codeChallenge } = await createPkcePair();
    const stateBytes = new Uint8Array(16);
    crypto.getRandomValues(stateBytes);
    const state = Array.from(stateBytes, (b) => b.toString(16).padStart(2, '0')).join('');
    await secureStorage.set(PKCE_VERIFIER_STORAGE, codeVerifier);
    await secureStorage.set(PKCE_STATE_STORAGE, state);
    const url = buildAuthorizeUrl({
      apiBaseUrl: 'https://orqestria.com',
      codeChallenge,
      redirectUri: REDIRECT_URI,
      state,
    });
    if (Capacitor.isNativePlatform() && AppPlugin.openAuthSession) {
      const out = await AppPlugin.openAuthSession({ url, callbackScheme: 'orqestria' });
      if (out.url) await handleIncomingUrl(out.url);
      return;
    }
    window.location.assign(url);
  };

  const renderHome = async (): Promise<void> => {
    activeWorkspace?.destroy();
    activeWorkspace = null;
    root.replaceChildren();

    const shell = el('div', { class: 'orq-remote-shell' });
    const header = el(
      'header',
      { class: 'orq-remote-header' },
      el('div', { class: 'orq-remote-brand' }, el('strong', {}, m.remote_ui_title()), el('span', { class: 'orq-remote-badge' }, m.remote_ui_e2ee_badge())),
    );
    const body = el('main', { class: 'orq-remote-main' });
    shell.append(header, body);
    root.append(shell);

    try {
      const devices = await adapter.listDevices();
      const scanBtn = el('button', { type: 'button', class: 'orq-remote-btn orq-remote-btn--primary' }, m.remote_ui_scan_qr());
      scanBtn.addEventListener('click', () => {
        void (async () => {
          const qr = await adapter.scanPairingQr();
          if (qr) {
            const paired = await adapter.approvePairingFromQr(qr);
            await openDevice(paired);
          }
        })();
      });

      const card = el('section', { class: 'orq-remote-card' }, el('p', {}, m.remote_ui_companion_hint()), scanBtn);
      body.append(card);

      for (const dev of devices) {
        const openBtn = el('button', { type: 'button', class: 'orq-remote-btn' }, dev.deviceName);
        openBtn.addEventListener('click', () => {
          void openDevice(dev);
        });
        body.append(el('section', { class: 'orq-remote-card' }, openBtn));
      }
    } catch {
      const signInBtn = el('button', { type: 'button', class: 'orq-remote-btn orq-remote-btn--primary' }, m.remote_pair_button());
      signInBtn.addEventListener('click', () => {
        void startPkceSignIn();
      });
      body.append(el('section', { class: 'orq-remote-card' }, el('p', {}, m.remote_ui_companion_hint()), signInBtn));
    }
  };

  await renderHome();
}

if (typeof document !== 'undefined') {
  void bootMobileCompanion();
}
