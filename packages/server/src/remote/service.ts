/**
 * Outbound-only End-to-End Encrypted (E2EE) Remote Control service.
 *
 * - Never opens a network port: connects outbound over WSS (`orqestria-relay`) using short-lived
 *   EdDSA `RelayTicket`s issued by `orqestria.com` after Ed25519 proof-of-possession + active licence check.
 * - Terminates X25519 + HKDF-SHA256 + AES-256-GCM sessions locally using the OS Keychain Ed25519 device key,
 *   and forwards decrypted RPC / SSE calls to the loopback HTTP server tagged with an unguessable per-boot
 *   channel secret so `http.ts` enforces `allowRemoteRequest` (`403 forbidden` on host/secret/admin routes).
 * - Renders the pairing / device QR code (`#pk=<publicKey>` URL fragment) completely offline in SVG.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { hostname } from 'node:os';
import { dirname } from 'node:path';
import { m, verbatim } from '@orqestria/i18n';
import {
  DeviceE2eeSession,
  createDeviceMux,
  deviceKeyFingerprint,
  ensureSecretHasPsk,
  fromBase64Url,
  generateDeviceSecret,
  pskFromSecret,
  rotatePairingSecret,
  publicKeyFromSecret,
  renderQrSvg,
  signRemoteApiMessage,
  toBase64Url,
  utf8Decode,
  ACCESS_GRACE_MS,
  type DeviceMux,
  type RemoteApiPurpose,
  type ServerHello,
} from '@orqestria/remote-protocol';
import { z } from 'zod';
import { DomainError } from '../errors.ts';
import type { EventStore } from '../events.ts';
import type { LicenceService } from '../licence/service.ts';
import type { SettingsStore } from '../settings.ts';
import { RemoteKeyStoreUnavailable, type RemoteKeyStore } from './keyStore.ts';

export type RemoteAccountFetch = (
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface RemoteSessionInfo {
  sid: string;
  label: string;
  connectedAt: string;
}

export interface RemoteControlView {
  enabled: boolean;
  preventSleep: boolean;
  deviceName: string;
  state: 'disabled' | 'pending' | 'connecting' | 'online' | 'error' | 'store_unavailable';
  subjectId: string | null;
  publicKey: string | null;
  fingerprint: string | null;
  shareUrl: string | null;
  qrSvg: string | null;
  pairingCode: string | null;
  connectedClients: number;
  sessions: RemoteSessionInfo[];
  problem: string | null;
}

export interface LocalLoopbackBridge {
  getPort: () => number | null;
  getOwnerToken: () => string;
  channelSecret: string;
  /** Phone access's own channel (remote/phone), with the wider device boundary (scope.ts). */
  deviceChannelSecret: string;
}

const savedSchema = z.object({
  enabled: z.boolean().default(false),
  deviceName: z.string().min(1).max(80).optional(),
  publicKey: z.string().nullable().default(null),
  subjectId: z.string().nullable().default(null),
  licenceId: z.string().nullable().default(null),
  challenge: z
    .object({
      challengeId: z.string(),
      pairUrl: z.string(),
      code: z.string(),
      expiresAt: z.string(),
    })
    .nullable()
    .default(null),
});

type SavedState = z.infer<typeof savedSchema>;

interface PeerEntry {
  sid: string;
  label: string;
  connectedAt: string;
  e2ee: DeviceE2eeSession;
  mux: DeviceMux;
  handshakeComplete: boolean;
}

function defaultDeviceSlug(rawName: string): string {
  const cleaned = rawName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || 'orqestria-computer';
}

function normalizeAccountOrigin(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  try {
    return new URL(trimmed).origin;
  } catch {
    return trimmed.replace(/\/api\/v1$/, '') || 'https://orqestria.com';
  }
}

function validateDeviceName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > 80 || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    throw new DomainError('validation_error', m.srv_remote_device_name_invalid());
  }
  return trimmed;
}

const SAFE_FORWARD_HEADERS = new Set([
  'accept',
  'accept-language',
  'content-type',
  'idempotency-key',
  'x-orqestria-filename',
]);

