/** Immutable public setup proposals. Only owner HTTP handlers may apply them. */
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import { transaction } from '../db.ts';
import { canonicalJson } from './approvals.ts';
import type { DeploymentTarget } from './types.ts';
import type { PublishCore } from './service/core.ts';
import { targetChanged } from './service/core.ts';
import { emptyWizard } from './store.ts';
import type { SshSetupAction } from './ssh/setup.ts';
import type { FileSetupAction } from './fileHosting/types.ts';
import type { DoSetupAction } from './digitalOcean/types.ts';

const common = { environment: z.enum(['test','live']), component: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).default('app') };
const host = z.string().min(1).max(253).regex(/^[A-Za-z0-9.:[\]-]+$/);
const port = z.number().int().min(1).max(65535);
const user = z.string().min(1).max(32).regex(/^[A-Za-z0-9_.-]+$/);
const selection = z.object({ appName:z.string().min(2).max(32),region:z.string().min(1).max(63),instanceSize:z.string().min(1).max(63),registryName:z.string().min(1).max(63),registryRegion:z.string().min(1).max(63),registryTier:z.string().min(1).max(63),createRegistry:z.boolean(),database:z.object({mode:z.enum(['none','existing','development']),id:z.string().max(128).optional(),name:z.string().max(63).optional(),engine:z.enum(['PG','MYSQL']).optional()}).strict() }).strict();
export const publishSetupInputSchema = z.discriminatedUnion('provider', [
  z.object({...common,provider:z.literal('vercel'),settings:z.object({projectName:z.string().regex(/^[a-z0-9][a-z0-9-]{0,99}$/)}).strict().optional()}).strict(),
  z.object({...common,provider:z.literal('ssh_docker'),settings:z.object({host,port:port.default(22),username:user}).strict().optional()}).strict(),
  z.object({...common,provider:z.literal('sftp'),settings:z.object({protocol:z.enum(['sftp','ftps','ftp']),host,port,username:z.string().min(1).max(128).regex(/^[A-Za-z0-9_.@-]+$/),auth:z.enum(['password','key'])}).strict().optional()}).strict(),
  z.object({...common,provider:z.literal('do_app'),settings:selection.optional()}).strict(),
]);
export type PublishSetupInput = z.infer<typeof publishSetupInputSchema>;
export interface PublishRequestOwner { type:'conversation'|'work_item'; id:string }
export interface PublishSetupRequestView {
  id:string; projectId:string; agentId:string; owner:PublishRequestOwner; input:PublishSetupInput;
  requestHash:string; status:'pending'|'applying'|'applied'|'rejected'|'expired'|'stale'|'needs_attention';
  createdAt:string; expiresAt:string; reviewUrl:string; continueUrl:string|null; targetId:string|null;
}
interface Saved {id:string;projectId:string;agentId:string;owner:PublishRequestOwner;input:PublishSetupInput;requestHash:string;baseline:string;createdAt:string;expiresAt:string}
export interface PublishSetupRequestDeps {
  core:PublishCore;
  sshAction:(id:string,action:SshSetupAction,actor:string,guard?:()=>void)=>Promise<unknown>;
  fileAction:(id:string,action:FileSetupAction,actor:string,guard?:()=>void)=>Promise<unknown>;
  digitalOceanAction:(id:string,action:DoSetupAction,actor:string,guard?:()=>void)=>Promise<unknown>;
}
const CREATED='publish.setup_requested', CHANGED='publish.setup_request_changed';
const invalid=()=>new DomainError('validation_error',m.srv_publish_agent_invalid());
const changed=()=>new DomainError('conflict',m.srv_publish_agent_request_changed());
const digest=(value:unknown)=>createHash('sha256').update(canonicalJson(value)).digest('hex');
/** Includes credential references without exposing them: replacing a same-name secret invalidates approval. */
export function setupTargetFingerprint(target:DeploymentTarget|null):string { return digest(target); }

