/** App Platform effects use durable receipts; an uncertain response is never replayed. */
import { randomBytes } from 'node:crypto';
import { mkdir,readFile,rename,writeFile } from 'node:fs/promises';
import { dirname,join } from 'node:path';
import { doBuildRecipe } from '../digitalOcean/build.ts';
import { DO_STEP_OPERATIONS,doIdentity,doPolicyDecision,doSettings } from '../digitalOcean/permissions.ts';
import { createDoSpec,DO_SECRET_PLACEHOLDER,doHash,doUnsupportedEnvironment,quoteDoApp,validDoSelection } from '../digitalOcean/spec.ts';
import type { DoAdapterDeps,DoQuote,DoSelection } from '../digitalOcean/types.ts';
import type { ProjectAnalysis } from '../analysis/types.ts';
import { DoApiError } from '../digitalOcean/client.ts';
import type { Capabilities,ConnectionCheck,DeployAdapter,PlanInput,Presence,StepContext,StepOutcome,VerificationResult } from './contract.ts';
import type { DeploymentRelease,DeploymentStep,DeploymentTarget,ErrorReason,Json,PlanDraft,PlannedStep } from '../types.ts';
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const json=(value:unknown):Json=>JSON.parse(JSON.stringify(value)) as Json;
const DIGEST=/^sha256:[a-f0-9]{64}$/,ID=/^[a-f0-9]{32}$/,PROVIDER_ID=/^[a-zA-Z0-9-]{1,128}$/;
const fail=(reason:ErrorReason):StepOutcome=>({state:'failed',error:{reason},transient:false});
class Rejected extends Error { readonly reason:ErrorReason;constructor(reason:ErrorReason){super();this.reason=reason;} }
type Status='succeeded'|'failed'|'running'|'unknown';
interface Release {releaseId:string;deploymentId:string;appId:string;digest:string;spec:Record<string,Json>;url:string;revision:string}
interface Owned {scope:string;registry?:{name:string;region:string};appId?:string;current?:Release;previous?:Release}
interface Artifact {identity:string;planHash:string;imageId:string;digest?:string;tag:string}
interface Receipt {identity:string;scope:string;operationId:string;step:string;releaseId:string;planHash:string;revision:string;startedAt:string;selection:DoSelection;quote:DoQuote;state:'started'|'succeeded';tag?:string;digest?:string;spec?:Record<string,Json>;appId?:string;deploymentId?:string;url?:string}
const binding=(target:DeploymentTarget)=>doHash({id:target.id,projectId:target.projectId,environment:target.environment,account:doSettings(target).account?.id??null});
const imageTag=(s:DoSelection,id:string)=>`registry.digitalocean.com/${s.registryName}/orqestria:orq-${id}`;
const releaseKeys=new Set(['do.create','do.create_db','do.update','do.update_db','do.update_create_db','do.rollback']);
const createsDatabase=(owned:Owned,selection:DoSelection)=>selection.database.mode==='development'&&(!Array.isArray(owned.current?.spec.databases)||owned.current.spec.databases.length===0);
const releaseKey=(owned:Owned,selection:DoSelection)=>owned.appId&&createsDatabase(owned,selection)?'do.update_create_db':(owned.appId?'do.update':'do.create')+(selection.database.mode!=='none'?'_db':'');
/** Permit documented provider defaults, but never unexpected components, sources, routes or envs. */
function matches(actual:unknown,expected:unknown):boolean {
  if(Array.isArray(expected))return Array.isArray(actual)&&actual.length===expected.length&&expected.every((value,i)=>matches(actual[i],value));
  if(object(expected)){
    if(!object(actual))return false;
    const controlled=['name','region','services','static_sites','databases','workers','jobs','functions','domains','envs','ingress','image','git','github','gitlab','bitbucket','autoscaling','tag','deploy_on_push','run_command','build_command'];
    if(controlled.some(key=>!(key in expected)&&key in actual&&actual[key]!==null&&actual[key]!==''&&!(Array.isArray(actual[key])&&actual[key].length===0)))return false;
    return Object.entries(expected).every(([key,value])=>key==='value'&&expected.type==='SECRET'&&value===DO_SECRET_PLACEHOLDER?typeof actual.value==='string'&&actual.value.length>0:matches(actual[key],value));
  }
  return actual===expected;
}
/** Code rollback retains the owned runtime settings; preparing optional monitoring adds no drift. */
function rollbackConfiguration(spec:Record<string,Json>):Record<string,Json>{
  const comparable=structuredClone(spec);
  if(Array.isArray(comparable.services))for(const component of comparable.services){
    if(!object(component)||!Array.isArray(component.envs))continue;
    component.envs=component.envs.filter(env=>!object(env)||env.key!=='ORQESTRIA_METRICS_TOKEN');
    if(!component.envs.length)delete component.envs;
  }
  return comparable;
}
function publicUrl(app:Record<string,unknown>):string|null {try{const url=new URL(String(app.live_url??app.default_ingress));return url.protocol==='https:'&&url.hostname.endsWith('.ondigitalocean.app')&&!url.username&&!url.password&&!url.port&&!url.search&&!url.hash?url.href:null;}catch{return null;}}
/** Removing or replacing a database through an app PUT is deletion too. This adapter never does it. */
function databaseRetained(previous:Record<string,Json>,next:Record<string,Json>):boolean {
  const old=Array.isArray(previous.databases)?previous.databases:[];if(!old.length)return true;
  const proposed=Array.isArray(next.databases)?next.databases:[];if(old.length!==proposed.length)return false;
  return old.every((entry,index)=>{const wanted=proposed[index];return object(entry)&&object(wanted)&&['name','engine','production'].every(key=>entry[key]===wanted[key])
    &&(entry.production!==true||entry.cluster_name===wanted.cluster_name);});
}
export class DigitalOceanAdapter implements DeployAdapter {
  readonly id='do_app' as const;private readonly deps:DoAdapterDeps;
  constructor(deps:DoAdapterDeps){this.deps=deps;}
  async capabilities():Promise<Capabilities>{return {runtimes:['static','node','php','python','other'],features:{serverProcess:true,persistentDisk:false,workers:false,cron:false,websockets:true},rollback:'code',environments:['test','live'],dns:false,purchase:false};}
  async rollbackCapabilities():Promise<'code'>{return 'code';}
  async validateConnection(target:DeploymentTarget):Promise<ConnectionCheck>{try{await this.account(target);return {ok:true,account:doSettings(target).account!};}catch{return {ok:false,error:{reason:'not_signed_in'}};}}
  /** An app DigitalOcean no longer has is forgotten here too, so the next publish creates a new one. */
  async presence(target:DeploymentTarget):Promise<Presence>{
    try{
      await this.account(target);const owned=await this.owned(target),id=owned.appId??target.remoteResourceId;if(!id)return 'unknown';
      try{await this.app(target,id);return 'present';}catch(error){if(!(error instanceof DoApiError)||error.providerStatus!==404)return 'unknown';}
      const {appId:_app,current:_current,previous:_previous,...rest}=owned;await this.save(this.ownedPath(target),rest);return 'gone';
    }catch{return 'unknown';}
  }
  async inspectTarget(target:DeploymentTarget):Promise<Json>{const owned=await this.owned(target);return {appId:owned.appId??null,release:owned.current?.deploymentId??null,url:owned.current?.url??null};}
  async plan({target,analysis,revision,kind}:PlanInput):Promise<PlanDraft>{
    const draft:PlanDraft={steps:[],resourceDiff:[],dnsDiff:[],cost:[],quoteRefs:[],migrationPlan:null,rollbackPlan:{capability:'code',previousReleaseId:null},downtime:'unknown',warnings:[{code:'do_usage_charges'},{code:'do_code_rollback_only'}],blockers:[]};
    const settings=doSettings(target),selection=settings.selection;
    if(target.provider!=='do_app'||!settings.auth?.grantId||!settings.account?.id||!settings.ready||!settings.policyConfirmed||!validDoSelection(selection)||!settings.quote){draft.blockers.push({code:'do_setup_required'});return draft;}
    if(doUnsupportedEnvironment(analysis)){draft.blockers.push({code:analysis.runtime.value==='static'?'do_build_values_unsupported':'do_environment_required'});return draft;}
    if(analysis.database.value&&selection.database.mode==='none'){draft.blockers.push({code:'do_database_required'});return draft;}
    if(kind!=='publish'&&kind!=='rollback'){draft.blockers.push({code:'plan_kind_unsupported',params:{kind}});return draft;}
    try{
      await this.account(target);const owned=await this.owned(target);
      if(target.remoteResourceId&&target.remoteResourceId!==owned.appId)throw new Rejected('plan_changed');
      if(owned.appId){const app=await this.app(target,owned.appId);if(!owned.current||!matches(app.spec,owned.current.spec))throw new Rejected('plan_changed');}
      if(owned.current&&!databaseRetained(owned.current.spec,createDoSpec({target,analysis,selection})))throw new Rejected('plan_changed');
      const releaseId=randomBytes(16).toString('hex');
      const quote=await quoteDoApp({api:this.deps.api,token:await this.deps.token(target),target:{...target,remoteResourceId:owned.appId??null},analysis,selection:{...selection,createRegistry:selection.createRegistry&&!owned.registry}});
      if(![settings.quote.appMonthlyUsd,settings.quote.registryMonthlyUsd,settings.quote.totalMonthlyUsd].every(value=>Number.isFinite(value)&&value>=0)
        ||quote.appMonthlyUsd>settings.quote.appMonthlyUsd||quote.registryMonthlyUsd>settings.quote.registryMonthlyUsd||quote.totalMonthlyUsd>settings.quote.totalMonthlyUsd){draft.blockers.push({code:'do_cost_changed'});return draft;}
      const base={doIdentity:doIdentity(target),releaseId,analysis:json(analysis),selection:json(selection),quote:json(quote)};
      const add=(key:string,stepKind:PlannedStep['kind'],effect:PlannedStep['effect'],extra:Record<string,Json>={})=>draft.steps.push({key,kind:stepKind,effect,retry:effect==='none'?'safe':'reconcile',abortable:!releaseKeys.has(key),input:{...base,...extra,operations:[...DO_STEP_OPERATIONS[key]!]}});
      if(kind==='rollback'){
        if(!owned.current||!owned.previous){draft.blockers.push({code:'do_previous_release_missing'});return draft;}
        const desired=createDoSpec({target,analysis,selection,digest:owned.current.digest});desired.envs=owned.current.spec.envs??[];
        // The live provider spec was compared with the complete owned spec above. Only the
        // optional token is excluded from this separate desired-configuration comparison.
        if(!matches(rollbackConfiguration(owned.current.spec),rollbackConfiguration(desired))){draft.blockers.push({code:'do_resource_mismatch'});return draft;}
        draft.rollbackPlan.previousReleaseId=owned.previous.deploymentId;
        add('do.rollback','release','remote',{fromReleaseId:owned.current.releaseId,digest:owned.previous.digest,revision:owned.previous.revision});add('do.verify','verify_app','none');
      }else{
        if(!(await this.deps.images.available()))draft.blockers.push({code:'do_docker_required'});
        const recipe=doBuildRecipe(analysis);if(!recipe)draft.blockers.push({code:'do_recipe_required'});
        if(analysis.commitSha!==revision.sha||(analysis.workers.value?.length??0)>0||(analysis.cron.value?.length??0)>0||(analysis.persistentFiles.value?.length??0)>0)draft.blockers.push({code:'do_features_unsupported'});
        add('do.build','build','none',{recipe:json(recipe)});
        if(selection.createRegistry&&!owned.registry){add('do.registry','prepare_resources','paid');draft.resourceDiff.push({action:'create',item:'do_registry',name:selection.registryName,paid:true});}
        add('do.push','push','remote');const key=releaseKey(owned,selection);
        add(key,'release',!owned.appId||createsDatabase(owned,selection)?'paid':'remote');add('do.verify','verify_app','none');draft.rollbackPlan.previousReleaseId=owned.current?.deploymentId??null;
      }
      draft.resourceDiff.push({action:owned.appId?'change':'create',item:'do_app',name:selection.appName,paid:true});
      if(selection.database.mode!=='none')draft.resourceDiff.push({action:createsDatabase(owned,selection)?'create':'change',item:'do_database',name:selection.database.name??'database',paid:selection.database.mode==='development'});
      draft.cost=[{kind:'fixed',item:'do_app',amount:quote.appMonthlyUsd,currency:'USD',period:'month',source:'digitalocean:apps/propose',fetchedAt:quote.checkedAt},{kind:'fixed',item:'do_registry',amount:quote.registryMonthlyUsd,currency:'USD',period:'month',source:'digitalocean:registries/options',fetchedAt:quote.checkedAt},{kind:'usage_based',item:'do_usage'},...(quote.databaseBilledSeparately?[{kind:'billed_elsewhere' as const,item:'do_existing_database'}]:[])];draft.quoteRefs=[quote.specHash];
      for(const op of [...new Set(draft.steps.flatMap(step=>DO_STEP_OPERATIONS[step.key]!))])if(doPolicyDecision(target,[op]).decision==='deny')draft.blockers.push({code:'do_permission_denied',params:{operation:op}});
    }catch(error){draft.blockers.push({code:error instanceof Rejected?'do_resource_mismatch':'do_quote_unavailable'});}
    return draft;
  }
  async applyStep(original:StepContext):Promise<StepOutcome>{
    let started=Boolean(original.step.providerOperationId);const ctx={...original,recordOperation:(id:string)=>{original.recordOperation(id);started=true;}};
    try{
      const input=ctx.step.input,ops=DO_STEP_OPERATIONS[ctx.step.key];
      if(!object(input)||!ops||input.doIdentity!==doIdentity(ctx.target)||JSON.stringify(input.operations)!==JSON.stringify(ops)||!ID.test(String(input.releaseId)))return fail('plan_changed');
      if(doPolicyDecision(ctx.target,ops).decision==='deny')return fail('permission_denied');ctx.authorize?.();ctx.signal.throwIfAborted();const releaseId=String(input.releaseId);
      if(ctx.step.providerOperationId)return await this.collect(ctx,await this.receipt(ctx.target,ctx.step.providerOperationId));
      if(ctx.step.key==='do.build'){
        if(!object(input.recipe))return fail('plan_changed');const tag=imageTag(this.selection(ctx.target),releaseId);
        const built=await this.deps.images.build({source:await ctx.source(),workDir:ctx.workDir,recipe:input.recipe as Record<string,Json>,tag,signal:ctx.signal,recordProcess:ctx.recordProcess});
        if(!DIGEST.test(built.imageId))return fail('build_failed');await this.save(this.artifactPath(ctx.target,releaseId),{identity:doIdentity(ctx.target),planHash:ctx.plan.planHash,imageId:built.imageId,tag});ctx.checkpoint({releaseId,imageId:built.imageId});return {state:'succeeded'};
      }
      if(ctx.step.key==='do.verify'){const result=await this.verifyCurrent(ctx.target,releaseId,ctx.signal);ctx.checkpoint({verifiedBy:'app',checks:json(result.checks)});return result.ok?{state:'succeeded'}:fail('health_check_failed');}
      await this.freshAuthority(ctx);const selection=this.selection(ctx.target),owned=await this.owned(ctx.target);
      if(ctx.step.key==='do.registry'){
        if(!selection.createRegistry||owned.registry)return fail('plan_changed');if((await this.registries(ctx.target,ctx.signal)).some(item=>item.name===selection.registryName))return fail('name_taken');
        const receipt=await this.begin(ctx);ctx.authorize?.();const response=await this.request(ctx.target,'POST','/v2/registries',{name:selection.registryName,region:selection.registryRegion,subscription_tier_slug:selection.registryTier},ctx.signal);
        if(!object(response.registry)||response.registry.name!==selection.registryName||response.registry.region!==selection.registryRegion)return {state:'outcome_unknown'};
        receipt.state='succeeded';await this.save(this.receiptPath(ctx.target,receipt.operationId),receipt);return await this.collect(ctx,receipt);
      }
      if(ctx.step.key==='do.push'){
        await this.checkRegistry(ctx.target,owned,ctx.signal);const artifact=await this.artifact(ctx.target,releaseId,ctx.plan.planHash);if(await this.tagDigest(ctx.target,artifact.tag,ctx.signal))return fail('plan_changed');
        const receipt=await this.begin(ctx,{tag:artifact.tag});const dockerConfig=await this.request(ctx.target,'GET',`/v2/registries/${selection.registryName}/docker-credentials?read_write=true&expiry_seconds=900`,undefined,ctx.signal);
        ctx.authorize?.();await this.deps.images.push({workDir:ctx.workDir,tag:artifact.tag,imageId:artifact.imageId,dockerConfig,signal:ctx.signal,recordProcess:ctx.recordProcess});return await this.collect(ctx,receipt);
      }
      if(releaseKeys.has(ctx.step.key)){
        const rollback=ctx.step.key==='do.rollback';let digest:string,spec:Record<string,Json>;
        if(rollback){if(!owned.current||!owned.previous||owned.current.releaseId!==input.fromReleaseId||owned.previous.digest!==input.digest)return fail('plan_changed');digest=owned.previous.digest;spec=structuredClone(owned.current.spec);this.replaceDigest(spec,digest);}
        else{const artifact=await this.artifact(ctx.target,releaseId,ctx.plan.planHash);digest=artifact.digest??'';if(!DIGEST.test(digest)||await this.tagDigest(ctx.target,artifact.tag,ctx.signal)!==digest)return fail('plan_changed');spec=createDoSpec({target:ctx.target,analysis:input.analysis as unknown as ProjectAnalysis,selection,digest});}
        spec.envs=[{key:'ORQESTRIA_RELEASE_ID',value:releaseId,scope:'RUN_TIME',type:'GENERAL'}];
        if(owned.current){if(!databaseRetained(owned.current.spec,spec))return fail('plan_changed');if(owned.current.spec.databases)spec.databases=structuredClone(owned.current.spec.databases);}
        if(owned.appId){const app=await this.app(ctx.target,owned.appId,ctx.signal);if(!owned.current||!matches(app.spec,owned.current.spec)||!matches((app.active_deployment as Record<string,unknown>|undefined)?.spec,owned.current.spec))return fail('plan_changed');}
        else if((await this.apps(ctx.target,ctx.signal)).some(app=>object(app.spec)&&app.spec.name===selection.appName))return fail('name_taken');
        const expected=rollback?'do.rollback':releaseKey(owned,selection);if(ctx.step.key!==expected)return fail('plan_changed');
        await this.freshAuthority(ctx,digest);
        const outbound=structuredClone(spec);if(!rollback)this.injectSecrets(outbound,ctx);
        const receipt=await this.begin(ctx,{digest,spec,...(owned.appId?{appId:owned.appId}:{})});ctx.authorize?.();
        const response=await this.request(ctx.target,owned.appId?'PUT':'POST',owned.appId?`/v2/apps/${owned.appId}`:'/v2/apps',{spec:outbound},ctx.signal);
        if(!object(response.app)||!PROVIDER_ID.test(String(response.app.id))||!matches(response.app.spec,spec))return {state:'outcome_unknown'};
        receipt.appId=String(response.app.id);await this.save(this.receiptPath(ctx.target,receipt.operationId),receipt);return await this.collect(ctx,receipt);
      }
      return fail('plan_changed');
    }catch(error){if(started)return {state:'outcome_unknown'};return fail(error instanceof Rejected?error.reason:ctx.step.key==='do.build'?'build_failed':'network');}
  }
  async inspectOperation(target:DeploymentTarget,step:DeploymentStep):Promise<Status>{if(!step.providerOperationId)return 'unknown';try{return await this.inspectReceipt(target,await this.receipt(target,step.providerOperationId));}catch{return 'unknown';}}
  async rollback(ctx:StepContext):Promise<StepOutcome>{return this.applyStep(ctx);}
  async verify(target:DeploymentTarget,release:DeploymentRelease):Promise<VerificationResult>{const owned=await this.owned(target);if(!owned.current||owned.current.deploymentId!==release.providerReleaseId)return {ok:false,checks:[{code:'do_owned_deployment',ok:false}]};return this.verifyCurrent(target,owned.current.releaseId);}
  private async freshAuthority(ctx:StepContext,digest?:string):Promise<void>{
    ctx.authorize?.();ctx.signal.throwIfAborted();await this.account(ctx.target,ctx.signal);const input=ctx.step.input as Record<string,Json>,owned=await this.owned(ctx.target);
    const selection=this.selection(ctx.target);await this.checkDatabase(ctx.target,selection,ctx.signal);
    const quote=await quoteDoApp({api:this.deps.api,token:await this.deps.token(ctx.target),target:{...ctx.target,remoteResourceId:owned.appId??null},analysis:input.analysis as unknown as ProjectAnalysis,selection:{...selection,createRegistry:selection.createRegistry&&!owned.registry},...(digest?{digest}:{}),signal:ctx.signal});const approved=input.quote as unknown as DoQuote;
    if(!approved||quote.specHash!==approved.specHash)throw new Rejected('plan_changed');if(quote.appMonthlyUsd>approved.appMonthlyUsd||quote.registryMonthlyUsd>approved.registryMonthlyUsd||quote.totalMonthlyUsd>approved.totalMonthlyUsd)throw new Rejected('price_increased');ctx.authorize?.();
  }
  private async collect(ctx:StepContext,receipt:Receipt):Promise<StepOutcome>{
    if(receipt.planHash!==ctx.plan.planHash||receipt.step!==ctx.step.key)throw new Rejected('plan_changed');const state=await this.inspectReceipt(ctx.target,receipt,ctx.signal);
    if(state==='running')return {state:'waiting_provider',pollAfterMs:3000};if(state==='unknown')return {state:'outcome_unknown'};if(state==='failed')return fail('build_failed');
    const owned=await this.owned(ctx.target);
    if(receipt.step==='do.registry')owned.registry={name:receipt.selection.registryName,region:receipt.selection.registryRegion};
    else if(receipt.step==='do.push'){const artifact=await this.artifact(ctx.target,receipt.releaseId,ctx.plan.planHash);artifact.digest=receipt.digest!;await this.save(this.artifactPath(ctx.target,receipt.releaseId),artifact);}
    else if(releaseKeys.has(receipt.step)){if(owned.current?.releaseId!==receipt.releaseId){if(owned.current)owned.previous=owned.current;owned.current={releaseId:receipt.releaseId,appId:receipt.appId!,deploymentId:receipt.deploymentId!,digest:receipt.digest!,spec:receipt.spec!,url:receipt.url!,revision:receipt.revision};}owned.appId=receipt.appId!;}
    await this.save(this.ownedPath(ctx.target),owned);ctx.checkpoint({releaseId:receipt.releaseId,...(receipt.deploymentId?{deploymentId:receipt.deploymentId}:{}),...(receipt.digest?{digest:receipt.digest}:{})});
    return {state:'succeeded',...(releaseKeys.has(receipt.step)?{release:{providerReleaseId:receipt.deploymentId!,url:receipt.url!},remoteResourceId:receipt.appId!}:{})};
  }
  private async inspectReceipt(target:DeploymentTarget,receipt:Receipt,signal?:AbortSignal):Promise<Status>{
    if(receipt.identity!==doIdentity(target)||receipt.scope!==binding(target))return 'unknown';await this.account(target,signal);
    if(receipt.step==='do.registry'){if(receipt.state!=='succeeded')return 'unknown';const response=await this.request(target,'GET',`/v2/registries/${receipt.selection.registryName}`,undefined,signal);return object(response.registry)&&response.registry.name===receipt.selection.registryName&&response.registry.region===receipt.selection.registryRegion?'succeeded':'unknown';}
    if(receipt.step==='do.push'){const digest=await this.tagDigest(target,receipt.tag!,signal);if(!digest||receipt.digest&&receipt.digest!==digest)return 'unknown';receipt.digest=digest;receipt.state='succeeded';await this.save(this.receiptPath(target,receipt.operationId),receipt);return 'succeeded';}
    if(!releaseKeys.has(receipt.step)||!receipt.spec||!receipt.digest)return 'unknown';let app:Record<string,unknown>;
    if(receipt.appId)app=await this.app(target,receipt.appId,signal);else{const found=(await this.apps(target,signal)).filter(candidate=>matches(candidate.spec,receipt.spec));if(found.length!==1)return 'unknown';app=found[0]!;}
    if(!matches(app.spec,receipt.spec)||!PROVIDER_ID.test(String(app.id)))return 'unknown';const active=object(app.active_deployment)?app.active_deployment:null,pending=object(app.pending_deployment)?app.pending_deployment:null;
    const deployment=[active,pending].find(candidate=>candidate&&matches(candidate.spec,receipt.spec));if(!deployment)return 'unknown';if(receipt.deploymentId&&receipt.deploymentId!==deployment.id)return 'unknown';
    receipt.appId=String(app.id);receipt.deploymentId=String(deployment.id);if(!PROVIDER_ID.test(receipt.deploymentId))return 'unknown';const phase=String(deployment.phase);
    if(['ERROR','CANCELED','SUPERSEDED'].includes(phase))return 'failed';if(phase!=='ACTIVE'){await this.save(this.receiptPath(target,receipt.operationId),receipt);return ['PENDING_BUILD','BUILDING','PENDING_DEPLOY','DEPLOYING','PENDING'].includes(phase)?'running':'unknown';}
    if(active!==deployment)return 'unknown';const url=publicUrl(app);if(!url)return 'unknown';
    // Retain only encrypted provider secrets, never the submitted plaintext. No other provider fields enter our spec.
    this.captureEncryptedSecrets(receipt.spec,app.spec);
    this.captureDatabaseBindings(receipt.spec,app.spec);
    receipt.url=url;receipt.state='succeeded';await this.save(this.receiptPath(target,receipt.operationId),receipt);return 'succeeded';
  }
  private async verifyCurrent(target:DeploymentTarget,releaseId:string,signal?:AbortSignal):Promise<VerificationResult>{
    const checks=[{code:'do_owned_deployment',ok:false},{code:'do_https',ok:false}];try{await this.account(target,signal);const owned=await this.owned(target),current=owned.current;if(!current||current.releaseId!==releaseId)return {ok:false,checks};const app=await this.app(target,current.appId,signal),active=object(app.active_deployment)?app.active_deployment:null;
      checks[0]!.ok=Boolean(active?.id===current.deploymentId&&active.phase==='ACTIVE'&&matches(active.spec,current.spec)&&matches(app.spec,current.spec)&&publicUrl(app)===current.url);
      if(checks[0]!.ok){const response=await(this.deps.fetch??globalThis.fetch)(current.url,{method:'GET',redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(15_000)]):AbortSignal.timeout(15_000)});checks[1]!.ok=response.ok;await response.body?.cancel();}
    }catch{/* Checks contain no provider response or credential. */}return {ok:checks.every(check=>check.ok),checks};
  }
  private async account(target:DeploymentTarget,signal?:AbortSignal):Promise<void>{const response=await this.request(target,'GET','/v2/account',undefined,signal),account=object(response.account)?response.account:null;const team=object(account?.team)?account.team:null;if(!account||account.status!=='active'||String(team?.uuid??account.uuid)!==doSettings(target).account?.id)throw new Rejected('plan_changed');}
  private async checkDatabase(target:DeploymentTarget,selection:DoSelection,signal?:AbortSignal):Promise<void>{
    const db=selection.database;if(db.mode!=='existing')return;const response=await this.request(target,'GET',`/v2/databases/${db.id}`,undefined,signal),actual=object(response.database)?response.database:null;
    if(!actual||actual.id!==db.id||actual.name!==db.name||actual.engine!==(db.engine==='PG'?'pg':'mysql')||actual.status!=='online')throw new Rejected('plan_changed');
  }
  private selection(target:DeploymentTarget):DoSelection{const selection=doSettings(target).selection;if(!validDoSelection(selection))throw new Rejected('plan_changed');return selection;}
  private request(target:DeploymentTarget,method:'GET'|'POST'|'PUT',path:string,body?:unknown,signal?:AbortSignal){return this.deps.token(target).then(token=>this.deps.api.request(token,method,path,body,signal));}
  private async app(target:DeploymentTarget,id:string,signal?:AbortSignal):Promise<Record<string,unknown>>{if(!PROVIDER_ID.test(id))throw new Rejected('plan_changed');const response=await this.request(target,'GET',`/v2/apps/${id}`,undefined,signal);if(!object(response.app))throw new Rejected('plan_changed');return response.app;}
  private apps(target:DeploymentTarget,signal?:AbortSignal):Promise<Record<string,unknown>[]>{return this.pages(target,'/v2/apps','apps',signal);}
  private async registries(target:DeploymentTarget,signal?:AbortSignal):Promise<Record<string,unknown>[]>{const response=await this.request(target,'GET','/v2/registries',undefined,signal);if(!Array.isArray(response.registries)||response.registries.length>100)throw new Rejected('plan_changed');return response.registries.filter(object);}
  private async checkRegistry(target:DeploymentTarget,owned:Owned,signal?:AbortSignal):Promise<void>{const s=this.selection(target);if(s.createRegistry&&owned.registry?.name!==s.registryName)throw new Rejected('plan_changed');const response=await this.request(target,'GET',`/v2/registries/${s.registryName}`,undefined,signal);if(!object(response.registry)||response.registry.name!==s.registryName||response.registry.region!==s.registryRegion)throw new Rejected('plan_changed');const subscription=await this.request(target,'GET','/v2/registries/subscription',undefined,signal);if(!object(subscription.subscription)||!object(subscription.subscription.tier)||subscription.subscription.tier.slug!==s.registryTier)throw new Rejected('plan_changed');}
  private async tagDigest(target:DeploymentTarget,tag:string,signal?:AbortSignal):Promise<string|null>{const s=this.selection(target),prefix=`registry.digitalocean.com/${s.registryName}/orqestria:`;if(!tag.startsWith(prefix)||!/^orq-[a-f0-9]{32}$/.test(tag.slice(prefix.length)))throw new Rejected('plan_changed');let tags:Record<string,unknown>[];try{tags=await this.pages(target,`/v2/registries/${s.registryName}/repositories/orqestria/tags`,'tags',signal);}catch(error){if(object(error)&&error.providerStatus===404)return null;throw error;}const found=tags.filter(item=>item.tag===tag.slice(prefix.length));if(!found.length)return null;if(found.length!==1||!DIGEST.test(String(found[0]!.manifest_digest)))throw new Rejected('plan_changed');return String(found[0]!.manifest_digest);}
  private async pages(target:DeploymentTarget,path:string,key:string,signal?:AbortSignal):Promise<Record<string,unknown>[]>{const result:Record<string,unknown>[]=[];for(let page=1;page<=20;page++){signal?.throwIfAborted();const response=await this.request(target,'GET',`${path}?per_page=100&page=${page}`,undefined,signal);if(!Array.isArray(response[key]))throw new Rejected('plan_changed');const items=response[key] as unknown[];if(items.length>100||!items.every(object))throw new Rejected('plan_changed');result.push(...items);const links=object(response.links)?response.links:null,pages=object(links?.pages)?links.pages:null;if(!pages?.next)return result;}throw new Rejected('plan_changed');}
  private replaceDigest(spec:Record<string,Json>,digest:string):void{const components=Array.isArray(spec.services)?spec.services:spec.static_sites;if(!Array.isArray(components)||components.length!==1||!object(components[0])||!object(components[0].image))throw new Rejected('plan_changed');components[0].image.digest=digest;}
  private injectSecrets(spec:Record<string,Json>,ctx:StepContext):void{if(!Array.isArray(spec.services))return;for(const component of spec.services)if(object(component)&&Array.isArray(component.envs))for(const env of component.envs)if(object(env)&&env.type==='SECRET'&&env.value===DO_SECRET_PLACEHOLDER){let value:string;try{value=ctx.secret(String(env.key));}catch{throw new Rejected('missing_secret');}if(!value)throw new Rejected('missing_secret');env.value=value;}}
  private captureDatabaseBindings(expected:Record<string,Json>,actual:unknown):void{
    if(!Array.isArray(expected.databases)||!object(actual)||!Array.isArray(actual.databases))return;
    for(const [index,db]of expected.databases.entries()){
      const source=actual.databases[index];if(!object(db)||!object(source))continue;
      for(const key of ['cluster_name','db_name','db_user','version'])if(typeof source[key]==='string'&&source[key].length<=255)db[key]=source[key];
    }
  }
  private captureEncryptedSecrets(expected:Record<string,Json>,actual:unknown):void{if(!Array.isArray(expected.services)||!object(actual)||!Array.isArray(actual.services))return;for(const[i,component]of expected.services.entries()){const source=actual.services[i];if(!object(component)||!Array.isArray(component.envs)||!object(source)||!Array.isArray(source.envs))continue;for(const env of component.envs){if(!object(env)||env.type!=='SECRET'||env.value!==DO_SECRET_PLACEHOLDER)continue;const found=source.envs.find(value=>object(value)&&value.key===env.key);if(!object(found)||typeof found.value!=='string'||!/^EV\[/.test(found.value))throw new Rejected('plan_changed');env.value=found.value;}}}
  private async begin(ctx:StepContext,extra:Partial<Receipt>={}):Promise<Receipt>{const input=ctx.step.input as Record<string,Json>,operationId=doHash({runId:ctx.runId,key:ctx.step.key,idempotencyKey:ctx.step.idempotencyKey,attempt:ctx.step.attempt});const receipt:Receipt={identity:doIdentity(ctx.target),scope:binding(ctx.target),operationId,step:ctx.step.key,releaseId:String(input.releaseId),planHash:ctx.plan.planHash,revision:typeof input.revision==='string'?input.revision:ctx.plan.sourceRevision.sha,startedAt:new Date().toISOString(),selection:this.selection(ctx.target),quote:input.quote as unknown as DoQuote,state:'started',...extra};await this.save(this.receiptPath(ctx.target,operationId),receipt);ctx.recordOperation(operationId);return receipt;}
  private async owned(target:DeploymentTarget):Promise<Owned>{const owned=await this.load<Owned>(this.ownedPath(target));if(owned&&owned.scope!==binding(target))throw new Rejected('plan_changed');return owned??{scope:binding(target)};}
  private async artifact(target:DeploymentTarget,id:string,planHash:string):Promise<Artifact>{const artifact=await this.load<Artifact>(this.artifactPath(target,id));if(!artifact||artifact.identity!==doIdentity(target)||artifact.planHash!==planHash)throw new Rejected('plan_changed');return artifact;}
  private async receipt(target:DeploymentTarget,id:string):Promise<Receipt>{if(!/^[a-f0-9]{64}$/.test(id))throw new Rejected('plan_changed');const receipt=await this.load<Receipt>(this.receiptPath(target,id));if(!receipt||receipt.operationId!==id)throw new Rejected('plan_changed');return receipt;}
  private ownedPath(target:DeploymentTarget):string{return join(this.deps.home,'publish','digitalocean',binding(target),'owned.json');}
  private artifactPath(target:DeploymentTarget,id:string):string{if(!ID.test(id))throw new Rejected('plan_changed');return join(this.deps.home,'publish','digitalocean',binding(target),'artifacts',id+'.json');}
  private receiptPath(target:DeploymentTarget,id:string):string{if(!/^[a-f0-9]{64}$/.test(id))throw new Rejected('plan_changed');return join(this.deps.home,'publish','digitalocean',binding(target),'receipts',id+'.json');}
  private async load<T>(path:string):Promise<T|null>{try{const raw=await readFile(path,'utf8');if(raw.length>1024*1024)throw new Rejected('plan_changed');return JSON.parse(raw) as T;}catch(error){if(object(error)&&error.code==='ENOENT')return null;throw error;}}
  private async save(path:string,value:unknown):Promise<void>{await mkdir(dirname(path),{recursive:true,mode:0o700});const temp=path+'.'+randomBytes(8).toString('hex')+'.tmp';await writeFile(temp,JSON.stringify(value),{mode:0o600,flag:'wx'});await rename(temp,path);}
}
