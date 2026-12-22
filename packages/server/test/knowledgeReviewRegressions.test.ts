import { afterEach, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, gitSync } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';
import { ROADMAP_RUN_TOKEN_ENV, type RoadmapRunScope } from '../src/roadmap/agentMcp.ts';
const runtimes:Runtime[]=[];afterEach(()=>{for(const rt of runtimes.splice(0))rt.close();});
async function setup(){const dir=scratchDir(),rt=makeRuntime(dir),repo=await makeRepo(dir);runtimes.push(rt);const project=await rt.projects.register({repoPath:repo},'person');return {rt,repo,project};}
it('does not close a captured review after a transitive source changes',async()=>{
 const {rt,repo,project}=await setup();const source=rt.knowledge.writeRevision({projectId:project.id,canonicalKey:'overview',docType:'architecture',title:'Overview',content:'Editorial workflow',provenance:{source:'hub_scan',headSha:gitSync(repo,['rev-parse','HEAD'])!.trim()},actor:'host'}).document;
 const derived=rt.knowledge.writeRevision({projectId:project.id,canonicalKey:'derived',docType:'spec',title:'Approval',content:'Two editors',provenance:{},actor:'host',metadata:{purpose:'reference',sources:[{kind:'document',documentId:source.id,version:1}]}}).document;
 rt.knowledge.flagOutdated({documentId:derived.id,reason:'Check workflow',workItemId:null,runId:null,step:null,actor:'host'});
 const captured=rt.knowledge.captureReview(derived.id);
 writeFileSync(join(repo,'changed.md'),'Three editors');await git(repo,['add','.']);await git(repo,['-c','user.name=t','-c','user.email=t@localhost','-c','commit.gpgsign=false','commit','-qm','changed']);
 expect(rt.knowledge.resolveReview(derived.id,captured,'reviewer')).toBe(0);
 expect(rt.knowledge.outdatedFor(derived.id)).toHaveLength(1);
});
it('keeps late tool reads discoverable when initial context exceeds the manifest prompt budget',async()=>{
 const {rt,project}=await setup(); const work=rt.workItems.create({projectId:project.id,type:'task',title:'Stock reservations'},'person');
 rt.db.prepare("INSERT INTO runs(id,project_id,work_item_id,template,phases,state,created_at,updated_at) VALUES('manifest-run',?,?,'small','[]','active','2026','2026')").run(project.id,work.id);
 rt.db.prepare("INSERT INTO phase_attempts(id,run_id,phase,attempt,state,created_at,updated_at) VALUES('manifest-attempt','manifest-run','implementation',1,'executing','2026','2026')").run();
 rt.knowledge.recordRead(project.id,'manifest-attempt',{reason:'initial_context',refs:Array.from({length:120},(_,i)=>({documentId:`large-document-${i}`,version:1,contentHash:'a'.repeat(64),complete:true}))});
 rt.knowledge.recordRead(project.id,'manifest-attempt',{reason:'tool_read',documentId:'late-source',version:7,sectionId:'section',offset:0,deliveredChars:10});
 expect(rt.knowledge.readManifestBlock('manifest-attempt')).toContain('late-source');
});

