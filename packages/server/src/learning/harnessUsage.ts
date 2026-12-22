/** Host observations only. Identifiers join local evidence; aggregates never export them. */
import { transaction, type Db } from '../db.ts';
import type { EventStore } from '../events.ts';
import type { SelectedSkill } from '../skills.ts';
import type { CapabilityRemediation, ReviewCapabilityRequest } from '../workflow/reviews.ts';

export interface HarnessOwner {
  kind: 'task' | 'chat' | 'expert'; agentId: string; dispatchId: string;
  executionId?: string; runId?: string; attemptId?: string; messageId?: string; consultId?: string;
}
export interface HarnessSource {
  skillId: string; contentHash: string; mode: SelectedSkill['mode'];
  /** UTF-16 source indexes; support-file hints and truncation notices never count. */
  sourceChars?: number; deliveredChars?: number;
}
type Receipt = { owner: HarnessOwner; initialKnown?: boolean; action: 'dispatch' | 'initial' | 'list' | 'page' | 'denied'; source?: HarnessSource; offset?: number; end?: number; total?: number };
export const harnessSources = (skills: readonly (HarnessSource & { truncated?: true })[]): HarnessSource[] => skills.map(({skillId,contentHash,mode,sourceChars,deliveredChars}) => ({skillId,contentHash,mode,sourceChars,deliveredChars}));
const ownerKey = (o: HarnessOwner) => JSON.stringify([o.kind,o.agentId,o.dispatchId,o.executionId,o.runId,o.attemptId,o.messageId,o.consultId]);
const sourceKey = (r: Receipt) => JSON.stringify([ownerKey(r.owner),r.source?.skillId,r.source?.contentHash,r.total]);
const validRange = (r: Receipt) => Number.isSafeInteger(r.offset) && Number.isSafeInteger(r.end) && Number.isSafeInteger(r.total)
  && r.total! > 0 && r.offset! >= 0 && r.end! > r.offset! && r.end! <= r.total!;
