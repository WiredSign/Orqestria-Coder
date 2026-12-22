/**
 * The orchestrator checks a spec finding's quote against what the run was given before the review is
 * stored, and keeps who wrote the quoted text (handoff lessons design, step 1); a Dynamic lead's
 * decisions keep their class, so only taste and technical direction count as gaps in the brief.
 */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { newLeadBudget } from '../src/projectLeadResources.ts';
import { PROJECT_RUN_DOCUMENTS } from '../src/projectRun.ts';
import { decisionRecordKey, recordReviewDecision } from '../src/workflow/reviewDecisions.ts';
import { cleanup } from './helpers.ts';
import { approve, item, run, setup } from './evidenceHelpers.ts';

const open: Array<{ rt: Runtime; dir: string }> = [];
afterEach(() => {
  for (const { rt, dir } of open.splice(0)) { rt.close(); cleanup(dir); }
});

const spec = (quote: string, gap = 'ambiguous') => ({ severity: 'major', kind: 'fix', cause: 'spec', specGap: gap, specQuote: quote, location: 'migration.sql', evidence: 'Two readings.', fix: 'Pick one.' });

/** Maya asks for changes with `first` in round 1 and `second` in round 2, then approves. */
function reviewer(first: unknown[], second: unknown[] = []): ScriptFn {
  let round = 0;
  return async (req) => {
    if (req.role === 'reviewer') {
      round++;
      const findings = round === 1 ? first : round === 2 ? second : [];
      return { answer: findings.length ? JSON.stringify({ verdict: 'changes_requested', summary: 's', findings }) : approve() };
    }
    writeFileSync(join(req.cwd, 'migration.sql'), `-- ${Date.now()} ${Math.random()}\n`);
    return { answer: 'LEAD-SELF-SUMMARY: changed files' };
  };
}

async function runWith(script: ScriptFn, files: Record<string, string> = {}) {
  const made = await setup(script, files);
  open.push(made);
  const { rt, project } = made;
  const work = rt.workItems.update(item(rt, project.id, [{ type: 'implementation', reviewerCount: 1 }], ['Closed orders are in orders_archive'], { runPolicy: { reviewRounds: 3, restarts: 0 } }).id,
    { description: 'Archive the closed orders of 2023 before the cut-over.' }, 'u');
  return { ...made, work };
}

const findingsOf = (rt: Runtime, runId: string) => rt.orchestrator.attempts(runId).filter((a) => a.phase === 'implementation')
  .map((a) => rt.orchestrator.reviews(a.id).flatMap((r) => r.findings));

describe('a spec finding of a run', () => {
  it('names the brief author when it quotes the task, and nobody when the quote is made up', async () => {
    const { rt, work } = await runWith(reviewer([spec('Archive the closed orders of 2023'), spec('Delete the closed orders of 2023')]));
    const leo = rt.agents.list().find((a) => a.name === 'Leo')!;
    rt.workItems.setBriefAuthor(work.id, leo.id);
    const done = await run(rt, work.id);
    const [quoted, invented] = findingsOf(rt, done.id)[0]!;
    expect(quoted).toMatchObject({ cause: 'spec', specSource: { kind: 'task_spec', author: leo.id } });
    expect(invented!.cause).toBe('uncertain');
    expect(invented!.specSource).toBeUndefined();
  }, 60_000);

  it('names the earlier round’s reviewer when it quotes that finding', async () => {
    const earlier = { severity: 'major', kind: 'fix', cause: 'code', location: 'migration.sql', evidence: 'Old rows must be archived before the cut-over.', fix: 'Archive them first.' };
    const { rt, work } = await runWith(reviewer([earlier], [spec('Old rows must be archived before the cut-over.', 'wrong')]));
    const done = await run(rt, work.id);
    const maya = rt.agents.list().find((a) => a.name === 'Maya')!;
    expect(findingsOf(rt, done.id)[1]![0]).toMatchObject({ cause: 'spec', specSource: { kind: 'finding', author: maya.id } });
  }, 60_000);

  it('names the research slice’s lead when it quotes the run’s research document at the base commit', async () => {
    const research = 'Archiving moves closed records to the archive table.';
    const { rt, project, work } = await runWith(reviewer([spec(research)]), { [PROJECT_RUN_DOCUMENTS.research]: `# Research\n\n${research}\n` });
    const nova = rt.agents.list().find((a) => a.name === 'Nova')!;
    rt.projectLead.update(project.id, { agentId: nova.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'test');
    rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Archive closed records', committed: true }, 'test');
    const mandate = rt.projectRun.start(project.id, { budget: 100, deadline: new Date(Date.now() + 3_600_000).toISOString() }, 'test');
    const slice = (stage: string, itemId: string) => {
      const conversationId = randomUUID(), at = new Date().toISOString();
      rt.db.prepare('INSERT INTO chat_conversations (id, project_id, agent_id, title, created_by, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?)').run(conversationId, project.id, stage, 'test', at, at);
      const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: null, originMessageId: null, title: stage, summary: '', consult: [], path: 'chat', autonomy: 'autonomous', status: 'running', settings: { projectRunId: mandate.id, projectRunStage: stage, leadBudget: newLeadBudget(100) } as never }, 'test');
      rt.chat.tasks.update(task.id, { workItemIds: [itemId] }, 'test');
    };
    const researched = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Research', preferredLeadAgentId: nova.id }, 'u');
    slice('research', researched.id);
    slice('build', work.id);
    const done = await run(rt, work.id);
    expect(findingsOf(rt, done.id)[0]![0]).toMatchObject({ cause: 'spec', specSource: { kind: 'document', author: nova.id, path: PROJECT_RUN_DOCUMENTS.research } });
  }, 60_000);
});

describe('a recorded decision', () => {
  it('keeps its class in the provenance', async () => {
    const { rt, project, work } = await runWith(reviewer([]));
    recordReviewDecision(rt.knowledge, { projectId: project.id, workItem: { id: work.id, title: work.title }, phase: 'dynamic', questions: ['archive-or-delete'], decision: 'Move the rows', why: 'Undoable', decidedBy: 'Leo', assumed: true, decisionClass: 'technical_direction' });
    const doc = rt.knowledge.list(project.id, { workItemId: work.id }).find((d) => d.canonicalKey === decisionRecordKey(work.id))!;
    expect(rt.knowledge.revisions(doc.id).at(-1)!.provenance).toMatchObject({ assumed: true, class: 'technical_direction' });
  }, 60_000);
});
