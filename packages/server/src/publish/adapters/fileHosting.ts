/** File hosting has no shell and no whole-site switch. Every changed file has a private before-image. */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { m } from '@orqestria/i18n';
import { DomainError } from '../../errors.ts';
import { buildStaticFiles, fileHash, MAX_FILE_BYTES, MAX_SITE_BYTES, safeFilePath, validBuildRecipe, type FileBuildRecipe, type StaticFile } from '../fileHosting/build.ts';
import { fileConnection, fileCredentials, fileSettings } from '../fileHosting/connection.ts';
import { fileIdentity, filePolicyDecision } from '../fileHosting/permissions.ts';
import type { FileSession, FileTransport } from '../fileHosting/types.ts';
import type { DeploymentRelease, DeploymentStep, DeploymentTarget, Json, PlanDraft, PlannedStep } from '../types.ts';
import type { Capabilities, ConnectionCheck, DeployAdapter, PlanInput, StepContext, StepOutcome, VerificationResult } from './contract.ts';

export interface FileHostingAdapterOptions { transport: FileTransport; credential(ref: string): string; home: string; fetch?: typeof fetch | undefined }
interface Artifact { identity: string; releaseId: string; planHash: string; files: StaticFile[] }
interface BeforeFile { path: string; before: StaticFile | null; after: string }
interface Backup { identity: string; releaseId: string; previousReleaseId: string; files: BeforeFile[] }
interface Receipt { identity: string; operationId: string; releaseId: string; operation: string; expected: Array<{ path: string; sha256: string }>; state: 'started' | 'succeeded' }
interface Current { identity: string; releaseId: string }
const RELEASE_ID = /^[a-f0-9]{32}$/;
export const FILE_STEP_OPERATIONS: Readonly<Record<string, readonly string[]>> = { 'files.build': ['files.publish'], 'files.backup': ['files.inspect'],
  'files.upload': ['files.publish'], 'files.release': ['files.publish','files.overwrite'], 'files.verify': ['files.inspect'], 'files.rollback': ['files.rollback','files.overwrite'] };
const operations = FILE_STEP_OPERATIONS;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;
const failure = (reason: 'plan_changed' | 'network' | 'build_failed' | 'health_check_failed' | 'permission_denied', cause?: string): StepOutcome =>
  ({ state: 'failed', transient: false, error: { reason, ...(cause ? { params: { cause } } : {}) } });
const conflict = () => new DomainError('conflict', m.srv_files_rollback_conflict());
const markerPath = (target: DeploymentTarget) => `orqestria-release-${fileHash(target.id).slice(0, 16)}.json`;
// A new policy invalidates an approved run, but must not destroy access to this same server's backup.
const connectionIdentity = (target: DeploymentTarget) => {
  const {credentialRef: _credentialRef,passphraseRef: _passphraseRef,...connection}=fileConnection(target);
  return fileHash(JSON.stringify({ id:target.id,projectId:target.projectId,environment:target.environment,connection }));
};
const temporaryPath = (path: string, releaseId: string, operation: string) => posix.join(posix.dirname(path), `.orqestria-${releaseId}-${fileHash(`${operation}:${path}`).slice(0, 16)}.tmp`);
function staticFile(path: string, contents: Buffer): StaticFile { return { path, content: contents.toString('base64'), sha256: fileHash(contents), bytes: contents.length }; }

