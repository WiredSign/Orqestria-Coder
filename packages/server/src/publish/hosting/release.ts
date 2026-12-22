/**
 * A release for an Orqestria server, from the app's side (plan step A2).
 *
 * - `prepare` checks the project against what an Orqestria server runs today, builds the package of
 *   the analysed commit and names exactly what the person approves: the licence, the project, the
 *   VPS (or a new one), the commit, the settings and the package's digest.
 * - `submit` takes that approval, checks that the package is still the one approved, starts the
 *   operation on orqestria.com and hands the package to the shared runner. From then on the server
 *   and the runner finish without this app. An upload cut short leaves the operation waiting for
 *   its package: submitting the same draft again reaches the same operation and sends it again.
 *
 * A draft and its package are kept in `store` until the package was handed over, so a restart of
 * the app does not cost the person a new approval or the VPS a second operation.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Capabilities } from '../adapters/contract.ts';
import { sourceFiles } from '../adapters/sshDocker.ts';
import { analysisNotices } from '../analysis/compat.ts';
import type { ProjectAnalysis } from '../analysis/types.ts';
import { canonicalJson } from '../approvals.ts';
import { exportRevision } from '../source.ts';
import type { PlanNotice } from '../types.ts';
import { hostingFailure, type HostingClient, type HostingFetch, type OperationRequest } from './client.ts';
import { readHostingError, readHostingOperation, type HostingOperation } from './contract.ts';
import { digestOf, isHealthPath, packageBytes, type ReleaseSettings } from './package.ts';
import { newHostingProjectId, readMarker, writeMarker } from './projectMarker.ts';
import type { HostingProjects } from './service.ts';
import type { RuntimeVersion } from '../../version.ts';

/** The shared runner on the platform zone (decision 2026-11-07); a source checkout may point elsewhere. */
const RUNNER_URL = 'https://runner.apps.orqestria.com';

/** Where packages go: the platform's runner, or `ORQESTRIA_HOSTING_RUNNER_URL` in a build that is not a release. */
export function runnerUrl(source: RuntimeVersion['source'], env: NodeJS.ProcessEnv): string {
  return (source !== 'release' ? env.ORQESTRIA_HOSTING_RUNNER_URL : undefined) ?? RUNNER_URL;
}

/**
 * What an Orqestria server runs today: one web process built from the project's Dockerfile. It has
 * no database, background workers, scheduled jobs or files that outlive a release (gate Ü3; no
 * backup exists yet, plan step L7).
 */
const CAPABILITIES: Capabilities = {
  runtimes: ['static', 'node', 'php', 'python', 'other'],
  features: { serverProcess: true, persistentDisk: false, workers: false, cron: false, websockets: true },
  rollback: 'code',
  environments: ['live'],
  dns: false,
  purchase: false,
};

const DRAFT_ID = /^rel_[0-9a-f]{32}$/;
/** A whole package travels in one request; a slow line gets this long. */
const UPLOAD_TIMEOUT_MS = 15 * 60_000;
/** A package nobody handed over is no use after a day: its operation is cancelled by then. Drafts stay a week, exports an hour. */
const KEEP_PACKAGE_MS = 24 * 60 * 60 * 1000;
const KEEP_DRAFT_MS = 7 * 24 * 60 * 60 * 1000;
const KEEP_EXPORT_MS = 60 * 60 * 1000;
/** Requirements an Orqestria server cannot meet at any certainty: data it would lose with the next release. */
const DATA = new Set(['needs_persistent_disk', 'needs_database']);

export interface ApprovedReleaseDraft {
  draftId: string;
  licenceId: string;
  /** The project's hosting id, from its marker, or the one it gets once the release is approved. */
  projectId: string;
  targetId: string | null;
  kind: 'create' | 'deploy';
  deployAfterCreate: boolean;
  revision: { sha: string };
  settings: ReleaseSettings | null;
  /** Null while something blocks the release: then nothing was built and nothing can be approved. */
  releaseDigest: string | null;
  approvalDigest: string | null;
  size: number | null;
  blockers: PlanNotice[];
  warnings: PlanNotice[];
}

interface StoredDraft extends ApprovedReleaseDraft {
  /** The local project the draft was prepared for. */
  localProjectId: string;
  idempotencyKey: string;
  operationId: string | null;
}

export interface HostingReleaseDeps {
  client: HostingClient;
  licenceId: () => string | null;
  projects: HostingProjects;
  /** Where drafts and their packages wait for the approval. */
  store: string;
  /** The shared runner's address (`https://…`), which takes packages. */
  runnerBase: string | null;
  fetch?: HostingFetch;
}

export class HostingReleases {
  private readonly d: HostingReleaseDeps;

  private readonly fetch: HostingFetch;

