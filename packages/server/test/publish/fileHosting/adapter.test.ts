import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileHostingAdapter } from '../../../src/publish/adapters/fileHosting.ts';
import type { StepContext } from '../../../src/publish/adapters/contract.ts';
import type { ProjectAnalysis } from '../../../src/publish/analysis/types.ts';
import type { FileSession, FileTransport } from '../../../src/publish/fileHosting/types.ts';
import type { DeploymentPlan, DeploymentStep, DeploymentTarget, PlanDraft, SourceRevision } from '../../../src/publish/types.ts';
import { adapterContract } from '../adapterContract.ts';

const directories: string[] = []; afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path,{recursive:true,force:true}))); });
const AT = '2026-10-25T10:00:00.000Z';
const revision: SourceRevision = {sha:'a'.repeat(40),treeHash:'b'.repeat(40),subject:'Publish',date:AT};
const f = <T>(value: T | null) => ({value,source:'detected' as const,certainty:'sure' as const,evidence:[]});
function analysis(): ProjectAnalysis { return {commitSha:revision.sha,runtime:f('static'),runtimeVersion:f(null),framework:f(null),packageManager:f(null),root:f('.'),packages:[],build:f(null),start:f(null),port:f(null),outputDir:f('.'),needsServerProcess:f(false),workers:f([]),cron:f([]),persistentFiles:f([]),database:f(null),websockets:f(false),envNames:[],healthPath:f('/'),existingConfig:[]}; }
function target(): DeploymentTarget {return {id:'target',projectId:'project',environment:'live',component:'web',provider:'sftp',state:'ready',accountRef:null,remoteResourceId:null,region:null,
  configuration:{files:{connection:{protocol:'sftp',host:'files.example.com',port:22,username:'site',root:'/public_html',publicUrl:'https://example.com/',auth:'password',credentialRef:'file:11111111-1111-1111-1111-111111111111',fingerprint:'SHA256:'+'a'.repeat(43),allowPlainFtp:false},policy:{version:1,publish:'ask',overwrite:'ask',rollback:'ask'},policyConfirmed:true,ready:true}},secretRefs:{},capabilitySnapshot:{},wizard:{version:1,answers:{},history:[],current:null},analysisId:null,createdAt:AT,updatedAt:AT};}
