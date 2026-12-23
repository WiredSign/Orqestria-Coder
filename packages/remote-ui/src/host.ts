/**
 * Host adapters for `@orqestria/remote-ui`:
 * - `WebAccountHostAdapter`: runs inside `orqestria.com/account/remote` after TOTP 2FA verification.
 * - `NativeMobileHostAdapter`: runs inside the App Store / Google Play companion app using OS Keychain
 *   Ed25519 controller keys (`orqestria-remote-api-v1` signatures), OAuth 2.0 PKCE, Face ID / Touch ID
 *   biometric unlock, native QR scanning, APNs/FCM push token registration, and `allowBillingLinks = false`
 *   for strict Apple App Store Review Guideline 3.1.1 compliance.
 */
import {
  signRemoteApiMessage,
  toBase64Url,
  utf8Encode,
  type Ed25519Identity,
  type RemoteApiPurpose,
  type RemoteProjectSummary,
} from '@orqestria/remote-protocol';

export interface RemoteDeviceRecord {
  id: string;
  deviceName: string;
  fingerprint: string;
  publicKey?: string | null;
  online: boolean;
  lastSeenAt?: string | null;
}

export interface RemoteTicketGrant {
  wsUrl: string;
  ticket: string;
  sid: string;
  devicePublicKey?: string | null;
}

/** A running dev environment of the desktop (`GET /remote/apps`). */
export interface RemoteAppEntry {
  id: string;
  projectId: string;
  projectName: string;
  workItemId: string;
  state: string;
  label: string;
}

export interface RemoteBrowserSession {
  id: string;
  /** The agent's browser, or the app it opened. */
  kind?: 'browser' | 'app';
  agentName: string;
  title: string;
}

export interface RemoteClientLike {
  readonly fingerprint: string;
  /** Only the direct phone client has them: the running apps and a one-time URL to open one. */
  apps?(): Promise<RemoteAppEntry[]>;
  openApp?(id: string): Promise<string>;
  /** Only the direct phone client has them: the agents' live browsers, and a still picture of one (look only). */
  browserSessions?(): Promise<RemoteBrowserSession[]>;
  browserPreview?(id: string): Promise<{ image?: string; loading?: boolean; starting?: boolean }>;
  projects(): Promise<RemoteProjectSummary[]>;
  conversations(projectId: string): Promise<Array<Record<string, unknown>>>;
  conversation(conversationId: string): Promise<Record<string, unknown>>;
  sendChatMessage(
    projectId: string,
    input: { conversationId?: string; agentId?: string | null; autonomy?: string; message: string },
  ): Promise<Record<string, unknown>>;
  answerChatTask(taskId: string, answer: 'yes' | 'no' | 'merge_only'): Promise<Record<string, unknown>>;
  unblockChatTask(
    taskId: string,
    choice: number | 'retry' | 'stop' | 'more_runs' | { instruction: string },
  ): Promise<Record<string, unknown>>;
  approvals(
    projectId: string,
    state?: 'pending' | 'approved' | 'changes_requested' | 'cancelled',
  ): Promise<Array<Record<string, unknown>>>;
  decideApproval(
    approvalId: string,
    decision: 'approve' | 'request_changes',
    comment?: string,
  ): Promise<Record<string, unknown>>;
  board(projectId: string): Promise<Record<string, unknown>>;
  gitChanges(projectId: string): Promise<Array<Record<string, unknown>> | Record<string, unknown>>;
  gitChangesDiff(projectId: string, scope: string, filePath: string): Promise<Record<string, unknown>>;
  subscribeProjectEvents(
    projectId: string,
    after: number,
    onEvent: (id: number, event: Record<string, unknown>) => void,
    onClosed?: () => void,
  ): () => void;
  close(): void;
}

export interface ResolvedDeviceKeys {
  publicKey: string;
  psk?: string | null;
  keyChanged: boolean;
}

