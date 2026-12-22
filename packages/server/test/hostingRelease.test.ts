/**
 * Plan step A2: a release for an Orqestria server is prepared and approved in the app, handed to
 * the shared runner, and installed by that runner under the step permits orqestria.com gives it
 * (orqestria-account docs/api/hosting-v1.md, "Runners, packages and permits").
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DomainError } from '../src/errors.ts';
import { git } from '../src/git.ts';
import type { Certainty, Field, ProjectAnalysis } from '../src/publish/analysis/types.ts';
import { HostingClient, type HostingFetch } from '../src/publish/hosting/client.ts';
import type { HostingDevice } from '../src/publish/hosting/identity.ts';
import { generateDeviceKey, signWith } from '../src/publish/hosting/keys.ts';
import { HostingReleases } from '../src/publish/hosting/release.ts';
import { HostingRunner, runnerServer } from '../src/publish/hosting/worker.ts';
import { generateSshKey } from '../src/publish/ssh/keys.ts';
import { SshTransportError, type SshTransport } from '../src/publish/ssh/transport.ts';
import type { SshConnection, SshRunnerRequest, SshRunnerResult } from '../src/publish/ssh/connection.ts';
import { cleanup, makeRepo, scratchDir } from './helpers.ts';

const ACCOUNT = 'https://orqestria.test/api/v1';
const RUNNER = 'https://runner.apps.orqestria.test';
const LICENCE = 'K7Q2M9XD';

const field = <T>(value: T | null, certainty: Certainty = 'sure'): Field<T> => ({ value, source: 'detected', certainty, evidence: [] });

function analysisOf(commitSha: string, over: Partial<ProjectAnalysis> = {}): ProjectAnalysis {
  return {
    commitSha, runtime: field('node'), runtimeVersion: field('22'), framework: field<string>(null, 'unknown'), packageManager: field<'npm'>(null, 'unknown'),
    root: field('.'), packages: [], build: field<string[]>(null, 'unknown'), start: field(['node', 'server.js']), port: field(3000),
    outputDir: field<string>(null, 'unknown'), needsServerProcess: field(true), workers: field<string[]>([]), cron: field<string[]>([]),
    persistentFiles: field<string[]>([]), database: field<{ kind: 'postgres'; envNames: string[] }>(null), websockets: field(false),
    envNames: [], healthPath: field('/health'), existingConfig: ['Dockerfile'], ...over,
  };
}

interface Operation { operationId: string; targetId: string; kind: string; status: string; step: string | null; releaseDigest: string; artifact: { artifactRef: string; digest: string; size: number } | null }

/** orqestria.com as the app and the runner see it: operations, receipts, claims and reports. */
class FakeAccount {
  readonly operations = new Map<string, Operation>();
  readonly byKey = new Map<string, string>();
  readonly requests: Array<{ method: string; path: string; subject: string | null; body: unknown }> = [];
  readonly claims: object[] = [];
  readonly reports: Array<{ claimId: string; outcome: string; errorCode: string | null }> = [];
  /** The renewal (1-based) that is refused, and with what. */
  refuseRenewal: { at: number; status: number; error: string } | null = null;
  /** How many of the next done reports answer 500, as if lost. */
  failDone = 0;
  renewals = 0;
  readonly hostKey = generateSshKey('tgt_1');

  readonly runnerSubject: string;

  constructor(runnerSubject: string) {
    this.runnerSubject = runnerSubject;
  }

  view(operation: Operation): object {
    return { operationId: operation.operationId, targetId: operation.targetId, kind: operation.kind, status: operation.status, step: operation.step, updatedAt: '2026-11-07T09:00:00Z', errorCode: null, retryAt: null };
  }

  claimFor(operation: Operation, step = 'deploy_release', release?: object): object {
    return {
      claimId: `clm_${this.claims.length + 1}`, operationId: operation.operationId, targetId: operation.targetId, step, expiresAt: '2026-11-07T09:05:00Z',
      hostname: 'k3m9x2qa.apps.orqestria.test', machine: { privateIpv4: '10.114.0.12', hostKey: this.hostKey.publicKey },
      release: release ?? { artifactRef: operation.artifact?.artifactRef ?? null, digest: operation.releaseDigest, previousDigest: null },
    };
  }

