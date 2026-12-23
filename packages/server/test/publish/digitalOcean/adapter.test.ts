import { afterEach,describe,expect,it,vi } from 'vitest';
import { mkdtemp,mkdir,readdir,readFile,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DigitalOceanAdapter } from '../../../src/publish/adapters/digitalOcean.ts';
import { defaultDoPolicy } from '../../../src/publish/digitalOcean/permissions.ts';
import { DoApiError } from '../../../src/publish/digitalOcean/client.ts';
import type { StepContext } from '../../../src/publish/adapters/contract.ts';
import type { ProjectAnalysis } from '../../../src/publish/analysis/types.ts';
import type { DoApi,DoImageBuilder } from '../../../src/publish/digitalOcean/types.ts';
import type { DeploymentPlan,DeploymentStep,DeploymentTarget,Json,PlanDraft,SourceRevision } from '../../../src/publish/types.ts';
import { adapterContract } from '../adapterContract.ts';

const dirs:string[]=[];afterEach(async()=>{await Promise.all(dirs.splice(0).map(path=>rm(path,{recursive:true,force:true})));});
const AT='2026-10-25T10:00:00.000Z',DIGEST='sha256:'+'a'.repeat(64);
const field=<T>(value:T|null)=>({value,source:'detected' as const,certainty:'sure' as const,evidence:[]});
const revision:SourceRevision={sha:'a'.repeat(40),treeHash:'b'.repeat(40),subject:'Ship',date:AT};
const analysis=():ProjectAnalysis=>({commitSha:revision.sha,runtime:field('static'),runtimeVersion:field(null),framework:field(null),packageManager:field(null),root:field('.'),packages:[],build:field(null),start:field(null),port:field(null),outputDir:field('.'),needsServerProcess:field(false),workers:field([]),cron:field([]),persistentFiles:field([]),database:field(null),websockets:field(false),envNames:[],healthPath:field('/'),existingConfig:[]});
function target():DeploymentTarget{return {id:'target',projectId:'project',environment:'test',component:'web',provider:'do_app',state:'ready',remoteResourceId:null,region:'fra',accountRef:null,secretRefs:{},capabilitySnapshot:{},wizard:{version:1,answers:{},history:[],current:null},analysisId:null,createdAt:AT,updatedAt:AT,
  configuration:{digitalOcean:{auth:{ref:'do:private',grantId:'grant'},account:{id:'account',name:'Team'},policy:JSON.parse(JSON.stringify(defaultDoPolicy())),policyConfirmed:true,ready:true,quote:{appMonthlyUsd:5,registryMonthlyUsd:0,totalMonthlyUsd:5,databaseBilledSeparately:false,checkedAt:AT,specHash:'setup-reviewed'},selection:{appName:'orq-test',region:'fra',instanceSize:'apps-s-1vcpu-0.5gb',registryName:'orq-registry',registryRegion:'fra1',registryTier:'starter',createRegistry:true,database:{mode:'none'}}}}};}