export interface RemoteControlServiceDeps {
  file: string;
  store: RemoteKeyStore;
  settings: SettingsStore;
  events: EventStore;
  licence: LicenceService;
  accountUrl: string;
  defaultDeviceName?: () => string;
  fetch?: RemoteAccountFetch;
  pollMs?: number;
}

export class RemoteControlService {
  private readonly d: RemoteControlServiceDeps;
  private readonly accountOrigin: string;
  private bridge: LocalLoopbackBridge | null = null;
  private ws: WebSocket | null = null;
  private wsOnline = false;
  private accessConfirmedAt = 0;
  private peers = new Map<string, PeerEntry>();
  private loopTimer: ReturnType<typeof setTimeout> | null = null;
  private syncing = false;
  private closed = false;
  private lastProblem: string | null = null;
  private readonly unsubEvents: () => void;
  private lastNotifyMs = 0;

  constructor(deps: RemoteControlServiceDeps) {
    this.d = deps;
    this.accountOrigin = normalizeAccountOrigin(deps.accountUrl);
    this.unsubEvents = deps.events.subscribe((ev) => {
      if (this.closed || this.peers.size > 0) return;
      if (
        ev.type === 'approval.created' ||
        ev.type === 'run.blocked' ||
        ev.type === 'run.completed' ||
        ev.type === 'chat.task_waiting'
      ) {
        void this.notifyWakeup(ev.type, ev.projectId).catch(() => undefined);
      }
    });
  }

  /** The loopback server, its owner token and the remote channel secret, once http.ts attached them. */
  localUpstream(): { port: number; token: string; channelSecret: string; deviceSecret: string } | null {
    const port = this.bridge?.getPort() ?? null;
    return this.bridge && port ? { port, token: this.bridge.getOwnerToken(), channelSecret: this.bridge.channelSecret, deviceSecret: this.bridge.deviceChannelSecret } : null;
  }

  attachLocalBridge(bridge: LocalLoopbackBridge): void {
    this.bridge = bridge;
    if (!this.closed && this.readSaved().enabled) {
      this.scheduleSync(10);
    }
  }

  start(): void {
    if (!this.closed && this.readSaved().enabled) {
      this.scheduleSync(50);
    }
  }

  /** Lightweight synchronous summary for macOS / Windows tray & keepAwake polling. */
  activity(): { enabled: boolean; connectedClients: number; keepAwake: boolean } {
    const saved = this.readSaved();
    const preventSleep = this.d.settings.get('remote.preventSleep');
    const connectedClients = [...this.peers.values()].filter((p) => p.handshakeComplete).length;
    return {
      enabled: saved.enabled,
      connectedClients,
      keepAwake: saved.enabled && (preventSleep || connectedClients > 0),
    };
  }

  async view(): Promise<RemoteControlView> {
    const saved = this.readSaved();
    const preventSleep = this.d.settings.get('remote.preventSleep');
    const deviceName = saved.deviceName ?? defaultDeviceSlug(this.d.defaultDeviceName?.() ?? hostname());

    let secret: string | null = null;
    try {
      secret = await this.d.store.read();
    } catch (err) {
      if (err instanceof RemoteKeyStoreUnavailable) {
        return {
          enabled: saved.enabled,
          preventSleep,
          deviceName,
          state: 'store_unavailable',
          subjectId: null,
          publicKey: null,
          fingerprint: null,
          shareUrl: null,
          qrSvg: null,
          pairingCode: null,
          connectedClients: 0,
          sessions: [],
          problem: m.srv_remote_keystore_unavailable(),
        };
      }
      throw err;
    }

    const publicKey = secret ? publicKeyFromSecret(secret) : null;
    const psk = secret ? pskFromSecret(secret) : null;
    const keyMatches = Boolean(publicKey && saved.publicKey === publicKey);
    const subjectId = keyMatches ? saved.subjectId : null;

    let shareUrl: string | null = null;
    if (publicKey && psk && subjectId) {
      shareUrl = `${this.accountOrigin}/r/${encodeURIComponent(subjectId)}#pk=${publicKey}&psk=${psk}`;
    } else if (publicKey && subjectId) {
      shareUrl = `${this.accountOrigin}/r/${encodeURIComponent(subjectId)}#pk=${publicKey}`;
    }

    const qrSvg = shareUrl ? renderQrSvg(shareUrl, 2) : null;
    const sessions = [...this.peers.values()]
      .filter((p) => p.handshakeComplete)
      .map(({ sid, label, connectedAt }) => ({ sid, label, connectedAt }));

    let state: RemoteControlView['state'] = 'disabled';
    if (saved.enabled) {
      const needsSync = !subjectId || !psk || (Boolean(this.bridge) && !this.wsOnline);
      if (keyMatches && needsSync && !this.closed && !this.syncing && !this.loopTimer) {
        this.scheduleSync(50);
      }
      if (this.lastProblem && !this.wsOnline) state = 'error';
      else if (this.wsOnline) state = 'online';
      else state = 'connecting';
    }

    return {
      enabled: saved.enabled,
      preventSleep,
      deviceName,
      state,
      subjectId,
      publicKey,
      fingerprint: publicKey ? deviceKeyFingerprint(publicKey) : null,
      shareUrl,
      qrSvg,
      pairingCode: null,
      connectedClients: sessions.length,
      sessions,
      problem: saved.enabled ? this.lastProblem : null,
    };
  }