  readonly fetch: HostingFetch = async (url, init) => {
    const path = new URL(url).pathname;
    const method = String(init.method ?? 'GET');
    const headers = new Headers(init.headers as Record<string, string>);
    const body: unknown = typeof init.body === 'string' && init.body !== '' ? JSON.parse(init.body) : null;
    const subject = headers.get('X-Orqestria-Subject');
    this.requests.push({ method, path, subject, body });
    const answer = (status: number, json?: unknown) => ({ ok: status < 300, status, headers: new Headers(), text: async () => (json === undefined ? '' : JSON.stringify(json)) });

    if (method === 'POST' && path === '/api/v1/hosting/operations') {
      const request = body as Record<string, unknown>;
      const known = this.byKey.get(String(request['idempotencyKey']));
      if (known) return answer(202, this.view(this.operations.get(known)!));
      const operation: Operation = {
        operationId: `op_${this.operations.size + 1}`, targetId: String(request['targetId'] ?? 'tgt_1'), kind: String(request['kind']),
        status: 'awaiting_artifact', step: null, releaseDigest: String(request['releaseDigest']), artifact: null,
      };
      this.operations.set(operation.operationId, operation);
      this.byKey.set(String(request['idempotencyKey']), operation.operationId);
      return answer(202, this.view(operation));
    }
    const receipt = /^\/api\/v1\/hosting\/operations\/([^/]+)\/artifact$/.exec(path);
    if (method === 'POST' && receipt) {
      if (subject !== this.runnerSubject) return answer(403, { error: 'forbidden' });
      const operation = this.operations.get(receipt[1]!);
      if (!operation) return answer(404, { error: 'target_not_found' });
      const given = body as { artifactRef: string; digest: string; size: number };
      if (given.digest !== operation.releaseDigest) return answer(409, { error: 'approval_changed', operationId: operation.operationId });
      if (!operation.artifact) {
        operation.artifact = given;
        operation.status = 'accepted';
        this.claims.push(this.claimFor(operation));
      }
      return answer(202, this.view(operation));
    }
    if (method === 'POST' && path === '/api/v1/hosting/runner/claims') {
      const claim = this.claims.shift();
      return claim ? answer(201, claim) : answer(204);
    }
    const report = /^\/api\/v1\/hosting\/runner\/claims\/([^/]+)\/report$/.exec(path);
    if (method === 'POST' && report) {
      const given = body as { outcome: string; errorCode: string | null };
      this.reports.push({ claimId: report[1]!, ...given });
      if (given.outcome === 'done' && this.failDone > 0) { this.failDone -= 1; return answer(500, { message: 'Server Error' }); }
      if (given.outcome !== 'working') return answer(204);
      this.renewals += 1;
      if (this.refuseRenewal?.at === this.renewals) return answer(this.refuseRenewal.status, { error: this.refuseRenewal.error });
      return answer(200, { claimId: report[1], expiresAt: '2026-11-07T09:10:00Z' });
    }
    return answer(404, { error: 'target_not_found' });
  };
}

/** The SSH runner on the VPS as the transport reaches it. */
class FakeTransport implements SshTransport {
  readonly calls: Array<{ operation: string; operationId: string; connection: SshConnection; payload: Record<string, unknown>; files?: number }> = [];
  /** What an operation answers, when not success. */
  readonly answers: Record<string, Partial<SshRunnerResult> | SshTransportError | Array<Partial<SshRunnerResult>>> = {};

  async probeFingerprint(): Promise<string> { throw new SshTransportError('network'); }
  async inspect(): Promise<never> { throw new SshTransportError('network'); }

  async execute(connection: SshConnection, _key: string, request: SshRunnerRequest): Promise<SshRunnerResult> {
    this.calls.push({ operation: request.operation, operationId: request.operationId, connection, payload: request.payload ?? {} });
    return this.answer(request.operation, request.operationId);
  }

