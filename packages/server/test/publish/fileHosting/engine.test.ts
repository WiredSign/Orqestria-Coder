import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PublishEngine } from '../../../src/publish/engine.ts';
import { FileHostingAdapter } from '../../../src/publish/adapters/fileHosting.ts';
import { git } from '../../../src/git.ts';
import { PublishStore } from '../../../src/publish/store.ts';
import { RunLogs } from '../../../src/publish/logs.ts';
import { defaultFilePolicy, fileIdentity } from '../../../src/publish/fileHosting/permissions.ts';
import { fileSettings } from '../../../src/publish/fileHosting/connection.ts';
import type { FilePolicy, FileSettings, FileSession, FileTransport } from '../../../src/publish/fileHosting/types.ts';
import type { ProjectAnalysis } from '../../../src/publish/analysis/types.ts';
import type { StepOutcome } from '../../../src/publish/adapters/contract.ts';
import type { DeploymentTarget, Json } from '../../../src/publish/types.ts';
import type { Runtime } from '../../../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../../helpers.ts';
import { FakeAdapter } from '../fakeAdapter.ts';

const ok: StepOutcome = {state:'succeeded'};
let dir:string,rt:Runtime,store:PublishStore,fake:FakeAdapter,target:DeploymentTarget,engine:PublishEngine;
const f=<T>(value:T|null)=>({value,source:'detected' as const,certainty:'sure' as const,evidence:[]});
function analysis():ProjectAnalysis{return{commitSha:'',runtime:f('static'),runtimeVersion:f(null),framework:f(null),packageManager:f(null),root:f('.'),packages:[],build:f(null),start:f(null),port:f(null),outputDir:f('.'),needsServerProcess:f(false),workers:f([]),cron:f([]),persistentFiles:f([]),database:f(null),websockets:f(false),envNames:[],healthPath:f('/'),existingConfig:[]};}
function update(settings:FileSettings):void {target=store.updateTarget(target.id,{configuration:{files:JSON.parse(JSON.stringify(settings)) as Json}});}
function configure(policy:FilePolicy=defaultFilePolicy()):void{
  update({connection:{protocol:'sftp',host:'files.example.com',port:22,username:'site',root:'/public_html',publicUrl:'https://example.com/',auth:'password',credentialRef:'file:11111111-1111-1111-1111-111111111111',fingerprint:'SHA256:'+'a'.repeat(43),allowPlainFtp:false},policy,policyConfirmed:true,folderVerified:true,ready:true});
  const identity=fileIdentity(target);const input=(operations:string[])=>({fileIdentity:identity,operations,releaseId:'a'.repeat(32)});
  fake.planSteps=[{key:'files.build',kind:'build',effect:'none',retry:'safe',abortable:true,input:input(['files.publish'])},
    {key:'files.release',kind:'release',effect:'remote',retry:'reconcile',abortable:false,input:input(['files.publish','files.overwrite'])},
    {key:'files.verify',kind:'verify_app',effect:'none',retry:'safe',abortable:true,input:input(['files.inspect'])}];
  fake.script={'files.build':[ok],'files.release':[ok],'files.verify':[ok]};
}
beforeEach(async()=>{
  dir=scratchDir();rt=makeRuntime(dir);const repo=await makeRepo(dir);const project=await rt.projects.register({repoPath:repo},'person');
  store=new PublishStore(rt.db);target=store.createTarget({projectId:project.id,environment:'test',component:'files',provider:'sftp',state:'ready'});
  fake=new FakeAdapter('sftp');fake.caps.rollback='files_limited';configure();
  engine=new PublishEngine({db:rt.db,events:rt.events,store,adapters:{sftp:fake},secrets:rt.secrets,logs:new RunLogs({dir:join(dir,'logs'),events:rt.events}),workRoot:join(dir,'work'),analysisFor:analysis,
    projectRepo:id=>{const p=rt.projects.get(id);return{repoPath:p.repoPath,defaultBranch:p.defaultBranch};},delaysMs:[1,1],pollMs:1});
});
afterEach(()=>{rt.close();cleanup(dir);});
async function approved(){const plan=await engine.createPlan(target.id,'publish','owner');engine.approve(plan.id,plan.planHash,'owner');return plan;}
function failure(work:()=>unknown):unknown{try{work();}catch(error){return error;}throw new Error('Expected refusal');}

