import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectAnalysis } from '../../../src/publish/analysis/types.ts';
import type { DeploymentPlan, DeploymentStep, DeploymentTarget, Json, PlanDraft, SourceRevision } from '../../../src/publish/types.ts';
import type { StepContext } from '../../../src/publish/adapters/contract.ts';
import { SshDockerAdapter, sourceFiles, validMaintenance } from '../../../src/publish/adapters/sshDocker.ts';
import { defaultSshPolicy } from '../../../src/publish/ssh/permissions.ts';
import { SSH_RUNNER_VERSION, sshPrincipal, type SshInspection, type SshRunnerRequest } from '../../../src/publish/ssh/connection.ts';
import type { SshTransport } from '../../../src/publish/ssh/transport.ts';
import { adapterContract } from '../adapterContract.ts';

const AT='2026-10-24T10:00:00.000Z';
const revision: SourceRevision = { sha:'a'.repeat(40),subject:'release',date:AT,treeHash:'b'.repeat(40) };
const f = <T>(value: T | null) => ({ value, source:'detected' as const, certainty:'sure' as const, evidence:[] });
function analysis(): ProjectAnalysis { return { commitSha:revision.sha,runtime:f('node'),runtimeVersion:f('24'),framework:f('express'),packageManager:f('npm'),root:f('.'),packages:[],build:f([]),start:f(['node','app.js']),port:f(3000),outputDir:f(null),needsServerProcess:f(true),workers:f([]),cron:f([]),persistentFiles:f([]),database:f(null),websockets:f(false),envNames:[],healthPath:f('/health'),existingConfig:['Dockerfile'] }; }
function target(): DeploymentTarget { return { id:'target',projectId:'project',environment:'live',component:'web',provider:'ssh_docker',state:'ready',accountRef:null,remoteResourceId:'target',region:null,configuration:{ssh:{connection:{host:'example.com',port:22,username:sshPrincipal('target'),fingerprint:'SHA256:'+'a'.repeat(43),keyRef:'ssh:key',targetId:'target'},policy:JSON.parse(JSON.stringify(defaultSshPolicy())),ready:true,port:3000,domain:'app.example.com'}},secretRefs:{},capabilitySnapshot:{},wizard:{version:1,answers:{},history:[],current:null},analysisId:null,createdAt:AT,updatedAt:AT }; }
const inspection: SshInspection = {authenticated:true,runnerVersion:SSH_RUNNER_VERSION,targetId:'target',os:{id:'ubuntu',version:'24.04',supported:true},docker:true,compose:true,freeBytes:10*1024**3,ports:{http:true,https:true},activeRelease:'c'.repeat(40),previousRelease:'d'.repeat(40),ready:true,database:null};
function subject(info = inspection) {
 const calls: SshRunnerRequest[]=[];
 const execute=vi.fn(async (_connection,_key,request:SshRunnerRequest) => { calls.push(request); return {ok:true,state:'succeeded' as const,operationId:request.operationId,result:{releaseId:request.payload?.['releaseId'] ?? null,url:'https://app.example.com'}}; });
 const transport: SshTransport={probeFingerprint:async()=>'',inspect:vi.fn(async()=>info),execute,upload:vi.fn(async (_c,_k,request)=>({ok:true,state:'succeeded' as const,operationId:request.operationId,result:{}}))};
 return {adapter:new SshDockerAdapter({transport,credential:()=> 'private-key',resolveAddress:async()=>[{address:'203.0.113.8',family:4}],fetch:async()=>new Response('healthy',{headers:{'X-Orqestria-Release':'a'.repeat(40)}})}),transport,calls,execute,target:target(),analysis:analysis(),revision};
}
function context(t:DeploymentTarget,draft:PlanDraft,key:string):StepContext {
 const planned=draft.steps.find(s=>s.key===key)!;
 const step:DeploymentStep={...planned,runId:'run',position:0,state:'running',attempt:1,idempotencyKey:'key',providerOperationId:null,operationAttempt:null,checkpoint:null,error:null,startedAt:AT,finishedAt:null};
 const plan:DeploymentPlan={...draft,id:'plan',targetId:t.id,kind:'publish',sourceRevision:revision,artifactHash:revision.treeHash,planHash:'digest',state:'approved',expiresAt:AT,createdAt:AT};
 return {runId:'run',step,target:t,plan,workDir:'/tmp/test',log:vi.fn(),secret:()=> 'secret',checkpoint:data=>{step.checkpoint=data;},recordOperation:id=>{step.providerOperationId=id;},recordProcess:vi.fn(),source:async()=>'/tmp/missing',earlier:()=>null,signal:new AbortController().signal};
}
adapterContract('SSH + Docker contract',async()=>subject());
describe('SSH deployment and maintenance plans',()=>{
 it.each(['publish','bootstrap','settings'] as const)('accepts the current runner and blocks an obsolete runner for %s plans',async(kind)=>{
  const current=subject({...inspection,runnerVersion:SSH_RUNNER_VERSION});
  const legacy=subject({...inspection,runnerVersion:'1'});
  const operation=kind==='settings'?{sshOperation:{operation:'app.logs',payload:{}}}:{};
  expect((await current.adapter.plan({...current,kind,...operation})).blockers).not.toContainEqual({code:'ssh_runner_version'});
  expect((await legacy.adapter.plan({...legacy,kind,...operation})).blockers).toContainEqual({code:'ssh_runner_version'});
 });
 it('injects the planned release identity after app secrets without exposing values in the plan',async()=>{
  const s=subject();s.target.secretRefs={ORQESTRIA_METRICS_TOKEN:'file:metrics',ORQESTRIA_RELEASE_ID:'file:conflict'};
  const draft=await s.adapter.plan({...s,kind:'publish'}),ctx=context(s.target,draft,'ssh.prepare');
  ctx.secret=vi.fn(name=>name==='ORQESTRIA_METRICS_TOKEN'?'runtime-only-metrics-secret':'user-conflict');
  expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'succeeded'});
  const sent=s.calls.find(call=>call.operation==='release.prepare')!;
  expect(sent.payload?.env).toEqual({ORQESTRIA_METRICS_TOKEN:'runtime-only-metrics-secret',ORQESTRIA_RELEASE_ID:sent.payload?.releaseId});
  expect(JSON.stringify(draft)).not.toContain('runtime-only-metrics-secret');expect(ctx.log).not.toHaveBeenCalled();
 });
 it('pins every operation and verifies after switching only a prepared candidate',async()=>{
  const s=subject(); const plan=await s.adapter.plan({...s,kind:'publish'});
  expect(plan.blockers).toEqual([]); expect(plan.steps.map(step=>step.key)).toEqual(['ssh.preflight','ssh.upload','ssh.prepare','ssh.release','ssh.verify']);
  expect(plan.steps.every(step=>typeof step.input==='object' && step.input!==null && 'sshIdentity' in step.input && 'operations' in step.input)).toBe(true);
  expect(JSON.stringify(plan)).not.toContain('private-key');
 });
 it('uses the explicit application port before cached or detected values',async()=>{
  const s=subject();(s.target.configuration as unknown as {ssh:{portOverride:number}}).ssh.portOverride=8080;
  s.analysis.port=f(null);const draft=await s.adapter.plan({...s,kind:'publish'});
  expect(draft.blockers).toEqual([]);expect(draft.steps.find(step=>step.key==='ssh.prepare')?.input).toMatchObject({payload:{port:8080}});
 });
 it.each(['build_failed','container_start_failed'])('returns the actionable build-stage reason for %s',async(cause)=>{
  const s=subject();const draft=await s.adapter.plan({...s,kind:'publish'});
  s.execute.mockImplementation(async(_c,_k,request)=>({ok:false,state:'failed',operationId:request.operationId,error:cause,result:{}} as never));
  const ctx=context(s.target,draft,'ssh.prepare');
  expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'failed',error:{reason:'build_failed',params:{cause}}});
 });
 it('uses fresh analysis rather than a prior wizard port cache',async()=>{
  const s=subject();s.analysis.port=f(8080);const draft=await s.adapter.plan({...s,kind:'publish'});
  expect(draft.steps.find(step=>step.key==='ssh.prepare')?.input).toMatchObject({payload:{port:8080}});
 });
 it('does not inspect if inspect permission has been denied',async()=>{
  const s=subject(); const config=s.target.configuration as unknown as {ssh:{policy:ReturnType<typeof defaultSshPolicy>}};config.ssh.policy.operations['server.inspect']='deny';
  expect((await s.adapter.plan({...s,kind:'publish'})).blockers).toContainEqual({code:'ssh_permission_denied',params:{operation:'server.inspect'}});
  expect(s.transport.inspect).not.toHaveBeenCalled();
 });
 it('blocks unsupported OS/occupied ports before bootstrap',async()=>{
  const s=subject({...inspection,os:{id:'other',version:'1',supported:false},ports:{http:false,https:true}});
  const plan=await s.adapter.plan({...s,kind:'bootstrap'});expect(plan.blockers.map(x=>x.code)).toEqual(['ssh_os_unsupported','ssh_ports_occupied']);
 });
 it('creates an empty managed database only when absence is proven',async()=>{
  const s=subject();s.analysis.database=f({kind:'postgres',envNames:['DATABASE_URL']});
  const plan=await s.adapter.plan({...s,kind:'publish'});expect(plan.steps.find(step=>step.key==='ssh.database')?.input).toMatchObject({backupExempt:'initial_database',operations:['db.schema']});
  const unknown=subject({...inspection,database:undefined});unknown.analysis=s.analysis;
  expect((await unknown.adapter.plan({...unknown,kind:'publish'})).blockers).toContainEqual({code:'ssh_database_needs_attention'});
 });
 it('blocks SQLite until file and WAL directory persistence is supported',async()=>{
  const s=subject();s.analysis.database=f({kind:'sqlite',envNames:[]});expect((await s.adapter.plan({...s,kind:'publish'})).blockers).toContainEqual({code:'ssh_database_unsupported'});
 });
 it('blocks incompatible migrations before publishing and scopes compatible migrations to all DB mutation permissions',async()=>{
  const s=subject();const config=s.target.configuration as unknown as {ssh:{migration:{class:string;command:string[]}}};config.ssh.migration={class:'destructive',command:['node','migrate.js']};
  const blocked=await s.adapter.plan({...s,kind:'publish'});expect(blocked.blockers).toContainEqual({code:'ssh_migration_maintenance_required'});expect(blocked.steps.some(step=>step.key==='ssh.migrate')).toBe(false);
  config.ssh.migration.class='backward_compatible';const allowed=await s.adapter.plan({...s,kind:'publish'});expect(allowed.steps.find(step=>step.key==='ssh.migrate')).toMatchObject({input:{operations:['db.schema','db.write','db.delete'],payload:{class:'backward_compatible'}}});
 });
 it('always plans recovery before database deletion even when automatic backups are disabled',async()=>{
  const s=subject();const input={...s,kind:'settings' as const,sshOperation:{operation:'db.delete',payload:{table:'users',where:{id:42}}}};
  const plan=await s.adapter.plan(input);expect(plan.steps.map(step=>step.key)).toEqual(['ssh.preflight','ssh.backup','ssh.operation','ssh.operation_verify']);
  expect(plan.steps.find(step=>step.key==='ssh.operation')).toMatchObject({effect:'destructive',input:{operations:['db.delete'],payload:{backupRequired:true}}});
  (s.target.configuration as unknown as {ssh:{policy:ReturnType<typeof defaultSshPolicy>}}).ssh.policy.backupBeforeMutation=false;
  const noBackup=await s.adapter.plan(input);expect(noBackup.steps.some(step=>step.key==='ssh.backup')).toBe(true);
  expect(noBackup.steps.find(step=>step.key==='ssh.operation')?.input).toMatchObject({payload:{backupRequired:true}});
 });
 it('rejects arbitrary host commands, SQL and empty delete filters',()=>{
  expect(validMaintenance('shell',{command:'rm -rf /'})).toBe(false);
  expect(validMaintenance('db.read',{table:'users',columns:['id'],sql:'DROP DATABASE app'})).toBe(false);
  expect(validMaintenance('db.delete',{table:'users',where:{}})).toBe(false);
  expect(validMaintenance('db.write',{table:'users',mode:'insert',values:{name:"'; drop database app; --"}})).toBe(true);
 });
 it('does not dispatch a step after identity or policy change',async()=>{
  const s=subject();const draft=await s.adapter.plan({...s,kind:'publish'});const ctx=context(s.target,draft,'ssh.release');
  (s.target.configuration as {ssh:{connection:{port:number}}}).ssh.connection.port=2222;
  expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'failed',error:{reason:'plan_changed'}});expect(s.execute).not.toHaveBeenCalled();
 });
 it('reconciles an uncertain operation without resending it',async()=>{
  const s=subject();const draft=await s.adapter.plan({...s,kind:'publish'});const ctx=context(s.target,draft,'ssh.release');ctx.step.providerOperationId='a'.repeat(64);
  s.execute.mockImplementation(async (_c,_k,req)=>({ok:true,state:'succeeded',operationId:req.operationId,result:{receipt:{state:'unknown'}}} as never));
  expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'outcome_unknown'});expect(s.calls).toEqual([]);
  expect(s.execute.mock.calls[0]?.[2].operation).toBe('operation.inspect');
 });
 it.each([['publish','c'.repeat(40)],['publish',null],['rollback','c'.repeat(40)]] as const)('compensates %s verification only to the exact planned prior release %s',async(kind,prior)=>{
  const s=subject({...inspection,activeRelease:prior});const draft=await s.adapter.plan({...s,kind});const ctx=context(s.target,draft,'ssh.verify');ctx.plan.kind=kind;
  const authorize=vi.fn();ctx.authorize=authorize;
  s.execute.mockImplementation(async (_c,_k,req)=>{s.calls.push(req);return {ok:true,state:'succeeded',operationId:req.operationId,result:req.operation==='app.compensate'?{compensated:true,releaseId:prior,url:prior?'https://app.example.com':null}:{healthy:true}} as never;});
  expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'failed',error:{reason:'health_check_failed'},compensatedRelease:{providerReleaseId:prior,url:prior?'https://app.example.com':null}});
  expect(s.calls.map(call=>call.operation)).toEqual(['app.verify','app.compensate']);expect(s.calls[1]?.payload).toMatchObject({previous:prior});expect(authorize).toHaveBeenCalledTimes(2);
 });
 it('rechecks authorization after public verification before compensation',async()=>{
  const s=subject();const draft=await s.adapter.plan({...s,kind:'publish'});const ctx=context(s.target,draft,'ssh.verify');ctx.authorize=vi.fn().mockImplementationOnce(()=>{}).mockImplementationOnce(()=>{throw new Error('revoked');});
  expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'failed'});expect(s.calls.map(call=>call.operation)).toEqual(['app.verify']);
 });
 it('reconciles compensation receipts without repeating the effect',async()=>{
  const s=subject();const draft=await s.adapter.plan({...s,kind:'publish'});const ctx=context(s.target,draft,'ssh.verify');ctx.step.providerOperationId='a'.repeat(64);
  s.execute.mockImplementation(async (_c,_k,req)=>({ok:true,state:'succeeded',operationId:req.operationId,result:{receipt:{ok:true,state:'succeeded',operationId:'a'.repeat(64),result:{compensated:true,releaseId:'c'.repeat(40),url:'https://app.example.com'}}}} as never));
  expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'failed',compensatedRelease:{providerReleaseId:'c'.repeat(40)}});expect(s.execute).toHaveBeenCalledTimes(1);expect(s.execute.mock.calls[0]?.[2].operation).toBe('operation.inspect');
 });
 it('checks the configured public health route instead of the application root',async()=>{
  const s=subject();(s.target.configuration as Record<string,Json>)['healthPath']='/health';
  const fetch=vi.fn(async(input:Parameters<typeof globalThis.fetch>[0])=>new Response(null,{status:new URL(String(input)).pathname==='/health'?204:404,headers:{'X-Orqestria-Release':'a'.repeat(40)}}));
  const adapter=new SshDockerAdapter({transport:s.transport,credential:()=> 'key',fetch});
  const release={id:'release',targetId:'target',runId:'run',revision:revision.sha,providerReleaseId:'a'.repeat(40),url:'https://app.example.com',state:'live' as const,createdAt:AT};
  expect((await adapter.verify(s.target,release)).ok).toBe(true);expect(String(fetch.mock.calls[0]?.[0])).toBe('https://app.example.com/health');
 });
 it('uses the restored release health route reported by the runner',async()=>{
  const s=subject();(s.target.configuration as Record<string,Json>)['healthPath']='/new-health';
  s.execute.mockImplementation(async(_c,_k,request)=>({ok:true,state:'succeeded',operationId:request.operationId,result:{healthPath:'/old-health'}} as never));
  const fetch=vi.fn(async(input:Parameters<typeof globalThis.fetch>[0])=>new Response(null,{status:new URL(String(input)).pathname==='/old-health'?204:404,headers:{'X-Orqestria-Release':'a'.repeat(40)}}));
  const adapter=new SshDockerAdapter({transport:s.transport,credential:()=> 'key',fetch});
  expect((await adapter.verify(s.target,{id:'release',targetId:'target',runId:'run',revision:revision.sha,providerReleaseId:'a'.repeat(40),url:'https://app.example.com',state:'live',createdAt:AT})).ok).toBe(true);
 });
 it('requires a real public version marker and HTTPS for live verification',async()=>{
  const s=subject(); const release={id:'release',targetId:'target',runId:'run',revision:revision.sha,providerReleaseId:'a'.repeat(40),url:'https://app.example.com',state:'live' as const,createdAt:AT};
  expect((await s.adapter.verify(s.target,release)).ok).toBe(true);
  expect((await s.adapter.verify(s.target,{...release,url:'http://app.example.com'})).ok).toBe(false);
  expect((await s.adapter.verify(s.target,{...release,providerReleaseId:'wrong'})).ok).toBe(false);
 });
});
const dirs:string[]=[];afterEach(async()=>{await Promise.all(dirs.splice(0).map(path=>rm(path,{recursive:true,force:true})));});
it('exports only safe committed source and refuses symlink/traversal escape',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'oq-ssh-source-'));dirs.push(dir);await writeFile(join(dir,'Dockerfile'),'FROM scratch');await writeFile(join(dir,'.env'),'SECRET=do-not-upload');await mkdir(join(dir,'src'));await writeFile(join(dir,'src','app.js'),'app');
 expect((await sourceFiles(dir,'.')).map(file=>file.path)).toEqual(['Dockerfile','src/app.js']);
 await symlink('/etc/passwd',join(dir,'escape'));await expect(sourceFiles(dir,'.')).rejects.toThrow();await expect(sourceFiles(dir,'../')).rejects.toThrow();
});

