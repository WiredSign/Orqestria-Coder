import { afterEach, describe, expect, it } from 'vitest';
import type { Runtime } from '../src/runtime.ts';
import { cleanup } from './helpers.ts';
import { approve, item, PASSING_SCRIPT, run, setup, team, TWO } from './evidenceHelpers.ts';

const open: Array<{ rt: Runtime; dir: string }> = [];
afterEach(() => {
  for (const { rt, dir } of open.splice(0)) { rt.close(); cleanup(dir); }
});

/** A scripted team in a fresh project, cleaned up after the test. */
async function start(script: Parameters<typeof setup>[0], files: Record<string, string> = {}) {
  const made = await setup(script, files);
  open.push(made);
  return made;
}

/** The review evidence alone; whether the run then completes is the gate's business (evidenceGate.test.ts). */
describe('review evidence', () => {
  it('records the criteria a verify reviewer names; a number past the list is ignored', async () => {
    const { rt, project } = await start(team(approve([1, 7])));
    const work = item(rt, project.id, [{ type: 'implementation' }]);
    const done = await run(rt, work.id);
    const evidence = rt.workItems.get(work.id).evidence;
    expect(evidence.length).toBeGreaterThan(0);
    for (const entry of evidence) expect(entry).toMatchObject({ kind: 'review', criterion: 0, runId: done.id });
    // Every approving verify seat wrote its own, in every round the gate sent the work through.
    expect(new Set(evidence.map((entry) => entry.by))).toEqual(new Set(['Maya', 'Nova']));
  });

  it('records nothing for a reviewer that verified none', async () => {
    const { rt, project } = await start(team(approve([])));
    const work = item(rt, project.id, [{ type: 'implementation' }]);
    await run(rt, work.id);
    expect(rt.workItems.get(work.id).evidence).toEqual([]);
  });

  it('a reviewer that does not say what it verified proves the whole work, as before', async () => {
    const { rt, project } = await start(team(approve()));
    const work = item(rt, project.id, [{ type: 'implementation' }]);
    const done = await run(rt, work.id);
    const evidence = rt.workItems.get(work.id).evidence;
    expect(evidence.length).toBeGreaterThan(0);
    for (const entry of evidence) expect(entry).toMatchObject({ kind: 'review', criterion: null, runId: done.id });
  });

  it('a challenge seat proves nothing', async () => {
    const { rt, project } = await start(team(approve([1, 2])));
    const work = item(rt, project.id, [{ type: 'implementation', reviewerCount: 1, reviewerModes: ['challenge'] }]);
    await run(rt, work.id);
    expect(rt.workItems.get(work.id).evidence).toEqual([]);
  });
});

describe('test and preview evidence', () => {
  it('a successful typecheck alone does not prove behavioral acceptance criteria', async () => {
    const { rt, project } = await start(team(approve([])), { 'package.json': JSON.stringify({ scripts: { typecheck: 'node -e "process.exit(0)"' } }) });
    const work = item(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }], ['The report adds every data row'], { runPolicy: { reviewRounds: 1 } });
    const done = await run(rt, work.id);
    expect(done.state).toBe('blocked');
    expect(done.blockedDetail).toMatchObject({ code: 'evidence_missing' });
    expect(rt.workItems.get(work.id).evidence.filter(entry => entry.kind === 'test')).toEqual([]);
    const reports = rt.orchestrator.attempts(done.id).filter(attempt => attempt.phase === 'testing');
    expect(reports.every(attempt => attempt.outcome === 'no automated tests')).toBe(true);
    expect(rt.orchestrator.artifact(reports[0]!.artifactId!).content).toContain('exit 0');
  }, 15_000);

  it('independent criterion verification stands in when only a typecheck is available', async () => {
    const { rt, project } = await start(team(approve([1])), { 'package.json': JSON.stringify({ scripts: { typecheck: 'node -e "process.exit(0)"' } }) });
    const template = item(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]).template!;
    const work = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Validate the report', acceptance: ['The report adds every data row'], template, acceptanceChecks: [[{ kind: 'test' }, { kind: 'review' }]] }, 'u');
    const done = await run(rt, work.id);
    expect(done.state).toBe('completed');
    const proof = rt.workItems.get(work.id).evidence;
    expect(proof.filter(entry => entry.kind === 'test')).toEqual([]);
    expect(proof).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'review', criterion: 0, standsInFor: ['test'] })]));
  });

  it('a passing test run proves every criterion', async () => {
    const { rt, project } = await start(team(approve([])), { 'package.json': PASSING_SCRIPT });
    const work = item(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]);
    const done = await run(rt, work.id);
    expect(done.state).toBe('completed');
    const testing = rt.orchestrator.attempts(done.id).find((a) => a.phase === 'testing')!;
    expect(rt.workItems.get(work.id).evidence).toEqual([{ kind: 'test', criterion: null, ref: testing.artifactId, runId: done.id, by: 'orchestrator', at: expect.any(String) }]);
  });

  it('no tests prove nothing', async () => {
    const { rt, project } = await start(team(approve([])), { 'package.json': JSON.stringify({ scripts: { dev: 'next dev' } }) });
    const work = item(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }], TWO, { runPolicy: { reviewRounds: 1 } });
    await run(rt, work.id);
    expect(rt.workItems.get(work.id).evidence).toEqual([]);
  }, 15_000);
});