describe('file hosting authority through the durable engine',()=>{
  it('persists and reconciles a lost real-adapter rename response without repeating the remote write',async()=>{
    const repo=rt.projects.get(target.projectId).repoPath;const index='<h1>Approved commit</h1>';
    await writeFile(join(repo,'index.html'),index);await git(repo,['add','index.html']);await git(repo,['commit','-m','Static release fixture']);
    const remote=new Map<string,Buffer>([['index.html',Buffer.from('Prior page')],['unrelated.txt',Buffer.from('Preserved')]]);
    const directories=new Set(['']);const writes:string[]=[];const renames:string[]=[];let loseResponse=true;
    const session:FileSession={list:async()=>[],stat:async path=>remote.has(path)?{type:'file',size:remote.get(path)!.length}:directories.has(path)?{type:'directory',size:0}:null,
      read:async(path,max)=>{const data=remote.get(path);if(!data||data.length>max)throw new Error('Missing fixture file');return Buffer.from(data);},
      mkdir:async path=>{directories.add(path);},write:async(path,data)=>{writes.push(path);remote.set(path,Buffer.from(data));},remove:async()=>{throw new Error('No deletions allowed');},
      rename:async(from,to)=>{const data=remote.get(from);if(!data)throw new Error('Missing staging file');renames.push(to);remote.set(to,data);remote.delete(from);
        if(loseResponse&&to.startsWith('orqestria-release-')){loseResponse=false;throw new Error('Rename applied but response lost');}}};
    const transport:FileTransport={probeFingerprint:async()=>'',withSession:async(_connection,_credentials,work)=>work(session)};
    const adapter=new FileHostingAdapter({home:dir,transport,credential:()=> 'fixture-password',fetch:async input=>{
      const path=new URL(String(input)).pathname.slice(1)||'index.html';return new Response(remote.get(path)??'Missing',{status:remote.has(path)?200:404});}});
    engine=new PublishEngine({db:rt.db,events:rt.events,store,adapters:{sftp:adapter},secrets:rt.secrets,logs:new RunLogs({dir:join(dir,'integration-logs'),events:rt.events}),workRoot:join(dir,'integration-work'),analysisFor:analysis,
      projectRepo:id=>{const p=rt.projects.get(id);return{repoPath:p.repoPath,defaultBranch:p.defaultBranch};},delaysMs:[1,1],pollMs:1});
    const plan=await approved();const run=engine.start(plan.id,plan.planHash,'owner');
    expect((await engine.settled(run.id)).state).toBe('needs_decision');
    const release=store.steps(run.id).find(step=>step.key==='files.release')!;
    expect(release.state).toBe('outcome_unknown');expect(release.providerOperationId).toMatch(/^[a-f0-9]{64}$/);
    expect(remote.get('index.html')?.toString()).toBe(index);const effectCount={writes:writes.length,renames:renames.length};
    await engine.decide(run.id,'files.release','check_again','owner');
    expect((await engine.settled(run.id)).state).toBe('succeeded');
    expect({writes:writes.length,renames:renames.length}).toEqual(effectCount);expect(remote.get('unrelated.txt')?.toString()).toBe('Preserved');
    expect(store.liveRelease(target.id)).toMatchObject({url:'https://example.com/',revision:plan.sourceRevision.sha});
  });
  it('requires an explicit approval for ask even when a generic publishing rule exists',async()=>{
    const plan=await engine.createPlan(target.id,'publish','agent');
    store.insertRule({id:randomUUID(),projectId:target.projectId,targetId:target.id,environment:'test',allowed:['new_release'],costLimit:{amount:0,currency:'USD',period:'month'},requireTestFirst:false,createdBy:'owner',expiresAt:null,revokedAt:null});
    expect(engine.coveringRuleOf(plan.id)).toBeNull();expect(failure(()=>engine.start(plan.id,plan.planHash,'agent'))).toMatchObject({details:{reason:'not_approved'}});
    engine.approve(plan.id,plan.planHash,'owner');expect((await engine.settled(engine.start(plan.id,plan.planHash,'agent').id)).state).toBe('succeeded');
  });
  it('honors explicit automatic publish and overwrite without another approval click',async()=>{
    configure({...defaultFilePolicy(),publish:'allow',overwrite:'allow'});const plan=await engine.createPlan(target.id,'publish','agent');
    expect(engine.coveringRuleOf(plan.id)).toBe('files-policy:1');expect((await engine.settled(engine.start(plan.id,plan.planHash,'agent').id)).state).toBe('succeeded');
    expect(store.approvalsFor(plan.id)).toMatchObject([{scope:'rule',ruleId:null,planHash:plan.planHash}]);
  });
  it('refuses denied overwrites before producing an executable plan',async()=>{
    configure({...defaultFilePolicy(),publish:'allow',overwrite:'deny'});
    await expect(engine.createPlan(target.id,'publish','owner')).rejects.toMatchObject({code:'forbidden',details:{reason:'permission_denied'}});
    expect(store.plansFor(target.id)).toEqual([]);expect(fake.applied).toEqual([]);
  });
  it.each([[],['files.inspect'],['shell.exec'],['files.publish'],['files.publish','files.overwrite','files.delete']].map(operations=>({operations})))('refuses an understated or unknown release authority $operations',async ({operations})=>{
    (fake.planSteps[1]!.input as Record<string,Json>).operations=operations;
    await expect(engine.createPlan(target.id,'publish','owner')).rejects.toMatchObject({details:{reason:'plan_changed'}});expect(fake.applied).toEqual([]);
  });
  it('refuses an unknown step masquerading as read-only',async()=>{
    fake.planSteps[1]!.key='files.shell';(fake.planSteps[1]!.input as Record<string,Json>).operations=['files.inspect'];
    await expect(engine.createPlan(target.id,'publish','owner')).rejects.toMatchObject({details:{reason:'plan_changed'}});
  });
  it.each(['host','root','credentialRef','fingerprint'] as const)('invalidates an approval when the connection %s changes',async field=>{
    const plan=await approved();const settings=fileSettings(target);settings.connection![field]=field==='credentialRef'?'file:22222222-2222-2222-2222-222222222222':field==='fingerprint'?'SHA256:'+'b'.repeat(43):field==='root'?'/other':'other.example.com';update(settings);
    expect(failure(()=>engine.start(plan.id,plan.planHash,'agent'))).toMatchObject({details:{reason:'plan_changed'}});expect(fake.applied).toEqual([]);
  });
  it('invalidates a prior approval even when the new policy is more permissive',async()=>{
    const plan=await approved();const settings=fileSettings(target);settings.policy={...settings.policy,version:2,publish:'allow',overwrite:'allow'};update(settings);
    expect(failure(()=>engine.start(plan.id,plan.planHash,'agent'))).toMatchObject({details:{reason:'plan_changed'}});
  });
  it('stops later effects in the same step when authority is revoked',async()=>{
    let secondEffect=false;fake.script['files.release']=[ctx=>{
      const settings=fileSettings(target);settings.policy={...settings.policy,version:2,overwrite:'deny'};update(settings);
      ctx.authorize!();secondEffect=true;return ok;
    }];
    const plan=await approved();const run=engine.start(plan.id,plan.planHash,'agent');expect((await engine.settled(run.id)).state).toBe('failed');
    expect(secondEffect).toBe(false);expect(store.steps(run.id).find(step=>step.key==='files.release')?.error?.reason).toBe('plan_changed');
    expect(fake.applied.map(step=>step.key)).toEqual(['files.build','files.release']);
  });
  it.each(['policyConfirmed','folderVerified','ready'] as const)('does not begin without current %s proof',async key=>{
    const settings=fileSettings(target);settings[key]=false;update(settings);
    await expect(engine.createPlan(target.id,'publish','owner')).rejects.toMatchObject({details:{reason:'plan_changed'}});expect(fake.applied).toEqual([]);
  });
  it('does not collect a pending write under a changed policy',async()=>{
    fake.script['files.release']=[ctx=>{ctx.recordOperation('unknown-operation');return{state:'outcome_unknown'};}];
    const plan=await approved();const run=engine.start(plan.id,plan.planHash,'agent');expect((await engine.settled(run.id)).state).toBe('needs_decision');
    const settings=fileSettings(target);settings.policy.version++;update(settings);
    expect((await engine.decide(run.id,'files.release','check_again','owner')).state).toBe('needs_decision');
    expect(fake.applied.filter(step=>step.key==='files.release')).toHaveLength(1);expect(fake.inspected).toEqual([]);
  });
});