export class FileHostingAdapter implements DeployAdapter {
  readonly id = 'sftp' as const;
  private readonly options: FileHostingAdapterOptions;
  constructor(options: FileHostingAdapterOptions) { this.options = options; }
  async capabilities(): Promise<Capabilities> { return { runtimes: ['static'], features: { serverProcess: false, persistentDisk: false, workers: false, cron: false, websockets: false }, rollback: 'files_limited', environments: ['test','live'], dns: false, purchase: false }; }
  async rollbackCapabilities(): Promise<'files_limited'> { return 'files_limited'; }
  async validateConnection(target: DeploymentTarget): Promise<ConnectionCheck> {
    try { await this.session(target, session => session.list('')); return { ok: true, account: { id: target.id, name: fileConnection(target).host } }; }
    catch { return { ok: false, error: { reason: 'not_signed_in' } }; }
  }
  async inspectTarget(target: DeploymentTarget): Promise<Json> {
    const connection = fileConnection(target); const current = await this.current(target);
    return { protocol: connection.protocol, host: connection.host, root: connection.root, publicUrl: connection.publicUrl, activeRelease: current?.releaseId ?? null };
  }
  async plan({ target, analysis, kind }: PlanInput): Promise<PlanDraft> {
    const draft: PlanDraft = { steps: [], resourceDiff: [], dnsDiff: [], cost: [{ kind: 'billed_elsewhere', item: 'file_hosting' }], quoteRefs: [],
      migrationPlan: null, rollbackPlan: { capability: 'files_limited', previousReleaseId: null }, downtime: 'brief',
      warnings: [{ code: 'files_partial_switch' }, { code: 'files_limited_rollback' }], blockers: [] };
    let identity: string; let connection;
    try { connection = fileConnection(target); identity = fileIdentity(target); if (!fileSettings(target).ready) throw new Error(); }
    catch { draft.blockers.push({ code: 'files_setup_required' }); return draft; }
    if (kind !== 'publish' && kind !== 'rollback') { draft.blockers.push({ code: 'plan_kind_unsupported', params: { kind } }); return draft; }
    const add = (key: string, type: PlannedStep['kind'], payload: Record<string, Json>, effect: PlannedStep['effect'] = 'none') => {
      draft.steps.push({ key, kind: type, effect, retry: effect === 'none' ? 'safe' : 'reconcile', abortable: effect === 'none',
        input: { ...payload, fileIdentity: identity, operations: [...operations[key]!] } });
    };
    if (kind === 'rollback') {
      const current = await this.current(target); const backup = current ? await this.backup(target, current.releaseId).catch(() => null) : null;
      if (!backup || !backup.files.some(file => file.path === 'index.html' && file.before)) { draft.blockers.push({ code: 'files_previous_release_missing' }); return draft; }
      const releaseId = backup.previousReleaseId; draft.rollbackPlan.previousReleaseId = releaseId;
      add('files.rollback','release',{ releaseId, fromReleaseId: backup.releaseId },'remote');
      add('files.verify','verify_app',{ releaseId });
    } else {
      if (analysis.runtime.value !== 'static' || analysis.needsServerProcess.value === true || analysis.database.value !== null
        || (analysis.workers.value?.length ?? 0) > 0 || (analysis.cron.value?.length ?? 0) > 0 || analysis.websockets.value === true
        || (analysis.persistentFiles.value?.length ?? 0) > 0) draft.blockers.push({ code: 'files_static_only' });
      if (analysis.envNames.some(env => env.required)) draft.blockers.push({ code: 'files_build_values_unsupported' });
      const command = analysis.build.value?.length ? analysis.build.value : null;
      const recipe: FileBuildRecipe = { root: analysis.root.value ?? '.', outputDir: analysis.outputDir.value ?? (command ? '' : '.'), command,
        packageManager: analysis.packageManager.value === 'npm' ? 'npm' : null };
      if (!validBuildRecipe(recipe) || (command && !analysis.packageManager.evidence.some(path => /(?:^|\/)(?:package-lock|npm-shrinkwrap)\.json$/.test(path)))) draft.blockers.push({ code: 'files_build_recipe_required' });
      const releaseId = randomBytes(16).toString('hex');
      draft.warnings.push({ code: 'files_build_scope' });
      add('files.build','build',{ releaseId, recipe: json(recipe) }); add('files.backup','backup',{ releaseId });
      add('files.upload','upload',{ releaseId },'remote'); add('files.release','release',{ releaseId },'remote'); add('files.verify','verify_app',{ releaseId });
      const current = await this.current(target); draft.rollbackPlan.previousReleaseId = current?.releaseId ?? null;
    }
    for (const operation of [...new Set(draft.steps.flatMap(step => operations[step.key]!))]) {
      if (filePolicyDecision(target,[operation]).decision === 'deny') draft.blockers.push({ code: 'files_permission_denied', params: { operation } });
    }
    draft.resourceDiff.push({ action: 'change', item: 'file_hosting', name: `${connection.host}:${connection.root}`, paid: false });
    return draft;
  }
  async applyStep(ctx: StepContext): Promise<StepOutcome> {
    const input = ctx.step.input;
    if (!object(input) || !operations[ctx.step.key] || input['fileIdentity'] !== fileIdentity(ctx.target)
      || JSON.stringify(input['operations']) !== JSON.stringify(operations[ctx.step.key]) || !RELEASE_ID.test(String(input['releaseId']))) return failure('plan_changed');
    if (filePolicyDecision(ctx.target, operations[ctx.step.key]!).decision === 'deny') return failure('permission_denied');
    const releaseId = String(input['releaseId']);
    // The engine's step is a snapshot. Recording an operation changes durable storage only;
    // keep this attempt's uncertainty locally rather than expecting that snapshot to mutate.
    let operationStarted = Boolean(ctx.step.providerOperationId);
    const originalContext = ctx;
    ctx = { ...ctx, recordOperation: operationId => { originalContext.recordOperation(operationId); operationStarted = true; } };
    try {
      ctx.authorize?.();
      if (ctx.step.providerOperationId) {
        if (await this.inspectOperation(ctx.target, ctx.step) !== 'succeeded') return { state: 'outcome_unknown' };
        await this.finishReceipt(ctx.target, ctx.step.providerOperationId);
        return this.success(ctx, releaseId);
      }
      if (ctx.step.key === 'files.build') {
        if (!object(input['recipe'])) return failure('plan_changed');
        const files = await buildStaticFiles({ source: await ctx.source(), home: this.options.home, recipe: input['recipe'] as unknown as FileBuildRecipe,
          signal: ctx.signal, onSpawn: pid => ctx.recordProcess(pid) });
        if (files.some(file => file.path === markerPath(ctx.target))) return failure('build_failed');
        const index = files.find(file => file.path === 'index.html')!;
        const marker = staticFile(markerPath(ctx.target), Buffer.from(JSON.stringify({ releaseId, index: index.sha256 })));
        files.push(marker);
        await this.save(this.artifactPath(ctx.target, releaseId), { identity: connectionIdentity(ctx.target), releaseId, planHash: ctx.plan.planHash, files });
        ctx.checkpoint({ releaseId, fileCount: files.length, bytes: files.reduce((sum,file) => sum + file.bytes,0) }); return { state: 'succeeded' };
      }
      if (ctx.step.key === 'files.verify') {
        const result = await this.publicVerification(ctx.target, releaseId); ctx.checkpoint({ verifiedBy: 'app', checks: json(result.checks) });
        return result.ok ? { state: 'succeeded' } : failure('health_check_failed');
      }
      if (ctx.step.key === 'files.rollback') return await this.restore(ctx, releaseId, String(input['fromReleaseId']));
      const artifact = await this.artifact(ctx.target, releaseId);
      if (artifact.planHash !== ctx.plan.planHash) return failure('plan_changed');
      if (ctx.step.key === 'files.backup') {
        const current = await this.current(ctx.target); const files: BeforeFile[] = []; let bytes = 0;
        await this.session(ctx.target, async session => {
          for (const file of artifact.files) {
            const contents = await this.remoteFile(session, file.path); bytes += contents?.length ?? 0; if (bytes > MAX_SITE_BYTES) throw conflict();
            files.push({ path: file.path, before: contents ? staticFile(file.path,contents) : null, after: file.sha256 });
          }
        }, ctx.signal);
        await this.save(this.backupPath(ctx.target,releaseId), { identity: connectionIdentity(ctx.target), releaseId,
          previousReleaseId: current?.releaseId ?? randomBytes(16).toString('hex'), files });
        ctx.checkpoint({ releaseId, overwritten: files.filter(file => file.before).length }); return { state: 'succeeded' };
      }
      if (ctx.step.key === 'files.upload') {
        await this.backup(ctx.target, releaseId);
        const expected = artifact.files.map(file => ({ path: temporaryPath(file.path,releaseId,'publish'), sha256: file.sha256 }));
        const receipt = await this.begin(ctx, releaseId, expected);
        await this.session(ctx.target, async session => {
          for (const [i,file] of artifact.files.entries()) {
            const path = expected[i]!.path; if (await session.stat(path)) throw conflict();
            await this.ensureDirectories(session, path, ctx); ctx.authorize?.(); await session.write(path, Buffer.from(file.content,'base64'));
            if (fileHash(await session.read(path,MAX_FILE_BYTES)) !== file.sha256) throw conflict();
          }
        }, ctx.signal);
        receipt.state = 'succeeded'; await this.save(this.receiptPath(ctx.target, receipt.operationId),receipt); return this.success(ctx,releaseId);
      }
      if (ctx.step.key === 'files.release') {
        const backup = await this.backup(ctx.target,releaseId);
        await this.session(ctx.target, async session => { await this.compareBefore(session,backup); }, ctx.signal);
        const receipt = await this.begin(ctx, releaseId, artifact.files.map(file => ({ path:file.path,sha256:file.sha256 })));
        await this.session(ctx.target, async session => {
          for (const file of this.releaseOrder(artifact.files,ctx.target)) {
            const old = backup.files.find(candidate => candidate.path === file.path)!;
            await this.compareOne(session,old.path,old.before?.sha256 ?? null);
            const temp = temporaryPath(file.path,releaseId,'publish');
            if (fileHash(await session.read(temp,MAX_FILE_BYTES)) !== file.sha256) throw conflict();
            ctx.authorize?.(); await session.rename(temp,file.path);
          }
        }, ctx.signal);
        receipt.state = 'succeeded'; await this.save(this.receiptPath(ctx.target,receipt.operationId),receipt); await this.finishReceipt(ctx.target,receipt.operationId);
        return this.success(ctx,releaseId);
      }
      return failure('plan_changed');
    } catch (error) {
      if (operationStarted) return { state: 'outcome_unknown' };
      if (ctx.step.key === 'files.build') return failure('build_failed');
      return failure(error instanceof DomainError ? 'plan_changed' : 'network', error instanceof DomainError ? 'files_rollback_conflict' : undefined);
    }
  }
  private success(ctx: StepContext, releaseId: string): StepOutcome {
    ctx.checkpoint({ releaseId });
    return { state: 'succeeded', ...(ctx.step.kind === 'release' ? { release: { providerReleaseId: releaseId, url: fileConnection(ctx.target).publicUrl }, remoteResourceId: ctx.target.id } : {}) };
  }
  private async restore(ctx: StepContext, releaseId: string, from: string): Promise<StepOutcome> {
    if (!RELEASE_ID.test(from)) return failure('plan_changed');
    const backup = await this.backup(ctx.target,from);
    if (backup.previousReleaseId !== releaseId || (await this.current(ctx.target))?.releaseId !== from) return failure('plan_changed');
    const old = backup.files.filter(file => file.before && file.path !== markerPath(ctx.target)).map(file => file.before!);
    const index = old.find(file => file.path === 'index.html'); if (!index) return failure('plan_changed');
    const files = [...old, staticFile(markerPath(ctx.target),Buffer.from(JSON.stringify({ releaseId,index:index.sha256 })))];
    await this.session(ctx.target,async session => { for (const file of backup.files) await this.compareOne(session,file.path,file.after); },ctx.signal);
    await this.save(this.artifactPath(ctx.target,releaseId),{ identity:connectionIdentity(ctx.target),releaseId,planHash:ctx.plan.planHash,files });
    const receipt = await this.begin(ctx,releaseId,files.map(file => ({ path:file.path,sha256:file.sha256 })));
    await this.session(ctx.target,async session => {
      for (const file of this.releaseOrder(files,ctx.target)) {
        const before = backup.files.find(candidate => candidate.path === file.path)!; await this.compareOne(session,file.path,before.after);
        const temp = temporaryPath(file.path,releaseId,'rollback'); if (await session.stat(temp)) throw conflict();
        ctx.authorize?.(); await session.write(temp,Buffer.from(file.content,'base64'));
        if (fileHash(await session.read(temp,MAX_FILE_BYTES)) !== file.sha256) throw conflict();
        await this.compareOne(session,file.path,before.after); ctx.authorize?.(); await session.rename(temp,file.path);
      }
    },ctx.signal);
    receipt.state = 'succeeded'; await this.save(this.receiptPath(ctx.target,receipt.operationId),receipt); await this.finishReceipt(ctx.target,receipt.operationId);
    return this.success(ctx,releaseId);
  }
  private releaseOrder(files: StaticFile[], target: DeploymentTarget): StaticFile[] {
    // The start page is the last application file; the proof marker follows only after all application bytes are in place.
    const rank = (file: StaticFile) => file.path === markerPath(target) ? 2 : file.path === 'index.html' ? 1 : 0;
    return [...files].sort((a,b) => rank(a)-rank(b));
  }
  private async compareBefore(session: FileSession, backup: Backup): Promise<void> { for (const file of backup.files) await this.compareOne(session,file.path,file.before?.sha256 ?? null); }
  private async compareOne(session: FileSession, path: string, expected: string | null): Promise<void> {
    const current = await this.remoteFile(session,path); if ((current === null ? null : fileHash(current)) !== expected) throw conflict();
  }
  private async remoteFile(session: FileSession,path: string): Promise<Buffer | null> {
    const entry = await session.stat(path); if (!entry) return null; if (entry.type !== 'file' || entry.size > MAX_FILE_BYTES) throw conflict(); return session.read(path,MAX_FILE_BYTES);
  }
  private async ensureDirectories(session: FileSession,path: string,ctx: StepContext): Promise<void> {
    const parts = path.split('/').slice(0,-1); let current = '';
    for (const part of parts) { current = current ? `${current}/${part}` : part; const info = await session.stat(current);
      if (info && info.type !== 'directory') throw conflict(); if (!info) { ctx.authorize?.(); await session.mkdir(current); } }
  }
  private async begin(ctx: StepContext,releaseId: string,expected: Receipt['expected']): Promise<Receipt> {
    const operationId = fileHash(`${ctx.runId}:${ctx.step.key}:${ctx.step.idempotencyKey ?? ctx.step.attempt}`);
    const receipt: Receipt = { identity:fileIdentity(ctx.target),operationId,releaseId,operation:ctx.step.key,expected,state:'started' };
    await this.save(this.receiptPath(ctx.target,operationId),receipt); ctx.recordOperation(operationId); ctx.checkpoint({operationId,releaseId}); return receipt;
  }
  async inspectOperation(target: DeploymentTarget,step: DeploymentStep): Promise<'succeeded' | 'failed' | 'running' | 'unknown'> {
    try {
      if (!step.providerOperationId || !/^[a-f0-9]{64}$/.test(step.providerOperationId)) return 'unknown';
      const receipt = await this.load<Receipt>(this.receiptPath(target,step.providerOperationId));
      if (receipt.identity !== fileIdentity(target) || receipt.operation !== step.key || !receipt.expected.length) return 'unknown';
      const exact = await this.session(target,async session => {
        for (const expected of receipt.expected) { const content = await this.remoteFile(session,expected.path); if (!content || fileHash(content) !== expected.sha256) return false; } return true;
      });
      return exact ? 'succeeded' : 'unknown';
    } catch { return 'unknown'; }
  }
  private async finishReceipt(target: DeploymentTarget,operationId: string): Promise<void> {
    const receipt = await this.load<Receipt>(this.receiptPath(target,operationId));
    if (receipt.identity !== fileIdentity(target)) throw conflict();
    if (receipt.operation === 'files.release' || receipt.operation === 'files.rollback') await this.save(this.currentPath(target),{ identity:connectionIdentity(target),releaseId:receipt.releaseId });
  }
  async verify(target: DeploymentTarget,release: DeploymentRelease): Promise<VerificationResult> { return this.publicVerification(target,release.providerReleaseId ?? ''); }
  private async publicVerification(target: DeploymentTarget,releaseId: string): Promise<VerificationResult> {
    const checks: VerificationResult['checks'] = [];
    try {
      const artifact = await this.artifact(target,releaseId); const connection = fileConnection(target);
      const base = connection.publicUrl.endsWith('/') ? connection.publicUrl : `${connection.publicUrl}/`;
      for (const path of [markerPath(target),'index.html']) {
        const expected = artifact.files.find(file => file.path === path); if (!expected) throw conflict();
        const url = new URL(path === 'index.html' ? base : path,base); url.searchParams.set('orqestria_verify',releaseId);
        const response = await (this.options.fetch ?? fetch)(url,{ redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15_000) });
        let size = 0; const chunks: Buffer[] = [];
        if (response.ok && response.body) { const reader = response.body.getReader(); try { while (true) { const next = await reader.read(); if (next.done) break; size += next.value.length; if (size > MAX_FILE_BYTES) { await reader.cancel(); break; } chunks.push(Buffer.from(next.value)); } } finally { reader.releaseLock(); } }
        checks.push({ code:path === 'index.html' ? 'files_public_index' : 'files_public_release',ok:response.ok && size <= MAX_FILE_BYTES && fileHash(Buffer.concat(chunks)) === expected.sha256 });
      }
      return { ok:checks.every(check => check.ok),checks };
    } catch { return { ok:false,checks:[...checks,{code:'files_public_release',ok:false}] }; }
  }
  rollback(ctx: StepContext): Promise<StepOutcome> { return this.applyStep(ctx); }
  private async session<T>(target: DeploymentTarget,work: (session: FileSession) => Promise<T>,signal?: AbortSignal): Promise<T> {
    const connection = fileConnection(target); return this.options.transport.withSession(connection,await fileCredentials(connection,this.options.credential),work,signal);
  }
  private scope(target: DeploymentTarget): string { return connectionIdentity(target); }
  private artifactPath(target: DeploymentTarget,id: string): string { if (!RELEASE_ID.test(id)) throw conflict(); return join(this.options.home,'publish','file-artifacts',this.scope(target),`${id}.json`); }
  private backupPath(target: DeploymentTarget,id: string): string { if (!RELEASE_ID.test(id)) throw conflict(); return join(this.options.home,'publish','file-backups',this.scope(target),`${id}.json`); }
  private currentPath(target: DeploymentTarget): string { return join(this.options.home,'publish','file-backups',this.scope(target),'current.json'); }
  private receiptPath(target: DeploymentTarget,id: string): string { if (!/^[a-f0-9]{64}$/.test(id)) throw conflict(); return join(this.options.home,'publish','file-operations',this.scope(target),`${id}.json`); }
  private async artifact(target: DeploymentTarget,id: string): Promise<Artifact> {
    const artifact = await this.load<Artifact>(this.artifactPath(target,id));
    if (artifact.identity !== connectionIdentity(target) || artifact.releaseId !== id || !Array.isArray(artifact.files)
      || artifact.files.some(file => !safeFilePath(file.path) || fileHash(Buffer.from(file.content,'base64')) !== file.sha256)) throw conflict(); return artifact;
  }
  private async backup(target: DeploymentTarget,id: string): Promise<Backup> { const backup = await this.load<Backup>(this.backupPath(target,id)); if (backup.identity !== connectionIdentity(target) || backup.releaseId !== id) throw conflict(); return backup; }
  private async current(target: DeploymentTarget): Promise<Current | null> { try { const current = await this.load<Current>(this.currentPath(target)); return current.identity === connectionIdentity(target) && RELEASE_ID.test(current.releaseId) ? current : null; } catch { return null; } }
  private async load<T>(path: string): Promise<T> { if ((await stat(path)).size > MAX_SITE_BYTES * 2) throw conflict(); return JSON.parse(await readFile(path,'utf8')) as T; }
  private async save(path: string,data: unknown): Promise<void> { await mkdir(dirname(path),{recursive:true,mode:0o700}); const temp = `${path}.${randomBytes(8).toString('hex')}.tmp`; await writeFile(temp,JSON.stringify(data),{mode:0o600,flag:'wx'}); await rename(temp,path); }
}
