/**
 * The shared hosting runner (plan step A2): an Orqestria machine in the hosting network that takes
 * release packages and installs them on the VPSs, under the step permits orqestria.com gives it
 * (orqestria-account docs/api/hosting-v1.md, "Runners, packages and permits").
 *
 * - It keeps a package only when orqestria.com takes its receipt, which needs the exact approved
 *   digest of an operation waiting for its package. It removes a package once installed, and any
 *   package nobody installed within a day.
 * - It reaches a VPS only on its private address, and only when it presents the host key the
 *   permit names. It renews the permit before every effect on the machine and stops at once when a
 *   renewal is refused or cannot be had.
 * - It reuses the SSH runner on the VPS: upload, build and start beside the working release, then
 *   switch (`release.upload`, `release.prepare`, `app.publish`), or switch back (`app.rollback`).
 *   A release that does not start is never switched to. Each remote operation's id comes from the
 *   hosting operation and the step, so a step run again gets the SSH runner's own receipt.
 */
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fingerprintOf } from '../ssh/keys.ts';
import { sshOperationId, sshPrincipal, type SshConnection, type SshRunnerResult } from '../ssh/connection.ts';
import { SshTransportError, type SshTransport } from '../ssh/transport.ts';
import type { HostingFetch } from './client.ts';
import { SIGNATURE_HEADERS, readRunnerClaim, requestMessage, type RunnerClaim } from './contract.ts';
import { signWith } from './keys.ts';
import { PACKAGE_MAX_BYTES, digestOf, readPackage, type ReleasePackage } from './package.ts';

export interface HostingRunnerDeps {
  /** The hosting API, `https://orqestria.com/api/v1`. */
  account: string;
  /** This runner's subject id and Ed25519 key, as an operator registered it. */
  subjectId: string;
  secret: string;
  /** The SSH key the VPSs authorize for their runner principal. */
  sshKey: () => Promise<string>;
  /** Where packages wait for their install. */
  store: string;
  transport: SshTransport;
  fetch?: HostingFetch;
  now?: () => number;
}

/** An answer to a request a runner makes, or a request made to it. */
export interface RunnerAnswer {
  status: number;
  body: unknown;
}

const OPERATION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ARTIFACT_REF = /^art_[0-9a-f]{32}$/;
const KEEP_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 30_000;
/** Packages taken in at once: each is held in memory while it is checked. */
const MAX_UPLOADS = 2;
/** Receipts sent a minute at most, so anonymous uploads never use up the budget that renewals need. */
const RECEIPTS_PER_MINUTE = 30;
/** Longer than the app waits for an upload. */
const REQUEST_TIMEOUT_MS = 20 * 60_000;

/** The permit was refused or could not be renewed: nothing more is done. */
class Stopped extends Error {}

/** A remote step that failed, with what the runner reports for it. */
class StepFailed extends Error {
  readonly reason: 'deploy_failed' | 'host_unreachable';
  constructor(reason: StepFailed['reason']) {
    super(reason);
    this.reason = reason;
  }
}

export class HostingRunner {
  private readonly d: HostingRunnerDeps;

  private readonly fetch: HostingFetch;

  private uploads = 0;

  private receipts: number[] = [];

  constructor(d: HostingRunnerDeps) {
    this.d = d;
    this.fetch = d.fetch ?? ((url, init) => globalThis.fetch(url, init));
  }

  /** A package for an operation, as the app sends it: kept only once orqestria.com takes the receipt. */
  async receive(operationId: string, body: Uint8Array | AsyncIterable<Uint8Array>): Promise<RunnerAnswer> {
    if (!OPERATION_ID.test(operationId)) return { status: 404, body: { error: 'target_not_found' } };
    if (this.uploads >= MAX_UPLOADS) return { status: 429, body: { error: 'rate_limited' } };
    this.uploads += 1;
    try {
      return await this.take(operationId, body);
    } finally {
      this.uploads -= 1;
    }
  }

  private async take(operationId: string, body: Uint8Array | AsyncIterable<Uint8Array>): Promise<RunnerAnswer> {
    const bytes = await collect(body);
    if (bytes === null) return { status: 413, body: { error: 'invalid_request' } };
    if (readPackage(bytes) === null) return { status: 422, body: { error: 'invalid_request' } };
    const now = this.d.now?.() ?? Date.now();
    this.receipts = this.receipts.filter((sent) => now - sent < 60_000);
    if (this.receipts.length >= RECEIPTS_PER_MINUTE) return { status: 429, body: { error: 'rate_limited' } };
    this.receipts.push(now);

    mkdirSync(this.d.store, { recursive: true, mode: 0o700 });
    const digest = digestOf(bytes);
    const artifactRef = `art_${digest.slice('sha256:'.length, 'sha256:'.length + 32)}`;
    const path = this.packagePath(artifactRef);
    const held = existsSync(path);
    if (!held) {
      writeFileSync(`${path}.tmp`, bytes, { mode: 0o600 });
      renameSync(`${path}.tmp`, path);
    }
    let answer: RunnerAnswer;
    try {
      answer = await this.signed('POST', `/hosting/operations/${encodeURIComponent(operationId)}/artifact`, { artifactRef, digest, size: bytes.length });
    } catch {
      answer = { status: 502, body: { error: 'unreachable' } };
    }
    if (answer.status >= 300 && !held) rmSync(path, { force: true });
    return answer;
  }

