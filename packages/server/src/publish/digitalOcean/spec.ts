import { createHash } from 'node:crypto';
import { m } from '@orqestria/i18n';
import { DomainError } from '../../errors.ts';
import { canonicalJson } from '../approvals.ts';
import { isObject } from '../service/core.ts';
import type { ProjectAnalysis } from '../analysis/types.ts';
import type { DeploymentTarget,Json } from '../types.ts';
import type { DoApi,DoQuote,DoSelection } from './types.ts';
export interface DoSpecInput {target:DeploymentTarget;analysis:ProjectAnalysis;selection:DoSelection;digest?:string}
export const DO_PROPOSAL_DIGEST='sha256:'+'0'.repeat(64);
export const DO_STATIC_OUTPUT='/usr/share/nginx/html';
export const DO_SECRET_PLACEHOLDER='__ORQESTRIA_RUNTIME_SECRET__';
const METRICS_ENV='ORQESTRIA_METRICS_TOKEN';
const RELEASE_ENV_NAMES=new Set(['ORQESTRIA_RELEASE_ID','ORQESTRIA_RELEASE']);
export function doUnsupportedEnvironment(analysis:ProjectAnalysis):boolean {
  return analysis.envNames.some(env=>env.required&&env.name!==METRICS_ENV&&(analysis.runtime.value==='static'
    ||['derived','platform'].includes(env.class)&&!RELEASE_ENV_NAMES.has(env.name)&&!['APP_URL','PORT','NODE_ENV'].includes(env.name)&&!(analysis.database.value?.envNames??[]).includes(env.name)));
}
export const doHash=(value:unknown):string=>createHash('sha256').update(canonicalJson(value)).digest('hex');
const invalid=()=>new DomainError('validation_error',m.srv_do_invalid());
const slug=(value:unknown,max=63):value is string=>typeof value==='string'&&value.length<=max&&/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(value);
export function validDoSelection(s:unknown):s is DoSelection {
  if(!isObject(s)||typeof s.appName!=='string'||!/^[a-z][a-z0-9-]{0,30}[a-z0-9]$/.test(s.appName)
    ||!slug(s.region)||!slug(s.instanceSize)||!slug(s.registryName)||!slug(s.registryRegion)||!slug(s.registryTier)
    ||typeof s.createRegistry!=='boolean'||!isObject(s.database))return false;
  const db=s.database;
  return db.mode==='none'||db.mode==='development'&&(db.engine===undefined||db.engine==='PG')
    ||db.mode==='existing'&&typeof db.id==='string'&&/^[a-zA-Z0-9-]{1,128}$/.test(db.id)&&slug(db.name)&&['PG','MYSQL'].includes(String(db.engine));
}
/** Provider interpolation keeps database credentials out of the local runtime and image. */
export const DO_DATABASE_ENV:Readonly<Record<string,string>>={DATABASE_URL:'DATABASE_URL',DB_HOST:'HOSTNAME',PGHOST:'HOSTNAME',MYSQL_HOST:'HOSTNAME',
  DB_PORT:'PORT',PGPORT:'PORT',MYSQL_PORT:'PORT',DB_DATABASE:'DATABASE',PGDATABASE:'DATABASE',MYSQL_DATABASE:'DATABASE',
  DB_USERNAME:'USERNAME',DB_USER:'USERNAME',PGUSER:'USERNAME',MYSQL_USER:'USERNAME',DB_PASSWORD:'PASSWORD',PGPASSWORD:'PASSWORD',MYSQL_PASSWORD:'PASSWORD'};
