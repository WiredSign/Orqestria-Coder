import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { openDatabase } from '../src/db.ts';
import { EventStore } from '../src/events.ts';
import { git } from '../src/git.ts';
import { PublishEngine } from '../src/publish/engine.ts';
import { PublishStore } from '../src/publish/store.ts';
import { RunLogs } from '../src/publish/logs.ts';
import { defaultSshPolicy, sshIdentityOf } from '../src/publish/ssh/permissions.ts';
import { sshPrincipal } from '../src/publish/ssh/connection.ts';
import { detectProduction } from '../src/publish/analysis/detect.ts';
import type { Json } from '../src/publish/types.ts';
import { resolveRevision } from '../src/publish/source.ts';
import { DeploymentMonitoring, APPLICATION_METRICS_ENV, monitoringBinding } from '../src/projectStatus/deployment.ts';
import { applicationTemplate } from '../src/projectStatus/application.ts';
import { ProjectStatusMonitor } from '../src/projectStatus/monitor.ts';
import { StatusSettings } from '../src/projectStatus/settings.ts';
import { FakeAdapter } from './publish/fakeAdapter.ts';

async function setup(integrated=true,start="node server.mjs"){
  // Only this new in-memory database is closed. The synthetic repository and logs are retained.
  const dir=resolve('.scratch/project-status-engine',randomUUID()),repo=join(dir,'repo');mkdirSync(repo,{recursive:true});
  writeFileSync(join(repo,'package.json'),JSON.stringify({type:'module',scripts:{start},dependencies:{express:'fixture'}}));
  writeFileSync(join(repo,'server.mjs'),integrated?"import {createServer} from 'node:http'; import { createMetrics } from './orqestria-metrics.mjs'; const metrics=createMetrics(); createServer((req,res)=>{if(metrics.handleMetrics(req,res))return;res.end('ok');});":"import {createServer} from 'node:http';createServer((req,res)=>res.end('ok'));");
  if(integrated)writeFileSync(join(repo,'orqestria-metrics.mjs'),await applicationTemplate());
  await git(repo,['init','-q','-b','main']);await git(repo,['add','.']);await git(repo,['-c','user.name=fixture','-c','user.email=fixture@localhost','-c','commit.gpgsign=false','commit','-qm','synthetic fixture']);
  const db=openDatabase(':memory:'),events=new EventStore(db),store=new PublishStore(db),projectId=randomUUID();
  db.prepare('INSERT INTO projects (id,name,repo_path,default_branch,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(projectId,'Synthetic monitoring',repo,'main',new Date().toISOString(),new Date().toISOString());
  let target=store.createTarget({projectId,environment:'test',component:'app',provider:'ssh_docker',state:'ready'});
  const policy=defaultSshPolicy();policy.operations['app.publish']='allow';policy.operations['app.rollback']='allow';
  const connection={host:'app.example.com',port:22,username:sshPrincipal(target.id),fingerprint:`SHA256:${'A'.repeat(43)}`,keyRef:'fixture-key',targetId:target.id};
  target=store.updateTarget(target.id,{configuration:{ssh:{connection,policy:JSON.parse(JSON.stringify(policy)) as Json,policyConfirmed:true}}});
  const identity=JSON.parse(JSON.stringify(sshIdentityOf(target,connection,policy))) as Json;
  const fake=new FakeAdapter('ssh_docker');fake.planSteps=[
    {key:'ssh.inspect',kind:'preflight',effect:'none',retry:'safe',abortable:true,input:{operation:'server.inspect',operations:['server.inspect'],sshIdentity:identity,payload:{}}},
    {key:'ssh.release',kind:'release',effect:'remote',retry:'safe',abortable:true,input:{operation:'app.publish',operations:['app.publish'],sshIdentity:identity,payload:{releaseId:'fixture-release'}}},
    {key:'ssh.verify',kind:'verify_app',effect:'none',retry:'safe',abortable:true,input:{operation:'app.verify',operations:['server.inspect'],sshIdentity:identity,payload:{releaseId:'fixture-release'}}},
  ];
  const values=new Map<string,string>();let next=0;
  const secrets={get:(ref:string)=>values.get(ref)??null,put:(value:string)=>{const ref=`fixture-${++next}`;values.set(ref,value);return ref;},delete:(ref:string)=>values.delete(ref)};
  const projects={get:()=>({id:projectId,status:'active',repoPath:repo,defaultBranch:'main'}),list:()=>[{id:projectId}]};
  const analysis=detectProduction(repo,await resolveRevision(repo,'main'));
  const monitoring=new DeploymentMonitoring({store,secrets,events,projects,analyse:async()=>analysis} as unknown as ConstructorParameters<typeof DeploymentMonitoring>[0]);
  const engine=new PublishEngine({db,events,store,secrets,monitoring,adapters:{ssh_docker:fake},logs:new RunLogs({dir:join(dir,'logs'),events}),workRoot:join(dir,'work'),analysisFor:()=>analysis,
    projectRepo:()=>({repoPath:repo,defaultBranch:'main'}),delaysMs:[1],pollMs:1} as unknown as ConstructorParameters<typeof PublishEngine>[0]);
  const script=()=>{fake.script={'ssh.inspect':[{state:'succeeded'}],'ssh.release':[{state:'succeeded',release:{providerReleaseId:'fixture-release',url:'https://app.example.com'}}],'ssh.verify':[{state:'succeeded'}]};};
  return {db,store,events,target,fake,monitoring,engine,secrets,values,analysis,script,close:()=>{monitoring.close();engine.stop();db.close();}};
}

describe('real publish engine monitoring lifecycle with synthetic adapter',()=>{
  it('prepares authentication before adapter planning and freezes its binding with the actual committed source',async()=>{
    const f=await setup();try{
      expect(f.analysis.runtime.value).toBe('node');expect(f.analysis.needsServerProcess.value).toBe(true);
      const original=f.fake.plan.bind(f.fake);const called=vi.spyOn(f.fake,'plan').mockImplementation(async input=>{expect(input.target.secretRefs[APPLICATION_METRICS_ENV]).toBeTruthy();return original(input);});
      const plan=await f.engine.createPlan(f.target.id,'publish','owner');expect(called).toHaveBeenCalledOnce();expect(plan.blockers).toEqual([]);
      expect(monitoringBinding(plan)).toMatchObject({sourceSha:plan.sourceRevision.sha,tokenRef:f.store.target(f.target.id)!.secretRefs[APPLICATION_METRICS_ENV]});
      f.engine.approve(plan.id,plan.planHash,'owner');const ref=f.secrets.put('x'.repeat(43));f.store.updateTarget(f.target.id,{secretRefs:{[APPLICATION_METRICS_ENV]:ref}});
      expect(()=>f.engine.start(plan.id,plan.planHash,'owner')).toThrow();expect(f.fake.applied).toEqual([]);
    }finally{f.close();}
  });
  it('keeps missing optional source as a warning and completes normal publish and rollback without instrumentation',async()=>{
    const f=await setup(false);try{
      const prepare=vi.spyOn(f.monitoring,'forPlan');const plan=await f.engine.createPlan(f.target.id,'publish','owner');
      expect(plan.warnings).toContainEqual({code:'application_monitoring_source_required'});expect(plan.blockers).toEqual([]);expect(monitoringBinding(plan)).toBeNull();
      f.script();f.engine.approve(plan.id,plan.planHash,'owner');const run=f.engine.start(plan.id,plan.planHash,'owner');expect((await f.engine.settled(run.id)).state).toBe('succeeded');
      const rollback=await f.engine.createPlan(f.target.id,'rollback','owner');expect(prepare).toHaveBeenCalledTimes(1);expect(monitoringBinding(rollback)).toBeNull();
      f.script();f.engine.approve(rollback.id,rollback.planHash,'owner');expect((await f.engine.settled(f.engine.start(rollback.id,rollback.planHash,'owner').id)).state).toBe('succeeded');
    }finally{f.close();}
  });
  it('does not treat historical reserved monitoring variables as required app credentials',async()=>{
    const f=await setup(false);try{
      f.analysis.envNames=['ORQESTRIA_METRICS_TOKEN','ORQESTRIA_RELEASE_ID','ORQESTRIA_RELEASE','APP_PASSWORD'].map(name=>({name,class:'person',required:true,evidence:[]}));
      const plan=await f.engine.createPlan(f.target.id,'publish','owner');
      expect(plan.blockers.filter(item=>item.code==='missing_secret')).toEqual([{code:'missing_secret',params:{name:'APP_PASSWORD'}}]);
    }finally{f.close();}
  });
  it('does not prepare a per-process feed for a package launcher that runs multiple Node workers',async()=>{
    const f=await setup(true,'pm2-runtime start server.mjs -i 2');try{
      expect(f.analysis.start.value).toEqual(['npm','start']);const plan=await f.engine.createPlan(f.target.id,'publish','owner');
      expect(monitoringBinding(plan)).toBeNull();expect(plan.blockers).toEqual([]);expect(f.store.target(f.target.id)!.secretRefs.ORQESTRIA_METRICS_TOKEN).toBeUndefined();
    }finally{f.close();}
  });
  it('omits an unusable optional metrics reference from deployment while preserving stored data and app secrets',async()=>{
    const f=await setup(false);try{
      const appRef=f.secrets.put('real-app-secret');f.store.updateTarget(f.target.id,{secretRefs:{ORQESTRIA_METRICS_TOKEN:'missing-old-ref',APP_PASSWORD:appRef}});
      const original=f.fake.plan.bind(f.fake);vi.spyOn(f.fake,'plan').mockImplementation(async input=>{expect(input.target.secretRefs).toEqual({APP_PASSWORD:appRef});return original(input);});
      const plan=await f.engine.createPlan(f.target.id,'publish','owner');expect(plan.blockers).toEqual([]);
      f.script();f.fake.script['ssh.release']=[ctx=>{for(const name of Object.keys(ctx.target.secretRefs))expect(ctx.secret(name)).toBe('real-app-secret');return {state:'succeeded',release:{providerReleaseId:'fixture-release',url:'https://app.example.com'}};}];
      f.engine.approve(plan.id,plan.planHash,'owner');expect((await f.engine.settled(f.engine.start(plan.id,plan.planHash,'owner').id)).state).toBe('succeeded');
      expect(f.store.target(f.target.id)!.secretRefs.ORQESTRIA_METRICS_TOKEN).toBe('missing-old-ref');
    }finally{f.close();}
  });
  it('stages successful deployment after commit without network or a measurement-health claim',async()=>{
    const f=await setup();try{
      const settings=new StatusSettings(f.db,f.secrets as any),bind=vi.fn((target,input)=>{expect(f.db.isTransaction).toBe(false);settings.bindDeployment(target,input);});
      f.monitoring.start(bind);expect(bind).not.toHaveBeenCalled();const plan=await f.engine.createPlan(f.target.id,'publish','owner');
      f.script();f.engine.approve(plan.id,plan.planHash,'owner');const run=await f.engine.settled(f.engine.start(plan.id,plan.planHash,'owner').id);
      expect(run.state).toBe('succeeded');expect(bind).toHaveBeenCalledOnce();
      expect(settings.connection(f.store.target(f.target.id)!)).toMatchObject({endpoint:'https://app.example.com/_orqestria/metrics',expectedRelease:'fixture-release'});
      expect(run.verification).toBeNull();
      const application=vi.fn(async(_endpoint:string,_token:string,_signal:AbortSignal,expectedRelease?:string)=>{expect(expectedRelease).toBe('fixture-release');throw {reason:'invalid_response'};});
      const monitor=new ProjectStatusMonitor({targets:()=>[f.store.target(f.target.id)!],connection:target=>settings.connection(target),enabled:target=>settings.enabled(target),host:async()=>({state:'unsupported',readings:[]}),application});
      try{const view=await monitor.refresh(f.target.projectId);expect(view.targets[0]!.sources.find(source=>source.kind==='application')).toMatchObject({state:'error',reason:'invalid_response',lastSuccessAt:null,samples:[]});expect(f.store.run(run.id)!.state).toBe('succeeded');}finally{monitor.close();}
      f.monitoring.setObservationReader(()=>({configured:true,monitoring:true,expectedRelease:'fixture-release',sourceSha:plan.sourceRevision.sha,state:'error',reason:'invalid_response',lastSuccessAt:null,verified:false}));
      expect(await f.monitoring.reference(f.target.id)).toMatchObject({status:'pending_verification',verified:false,measurement:{expectedRelease:'fixture-release',sourceSha:plan.sourceRevision.sha,lastSuccessAt:null}});
    }finally{f.close();}
  });
});