describe('taking an own server app offline',()=>{
 it('removes the app only, and says so',async()=>{
  const s=subject();const draft=await s.adapter.plan({...s,kind:'take_down'});
  expect(draft.blockers).toEqual([]);
  expect(draft.steps.map(step=>[step.key,step.effect])).toEqual([['ssh.preflight','none'],['ssh.take_down','destructive']]);
  expect(draft.steps[1]!.input).toMatchObject({operation:'app.remove',operations:['app.remove'],payload:{}});
  expect(draft.resourceDiff).toEqual([{action:'remove',item:'ssh_application',name:'example.com',paid:false}]);
  expect(await s.adapter.applyStep(context(s.target,draft,'ssh.take_down'))).toMatchObject({state:'succeeded'});
  expect(s.calls.map(call=>call.operation)).toEqual(['app.remove']);
 });
 it('is blocked when the person denied removing the app',async()=>{
  const s=subject();const config=s.target.configuration as unknown as {ssh:{policy:ReturnType<typeof defaultSshPolicy>}};config.ssh.policy.operations['app.remove']='deny';
  expect(await s.adapter.plan({...s,kind:'take_down'})).toMatchObject({steps:[],blockers:[{code:'ssh_permission_denied',params:{operation:'app.remove'}}]});
 });
 it('sees an app removed by hand, and never guesses',async()=>{
  const presence=(info:SshInspection)=>{const s=subject(info);return s.adapter.presence(s.target);};
  expect(await presence(inspection)).toBe('present');
  expect(await presence({...inspection,activeRelease:null})).toBe('version_gone');
  expect(await presence({...inspection,ready:false,activeRelease:null})).toBe('unknown');
  const s=subject();s.transport.inspect=async()=>{throw new Error('offline');};
  expect(await s.adapter.presence(s.target)).toBe('unknown');
 });
});