export function createDoSpec({target,analysis,selection:s,digest=DO_PROPOSAL_DIGEST}:DoSpecInput):Record<string,Json>{
  if(!validDoSelection(s)||!/^sha256:[a-f0-9]{64}$/.test(digest))throw invalid();
  const image={registry_type:'DOCR',registry:s.registryName,repository:'orqestria',digest};
  const spec:Record<string,Json>={name:s.appName,region:s.region,ingress:{rules:[{component:{name:'web'},match:{path:{prefix:'/'}}}]}};
  const component:Record<string,Json>={name:'web',image};
  const staticSite=analysis.runtime.value==='static'&&analysis.needsServerProcess.value!==true;
  if(staticSite){component.output_dir=DO_STATIC_OUTPUT;spec.static_sites=[component];}
  else {
    const port=analysis.port.value??8080;if(!Number.isInteger(port)||port<1||port>65535)throw invalid();
    component.instance_size_slug=s.instanceSize;component.instance_count=1;component.http_port=port;
    if(analysis.healthPath.value&&/^\/(?!\/)[a-zA-Z0-9_./-]*$/.test(analysis.healthPath.value))component.health_check={http_path:analysis.healthPath.value};
    spec.services=[component];
  }
  const db=s.database;
  if(db.mode!=='none'){
    if(staticSite||db.mode==='development'&&target.environment!=='test')throw invalid();
    const expected=analysis.database.value?.kind;if(expected&&expected!==(db.mode==='development'||db.engine==='PG'?'postgres':'mysql'))throw invalid();
    spec.databases=[{name:'database',engine:db.mode==='development'?'PG':db.engine!,production:db.mode==='existing',...(db.mode==='existing'?{cluster_name:db.name!}:{})}];
    const configured=analysis.database.value?.envNames;const names=[...new Set(configured?.length?configured:['DATABASE_URL'])];
    if(names.some(name=>!Object.hasOwn(DO_DATABASE_ENV,name)))throw invalid();
    component.envs=names.map(key=>({key,scope:'RUN_TIME',type:'GENERAL',value:'${database.'+DO_DATABASE_ENV[key]+'}'}));
  }else if(analysis.database.value)throw invalid();
  if(!staticSite){
    const existing=Array.isArray(component.envs)?component.envs:[];
    const names=new Set(existing.flatMap(value=>isObject(value)&&typeof value.key==='string'?[value.key]:[]));
    // A prepared single Node process uses the fixed runtime secret even when analysis marks it optional.
    // The proposal and saved receipt retain only this placeholder; applyStep resolves the value.
    if(target.provider==='do_app'&&analysis.runtime.value==='node'&&analysis.needsServerProcess.value===true
      &&Array.isArray(analysis.workers.value)&&analysis.workers.value.length===0&&Object.hasOwn(target.secretRefs,METRICS_ENV)){
      existing.push({key:METRICS_ENV,scope:'RUN_TIME',type:'SECRET',value:DO_SECRET_PLACEHOLDER});names.add(METRICS_ENV);
    }
    // The adapter sets release identity at app scope. Component values must never override it,
    // including saved analyses from before these reserved names were classified as platform.
    for(const env of analysis.envNames.filter(env=>env.required&&!names.has(env.name)&&env.name!==METRICS_ENV&&!RELEASE_ENV_NAMES.has(env.name))){
      if(!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(env.name))throw invalid();
      const platform:Record<string,string>={APP_URL:'${APP_URL}',PORT:String(analysis.port.value??8080),NODE_ENV:'production'};
      if(Object.hasOwn(platform,env.name))existing.push({key:env.name,scope:'RUN_TIME',type:'GENERAL',value:platform[env.name]!});
      else if(['person','generated'].includes(env.class))existing.push({key:env.name,scope:'RUN_TIME',type:'SECRET',value:DO_SECRET_PLACEHOLDER});
      else throw invalid();
    }
    if(existing.length)component.envs=existing;
  }
  return spec;
}
export function extractDoAppMonthly(value:unknown):number{
  if(!isObject(value)||typeof value.app_cost!=='number'||!Number.isFinite(value.app_cost)||value.app_cost<0)throw invalid();
  return value.app_cost;
}
export async function quoteDoApp(input:DoSpecInput&{api:DoApi;token:string;signal?:AbortSignal}):Promise<DoQuote>{
  const spec=createDoSpec(input);
  // Proposal validates configuration and pricing only; the real digest is verified after push.
  const proposal=await input.api.request(input.token,'POST','/v2/apps/propose',{spec,...(input.target.remoteResourceId?{app_id:input.target.remoteResourceId}:{})},input.signal);
  const appMonthlyUsd=extractDoAppMonthly(proposal);if(proposal.app_name_available===false&&!input.target.remoteResourceId)throw invalid();
  const response=await input.api.request(input.token,'GET','/v2/registries/options',undefined,input.signal);
  const options=isObject(response.options)?response.options:null;
  const tier=Array.isArray(options?.subscription_tiers)?options.subscription_tiers.find((value:unknown)=>isObject(value)&&value.slug===input.selection.registryTier):undefined;
  if(!isObject(tier)||typeof tier.monthly_price_in_cents!=='number'||!Number.isSafeInteger(tier.monthly_price_in_cents)||tier.monthly_price_in_cents<0
    ||input.selection.createRegistry&&tier.eligible!==true)throw invalid();
  const registryMonthlyUsd=tier.monthly_price_in_cents/100;
  return {appMonthlyUsd,registryMonthlyUsd,totalMonthlyUsd:appMonthlyUsd+registryMonthlyUsd,databaseBilledSeparately:input.selection.database.mode==='existing',
    checkedAt:new Date().toISOString(),specHash:doHash(createDoSpec({...input,digest:DO_PROPOSAL_DIGEST}))};
}