  constructor(d: HostingReleaseDeps) {
    this.d = d;
    this.fetch = d.fetch ?? ((url, init) => globalThis.fetch(url, init));
  }

  /** The release of the analysed commit to a VPS of the licence, or to a new one when `targetId` is null. */
  async prepare(input: { projectId: string; targetId: string | null; analysis: ProjectAnalysis }): Promise<ApprovedReleaseDraft> {
    const licenceId = this.d.licenceId() ?? (() => { throw hostingFailure('no_licence'); })();
    const project = this.d.projects.get(input.projectId);
    const marker = readMarker(project.repoPath);
    const { analysis } = input;
    const kind = input.targetId === null ? 'create' : 'deploy';
    const { blockers, warnings } = notices(analysis);
    const draft: StoredDraft = {
      draftId: `rel_${randomUUID().replaceAll('-', '')}`, licenceId, projectId: marker?.projectId ?? newHostingProjectId(),
      targetId: input.targetId, kind, deployAfterCreate: kind === 'create', revision: { sha: analysis.commitSha },
      settings: null, releaseDigest: null, approvalDigest: null, size: null, blockers, warnings,
      localProjectId: input.projectId, idempotencyKey: randomUUID(), operationId: null,
    };
    mkdirSync(this.d.store, { recursive: true, mode: 0o700 });
    this.sweep();
    if (blockers.length === 0) {
      const settings: ReleaseSettings = { port: analysis.port.value!, healthPath: healthPathOf(analysis) };
      const bytes = await this.build(draft.draftId, project.repoPath, analysis.commitSha, analysis.root.value ?? '.', settings);
      writeFileSync(this.packagePath(draft.draftId), bytes, { mode: 0o600 });
      draft.settings = settings;
      draft.releaseDigest = digestOf(bytes);
      draft.size = bytes.length;
      draft.approvalDigest = approvalDigestOf(draft);
    }
    this.save(draft);
    return view(draft);
  }

  /** An operation this installation started, as orqestria.com reports it now. */
  async operation(operationId: string): Promise<HostingOperation> {
    const licenceId = this.d.licenceId() ?? (() => { throw hostingFailure('no_licence'); })();
    return this.d.client.operation(licenceId, operationId);
  }

  /**
   * Starts the approved release. `approval` is the person's approval of the draft's digest; the
   * package must still be the one it names.
   */
  async submit(draftId: string, approval: { approvalDigest: string }): Promise<HostingOperation> {
    const draft = this.load(draftId) ?? (() => { throw hostingFailure('release_unknown'); })();
    if (draft.blockers.length > 0 || draft.releaseDigest === null || draft.approvalDigest === null) throw hostingFailure('release_blocked');
    if (approval.approvalDigest !== draft.approvalDigest || approvalDigestOf(draft) !== draft.approvalDigest) throw hostingFailure('approval_changed');

    if (draft.operationId !== null && !existsSync(this.packagePath(draftId))) {
      // Handed over already: the operation is the server's from here on.
      return this.d.client.operation(draft.licenceId, draft.operationId);
    }
    const bytes = existsSync(this.packagePath(draftId)) ? readFileSync(this.packagePath(draftId)) : null;
    if (bytes === null || digestOf(bytes) !== draft.releaseDigest) throw hostingFailure('approval_changed');

    const project = this.d.projects.get(draft.localProjectId);
    const marker = readMarker(project.repoPath);
    if (marker !== null && marker.projectId !== draft.projectId) throw hostingFailure('approval_changed');
    if (marker === null) writeMarker(project.repoPath, draft.projectId);

    const request: OperationRequest = {
      idempotencyKey: draft.idempotencyKey, licenceId: draft.licenceId, projectId: draft.projectId, targetId: draft.targetId,
      kind: draft.kind, deployAfterCreate: draft.deployAfterCreate, approvalDigest: draft.approvalDigest, releaseDigest: draft.releaseDigest,
    };
    const started = await this.d.client.startOperation(draft.licenceId, request);
    this.save({ ...draft, operationId: started.operationId });
    const operation = started.status === 'awaiting_artifact' ? await this.handOver(started.operationId, bytes) : started;
    rmSync(this.packagePath(draftId), { force: true });
    return operation;
  }