it('keeps a rewrite unverified when the host did not establish source reads',async()=>{
 const {rt,project,repo}=await setup();const doc=rt.knowledge.writeRevision({projectId:project.id,canonicalKey:'unread',docType:'spec',title:'Rule',content:'New claim',provenance:{},actor:'host',sourceVerified:false,metadata:{purpose:'reference',sources:[{kind:'repository',commit:gitSync(repo,['rev-parse','HEAD'])!.trim()}]}}).document;
 expect(rt.knowledge.metadata(doc.id).freshness).toBe('unknown');
});
it('stores captured source evidence when unchanged text is explicitly revalidated',async()=>{
 const {rt,repo,project}=await setup();const doc=rt.knowledge.writeRevision({projectId:project.id,canonicalKey:'stable',docType:'spec',title:'Stable rule',content:'Two editors',provenance:{},actor:'host',metadata:{purpose:'reference',sources:[{kind:'repository',commit:gitSync(repo,['rev-parse','HEAD'])!.trim()}]}}).document;
 writeFileSync(join(repo,'change.md'),'New code');await git(repo,['add','.']);await git(repo,['-c','user.name=t','-c','user.email=t@localhost','-c','commit.gpgsign=false','commit','-qm','changed']);
 const captured=rt.knowledge.captureReview(doc.id);rt.knowledge.revalidateOutdated(doc.id,'unused','host',captured);
 expect(rt.knowledge.metadata(doc.id).freshness).toBe('current');expect(rt.knowledge.getDocument(doc.id).currentVersion).toBe(2);
});
it('rejects committed credential and private-key paths before registration',async()=>{
 const {rt,repo,project}=await setup();for(const path of ['credentials.json','id_ed25519','server.key'])writeFileSync(join(repo,path),'private fixture');
 await git(repo,['add','.']);await git(repo,['-c','user.name=t','-c','user.email=t@localhost','-c','commit.gpgsign=false','commit','-qm','fixture']);
 for(const path of ['credentials.json','id_ed25519','server.key'])expect(()=>rt.knowledge.registerRepositorySource(project.id,{path,title:'Source'},'person')).toThrow();
});
it('bounds heading metadata while preserving the exact source section',async()=>{
 const {rt,project}=await setup();const content='# '+ 'Long heading '.repeat(8000)+'\nBody';
 const doc=rt.knowledge.createDocument({projectId:project.id,docType:'spec',title:'Contract',content},'person').document;
 const index=rt.knowledge.readDocument(project.id,doc.id,{version:1});expect(JSON.stringify(index).length).toBeLessThan(8000);
 expect(rt.knowledge.readDocument(project.id,doc.id,{version:1,sectionId:index.sections[0]!.id,limit:10}).content).toBe(content.slice(0,10));
});
it('gives a recovery reply only project-bound knowledge reads and revokes them with its authority',async()=>{
 const {rt,project}=await setup();const agent=rt.agents.create({name:'Reviewer',role:'Reviewer',provider:'claude-code'},'test');
 rt.db.prepare("INSERT INTO chat_conversations(id,project_id,agent_id,title,created_by,created_at,updated_at) VALUES('recovery-chat',?,?,'Recovery','test','now','now')").run(project.id,agent.id);
 rt.db.prepare("INSERT INTO chat_messages(id,conversation_id,role,author,agent_id,status,provider,created_at) VALUES('recovery-reply','recovery-chat','assistant',?,?,'running','claude-code','now')").run(agent.name,agent.id);
 rt.roadmapAgent.listening(34567);let current=true;
 const scope={mode:'read_only',owner:{type:'chat_reply',conversationId:'recovery-chat',messageId:'recovery-reply'},knowledgeChat:{isCurrent:()=>current}} as RoadmapRunScope;
 const grant=rt.roadmapAgent.runAccess(agent,project.id,project.repoPath,scope);expect(grant).not.toBeNull();
 expect(grant!.server.tools).toEqual(['read_decision','search_knowledge','read_knowledge']);
 const ctx=rt.roadmapAgent.contextFor(grant!.codex.env![ROADMAP_RUN_TOKEN_ENV]!)!;
 await expect(rt.roadmapAgent.call(ctx,'read_design',{})).rejects.toMatchObject({code:'forbidden'});
 expect(await rt.roadmapAgent.call(ctx,'search_knowledge',{})).toHaveProperty('items');
 await expect(rt.roadmapAgent.applyDesignForReply(project.id,'recovery-chat','recovery-reply',{action:'propose_design_update',expectedVersion:0,content:'# Unauthorized',reason:'Not a direct user request'})).rejects.toMatchObject({code:'unauthorized'});
 const isolated=await rt.mcp.forKnowledgeDecision(agent,project.id,project.repoPath,scope);
 expect(Object.keys(isolated.run!.claude!.definitions)).toEqual(['orqestria_roadmap']);
 current=false;expect(rt.roadmapAgent.contextFor(grant!.codex.env![ROADMAP_RUN_TOKEN_ENV]!)).toBeNull();isolated.release?.();
});