  async upload(connection: SshConnection, _key: string, request: { operationId: string; releaseId: string; files: Array<{ path: string }> }): Promise<SshRunnerResult> {
    this.calls.push({ operation: 'release.upload', operationId: request.operationId, connection, payload: { releaseId: request.releaseId }, files: request.files.length });
    return this.answer('release.upload', request.operationId);
  }

  private answer(operation: string, operationId: string): SshRunnerResult {
    const given = this.answers[operation];
    const answer = Array.isArray(given) ? given.shift() : given;
    if (answer instanceof SshTransportError) throw answer;
    return { ok: true, operationId, state: 'succeeded', result: {}, ...answer };
  }
}

let dir: string;
let repo: string;
let sha: string;
let account: FakeAccount;
let transport: FakeTransport;
let runner: HostingRunner;
let releases: HostingReleases;
/** How the app reaches the runner; a test may cut an upload short. */
let upload: (operationId: string, body: Uint8Array) => Promise<{ status: number; body: unknown }>;

async function commit(files: Record<string, string>): Promise<string> {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, name), text);
  await git(repo, ['add', '.']);
  await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'release']);
  return (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim();
}

function deviceStub(): HostingDevice {
  const key = generateDeviceKey();
  return { signer: async () => ({ subjectId: 'dev_1', licenceId: LICENCE, sign: (message: string) => signWith(key.secret, message) }), forget: async () => {} } as unknown as HostingDevice;
}

async function refusal(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DomainError) return (error.details as { reason?: string } | undefined)?.reason;
    throw error;
  }
  throw new Error('expected a refusal');
}

beforeEach(async () => {
  dir = scratchDir();
  repo = await makeRepo(dir);
  sha = await commit({ Dockerfile: 'FROM node:22-alpine\nCOPY . .\nCMD ["node","server.js"]\n', 'server.js': 'require("http").createServer((q,s)=>s.end("ok")).listen(3000)\n' });
  const runnerKey = generateDeviceKey();
  account = new FakeAccount('run_1');
  transport = new FakeTransport();
  runner = new HostingRunner({ account: ACCOUNT, subjectId: 'run_1', secret: runnerKey.secret, sshKey: async () => 'ssh-private-key', store: join(dir, 'runner'), transport, fetch: account.fetch });
  upload = (operationId, body) => runner.receive(operationId, body);
  const appFetch: HostingFetch = async (url, init) => {
    const target = /^https:\/\/runner\.apps\.orqestria\.test\/v1\/artifacts\/([^/]+)$/.exec(url);
    if (!target) return account.fetch(url, init);
    const answer = await upload(target[1]!, init.body as Uint8Array);
    return { ok: answer.status < 300, status: answer.status, headers: new Headers(), text: async () => JSON.stringify(answer.body) };
  };
  releases = new HostingReleases({
    client: new HostingClient({ base: ACCOUNT, device: deviceStub(), fetch: appFetch }),
    licenceId: () => LICENCE,
    projects: { get: () => ({ id: 'p1', name: 'Shop', repoPath: repo }), list: () => [{ id: 'p1', name: 'Shop', repoPath: repo }] },
    store: join(dir, 'releases'),
    runnerBase: RUNNER,
    fetch: appFetch,
  });
});

afterEach(() => {
  cleanup(dir);
});