  /** Sends the package to the runner, which keeps it only when orqestria.com takes its receipt. */
  private async handOver(operationId: string, bytes: Buffer): Promise<HostingOperation> {
    if (!this.d.runnerBase) throw hostingFailure('unreachable');
    let res: Awaited<ReturnType<HostingFetch>>;
    try {
      res = await this.fetch(`${this.d.runnerBase}/v1/artifacts/${encodeURIComponent(operationId)}`, {
        method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: new Uint8Array(bytes),
      });
    } catch {
      throw hostingFailure('upload_interrupted', operationId);
    }
    let data: unknown = null;
    try { data = JSON.parse(await res.text()); } catch { /* read below */ }
    if (res.ok) return readHostingOperation(data) ?? (() => { throw hostingFailure('upload_interrupted', operationId); })();
    const { code } = readHostingError(data);
    if (code === 'unknown' || res.status >= 500) throw hostingFailure('upload_interrupted', operationId);
    throw hostingFailure(code, operationId);
  }

  /** The package of a commit: its files from `git archive`, never the working tree. */
  private async build(draftId: string, repoPath: string, sha: string, root: string, settings: ReleaseSettings): Promise<Buffer> {
    const exported = join(this.d.store, `${draftId}.export`);
    try {
      await exportRevision(repoPath, sha, exported);
      return packageBytes(settings, await sourceFiles(exported, root));
    } finally {
      rmSync(exported, { recursive: true, force: true });
    }
  }

  /** Removes packages nobody handed over in time, old drafts, and exports a crash left behind. */
  private sweep(): void {
    const now = Date.now();
    for (const name of readdirSync(this.d.store)) {
      const path = join(this.d.store, name);
      const age = now - statSync(path).mtimeMs;
      const limit = name.endsWith('.export') ? KEEP_EXPORT_MS : name.endsWith('.package.json') ? KEEP_PACKAGE_MS : KEEP_DRAFT_MS;
      if (age > limit) rmSync(path, { recursive: true, force: true });
    }
  }

  private save(draft: StoredDraft): void {
    const path = this.draftPath(draft.draftId);
    writeFileSync(`${path}.tmp`, JSON.stringify(draft), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }

  private load(draftId: string): StoredDraft | null {
    if (!DRAFT_ID.test(draftId) || !existsSync(this.draftPath(draftId))) return null;
    try {
      return JSON.parse(readFileSync(this.draftPath(draftId), 'utf8')) as StoredDraft;
    } catch {
      return null;
    }
  }

  private draftPath(draftId: string): string {
    return join(this.d.store, `${draftId}.json`);
  }

  private packagePath(draftId: string): string {
    return join(this.d.store, `${draftId}.package.json`);
  }
}

/** What the person approves, as one digest: change any of it and the approval no longer fits. */
function approvalDigestOf(draft: StoredDraft): string {
  const { licenceId, projectId, targetId, kind, deployAfterCreate, revision, settings, releaseDigest } = draft;
  return digestOf(Buffer.from(canonicalJson({ licenceId, projectId, targetId, kind, deployAfterCreate, revision: revision.sha, settings, releaseDigest }), 'utf8'));
}

/**
 * The blockers and warnings of a project for an Orqestria server. Data the analysis only guesses
 * at blocks as well: an Orqestria server keeps no data across releases yet, so a guess that turns
 * out right would cost the customers what they wrote.
 */
function notices(analysis: ProjectAnalysis): { blockers: PlanNotice[]; warnings: PlanNotice[] } {
  const found = analysisNotices(analysis, 'ssh_docker', CAPABILITIES);
  const blockers = found.blockers;
  const warnings = found.warnings.filter((notice) => !(notice.code === 'please_check' && DATA.has(String(notice.params?.['reason']))));
  const disk = (analysis.persistentFiles.value?.length ?? 0) > 0 || analysis.database.value?.kind === 'sqlite';
  if (disk && !blockers.some((notice) => notice.params?.['reason'] === 'needs_persistent_disk')) blockers.push({ code: 'incompatible', params: { reason: 'needs_persistent_disk' } });
  const root = analysis.root.value ?? '.';
  if (!analysis.existingConfig.some((path) => path === 'Dockerfile' || path === `${root}/Dockerfile`)) blockers.push({ code: 'ssh_dockerfile_missing' });
  const port = analysis.port.value;
  if (port === null || !Number.isInteger(port) || port < 1 || port > 65535) blockers.push({ code: 'ssh_port_required' });
  // A server database is not offered yet; SQLite is a file, which the disk rule above covers.
  const database = analysis.database.value;
  if (database !== null && database.kind !== 'sqlite') blockers.push({ code: 'incompatible', params: { reason: 'needs_database' } });
  return { blockers, warnings };
}

/** The route the health check asks for: the analysis's, when it is one the runner can ask for, else the start page. */
function healthPathOf(analysis: ProjectAnalysis): string {
  const path = analysis.healthPath.value;
  return path !== null && isHealthPath(path) ? path : '/';
}

function view(draft: StoredDraft): ApprovedReleaseDraft {
  const { localProjectId: _local, idempotencyKey: _key, operationId: _operation, ...shown } = draft;
  return shown;
}