function complete(receipts: Receipt[]): boolean {
  const ranges = receipts.filter(validRange).sort((a,b) => a.offset! - b.offset!);
  let end = 0;
  for (const range of ranges) { if (range.offset! > end) return false; end = Math.max(end,range.end!); }
  return !!ranges.length && end === ranges[0]!.total;
}
function receipts(db: Db, projectId: string, dispatchId?: string): Receipt[] {
  return (db.prepare(`SELECT payload FROM events WHERE project_id=? AND type='harness.receipt'${dispatchId ? " AND json_extract(payload,'$.owner.dispatchId')=?" : ''} ORDER BY id`)
    .all(projectId,...(dispatchId ? [dispatchId] : [])) as Array<{payload:string}>).map(row => JSON.parse(row.payload) as Receipt);
}
export function recordHarness(db: Db, events: EventStore, projectId: string, receipt: Receipt): void {
  transaction(db, () => {
    events.append({projectId,type:'harness.receipt',actor:'system',payload:{...receipt}});
    if (receipt.action !== 'page' || !validRange(receipt) || receipt.owner.kind !== 'task' || !receipt.owner.executionId || !receipt.owner.attemptId) return;
    const o = receipt.owner;
    const row = db.prepare(`SELECT a.selection FROM phase_attempts a JOIN executions e ON e.attempt_id=a.id
      JOIN runs r ON r.id=a.run_id WHERE a.id=? AND e.id=? AND e.agent_id=? AND a.lead_agent_id=e.agent_id
      AND e.role='lead' AND e.state='running' AND r.project_id=? AND r.id=? AND r.state='active'
      AND a.attempt=(SELECT max(b.attempt) FROM phase_attempts b WHERE b.run_id=a.run_id AND b.phase=a.phase)`)
      .get(o.attemptId!,o.executionId!,o.agentId,projectId,o.runId!) as {selection:string}|undefined;
    if (!row) return;
    const selection = JSON.parse(row.selection) as Record<string,unknown>;
    const remediation = selection.capabilityRemediation as CapabilityRemediation | undefined;
    const source = receipt.source!;
    const boundHashes = new Set(remediation?.requests.filter(r=>r.verdict !== 'approved' && r.requestedSkillIds.includes(source.skillId))
      .flatMap(r=>r.sources.filter(s=>s.skillId===source.skillId).map(s=>s.contentHash)));
    if (!remediation || boundHashes.size !== 1 || !boundHashes.has(source.contentHash) || remediation.targetAttemptId !== o.attemptId || remediation.executionId !== o.executionId || remediation.leadAgentId !== o.agentId
      || !remediation.requestedSkillIds.includes(source.skillId)
      || !remediation.pending.some(s => s.skillId === source.skillId && s.contentHash === source.contentHash)
      || !complete(receipts(db,projectId,o.dispatchId).filter(r => sourceKey(r) === sourceKey(receipt)))) return;
    selection.capabilityRemediation = {...remediation,
      pending:remediation.pending.filter(s => s.skillId !== source.skillId || s.contentHash !== source.contentHash),
      delivered:[...remediation.delivered.filter(s => s.skillId !== source.skillId),{skillId:source.skillId,contentHash:source.contentHash}]};
    db.prepare('UPDATE phase_attempts SET selection=? WHERE id=?').run(JSON.stringify(selection),o.attemptId!);
  });
}
export function recordHarnessDispatch(db: Db, events: EventStore, projectId: string, owner: HarnessOwner, sources: readonly HarnessSource[] | undefined): void {
  transaction(db, () => {
    recordHarness(db,events,projectId,{owner,action:'dispatch',initialKnown:sources !== undefined});
    for (const source of sources ?? []) recordHarness(db,events,projectId,{owner,action:'initial',source,
      ...(source.sourceChars !== undefined && source.deliveredChars !== undefined ? {offset:0,end:source.deliveredChars,total:source.sourceChars} : {})});
  });
}
export interface HarnessStats {
  coverage: { executions: number; instrumentedExecutions: number; missingExecutions: number; instrumentedChatMessages: number; /** Legacy Hub dispatches have no complete denominator. */ missingChatMessages: null; unknownInitialSources: number; unknownInitialDispatches: number };
  listRequests: number; pageReads: number; deniedReads: number; completeVersions: number;
  byOwner: Record<HarnessOwner['kind'], { listRequests: number; pageReads: number; completeVersions: number }>;
  initial: { offered: number; served: number; complete: number; mandatory: number; explicit: number };
  remediation: { reviewRequests: number; requested: number; delivered: number; unavailable: number; permissionDenied: number; pending: number };
}
export function harnessStats(db: Db, projectId: string): HarnessStats {
  // A project may have unrelated Hub conversations. Only exact host-bound run/attempt scopes belong in its run record.
  const bound = new Set((db.prepare('SELECT a.id,r.id runId FROM phase_attempts a JOIN runs r ON r.id=a.run_id WHERE r.project_id=?').all(projectId) as Array<{id:string;runId:string}>).map(r=>JSON.stringify([r.runId,r.id])));
  const rows = receipts(db,projectId).filter(r=>bound.has(JSON.stringify([r.owner.runId,r.owner.attemptId])));
  const count = (sql:string) => (db.prepare(sql).get(projectId) as {n:number}).n;
  const executions = count('SELECT count(*) n FROM executions WHERE project_id=?');
  const dispatches = rows.filter(r => r.action === 'dispatch');
  const instrumentedExecutions = new Set(dispatches.map(r => r.owner.executionId).filter(Boolean)).size;
  const instrumentedChatMessages = new Set(dispatches.map(r => r.owner.messageId).filter(Boolean)).size;
  const initial = rows.filter(r => r.action === 'initial');
  const groups = new Map<string,Receipt[]>();
  for (const r of rows.filter(r => r.action === 'page' || r.action === 'initial')) {
    const key = sourceKey(r); groups.set(key,[...(groups.get(key) ?? []),r]);
  }
  const completed = [...groups.values()].filter(complete);
  const byOwner = Object.fromEntries((['task','chat','expert'] as const).map(kind => [kind,{
    listRequests:rows.filter(r => r.action === 'list' && r.owner.kind === kind).length,
    pageReads:rows.filter(r => r.action === 'page' && r.owner.kind === kind).length,
    completeVersions:completed.filter(g => g[0]!.owner.kind === kind).length,
  }])) as HarnessStats['byOwner'];
  const remediation = {reviewRequests:0,requested:0,delivered:0,unavailable:0,permissionDenied:0,pending:0};
  const selections = db.prepare('SELECT a.selection FROM phase_attempts a JOIN runs r ON r.id=a.run_id WHERE r.project_id=?').all(projectId) as Array<{selection:string}>;
  const reviewIds = new Set<string>();
  for (const row of selections) {
    const selection = JSON.parse(row.selection) as {reviewCapabilities?:ReviewCapabilityRequest[]};
    for (const request of selection.reviewCapabilities ?? []) if (request.verdict !== 'approved' && (request.requestedSkillIds.length || request.missingSkills.length)) reviewIds.add(request.reviewId);
    const r = (JSON.parse(row.selection) as {capabilityRemediation?:CapabilityRemediation}).capabilityRemediation;
    if (!r) continue;
    remediation.requested += new Set(r.requestedSkillIds).size;
    remediation.delivered += r.executionId ? new Set(r.delivered.map(s=>s.skillId)).size : 0;
    remediation.unavailable += new Set(r.unavailable.map(s=>s.skillId)).size;
    remediation.permissionDenied += new Set(r.unavailable.filter(s=>['inactive','scope_denied','untrusted'].includes(s.reason)).map(s=>s.skillId)).size;
    remediation.pending += new Set(r.pending.map(s=>s.skillId)).size;
  }
  remediation.reviewRequests = reviewIds.size;
  return {
    coverage:{executions,instrumentedExecutions,missingExecutions:Math.max(0,executions-instrumentedExecutions),instrumentedChatMessages,missingChatMessages:null,unknownInitialSources:initial.filter(r=>r.total === undefined).length,unknownInitialDispatches:dispatches.filter(r=>r.initialKnown !== true).length},
    listRequests:rows.filter(r=>r.action==='list').length,pageReads:rows.filter(r=>r.action==='page').length,deniedReads:rows.filter(r=>r.action==='denied').length,completeVersions:completed.length,byOwner,
    initial:{offered:initial.length,served:initial.filter(validRange).length,complete:initial.filter(r=>validRange(r)&&r.offset===0&&r.end===r.total).length,
      mandatory:initial.filter(r=>validRange(r)&&r.source?.mode==='mandatory').length,explicit:initial.filter(r=>validRange(r)&&r.source?.mode!=='mandatory').length},remediation,
  };
}