async function subject() {
  const home = await mkdtemp(join(tmpdir(),'file-adapter-')); directories.push(home); const source = join(home,'source'); await mkdir(source);
  await writeFile(join(source,'index.html'),'<h1>New page</h1>'); await mkdir(join(source,'assets')); await writeFile(join(source,'assets','app.js'),'new code');
  const files = new Map<string,Buffer>([['index.html',Buffer.from('<h1>Old page</h1>')],['unrelated.txt',Buffer.from('Keep this')]]); const folders = new Set(['.']);
  const writes: string[] = []; const renames: string[] = [];
  const session: FileSession = {
    list:async()=>[], stat:async path => files.has(path) ? {type:'file',size:files.get(path)!.length} : folders.has(path) ? {type:'directory',size:0} : null,
    read:async(path,max)=> {const value=files.get(path); if (!value || value.length>max) throw new Error('missing'); return Buffer.from(value);},
    mkdir:async path=> {folders.add(path);},write:async(path,contents)=> {writes.push(path);files.set(path,Buffer.from(contents));},
    rename:async(from,to)=>{if(!files.has(from))throw new Error('missing');renames.push(to);files.set(to,files.get(from)!);files.delete(from);},
    remove:vi.fn(async(path)=>{files.delete(path);}),
  };
  const transport: FileTransport = {probeFingerprint:async()=>'',withSession:async(_connection,credentials,work)=>{expect(credentials.password).toBe('private-password'); return work(session);}};
  const fetch = vi.fn(async(input: Parameters<typeof globalThis.fetch>[0]) => {const path = new URL(String(input)).pathname.slice(1)||'index.html';return new Response(files.get(path) ?? 'missing',{status:files.has(path)?200:404});});
  return {adapter:new FileHostingAdapter({home,transport,credential:()=> 'private-password',fetch}),home,source,session,files,writes,renames,fetch,target:target(),analysis:analysis(),revision};
}
const persisted = new WeakMap<StepContext,DeploymentStep>();
/** The real engine supplies a snapshot; checkpoint/recordOperation update storage, never that snapshot. */
function refreshed(ctx:StepContext):StepContext {
  const row=persisted.get(ctx)!;const next={...ctx,step:Object.freeze(structuredClone(row))};persisted.set(next,row);return next;
}
function contexts(s: Awaited<ReturnType<typeof subject>>,draft: PlanDraft,kind: 'publish'|'rollback'='publish'): StepContext[] {
  const rows:DeploymentStep[] = draft.steps.map((planned,position)=>({...planned,position,runId:kind,state:'running',attempt:1,idempotencyKey:`${kind}:${planned.key}`,providerOperationId:null,operationAttempt:null,checkpoint:null,error:null,startedAt:AT,finishedAt:null}));
  const plan: DeploymentPlan = {...draft,id:kind,targetId:s.target.id,kind,sourceRevision:revision,artifactHash:revision.treeHash,planHash:`digest-${kind}`,state:'approved',expiresAt:AT,createdAt:AT};
  return rows.map(row=>{
    const ctx:StepContext={runId:kind,step:Object.freeze(structuredClone(row)),target:s.target,plan,workDir:s.home,log:vi.fn(),secret:()=> 'private-secret',recordProcess:vi.fn(),source:async()=>s.source,
      checkpoint:data=>{row.checkpoint=structuredClone(data);},recordOperation:id=>{row.providerOperationId=id;row.operationAttempt=row.attempt;},
      earlier:key=>structuredClone(rows.find(candidate=>candidate.key===key)??null),authorize:vi.fn(),signal:new AbortController().signal};
    persisted.set(ctx,row);return ctx;
  });
}
async function publish(s: Awaited<ReturnType<typeof subject>>) {
  const draft = await s.adapter.plan({...s,kind:'publish'}); expect(draft.blockers).toEqual([]); const ctxs=contexts(s,draft);
  for(const ctx of ctxs) expect(await s.adapter.applyStep(ctx),ctx.step.key).toMatchObject({state:'succeeded'}); return {draft,ctxs};
}
adapterContract('SFTP file hosting contract',subject);
describe('file hosting publish and limited rollback',()=>{
  it('binds each step to the connection and policy without revealing credentials',async()=>{
    const s=await subject(); const draft=await s.adapter.plan({...s,kind:'publish'});
    expect(draft.blockers).toEqual([]); expect(draft.steps.map(step=>step.key)).toEqual(['files.build','files.backup','files.upload','files.release','files.verify']);
    expect(draft.steps.every(step=>typeof(step.input as {fileIdentity:string}).fileIdentity==='string')).toBe(true);
    expect(JSON.stringify(draft)).not.toContain('private-password'); expect(draft.rollbackPlan.capability).toBe('files_limited'); expect(draft.downtime).toBe('brief');
  });
  it('rejects server/database projects and unapproved package recipes',async()=>{
    const s=await subject();s.analysis.runtime=f('php');s.analysis.database=f({kind:'mysql',envNames:[]});
    expect((await s.adapter.plan({...s,kind:'publish'})).blockers).toContainEqual({code:'files_static_only'});
    s.analysis=analysis();s.analysis.build=f(['sh','-c','curl secret']);
    expect((await s.adapter.plan({...s,kind:'publish'})).blockers).toContainEqual({code:'files_build_recipe_required'});
  });
  it('explains missing build configuration without claiming a static site requires a server',async()=>{
    const s=await subject();s.analysis.envNames=[{name:'VITE_API_URL',required:true,class:'person'}];
    const draft=await s.adapter.plan({...s,kind:'publish'});
    expect(draft.blockers).toContainEqual({code:'files_build_values_unsupported'});
    expect(draft.blockers).not.toContainEqual({code:'files_static_only'});
  });
  it('preserves unrelated files, backs up before-images privately, verifies staging and puts index last',async()=>{
    const s=await subject();const {ctxs}=await publish(s);
    expect(s.files.get('unrelated.txt')?.toString()).toBe('Keep this'); expect(s.files.get('index.html')?.toString()).toBe('<h1>New page</h1>');
    expect(s.renames.slice(0,-1)).toEqual(['assets/app.js','index.html']);expect(s.renames.at(-1)).toMatch(/^orqestria-release-/);
    expect(s.session.remove).not.toHaveBeenCalled(); expect(s.fetch).toHaveBeenCalledTimes(2);
    expect(s.fetch.mock.calls.map(call=>new URL(String(call[0])).pathname)).toContain('/');
    expect(s.fetch.mock.calls.map(call=>new URL(String(call[0])).pathname)).not.toContain('/index.html');
    const scopes=await readdir(join(s.home,'publish','file-backups')); const backupDir=join(s.home,'publish','file-backups',scopes[0]!);
    const filename=(await readdir(backupDir)).find(name=>name!=='current.json')!;
    const stored=JSON.parse(await readFile(join(backupDir,filename),'utf8'));
    expect(Buffer.from(stored.files.find((entry:{path:string})=>entry.path==='index.html').before.content,'base64').toString()).toBe('<h1>Old page</h1>');
    expect((await stat(join(backupDir,filename))).mode&0o777).toBe(0o600);
    expect(await s.adapter.applyStep(refreshed(ctxs.find(ctx=>ctx.step.key==='files.release')!))).toMatchObject({state:'succeeded',release:{url:'https://example.com/'}});
    expect(s.renames).toHaveLength(3);
  });
  it('does not call a successful HTTP response proof of the new release',async()=>{
    const s=await subject();const draft=await s.adapter.plan({...s,kind:'publish'});const ctxs=contexts(s,draft);
    for(const ctx of ctxs.slice(0,-1))expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'succeeded'});
    s.fetch.mockImplementation(async()=>new Response('<h1>Old CDN page</h1>'));
    expect(await s.adapter.applyStep(ctxs.at(-1)!)).toMatchObject({state:'failed',error:{reason:'health_check_failed'}});
  });
  it('reconciles a lost final rename answer from exact hashes without replaying a write',async()=>{
    const s=await subject();const draft=await s.adapter.plan({...s,kind:'publish'});const ctxs=contexts(s,draft);
    for(const ctx of ctxs.slice(0,3))expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'succeeded'});
    const rename=s.session.rename;s.session.rename=async(from,to)=>{await rename(from,to);if(to.startsWith('orqestria-release-'))throw new Error('response lost');};
    const release=ctxs[3]!;expect(await s.adapter.applyStep(release)).toEqual({state:'outcome_unknown'});
    expect(release.step.providerOperationId).toBeNull();expect(refreshed(release).step.providerOperationId).toMatch(/^[a-f0-9]{64}$/);
    expect(await s.adapter.inspectOperation(s.target,refreshed(release).step)).toBe('succeeded'); const count=s.renames.length;
    expect(await s.adapter.applyStep(refreshed(release))).toMatchObject({state:'succeeded',release:{url:'https://example.com/'}});expect(s.renames).toHaveLength(count);
  });
  it('leaves a partially applied uncertain release for a decision instead of replaying it',async()=>{
    const s=await subject();const draft=await s.adapter.plan({...s,kind:'publish'});const ctxs=contexts(s,draft);
    for(const ctx of ctxs.slice(0,3))expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'succeeded'});
    const rename=s.session.rename;s.session.rename=async(from,to)=>{await rename(from,to);throw new Error('response lost');};
    const release=ctxs[3]!;expect(await s.adapter.applyStep(release)).toEqual({state:'outcome_unknown'});expect(await s.adapter.inspectOperation(s.target,refreshed(release).step)).toBe('unknown');
    expect(await s.adapter.applyStep(refreshed(release))).toEqual({state:'outcome_unknown'});expect(s.renames).toHaveLength(1);
  });
  it('refuses an externally changed file after backup before replacing anything',async()=>{
    const s=await subject();const draft=await s.adapter.plan({...s,kind:'publish'});const ctxs=contexts(s,draft);
    for(const ctx of ctxs.slice(0,3))expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'succeeded'});
    s.files.set('index.html',Buffer.from('External edit'));expect(await s.adapter.applyStep(ctxs[3]!)).toMatchObject({state:'failed'});
    expect(s.renames).toEqual([]);expect(s.files.get('index.html')?.toString()).toBe('External edit');
  });
  it('restores only backed-up files, preserves new/unrelated files and blocks rollback conflicts',async()=>{
    const s=await subject();await publish(s);const draft=await s.adapter.plan({...s,kind:'rollback'});expect(draft.blockers).toEqual([]);
    const ctxs=contexts(s,draft,'rollback');s.files.set('index.html',Buffer.from('External edit'));
    expect(await s.adapter.applyStep(ctxs[0]!)).toMatchObject({state:'failed'});
    s.files.set('index.html',Buffer.from('<h1>New page</h1>'));
    for(const ctx of ctxs)expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'succeeded'});
    expect(s.files.get('index.html')?.toString()).toBe('<h1>Old page</h1>');expect(s.files.get('assets/app.js')?.toString()).toBe('new code');
    expect(s.files.get('unrelated.txt')?.toString()).toBe('Keep this');expect(s.session.remove).not.toHaveBeenCalled();
  });
  it('retains backups when permission changes, but never reuses them for another host',async()=>{
    const s=await subject();await publish(s);const settings=(s.target.configuration as {files:{policy:{version:number;rollback:string};connection:{host:string}}}).files;
    settings.policy.version++;settings.policy.rollback='allow';expect((await s.adapter.plan({...s,kind:'rollback'})).blockers).toEqual([]);
    settings.connection.host='other.example.com';expect((await s.adapter.plan({...s,kind:'rollback'})).blockers).toContainEqual({code:'files_previous_release_missing'});
  });
  it('preserves same-host backups after credential rotation while invalidating the old approval',async()=>{
    const s=await subject();await publish(s);const old=await s.adapter.plan({...s,kind:'rollback'});const oldContext=contexts(s,old,'rollback')[0]!;
    const connection=(s.target.configuration as {files:{connection:{credentialRef:string;passphraseRef?:string}}}).files.connection;
    connection.credentialRef='file:22222222-2222-2222-2222-222222222222';connection.passphraseRef='file:33333333-3333-3333-3333-333333333333';
    expect(await s.adapter.applyStep(oldContext)).toMatchObject({state:'failed',error:{reason:'plan_changed'}});
    const fresh=await s.adapter.plan({...s,kind:'rollback'});expect(fresh.blockers).toEqual([]);
    for(const ctx of contexts(s,fresh,'rollback'))expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'succeeded'});
    expect(s.files.get('index.html')?.toString()).toBe('<h1>Old page</h1>');
  });
  it('rechecks authority immediately before every remote mutation and blocks a changed plan',async()=>{
    const s=await subject();const draft=await s.adapter.plan({...s,kind:'publish'});const ctxs=contexts(s,draft);
    for(const ctx of ctxs.slice(0,2))expect(await s.adapter.applyStep(ctx)).toMatchObject({state:'succeeded'});
    const upload=ctxs[2]!;upload.authorize=vi.fn().mockImplementationOnce(()=>{}).mockImplementationOnce(()=>{throw new Error('revoked');});
    expect(await s.adapter.applyStep(upload)).toEqual({state:'outcome_unknown'});expect(s.writes).toHaveLength(0);
    (s.target.configuration as {files:{connection:{port:number}}}).files.connection.port=2222;
    expect(await s.adapter.applyStep(ctxs[3]!)).toMatchObject({state:'failed',error:{reason:'plan_changed'}});
  });
});
