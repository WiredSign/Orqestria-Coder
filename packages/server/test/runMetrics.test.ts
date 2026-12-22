/** The coffee metrics script (scripts/runMetrics.ts) read from a home a test made: it prints what the progress ladder did. */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup } from './helpers.ts';
import { approve, item, run, setup, team, TWO } from './evidenceHelpers.ts';

const SCRIPT = join(import.meta.dirname, '..', '..', '..', 'scripts', 'runMetrics.ts');
const open: Array<{ rt: Runtime; dir: string }> = [];
afterEach(() => {
  for (const { rt, dir } of open.splice(0)) { rt.close(); cleanup(dir); }
});

const metrics = (dir: string, project: string) => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, join(dir, 'home'), project], { encoding: 'utf8' });
const AT = '2026-10-30T10:00:00.000Z';
/** Rows the fixture's run did not write (a merge, an error ticket, a price), put into the closed home's database. */
function seed(dir: string, fill: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(join(dir, 'home', 'orqestria.db'));
  try { fill(db); } finally { db.close(); }
}
/** One approved run of a work item with two acceptance criteria, the first proven by the reviewers; the runtime closed. */
async function approvedRun() {
  const made = await setup(team(approve([1])));
  open.push(made);
  const { rt, project, dir } = made;
  const work = item(rt, project.id, [{ type: 'implementation' }], TWO, { runPolicy: { reviewRounds: 1, restarts: 0 } });
  const run = await rt.orchestrator.start(work.id, 'u').then(async () => { await rt.orchestrator.waitForIdle(); return rt.orchestrator.latestRun(work.id)!; });
  rt.close();
  open.splice(0);
  return { project, dir, work, run };
}

/** Reviewers reject with a new finding each round; the lead never changes its work: the run stalls and is not restarted. */
const stalled = (): ScriptFn => {
  let round = 0;
  return async (req) => {
    if (req.role === 'reviewer') {
      round += 1;
      return { answer: JSON.stringify({ verdict: 'changes_requested', summary: 'no', findings: [{ severity: 'major', location: `implementation.txt:${round}`, evidence: `Problem ${round}`, fix: `Fix ${round}` }] }) };
    }
    writeFileSync(join(req.cwd, 'implementation.txt'), 'the same text\n');
    return { answer: 'LEAD-SELF-SUMMARY: changed files' };
  };
};