  /** Takes one step if there is one. Whether it took one. */
  async tick(): Promise<boolean> {
    this.cleanup();
    let answer: RunnerAnswer;
    try {
      answer = await this.signed('POST', '/hosting/runner/claims');
    } catch {
      return false;
    }
    const claim = answer.status === 201 ? readRunnerClaim(answer.body) : null;
    if (claim === null) return false;
    await this.perform(claim);
    return true;
  }

  /** Removes the packages nobody installed within a day. */
  cleanup(): void {
    if (!existsSync(this.d.store)) return;
    const now = this.d.now?.() ?? Date.now();
    for (const name of readdirSync(this.d.store)) {
      const path = join(this.d.store, name);
      if (now - statSync(path).mtimeMs > KEEP_MS) rmSync(path, { force: true });
    }
  }

  private async perform(claim: RunnerClaim): Promise<void> {
    if (claim.step === 'unknown') return; // a step of a newer contract: its permit lapses unused
    const fingerprint = hostKeyFingerprint(claim.machine.hostKey);
    const pkg = claim.step === 'deploy_release' ? this.held(claim.release.artifactRef, claim.release.digest) : null;
    if (fingerprint === null) return void await this.report(claim, 'failed', 'host_identity_mismatch');
    if (claim.step === 'deploy_release' && pkg === null) return void await this.report(claim, 'failed', 'artifact_unavailable');

    const connection: SshConnection = {
      host: claim.machine.privateIpv4, port: 22, username: sshPrincipal(claim.targetId), fingerprint, keyRef: 'hosting-runner', targetId: claim.targetId,
    };
    const operationId = (part: string): string => sshOperationId(`hosting:${claim.operationId}:${claim.step}:${part}`);
    const releaseId = claim.release.digest.slice('sha256:'.length);
    try {
      const key = await this.d.sshKey();
      if (claim.step === 'restore_release') {
        await this.renew(claim);
        expectOk(await this.d.transport.execute(connection, key, {
          operation: 'app.rollback', operationId: operationId('rollback'), targetId: claim.targetId, payload: { releaseId, host: claim.hostname },
        }));
      } else {
        const { settings, files } = pkg!;
        const upload = async (part: string): Promise<void> => {
          await this.renew(claim);
          expectOk(await this.d.transport.upload(connection, key, { operationId: operationId(part), releaseId, files }), 'release_exists');
        };
        const prepare = async (part: string): Promise<SshRunnerResult> => {
          await this.renew(claim);
          return this.d.transport.execute(connection, key, {
            operation: 'release.prepare', operationId: operationId(part), targetId: claim.targetId,
            payload: { releaseId, port: settings.port, domain: claim.hostname, healthPath: settings.healthPath, persistentPaths: [], database: null },
          });
        };
        await upload('upload');
        const prepared = await prepare('prepare');
        if (!prepared.ok && prepared.state === 'failed' && prepared.error === 'release_exists') {
          // Built here before. One that serves or is kept to switch back to is protected and is used as it is;
          // any other (one that once failed to start) is removed and built again.
          await this.renew(claim);
          const removed = await this.d.transport.execute(connection, key, {
            operation: 'release.cleanup', operationId: operationId('cleanup'), targetId: claim.targetId, payload: { releaseIds: [releaseId] },
          });
          expectOk(removed, 'release_protected');
          if (removed.ok) {
            await upload('upload-again');
            expectOk(await prepare('prepare-again'));
          }
        } else {
          expectOk(prepared);
        }
        await this.renew(claim);
        expectOk(await this.d.transport.execute(connection, key, {
          operation: 'app.publish', operationId: operationId('publish'), targetId: claim.targetId, payload: { releaseId, host: claim.hostname },
        }));
      }
      // The package goes only once orqestria.com heard the step is done; an unheard step is offered again.
      if (await this.report(claim, 'done', null) && claim.step === 'deploy_release') rmSync(this.packagePath(claim.release.artifactRef!), { force: true });
    } catch (error) {
      if (error instanceof Stopped) return;
      if (error instanceof SshTransportError) {
        await this.report(claim, 'failed', error.reason === 'host_changed' ? 'host_identity_mismatch' : 'host_unreachable');
        return;
      }
      await this.report(claim, 'failed', error instanceof StepFailed ? error.reason : 'host_unreachable');
    }
  }