export class PublishSetupRequests {
  private readonly d:PublishSetupRequestDeps;
  private readonly applying = new Set<string>();
  constructor(deps:PublishSetupRequestDeps) { this.d=deps; }
  private now():Date { return this.d.core.now(); }
  private target(projectId:string,input:PublishSetupInput):DeploymentTarget|null { return this.d.core.store.targetFor(projectId,input.environment,input.component); }
  private active(projectId:string):void { if(this.d.core.projects.get(projectId).status!=='active')throw new DomainError('forbidden',m.srv_publish_agent_forbidden()); }
  propose(projectId:string,agentId:string,owner:PublishRequestOwner,input:unknown):PublishSetupRequestView {
    this.active(projectId);
    const parsed=publishSetupInputSchema.safeParse(input); if(!parsed.success)throw invalid();
    const data=parsed.data;
    if(!['conversation','work_item'].includes(owner.type)||!owner.id||owner.id.length>200||!agentId)throw invalid();
    if(data.provider==='sftp'&&data.settings&&data.settings.protocol!=='sftp'&&data.settings.auth!=='password')throw invalid();
    const target=this.target(projectId,data);
    if(target&&target.provider!==data.provider)throw changed();
    const baseline=setupTargetFingerprint(target), dedupe=digest([agentId,owner,data,baseline]);
    const previous=this.d.core.events.matching(projectId,CREATED,'dedupe',dedupe).at(-1);
    if(previous){const view=this.get(projectId,String(previous.payload.id));if(view.status==='pending')return view;}
    const createdAt=this.now().toISOString(),expiresAt=new Date(this.now().getTime()+24*60*60*1000).toISOString();
    const base={id:randomUUID(),projectId,agentId,owner:{...owner},input:data,baseline,createdAt,expiresAt};
    const request:Saved={...base,requestHash:digest(base)};
    this.d.core.events.append({projectId,type:CREATED,actor:`agent:${agentId}`,payload:{...request,dedupe},idempotencyKey:`publish-setup:${request.id}`});
    return this.get(projectId,request.id);
  }
  private saved(projectId:string,id:string):Saved {
    this.d.core.projects.get(projectId);
    const event=this.d.core.events.matching(projectId,CREATED,'id',id).at(-1);
    if(!event)throw new DomainError('not_found',m.srv_publish_agent_request_not_found());
    return event.payload as unknown as Saved;
  }
  get(projectId:string,id:string):PublishSetupRequestView {
    const saved=this.saved(projectId,id), transition=this.d.core.events.matching(projectId,CHANGED,'id',id).at(-1);
    let status=(transition?.payload.status??'pending') as PublishSetupRequestView['status'];
    if(status==='pending'&&Date.parse(saved.expiresAt)<=this.now().getTime())status='expired';
    if(status==='pending'&&setupTargetFingerprint(this.target(projectId,saved.input))!==saved.baseline)status='stale';
    if(status==='applying'&&!this.applying.has(id))status='needs_attention';
    // A process interruption after applying began is deliberately not replayed automatically.
    const recoveryTarget=this.target(projectId,saved.input);
    const targetId=typeof transition?.payload.targetId==='string'?transition.payload.targetId:(status==='needs_attention'&&recoveryTarget?.provider===saved.input.provider?recoveryTarget.id:null);
    return {id,projectId,agentId:saved.agentId,owner:saved.owner,input:saved.input,requestHash:saved.requestHash,status,createdAt:saved.createdAt,expiresAt:saved.expiresAt,reviewUrl:`#/publish/requests/${encodeURIComponent(id)}`,targetId,continueUrl:targetId?`#/publish/setup/${saved.input.environment}${saved.input.component==='app'?'':`/${saved.input.component}`}`:null};
  }
  private transition(saved:Saved,status:PublishSetupRequestView['status'],actor:string,targetId:string|null):void {
    this.d.core.events.append({projectId:saved.projectId,type:CHANGED,actor,payload:{id:saved.id,status,targetId,agentId:saved.agentId,owner:saved.owner},idempotencyKey:`publish-setup:${saved.id}:${status}`});
  }
  private owner(actor:string):void { if(actor!=='user')throw new DomainError('forbidden',m.srv_publish_agent_request_owner()); }
  reject(projectId:string,id:string,hash:string,actor:string):PublishSetupRequestView {
    this.owner(actor);this.active(projectId);const saved=this.saved(projectId,id),view=this.get(projectId,id);
    if(saved.requestHash!==hash)throw changed();
    if(view.status==='rejected')return view;
    if(view.status!=='pending')throw changed();
    this.transition(saved,'rejected',actor,null);return this.get(projectId,id);
  }
  async apply(projectId:string,id:string,hash:string,actor:string,options:{allowPlainFtp?:true}={}):Promise<PublishSetupRequestView> {
    this.owner(actor);
    return this.d.core.locks.run(`publish-setup-request:${id}`,async()=>{
      this.active(projectId);const saved=this.saved(projectId,id),view=this.get(projectId,id);
      if(saved.requestHash!==hash)throw changed();
      if(['applied','needs_attention','applying'].includes(view.status))return view;
      if(view.status!=='pending')throw changed();
      const input=saved.input;
      if(input.provider==='sftp'&&input.settings?.protocol==='ftp'&&options.allowPlainFtp!==true)throw new DomainError('validation_error',m.srv_publish_agent_ftp_confirmation());
      let target=this.target(projectId,input);
      this.transition(saved,'applying',actor,target?.id??null);
      this.applying.add(id);
      try {
        if(!target){
          target=transaction(this.d.core.db,()=>{
            if(this.target(projectId,input))throw changed();
            const wizard=emptyWizard();wizard.answers={'hosting.has':'no','hosting.recommend':input.provider};
            const made=this.d.core.store.createTarget({projectId,environment:input.environment,component:input.component,provider:input.provider,state:'draft',wizard});
            targetChanged(this.d.core,made,{change:'created',state:'draft'},actor);return made;
          });
        }
        const targetId=target.id, baseline=setupTargetFingerprint(target);
        const guard=()=>{this.active(projectId);if(setupTargetFingerprint(this.d.core.store.target(targetId))!==baseline||this.d.core.store.activeRunFor(targetId))throw changed();};
        if(input.settings){
          if(input.provider==='ssh_docker')await this.d.sshAction(targetId,{action:'configure',...input.settings},actor,guard);
          else if(input.provider==='sftp')await this.d.fileAction(targetId,{action:'configure',...input.settings,allowPlainFtp:input.settings.protocol==='ftp'},actor,guard);
          else if(input.provider==='do_app')await this.d.digitalOceanAction(targetId,{action:'configure',selection:input.settings},actor,guard);
          else await this.d.core.locks.run(`publish:${targetId}`, async () => {
            guard();
            const current = this.d.core.store.target(targetId)!;
            const projectName = input.settings!.projectName;
            const answers: Record<string, import('./types.ts').Json> = {...current.wizard.answers, 'connect.project': projectName};
            delete answers['review.plan'];
            const oldConfig = current.configuration && typeof current.configuration === 'object' && !Array.isArray(current.configuration) ? current.configuration : {};
            // A broker plan can follow immediately, before the owner revisits the wizard.
            // Keep the executable destination in sync and never retain the previous remote project.
            const updated = this.d.core.store.updateTarget(targetId, {
              configuration: {...oldConfig, projectName},
              ...(oldConfig.projectName !== projectName ? {remoteResourceId: null, state: 'draft' as const} : {}),
              wizard: {...current.wizard, version: current.wizard.version + 1, answers},
            });
            for (const plan of this.d.core.store.plansFor(targetId, ['awaiting_approval', 'approved'])) this.d.core.store.setPlanState(plan.id, 'superseded');
            targetChanged(this.d.core, updated, {change: 'agent_setup'}, actor);
          });
        } else guard();
        this.transition(saved,'applied',actor,targetId);
      } catch(error) {
        this.transition(saved,'needs_attention',actor,target?.id??null);
        // Keep the exact existing wizard as recovery; never automatically repeat a partial application.
        if(error instanceof DomainError)return this.get(projectId,id);
        throw error;
      } finally { this.applying.delete(id); }
      return this.get(projectId,id);
    });
  }
}