describe('the coffee metrics', () => {
  it('prints observed harness coverage and unlabelled model limitations', async () => {
    const {project,dir}=await approvedRun();
    const output=metrics(dir,project.id);
    expect(output).toContain('| Harness coverage |');
    expect(output).toContain('| Skill delivery |');
    expect(output).toContain('| Capability remediation |');
    expect(output).toContain('| Model tier outcomes |');
    expect(output).toContain('not measured');
  },30000);
  it('count the runs that stalled and the restarts the ladder skipped', async () => {
    const made = await setup(stalled());
    open.push(made);
    const { rt, project, dir } = made;
    const work = item(rt, project.id, [{ type: 'implementation' }], ['GET /health returns 200'], { runPolicy: { reviewRounds: 2, restarts: 1 } });
    await run(rt, work.id);
    for (let i = 0; i < 3; i++) { await new Promise((resolve) => setImmediate(resolve)); await rt.orchestrator.waitForIdle(); }
    rt.close();
    open.splice(0);
    const out = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, join(dir, 'home'), project.name], { encoding: 'utf8' });
    expect(out).toContain('| Runs stalled (two rounds without progress) | 1 |');
    expect(out).toContain('| Restarts skipped (stalled) | 1 |');
    cleanup(dir);
  }, 30_000);
  it('count the acceptance criteria that have proof for the latest run', async () => {
    const made = await setup(team(approve([1])));
    open.push(made);
    const { rt, project, dir } = made;
    const work = item(rt, project.id, [{ type: 'implementation' }], TWO, { runPolicy: { reviewRounds: 1, restarts: 0 } });
    await run(rt, work.id);
    rt.close();
    open.splice(0);
    const out = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, join(dir, 'home'), project.name], { encoding: 'utf8' });
    expect(out).toContain('| Acceptance criteria proven | 1 of 2 (50%) |');
    cleanup(dir);
  }, 30_000);

  it('count the work items on the default branch per run', async () => {
    const { project, dir, work } = await approvedRun();
    seed(dir, (db) => db.prepare("INSERT INTO integrations (id, project_id, work_item_id, state, target_branch, base_sha, branch_sha, merge_sha, created_at) VALUES ('i1', ?, ?, 'completed', 'main', 'a', 'b', 'c', ?)").run(project.id, work.id, AT));
    expect(metrics(dir, project.name)).toContain('| Work items merged per run | 1 of 1 (100%) |');
    cleanup(dir);
  }, 30_000);
  it('count the merged work items whose latest run has green tests', async () => {
    const { project, dir, work, run } = await approvedRun();
    seed(dir, (db) => {
      db.prepare("INSERT INTO integrations (id, project_id, work_item_id, state, target_branch, base_sha, branch_sha, merge_sha, created_at) VALUES ('i1', ?, ?, 'completed', 'main', 'a', 'b', 'c', ?)").run(project.id, work.id, AT);
      db.prepare("UPDATE work_items SET evidence = json_insert(evidence, '$[#]', json(?)) WHERE id = ?").run(JSON.stringify({ kind: 'test', criterion: null, ref: 'art', runId: run.id, by: 'orchestrator', at: AT }), work.id);
    });
    expect(metrics(dir, project.name)).toContain('| Merged items with green tests | 1 of 1 (100%) |');
    cleanup(dir);
  }, 30_000);
  it('count the error reports of the built-in error tracking', async () => {
    const { project, dir } = await approvedRun();
    seed(dir, (db) => {
      const insert = db.prepare("INSERT INTO error_tickets (id, project_id, number, fingerprint, kind, level, type, message, event_count, first_seen, last_seen, created_at, updated_at) VALUES (?, ?, ?, ?, 'server', 'error', 'TypeError', 'x', ?, ?, ?, ?, ?)");
      insert.run('e1', project.id, 1, 'f1', 3, AT, AT, AT, AT);
      insert.run('e2', project.id, 2, 'f2', 1, AT, AT, AT, AT);
    });
    expect(metrics(dir, project.name)).toContain('| Error reports | 4 in 2 tickets |');
    cleanup(dir);
  }, 30_000);
  it('count the findings per reviewed attempt', async () => {
    const made = await setup(stalled());
    open.push(made);
    const { rt, project, dir } = made;
    const work = item(rt, project.id, [{ type: 'implementation' }], ['GET /health returns 200'], { runPolicy: { reviewRounds: 2, restarts: 0 } });
    await run(rt, work.id);
    rt.close();
    open.splice(0);
    const db = new DatabaseSync(join(dir, 'home', 'orqestria.db'), { readOnly: true });
    const reviews = (db.prepare('SELECT sum(json_array_length(findings)) n, count(DISTINCT attempt_id) attempts FROM reviews').get() as { n: number; attempts: number });
    db.close();
    expect(reviews.attempts).toBeGreaterThan(0);
    expect(metrics(dir, project.name)).toContain(`| Findings per reviewed attempt | ${reviews.n} over ${reviews.attempts} (${(reviews.n / reviews.attempts).toFixed(1)}) |`);
    cleanup(dir);
  }, 30_000);
  it('count the attempts reworked after an approval', async () => {
    const { project, dir } = await approvedRun();
    // The reviewers approved the code and proved one criterion of two: the missing proof sent the approved step back once.
    expect(metrics(dir, project.name)).toContain('| Rework after approval | 1 of 2 (50%) |');
    cleanup(dir);
  }, 30_000);
  it('divide the cost and the wall time by the proven acceptance criteria', async () => {
    const { project, dir } = await approvedRun();
    let executions = 0;
    seed(dir, (db) => {
      executions = (db.prepare("UPDATE executions SET usage = '{\"costUsd\":0.5}', started_at = ?, finished_at = ? RETURNING id").all(AT, '2026-10-30T10:05:00.000Z')).length;
    });
    const out = metrics(dir, project.name);
    expect(out).toContain(`| Cost per proven acceptance criterion | $${(executions * 0.5).toFixed(2)} |`);
    expect(out).toContain('| Minutes per proven acceptance criterion | 5 min |');
    cleanup(dir);
  }, 30_000);
  it('divide the cost by the questions the person was asked', async () => {
    const { project, dir } = await approvedRun();
    let executions = 0;
    seed(dir, (db) => {
      executions = (db.prepare("UPDATE executions SET usage = '{\"costUsd\":0.5}' RETURNING id").all()).length;
      const ask = db.prepare("INSERT INTO events (project_id, project_seq, type, payload, payload_hash, actor, created_at) VALUES (?, (SELECT max(project_seq) + 1 FROM events WHERE project_id = ?), 'chat.task_updated', ?, 'h', 'test', ?)");
      ask.run(project.id, project.id, JSON.stringify({ taskId: 't1', status: 'awaiting_unblock' }), AT);
      ask.run(project.id, project.id, JSON.stringify({ taskId: 't1', status: 'awaiting_merge' }), AT);
    });
    const out = metrics(dir, project.name);
    expect(out).toContain('| Questions by kind | 1 awaiting_merge, 1 awaiting_unblock |');
    expect(out).toContain(`| Cost per question to the person | $${(executions * 0.5 / 2).toFixed(2)} |`);
    cleanup(dir);
  }, 30_000);
});
