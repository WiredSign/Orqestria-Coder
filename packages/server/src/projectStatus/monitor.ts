import { createHash } from 'node:crypto';
import type { DeploymentTarget } from '../publish/types.ts';
import type { CollectionResult, ProjectStatus, SourceKind, SourceReason, StatusSource, StatusTarget } from './types.ts';
export interface ApplicationConnection { endpoint: string; token: string; expectedRelease?: string }
export interface MonitorDeps {
  targets(projectId: string): DeploymentTarget[];
  connection(target: DeploymentTarget): ApplicationConnection | null;
  host(target: DeploymentTarget, signal: AbortSignal): Promise<CollectionResult>;
  application(endpoint: string, token: string, signal: AbortSignal, expectedRelease?: string): Promise<CollectionResult>;
  now?: () => number;
  enabled?: (target: DeploymentTarget) => boolean;
  configured?: (target: DeploymentTarget) => boolean;
}
const INTERVAL = 60_000;
const RETENTION = 30 * INTERVAL;
const STALE = 90_000;
const MAX_TARGETS = 12;
const MAX_CACHED_TARGETS = 64;
interface SourceCache { view: StatusSource; next: number; failures: number }
interface TargetCache { identity: string; touched: number; sources: SourceCache[] }
const sourceKind = (target: DeploymentTarget): SourceKind => target.provider === 'ssh_docker' ? 'ssh' : target.provider === 'sftp' ? 'sftp' : 'provider';
const source = (kind: SourceKind, configured = true): SourceCache => ({
  view: { kind, state: !configured || kind === 'provider' ? 'unsupported' : 'waiting', reason: !configured ? 'not_configured' : kind === 'provider' ? 'unsupported' : null,
    lastAttemptAt: null, lastSuccessAt: null, samples: [] }, next: 0, failures: 0,
});

