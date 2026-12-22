/** Deployment-bound application monitoring. Source preparation is local; reads use the existing monitor. */
import { createHash, randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import { git } from '../git.ts';
import type { EventStore } from '../events.ts';
import type { ProjectRegistry } from '../projects.ts';
import type { SecretStore } from '../secrets.ts';
import type { PublishStore } from '../publish/store.ts';
import type { ProjectAnalysis } from '../publish/analysis/types.ts';
import { isSecretFile } from '../publish/analysis/folder.ts';
import { resolveRevision } from '../publish/source.ts';
import { canonicalJson } from '../publish/approvals.ts';
import type { DeploymentPlan, DeploymentTarget, Json, PlanNotice, SourceRevision } from '../publish/types.ts';
import type { SourceReason, SourceState } from './types.ts';
import { APPLICATION_MARKER, APPLICATION_TASK, applicationTemplate, validateApplicationEndpoint, validateApplicationToken } from './application.ts';

export const APPLICATION_METRICS_ENV = 'ORQESTRIA_METRICS_TOKEN';
export const APPLICATION_METRICS_PATH = '/_orqestria/metrics';
export interface ManagedMonitoringBinding { schema: 1; path: typeof APPLICATION_METRICS_PATH; tokenRef: string; sourceSha: string; targetIdentity: string }
export interface DeploymentApplication { endpoint: string; expectedRelease: string; tokenRef: string; sourceSha: string; releaseId: string; targetIdentity: string; resourceId: string | null }
export interface ApplicationObservation { configured:boolean; monitoring:boolean; expectedRelease:string|null; sourceSha:string|null; state:SourceState; reason:SourceReason|null; lastSuccessAt:string|null; verified:boolean }
export interface ApplicationSourceEvidence { module: string; integration: string }
interface Deps {
  store: PublishStore; secrets: SecretStore; projects: ProjectRegistry; events: EventStore;
  analyse(target: DeploymentTarget, revision: SourceRevision): Promise<ProjectAnalysis>;
  inspectSource?: (repo: string, sha: string, root: string) => Promise<ApplicationSourceEvidence | null>;
}
const object = (v: unknown): v is Record<string, Json> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const changed = () => new DomainError('conflict', m.srv_publish_plan_renewed(), { reason: 'plan_changed' });

/** Stable destination authority; provider-created resource bookkeeping is deliberately excluded. */
export function monitoringTargetIdentity(target: DeploymentTarget): string {
  const config=object(target.configuration)?target.configuration:{};
  const ssh=object(config.ssh)?config.ssh:{}, digital=object(config.digitalOcean)?config.digitalOcean:{};
  const destination=target.provider==='ssh_docker'?ssh.connection??null:{account:digital.account??null,auth:digital.auth??null,selection:digital.selection??null};
  return createHash('sha256').update(canonicalJson({id:target.id,projectId:target.projectId,environment:target.environment,component:target.component,
    provider:target.provider,accountRef:target.accountRef,region:target.region,destination})).digest('hex');
}

export function supportsApplicationMonitoring(target: DeploymentTarget, analysis: ProjectAnalysis): boolean {
  return ['ssh_docker', 'do_app'].includes(target.provider) && analysis.runtime.value === 'node'
    && analysis.needsServerProcess.value === true && Array.isArray(analysis.workers.value) && analysis.workers.value.length === 0
    && !/\b(?:pm2|cluster|WEB_CONCURRENCY)\b/.test(analysis.start?.value?.join(' ') ?? '');
}

/** Evidence of committed wiring, never evidence of a working public endpoint. */
export function detectApplicationIntegration(files: Record<string, string>): ApplicationSourceEvidence | null {
  const source = Object.entries(files).filter(([path]) => !/(?:^|\/)(?:test|tests|__tests__|fixtures?|examples?)\/|\.(?:test|spec)\./.test(path));
  if(source.some(([,code])=>/(?:node:cluster|['"]cluster['"]|\bcluster\s*\.\s*fork\s*\(|\bpm2\b|\bWEB_CONCURRENCY\b)/.test(code)))return null;
  for (const [module, text] of source) {
    if (!text.includes(APPLICATION_MARKER) || !text.includes(APPLICATION_METRICS_ENV) || !/export\s+function\s+createMetrics\s*\(/.test(text)
      || !/function\s+handleMetrics\s*\(/.test(text) || !text.includes('timingSafeEqual')) continue;
    for (const [integration, code] of source) {
      if (module === integration || !/\bcreateMetrics\s*\(/.test(code) || !/\bhandleMetrics\s*\(/.test(code)) continue;
      const imports = [...code.matchAll(/(?:from\s*|require\s*\(\s*)['"]([^'"]+)['"]/g)].map(match => match[1]!);
      if (imports.some(path => path.startsWith('.') && posix.normalize(posix.join(posix.dirname(integration), path)) === module)) return { module, integration };
    }
  }
  return null;
}

async function inspectSource(repo: string, sha: string, root: string): Promise<ApplicationSourceEvidence | null> {
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(sha) || root.startsWith('/') || root.split('/').includes('..')) return null;
  const tree = await git(repo, ['ls-tree', '-r', '-l', '-z', sha, '--', root || '.'], { maxBytes: 512 * 1024, timeoutMs: 10_000 });
  if (tree.truncated) return null;
  const entries = tree.stdout.split('\0').flatMap(line => {
    const match = /^(100644|100755) blob ([a-f0-9]+)\s+(\d+)\t(.+)$/.exec(line);
    if (!match) return [];
    const path = match[4]!, size = Number(match[3]);
    return size <= 128 * 1024 && (/\.(?:[cm]?[jt]s|[jt]sx|sh)$/.test(path) || /(?:^|\/)(?:package\.json|Dockerfile(?:\.[^/]+)?|Procfile)$/.test(path))
      && !path.split('/').some(part => isSecretFile(part) || ['node_modules', 'vendor', 'dist', '.git'].includes(part)) ? [{ path, size }] : [];
  });
  if (entries.length > 300 || entries.reduce((sum, e) => sum + e.size, 0) > 2 * 1024 * 1024) return null;
  const files: Record<string, string> = {};
  const deadline=Date.now()+15_000;
  for (const entry of entries) {
    if(Date.now()>=deadline)return null;
    const shown = await git(repo, ['show', `${sha}:${entry.path}`], { maxBytes: 128 * 1024, timeoutMs: Math.min(10_000,deadline-Date.now()) });
    if (shown.truncated) return null;
    files[entry.path] = shown.stdout;
  }
  return detectApplicationIntegration(files);
}

/** Reads the exact binding covered by the plan hash. Never returns it through a model-facing tool. */
export function monitoringBinding(plan: Pick<DeploymentPlan, 'steps' | 'sourceRevision'>): ManagedMonitoringBinding | null {
  const values = plan.steps.flatMap(step => object(step.input) && step.input.applicationMonitoring ? [step.input.applicationMonitoring] : []);
  if (!values.length) return null;
  const value = values[0];
  if (!object(value) || value.schema !== 1 || value.path !== APPLICATION_METRICS_PATH || typeof value.tokenRef !== 'string'
    || typeof value.targetIdentity !== 'string' || !/^[a-f0-9]{64}$/.test(value.targetIdentity)
    || typeof value.sourceSha !== 'string' || value.sourceSha !== plan.sourceRevision.sha
    || values.some(other => JSON.stringify(other) !== JSON.stringify(value))) throw changed();
  return { schema: 1, path: APPLICATION_METRICS_PATH, tokenRef: value.tokenRef, sourceSha: value.sourceSha, targetIdentity:value.targetIdentity };
}

export class DeploymentMonitoring {
  private readonly deps: Deps;
  private stopEvents: (() => void) | null = null;
  private observe: ((target:DeploymentTarget)=>ApplicationObservation) | null = null;
  setObservationReader(read:(target:DeploymentTarget)=>ApplicationObservation):void {this.observe=read;}
  constructor(deps: Deps) { this.deps = deps; }
  private target(id: string): DeploymentTarget {
    const target = this.deps.store.target(id);
    if (!target || target.state === 'archived' || this.deps.projects.get(target.projectId).status === 'archived') throw changed();
    return target;
  }
  private async source(target: DeploymentTarget, analysis: ProjectAnalysis, revision: SourceRevision) {
    const project = this.deps.projects.get(target.projectId);
    return (this.deps.inspectSource ?? inspectSource)(project.repoPath, revision.sha, analysis.root.value ?? '.');
  }
  async reference(targetId: string) {
    const target = this.target(targetId), project = this.deps.projects.get(target.projectId);
    const revision = await resolveRevision(project.repoPath, project.defaultBranch);
    const record = this.deps.store.analysisFor(target.projectId, revision.sha);
    const analysis = record?.state === 'done' ? record.result as unknown as ProjectAnalysis | null : null;
    const supported = analysis !== null && supportsApplicationMonitoring(target, analysis);
    const evidence = supported ? await this.source(target, analysis, revision) : null;
    const measurement=this.observe?.(this.target(targetId))??null;
    const preparation=!analysis?'analysis_required':!supported?'unsupported':evidence?'source_present':'source_required';
    return { targetId, status:measurement?.verified?'verified':measurement?.configured && measurement.expectedRelease?'pending_verification':preparation, preparation,
      sourceSha: revision.sha, evidence, measurement, verified: measurement?.verified??false, instructions: APPLICATION_TASK, template: await applicationTemplate(),
      supportedHosts: ['ssh_docker', 'do_app'], endpointPath: APPLICATION_METRICS_PATH, environmentName: APPLICATION_METRICS_ENV };
  }
  async prepare(targetId: string, actor: string, authorize: () => void = () => {}) {
    const target = this.target(targetId), project = this.deps.projects.get(target.projectId);
    const revision = await resolveRevision(project.repoPath, project.defaultBranch);
    const analysis = await this.deps.analyse(target, revision);
    const prepared = await this.forPlan(this.target(targetId), analysis, revision, actor, authorize);
    return { ...(await this.reference(targetId)), status: prepared.binding ? 'prepared' : prepared.warnings.length ? 'source_required' : 'unsupported', verified: false };
  }
  async forPlan(target: DeploymentTarget, analysis: ProjectAnalysis, revision: SourceRevision, actor: string, authorize: () => void = () => {}): Promise<{ binding: ManagedMonitoringBinding | null; warnings: PlanNotice[] }> {
    if (!supportsApplicationMonitoring(target, analysis)) return { binding: null, warnings: [] };
    const unavailable=()=>({binding:null,warnings:[{code:'application_monitoring_preparation_unavailable'}]});
    const identity=monitoringTargetIdentity(target);
    try {if (!await this.source(target, analysis, revision)) return { binding: null, warnings: [{ code: 'application_monitoring_source_required' }] };}
    catch{return unavailable();}
    authorize();
    const current = this.target(target.id);
    if(identity!==monitoringTargetIdentity(current) || !supportsApplicationMonitoring(current,analysis))return unavailable();
    if (this.deps.store.activeRunFor(current.id)) return unavailable();
    let tokenRef = current.secretRefs[APPLICATION_METRICS_ENV];
    if(tokenRef){try{validateApplicationToken(this.deps.secrets.get(tokenRef)??'');}catch{tokenRef=undefined;}}
    try { if(!tokenRef) {
      tokenRef = this.deps.secrets.put(randomBytes(32).toString('base64url'));
      try {
        this.deps.store.updateTarget(current.id, { secretRefs: { ...current.secretRefs, [APPLICATION_METRICS_ENV]: tokenRef } });
      } catch (error) { this.deps.secrets.delete(tokenRef); throw error; }
      this.deps.events.append({ projectId: current.projectId, type: 'publish.target_changed', actor, payload: { targetId: current.id, change: 'values', names: [APPLICATION_METRICS_ENV] } });
    }
    } catch {return unavailable();}
    return { binding: { schema: 1, path: APPLICATION_METRICS_PATH, tokenRef, sourceSha: revision.sha,targetIdentity:monitoringTargetIdentity(current) }, warnings: [] };
  }
  assertPlan(plan: DeploymentPlan, target: DeploymentTarget): void {
    const binding = monitoringBinding(plan);
    if (binding && (monitoringTargetIdentity(target)!==binding.targetIdentity || target.secretRefs[APPLICATION_METRICS_ENV] !== binding.tokenRef || !this.deps.secrets.get(binding.tokenRef))) throw changed();
  }
  /** Only the lock-owning runtime calls this; the callback stages a candidate without any network read. */
  start(bind: (target: DeploymentTarget, input: DeploymentApplication | null) => void): void {
    if (this.stopEvents) return;
    const reconcile = (targetId: string) => {
      try {
        const target = this.target(targetId), release = this.deps.store.liveRelease(targetId);
        if (!release || !release.url) return;
        const latest=this.deps.store.latestRun(targetId,['publish','rollback']);
        const run = latest?.state==='succeeded' && latest.releaseId===release.id ? latest : this.deps.store.run(release.runId);
        const plan = run ? this.deps.store.plan(run.planId) : null;
        if (!run || run.state !== 'succeeded' || run.releaseId !== release.id || !plan || !['publish', 'rollback'].includes(plan.kind)) return;
        const binding = monitoringBinding(plan);
        if (!binding) { bind(target, null); return; }
        this.assertPlan(plan, target);
        const releaseStep = plan.steps.find(step => step.kind === 'release' && object(step.input)
          && (typeof step.input.releaseId === 'string' || object(step.input.payload) && typeof step.input.payload.releaseId === 'string'));
        if (!releaseStep || !object(releaseStep.input)) return;
        const expectedRelease = typeof releaseStep.input.releaseId === 'string' ? releaseStep.input.releaseId
          : object(releaseStep.input.payload) ? releaseStep.input.payload.releaseId : null;
        if (typeof expectedRelease !== 'string' || !expectedRelease) return;
        const resourceId=target.remoteResourceId??null;
        if(target.provider==='do_app'){
          const applied=this.deps.store.steps(run.id).find(step=>step.kind==='release' && object(step.checkpoint) && typeof step.checkpoint.remoteResourceId==='string');
          if(!resourceId || !applied || !object(applied.checkpoint) || applied.checkpoint.remoteResourceId!==resourceId)return;
        }
        const endpoint = validateApplicationEndpoint(new URL(APPLICATION_METRICS_PATH, release.url).href).href;
        bind(target, { endpoint, expectedRelease, tokenRef: binding.tokenRef, sourceSha: binding.sourceSha, releaseId: release.id,targetIdentity:binding.targetIdentity,resourceId });
      } catch { /* Stale, archived, changed, insecure or corrupt deployment metadata cannot grant monitoring. */ }
    };
    this.stopEvents = this.deps.events.subscribe(event => {
      if (event.type === 'publish.run_state_changed' && event.payload.state === 'succeeded' && typeof event.payload.targetId === 'string') reconcile(event.payload.targetId);
    });
    for (const project of this.deps.projects.list()) for (const target of this.deps.store.targetsOf(project.id)) if (target.state !== 'archived') reconcile(target.id);
  }
  close(): void { this.stopEvents?.(); this.stopEvents = null; }
}