  /** The permit for the next effect, or Stopped. */
  private async renew(claim: RunnerClaim): Promise<void> {
    let answer: RunnerAnswer;
    try {
      answer = await this.signed('POST', `/hosting/runner/claims/${encodeURIComponent(claim.claimId)}/report`, { outcome: 'working', errorCode: null });
    } catch {
      throw new Stopped();
    }
    if (answer.status !== 200) throw new Stopped();
  }

  /** Whether orqestria.com took the report. */
  private async report(claim: RunnerClaim, outcome: 'done' | 'failed', errorCode: string | null): Promise<boolean> {
    try {
      return (await this.signed('POST', `/hosting/runner/claims/${encodeURIComponent(claim.claimId)}/report`, { outcome, errorCode })).status === 204;
    } catch {
      // Unreported, the permit lapses and the step is offered again; its remote operations answer from their receipts.
      return false;
    }
  }

  /** The package this runner holds under the name, when it is still the digest the permit names. */
  private held(artifactRef: string | null, digest: string): ReleasePackage | null {
    if (artifactRef === null || !ARTIFACT_REF.test(artifactRef) || !existsSync(this.packagePath(artifactRef))) return null;
    const bytes = readFileSync(this.packagePath(artifactRef));
    return digestOf(bytes) === digest ? readPackage(bytes) : null;
  }

  private packagePath(artifactRef: string): string {
    return join(this.d.store, `${artifactRef}.json`);
  }

  private async signed(method: string, path: string, json?: object): Promise<RunnerAnswer> {
    const url = `${this.d.account}${path}`;
    const body = json === undefined ? '' : JSON.stringify(json);
    const timestamp = Math.floor((this.d.now?.() ?? Date.now()) / 1000);
    const { pathname, search } = new URL(url);
    const res = await this.fetch(url, {
      method, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        Accept: 'application/json', ...(json === undefined ? {} : { 'Content-Type': 'application/json' }),
        [SIGNATURE_HEADERS.subject]: this.d.subjectId,
        [SIGNATURE_HEADERS.timestamp]: String(timestamp),
        [SIGNATURE_HEADERS.signature]: signWith(this.d.secret, requestMessage(method, `${pathname}${search}`, timestamp, body)),
      },
      ...(json === undefined ? {} : { body }),
    });
    const text = await res.text();
    let data: unknown = null;
    try { data = text === '' ? null : JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: data };
  }
}

/** The runner's door for packages: `PUT /v1/artifacts/{operationId}`, nothing else. */
export function runnerServer(runner: HostingRunner): Server {
  const server = createServer({ requestTimeout: REQUEST_TIMEOUT_MS }, (req, res) => {
    const match = /^\/v1\/artifacts\/([A-Za-z0-9_-]{1,64})$/.exec(req.url ?? '');
    const send = ({ status, body }: RunnerAnswer): void => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'PUT' || !match) return send({ status: 404, body: { error: 'target_not_found' } });
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > PACKAGE_MAX_BYTES) return send({ status: 413, body: { error: 'invalid_request' } });
    runner.receive(match[1]!, req).then(send, () => send({ status: 500, body: { error: 'unreachable' } }));
  });
  return server;
}

/** Asks for work until `signal` ends it: at once after a step, after `idleMs` when there was none. */
export async function runLoop(runner: HostingRunner, options: { idleMs?: number; signal: AbortSignal }): Promise<void> {
  while (!options.signal.aborted) {
    const worked = await runner.tick().catch(() => false);
    if (!worked) await new Promise<void>((resolve) => { const timer = setTimeout(resolve, options.idleMs ?? 5000); options.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });
  }
}

/** A remote step that succeeded, or one that already happened (`tolerated`); anything else is StepFailed. */
function expectOk(result: SshRunnerResult, tolerated?: string): void {
  if (result.state === 'running' || result.state === 'unknown') throw new StepFailed('host_unreachable');
  if (result.ok || (tolerated !== undefined && result.error === tolerated)) return;
  throw new StepFailed('deploy_failed');
}

/** `SHA256:…` of an `ssh-ed25519 AAAA…` host key line, or null when it is not one. */
function hostKeyFingerprint(line: string): string | null {
  const [type, encoded] = line.trim().split(/\s+/);
  if (type !== 'ssh-ed25519' || encoded === undefined || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  const blob = Buffer.from(encoded, 'base64');
  const named = blob.length > 4 ? blob.subarray(4, 4 + blob.readUInt32BE(0)).toString('latin1') : '';
  return named === 'ssh-ed25519' ? fingerprintOf(blob) : null;
}

async function collect(body: Uint8Array | AsyncIterable<Uint8Array>): Promise<Buffer | null> {
  if (body instanceof Uint8Array) return body.length > PACKAGE_MAX_BYTES ? null : Buffer.from(body);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > PACKAGE_MAX_BYTES) return null;
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}