  async update(
    patch: { enabled?: boolean; preventSleep?: boolean; deviceName?: string },
    actor: string,
  ): Promise<RemoteControlView> {
    if (patch.preventSleep !== undefined) {
      this.d.settings.update({ 'remote.preventSleep': patch.preventSleep }, actor);
    }

    if (patch.enabled ?? this.readSaved().enabled) await this.d.licence.refreshForHostedAccess();
    const current = this.readSaved();
    const deviceName =
      patch.deviceName !== undefined
        ? validateDeviceName(patch.deviceName)
        : current.deviceName ?? defaultDeviceSlug(this.d.defaultDeviceName?.() ?? hostname());
    const enabled = patch.enabled !== undefined ? patch.enabled : current.enabled;

    if (!enabled) {
      this.lastProblem = null;
      this.stopConnection();
      this.writeSaved({ ...current, enabled: false, deviceName });
      this.d.events.append({ projectId: null, type: 'remote.updated', payload: { enabled: false, deviceName }, actor });
      return this.view();
    }

    // The local document must still be eligible after checking for a paid renewal.
    this.assertLicenceEligible();

    const identity = await this.ensureDeviceIdentity(current, deviceName);
    let nextState: SavedState = { ...identity.saved, enabled: true, deviceName };
    this.writeSaved(nextState);
    this.lastProblem = null;

    if (!nextState.subjectId) {
      try {
        nextState = await this.registerDevice(nextState, identity.secret);
      } catch (err) {
        if (err instanceof DomainError && err.code === 'forbidden') throw err;
        this.lastProblem = err instanceof Error ? err.message : m.srv_remote_unreachable();
      }
    }

    this.d.events.append({ projectId: null, type: 'remote.updated', payload: { enabled: true, deviceName }, actor });
    this.scheduleSync(10);
    return this.view();
  }

  /** Rotate the QR secret and disconnect old controllers without consuming another host. */
  async refreshPairing(actor: string): Promise<RemoteControlView> {
    await this.d.licence.refreshForHostedAccess();
    const { licenceId } = this.assertLicenceEligible();
    const current = this.readSaved();
    const deviceName = current.deviceName ?? defaultDeviceSlug(this.d.defaultDeviceName?.() ?? hostname());
    this.stopConnection();

    const identity = await this.ensureDeviceIdentity(current, deviceName);
    const generated = rotatePairingSecret(identity.secret);
    try {
      await this.d.store.write(generated.secret);
    } catch (err) {
      if (err instanceof RemoteKeyStoreUnavailable) {
        throw new DomainError('conflict', m.srv_remote_keystore_unavailable());
      }
      throw err;
    }

    const baseState: SavedState = {
      enabled: true,
      deviceName,
      publicKey: generated.publicKey,
      subjectId: null,
      licenceId,
      challenge: null,
    };
    this.writeSaved(baseState);
    await this.registerDevice(baseState, generated.secret);
    this.lastProblem = null;
    this.d.events.append({ projectId: null, type: 'remote.pairing_requested', payload: { deviceName }, actor });
    this.scheduleSync(20);
    return this.view();
  }

