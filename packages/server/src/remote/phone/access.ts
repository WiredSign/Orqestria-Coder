/**
 * Phone access on the computer as a whole: switch, own hostname, certificate, gateway, tunnel, pairing
 * (ported from Orqestria Legal; design: docs/superpowers/specs/2026-12-10-telefonos-eleres-legal-modell-design.hu.md).
 *
 * On switch-on: a hostname from the account server, a public certificate for it and its `*.` wildcard via
 * ACME DNS-01 (the key stays here), then the gateway and the relay tunnel. The certificate is checked daily
 * and renewed 30 days before it ends. A failure retries after 15 minutes; the state shows in Settings.
 * Switch-off ends every session, stops tunnel and gateway, and releases the hostname. Paired phones stay
 * in the database until revoked. Hostname, relay token and certificate live in a 0600 file in the home.
 */
import { Resolver } from 'node:dns/promises';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { m } from '@orqestria/i18n';
import { ACCESS_GRACE_MS, renderQrSvg } from '@orqestria/remote-protocol';
import { z } from 'zod';
import type { Db } from '../../db.ts';
import { DomainError } from '../../errors.ts';
import { needsRenewal, obtainCertificate } from './acme.ts';
import { PhoneAuth } from './auth.ts';
import { Gateway, type PhoneApp } from './gateway.ts';
import { createHostClient, HostClientError, type AccountCall, type HostClient } from './hostClient.ts';
import { PhoneSessions, createPairing, decidePairing, listDevices, pairingView, revokeAllDevices, revokeDevice, type PairDecision, type Invitation } from './store.ts';
import { TeamWorkspace, type TeamDeps } from './workspace.ts';
import { startTunnel, type Tunnel } from './tunnel.ts';

export const LETS_ENCRYPT = 'https://acme-v02.api.letsencrypt.org/directory';
/** The relay runs on the orqestria.com server: tunnels on 8444, phones on 443 (8443 still answers for older links). */
export const DEFAULT_RELAY_HOST = 'orqestria.com';
export const DEFAULT_RELAY_PORT = 8444;
export const DEFAULT_PHONE_PORT = 443;
const RETRY_MS = 15 * 60_000;
const ACCESS_CHECK_MS = 60_000;
const APPS_CACHE_MS = 3_000;

export type PhoneState = 'off' | 'preparing' | 'ready' | 'error';

export interface PhoneStatus {
  enabled: boolean;
  state: PhoneState;
  hostname: string | null;
  tunnel: 'connecting' | 'connected' | 'retrying' | 'stopped' | null;
  /** The failure's kind (`licence_ineligible`, `unavailable`, `certificate`, …), if any. */
  error: string | null;
}

const savedSchema = z.object({
  enabled: z.boolean().default(false),
  hostname: z.string().nullable().default(null),
  relayToken: z.string().nullable().default(null),
  acmeAccountKey: z.string().nullable().default(null),
  certPem: z.string().nullable().default(null),
  keyPem: z.string().nullable().default(null),
});
type Saved = z.infer<typeof savedSchema>;

export interface PhoneAccessOptions {
  file: string;
  db: () => Db;
  now: () => Date;
  /** Signed account calls as this computer (RemoteControlService.accountCall). */
  accountCall: AccountCall;
  team?: TeamDeps;
  upstream: () => { port: number; token: string; deviceSecret: string } | null;
  phoneUiDir: () => string;
  uiDir: () => string;
  apps: () => PhoneApp[];
  env?: NodeJS.ProcessEnv;
  log?: (msg: string) => void;
  /** Tests: replace the outside steps. */
  hostClient?: HostClient;
  obtain?: typeof obtainCertificate;
  tunnel?: typeof startTunnel;
}

export class PhoneAccess {
  readonly sessions = new PhoneSessions();
  readonly auth: PhoneAuth;
  readonly gateway: Gateway;
  readonly #o: PhoneAccessOptions;
  #state: PhoneState = 'off';
  #workspace: string | null = null;
  #confirmedAt = 0;
  #error: string | null = null;
  #tunnel: Tunnel | null = null;
  #timer: NodeJS.Timeout | undefined;
  #running: Promise<void> | null = null;
  #closed = false;
  #apps: { at: number; list: PhoneApp[] } | null = null;

