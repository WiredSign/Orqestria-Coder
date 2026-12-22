import { describe,expect,it } from 'vitest';
import { createDoSpec,DO_SECRET_PLACEHOLDER,doUnsupportedEnvironment,extractDoAppMonthly,quoteDoApp } from '../../../src/publish/digitalOcean/spec.ts';
import type { ProjectAnalysis } from '../../../src/publish/analysis/types.ts';
import type { DeploymentTarget } from '../../../src/publish/types.ts';
import type { DoApi,DoSelection } from '../../../src/publish/digitalOcean/types.ts';
const field=<T>(value:T|null)=>({value,source:'detected' as const,certainty:'sure' as const,evidence:[]});
const analysis=():ProjectAnalysis=>({commitSha:'a'.repeat(40),runtime:field('node'),runtimeVersion:field(null),framework:field(null),packageManager:field('npm'),root:field('.'),packages:[],build:field(['npm','run','build']),start:field(['npm','start']),port:field(3000),outputDir:field('dist'),needsServerProcess:field(true),workers:field([]),cron:field([]),persistentFiles:field([]),database:field(null),websockets:field(false),envNames:[],healthPath:field('/'),existingConfig:[]});
const target={id:'target',provider:'do_app',environment:'test',remoteResourceId:null,secretRefs:{}} as DeploymentTarget;
const selection:DoSelection={appName:'orq-test',region:'fra',instanceSize:'apps-s-1vcpu-0.5gb',registryName:'orq-registry',registryRegion:'fra1',registryTier:'starter',createRegistry:true,database:{mode:'none'}};
describe('DigitalOcean immutable app specifications and prices',()=>{
  it.each(['platform','person'] as const)('reserves managed release names against current or historical %s env classification',(classification)=>{
    const a=analysis();a.envNames=['ORQESTRIA_RELEASE_ID','ORQESTRIA_RELEASE'].map(name=>({name,required:true,class:classification}));
    expect(doUnsupportedEnvironment(a)).toBe(false);
    const spec=createDoSpec({target:{...target,secretRefs:{ORQESTRIA_RELEASE_ID:'file:user-release',ORQESTRIA_RELEASE:'file:user-alias'}},analysis:a,selection});
    expect(JSON.stringify(spec.services)).not.toContain('ORQESTRIA_RELEASE');
  });
  it.each(['node','static'] as const)('omits an unprepared managed token from historical required env analysis for %s',(runtime)=>{
    const a=analysis();a.runtime=field(runtime);a.needsServerProcess=field(runtime==='node');
    a.envNames=[{name:'ORQESTRIA_METRICS_TOKEN',required:true,class:'person'}];
    expect(doUnsupportedEnvironment(a)).toBe(false);
    expect(JSON.stringify(createDoSpec({target,analysis:a,selection}))).not.toContain('ORQESTRIA_METRICS_TOKEN');
  });
  it.each(['absent','optional','required'] as const)('adds one managed runtime secret placeholder independently of %s env analysis',(mode)=>{
    const configured={...target,secretRefs:{ORQESTRIA_METRICS_TOKEN:'file:private-reference'}},a=analysis();a.envNames=mode==='absent'?[]:[{name:'ORQESTRIA_METRICS_TOKEN',required:mode==='required',class:'person'}];
    const spec=createDoSpec({target:configured,analysis:a,selection});
    expect(spec.services).toEqual([expect.objectContaining({instance_count:1,envs:[{key:'ORQESTRIA_METRICS_TOKEN',scope:'RUN_TIME',type:'SECRET',value:DO_SECRET_PLACEHOLDER}]})]);
    expect(JSON.stringify(spec)).not.toContain('private-reference');
  });
  it.each(['static','php','python','other','no-server','worker','unknown-workers'] as const)('does not automatically inject managed monitoring into an unsupported %s runtime',(kind)=>{
    const a=analysis();
    if(kind==='no-server')a.needsServerProcess=field(false);
    else if(kind==='worker')a.workers=field(['node worker.js']);
    else if(kind==='unknown-workers')a.workers=field(null);
    else {a.runtime=field(kind);if(kind==='static')a.needsServerProcess=field(false);}
    const spec=createDoSpec({target:{...target,secretRefs:{ORQESTRIA_METRICS_TOKEN:'file:private-reference'}},analysis:a,selection});
    expect(JSON.stringify(spec)).not.toContain('ORQESTRIA_METRICS_TOKEN');
  });
  it('pins the registry and exact digest, fixes instance count, and has no mutable source or custom DNS',()=>{
    const spec=createDoSpec({target,analysis:analysis(),selection,digest:'sha256:'+'b'.repeat(64)});
    expect(spec.services).toEqual([expect.objectContaining({http_port:3000,instance_count:1,image:{registry_type:'DOCR',registry:'orq-registry',repository:'orqestria',digest:'sha256:'+'b'.repeat(64)}})]);
    expect(spec).not.toHaveProperty('domains');expect(JSON.stringify(spec)).not.toMatch(/"(?:github|tag|deploy_on_push|autoscaling)"/);
  });
  it('binds database variables on the provider without reading a database password',()=>{
    const a=analysis();a.database=field({kind:'postgres',envNames:['DATABASE_URL','PGHOST']});a.envNames=[{name:'DATABASE_URL',required:true,class:'person'}];
    const spec=createDoSpec({target,analysis:a,selection:{...selection,database:{mode:'existing',id:'db-id',name:'production-cluster',engine:'PG'}}});
    expect(spec.databases).toEqual([{name:'database',engine:'PG',production:true,cluster_name:'production-cluster'}]);
    expect(JSON.stringify(spec)).toContain('${database.DATABASE_URL}');expect(JSON.stringify(spec)).toContain('${database.HOSTNAME}');
    expect(()=>createDoSpec({target:{...target,environment:'live'},analysis:a,selection:{...selection,database:{mode:'development'}}})).toThrow();
  });
  it('exports static image assets from the defined container folder',()=>{
    const a=analysis();a.runtime=field('static');a.needsServerProcess=field(false);const spec=createDoSpec({target,analysis:a,selection});
    expect(spec.static_sites).toEqual([expect.objectContaining({output_dir:'/usr/share/nginx/html'})]);expect(spec.services).toBeUndefined();
  });
  it('derives provider values without asking for secrets and defaults an empty DB mapping to DATABASE_URL',()=>{
    const a=analysis();a.envNames=[{name:'APP_URL',class:'derived',required:true},{name:'PORT',class:'platform',required:true},{name:'NODE_ENV',class:'platform',required:true}];
    const spec=createDoSpec({target,analysis:a,selection});expect(JSON.stringify(spec)).toContain('${APP_URL}');expect(JSON.stringify(spec)).toContain('production');expect(JSON.stringify(spec)).not.toContain('SECRET');
    a.database=field({kind:'postgres',envNames:[]});const db=createDoSpec({target,analysis:a,selection:{...selection,database:{mode:'development'}}});expect(JSON.stringify(db)).toContain('${database.DATABASE_URL}');
    a.envNames=[{name:'CUSTOM_DERIVED',class:'derived',required:true}];expect(()=>createDoSpec({target,analysis:a,selection:{...selection,database:{mode:'development'}}})).toThrow();
  });
  it('refuses missing, negative or fabricated prices instead of displaying a free app',()=>{
    for(const value of [{},{app_cost:-1},{app_cost:'5'},{app_cost:NaN}])expect(()=>extractDoAppMonthly(value)).toThrow();
    expect(extractDoAppMonthly({app_cost:0})).toBe(0);
  });
  it('quotes app and chosen registry separately and never upgrades the registry tier',async()=>{
    const calls:string[]=[];const api:DoApi={request:async<T>(_token:string,method:string,path:string,body?:unknown)=>{calls.push(method+' '+path);return (path==='/v2/apps/propose'?{app_cost:5,spec:(body as {spec:unknown}).spec}:path==='/v2/registries/options'?{options:{subscription_tiers:[{slug:'starter',monthly_price_in_cents:0,eligible:true}]}}:{}) as T;}};
    const quote=await quoteDoApp({api,token:'private',target,analysis:analysis(),selection});expect(quote).toMatchObject({appMonthlyUsd:5,registryMonthlyUsd:0,totalMonthlyUsd:5,databaseBilledSeparately:false});expect(calls).toEqual(['POST /v2/apps/propose','GET /v2/registries/options']);
  });
});
