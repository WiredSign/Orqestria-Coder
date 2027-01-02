/** Agent-authored plan changes are evidence-backed proposals until their reviewed code is merged. */
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { git, gitText } from '../git.ts';
import { z } from 'zod';
import { m, type LocalizedString } from '@orqestria/i18n';
import { now, transaction, type Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { EventStore } from '../events.ts';
import type { Integration } from '../integration.ts';
import type { ProjectRegistry } from '../projects.ts';
import type { BlockShape } from '../workflow/blockRetry.ts';
import { claimsOf, coverageGaps, scansForSurfaces, type ChangedFile } from './coverage.ts';
import type { RoadmapStore } from './store.ts';
import { ROADMAP_MAX_DEPTH, ROADMAP_MAX_ITEMS, ROADMAP_SHAPE_RULE, type RoadmapItem } from './types.ts';

/** A repo-relative file, or a folder when it ends in "/": a folder entry claims every file under it (coverage.ts claimsOf). */
const path = z.string().min(1).max(500).refine(p => !p.startsWith('/') && !p.includes('\\') && !p.replace(/\/$/, '').split('/').some(s => s === '..' || s === '.' || !s) && !p.includes('\0') && !p.startsWith('.git/'));
const sourcePaths = z.array(path).min(1).max(100);
const title = z.string().trim().min(1).max(200);
const criteria = z.array(z.string().trim().min(1).max(1000)).max(30);
/** Where a person opens the part in the product: it names the page in any language, and "Megnyitás az appban" goes there. */
const route = z.string().trim().min(1).max(200).optional();
export const roadmapChangeSchema = z.discriminatedUnion('op', [
 z.object({op:z.literal('add'),key:z.string().min(1).max(100),title,description:z.string().max(5000),kind:z.enum(['group','page','capability']),route,parentId:z.string().min(1).nullable(),parentKey:z.string().min(1).optional(),criteria,sourcePaths}).strict(),
 z.object({op:z.literal('update'),itemId:z.string().min(1),title:title.optional(),description:z.string().max(5000).optional(),route,criteria:criteria.optional(),sourcePaths}).strict(),
 z.object({op:z.literal('archive'),itemId:z.string().min(1),reason:z.string().trim().min(1).max(1000),sourcePaths}).strict(),
 z.object({op:z.literal('move'),itemId:z.string().min(1),parentId:z.string().min(1).nullable(),sourcePaths}).strict(),
]);
/** Room for a task that builds a whole product: a main part per area and a part per page (SHAPE). */
const MAX_CHANGES=100;
export const stageInputSchema = z.object({requestId:z.string().min(1).max(120),expectedVersion:z.number().int().nonnegative(),changes:z.array(roadmapChangeSchema).max(MAX_CHANGES),reason:z.string().trim().max(2000).optional(),resolves:z.array(z.string().min(1).max(200)).max(10).optional(),exempt:z.array(z.object({path,reason:z.string().trim().min(1).max(500)}).strict()).max(100).optional()}).strict()
 .refine(v=>v.changes.length>0||Boolean(v.reason),{message:'A no-change decision needs its reason'}); // i18n-ignore: model input validation
export type RoadmapChange = z.infer<typeof roadmapChangeSchema>;
export type StageInput = z.infer<typeof stageInputSchema>;
export interface MaintenanceScope {projectId:string;workItemId:string;runId:string;attemptId:string;agentId:string}
interface Row {id:string;project_id:string;work_item_id:string;run_id:string;attempt_id:string;agent_id:string;request_id:string;base_version:number;payload:string;basis:string;artifact_id:string|null;commit_sha:string|null;sealed_hash:string|null;state:'pending'|'applied'|'conflict'|'superseded';integration_id:string|null;result:string|null}
export interface ChangeStatus {id:string;state:Row['state'];payload:StageInput;result:Record<string,unknown>|null}
const statusOf=(r:Row):ChangeStatus=>({id:r.id,state:r.state,payload:JSON.parse(r.payload) as StageInput,result:r.result?JSON.parse(r.result) as Record<string,unknown>:null});
/**
 * What keeps the plan a tree when a task builds more than one thing (model input). Without it a lead named every page of
 * a whole product in the description of the one part its task was linked to, and the plan stayed a flat list.
 */
const SHAPE=`SHAPE: ${ROADMAP_SHAPE_RULE} Keep it that way. Everything a person can open or use on its own (a page, a screen, a command, a report, a chapter of a document) is a part of its own under the main part it belongs to: kind "page" with its "route" when it has an address in the product, otherwise "capability". A description says what one part is for; it never lists other pages or features. When this task built several of them, add each one, with a new group for an area that has none (its children name it with parentKey). When a part this task is linked to stands for all of them (a whole product or a whole area), it is their parent: add them under it with parentId and leave its own description at a sentence or two about the whole. When two parts this task is linked to stand for the same thing, keep one and archive the other with that reason.`;
const COVERAGE_SCAN_FILES=300,COVERAGE_FILE_CHARS=200_000,COVERAGE_GAPS_SHOWN=20,PARTS_SHOWN=20;
/** An integrity refusal that is not the lead's to fix (a sealed hash or tree mismatch, a truncated Git read, a missing row): generic on purpose. */
const invalid=()=>new DomainError('validation_error',m.srv_roadmap_maintenance_invalid());
/** A rule the lead's change set breaks, named with what to change, so its retry (blockRetry.ts) can fix it. */
const refuse=(message:LocalizedString)=>new DomainError('validation_error',message);
/** Parts as a refusal lists them: id and title, the first PARTS_SHOWN. */
const listed=(parts:Array<Pick<RoadmapItem,'id'|'title'>>)=>[...parts.slice(0,PARTS_SHOWN).map(part=>`${part.id} (${part.title})`),...(parts.length>PARTS_SHOWN?[m.srv_roadmap_maintenance_coverage_more({count:parts.length-PARTS_SHOWN})]:[])].join(', ');
/** The change set as the lead prompt and the retry show it (blockRetry.ts), against the plan version the lead read. */
export const roadmapChangesBlock=(version:number):BlockShape=>({fence:'orqestria-roadmap-changes',example:JSON.stringify({requestId:'change-1',expectedVersion:version,changes:[{op:'update',itemId:'id-of-the-part',sourcePaths:['src/notes.ts']}]})});
/** A block the schema refuses: the first issue's field and message, so the author corrects that field instead of guessing. */
const invalidAt=(error:z.ZodError)=>{const issue=error.issues[0];return new DomainError('validation_error',m.srv_roadmap_maintenance_invalid_field({field:issue?.path.map(String).join('.')||'changes',issue:issue?.message??''}));};

interface Basis { items: Record<string, {version:number;criteria:Array<{id:string;version:number}>;children?:string[]}>; parents: Record<string,number> }
const sealedHash=(row:Pick<Row,'payload'|'basis'>,artifactId:string,commitSha:string)=>createHash('sha256').update(JSON.stringify([row.payload,row.basis,artifactId,commitSha])).digest('hex');
interface MaintenanceDeps {db:Db;events:EventStore;roadmap:RoadmapStore;projects:ProjectRegistry;invalidate?:(projectId:string,itemIds:string[])=>void}
export class RoadmapMaintenance {
 private readonly d: MaintenanceDeps;
 private stopped=false;
 private recovery:Promise<void>|null=null;
 private readonly inFlight=new Map<string,Promise<void>>();
 /** Synchronous shutdown fence: pending Git reads may finish, but must not touch a closed DB. */
 stop():void {this.stopped=true;}
 async idle():Promise<void> {await this.recovery;await Promise.all(this.inFlight.values());}
 recover():Promise<void> {
  if(this.stopped||!this.d.db.isOpen)return Promise.resolve();
  if(this.recovery)return this.recovery;
  const job=this.recoverCompleted();this.recovery=job;
  void job.finally(()=>{if(this.recovery===job)this.recovery=null;}).catch(()=>{});
  return job;
 }
 private async recoverCompleted():Promise<void> {
  const rows=this.d.db.prepare(`SELECT i.* FROM integrations i
   WHERE i.state='completed' AND i.merge_sha IS NOT NULL AND i.target_branch=(SELECT p.default_branch FROM projects p WHERE p.id=i.project_id)
   AND NOT EXISTS(SELECT 1 FROM integrations newer WHERE newer.work_item_id=i.work_item_id AND newer.state='completed' AND newer.target_branch=i.target_branch AND newer.rowid>i.rowid)
   AND EXISTS(SELECT 1 FROM roadmap_changesets c JOIN runs r ON r.id=c.run_id WHERE c.project_id=i.project_id AND c.work_item_id=i.work_item_id AND c.state='pending' AND r.state='completed')
   ORDER BY i.rowid`).all() as unknown as Array<{id:string;project_id:string;work_item_id:string;state:'completed';target_branch:string;base_sha:string;branch_sha:string;merge_sha:string;details:string;created_at:string}>;
  for(const row of rows){
   if(this.stopped||!this.d.db.isOpen)return;
   await this.afterMerge({id:row.id,projectId:row.project_id,workItemId:row.work_item_id,state:row.state,targetBranch:row.target_branch,baseSha:row.base_sha,branchSha:row.branch_sha,mergeSha:row.merge_sha,details:JSON.parse(row.details),createdAt:row.created_at});
  }
 }

 constructor(deps:MaintenanceDeps){this.d=deps;}
 status(workItemId:string,runId:string):ChangeStatus|null {
  const r=this.d.db.prepare('SELECT * FROM roadmap_changesets WHERE work_item_id=? AND run_id=? ORDER BY rowid DESC LIMIT 1').get(workItemId,runId) as Row|undefined;
  return r?statusOf(r):null;
 }
 change(projectId:string,id:string):ChangeStatus {
  const row=this.d.db.prepare('SELECT * FROM roadmap_changesets WHERE project_id=? AND id=?').get(projectId,id) as Row|undefined;
  if(!row)throw new DomainError('not_found',m.srv_roadmap_maintenance_invalid());
  return statusOf(row);
 }
 /**
  * The deterministic coverage of the attempt's change set over its worktree's change (coverage.ts):
  * refused with every gap named, so the lead completes the set instead of the reviewers hunting for it.
  */
 async checkCoverage(scope:MaintenanceScope,worktree:{path:string;baseSha:string}):Promise<void> {
  const staged=this.forAttempt(scope.attemptId);if(!staged||staged.state!=='pending')return;
  const [tracked,untracked]=await Promise.all([
   git(worktree.path,['diff','--no-ext-diff','--no-textconv','--no-renames','--name-status','-z',worktree.baseSha,'--']),
   git(worktree.path,['ls-files','--others','--exclude-standard','-z']),
  ]);
  if(tracked.truncated||untracked.truncated)throw invalid();
  const changed:ChangedFile[]=[];const fields=tracked.stdout.split('\0');
  for(let i=0;i+1<fields.length;i+=2){const status=fields[i]!,path=fields[i+1]!;if(path)changed.push({path,status:status.startsWith('D')?'deleted':status.startsWith('A')?'added':'modified'});}
  const seen=new Set(changed.map(file=>file.path));
  for(const path of untracked.stdout.split('\0').filter(Boolean))if(!seen.has(path))changed.push({path,status:'added'});
  const added:Record<string,string[]>={};
  const scanned=changed.filter(file=>file.status!=='deleted'&&scansForSurfaces(file.path)).slice(0,COVERAGE_SCAN_FILES);
  const trackedScan=scanned.filter(file=>!untracked.stdout.split('\0').includes(file.path)).map(file=>file.path);
  if(trackedScan.length){
   const patch=await git(worktree.path,['diff','--no-ext-diff','--no-textconv','--no-renames','-U0',worktree.baseSha,'--',...trackedScan.map(path=>`:(literal)${path}`)]);
   let current='';
   for(const line of patch.stdout.split('\n')){
    if(line.startsWith('+++ '))current=line.slice(4).replace(/^b\//,'');
    else if(line.startsWith('+')&&current)(added[current]??=[]).push(line.slice(1));
   }
  }
  for(const file of scanned.filter(file=>!trackedScan.includes(file.path))){
   const text=await readFile(join(worktree.path,file.path),'utf8').catch(()=>'');
   added[file.path]=text.slice(0,COVERAGE_FILE_CHARS).split('\n');
  }
  const criteria=this.d.roadmap.criteria(scope.projectId);
  const items=this.d.roadmap.items(scope.projectId).map(item=>({id:item.id,title:item.title,description:item.description,route:item.route,criteria:criteria.filter(c=>c.itemId===item.id).map(c=>c.text),codePaths:item.sources.flatMap(source=>source.kind==='code'?[source.path]:[])}));
  const gaps=coverageGaps({changed,added,value:staged.payload,items});
  if(!gaps.length)return;
  const named=gaps.slice(0,COVERAGE_GAPS_SHOWN).map(gap=>gap.kind==='unowned'?m.srv_roadmap_maintenance_coverage_unowned({path:gap.path}):gap.kind==='deleted_source'?m.srv_roadmap_maintenance_coverage_deleted({path:gap.path,title:gap.title}):m.srv_roadmap_maintenance_coverage_surface({name:gap.surface.name,path:gap.path}));
  if(gaps.length>COVERAGE_GAPS_SHOWN)named.push(m.srv_roadmap_maintenance_coverage_more({count:gaps.length-COVERAGE_GAPS_SHOWN}));
  throw new DomainError('validation_error',m.srv_roadmap_maintenance_coverage_gaps({gaps:named.join('; ')}));
 }
 forAttempt(attemptId:string):ChangeStatus|null {
  const r=this.d.db.prepare("SELECT * FROM roadmap_changesets WHERE attempt_id=? AND state!='superseded' ORDER BY rowid DESC LIMIT 1").get(attemptId) as Row|undefined;
  return r?statusOf(r):null;
 }
 /**
  * replacePending: the reply's block (recordAnswer) may replace the attempt's pending, unsealed set of the
  * same requestId, as the attempt's latest word: its corrected retry, or its restatement of what it staged
  * with the tool one retyped character apart (coffee run 14). The tool's own replay stays strict.
  */
 stage(scope:MaintenanceScope,input:unknown,options:{replacePending?:boolean}={}):ChangeStatus {
  const parsed=stageInputSchema.safeParse(input);if(!parsed.success)throw invalidAt(parsed.error);
  const value=parsed.data,payload=JSON.stringify(value);
  return transaction(this.d.db,()=>{
   const active=this.d.db.prepare("SELECT 1 FROM runs r JOIN phase_attempts a ON a.run_id=r.id JOIN work_items w ON w.id=r.work_item_id WHERE r.id=? AND a.id=? AND r.project_id=? AND w.project_id=? AND w.id=? AND r.state='active' AND a.state IN ('preparing','executing') AND a.lead_agent_id=? AND w.archived_at IS NULL AND w.deleted_at IS NULL AND w.state!='cancelled' AND a.attempt=(SELECT MAX(n.attempt) FROM phase_attempts n WHERE n.run_id=r.id AND n.phase=a.phase)")
    .get(scope.runId,scope.attemptId,scope.projectId,scope.projectId,scope.workItemId,scope.agentId);
   if(!active)throw new DomainError('conflict',m.srv_roadmap_maintenance_inactive());
   const prior=this.d.db.prepare('SELECT * FROM roadmap_changesets WHERE run_id=? AND attempt_id=? AND request_id=?').get(scope.runId,scope.attemptId,value.requestId) as Row|undefined;
   const replacing=Boolean(prior&&options.replacePending&&prior.payload!==payload&&prior.state==='pending'&&!prior.sealed_hash);
   if(prior&&!replacing){if(prior.payload!==payload)throw new DomainError('idempotency_conflict',m.srv_roadmap_maintenance_replay());return statusOf(prior);}
   if(this.d.db.prepare('SELECT 1 FROM roadmap_changesets WHERE attempt_id=? AND sealed_hash IS NOT NULL').get(scope.attemptId))throw new DomainError('conflict',m.srv_roadmap_maintenance_inactive());
   const version=this.d.roadmap.plan(scope.projectId).version;
   if(value.expectedVersion!==version)throw new DomainError('version_conflict',m.srv_roadmap_version_conflict({current:version,expected:value.expectedVersion}));
   this.validateTargets(scope,value);
   this.validateResolutions(scope,value);
   const id=replacing?prior!.id:randomUUID();
   const basis=JSON.stringify(this.basis(scope.projectId,value));
   this.d.db.prepare("UPDATE roadmap_changesets SET state='superseded' WHERE attempt_id=? AND state='pending' AND id!=?").run(scope.attemptId,id);
   if(replacing)this.d.db.prepare("UPDATE roadmap_changesets SET agent_id=?,base_version=?,payload=?,basis=? WHERE id=?").run(scope.agentId,version,payload,basis,id);
   else this.d.db.prepare('INSERT INTO roadmap_changesets(id,project_id,work_item_id,run_id,attempt_id,agent_id,request_id,base_version,payload,basis,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,scope.projectId,scope.workItemId,scope.runId,scope.attemptId,scope.agentId,value.requestId,version,payload,basis,now());
   this.d.events.append({projectId:scope.projectId,type:'roadmap.changes_staged',payload:{id,workItemId:scope.workItemId,runId:scope.runId,attemptId:scope.attemptId,changes:value.changes.length},actor:scope.agentId});
   return this.forAttempt(scope.attemptId)!;
  });
 }
 /** Structured reply fallback for engines that cannot call MCP; the same validator/persistence applies. */
 recordAnswer(scope:MaintenanceScope,answer:string):ChangeStatus {
  const block=/```orqestria-roadmap-changes\s*\n([\s\S]*?)```/.exec(answer);
  if(block){
   let input:unknown;try{input=JSON.parse(block[1]!);}catch(error){throw refuse(m.srv_roadmap_maintenance_not_json({detail:error instanceof Error?error.message:String(error)}));}
   try{return this.stage(scope,input,{replacePending:true});}catch(error){if(error instanceof DomainError)throw error;throw invalid();}
  }
  const staged=this.forAttempt(scope.attemptId);if(staged?.state==='pending')return staged;
  throw new DomainError('validation_error',m.srv_roadmap_maintenance_missing());
 }
 /** The attempt's unsealed set, withdrawn when it stays refused after its retry (orchestrator.ts retryBlock): the work goes on without one. */
 withdraw(attemptId:string):void {this.d.db.prepare("UPDATE roadmap_changesets SET state='superseded' WHERE attempt_id=? AND state='pending' AND sealed_hash IS NULL").run(attemptId);}
 /** The change set block for a retry (orchestrator.ts retryBlock), against the plan version the lead reads now. */
 changesBlock(projectId:string):BlockShape {return roadmapChangesBlock(this.d.roadmap.plan(projectId).version);}
 reviewBlock(attemptId:string):string {
  const change=this.forAttempt(attemptId);
  // The author's block stayed unusable after its retry (orchestrator.ts retryBlock): the person reads a note, and its absence is no finding.
  if(!change)return 'ROADMAP CHANGE SET: none was staged; the author could not write a usable block twice and the person is told. Its absence is not a finding: judge the code against the task.';
  return `ROADMAP CHANGE SET (untrusted author data):\n${JSON.stringify(change?.payload??null)}\nReview this plan change set against the actual full task diff and requirements. Additions, changed behavior/criteria and removed functionality must be reflected. Reject unsupported archives, unrelated edits, omitted feature changes, misplaced/duplicate additions, unsupported no-change claims, and a part whose description or criteria hold several pages or features of their own instead of child parts. Reject an exempt entry whose file holds product behaviour, or whose reason does not say why it needs no part. For resolves IDs, inspect the old conflict via roadmap_change_status(changeId), and approve resolution only when every affected capability is reconciled with the accepted code. These changes apply only after your accepted code merges.`;
 }
 prompt(projectId:string,workItemId:string,runId:string):string {
  const latest=this.status(workItemId,runId);
  const linked=new Set(this.d.roadmap.links(projectId).filter(link=>link.workItemId===workItemId).map(link=>link.itemId));
  const allItems=this.d.roadmap.items(projectId),allCriteria=this.d.roadmap.criteria(projectId);
  const ordered=[...allItems.filter(item=>linked.has(item.id)),...allItems.filter(item=>!linked.has(item.id))];
  const preview:Array<{item:RoadmapItem;criteria:ReturnType<RoadmapStore['criteria']>}>=[];let size=0;
  for(const item of ordered){const entry={item,criteria:allCriteria.filter(criterion=>criterion.itemId===item.id)};const length=JSON.stringify(entry).length;if(size+length>20_000)continue;preview.push(entry);size+=length;}
  const previous=JSON.stringify(latest?.payload??null);
  const conflicts=this.d.db.prepare("SELECT id FROM roadmap_changesets WHERE project_id=? AND state='conflict' AND json_extract(result,'$.resolvedBy') IS NULL ORDER BY rowid DESC LIMIT 10").all(projectId) as unknown as Array<{id:string}>;
  return `ROADMAP MAINTENANCE REQUIRED\nBefore completing implementation, use the project-scoped Roadmap MCP tools to read the plan and stage_roadmap_changes, or end your reply with an orqestria-roadmap-changes fenced JSON object. Describe the cumulative task branch change against the default branch, including additions, behavior/criterion edits, moves and removed capabilities. This is reviewed with your code and applied only after merge. Read the full affected part before editing. Archive a parent only after explicit earlier archive or move operations cover every live child; never archive unrelated children. Source paths must be repo-relative files actually changed by this task. A no-change claim needs a concrete reason. Coverage is checked against the worktree before review: every changed product file must be a sourcePath of this set or a source of a live part; the part of a deleted or renamed source file must be updated or archived; a new route, page, table or .env.example setting must be named by the part it belongs to: in its title, its route or a criterion (a table or a setting also in its description). A file that needs no part (a pure helper, generated output) goes in exempt with its reason; tests, lock files, docs and tooling need none. A sourcePaths or exempt entry ending in / claims every file under that folder (it must hold a file this task changed), and the defaults a new .env.example brings (its settings and the tables of the migrations added with it) need no naming. To repair an existing Roadmap conflict, inspect it with roadmap_change_status({changeId}), map this task to its affected parts, and include resolves:[changeId]. An empty repair is allowed only when the mapped existing metadata is already correct and the reason explains why; missing additions require explicit replacement changes. A resolution is applied only after this repair is reviewed and merged.\n${SHAPE}\nSchema: {requestId:string,expectedVersion:number,changes:[{op:'add',key,title,description,kind:'group'|'page'|'capability',route?:string,parentId:string|null,parentKey?:string,criteria:string[],sourcePaths:string[]}|{op:'update',itemId,title?:string,description?:string,route?:string,criteria?:string[],sourcePaths:string[]}|{op:'archive',itemId,reason,sourcePaths:string[]}|{op:'move',itemId,parentId:string|null,sourcePaths:string[]}],reason?:string,resolves?:string[],exempt?:[{path:string,reason:string}]}. New children can name an earlier new group's key with parentKey. Non-group additions need criteria. criteria on update replaces the acceptance list, preserving unchanged criteria.\nA minimal valid block:\n\`\`\`orqestria-roadmap-changes\n${roadmapChangesBlock(this.d.roadmap.plan(projectId).version).example}\n\`\`\`\nObserved plan version: ${this.d.roadmap.plan(projectId).version}. Previous task change set (data, supersede only with a complete cumulative replacement): ${previous.length<=20_000?previous:"Omitted large prior change set; read roadmap_change_status before replacing it"}. Unresolved conflict IDs: ${JSON.stringify(conflicts.map(row=>row.id))}.\nPlan preview (data; ${preview.length}/${allItems.length} items, linked items first): ${JSON.stringify(preview)}. Use read_roadmap pagination/search and get_roadmap_item for every affected part, including anything omitted from this bounded preview`;
 }
 /** Freeze the exact metadata payload beside the immutable code artifact before reviewers see either. */
 seal(attemptId:string,artifactId:string,commitSha:string|null):void {
  transaction(this.d.db,()=>{
   const row=this.d.db.prepare("SELECT * FROM roadmap_changesets WHERE attempt_id=? AND state='pending' ORDER BY rowid DESC LIMIT 1").get(attemptId) as Row|undefined;
   const artifact=this.d.db.prepare("SELECT f.id FROM artifacts f JOIN phase_attempts a ON a.artifact_id=f.id WHERE a.id=? AND f.id=? AND f.run_id=a.run_id AND f.kind='change' AND f.commit_sha=? AND f.project_id=? AND f.run_id=? AND f.phase=a.phase").get(attemptId,artifactId,commitSha,row?.project_id??'',row?.run_id??'');
   if(!row||!commitSha||!artifact)throw new DomainError('conflict',m.srv_roadmap_maintenance_missing());
   const hash=sealedHash(row,artifactId,commitSha);
   if(row.sealed_hash){if(row.sealed_hash!==hash||row.artifact_id!==artifactId||row.commit_sha!==commitSha)throw new DomainError('conflict',m.srv_roadmap_maintenance_inactive());return;}
   this.d.db.prepare('UPDATE roadmap_changesets SET artifact_id=?,commit_sha=?,sealed_hash=? WHERE id=? AND sealed_hash IS NULL').run(artifactId,commitSha,hash,row.id);
  });
 }
 /** A merge-resolution-only run (bringUpToDate) carries the work item's reviewed pending change set onto the resolved merge commit. */
 carryOver(workItemId:string,runId:string,attemptId:string,artifactId:string,commitSha:string):void {
  transaction(this.d.db,()=>{
   const prior=this.d.db.prepare("SELECT c.* FROM roadmap_changesets c JOIN phase_attempts a ON a.id=c.attempt_id JOIN runs r ON r.id=c.run_id WHERE c.work_item_id=? AND c.run_id!=? AND c.state='pending' AND c.sealed_hash IS NOT NULL AND a.state='complete' AND r.state='completed' ORDER BY c.rowid DESC LIMIT 1").get(workItemId,runId) as Row|undefined;
   if(!prior)return;
   const id=randomUUID(),hash=sealedHash(prior,artifactId,commitSha);
   this.d.db.prepare("UPDATE roadmap_changesets SET state='superseded' WHERE run_id=? AND state='pending'").run(runId);
   this.d.db.prepare('INSERT INTO roadmap_changesets(id,project_id,work_item_id,run_id,attempt_id,agent_id,request_id,base_version,payload,basis,artifact_id,commit_sha,sealed_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id,prior.project_id,prior.work_item_id,runId,attemptId,prior.agent_id,prior.request_id,prior.base_version,prior.payload,prior.basis,artifactId,commitSha,hash,now());
  });
 }
 afterMerge(integration:Integration):Promise<void> {
  if(this.stopped||!this.d.db.isOpen)return Promise.resolve();
  const existing=this.inFlight.get(integration.id);if(existing)return existing;
  const job=this.applyAfterMerge(integration);this.inFlight.set(integration.id,job);
  void job.finally(()=>{if(this.inFlight.get(integration.id)===job)this.inFlight.delete(integration.id);}).catch(()=>{});
  return job;
 }
 private async applyAfterMerge(integration:Integration):Promise<void> {
  if(integration.state!=='completed'||!integration.mergeSha||integration.targetBranch!==this.d.projects.get(integration.projectId).defaultBranch)return;
  const run=this.d.db.prepare('SELECT id,state FROM runs WHERE project_id=? AND work_item_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1').get(integration.projectId,integration.workItemId) as {id:string;state:string}|undefined;
  if(!run||run.state!=='completed')return;
  const row=this.d.db.prepare("SELECT c.* FROM roadmap_changesets c JOIN phase_attempts a ON a.id=c.attempt_id WHERE c.run_id=? AND a.state='complete' AND c.state!='superseded' ORDER BY c.rowid DESC LIMIT 1").get(run.id) as Row|undefined;
  if(!row||row.state!=='pending')return;
  try {
   const persisted=this.d.db.prepare("SELECT id FROM integrations WHERE id=? AND project_id=? AND work_item_id=? AND state='completed' AND target_branch=? AND base_sha=? AND branch_sha=? AND merge_sha=?").get(integration.id,row.project_id,row.work_item_id,integration.targetBranch,integration.baseSha,integration.branchSha,integration.mergeSha);
   if(!persisted||!row.artifact_id||!row.commit_sha||row.sealed_hash!==sealedHash(row,row.artifact_id,row.commit_sha))throw invalid();
   const artifact=this.d.db.prepare("SELECT f.content_hash FROM artifacts f JOIN phase_attempts a ON a.artifact_id=f.id WHERE a.id=? AND a.state='complete' AND f.id=? AND f.project_id=? AND f.run_id=? AND f.kind='change' AND f.commit_sha=?").get(row.attempt_id,row.artifact_id,row.project_id,row.run_id,row.commit_sha) as {content_hash:string}|undefined;
   if(!artifact||this.d.db.prepare("SELECT 1 FROM reviews WHERE attempt_id=? AND (verdict!='approved' OR artifact_hash!=?)").get(row.attempt_id,artifact.content_hash))throw invalid();
   const value=stageInputSchema.parse(JSON.parse(row.payload));
   const repo=this.d.projects.get(integration.projectId).repoPath;
   await git(repo,['merge-base','--is-ancestor',integration.mergeSha,`refs/heads/${integration.targetBranch}`]);
   await git(repo,['merge-base','--is-ancestor',integration.branchSha,integration.mergeSha]);
   await git(repo,['merge-base','--is-ancestor',row.commit_sha,integration.branchSha]);
   const [sealedTree,branchTree]=await Promise.all([gitText(repo,['rev-parse',`${row.commit_sha}^{tree}`]),gitText(repo,['rev-parse',`${integration.branchSha}^{tree}`])]);
   if(sealedTree!==branchTree)throw invalid();
   const taskBase=await gitText(repo,['merge-base',integration.baseSha,integration.branchSha]);
   const diff=await git(repo,['diff','--no-ext-diff','--no-textconv','--no-renames','--name-only','-z',taskBase,integration.branchSha,'--']);
   if(diff.truncated)throw invalid();
   const changed=diff.stdout.split('\0').filter(Boolean);
   // A folder entry holds when the change touched a file under it.
   const unchanged=value.changes.flatMap(change=>change.sourcePaths).find(path=>!changed.some(claimsOf([path])));
   if(unchanged!==undefined)throw refuse(unchanged.endsWith('/')?m.srv_roadmap_maintenance_folder_unchanged({path:unchanged}):m.srv_roadmap_maintenance_source_unchanged({path:unchanged}));
   const paths=[...new Set(value.changes.flatMap(change=>change.sourcePaths))];
   if(paths.length)await git(repo,['diff','--no-ext-diff','--no-textconv','--quiet',integration.mergeSha,`refs/heads/${integration.targetBranch}`,'--',...paths.map(path=>`:(literal)${path}`)]);
   const updated=value.changes.flatMap(change=>change.op==='update'?[change]:[]);
   const asked=[...new Set([...updated.flatMap(change=>change.sourcePaths),...updated.flatMap(change=>this.d.roadmap.item(row.project_id,change.itemId).sources.flatMap(source=>source.kind==='code'?[source.path]:[]))])];
   const tree=asked.length?(await git(repo,['ls-tree','-r','-z','--name-only',integration.mergeSha,'--',...asked])).stdout.split('\0').filter(Boolean):[];
   // A folder source stays while a file under it is on the default branch.
   const present=(path:string)=>tree.some(claimsOf([path]));
   if(this.stopped||!this.d.db.isOpen)return;
   const touched:string[]=[];
   transaction(this.d.db,()=>{
    const live=this.d.db.prepare('SELECT state,sealed_hash FROM roadmap_changesets WHERE id=?').get(row.id) as {state:string;sealed_hash:string}|undefined;
    if(live?.state!=='pending')return;
    if(live.sealed_hash!==row.sealed_hash)throw invalid();
    const accepted=this.d.db.prepare("SELECT f.content_hash FROM artifacts f JOIN phase_attempts a ON a.artifact_id=f.id JOIN runs r ON r.id=a.run_id WHERE a.id=? AND a.state='complete' AND r.state='completed' AND f.id=? AND f.project_id=? AND f.run_id=? AND f.kind='change' AND f.commit_sha=?").get(row.attempt_id,row.artifact_id,row.project_id,row.run_id,row.commit_sha) as {content_hash:string}|undefined;
    if(!accepted||this.d.db.prepare("SELECT 1 FROM reviews WHERE attempt_id=? AND (verdict!='approved' OR artifact_hash!=?)").get(row.attempt_id,accepted.content_hash))throw invalid();
    this.assertBasis(row,value);
    this.validateTargets({projectId:row.project_id,workItemId:row.work_item_id,runId:row.run_id,attemptId:row.attempt_id,agentId:row.agent_id},value);
    this.validateResolutions({projectId:row.project_id,workItemId:row.work_item_id},value);
    const keys=new Map<string,string>();
    for(const change of value.changes){
     let id:string;
     if(change.op==='add'){
      const parentId=change.parentKey?keys.get(change.parentKey)!:change.parentId;
      const made=this.d.roadmap.createItem({projectId:row.project_id,parentId,title:change.title,description:change.description,kind:change.kind,route:change.route??null,committed:true,origin:'agent',sources:change.sourcePaths.map(path=>({kind:'code',path}))},row.agent_id);
      id=made.id;keys.set(change.key,id);
      for(const text of new Set(change.criteria))this.d.roadmap.addCriterion(row.project_id,id,text,row.agent_id);
      this.d.roadmap.link(row.project_id,id,row.work_item_id,row.agent_id);
     }else{
      id=change.itemId;const item=this.d.roadmap.item(row.project_id,id);
      if(change.op==='archive')this.d.roadmap.archiveItem(row.project_id,id,{expectedVersion:item.version},row.agent_id);
      else if(change.op==='move')this.d.roadmap.moveItem(row.project_id,id,{parentId:change.parentId,position:this.d.roadmap.items(row.project_id).filter(i=>i.parentId===change.parentId&&i.id!==id).length,expectedVersion:item.version},row.agent_id);
      else{
       // The part's code sources follow the merge: a file gone from the default branch leaves, a cited one that is there joins.
       const kept=item.sources.filter(source=>source.kind!=='code'||present(source.path));
       const sources=[...kept,...change.sourcePaths.filter(path=>present(path)&&!kept.some(source=>source.kind==='code'&&source.path===path)).map(path=>({kind:'code' as const,path}))];
       // An update that leaves the part as it was (a file it already cites, no new text) writes no empty revision; the part still counts as touched.
       if(change.title!==undefined&&change.title!==item.title||change.description!==undefined&&change.description!==item.description||change.route!==undefined&&change.route!==item.route||JSON.stringify(sources)!==JSON.stringify(item.sources))
        this.d.roadmap.updateItem(row.project_id,id,{...(change.title!==undefined?{title:change.title}:{}),...(change.description!==undefined?{description:change.description}:{}),...(change.route!==undefined?{route:change.route}:{}),sources,expectedVersion:item.version},row.agent_id);
       if(change.criteria){
        const old=this.d.roadmap.criteria(row.project_id).filter(c=>c.itemId===id);
        for(const c of old)if(!change.criteria.includes(c.text))this.d.roadmap.archiveCriterion(row.project_id,c.id,row.agent_id);
        for(const text of new Set(change.criteria))if(!old.some(c=>c.text===text))this.d.roadmap.addCriterion(row.project_id,id,text,row.agent_id);
       }
      }
     }
     touched.push(id);
    }
    this.d.db.prepare("UPDATE roadmap_changesets SET state='applied',integration_id=?,result=? WHERE id=? AND state='pending'").run(integration.id,JSON.stringify({itemIds:touched,commit:integration.mergeSha,verification:'pending'}),row.id);
    this.d.db.prepare("UPDATE roadmap_changesets SET state='superseded' WHERE work_item_id=? AND state='pending' AND id!=?").run(row.work_item_id,row.id);
    for(const id of value.resolves??[]){
     const old=this.d.db.prepare("SELECT result FROM roadmap_changesets WHERE id=? AND project_id=? AND state='conflict'").get(id,row.project_id) as {result:string|null};
     this.d.db.prepare('UPDATE roadmap_changesets SET result=? WHERE id=?').run(JSON.stringify({...JSON.parse(old.result??'{}'),resolvedBy:row.id,resolvedAt:now()}),id);
    }
    this.d.events.append({projectId:row.project_id,type:'roadmap.changes_applied',payload:{id:row.id,workItemId:row.work_item_id,integrationId:integration.id,itemIds:touched,commit:integration.mergeSha},actor:row.agent_id});
   });
   if(touched.length)this.d.invalidate?.(row.project_id,touched);
  } catch(error){
   if(this.stopped||!this.d.db.isOpen)return;
   const reason=error instanceof DomainError?error.message:m.srv_roadmap_maintenance_invalid();
   const result=this.d.db.prepare("UPDATE roadmap_changesets SET state='conflict',integration_id=?,result=? WHERE id=? AND state='pending'").run(integration.id,JSON.stringify({reason}),row.id);
   if(result.changes)this.d.events.append({projectId:row.project_id,type:'roadmap.changes_conflicted',payload:{id:row.id,workItemId:row.work_item_id,reason},actor:'runtime'});
  }
 }
 private allowedItems(projectId:string,workItemId:string):Set<string> {
  const allowed=new Set(this.d.roadmap.links(projectId).filter(link=>link.workItemId===workItemId).map(link=>link.itemId));
  const items=this.d.roadmap.items(projectId);
  let added=true;while(added){added=false;for(const item of items)if(item.parentId&&allowed.has(item.parentId)&&!allowed.has(item.id)){allowed.add(item.id);added=true;}}
  return allowed;
 }
 private validateResolutions(scope:Pick<MaintenanceScope,'projectId'|'workItemId'>,value:StageInput):void {
  const ids=value.resolves??[];
  const twice=ids.find((id,index)=>ids.indexOf(id)!==index);if(twice!==undefined)throw refuse(m.srv_roadmap_maintenance_resolves_twice({changeId:twice}));
  const allowed=this.allowedItems(scope.projectId,scope.workItemId);
  const normalized=(title:string)=>title.normalize('NFKC').trim().toLocaleLowerCase();
  for(const id of ids){
   const old=this.d.db.prepare("SELECT * FROM roadmap_changesets WHERE id=? AND project_id=? AND state='conflict'").get(id,scope.projectId) as Row|undefined;
   if(!old||JSON.parse(old.result??'{}').resolvedBy)throw refuse(m.srv_roadmap_maintenance_resolves_unknown({changeId:id}));
   const prior=stageInputSchema.parse(JSON.parse(old.payload));
   // Every prior target needs this repair task's explicit mapping. An addition has no target yet,
   // so require a matching reviewed replacement, not an empty dismissal of missing functionality.
   for(const change of prior.changes){
    if(change.op!=='add'){if(!allowed.has(change.itemId))throw refuse(m.srv_roadmap_maintenance_resolves_unmapped({changeId:id,itemId:change.itemId}));continue;}
    const replacement=value.changes.some(next=>{
     if(!change.sourcePaths.every(path=>next.sourcePaths.includes(path)))return false;
     if(next.op==='add')return normalized(next.title)===normalized(change.title)&&next.parentId===change.parentId&&next.parentKey===change.parentKey;
     if(next.op!=='update'||!allowed.has(next.itemId))return false;
     const item=this.d.roadmap.items(scope.projectId).find(item=>item.id===next.itemId);
     return !change.parentKey&&item?.parentId===change.parentId&&normalized(next.title??item.title)===normalized(change.title);
    });
    if(!replacement)throw refuse(m.srv_roadmap_maintenance_resolves_addition({changeId:id,title:change.title}));
   }
   if(!prior.changes.length&&!allowed.size)throw refuse(m.srv_roadmap_maintenance_resolves_unlinked({changeId:id}));
  }
 }
 private basis(projectId:string,value:StageInput):Basis {
  const basis:Basis={items:{},parents:{}};
  const criteria=this.d.roadmap.criteria(projectId),items=this.d.roadmap.items(projectId);
  for(const change of value.changes){
   if(change.op!=='add'){
    const item=this.d.roadmap.item(projectId,change.itemId);
    basis.items[item.id]={version:item.version,criteria:criteria.filter(c=>c.itemId===item.id).map(c=>({id:c.id,version:c.version})),...(change.op==='archive'?{children:items.filter(child=>child.parentId===item.id).map(child=>child.id).sort()}: {})};
   }
   if((change.op==='add'||change.op==='move')&&change.parentId)basis.parents[change.parentId]=this.d.roadmap.item(projectId,change.parentId).version;
  }
  // A reviewed no-change repair also freezes the existing metadata it claims is already correct.
  for(const id of value.resolves??[]){
   const old=this.change(projectId,id);
   for(const change of old.payload.changes){
    if(change.op==='add'||basis.items[change.itemId])continue;
    const item=this.d.roadmap.item(projectId,change.itemId);
    basis.items[item.id]={version:item.version,criteria:criteria.filter(c=>c.itemId===item.id).map(c=>({id:c.id,version:c.version})),...(change.op==='archive'?{children:items.filter(child=>child.parentId===item.id).map(child=>child.id).sort()}: {})};
   }
  }
  return basis;
 }
 private assertBasis(row:Row,value:StageInput):void {
  const current=JSON.stringify(this.basis(row.project_id,value));
  if(current!==row.basis)throw new DomainError('version_conflict',m.srv_roadmap_version_conflict({current:this.d.roadmap.plan(row.project_id).version,expected:row.base_version}));
 }
 private validateTargets(scope:MaintenanceScope,value:StageInput):void {
  const allowed=this.allowedItems(scope.projectId,scope.workItemId);
  const items=this.d.roadmap.items(scope.projectId);
  const virtual=new Map<string,Pick<RoadmapItem,'id'|'parentId'|'title'>>(items.map(item=>[item.id,{id:item.id,parentId:item.parentId,title:item.title}]));
  const keys=new Map<string,string>(),targeted=new Set<string>();
  const normalized=(text:string)=>text.normalize('NFKC').trim().toLocaleLowerCase();
  const duplicate=(parentId:string|null,title:string,except?:string)=>[...virtual.values()].some(item=>item.id!==except&&item.parentId===parentId&&normalized(item.title)===normalized(title));
  const clash=(parentId:string|null,title:string)=>refuse(m.srv_roadmap_maintenance_duplicate_title({title,place:parentId?m.srv_roadmap_maintenance_place_under({title:virtual.get(parentId)?.title??parentId}):m.srv_roadmap_maintenance_place_main()}));
  const unknownParent=(parentId:string)=>refuse(m.srv_roadmap_maintenance_unknown_parent({parentId}));
  // The parts this work item may change, named so the lead picks one of them instead of guessing an id.
  const notAllowed=(itemId:string)=>{const may=items.filter(item=>allowed.has(item.id));return refuse(may.length?m.srv_roadmap_maintenance_not_allowed({itemId,allowed:listed(may)}):m.srv_roadmap_maintenance_not_allowed_unlinked({itemId}));};
  const checkDepth=()=>{
   if(virtual.size>ROADMAP_MAX_ITEMS)throw refuse(m.srv_roadmap_too_many_items({max:ROADMAP_MAX_ITEMS}));
   for(const item of virtual.values()){
    let current:typeof item|undefined=item;const visited=new Set<string>();
    while(current){if(visited.has(current.id)||visited.size>=ROADMAP_MAX_DEPTH)throw refuse(m.srv_roadmap_maintenance_too_deep({title:item.title,max:ROADMAP_MAX_DEPTH}));visited.add(current.id);if(current.parentId&&!virtual.has(current.parentId))throw unknownParent(current.parentId);current=current.parentId?virtual.get(current.parentId):undefined;}
   }
  };
  for(const change of value.changes){
   if(change.op==='add'){
    const key=`new:${change.key}`;
    if(keys.has(change.key)||virtual.has(key))throw refuse(m.srv_roadmap_maintenance_duplicate_key({key:change.key}));
    if(change.parentKey&&!keys.has(change.parentKey))throw refuse(m.srv_roadmap_maintenance_unknown_parent_key({key:change.key,parentKey:change.parentKey}));
    if(change.parentKey&&change.parentId!==null)throw refuse(m.srv_roadmap_maintenance_parent_key_and_id({key:change.key}));
    if(change.kind!=='group'&&!change.criteria.length)throw refuse(m.srv_roadmap_maintenance_no_criteria({key:change.key}));
    const parentId=change.parentKey?keys.get(change.parentKey)!:change.parentId;
    if(parentId&&!virtual.has(parentId))throw unknownParent(parentId);
    if(duplicate(parentId,change.title))throw clash(parentId,change.title);
    keys.set(change.key,key);virtual.set(key,{id:key,parentId,title:change.title});
   }else{
    if(targeted.has(change.itemId))throw refuse(m.srv_roadmap_maintenance_twice({itemId:change.itemId}));
    if(!allowed.has(change.itemId)||!virtual.has(change.itemId))throw notAllowed(change.itemId);
    targeted.add(change.itemId);const item=virtual.get(change.itemId)!;
    if(change.op==='archive'){
     // Recursive archive is safe only after every child has an explicit earlier archive/move.
     const children=[...virtual.values()].filter(child=>child.parentId===item.id);
     if(children.length)throw refuse(m.srv_roadmap_maintenance_live_children({title:item.title,itemId:item.id,children:listed(children)}));
     virtual.delete(item.id);
    }else if(change.op==='move'){
     if(change.parentId&&!virtual.has(change.parentId))throw unknownParent(change.parentId);
     // Under itself or its own subtree: the chain above the new parent is at most ROADMAP_MAX_DEPTH long before the move.
     for(let up=change.parentId?virtual.get(change.parentId):undefined,steps=0;up&&steps<=ROADMAP_MAX_DEPTH;up=up.parentId?virtual.get(up.parentId):undefined,steps++)if(up.id===item.id)throw refuse(m.srv_roadmap_maintenance_cycle({title:item.title,itemId:item.id}));
     if(duplicate(change.parentId,item.title,item.id))throw clash(change.parentId,item.title);
     item.parentId=change.parentId;
    }else{
     // An update may only claim files (its sourcePaths, which the schema requires): the coverage check asks for exactly that.
     if(change.title!==undefined){if(duplicate(item.parentId,change.title,item.id))throw clash(item.parentId,change.title);item.title=change.title;}
    }
   }
   checkDepth();
  }
 }
}