  constructor(o: PhoneAccessOptions) {
    this.#o = o;
    this.auth = new PhoneAuth(o.db, this.sessions, o.now);
    this.gateway = new Gateway({
      hostname: () => (this.#state === 'ready' ? this.#read().hostname : null),
      publicPort: () => this.#phonePort(),
      auth: this.auth,
      workspace: (actor, input) => this.workspace(actor, input),
      db: o.db,
      now: o.now,
      upstream: o.upstream,
      phoneUiDir: o.phoneUiDir,
      uiDir: o.uiDir,
      apps: () => this.#appList(),
      ...(o.log ? { log: o.log } : {}),
    });
  }

  #phonePort(): number {
    return Number(this.#o.env?.ORQESTRIA_PHONE_PORT ?? DEFAULT_PHONE_PORT);
  }

  /** The running apps, cached for a few seconds: every app request asks. */
  #appList(): PhoneApp[] {
    const now = Date.now();
    if (!this.#apps || now - this.#apps.at > APPS_CACHE_MS) this.#apps = { at: now, list: this.#o.apps() };
    return this.#apps.list;
  }

  #read(): Saved {
    try {
      return savedSchema.parse(JSON.parse(readFileSync(this.#o.file, 'utf8')));
    } catch {
      return savedSchema.parse({});
    }
  }

  #write(next: Saved): void {
    mkdirSync(dirname(this.#o.file), { recursive: true });
    const tmp = `${this.#o.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
    renameSync(tmp, this.#o.file);
  }

  #patch(patch: Partial<Saved>): Saved {
    const next = { ...this.#read(), ...patch };
    this.#write(next);
    return next;
  }

  #host(): HostClient {
    return this.#o.hostClient ?? createHostClient(this.#o.accountCall);
  }

  #origin(hostname: string): string {
    const port = this.#phonePort();
    return port === 443 ? `https://${hostname}` : `https://${hostname}:${port}`;
  }

  status(): PhoneStatus {
    const saved = this.#read();
    return { enabled: saved.enabled, state: this.#state, hostname: saved.hostname, tunnel: this.#tunnel?.state() ?? null, error: this.#error };
  }

  /** At start-up: rebuild when it was on. */
  start(): void {
    if (this.#read().enabled) this.#kick();
  }

  async setEnabled(on: boolean): Promise<PhoneStatus> {
    if (on) {
      this.#patch({ enabled: true });
      this.#kick();
      return this.status();
    }
    const saved = this.#patch({ enabled: false });
    await this.#teardown();
    this.#patch({ hostname: null, relayToken: null, certPem: null, keyPem: null });
    if (saved.hostname) await this.#host().release().catch((e: unknown) => this.#o.log?.(`phone access: releasing the hostname failed: ${String(e)}`));
    return this.status();
  }

  #kick(): void {
    if (this.#closed || this.#running) return;
    if (!this.#tunnel) this.#state = 'preparing';
    this.#error = null;
    this.#running = this.#prepare()
      .then(() => { this.#state = 'ready'; this.#schedule(ACCESS_CHECK_MS); })
      .catch(async (e: unknown) => {
        await this.#disconnect();
        this.#state = 'error';
        this.#error = e instanceof HostClientError ? e.kind
          : e instanceof DomainError ? (e.details?.reason === 'licence_ineligible' ? 'licence_ineligible' : 'unavailable') : 'certificate';
        this.#o.log?.(`phone access: ${e instanceof Error ? e.message : String(e)}`);
        this.#schedule(RETRY_MS);
      })
      .finally(() => { this.#running = null; });
  }

  #schedule(ms: number): void {
    clearTimeout(this.#timer);
    if (this.#closed) return;
    this.#timer = setTimeout(() => { if (this.#read().enabled) this.#kick(); }, ms);
    this.#timer.unref();
  }

  /** Hostname → certificate (when missing or due) → gateway → tunnel. */
  async #prepare(): Promise<void> {
    let saved = this.#read();
    const host = this.#host();
    if (!saved.hostname || !saved.relayToken) {
      const r = await host.register();
      saved = this.#patch({ hostname: r.hostname, relayToken: r.relayToken, certPem: null, keyPem: null });
    }
    await this.#checkAccess(host);
    const hostname = saved.hostname!;
    let { certPem, keyPem } = saved;
    if (!certPem || !keyPem || needsRenewal(certPem, this.#o.now())) {
      const env = this.#o.env ?? {};
      const obtain = this.#o.obtain ?? obtainCertificate;
      const r = await obtain({
        hostnames: [hostname, `*.${hostname}`],
        directoryUrl: env.ORQESTRIA_ACME_DIRECTORY ?? LETS_ENCRYPT,
        ...(saved.acmeAccountKey ? { accountKeyPem: saved.acmeAccountKey } : {}),
        setTxt: (values) => host.setAcmeTxt(values),
        clearTxt: () => host.clearAcmeTxt(),
        waitForDns: (values) => waitForTxt(`_acme-challenge.${hostname}`, values),
      });
      certPem = r.certPem;
      keyPem = r.keyPem;
      this.#patch({ acmeAccountKey: r.accountKeyPem, certPem, keyPem });
    }
    this.gateway.setCredentials({ cert: certPem, key: keyPem });
    if (!this.#tunnel) {
      const env = this.#o.env ?? {};
      const tunnel = this.#o.tunnel ?? startTunnel;
      this.#tunnel = tunnel({
        relayHost: env.ORQESTRIA_RELAY_HOST ?? DEFAULT_RELAY_HOST,
        relayPort: Number(env.ORQESTRIA_RELAY_PORT ?? DEFAULT_RELAY_PORT),
        hostname,
        token: saved.relayToken!,
        beforeReconnect: () => this.#checkAccess(host),
        onSocket: (s, peer) => this.gateway.acceptSocket(s, peer),
        ...(this.#o.log ? { log: this.#o.log } : {}),
      });
    }
  }

  /** Asks the account again. While it cannot answer, the last confirmation holds for a short grace; a refusal never does. */
  async #checkAccess(host: HostClient): Promise<void> {
    try {
      this.#workspace = await host.check();
      this.#confirmedAt = this.#o.now().getTime();
    } catch (e) {
      const unanswered = e instanceof HostClientError ? e.kind === 'unavailable' || e.kind === 'rate_limited'
        : e instanceof DomainError && e.details?.reason === 'account_unreachable';
      if (unanswered && this.#o.now().getTime() - this.#confirmedAt < ACCESS_GRACE_MS) return;
      this.#confirmedAt = 0;
      throw e;
    }
  }

  async #teardown(): Promise<void> {
    clearTimeout(this.#timer);
    await this.#running?.catch(() => undefined);
    clearTimeout(this.#timer);
    await this.#disconnect();
    this.#state = 'off';
    this.#error = null;
  }

  async #disconnect(): Promise<void> {
    this.#workspace = null;
    this.#confirmedAt = 0;
    this.sessions.endAll();
    const t = this.#tunnel;
    this.#tunnel = null;
    await t?.stop();
    await this.gateway.close();
  }

  /** A new QR code for adding a phone. */
  createPairing(invite?: Invitation): { id: string; url: string; qrSvg: string; expiresAt: string } {
    const hostname = this.#read().hostname;
    if (this.#state !== 'ready' || !hostname) throw new DomainError('conflict', m.srv_remote_phone_not_ready());
    const p = createPairing(this.#o.db(), this.#o.now(), invite);
    // The code sits after `#`: it never crosses the network (the relay); the phone app reads it.
    const url = `${this.#origin(hostname)}/#pair=${p.code}`;
    return { id: p.id, url, qrSvg: renderQrSvg(url, 2), expiresAt: p.expiresAt };
  }

  get teamAvailable(): boolean {
    return this.#state === 'ready' && !!this.#workspace && !!this.#o.team;
  }

  #team() {
    if (!this.teamAvailable || !this.#o.team || !this.#workspace) throw new DomainError('forbidden', m.srv_remote_workspace_denied());
    return new TeamWorkspace(this.#o.db(), this.#o.team, this.#workspace, this.#o.now());
  }

  invite(name: string, projectIds: string[]) {
    const invitation = this.#team().invitation(name, projectIds);
    const pairing = this.createPairing(invitation);
    this.#o.team!.events.append({ projectId: null, type: 'workspace.invited', actor: 'owner',
      payload: { ...invitation, memberId: pairing.id, invitedBy: this.#o.team!.owner() } });
    return pairing;
  }

  teamMembers() { return this.#team().members(); }
  setProjects(id: string, ids: string[]) { this.#team().manage(id, ids); }
  removeMember(id: string) {
    this.#team().manage(id, null);
    this.sessions.endDevice(id);
  }

  workspace(actor: string, input: unknown) { return this.#team().command(actor, input); }

  pairing(id: string) {
    return pairingView(this.#o.db(), id, this.#o.now());
  }

  decide(id: string, accept: boolean, decision?: PairDecision): void {
    decidePairing(this.#o.db(), id, accept, this.#o.now(), decision);
  }

  devices() {
    return listDevices(this.#o.db());
  }

  revoke(id: string): void {
    revokeDevice(this.#o.db(), id, this.#o.now());
    this.sessions.endDevice(id);
    this.gateway.endApps();
  }

  /** Revokes every phone and ends every session (Settings › "Remove all phones"). */
  revokeAll(): void {
    revokeAllDevices(this.#o.db(), this.#o.now());
    this.sessions.endAll();
    this.gateway.endApps();
  }

  /** The phone's address when ready, for the desktop to show. */
  publicOrigin(): string | null {
    const host = this.#read().hostname;
    return this.#state === 'ready' && host ? this.#origin(host) : null;
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#teardown();
  }
}

/** Waits until the TXT values show in public DNS (at most 3 minutes). */
async function waitForTxt(name: string, values: string[]): Promise<void> {
  const resolver = new Resolver();
  resolver.setServers(['1.1.1.1', '8.8.8.8']);
  const until = Date.now() + 3 * 60_000;
  while (Date.now() < until) {
    const records = (await resolver.resolveTxt(name).catch(() => [] as string[][])).map((r) => r.join(''));
    if (values.every((v) => records.includes(v))) return;
    await new Promise((r) => setTimeout(r, 5000));
  }
}