export interface RemoteHostAdapter {
  readonly platform: 'web' | 'ios' | 'android';
  readonly allowBillingLinks: boolean;
  unlockSession(): Promise<boolean>;
  resolveDevicePublicKey(
    deviceId: string,
    hintedKey?: string | null,
  ): Promise<ResolvedDeviceKeys | null>;
  pinDevicePublicKey(deviceId: string, publicKey: string, psk?: string | null): Promise<void>;
  fetchRelayTicket(deviceId: string): Promise<RemoteTicketGrant>;
  listDevices?(): Promise<RemoteDeviceRecord[]>;
  scanPairingQr?(): Promise<string | null>;
  registerPushToken?(token: string, platform: 'ios' | 'android'): Promise<void>;
}

export function readHashCredentials(hash: string): { pk: string | null; psk: string | null } {
  const raw = hash.replace(/^#/, '');
  const params = new URLSearchParams(raw);
  const pk = params.get('pk')?.trim() ?? '';
  const psk = params.get('psk')?.trim() ?? '';
  return {
    pk: /^[A-Za-z0-9_-]{43}$/.test(pk) ? pk : null,
    psk: /^[A-Za-z0-9_-]{43}$/.test(psk) ? psk : null,
  };
}

function randomNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8Encode(text)));
  let hex = '';
  for (const byte of digest) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

export interface WebAccountHostOptions {
  ticketUrl: (deviceId: string) => string;
  csrfToken: string;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  fetchImpl?: typeof fetch;
}

export class WebAccountHostAdapter implements RemoteHostAdapter {
  readonly platform = 'web' as const;
  readonly allowBillingLinks = true;
  private readonly ticketUrl: (deviceId: string) => string;
  private readonly csrfToken: string;
  private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  private readonly fetchImpl: typeof fetch;

  constructor(options: WebAccountHostOptions) {
    this.ticketUrl = options.ticketUrl;
    this.csrfToken = options.csrfToken;
    this.storage = options.storage !== undefined
      ? options.storage
      : typeof window !== 'undefined' ? window.localStorage : null;
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
  }

  async unlockSession(): Promise<boolean> {
    return true;
  }

  private storageKey(deviceId: string): string {
    return `orqestria.remote.pk.${deviceId}`; // i18n-ignore: storage key
  }

  private pskStorageKey(deviceId: string): string {
    return `orqestria.remote.psk.${deviceId}`; // i18n-ignore: storage key
  }

  async resolveDevicePublicKey(
    deviceId: string,
    hintedKey?: string | null,
  ): Promise<ResolvedDeviceKeys | null> {
    const hashCreds = typeof window !== 'undefined' ? readHashCredentials(window.location.hash) : { pk: null, psk: null };
    if ((hashCreds.pk || hashCreds.psk) && typeof window !== 'undefined') {
      try {
        window.history?.replaceState?.(null, '', window.location.pathname + window.location.search);
      } catch {
        // Ignore restricted history environments
      }
      if (window.location.hash) {
        window.location.hash = '';
      }
    }

    const pinnedPk = this.storage?.getItem(this.storageKey(deviceId)) ?? null;
    const pinnedPsk = this.storage?.getItem(this.pskStorageKey(deviceId)) ?? null;

    // A fresh QR scan carries both #pk and #psk from the desktop and authoritatively updates local pins.
    if (hashCreds.pk && hashCreds.psk) {
      await this.pinDevicePublicKey(deviceId, hashCreds.pk, hashCreds.psk);
      return { publicKey: hashCreds.pk, psk: hashCreds.psk, keyChanged: false };
    }

    const candidate = hashCreds.pk ?? (hintedKey && /^[A-Za-z0-9_-]{43}$/.test(hintedKey) ? hintedKey : null);
    const activePsk = hashCreds.psk ?? pinnedPsk ?? null;

    if (candidate) {
      if (!pinnedPk) {
        await this.pinDevicePublicKey(deviceId, candidate, activePsk);
        return { publicKey: candidate, psk: activePsk, keyChanged: false };
      }
      if (pinnedPk !== candidate) {
        return { publicKey: candidate, psk: activePsk, keyChanged: true };
      }
      if (hashCreds.psk && hashCreds.psk !== pinnedPsk) {
        await this.pinDevicePublicKey(deviceId, pinnedPk, hashCreds.psk);
      }
      return { publicKey: pinnedPk, psk: activePsk, keyChanged: false };
    }

    if (pinnedPk) {
      return { publicKey: pinnedPk, psk: activePsk, keyChanged: false };
    }
    return null;
  }