/** Bounded collection shared by runtime scheduling and manual refresh. */
export class ProjectStatusMonitor {
  private readonly cache = new Map<string, TargetCache>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly controllers = new Map<string,AbortController>();
  private readonly queue: Array<() => void> = [];
  private active = 0;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly deps: MonitorDeps;
  constructor(deps: MonitorDeps) { this.deps=deps; }
  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private identity(target: DeploymentTarget): string {
    return createHash('sha256').update(JSON.stringify([target.configuration, target.secretRefs, target.remoteResourceId, target.state, target.provider, target.environment, this.deps.connection(target)])).digest('hex');
  }
  private state(target: DeploymentTarget, retain = false): TargetCache {
    const identity = this.identity(target);
    const previous = this.cache.get(target.id);
    if (previous?.identity === identity) return previous;
    const created: TargetCache = { identity, touched: this.now(), sources: [source(sourceKind(target)), source('application', this.deps.connection(target) !== null)] };
    if (retain) {
      for (const [id, entry] of this.cache) if (this.now() - entry.touched > RETENTION && !this.inFlight.has(id)) this.cache.delete(id);
      if (this.cache.size >= MAX_CACHED_TARGETS) {
        const oldest = [...this.cache].filter(([id]) => !this.inFlight.has(id)).sort((a,b) => a[1].touched - b[1].touched)[0];
        if (oldest) this.cache.delete(oldest[0]);
      }
      this.cache.set(target.id, created);
    }
    return created;
  }
  snapshot(projectId: string): ProjectStatus {
    const now = this.now();
    const targets = this.deps.targets(projectId).filter(target => target.state !== 'archived');
    return { projectId, collectedAt: new Date(now).toISOString(), intervalMs: INTERVAL, retentionMs: RETENTION,
      targets: targets.map((target): StatusTarget => {
        const entry = this.state(target);
        const app = this.deps.connection(target);
        return { id: target.id, environment: target.environment, component: target.component, provider: target.provider, destination:destinationOf(target), configured:this.deps.configured?.(target) ?? target.state==='ready', monitoring:this.deps.enabled?.(target) ?? true,
          application: { configured: app !== null, endpoint: app?.endpoint ?? null },
          sources: entry.sources.map(({ view }) => {
            const samples = view.samples.filter(sample => now - Date.parse(sample.at) <= RETENTION).map(sample => ({...sample,readings:sample.readings.map(reading=>({...reading}))}));
            const age = view.lastSuccessAt ? now - Date.parse(view.lastSuccessAt) : 0;
            return { ...view, samples,
              ...(view.state === 'ready' && age > STALE ? {state:'stale' as const} : {}),
            };
          }) };
      }) };
  }
  async refresh(projectId: string): Promise<ProjectStatus> {
    const targets = this.deps.targets(projectId).filter(target => target.state !== 'archived' && (this.deps.enabled?.(target) ?? true)).slice(0, MAX_TARGETS);
    if (!this.stopped) await Promise.all(targets.map(target => {
      const pending = this.inFlight.get(target.id);
      if (pending) return pending;
      if (this.inFlight.size >= MAX_CACHED_TARGETS) return Promise.resolve();
      const run = this.collect(projectId, target).finally(() => this.inFlight.delete(target.id));
      this.inFlight.set(target.id, run);
      return run;
    }));
    return this.snapshot(projectId);
  }
  private async collect(projectId: string, target: DeploymentTarget): Promise<void> {
    await this.acquire();
    try {
      if (this.stopped) return;
      const fresh = this.deps.targets(projectId).find(item=>item.id===target.id && item.state!=='archived');
      if (!fresh || !(this.deps.enabled?.(fresh) ?? true)) return;
      const entry = this.state(fresh, true);
      entry.touched = this.now();
      if (fresh.state !== 'ready') {
        for (const item of entry.sources) { item.view.state='unsupported';item.view.reason='target_not_ready'; }
        return;
      }
      for (const item of entry.sources) {
        if (this.stopped || this.now() < item.next || item.view.kind === 'provider') continue;
        const app = this.deps.connection(fresh);
        if (item.view.kind === 'application' && !app) continue;
        // Recheck identity immediately before each network read and after it resolves.
        const current = () => this.deps.targets(projectId).find(value=>value.id===fresh.id && value.state!=='archived');
        const before = current();
        if (!before || !(this.deps.enabled?.(before) ?? true) || this.identity(before) !== entry.identity) return;
        const controller = new AbortController();this.controllers.set(fresh.id,controller);
        const timeout = setTimeout(()=>controller.abort(), 12_000);timeout.unref();
        item.view.lastAttemptAt = new Date(this.now()).toISOString();
        item.next = this.now() + INTERVAL;
        try {
          const result = item.view.kind === 'application' && app
            ? await this.deps.application(app.endpoint, app.token, controller.signal, app.expectedRelease)
            : await this.deps.host(before, controller.signal);
          const after=current();
          if (this.stopped || controller.signal.aborted || !after || !(this.deps.enabled?.(after) ?? true) || this.identity(after)!==entry.identity) continue;
          item.view.reason = result.reason ?? null;
          item.view.state = result.state;
          if (result.state !== 'ready' || !result.readings.length) {
            if (result.state === 'ready') item.view.state = item.view.lastSuccessAt ? 'stale' : 'waiting';
            continue;
          }
          const measured = result.measuredAt ? Date.parse(result.measuredAt) : this.now();
          if (!Number.isFinite(measured) || measured > this.now()+5_000 || this.now()-measured>RETENTION) throw {reason:'invalid_response'};
          if (item.view.lastSuccessAt && measured <= Date.parse(item.view.lastSuccessAt)) continue;
          item.failures = 0;
          const at=new Date(measured).toISOString();
          item.view.lastSuccessAt = at;
          item.view.samples.push({at,readings:result.readings});
          item.view.samples = item.view.samples.filter(sample=>this.now()-Date.parse(sample.at)<=RETENTION).slice(-30);
        } catch (error) {
          const after=current();
          if (this.stopped || !after || !(this.deps.enabled?.(after) ?? true) || this.identity(after)!==entry.identity) continue;
          const reason=reasonOf(error);
          item.view.reason=reason;
          item.view.state=item.view.lastSuccessAt?'stale':reason==='permission'||reason==='credentials'?'denied':'error';
          item.failures=Math.min(4,item.failures+1);
          item.next=this.now()+Math.min(5*INTERVAL,INTERVAL*2**item.failures);
        } finally { clearTimeout(timeout);this.controllers.delete(fresh.id); }
      }
    } finally { const next=this.queue.shift();if(next)next();else this.active--; }
  }
  private async acquire(): Promise<void> {
    if (this.active>=2) await new Promise<void>(resolve=>this.queue.push(resolve));
    else this.active++;
  }
  resumePower(): void { this.stopped = false; }
  start(projects: () => string[]): void {
    if (this.timer || this.stopped) return;
    const tick = () => { for (const projectId of projects().slice(0,12)) void this.refresh(projectId).catch(()=>undefined); };
    this.timer=setInterval(tick,INTERVAL);this.timer.unref();tick();
  }
  cancel(targetId:string):void {this.controllers.get(targetId)?.abort();}
  close(): void { this.stopped=true;if(this.timer)clearInterval(this.timer);this.timer=null;for(const controller of this.controllers.values())controller.abort(); }
}

function reasonOf(error: unknown): SourceReason {
  if (error && typeof error === 'object') {
    const candidate = 'reason' in error ? error.reason : 'details' in error && error.details && typeof error.details === 'object' && 'reason' in error.details ? error.details.reason : null;
    if (typeof candidate === 'string' && ['permission','credentials','invalid_response','runner_update','subscription'].includes(candidate)) return candidate as SourceReason;
  }
  return 'connection';
}
function destinationOf(target:DeploymentTarget):string|null {
  const config=target.configuration;
  if(config && typeof config==='object' && !Array.isArray(config)){
    const source=config[target.provider==='ssh_docker'?'ssh':'files'];
    if(source && typeof source==='object' && !Array.isArray(source)){
      const connection=source['connection'];
      if(connection && typeof connection==='object' && !Array.isArray(connection) && typeof connection['host']==='string')return connection['host'].slice(0,253);
    }
  }
  return target.remoteResourceId?.slice(0,253)??null;
}
