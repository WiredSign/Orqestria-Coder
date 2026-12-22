import { m } from '@orqestria/i18n';
import type { Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { SecretStore } from '../secrets.ts';
import type { ProjectRegistry } from '../projects.ts';
import type { PublishService } from '../publish/service.ts';
import type { WorkItem, WorkItemStore } from '../workItems.ts';
import type { ApplicationObservation } from './deployment.ts';
import type { CollectionResult } from './types.ts';
import type { DeploymentTarget } from '../publish/types.ts';
import { ProjectStatusMonitor } from './monitor.ts';
import { StatusSettings } from './settings.ts';
import { APPLICATION_MARKER, APPLICATION_TASK, applicationTemplate, collectApplication } from './application.ts';

interface ServiceDeps {db:Db;secrets:SecretStore;projects:ProjectRegistry;publish:PublishService;workItems:WorkItemStore;host:(target:DeploymentTarget,signal:AbortSignal)=>Promise<CollectionResult>}
export class ProjectStatusService {
  readonly monitor:ProjectStatusMonitor;
  private readonly settings:StatusSettings;
  private readonly taskRequests = new Map<string,Promise<WorkItem>>();
  private readonly deps:ServiceDeps;
  constructor(deps:ServiceDeps) {
    this.deps=deps;
    this.settings=new StatusSettings(deps.db,deps.secrets,(targetId,projectId)=>{
      // A stale reference must neither keep an archived project running nor prevent runtime startup.
      try { return deps.projects.get(projectId).status!=='archived' && deps.publish.store.targetsOf(projectId).some(target=>target.id===targetId && target.state!=='archived'); }
      catch { return false; }
    });
    this.monitor=new ProjectStatusMonitor({targets:projectId=>{return deps.projects.get(projectId).status==='archived'?[]:deps.publish.store.targetsOf(projectId);},
      configured:target=>target.state==='ready' || deps.publish.store.liveRelease(target.id)!==null || deps.publish.store.latestRun(target.id,['publish','rollback'])!==null,
      connection:target=>this.settings.connection(target),enabled:target=>this.settings.enabled(target),host:deps.host,
      application:(endpoint,token,signal,expectedRelease)=>collectApplication(endpoint,token,signal,{},expectedRelease)});
    deps.publish.monitoring?.setObservationReader(target=>this.applicationObservation(target));
  }
  private applicationObservation(target:DeploymentTarget):ApplicationObservation {
    const view=this.monitor.snapshot(target.projectId).targets.find(item=>item.id===target.id);
    const source=view?.sources.find(item=>item.kind==='application'),binding=this.settings.deployment(target);
    return {configured:view?.application.configured??false,monitoring:view?.monitoring??false,expectedRelease:binding?.expectedRelease??null,sourceSha:binding?.sourceSha??null,
      state:source?.state??'waiting',reason:source?.reason??null,lastSuccessAt:source?.lastSuccessAt??null,
      verified:Boolean(binding && view?.monitoring && source?.state==='ready' && source.lastSuccessAt && source.samples.length)};
  }
  /** Only the lock-owning HTTP runtime starts periodic collection; CLI/MCP instances stay passive. */
  start(){
    this.deps.publish.monitoring?.start((target,input)=>{if(this.settings.bindDeployment(target,input))this.monitor.cancel(target.id);});
    this.monitor.start(()=>this.settings.projects());
  }
  snapshot(projectId:string){return this.monitor.snapshot(projectId);}
  refresh(projectId:string){return this.monitor.refresh(projectId);}
  private target(projectId:string,targetId:string):DeploymentTarget {
    if(this.deps.projects.get(projectId).status==='archived')throw new DomainError('not_found',m.srv_status_not_found());
    const target=this.deps.publish.store.targetsOf(projectId).find(item=>item.id===targetId && item.state!=='archived');
    if(!target)throw new DomainError('not_found',m.srv_status_not_found());return target;
  }
  configure(projectId:string,targetId:string,input:{endpoint:string;token?:string}){
    this.settings.configure(this.target(projectId,targetId),input.endpoint,input.token);this.monitor.cancel(targetId);return this.snapshot(projectId);
  }
  disconnect(projectId:string,targetId:string){this.settings.disconnect(this.target(projectId,targetId));this.monitor.cancel(targetId);return this.snapshot(projectId);}
  async setEnabled(projectId:string,targetId:string,enabled:boolean){
    this.settings.setEnabled(this.target(projectId,targetId),enabled);
    if(!enabled)this.monitor.cancel(targetId);
    return enabled?this.refresh(projectId):this.snapshot(projectId);
  }
  addApplicationTask(projectId:string,actor:string):Promise<WorkItem>{
    const pending=this.taskRequests.get(projectId);if(pending)return pending;
    const request=this.createApplicationTask(projectId,actor).finally(()=>this.taskRequests.delete(projectId));
    this.taskRequests.set(projectId,request);return request;
  }
  private async createApplicationTask(projectId:string,actor:string){
    this.deps.projects.get(projectId);
    const existing=this.deps.workItems.list(projectId).find(item=>!['done','cancelled'].includes(item.state) && item.description.includes(APPLICATION_MARKER));
    if(existing)return existing;
    const template=await applicationTemplate();
    return this.deps.workItems.create({projectId,type:'task',title:m.srv_status_task_title(),
      description:[APPLICATION_TASK,'','Reference Node module (adapt to this project; do not treat this as proof of deployment):','```js',template,'```'].join('\n'),
      acceptance:[m.srv_status_task_acceptance()],priority:'medium',source:'user'},actor);
  }
  resumePower(){this.monitor.resumePower();this.start();}
  close(){this.monitor.close();this.deps.publish.monitoring?.close();}
}