  async pinDevicePublicKey(deviceId: string, publicKey: string, psk?: string | null): Promise<void> {
    try {
      this.storage?.setItem(this.storageKey(deviceId), publicKey);
      if (psk) {
        this.storage?.setItem(this.pskStorageKey(deviceId), psk);
      }
    } catch {
      // Private browsing / quota
    }
  }

  async fetchRelayTicket(deviceId: string): Promise<RemoteTicketGrant> {
    const res = await this.fetchImpl(this.ticketUrl(deviceId), {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-CSRF-TOKEN': this.csrfToken, // i18n-ignore: HTTP header
      },
      body: '{}',
    });
    const data = (await res.json()) as RemoteTicketGrant & { message?: string };
    if (!res.ok) {
      throw new Error(data.message ?? `HTTP ${res.status}`); // i18n-ignore: fallback protocol code
    }
    return data;
  }
}

export interface NativeMobileHostOptions {
  platform: 'ios' | 'android';
  apiBaseUrl: string;
  getControllerIdentity: () => Promise<Ed25519Identity>;
  getSubjectId: () => Promise<string | null>;
  setSubjectId: (subjectId: string) => Promise<void>;
  getPinnedDeviceKey: (deviceId: string) => Promise<string | null>;
  setPinnedDeviceKey: (deviceId: string, publicKey: string) => Promise<void>;
  biometricUnlock: () => Promise<boolean>;
  scanQr?: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
}

export class NativeMobileHostAdapter implements RemoteHostAdapter {
  readonly platform: 'ios' | 'android';
  /** Hard App Store 3.1.1 invariant: never expose purchase, Stripe, or external upgrade links on mobile. */
  readonly allowBillingLinks = false as const;
  private readonly apiBaseUrl: string;
  private readonly opts: NativeMobileHostOptions;
  private readonly fetchImpl: typeof fetch;

  constructor(options: NativeMobileHostOptions) {
    this.platform = options.platform;
    this.apiBaseUrl = options.apiBaseUrl.replace(/\/+$/, '');
    this.opts = options;
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
  }

  async unlockSession(): Promise<boolean> {
    return this.opts.biometricUnlock();
  }

  private parsePinnedBundle(raw: string | null): { publicKey: string; psk?: string } | null {
    if (!raw) return null;
    const [pk, psk] = raw.split('.');
    if (!pk || !/^[A-Za-z0-9_-]{43}$/.test(pk)) return null;
    return {
      publicKey: pk,
      ...(psk && /^[A-Za-z0-9_-]{43}$/.test(psk) ? { psk } : {}),
    };
  }

  async resolveDevicePublicKey(
    deviceId: string,
    hintedKey?: string | null,
  ): Promise<ResolvedDeviceKeys | null> {
    const pinned = this.parsePinnedBundle(await this.opts.getPinnedDeviceKey(deviceId));
    const candidate = hintedKey && /^[A-Za-z0-9_-]{43}$/.test(hintedKey) ? hintedKey : null;
    if (candidate) {
      if (!pinned) {
        await this.opts.setPinnedDeviceKey(deviceId, candidate);
        return { publicKey: candidate, keyChanged: false };
      }
      return {
        publicKey: candidate,
        ...(pinned.psk ? { psk: pinned.psk } : {}),
        keyChanged: pinned.publicKey !== candidate,
      };
    }
    return pinned
      ? { publicKey: pinned.publicKey, ...(pinned.psk ? { psk: pinned.psk } : {}), keyChanged: false }
      : null;
  }

  async pinDevicePublicKey(deviceId: string, publicKey: string, psk?: string | null): Promise<void> {
    const encoded = psk && /^[A-Za-z0-9_-]{43}$/.test(psk) ? `${publicKey}.${psk}` : publicKey;
    await this.opts.setPinnedDeviceKey(deviceId, encoded);
  }

