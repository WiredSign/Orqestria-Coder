/**
 * The structural run record (learning/runRecord.ts): what the metrics script prints and sharing sends. It
 * holds counts, sums and enumerations only; a walk over it finds no text but the version.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { runRecord, type RunRecord } from '../src/learning/runRecord.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup } from './helpers.ts';
import { approve, item, run, setup, team, TWO } from './evidenceHelpers.ts';

const open: Array<{ rt: Runtime; dir: string }> = [];
afterEach(() => {
  for (const { rt, dir } of open.splice(0)) { rt.close(); cleanup(dir); }
});

/** The paths of every string in the object but the fields in `allowed`. */
export function stringsIn(value: unknown, allowed: readonly string[] = ['version'], path = ''): string[] {
  if (typeof value === 'string') return allowed.includes(path) ? [] : [path];
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => stringsIn(child, allowed, path ? `${path}.${key}` : key));
}

describe('the structural run record', () => {
  it('records actual initial task source ranges, including a truncated mandatory method', async () => {
    const made = await setup(team(approve())); open.push(made);
    const {rt,project} = made;
    const skill = rt.skills.create({name:'Database recovery method',description:'',body:'x'.repeat(17000),projectId:project.id},'test');
    rt.skills.assign({skillId:skill.id,mode:'mandatory'},'test');
    await run(rt,item(rt,project.id,[{type:'implementation'}]).id);
    const events = rt.events.readAfter({projectId:project.id,limit:5000}).filter(e=>e.type==='harness.receipt' && e.payload.action==='initial' && (e.payload.source as {skillId:string})?.skillId===skill.id);
    expect(events.length).toBeGreaterThan(0);
    expect(events[0]!.payload).toMatchObject({total:17000,offset:0,owner:{kind:'task',executionId:expect.any(String)}});
    expect(events[0]!.payload.end).toBeGreaterThan(0);
    expect(events[0]!.payload.end).toBeLessThan(17000);
    const h=runRecord(rt.db,project.id).harness;
    expect(h.coverage.instrumentedExecutions).toBe(h.coverage.executions);
    expect(h.initial.served).toBeGreaterThan(h.initial.complete);
  });

  it('counts first-pass and retries by intelligence tier from host executions', async () => {
    const made = await setup(team(approve())); open.push(made);
    const {rt,project} = made;
    await run(rt,item(rt,project.id,[{type:'implementation'}]).id);
    const e=rt.db.prepare("SELECT * FROM executions WHERE project_id=? AND role='lead' ORDER BY rowid LIMIT 1").get(project.id) as Record<string,string>;
    rt.events.append({projectId:project.id,type:'execution.started',actor:'test',payload:{executionId:e.id,modelSelection:{tier:'balanced'}}});
    expect(runRecord(rt.db,project.id).modelSelection.byTier.balanced.outcomes).toEqual({attempts:1,completedAttempts:1,firstPassAttempts:1,retryExecutions:0});
    const reuseColumns=Object.keys(e);
    rt.db.prepare(`INSERT INTO executions (${reuseColumns.join(',')}) VALUES (${reuseColumns.map(()=>'?').join(',')})`).run(...reuseColumns.map(k=>k==='id' ? 'separate-reuse-check' : k==='state' ? 'failed' : k==='step_key' ? e.step_key+':reuse_check:machine-fingerprint' : e[k]!));
    rt.events.append({projectId:project.id,type:'execution.started',actor:'test',payload:{executionId:'separate-reuse-check',modelSelection:{tier:'balanced'}}});
    expect(runRecord(rt.db,project.id).modelSelection.byTier.balanced.outcomes).toEqual({attempts:1,completedAttempts:1,firstPassAttempts:1,retryExecutions:0});
    rt.db.prepare("UPDATE executions SET state='failed' WHERE id=?").run(e.id!);
    const columns=Object.keys(e);
    rt.db.prepare(`INSERT INTO executions (${columns.join(',')}) VALUES (${columns.map(()=>'?').join(',')})`).run(...columns.map(k=>k==='id' ? 'retry-strong' : k==='state' ? 'succeeded' : e[k]!));
    rt.events.append({projectId:project.id,type:'execution.started',actor:'test',payload:{executionId:'retry-strong',modelSelection:{tier:'strong'}}});
    const measured=runRecord(rt.db,project.id).modelSelection;
    expect(measured.byTier.balanced.outcomes).toEqual({attempts:1,completedAttempts:0,firstPassAttempts:0,retryExecutions:0});
    expect(measured.byTier.strong.outcomes).toEqual({attempts:1,completedAttempts:1,firstPassAttempts:0,retryExecutions:1});
    expect(measured.selectionAccuracy).toBeNull(); expect(measured.unnecessaryRetries).toBeNull();
  });

  it('counts recorded routing outcomes without converting missing CLI usage into zero cost', async () => {
    const made = await setup(team(approve()));
    open.push(made);
    const { rt, project } = made;
    await run(rt, item(rt, project.id, [{ type: 'implementation' }]).id);
    const execution = rt.db.prepare('SELECT id FROM executions WHERE project_id = ? ORDER BY started_at LIMIT 1').get(project.id) as { id: string };
    rt.db.prepare("UPDATE executions SET usage = ?, started_at = '2026-10-31T00:00:00Z', finished_at = '2026-10-31T00:00:02Z' WHERE id = ?").run(JSON.stringify({ inputTokens: 120, outputTokens: 30 }), execution.id);
    rt.events.append({ projectId: project.id, type: 'execution.started', actor: 'test', payload: { executionId: execution.id, modelSelection: { tier: 'balanced', escalated: true } } });
    const metrics = runRecord(rt.db, project.id).modelSelection;
    expect(metrics.byTier.balanced).toMatchObject({ executions: 1, succeeded: 1, inputTokens: 120, outputTokens: 30, reportedCostUsd: null, costObservations: 0, durationMs: 2000 });
    expect(metrics.escalations).toBe(1);
    expect(metrics.billedApiCostUsd).toBeNull();
    expect(metrics.selectionAccuracy).toBeNull();
    expect(metrics.firstPass.rate).toBe(1);
    rt.db.prepare("UPDATE executions SET state = 'cancelled' WHERE id = ?").run(execution.id);
    expect(runRecord(rt.db, project.id).modelSelection.firstPass.rate).toBe(0);
    rt.db.prepare("UPDATE executions SET state = 'succeeded' WHERE id = ?").run(execution.id);
    rt.db.prepare('UPDATE executions SET usage = ? WHERE id = ?').run(JSON.stringify({ costUsd: 0.012 }), execution.id);
    expect(runRecord(rt.db, project.id).modelSelection.byTier.balanced).toMatchObject({ inputTokens: null, outputTokens: null, reportedCostUsd: 0.012, costObservations: 1 });
  });
  it('counts a run by role, state, verdict, kind and setting, and names no text', async () => {
    const made = await setup(team(approve([1])));
    open.push(made);
    const { rt, project } = made;
    rt.settings.update({ 'providers.maxConcurrent': 2 }, 't');
    const work = item(rt, project.id, [{ type: 'implementation' }], TWO, { runPolicy: { reviewRounds: 1, restarts: 0, weight: 'heavy' } });
    await run(rt, work.id);
    const record: RunRecord = runRecord(rt.db, project.id);

    expect(record.version).toMatch(/^\d+\.\d+\.\d+(-dev)?$/);
    expect(record.workItems.byType.subtask).toBe(1);
    expect(record.workItems.byWeight).toEqual({ light: 0, normal: 0, heavy: 1 });
    expect(Object.values(record.workItems.byState).reduce((a, b) => a + b, 0)).toBe(1);
    expect(record.runs.count).toBe(1);
    expect(record.executions.byRole.lead.count).toBeGreaterThan(0);
    expect(record.executions.byRole.reviewer.count).toBeGreaterThan(record.executions.byRole.lead.count);
    expect(record.executions.byRole.lead.failed).toBe(0);
    expect(record.reviews.verdicts.approved).toBeGreaterThan(0);
    expect(Object.keys(record.reviews.verdicts)[0]).toBe('approved');
    expect(record.reviews.reviewedAttempts).toBeGreaterThan(0);
    expect(record.criteria.acceptance).toEqual({ total: 2, proven: 1, evidenceRecorded: true });
    expect(record.phases.attemptsByKind.change).toBe(record.reviews.attempts);
    expect(record.phases.attemptsByKind.unknown).toBe(0);
    expect(record.team.byProvider).toEqual({ 'claude-code': 1, codex: 1, antigravity: 1 });
    expect(Object.values(record.team.byModel).reduce((a, b) => a + b, 0)).toBe(3);
    expect(record.settings['providers.maxConcurrent']).toBe(2);
    expect(record.settings['hub.suggestions']).toBe(true);
    expect('notices.locale' in record.settings).toBe(false);
    expect(record.person.questionsByKind).toEqual({ choosing: 0, awaiting_start: 0, awaiting_unblock: 0, awaiting_merge: 0 });
    expect(record.merged).toEqual({ noted: 0, workItems: 0, withGreenTests: 0 });
    expect(record.errors).toEqual({ tickets: 0, reports: 0 });

    expect(stringsIn(record)).toEqual([]);
    expect(JSON.parse(JSON.stringify(record))).toEqual(record);
  }, 30_000);

  it('counts what each seat mode and provider found, and what only that review found', async () => {
    const made = await setup(team(approve()));
    open.push(made);
    const { rt, project } = made;
    const work = item(rt, project.id, [{ type: 'implementation' }], TWO, { runPolicy: { reviewRounds: 1, restarts: 0, weight: 'heavy' } });
    await run(rt, work.id);
    const reviews = rt.db.prepare(`SELECT r.id, r.attempt_id, r.reviewer_agent_id, r.provider FROM reviews r JOIN executions e ON e.id = r.execution_id
      WHERE e.project_id = ? ORDER BY r.created_at, r.rowid`).all(project.id) as Array<{ id: string; attempt_id: string; reviewer_agent_id: string; provider: string }>;
    const [first, second] = reviews.filter((r) => r.attempt_id === reviews[0]!.attempt_id);
    expect(second).toBeDefined();
    // The first seat is the challenge seat; both name the same race, only the challenge seat names the missing timeout.
    const row = rt.db.prepare('SELECT selection FROM phase_attempts WHERE id = ?').get(first!.attempt_id) as { selection: string };
    const selection = JSON.parse(row.selection) as { reviewers: Array<{ agentId: string; mode?: string }> };
    selection.reviewers = selection.reviewers.map((s) => ({ ...s, mode: s.agentId === first!.reviewer_agent_id ? 'challenge' : 'verify' }));
    rt.db.prepare('UPDATE phase_attempts SET selection = ? WHERE id = ?').run(JSON.stringify(selection), first!.attempt_id);
    const race = { severity: 'high', location: 'src/health.ts:12 start()', evidence: 'two requests start the server twice because the started flag is set after the await', fix: 'set the flag before the await' };
    const timeout = { severity: 'medium', location: 'src/client.ts:40 fetchStatus()', evidence: 'the status call has no timeout so a hung upstream blocks the check forever', fix: 'pass an abort signal with a timeout' };
    const setFindings = rt.db.prepare('UPDATE reviews SET findings = ? WHERE id = ?');
    setFindings.run(JSON.stringify([race, timeout]), first!.id);
    setFindings.run(JSON.stringify([race]), second!.id);

    const record = runRecord(rt.db, project.id);
    expect(record.reviews.bySeat.challenge).toEqual({ reviews: 1, findings: 2, unique: 1 });
    expect(record.reviews.bySeat.verify).toMatchObject({ findings: 1, unique: 0 });
    expect(record.reviews.byProvider[first!.provider as 'codex']).toMatchObject({ findings: 2, unique: 1 });
    expect(record.reviews.byProvider[second!.provider as 'codex']).toMatchObject({ findings: 1, unique: 0 });
    expect(Object.values(record.reviews.byProvider).reduce((n, s) => n + s.reviews, 0)).toBe(reviews.length);
    expect(stringsIn(record)).toEqual([]);
  }, 30_000);

  it('is numbers and enumerations only for a project that never ran', async () => {
    const made = await setup(team(approve()));
    open.push(made);
    const record = runRecord(made.rt.db, made.project.id);
    expect(record.runs).toMatchObject({ count: 0, wallMinutes: null });
    expect(record.person.firstQuestionMinutes).toBeNull();
    expect(stringsIn(record)).toEqual([]);
  });
});