  /** Immediately severs all connected E2EE remote clients; keeps device registration intact if still enabled. */
  async disconnectAll(actor: string): Promise<RemoteControlView> {
    for (const peer of this.peers.values()) {
      peer.mux.closeAll();
    }
    this.peers.clear();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore already closed socket
      }
      this.ws = null;
      this.wsOnline = false;
    }
    this.d.events.append({ projectId: null, type: 'remote.disconnected', payload: {}, actor });
    if (this.readSaved().enabled) {
      this.scheduleSync(150);
    }
    return this.view();
  }

  /** Completely disables Remote Control and wipes the local Ed25519 device key & pairing state. */
  async unpair(actor: string): Promise<RemoteControlView> {
    this.stopConnection();
    this.lastProblem = null;
    const saved = this.readSaved();
    this.writeSaved({ ...saved, enabled: false });
    if (saved.subjectId) {
      // Use the existing identity even after expiry. Never enrol another device to remove this one.
      const secret = await this.d.store.read();
      if (secret && publicKeyFromSecret(secret) === saved.publicKey) {
        try {
          await this.signedPost('/api/v1/remote/devices/unpair', secret, saved.subjectId, {});
        } catch (error) {
          // A revoked identity is already disconnected. Otherwise keep the disabled key for a retry.
          if (!(error instanceof DomainError && error.code === 'forbidden')) throw error;
        }
      }
    }
    try {
      await this.d.store.remove();
    } catch {
      // Best-effort cleanup
    }
    rmSync(this.d.file, { force: true });
    this.d.events.append({ projectId: null, type: 'remote.unpaired', payload: {}, actor });
    return this.view();
  }

  close(): void {
    this.closed = true;
    this.unsubEvents();
    this.stopConnection();
  }

  /**
   * A signed request to the account server as this computer (`device_request`), for phone access
   * (`/api/v1/remote/host*`). Makes and registers the device identity first when it has none, without
   * starting the relay WebSocket. Returns the status and body; only an unreachable server throws.
   */
  async accountCall(method: 'POST' | 'PUT' | 'DELETE', path: string, payload: Record<string, unknown> = {}): Promise<{ status: number; json: unknown }> {
    await this.d.licence.refreshForHostedAccess();
    let current = this.readSaved();
    const deviceName = current.deviceName ?? defaultDeviceSlug(this.d.defaultDeviceName?.() ?? hostname());
    const identity = await this.ensureDeviceIdentity(current, deviceName);
    current = { ...identity.saved, enabled: current.enabled, deviceName };
    if (!current.subjectId) current = await this.registerDevice(current, identity.secret, false);
    else this.writeSaved(current);
    const body = JSON.stringify(payload);
    const bodySha256 = createHash('sha256').update(body).digest('hex');
    const timestamp = Math.floor(Date.now() / 1000);
    const nonce = randomBytes(16).toString('base64url');
    const signature = await signRemoteApiMessage(identity.secret, 'device_request', [method, path, String(timestamp), nonce, bodySha256]);
    const fetcher: RemoteAccountFetch =
      this.d.fetch ??
      (async (targetUrl, init) => {
        const res = await fetch(targetUrl, init);
        return { ok: res.ok, status: res.status, json: () => res.json() };
      });
    let res: Awaited<ReturnType<RemoteAccountFetch>>;
    try {
      res = await fetcher(`${this.accountOrigin}${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Orqestria-Remote-Key': identity.publicKey,
          ...(current.subjectId ? { 'X-Orqestria-Remote-Subject': current.subjectId } : {}),
          'X-Orqestria-Remote-Timestamp': String(timestamp),
          'X-Orqestria-Remote-Nonce': nonce,
          'X-Orqestria-Remote-Signature': signature,
        },
        body,
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new DomainError('conflict', m.srv_remote_unreachable(), { reason: 'account_unreachable' });
    }
    const json = res.status === 204 ? null : await res.json().catch(() => null);
    return { status: res.status, json };
  }

  private assertLicenceEligible(): { licenceId: string; licenceText: string } {
    const state = this.d.licence.state();
    const licenceId = this.d.licence.serialNumber();
    const licenceText = this.d.licence.licenceText();
    const blockedStatus = state.status === 'missing' || state.status === 'ended' || state.status === 'withdrawn' || state.status === 'other_device';
    if (!licenceId || !licenceText || blockedStatus) {
      throw new DomainError('conflict', m.srv_remote_licence_required(), { reason: 'licence_ineligible' });
    }
    return { licenceId, licenceText };
  }

  private async ensureDeviceIdentity(
    current: SavedState,
    deviceName: string,
  ): Promise<{ secret: string; publicKey: string; saved: SavedState }> {
    let secret: string | null;
    try {
      secret = await this.d.store.read();
    } catch (err) {
      if (err instanceof RemoteKeyStoreUnavailable) {
        throw new DomainError('conflict', m.srv_remote_keystore_unavailable());
      }
      throw err;
    }

    const { licenceId } = this.assertLicenceEligible();
    if (secret) {
      const pub = publicKeyFromSecret(secret);
      if (current.publicKey === pub && (!current.licenceId || current.licenceId === licenceId || current.licenceId === this.d.licence.state().serial)) {
        const upgraded = ensureSecretHasPsk(secret);
        if (upgraded.secret !== secret) {
          try {
            await this.d.store.write(upgraded.secret);
          } catch (err) {
            if (err instanceof RemoteKeyStoreUnavailable) {
              throw new DomainError('conflict', m.srv_remote_keystore_unavailable());
            }
            throw err;
          }
        }
        return {
          secret: upgraded.secret,
          publicKey: upgraded.publicKey,
          saved: { ...current, deviceName, publicKey: upgraded.publicKey, licenceId, challenge: null },
        };
      }
    }

    const generated = await generateDeviceSecret();
    try {
      await this.d.store.write(generated.secret);
    } catch (err) {
      if (err instanceof RemoteKeyStoreUnavailable) {
        throw new DomainError('conflict', m.srv_remote_keystore_unavailable());
      }
      throw err;
    }

    return {
      secret: generated.secret,
      publicKey: generated.publicKey,
      saved: {
        enabled: current.enabled,
        deviceName,
        publicKey: generated.publicKey,
        subjectId: null,
        licenceId,
        challenge: null,
      },
    };
  }

  private async registerDevice(state: SavedState, secret: string, connect = true): Promise<SavedState> {
    const { licenceText, licenceId } = this.assertLicenceEligible();
    const publicKey = publicKeyFromSecret(secret);
    const res = await this.signedPost<{
      subjectId: string;
      deviceName?: string;
      ticket?: string;
      wsUrl?: string;
    }>('/api/v1/remote/devices/register', secret, null, {
      licence: licenceText,
      deviceName: state.deviceName ?? 'orqestria-computer',
      publicKey,
    });
    const next: SavedState = {
      ...state,
      publicKey,
      licenceId,
      subjectId: res.subjectId,
      challenge: null,
    };
    this.writeSaved(next);
    if (
      connect &&
      state.enabled &&
      res.wsUrl &&
      res.ticket &&
      (!this.ws || (this.ws.readyState !== WebSocket.OPEN && this.ws.readyState !== WebSocket.CONNECTING))
    ) {
      this.openRelayWebSocket(res.wsUrl, res.ticket, secret);
    }
    return next;
  }

  private scheduleSync(delayMs: number): void {
    if (this.closed) return;
    if (this.loopTimer) clearTimeout(this.loopTimer);
    this.loopTimer = setTimeout(() => {
      this.loopTimer = null;
      void this.syncStep();
    }, delayMs);
  }

  private async syncStep(): Promise<void> {
    if (this.closed || this.syncing || !this.readSaved().enabled) return;

    this.syncing = true;
    const pollMs = this.d.pollMs ?? 2_500;
    try {
      await this.d.licence.refreshForHostedAccess();
      const saved = this.readSaved();
      if (this.closed || !saved.enabled) return;
      let secret = await this.d.store.read();
      if (!secret || publicKeyFromSecret(secret) !== saved.publicKey) {
        this.syncing = false;
        return;
      }

      if (!pskFromSecret(secret)) {
        const upgraded = ensureSecretHasPsk(secret);
        await this.d.store.write(upgraded.secret);
        secret = upgraded.secret;
      }

      if (!saved.subjectId) {
        await this.registerDevice(saved, secret);
        this.lastProblem = null;
        if (!this.ws) {
          this.scheduleSync(pollMs);
        }
        return;
      }

      const { licenceText, licenceId } = this.assertLicenceEligible();
      if (saved.licenceId && licenceId !== saved.licenceId && this.d.licence.state().serial !== saved.licenceId) throw new DomainError('forbidden', m.srv_remote_licence_required(), { reason: 'licence_ineligible' });
      if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
        const ws = this.ws;
        const grant = await this.signedPost<{ subjectId: string; plan: string }>('/api/v1/remote/access', secret, saved.subjectId, {});
        if (ws !== this.ws) return;
        if (grant.subjectId !== saved.subjectId || (grant.plan !== 'team' && grant.plan !== 'remote')) {
          throw new DomainError('forbidden', m.srv_remote_licence_required(), { reason: 'licence_ineligible' });
        }
        this.accessConfirmedAt = Date.now();
        this.scheduleSync(this.d.pollMs ?? 60_000);
        return;
      }

      const ticketRes = await this.signedPost<{
        ticket: string;
        wsUrl: string;
      }>('/api/v1/remote/devices/ticket', secret, saved.subjectId, {
        subjectId: saved.subjectId,
        deviceName: saved.deviceName ?? 'orqestria-computer',
        licence: licenceText,
      });

      const latest = this.readSaved();
      if (!latest.enabled || latest.subjectId !== saved.subjectId || this.closed) return;
      this.openRelayWebSocket(ticketRes.wsUrl, ticketRes.ticket, secret);
      this.lastProblem = null;
    } catch (err) {
      if (this.ws?.readyState === WebSocket.OPEN && err instanceof DomainError && err.details?.reason === 'account_unreachable'
        && Date.now() - this.accessConfirmedAt < ACCESS_GRACE_MS) {
        this.scheduleSync(this.d.pollMs ?? 60_000);
        return;
      }
      this.lastProblem = err instanceof Error ? err.message : m.srv_remote_unreachable();
      this.stopConnection();
      this.scheduleSync(Math.max(pollMs, 60_000));
    } finally {
      this.syncing = false;
    }
  }

  private openRelayWebSocket(wsUrl: string, ticket: string, secret: string): void {
    const publicKey = publicKeyFromSecret(secret);
    const ws = new WebSocket(wsUrl, [`orq-ticket.${ticket}`]);
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.wsOnline = true;
      this.accessConfirmedAt = Date.now();
      this.scheduleSync(this.d.pollMs ?? 60_000);
      this.lastProblem = null;
    });

    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;
      void (async () => {
        try {
          const raw =
            typeof ev.data === 'string'
              ? ev.data
              : ev.data instanceof ArrayBuffer
                ? utf8Decode(new Uint8Array(ev.data))
                : String(ev.data);
          const msg = JSON.parse(raw) as {
            type: string;
            sid?: string;
            clientLabel?: string;
            payload?: string;
          };

          if (msg.type === 'peer_joined' && msg.sid) {
            const sid = msg.sid;
            const e2ee = new DeviceE2eeSession(sid, { secret, publicKey });
            const mux = createDeviceMux(
              e2ee,
              (encrypted) => {
                if (ws.readyState === WebSocket.OPEN) {
                  ws.send(JSON.stringify({ type: 'frame', sid, payload: toBase64Url(encrypted) }));
                }
              },
              {
                handleRpc: (req) =>
                  this.dispatchLocalRpc({
                    method: req.method,
                    path: req.path,
                    headers: req.headers ?? {},
                    ...(req.body ? { body: req.body } : {}),
                  }),
                handleSse: (req, sink) =>
                  this.dispatchLocalStream(
                    req.path,
                    req.after,
                    {
                      onChunk: (chunk) => sink.send(chunk),
                      onClose: () => sink.close(),
                      onError: () => sink.close(),
                    },
                    req.locale,
                  ),
              },
            );
            this.peers.set(sid, {
              sid,
              label: msg.clientLabel ?? 'Remote Client', // i18n-ignore: fallback machine label
              connectedAt: new Date().toISOString(),
              e2ee,
              mux,
              handshakeComplete: false,
            });
          } else if (msg.type === 'client_hello' && msg.sid && msg.payload) {
            const peer = this.peers.get(msg.sid);
            if (!peer) return;
            try {
              const serverHello: ServerHello = await peer.e2ee.acceptClientHello(JSON.parse(msg.payload));
              peer.handshakeComplete = true;
              ws.send(JSON.stringify({ type: 'server_hello', sid: msg.sid, payload: JSON.stringify(serverHello) }));
            } catch (err) {
              const reason = (err as { code?: string })?.code ?? 'handshake_failed';
              peer.mux.closeAll();
              this.peers.delete(msg.sid);
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'disconnect_client', sid: msg.sid, reason }));
              }
            }
          } else if (msg.type === 'frame' && msg.sid && msg.payload) {
            const peer = this.peers.get(msg.sid);
            if (!peer || !peer.handshakeComplete) return;
            try {
              await peer.mux.receive(fromBase64Url(msg.payload));
            } catch {
              peer.mux.closeAll();
              this.peers.delete(msg.sid);
            }
          } else if (msg.type === 'peer_left' && msg.sid) {
            const peer = this.peers.get(msg.sid);
            peer?.mux.closeAll();
            this.peers.delete(msg.sid);
          }
        } catch {
          // Ignore malformed frame envelope
        }
      })();
    });

    const handleDisconnect = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.wsOnline = false;
      for (const peer of this.peers.values()) peer.mux.closeAll();
      this.peers.clear();
      if (!this.closed && this.readSaved().enabled) {
        this.scheduleSync(this.d.pollMs ?? 2_000);
      }
    };

    ws.addEventListener('close', handleDisconnect);
    ws.addEventListener('error', handleDisconnect);
  }

  private async dispatchLocalRpc(req: {
    method: string;
    path: string;
    headers: Record<string, string>;
    body?: Uint8Array;
  }): Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }> {
    const bridge = this.bridge;
    const port = bridge?.getPort() ?? null;
    if (!bridge || !port) {
      return { status: 503, headers: { 'content-type': 'application/json' }, body: new Uint8Array() };
    }

    const safeHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (SAFE_FORWARD_HEADERS.has(lower)) safeHeaders[lower] = v;
    }
    safeHeaders.host = `127.0.0.1:${port}`;
    safeHeaders.authorization = `Bearer ${bridge.getOwnerToken()}`; // i18n-ignore: auth header
    safeHeaders['x-orqestria-remote-channel'] = bridge.channelSecret;
    safeHeaders['x-orqestria-actor'] = 'owner';
    if (req.body) safeHeaders['content-length'] = String(req.body.byteLength);

    return new Promise((resolve, reject) => {
      const outgoing = httpRequest(
        {
          hostname: '127.0.0.1',
          port,
          method: req.method,
          path: req.path,
          headers: safeHeaders,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const headers: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
              if (typeof v === 'string') headers[k.toLowerCase()] = v;
            }
            resolve({
              status: res.statusCode ?? 500,
              headers,
              body: new Uint8Array(Buffer.concat(chunks)),
            });
          });
          res.on('error', reject);
        },
      );
      outgoing.on('error', reject);
      if (req.body) outgoing.write(Buffer.from(req.body));
      outgoing.end();
    });
  }

  private dispatchLocalStream(
    path: string,
    after: number,
    handlers: { onChunk: (chunk: string) => void; onClose: () => void; onError: (message: string) => void },
    locale?: string,
  ): () => void {
    const bridge = this.bridge;
    const port = bridge?.getPort() ?? null;
    if (!bridge || !port) {
      handlers.onError('local_unavailable'); // i18n-ignore: mux protocol error code
      return () => undefined;
    }

    const outgoing = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        method: 'GET',
        path,
        headers: {
          host: `127.0.0.1:${port}`,
          authorization: `Bearer ${bridge.getOwnerToken()}`, // i18n-ignore: auth header
          'x-orqestria-remote-channel': bridge.channelSecret,
          'x-orqestria-actor': 'owner',
          accept: 'text/event-stream',
          'last-event-id': String(after),
          ...(locale ? { 'accept-language': locale } : {}),
        },
      },
      (res) => {
        if ((res.statusCode ?? 500) >= 400) {
          handlers.onError(`http_${res.statusCode ?? 500}`); // i18n-ignore: mux protocol error code
          res.resume();
          return;
        }
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => handlers.onChunk(chunk));
        res.on('end', () => handlers.onClose());
        res.on('error', (err) => handlers.onError(err.message));
      },
    );
    outgoing.on('error', (err) => handlers.onError(err.message));
    outgoing.end();

    return () => {
      outgoing.destroy();
    };
  }

  private async notifyWakeup(eventType: string, projectId: string | null): Promise<void> {
    const nowMs = Date.now();
    if (nowMs - this.lastNotifyMs < 5_000) return;
    const saved = this.readSaved();
    if (!saved.enabled || !saved.subjectId) return;
    const secret = await this.d.store.read().catch(() => null);
    if (!secret) return;
    this.lastNotifyMs = nowMs;
    const projectHash = projectId ? createHash('sha256').update(projectId).digest('hex').slice(0, 16) : null;
    await this.signedPost('/api/v1/remote/notify', secret, saved.subjectId, {
      subjectId: saved.subjectId,
      kind: eventType,
      projectHash,
    });
  }

  private async signedPost<T>(
    path: string,
    secret: string,
    subjectId: string | null,
    payload: Record<string, unknown>,
  ): Promise<T> {
    const body = JSON.stringify(payload);
    const bodySha256 = createHash('sha256').update(body).digest('hex');
    const timestamp = Math.floor(Date.now() / 1000);
    const nonce = randomBytes(16).toString('base64url');
    const purpose: RemoteApiPurpose =
      path.endsWith('/register') || path.endsWith('/challenge') ? 'challenge' : 'device_request';
    const signature = await signRemoteApiMessage(secret, purpose, [
      'POST',
      path,
      String(timestamp),
      nonce,
      bodySha256,
    ]);
    const publicKey = publicKeyFromSecret(secret);
    const url = `${this.accountOrigin}${path}`;
    const fetcher: RemoteAccountFetch =
      this.d.fetch ??
      (async (targetUrl, init) => {
        const res = await fetch(targetUrl, init);
        return { ok: res.ok, status: res.status, json: () => res.json() };
      });

    let res: Awaited<ReturnType<RemoteAccountFetch>>;
    try {
      res = await fetcher(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Orqestria-Remote-Key': publicKey,
          ...(subjectId ? { 'X-Orqestria-Remote-Subject': subjectId } : {}),
          'X-Orqestria-Remote-Timestamp': String(timestamp),
          'X-Orqestria-Remote-Nonce': nonce,
          'X-Orqestria-Remote-Signature': signature,
        },
        body,
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new DomainError('conflict', m.srv_remote_unreachable(), { reason: 'account_unreachable' });
    }

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const message = typeof data.message === 'string' && data.message ? verbatim(data.message) : m.srv_remote_unreachable();
      const code = res.status === 404 ? 'not_found' : res.status === 403 || res.status === 401 ? 'forbidden' : 'conflict';
      throw new DomainError(code, message, res.status >= 500 || res.status === 429 ? { reason: 'account_unreachable' } : undefined);
    }
    return data as T;
  }

  private stopConnection(): void {
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    for (const peer of this.peers.values()) peer.mux.closeAll();
    this.peers.clear();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore
      }
      this.ws = null;
      this.wsOnline = false;
    }
  }

  private readSaved(): SavedState {
    try {
      const parsed = savedSchema.safeParse(JSON.parse(readFileSync(this.d.file, 'utf8')));
      if (parsed.success) return parsed.data;
    } catch {
      // File absent or unreadable
    }
    return { enabled: false, publicKey: null, subjectId: null, licenceId: null, challenge: null };
  }

  private writeSaved(state: SavedState): void {
    mkdirSync(dirname(this.d.file), { recursive: true });
    const temp = `${this.d.file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
    renameSync(temp, this.d.file);
  }
}