async function subject(){
  const home=await mkdtemp(join(tmpdir(),'do-adapter-'));dirs.push(home);const source=join(home,'source');await mkdir(source);await writeFile(join(source,'index.html'),'<h1>site</h1>');
  const calls:Array<{method:string;path:string;body:unknown}>=[];const state={price:5,registry:false,tag:'',digest:DIGEST,app:null as Record<string,unknown>|null,loseCreate:false,losePush:false,failAppRead:false,phase:'ACTIVE',account:'account',databaseName:'selected-cluster'};
  let deployment=0;
  const api:DoApi={request:async<T>(token:string,method:string,path:string,body?:unknown)=>{expect(token).toBe('private-token');calls.push({method,path,body});let answer:unknown;
    if(path==='/v2/account')answer={account:{uuid:'personal-user',team:{uuid:state.account},status:'active',email:'private@example.com'}};
    else if(path==='/v2/apps/propose')answer={app_cost:state.price,app_name_available:true,spec:(body as {spec:unknown}).spec};
    else if(path==='/v2/registries/options')answer={options:{subscription_tiers:[{slug:'starter',monthly_price_in_cents:0,eligible:!state.registry}]}};
    else if(path.startsWith('/v2/registries/orq-registry/repositories/orqestria/tags')){if(!state.tag)throw new DoApiError(404);answer={tags:[{tag:state.tag,manifest_digest:state.digest}],links:{}};}
    else if(path.startsWith('/v2/registries/orq-registry/docker-credentials'))answer={auths:{'registry.digitalocean.com':{auth:'private-registry-auth'}}};
    else if(path==='/v2/registries/subscription')answer={subscription:{tier:{slug:'starter'}}};
    else if(path==='/v2/databases/db-id')answer={database:{id:'db-id',name:state.databaseName,engine:'pg',status:'online'}};
    else if(path==='/v2/registries'&&method==='GET')answer={registries:state.registry?[{name:'orq-registry',region:'fra1'}]:[]};
    else if(path==='/v2/registries'&&method==='POST'){state.registry=true;answer={registry:{name:'orq-registry',region:'fra1'}};}
    else if(path==='/v2/registries/orq-registry'){if(!state.registry)throw Object.assign(new Error('missing'),{status:404});answer={registry:{name:'orq-registry',region:'fra1'}};}
    else if(path.startsWith('/v2/apps?')&&method==='GET')answer={apps:state.app?[state.app]:[],links:{}};
    else if(path==='/v2/apps'&&method==='POST'||path==='/v2/apps/app-1'&&method==='PUT'){
      const spec=structuredClone((body as {spec:Record<string,Json>}).spec);
      for(const component of (spec.services as Array<{envs?:Array<{type:string;value:string}>}>??[]))for(const env of component.envs??[])if(env.type==='SECRET'&&!env.value.startsWith('EV['))env.value='EV[1:encrypted-value]';
      state.app={id:'app-1',spec,live_url:'https://orq-test.ondigitalocean.app',active_deployment:{id:'deployment-'+(++deployment),phase:state.phase,spec},pending_deployment:null};answer={app:state.app};
      if(state.loseCreate)throw new Error('response lost');
    }else if(path==='/v2/apps/app-1'){if(!state.app)throw new DoApiError(404);if(state.failAppRead)throw new DoApiError(undefined,false);answer={app:state.app};}
    else if(path.startsWith('/v2/apps/app-1/deployments/'))answer={deployment:state.app?.active_deployment};
    else throw new Error('unhandled '+method+' '+path);
    return structuredClone(answer) as T;
  }};
  const images:DoImageBuilder={available:async()=>true,build:vi.fn(async()=>({imageId:'sha256:'+'b'.repeat(64)})),push:vi.fn(async input=>{state.tag=input.tag.split(':').at(-1)!;if(state.losePush)throw new Error('push response lost');})};
  const fetch=vi.fn(async()=>new Response('served'));
  return {adapter:new DigitalOceanAdapter({home,api,images,token:async()=> 'private-token',fetch}),home,source,api,images,state,calls,fetch,target:target(),analysis:analysis(),revision};
}
const persisted=new WeakMap<StepContext,DeploymentStep>();
const refresh=(ctx:StepContext):StepContext=>{const next={...ctx,step:Object.freeze(structuredClone(persisted.get(ctx)!))};persisted.set(next,persisted.get(ctx)!);return next;};
function contexts(s:Awaited<ReturnType<typeof subject>>,draft:PlanDraft,run='publish'):StepContext[]{
  const rows:DeploymentStep[]=draft.steps.map((step,position)=>({...step,position,runId:run,state:'running',attempt:1,idempotencyKey:run+':'+step.key,providerOperationId:null,operationAttempt:null,checkpoint:null,error:null,startedAt:AT,finishedAt:null}));
  const plan:DeploymentPlan={...draft,id:run,targetId:s.target.id,kind:run==='rollback'?'rollback':'publish',sourceRevision:revision,artifactHash:revision.treeHash,planHash:'plan-'+run,state:'approved',expiresAt:AT,createdAt:AT};
  return rows.map(row=>{const ctx:StepContext={runId:run,step:Object.freeze(structuredClone(row)),target:s.target,plan,workDir:s.home,source:async()=>s.source,secret:()=>{throw new Error('no app secret');},log:vi.fn(),recordProcess:vi.fn(),signal:new AbortController().signal,authorize:vi.fn(),checkpoint:data=>{row.checkpoint=structuredClone(data);},recordOperation:id=>{row.providerOperationId=id;row.operationAttempt=1;},earlier:key=>structuredClone(rows.find(row=>row.key===key)??null)};persisted.set(ctx,row);return ctx;});
}
async function publish(s:Awaited<ReturnType<typeof subject>>,run='publish'){
  const draft=await s.adapter.plan({...s,kind:'publish'});expect(draft.blockers).toEqual([]);const ctxs=contexts(s,draft,run);for(const ctx of ctxs){const out=await s.adapter.applyStep(ctx);expect(out,ctx.step.key).toMatchObject({state:'succeeded'});if(out.state==='succeeded'&&out.remoteResourceId)s.target.remoteResourceId=out.remoteResourceId;}return ctxs;
}
adapterContract('DigitalOcean adapter contract',subject);
describe('DigitalOcean paid effects and recovery',()=>{
  it('publishes only the approved export, creates exact selected resources and pins digest',async()=>{
    const s=await subject();await publish(s);expect(s.images.build).toHaveBeenCalledWith(expect.objectContaining({source:s.source}));
    const created=s.calls.find(call=>call.path==='/v2/apps'&&call.method==='POST')!;expect(JSON.stringify(created.body)).toContain(DIGEST);expect(JSON.stringify(created.body)).not.toContain('private-token');
    expect(s.calls.some(call=>call.method==='DELETE')).toBe(false);expect(s.fetch).toHaveBeenCalledWith('https://orq-test.ondigitalocean.app/',expect.objectContaining({redirect:'error'}));
  });
  it('stops before any paid mutation when the freshly checked price increases',async()=>{
    const s=await subject(),draft=await s.adapter.plan({...s,kind:'publish'}),ctxs=contexts(s,draft);await s.adapter.applyStep(ctxs[0]!);s.state.price=10;
    expect(await s.adapter.applyStep(ctxs.find(ctx=>ctx.step.key==='do.registry')!)).toMatchObject({state:'failed',error:{reason:'price_increased'}});
    expect(s.calls.filter(call=>call.method==='POST'&&call.path!=='/v2/apps/propose')).toEqual([]);
  });
  it('blocks a newly drafted higher price even when operation permissions allow automatic publication',async()=>{
    const s=await subject();s.state.price=10;const settings=(s.target.configuration as {digitalOcean:{policy:Record<string,string|number>}}).digitalOcean;settings.policy.publish='allow';settings.policy.createResources='allow';
    const draft=await s.adapter.plan({...s,kind:'publish'});expect(draft.blockers).toContainEqual({code:'do_cost_changed'});expect(draft.steps).toEqual([]);
  });
  it('does not send an unsupported static build configuration back to the runtime values form',async()=>{
    const s=await subject();s.analysis.envNames=[{name:'VITE_API_URL',class:'person',required:true}];expect((await s.adapter.plan({...s,kind:'publish'})).blockers).toContainEqual({code:'do_build_values_unsupported'});
  });
  it('reconciles a lost create response with exact owned spec and does not issue another create',async()=>{
    const s=await subject(),draft=await s.adapter.plan({...s,kind:'publish'}),ctxs=contexts(s,draft);for(const ctx of ctxs.slice(0,-2))expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'succeeded'});
    s.state.loseCreate=true;const create=ctxs.at(-2)!;expect(await s.adapter.applyStep(create)).toEqual({state:'outcome_unknown'});expect(create.step.providerOperationId).toBeNull();
    expect(await s.adapter.inspectOperation(s.target,refresh(create).step)).toBe('succeeded');expect(await s.adapter.applyStep(refresh(create))).toMatchObject({state:'succeeded',remoteResourceId:'app-1'});
    expect(s.calls.filter(call=>call.method==='POST'&&call.path==='/v2/apps')).toHaveLength(1);
  });
  it('keeps a post-create lookup failure uncertain when the engine step is an immutable snapshot',async()=>{
    const s=await subject(),draft=await s.adapter.plan({...s,kind:'publish'}),ctxs=contexts(s,draft);for(const ctx of ctxs.slice(0,-2))await s.adapter.applyStep(ctx);
    s.state.failAppRead=true;const create=ctxs.at(-2)!;await expect(s.adapter.applyStep(create)).resolves.toEqual({state:'outcome_unknown'});
    s.state.failAppRead=false;expect(await s.adapter.applyStep(refresh(create))).toMatchObject({state:'succeeded'});expect(s.calls.filter(call=>call.method==='POST'&&call.path==='/v2/apps')).toHaveLength(1);
  });
  it('does not adopt an unrelated app with the same name after an uncertain response',async()=>{
    const s=await subject(),draft=await s.adapter.plan({...s,kind:'publish'}),ctxs=contexts(s,draft);for(const ctx of ctxs.slice(0,-2))await s.adapter.applyStep(ctx);
    s.state.loseCreate=true;const create=ctxs.at(-2)!;await s.adapter.applyStep(create);s.state.app!.spec={name:'orq-test',services:[]};
    expect(await s.adapter.inspectOperation(s.target,refresh(create).step)).toBe('unknown');expect(await s.adapter.applyStep(refresh(create))).toEqual({state:'outcome_unknown'});
    expect(s.calls.filter(call=>call.method==='POST'&&call.path==='/v2/apps')).toHaveLength(1);
  });
  it('binds current account and policy before every effect',async()=>{
    const s=await subject(),draft=await s.adapter.plan({...s,kind:'publish'}),ctxs=contexts(s,draft);s.state.account='another';
    expect(await s.adapter.applyStep(ctxs.find(ctx=>ctx.step.key==='do.registry')!)).toMatchObject({state:'failed',error:{reason:'plan_changed'}});
    expect(s.calls.filter(call=>call.method==='POST'&&call.path==='/v2/registries')).toHaveLength(0);
  });
  it('reconciles a lost image push by its unique operation tag without another upload',async()=>{
    const s=await subject(),draft=await s.adapter.plan({...s,kind:'publish'}),ctxs=contexts(s,draft);for(const ctx of ctxs.slice(0,2))await s.adapter.applyStep(ctx);
    s.state.losePush=true;const push=ctxs.find(ctx=>ctx.step.key==='do.push')!;expect(await s.adapter.applyStep(push)).toEqual({state:'outcome_unknown'});
    expect(await s.adapter.inspectOperation(s.target,refresh(push).step)).toBe('succeeded');expect(await s.adapter.applyStep(refresh(push))).toMatchObject({state:'succeeded'});expect(s.images.push).toHaveBeenCalledTimes(1);
  });
  it('reports a deployment failure and polls without starting a second deployment',async()=>{
    const s=await subject(),draft=await s.adapter.plan({...s,kind:'publish'}),ctxs=contexts(s,draft);for(const ctx of ctxs.slice(0,-2))await s.adapter.applyStep(ctx);
    s.state.phase='BUILDING';const create=ctxs.at(-2)!;expect(await s.adapter.applyStep(create)).toEqual({state:'waiting_provider',pollAfterMs:3000});expect(await s.adapter.inspectOperation(s.target,refresh(create).step)).toBe('running');
    (s.state.app!.active_deployment as Record<string,unknown>).phase='ERROR';expect(await s.adapter.inspectOperation(s.target,refresh(create).step)).toBe('failed');expect(await s.adapter.applyStep(refresh(create))).toMatchObject({state:'failed'});
    expect(s.calls.filter(call=>call.method==='POST'&&call.path==='/v2/apps')).toHaveLength(1);
  });
  it('requires owned active digest even if HTTPS answers successfully',async()=>{
    const s=await subject();const ctxs=await publish(s);(s.state.app!.active_deployment as Record<string,unknown>).id='outside-deployment';
    s.fetch.mockClear();expect(await s.adapter.applyStep(ctxs.at(-1)!)).toMatchObject({state:'failed',error:{reason:'health_check_failed'}});expect(s.fetch).not.toHaveBeenCalled();
  });
  it('rolls code back to the previous immutable digest without deleting resources',async()=>{
    const s=await subject();await publish(s);s.state.digest='sha256:'+'c'.repeat(64);await publish(s,'second');
    const draft=await s.adapter.plan({...s,kind:'rollback'});expect(draft.blockers).toEqual([]);for(const ctx of contexts(s,draft,'rollback'))expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'succeeded'});
    const spec=s.state.app!.spec as {static_sites:Array<{image:{digest:string}}>};expect(spec.static_sites[0]!.image.digest).toBe(DIGEST);expect(s.calls.some(call=>call.method==='DELETE')).toBe(false);
    expect(s.calls.filter(call=>call.method==='POST'&&call.path==='/v2/apps')).toHaveLength(1);
  });
  it.each([false,true])('rolls back an existing Node app when monitoring was only prepared or already deployed (deployed: %s)',async(deployed)=>{
    const s=await subject();s.analysis.runtime=field('node');s.analysis.needsServerProcess=field(true);s.analysis.packageManager=field('npm');s.analysis.start=field(['npm','start']);
    await publish(s);
    if(deployed)s.target.secretRefs={ORQESTRIA_METRICS_TOKEN:'file:managed-metrics'};
    s.state.digest='sha256:'+'c'.repeat(64);
    const next=await s.adapter.plan({...s,kind:'publish'});expect(next.blockers).toEqual([]);
    for(const ctx of contexts(s,next,'second')){ctx.secret=()=> 'private-metrics';expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'succeeded'});}
    if(!deployed)s.target.secretRefs={ORQESTRIA_METRICS_TOKEN:'file:managed-metrics'};
    const before=structuredClone((s.state.app!.spec as {services:Array<{envs?:unknown[]}>}).services[0]!.envs);
    const rollback=await s.adapter.plan({...s,kind:'rollback'});expect(rollback.blockers).toEqual([]);
    // A code rollback reuses provider-encrypted settings and never resolves the newly prepared token.
    for(const ctx of contexts(s,rollback,'rollback'))expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'succeeded'});
    const spec=s.state.app!.spec as {services:Array<{image:{digest:string};envs?:unknown[]}>};
    expect(spec.services[0]!.image.digest).toBe(DIGEST);expect(spec.services[0]!.envs).toEqual(before);
    expect(JSON.stringify(s.calls.filter(call=>call.method==='PUT').at(-1)?.body)).not.toContain('private-metrics');
  });
  it.each(['analysis-env','provider-env','provider-metrics','instance-size'] as const)('does not ignore unrelated %s drift when monitoring was prepared before rollback',async(drift)=>{
    const s=await subject();s.analysis.runtime=field('node');s.analysis.needsServerProcess=field(true);s.analysis.packageManager=field('npm');s.analysis.start=field(['npm','start']);
    await publish(s);s.state.digest='sha256:'+'c'.repeat(64);await publish(s,'second');
    s.target.secretRefs={ORQESTRIA_METRICS_TOKEN:'file:managed-metrics'};
    if(drift==='analysis-env')s.analysis.envNames=[{name:'APP_PASSWORD',class:'person',required:true}];
    else if(drift==='provider-env'||drift==='provider-metrics')(s.state.app!.spec as {services:Array<{envs:unknown[]}>}).services[0]!.envs=[{key:drift==='provider-metrics'?'ORQESTRIA_METRICS_TOKEN':'UNEXPECTED_VALUE',scope:'RUN_TIME',type:'GENERAL',value:'outside'}];
    else (s.target.configuration as {digitalOcean:{selection:{instanceSize:string}}}).digitalOcean.selection.instanceSize='apps-s-1vcpu-1gb';
    const rollback=await s.adapter.plan({...s,kind:'rollback'});expect(rollback.blockers).toContainEqual({code:'do_resource_mismatch'});expect(rollback.steps).toEqual([]);
  });
  it('checks the selected database ID and rejects a changed cluster before mutation',async()=>{
    const s=await subject();s.analysis.runtime=field('node');s.analysis.needsServerProcess=field(true);s.analysis.packageManager=field('npm');s.analysis.start=field(['npm','start']);s.analysis.database=field({kind:'postgres',envNames:['DATABASE_URL']});
    const settings=(s.target.configuration as {digitalOcean:{selection:{database:unknown}}}).digitalOcean;settings.selection.database={mode:'existing',id:'db-id',name:'selected-cluster',engine:'PG'};
    const draft=await s.adapter.plan({...s,kind:'publish'}),ctxs=contexts(s,draft);expect(draft.blockers).toEqual([]);s.state.databaseName='replaced-cluster';
    expect(await s.adapter.applyStep(ctxs.find(ctx=>ctx.step.key==='do.registry')!)).toMatchObject({state:'failed',error:{reason:'plan_changed'}});
    expect(s.calls.filter(call=>call.method==='POST'&&call.path!=='/v2/apps/propose')).toHaveLength(0);
  });
  it('requires resource-creation permission when adding a development database to an owned app',async()=>{
    const s=await subject();s.analysis.runtime=field('node');s.analysis.needsServerProcess=field(true);s.analysis.packageManager=field('npm');s.analysis.start=field(['npm','start']);await publish(s);
    const settings=(s.target.configuration as {digitalOcean:{selection:{database:unknown};policy:Record<string,string|number>}}).digitalOcean;
    settings.selection.database={mode:'development'};s.analysis.database=field({kind:'postgres',envNames:['DATABASE_URL']});settings.policy.publish='allow';settings.policy.databaseChanges='allow';settings.policy.createResources='deny';
    const draft=await s.adapter.plan({...s,kind:'publish'});expect(draft.blockers).toContainEqual({code:'do_permission_denied',params:{operation:'do.create_resources'}});
    const update=contexts(s,draft,'add-db').find(ctx=>ctx.step.kind==='release')!;expect(update.step).toMatchObject({key:'do.update_create_db',effect:'paid',input:{operations:['do.publish','do.database_changes','do.create_resources']}});
    expect(draft.resourceDiff).toContainEqual({action:'create',item:'do_database',name:'database',paid:true});expect(await s.adapter.applyStep(update)).toMatchObject({state:'failed',error:{reason:'permission_denied'}});expect(s.calls.filter(call=>call.method==='PUT')).toHaveLength(0);
  });
  it('attaches an existing database without requesting resource creation on an owned app',async()=>{
    const s=await subject();s.analysis.runtime=field('node');s.analysis.needsServerProcess=field(true);s.analysis.packageManager=field('npm');s.analysis.start=field(['npm','start']);await publish(s);
    const settings=(s.target.configuration as {digitalOcean:{selection:{database:unknown};policy:Record<string,string|number>}}).digitalOcean;
    settings.selection.database={mode:'existing',id:'db-id',name:'selected-cluster',engine:'PG'};s.analysis.database=field({kind:'postgres',envNames:['DATABASE_URL']});settings.policy.publish='allow';settings.policy.databaseChanges='allow';settings.policy.createResources='deny';
    const ctxs=await publish(s,'attach-db'),update=ctxs.find(ctx=>ctx.step.kind==='release')!;expect(update.step).toMatchObject({key:'do.update_db',effect:'remote',input:{operations:['do.publish','do.database_changes']}});
    expect(s.calls.filter(call=>call.method==='PUT')).toHaveLength(1);expect(s.calls.filter(call=>call.method==='POST'&&call.path==='/v2/registries')).toHaveLength(1);
  });
  it('rejects disguising new development-database creation as a database-only app update',async()=>{
    const s=await subject();s.analysis.runtime=field('node');s.analysis.needsServerProcess=field(true);s.analysis.packageManager=field('npm');s.analysis.start=field(['npm','start']);await publish(s);
    const settings=(s.target.configuration as {digitalOcean:{selection:{database:unknown};policy:Record<string,string|number>}}).digitalOcean;
    settings.selection.database={mode:'development'};s.analysis.database=field({kind:'postgres',envNames:['DATABASE_URL']});settings.policy.publish='allow';settings.policy.databaseChanges='allow';settings.policy.createResources='allow';
    const draft=await s.adapter.plan({...s,kind:'publish'});expect(draft.blockers).toEqual([]);const ctxs=contexts(s,draft,'add-db');for(const ctx of ctxs.slice(0,-2))expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'succeeded'});
    const update=ctxs.at(-2)!,input=update.step.input as Record<string,Json>,disguised={...update,step:Object.freeze({...update.step,key:'do.update_db',input:{...input,operations:['do.publish','do.database_changes']}})};
    expect(await s.adapter.applyStep(disguised)).toMatchObject({state:'failed',error:{reason:'plan_changed'}});expect(s.calls.filter(call=>call.method==='PUT')).toHaveLength(0);
    expect(await s.adapter.applyStep(update)).toMatchObject({state:'succeeded'});expect(s.calls.filter(call=>call.method==='PUT')).toHaveLength(1);
  });
  it.each(['development','existing'] as const)('blocks removal or replacement of an owned %s database even with automatic publish permission',async(mode)=>{
    const s=await subject();s.analysis.runtime=field('node');s.analysis.needsServerProcess=field(true);s.analysis.packageManager=field('npm');s.analysis.start=field(['npm','start']);s.analysis.database=field({kind:'postgres',envNames:['DATABASE_URL']});
    const settings=(s.target.configuration as {digitalOcean:{selection:{database:unknown};policy:Record<string,string|number>}}).digitalOcean;
    settings.selection.database=mode==='development'?{mode}:{mode,id:'db-id',name:'selected-cluster',engine:'PG'};await publish(s);
    settings.policy.publish='allow';settings.policy.databaseChanges='deny';
    if(mode==='development'){settings.selection.database={mode:'none'};s.analysis.database=field(null);}else settings.selection.database={mode:'existing',id:'other-db',name:'different-cluster',engine:'PG'};
    const draft=await s.adapter.plan({...s,kind:'publish'});expect(draft.blockers).toContainEqual({code:'do_resource_mismatch'});expect(draft.steps).toEqual([]);
    expect(s.calls.filter(call=>call.method==='PUT')).toHaveLength(0);
  });
  it('sends runtime secrets only to encrypted provider settings and keeps plans, receipts and images clean',async()=>{
    const s=await subject();s.analysis.runtime=field('node');s.analysis.needsServerProcess=field(true);s.analysis.packageManager=field('npm');s.analysis.start=field(['npm','start']);s.analysis.envNames=[{name:'SESSION_SECRET',required:true,class:'person'}];
    const draft=await s.adapter.plan({...s,kind:'publish'});expect(draft.blockers).toEqual([]);const ctxs=contexts(s,draft);for(const ctx of ctxs){ctx.secret=()=> 'secret-known-only-at-runtime';expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'succeeded'});}
    const sent=s.calls.find(call=>call.method==='POST'&&call.path==='/v2/apps')!;expect(JSON.stringify(sent.body)).toContain('secret-known-only-at-runtime');
    expect(JSON.stringify(draft)).not.toContain('secret-known-only-at-runtime');expect(JSON.stringify(vi.mocked(s.images.build).mock.calls)).not.toContain('secret-known-only-at-runtime');
    const contents:string[]=[];const visit=async(path:string):Promise<void>=>{for(const entry of await readdir(path,{withFileTypes:true})){const full=join(path,entry.name);if(entry.isDirectory())await visit(full);else contents.push(await readFile(full,'utf8'));}};await visit(join(s.home,'publish'));
    expect(contents.join('\n')).not.toContain('secret-known-only-at-runtime');expect(contents.join('\n')).not.toContain('private-token');expect(contents.join('\n')).toContain('EV[1:encrypted-value]');
  });
  it.each(['platform','person'] as const)('injects managed metrics and reserves release identity against %s env collisions without leaking secrets',async(classification)=>{
    const s=await subject();s.analysis.runtime=field('node');s.analysis.needsServerProcess=field(true);s.analysis.packageManager=field('npm');s.analysis.start=field(['npm','start']);
    s.analysis.envNames=['ORQESTRIA_RELEASE_ID','ORQESTRIA_RELEASE'].map(name=>({name,required:true,class:classification}));
    s.target.secretRefs={ORQESTRIA_METRICS_TOKEN:'file:managed-metrics',ORQESTRIA_RELEASE_ID:'file:user-release',ORQESTRIA_RELEASE:'file:user-alias'};
    const draft=await s.adapter.plan({...s,kind:'publish'});expect(draft.blockers).toEqual([]);
    const ctxs=contexts(s,draft);for(const ctx of ctxs){ctx.secret=vi.fn(name=>{expect(name).toBe('ORQESTRIA_METRICS_TOKEN');return 'runtime-only-metrics-value';});expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'succeeded'});}
    const created=s.calls.find(call=>call.method==='POST'&&call.path==='/v2/apps')!;
    const spec=(created.body as {spec:{services:Array<{envs:Array<unknown>}>;envs:Array<unknown>}}).spec;
    expect(spec.services[0]!.envs).toContainEqual({key:'ORQESTRIA_METRICS_TOKEN',scope:'RUN_TIME',type:'SECRET',value:'runtime-only-metrics-value'});
    expect(JSON.stringify(spec.services)).not.toContain('ORQESTRIA_RELEASE');
    const release=ctxs.find(ctx=>ctx.step.kind==='release')!.step.input as Record<string,Json>;
    expect(spec.envs).toContainEqual({key:'ORQESTRIA_RELEASE_ID',scope:'RUN_TIME',type:'GENERAL',value:release.releaseId});
    expect(JSON.stringify(s.calls.filter(call=>call.path==='/v2/apps/propose'))).not.toContain('runtime-only-metrics-value');
    expect(JSON.stringify(draft)).not.toContain('runtime-only-metrics-value');expect(JSON.stringify(vi.mocked(s.images.build).mock.calls)).not.toContain('runtime-only-metrics-value');
    const contents:string[]=[];const visit=async(path:string):Promise<void>=>{for(const entry of await readdir(path,{withFileTypes:true})){const full=join(path,entry.name);if(entry.isDirectory())await visit(full);else contents.push(await readFile(full,'utf8'));}};await visit(join(s.home,'publish'));
    expect(contents.join('\n')).not.toContain('runtime-only-metrics-value');expect(contents.join('\n')).toContain('EV[1:encrypted-value]');
  });
  it('rechecks authority at the last boundary before creating a paid resource',async()=>{
    const s=await subject(),draft=await s.adapter.plan({...s,kind:'publish'}),ctxs=contexts(s,draft);const registry=ctxs.find(ctx=>ctx.step.key==='do.registry')!;
    registry.authorize=()=>{if(s.calls.at(-1)?.path==='/v2/registries'&&s.calls.at(-1)?.method==='GET')throw new Error('approval revoked');};
    expect(await s.adapter.applyStep(registry)).toEqual({state:'outcome_unknown'});expect(s.calls.filter(call=>call.method==='POST'&&call.path==='/v2/registries')).toHaveLength(0);
  });
});

describe('an app deleted at DigitalOcean',()=>{
  it('is reported gone, and the target can be published again',async()=>{
    const s=await subject();await publish(s);
    expect(await s.adapter.presence(s.target)).toBe('present');
    s.state.failAppRead=true;expect(await s.adapter.presence(s.target)).toBe('unknown');s.state.failAppRead=false;
    s.state.app=null;s.state.account='another';expect(await s.adapter.presence(s.target)).toBe('unknown');s.state.account='account';
    expect(await s.adapter.presence(s.target)).toBe('gone');s.target.remoteResourceId=null;
    expect((await s.adapter.plan({...s,kind:'publish'})).blockers).toEqual([]);
  });
});