describe('preparing a release for an Orqestria server', () => {
  it('names what is missing: a Dockerfile, a port, and data the server cannot keep yet', async () => {
    const missing = await releases.prepare({ projectId: 'p1', targetId: null, analysis: analysisOf(sha, { existingConfig: [], port: field<number>(null, 'unknown') }) });
    expect(missing.blockers.map((notice) => notice.code)).toEqual(expect.arrayContaining(['ssh_dockerfile_missing', 'ssh_port_required']));
    expect([missing.releaseDigest, missing.approvalDigest]).toEqual([null, null]);

    const data = await releases.prepare({ projectId: 'p1', targetId: null, analysis: analysisOf(sha, {
      database: field({ kind: 'postgres' as const, envNames: ['DATABASE_URL'] }), persistentFiles: field(['storage/uploads']),
    }) });
    expect(data.blockers).toEqual(expect.arrayContaining([
      { code: 'incompatible', params: { reason: 'needs_database' } },
      { code: 'incompatible', params: { reason: 'needs_persistent_disk' } },
    ]));
    expect(await refusal(releases.submit(data.draftId, { approvalDigest: 'sha256:'.padEnd(71, '0') }))).toBe('release_blocked');

    // A guess is enough: data written on a server without a backup is lost with the next release.
    for (const guessed of [
      { persistentFiles: field(['storage/app'], 'guess') },
      { database: field({ kind: 'sqlite' as const, envNames: [] }, 'guess') },
      { database: field({ kind: 'postgres' as const, envNames: [] }, 'guess') },
    ]) {
      const draft = await releases.prepare({ projectId: 'p1', targetId: null, analysis: analysisOf(sha, guessed as Partial<ProjectAnalysis>) });
      expect(draft.blockers.map((notice) => notice.params?.['reason'])).toEqual([expect.stringMatching(/^needs_(persistent_disk|database)$/)]);
      expect(draft.releaseDigest).toBeNull();
    }
    expect(account.requests).toEqual([]);

    const ready = await releases.prepare({ projectId: 'p1', targetId: null, analysis: analysisOf(sha) });
    expect(ready.blockers).toEqual([]);
    expect(ready).toMatchObject({ kind: 'create', deployAfterCreate: true, targetId: null, revision: { sha }, settings: { port: 3000, healthPath: '/health' } });
    expect(ready.releaseDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(ready.approvalDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    // The same commit is the same package: what was approved can be built again byte for byte.
    const again = await releases.prepare({ projectId: 'p1', targetId: null, analysis: analysisOf(sha) });
    expect(again.releaseDigest).toBe(ready.releaseDigest);
  });

  it('binds the approval to the package: a package changed after approval starts nothing', async () => {
    const draft = await releases.prepare({ projectId: 'p1', targetId: null, analysis: analysisOf(sha) });
    expect(await refusal(releases.submit(draft.draftId, { approvalDigest: `sha256:${'0'.repeat(64)}` }))).toBe('approval_changed');

    const stored = readdirSync(join(dir, 'releases')).find((name) => name.endsWith('.package.json'))!;
    writeFileSync(join(dir, 'releases', stored), '{"format":"orqestria-release-1","files":[]}');
    expect(await refusal(releases.submit(draft.draftId, { approvalDigest: draft.approvalDigest! }))).toBe('approval_changed');
    expect(account.requests).toEqual([]);
  });
});

describe('handing a release over', () => {
  it('an upload cut short starts no install, and the same approval sends it again to the same operation', async () => {
    const draft = await releases.prepare({ projectId: 'p1', targetId: null, analysis: analysisOf(sha) });
    upload = async () => { throw new TypeError('socket hang up'); };

    expect(await refusal(releases.submit(draft.draftId, { approvalDigest: draft.approvalDigest! }))).toBe('upload_interrupted');
    expect([...account.operations.values()].map((operation) => operation.status)).toEqual(['awaiting_artifact']);
    expect(account.claims).toEqual([]);
    expect(account.requests.find((request) => request.path === '/api/v1/hosting/operations')?.body).toMatchObject({
      licenceId: LICENCE, targetId: null, kind: 'create', deployAfterCreate: true, approvalDigest: draft.approvalDigest, releaseDigest: draft.releaseDigest,
    });

    upload = (operationId, body) => runner.receive(operationId, body);
    const operation = await releases.submit(draft.draftId, { approvalDigest: draft.approvalDigest! });
    expect(operation).toMatchObject({ operationId: 'op_1', status: 'accepted' });
    expect(account.operations.size).toBe(1);
    expect(account.operations.get('op_1')!.artifact).toMatchObject({ digest: draft.releaseDigest });
  });

  it('the runner keeps a package only when orqestria.com takes its receipt', async () => {
    const draft = await releases.prepare({ projectId: 'p1', targetId: null, analysis: analysisOf(sha) });
    const operation = await releases.submit(draft.draftId, { approvalDigest: draft.approvalDigest! });
    expect(readdirSync(join(dir, 'runner')).filter((name) => name.endsWith('.json'))).toHaveLength(1);

    // Bytes that are not the approved package are refused by orqestria.com and not kept.
    account.operations.get(operation.operationId)!.artifact = null;
    account.operations.get(operation.operationId)!.status = 'awaiting_artifact';
    const other = Buffer.from('{"files":[{"content":"RlJPTQ==","executable":false,"path":"Dockerfile"}],"format":"orqestria-release-1","settings":{"healthPath":"/","port":8080}}');
    const refused = await runner.receive(operation.operationId, other);
    expect(refused).toEqual({ status: 409, body: { error: 'approval_changed', operationId: operation.operationId } });
    expect(readdirSync(join(dir, 'runner')).filter((name) => name.endsWith('.json'))).toHaveLength(1);

    // Something that is not a package at all is not even sent on.
    const requests = account.requests.length;
    expect((await runner.receive(operation.operationId, Buffer.from('not json'))).status).toBe(422);
    expect(account.requests.length).toBe(requests);
  });
});

describe('the runner on its own', () => {
  async function delivered(): Promise<string> {
    const draft = await releases.prepare({ projectId: 'p1', targetId: null, analysis: analysisOf(sha) });
    await releases.submit(draft.draftId, { approvalDigest: draft.approvalDigest! });
    return draft.releaseDigest!;
  }

  it('installs a held package beside the working release, renewing its permit before every effect', async () => {
    const digest = await delivered();
    // The desktop app is closed from here on: only the runner and orqestria.com act.
    expect(await runner.tick()).toBe(true);

    const hex = digest.slice('sha256:'.length);
    expect(transport.calls.map((call) => call.operation)).toEqual(['release.upload', 'release.prepare', 'app.publish']);
    expect(transport.calls[0]).toMatchObject({ payload: { releaseId: hex }, files: 3 });
    expect(transport.calls[1]!.payload).toMatchObject({ releaseId: hex, port: 3000, healthPath: '/health', domain: 'k3m9x2qa.apps.orqestria.test', persistentPaths: [], database: null });
    expect(transport.calls[2]!.payload).toMatchObject({ releaseId: hex, host: 'k3m9x2qa.apps.orqestria.test' });
    for (const call of transport.calls) {
      expect(call.connection).toMatchObject({ host: '10.114.0.12', port: 22, fingerprint: account.hostKey.fingerprint, targetId: 'tgt_1' });
    }
    expect(account.reports.map((report) => report.outcome)).toEqual(['working', 'working', 'working', 'done']);
    expect(readdirSync(join(dir, 'runner')).filter((name) => name.endsWith('.json')), 'a delivered package is not kept').toHaveLength(0);
    expect(await runner.tick(), 'no more work').toBe(false);
  });

  it('a step run again after a crash reuses the same remote operations', async () => {
    await delivered();
    transport.answers['app.publish'] = new SshTransportError('outcome_unknown');
    await runner.tick();
    expect(account.reports.at(-1)).toMatchObject({ outcome: 'failed', errorCode: 'host_unreachable' });

    const first = transport.calls.map((call) => call.operationId);
    delete transport.answers['app.publish'];
    account.claims.push(account.claimFor(account.operations.get('op_1')!));
    await runner.tick();
    expect(transport.calls.slice(3).map((call) => call.operationId)).toEqual(first);
  });

  it('keeps the package until orqestria.com took the done report', async () => {
    await delivered();
    account.failDone = 1;
    await runner.tick();
    expect(readdirSync(join(dir, 'runner')).filter((name) => name.endsWith('.json')), 'an unheard done keeps the package').toHaveLength(1);

    account.claims.push(account.claimFor(account.operations.get('op_1')!));
    await runner.tick();
    expect(account.reports.at(-1)).toMatchObject({ outcome: 'done' });
    expect(readdirSync(join(dir, 'runner')).filter((name) => name.endsWith('.json'))).toHaveLength(0);
  });

  it('builds a release again that once failed to start on the machine', async () => {
    await delivered();
    transport.answers['release.prepare'] = [{ ok: false, state: 'failed', error: 'release_exists' }, {}];
    await runner.tick();
    expect(transport.calls.map((call) => call.operation)).toEqual(['release.upload', 'release.prepare', 'release.cleanup', 'release.upload', 'release.prepare', 'app.publish']);
    expect(transport.calls[2]!.payload).toEqual({ releaseIds: [transport.calls[0]!.payload['releaseId']] });
    expect(account.reports.map((report) => report.outcome)).toEqual(['working', 'working', 'working', 'working', 'working', 'working', 'done']);
  });

  it('switches to a release the machine already serves or keeps without building it again', async () => {
    await delivered();
    transport.answers['release.prepare'] = { ok: false, state: 'failed', error: 'release_exists' };
    transport.answers['release.cleanup'] = { ok: false, state: 'failed', error: 'release_protected' };
    await runner.tick();
    expect(transport.calls.map((call) => call.operation)).toEqual(['release.upload', 'release.prepare', 'release.cleanup', 'app.publish']);
    expect(account.reports.at(-1)).toMatchObject({ outcome: 'done' });
  });

  it('stops before its next effect when a renewal is refused', async () => {
    await delivered();
    account.refuseRenewal = { at: 2, status: 409, error: 'payment_locked' };
    await runner.tick();

    expect(transport.calls.map((call) => call.operation)).toEqual(['release.upload']);
    expect(account.reports.map((report) => report.outcome)).toEqual(['working', 'working']);
  });

  it('never acts on a machine that presents another host key', async () => {
    await delivered();
    transport.answers['release.upload'] = new SshTransportError('host_changed');
    await runner.tick();
    expect(transport.calls.map((call) => call.operation)).toEqual(['release.upload']);
    expect(account.reports.at(-1)).toMatchObject({ outcome: 'failed', errorCode: 'host_identity_mismatch' });
  });

  it('a release that does not start is reported, and the working one is never switched away from', async () => {
    await delivered();
    transport.answers['release.prepare'] = { ok: false, state: 'failed', error: 'health_check_failed' };
    await runner.tick();
    expect(transport.calls.map((call) => call.operation)).toEqual(['release.upload', 'release.prepare']);
    expect(account.reports.at(-1)).toMatchObject({ outcome: 'failed', errorCode: 'deploy_failed' });
  });

  it('a package it does not hold is reported, not guessed', async () => {
    const digest = await delivered();
    account.claims.length = 0;
    account.claims.push(account.claimFor(account.operations.get('op_1')!, 'deploy_release', { artifactRef: 'art_unknown', digest, previousDigest: null }));
    await runner.tick();
    expect(transport.calls).toEqual([]);
    expect(account.reports.at(-1)).toMatchObject({ outcome: 'failed', errorCode: 'artifact_unavailable' });
  });

  it('switches back to the release the machine already holds', async () => {
    const digest = await delivered();
    account.claims.length = 0;
    const previous = `sha256:${'a'.repeat(64)}`;
    account.claims.push(account.claimFor(account.operations.get('op_1')!, 'restore_release', { artifactRef: null, digest: previous, previousDigest: null }));
    await runner.tick();
    expect(transport.calls.map((call) => [call.operation, call.payload['releaseId']])).toEqual([['app.rollback', 'a'.repeat(64)]]);
    expect(account.reports.map((report) => report.outcome)).toEqual(['working', 'done']);
    expect(digest).not.toBe(previous);
  });

  it('takes two uploads at a time and spends a bounded share of its permit budget on receipts', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow = async function* (): AsyncGenerator<Uint8Array> { await gate; yield Buffer.from('not json'); };
    const first = runner.receive('op_1', slow());
    const second = runner.receive('op_1', slow());
    expect(await runner.receive('op_1', Buffer.from('not json'))).toEqual({ status: 429, body: { error: 'rate_limited' } });
    release();
    expect((await first).status).toBe(422);
    expect((await second).status).toBe(422);

    const made = (n: number) => Buffer.from(`{"files":[{"content":"${Buffer.from(`FROM scratch ${n}`).toString('base64')}","executable":false,"path":"Dockerfile"}],"format":"orqestria-release-1","settings":{"healthPath":"/","port":8080}}`);
    const answers = [];
    for (let n = 0; n < 31; n += 1) answers.push((await runner.receive('op_404', made(n))).status);
    expect(answers.slice(0, 30).every((status) => status === 404)).toBe(true);
    expect(answers[30]).toBe(429);
    expect(account.requests.filter((request) => request.path.endsWith('/artifact'))).toHaveLength(30);
  });

  it('gives a slow upload longer than the app waits for it', () => {
    expect(runnerServer(runner).requestTimeout).toBeGreaterThan(15 * 60_000);
  });

  it('opens one door to the network: a PUT of a package for an operation', async () => {
    const server = runnerServer(runner);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    try {
      const wrongMethod = await fetch(`http://127.0.0.1:${port}/v1/artifacts/op_1`, { method: 'POST', body: '{}' });
      expect(wrongMethod.status).toBe(404);
      const notPackage = await fetch(`http://127.0.0.1:${port}/v1/artifacts/op_1`, { method: 'PUT', body: 'not json' });
      expect([notPackage.status, await notPackage.json()]).toEqual([422, { error: 'invalid_request' }]);
      const elsewhere = await fetch(`http://127.0.0.1:${port}/v1/artifacts/..%2Fetc`, { method: 'PUT', body: '{}' });
      expect(elsewhere.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('removes a package nobody installed within a day', async () => {
    await delivered();
    const held = readdirSync(join(dir, 'runner')).find((name) => name.endsWith('.json'))!;
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    utimesSync(join(dir, 'runner', held), old, old);
    runner.cleanup();
    expect(existsSync(join(dir, 'runner', held))).toBe(false);
  });
});

describe('the app\'s release store', () => {
  it('removes packages nobody handed over within a day, and old drafts and exports', async () => {
    const stale = await releases.prepare({ projectId: 'p1', targetId: null, analysis: analysisOf(sha) });
    const store = join(dir, 'releases');
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    for (const name of readdirSync(store)) utimesSync(join(store, name), old, old);
    writeFileSync(join(store, 'rel_crashed.export'), '');
    utimesSync(join(store, 'rel_crashed.export'), old, old);

    const fresh = await releases.prepare({ projectId: 'p1', targetId: null, analysis: analysisOf(sha) });
    const left = readdirSync(store);
    expect(left.some((name) => name.startsWith(stale.draftId))).toBe(false);
    expect(left).not.toContain('rel_crashed.export');
    expect(left.filter((name) => name.startsWith(fresh.draftId)).sort()).toEqual([`${fresh.draftId}.json`, `${fresh.draftId}.package.json`]);
  });
});

describe('the package', () => {
  it('is one canonical document whose SHA-256 is the release digest', async () => {
    const draft = await releases.prepare({ projectId: 'p1', targetId: null, analysis: analysisOf(sha) });
    const stored = readdirSync(join(dir, 'releases')).find((name) => name.endsWith('.package.json'))!;
    const bytes = (await import('node:fs')).readFileSync(join(dir, 'releases', stored));
    expect(`sha256:${createHash('sha256').update(bytes).digest('hex')}`).toBe(draft.releaseDigest);
    const parsed = JSON.parse(bytes.toString('utf8')) as { format: string; settings: object; files: Array<{ path: string }> };
    expect(parsed.format).toBe('orqestria-release-1');
    expect(parsed.settings).toEqual({ healthPath: '/health', port: 3000 });
    expect(parsed.files.map((file) => file.path)).toEqual(['Dockerfile', 'README.md', 'server.js']);
  });
});