  private async signedRequest<T>(
    purpose: RemoteApiPurpose,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    pathname: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const identity = await this.opts.getControllerIdentity();
    const subjectId = await this.opts.getSubjectId();
    const rawBody = body !== undefined ? JSON.stringify(body) : '';
    const bodySha256 = await sha256Hex(rawBody);
    const timestamp = Math.floor(Date.now() / 1000);
    const nonce = randomNonce();
    const signature = await signRemoteApiMessage(identity.secret, purpose, [
      method,
      pathname,
      String(timestamp),
      nonce,
      bodySha256,
    ]);

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-Orqestria-Remote-Key': identity.publicKey, // i18n-ignore: HTTP header
      'X-Orqestria-Remote-Timestamp': String(timestamp), // i18n-ignore: HTTP header
      'X-Orqestria-Remote-Nonce': nonce, // i18n-ignore: HTTP header
      'X-Orqestria-Remote-Signature': signature, // i18n-ignore: HTTP header
    };
    if (subjectId) {
      headers['X-Orqestria-Remote-Subject'] = subjectId; // i18n-ignore: HTTP header
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const res = await this.fetchImpl(`${this.apiBaseUrl}${pathname}`, {
      method,
      headers,
      ...(body !== undefined ? { body: rawBody } : {}),
    });
    const parsed = (await res.json()) as T & { message?: string };
    if (!res.ok) {
      throw new Error(parsed.message ?? `HTTP ${res.status}`); // i18n-ignore: fallback protocol code
    }
    return parsed;
  }

  async exchangePkceCode(input: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
    deviceLabel: string;
  }): Promise<{ controllerId: string }> {
    const out = await this.signedRequest<{ controllerId: string }>(
      'pkce_bind',
      'POST',
      '/api/v1/remote/controllers/token',
      {
        code: input.code,
        code_verifier: input.codeVerifier,
        redirect_uri: input.redirectUri,
        platform: this.platform,
        label: input.deviceLabel,
      },
    );
    await this.opts.setSubjectId(out.controllerId);
    return out;
  }

  async listDevices(): Promise<RemoteDeviceRecord[]> {
    const out = await this.signedRequest<{ devices: RemoteDeviceRecord[] }>(
      'controller_request',
      'GET',
      '/api/v1/remote/devices',
    );
    return out.devices;
  }

  async fetchRelayTicket(deviceId: string): Promise<RemoteTicketGrant> {
    return this.signedRequest<RemoteTicketGrant>(
      'controller_request',
      'POST',
      `/api/v1/remote/devices/${encodeURIComponent(deviceId)}/ticket`,
      {},
    );
  }

  async approvePairingFromQr(qrUrl: string, licenceId?: string): Promise<RemoteDeviceRecord> {
    const parsed = new URL(qrUrl);
    const creds = readHashCredentials(parsed.hash);

    const directMatch = /^\/(?:r|account\/remote\/devices)\/([^/?#]+)/.exec(parsed.pathname);
    if (directMatch?.[1]) {
      const deviceId = decodeURIComponent(directMatch[1]);
      const out = await this.signedRequest<{ device: RemoteDeviceRecord }>(
        'controller_request',
        'POST',
        '/api/v1/remote/controllers/claim',
        {
          deviceId,
          ...(licenceId ? { licenceId } : {}),
        },
      );
      if (creds.pk) {
        await this.pinDevicePublicKey(out.device.id, creds.pk, creds.psk);
      }
      return out.device;
    }

    const match = /\/account\/remote\/pair\/([^/?#]+)/.exec(parsed.pathname);
    if (!match?.[1]) throw new Error('QR'); // i18n-ignore: internal guard
    const out = await this.signedRequest<{ device: RemoteDeviceRecord }>(
      'controller_request',
      'POST',
      '/api/v1/remote/controllers/pair',
      {
        challengeId: decodeURIComponent(match[1]),
        ...(licenceId ? { licenceId } : {}),
      },
    );
    if (creds.pk) {
      await this.pinDevicePublicKey(out.device.id, creds.pk, creds.psk);
    }
    return out.device;
  }

  async scanPairingQr(): Promise<string | null> {
    return this.opts.scanQr ? this.opts.scanQr() : null;
  }

  async registerPushToken(token: string, platform: 'ios' | 'android'): Promise<void> {
    await this.signedRequest<{ ok: boolean }>('controller_request', 'PUT', '/api/v1/remote/push-token', {
      token,
      platform,
    });
  }
}
