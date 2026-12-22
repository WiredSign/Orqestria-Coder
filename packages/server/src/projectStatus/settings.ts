import type { Db } from '../db.ts';
import type { SecretStore } from '../secrets.ts';
import type { DeploymentTarget } from '../publish/types.ts';
import type { ApplicationConnection } from './monitor.ts';
import { monitoringTargetIdentity, type DeploymentApplication } from './deployment.ts';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import { validateApplicationEndpoint, validateApplicationToken } from './application.ts';
const PREFIX='projectStatus.target.';
interface Saved { projectId:string; enabled:boolean; appRef:string|null; managedRef:string|null; monitoringSet:boolean; applicationPaused:boolean }
export class StatusSettings {
  private readonly db: Db;
  private readonly secrets: SecretStore;
  private readonly available: (targetId:string,projectId:string)=>boolean;
  constructor(db: Db, secrets: SecretStore, available: (targetId:string,projectId:string)=>boolean = ()=>true) { this.db=db;this.secrets=secrets;this.available=available; }
  private saved(target:DeploymentTarget):Saved {
    const row=this.db.prepare('SELECT value FROM settings WHERE key = ?').get(PREFIX+target.id) as {value:string}|undefined;
    const value=row?decode(row.value):null;
    return value?.projectId===target.projectId?value:{projectId:target.projectId,enabled:false,appRef:null,managedRef:null,monitoringSet:false,applicationPaused:false};
  }
  private active():Saved[] {
    return (this.db.prepare('SELECT key,value FROM settings WHERE key LIKE ?').all(PREFIX+'%') as Array<{key:string;value:string}>)
      .map(row=>{const value=decode(row.value);return value && this.available(row.key.slice(PREFIX.length),value.projectId)?value:null;})
      .filter((item):item is Saved=>item!==null && item.enabled);
  }
  private save(target:DeploymentTarget,value:Saved):void {
    this.db.prepare('INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at')
      .run(PREFIX+target.id,JSON.stringify(value),new Date().toISOString());
  }
  enabled(target: DeploymentTarget): boolean { return this.saved(target).enabled; }
  projects(): string[] { return [...new Set(this.active().map(value=>value.projectId))]; }
  connection(target: DeploymentTarget): ApplicationConnection | null {
    const saved=this.saved(target);
    if(saved.appRef===null){
      const managed=this.managed(saved);if(!managed || saved.applicationPaused || managed.targetIdentity!==monitoringTargetIdentity(target) || managed.resourceId!==(target.remoteResourceId??null)
        || target.secretRefs?.ORQESTRIA_METRICS_TOKEN!==managed.tokenRef)return null;
      const token=this.secrets.get(managed.tokenRef);return token?{endpoint:managed.endpoint,token,expectedRelease:managed.expectedRelease}:null;
    }
    const raw=this.secrets.get(saved.appRef);if(!raw)return null;
    try {const value:unknown=JSON.parse(raw);if(value && typeof value==='object' && 'endpoint' in value && typeof value.endpoint==='string' && 'token' in value && typeof value.token==='string')return {endpoint:value.endpoint,token:value.token};}catch{/* A missing/corrupt private setting is not a usable connection. */}
    return null;
  }
  deployment(target:DeploymentTarget):Pick<DeploymentApplication,'expectedRelease'|'sourceSha'>|null {
    const saved=this.saved(target),managed=this.managed(saved);
    return saved.appRef===null && managed && this.connection(target)?{expectedRelease:managed.expectedRelease,sourceSha:managed.sourceSha}:null;
  }
  configure(target: DeploymentTarget, endpoint: string, token?: string): void {
    const normalized=validateApplicationEndpoint(endpoint).href;
    const previous=this.connection(target);
    if (!token && (!previous || previous.endpoint!==normalized)) throw new DomainError('validation_error',m.srv_status_token_required());
    const value=token || previous!.token;validateApplicationToken(value);
    const saved=this.saved(target);const appRef=this.secrets.put(JSON.stringify({endpoint:normalized,token:value}));
    try {this.save(target,{...saved,appRef,managedRef:null,applicationPaused:false,monitoringSet:true});}catch(error){this.secrets.delete(appRef);throw error;}
    this.secrets.delete(saved.appRef);
    this.secrets.delete(saved.managedRef);
  }
  disconnect(target: DeploymentTarget): void {const saved=this.saved(target);this.save(target,{...saved,appRef:null,managedRef:null,applicationPaused:true});this.secrets.delete(saved.appRef);this.secrets.delete(saved.managedRef);}
  setEnabled(target: DeploymentTarget, enabled: boolean): void {
    const saved=this.saved(target);
    if(enabled && !saved.enabled && this.active().length>=12)throw new DomainError('validation_error',m.srv_status_limit());
    this.save(target,{...saved,enabled,monitoringSet:true});
  }
  private managed(saved:Saved):DeploymentApplication|null {
    const raw=this.secrets.get(saved.managedRef);if(!raw)return null;
    try {const value=JSON.parse(raw) as DeploymentApplication;return value && (value.resourceId===null || typeof value.resourceId==='string') && ['endpoint','expectedRelease','tokenRef','sourceSha','releaseId','targetIdentity'].every(key=>typeof value[key as keyof DeploymentApplication]==='string')?value:null;}catch{return null;}
  }
  /** This stores a candidate, never a successful measurement. Explicit owner choices take precedence. */
  bindDeployment(target: DeploymentTarget, input: DeploymentApplication | null): boolean {
    const saved=this.saved(target);
    if(saved.appRef!==null || saved.applicationPaused)return false;
    if(input===null){if(saved.managedRef){this.save(target,{...saved,managedRef:null});this.secrets.delete(saved.managedRef);return true;}return false;}
    if(input.targetIdentity!==monitoringTargetIdentity(target) || input.resourceId!==(target.remoteResourceId??null) || target.secretRefs?.ORQESTRIA_METRICS_TOKEN!==input.tokenRef)return false;
    validateApplicationEndpoint(input.endpoint);validateApplicationToken(this.secrets.get(input.tokenRef)??'');
    if(JSON.stringify(this.managed(saved))===JSON.stringify(input))return false;
    const managedRef=this.secrets.put(JSON.stringify(input));
    const enabled=saved.enabled || (!saved.monitoringSet && this.active().length<12);
    try {this.save(target,{...saved,managedRef,enabled});}catch(error){this.secrets.delete(managedRef);throw error;}
    this.secrets.delete(saved.managedRef);
    return true;
  }
}
function decode(raw:string):Saved|null {
  try{const value:unknown=JSON.parse(raw);if(value && typeof value==='object' && 'projectId' in value && typeof value.projectId==='string' && 'enabled' in value && typeof value.enabled==='boolean' && 'appRef' in value && (value.appRef===null || typeof value.appRef==='string'))return {
    projectId:value.projectId,enabled:value.enabled,appRef:value.appRef,
    managedRef:'managedRef' in value && typeof value.managedRef==='string'?value.managedRef:null,
    monitoringSet:!('monitoringSet' in value) || value.monitoringSet!==false,
    applicationPaused:'applicationPaused' in value && value.applicationPaused===true,
  };}catch{/* Ignore unrelated malformed settings. */}
  return null;
}
