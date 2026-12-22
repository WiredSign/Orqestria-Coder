/**
 * The project's goals document: the canonical `project:goals` Knowledge document the hub lead
 * drafts from the brief and the person edits, and its place in every prompt a decision reads.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatTask } from '../src/chatTasks.ts';
import { ScriptedBackend, type ExecutionRequest, type ScriptFn } from '../src/execution/backend.ts';
import { GOALS_KEY } from '../src/knowledge.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { projectGoalsBlock } from '../src/workflow/prompts.ts';
import { cleanup, fakeProbe, makeRepo, makeRuntime, scratchDir } from './helpers.ts';
import { projectDecisionsBlock, recordHubDecisions } from '../src/workflow/reviewDecisions.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    await rt.chat.idle();
    rt.close();
  }
  if (dir) cleanup(dir);
  dir = undefined;
});

const GOALS = '## Success\nOrders arrive by email.';
// A Hub task runs as Dynamic (18d9ee5b): its final review names the criteria it verified.
const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [], verified: [1] });
const REJECT = JSON.stringify({ verdict: 'changes_requested', summary: 'broken', findings: [{ severity: 'major', location: 'health.ts:1', evidence: 'the checksum check fails on old rows', fix: 'handle old rows' }] });
const fence = (name: string, value: unknown) => `\n\`\`\`${name}\n${JSON.stringify(value)}\n\`\`\``;
const SPEC = {
  title: 'Add a health endpoint',
  description: 'A GET /health route for the load balancer.',
  acceptance: ['GET /health returns 200 with {"ok":true}'],
  lead: { agent: 'Leo' },
  reviewers: [{ agent: 'Maya' }],
  subtasks: [],
  askBeforeStart: false,
  askBeforeMerge: false,
  reason: '',
};
const DECISION = { choices: [{ label: 'Skip old rows', instruction: 'Skip the checksum check for rows written before the migration' }], serious: true, why: 'Backfilling rewrites rows that cannot be restored' };

/** The chat replies by what it is asked; the workflow phases change a file and get the reviewer's verdict. */
function scripted(reviewer: string): ScriptFn {
  return async (req: ExecutionRequest) => {
    if (req.phase === 'chat') {
      if (req.prompt.includes('is stuck:')) return { answer: `It touches old data.${fence('orqestria-unblock', DECISION)}` };
      if (req.prompt.includes('Now write the specification')) return { answer: `Here is the plan.${fence('orqestria-task-spec', SPEC)}` };
      return { answer: `Understood: a health endpoint.${fence('orqestria-task', { title: 'Add a health endpoint', summary: '', consult: [] })}` };
    }
    if (req.role === 'reviewer') return { answer: reviewer };
    if (req.mode === 'workspace_write') {
      writeFileSync(join(req.cwd, `${req.phase}-${Math.random().toString(36).slice(2)}.txt`), `${req.phase}\n`);
      return { answer: 'LEAD-SELF-SUMMARY: changed files' };
    }
    return { answer: `# ${req.phase}\n\nContent.` };
  };
}

async function setup(reviewer = APPROVE) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script: scripted(reviewer) });
  const listModelsFn: ConstructorParameters<typeof ProviderHealthService>[0]['listModelsFn'] = async (adapter) => ({
    provider: adapter.id, models: [...adapter.knownModels], source: 'fallback', reason: 'test', options: adapter.modelOptions([...adapter.knownModels]),
  });
  const rt = makeRuntime(dir, {}, { backend, providers: new ProviderHealthService({ cwd: dir, probeFn: fakeProbe!, listModelsFn }) });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Demo',
    // A Dynamic criterion is proven by a passing test run and the reviewer's check: the suite passes here.
    settings: { testCommand: [process.execPath, '-e', 'console.log("health checked")'] } }, 'test');
  for (const [name, role, provider] of [['Leo', 'Lead developer', 'claude-code'], ['Maya', 'Code reviewer', 'codex']] as const) {
    rt.agents.create({ name, role, provider }, 'test');
  }
  rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: GOALS_KEY, docType: 'spec', title: 'Project goals', content: GOALS, provenance: { source: 'agent_draft' }, actor: 'Orion' });
  rt.chat.updateHubSettings(project.id, { onTask: 'go', reviewRounds: 1, restarts: 0 }, 'test');
  return { rt, backend, project };
}

/** Lets the chat steps, the runs and the merge settle. */
async function settle(rt: Runtime, until: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !until(); i++) {
    await rt.chat.idle();
    await rt.orchestrator.waitForIdle();
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('the project goals document', () => {
  it('is the document under project:goals, at its latest text, and null while none exists', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir);
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Demo' }, 'test');
    expect(rt.knowledge.goals(project.id)).toBeNull();
    rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: GOALS_KEY, docType: 'spec', title: 'Project goals', content: '## Success\nOrders arrive.', provenance: { source: 'agent_draft' }, actor: 'Orion' });
    rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: GOALS_KEY, docType: 'spec', title: 'Project goals', content: GOALS, provenance: { source: 'agent_draft' }, actor: 'Orion' });
    expect(rt.knowledge.goals(project.id)).toMatchObject({ content: GOALS, document: { canonicalKey: GOALS_KEY, humanProtected: false } });
  });

  it('puts the goals block in the lead, reviewer, speaker and recovery prompts', async () => {
    const { rt, backend, project } = await setup();
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status).toBe('done');
    const lead = backend.calls.find((c) => c.role === 'lead' && c.mode === 'workspace_write')!;
    const reviewer = backend.calls.find((c) => c.role === 'reviewer')!;
    for (const call of [lead, reviewer]) {
      expect(call.prompt).toContain('PROJECT GOALS');
      expect(call.prompt).toContain('Orders arrive by email.');
    }
    const planning = backend.calls.find((c) => c.prompt.includes('Now write the specification'))!;
    expect(planning.prompt).toContain('PROJECT GOALS');
    expect(planning.prompt).toContain('Orders arrive by email.');
  });

  it('indexes project decisions for exact reads in the speaker and lead prompts', async () => {
    const { rt, backend, project } = await setup();
    recordHubDecisions(rt.knowledge, { projectId: project.id, conversationId: 'c1', title: 'Caching', decidedBy: 'Cortex', decisions: [{ questionId: 'cache-ttl', class: 'taste', choice: 'Cache for 60 s', why: 'Fast enough', basis: 'goals', reversible: true }] });
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => ['done', 'awaiting_unblock', 'failed'].includes((task = rt.chat.tasks.list(sent.conversation.id)[0])?.status ?? ''));
    expect(task!.status).toBe('done');
    const planning = backend.calls.find((c) => c.prompt.includes('Now write the specification'))!;
    const decision = rt.knowledge.decisions.list(project.id, { activeOnly: true })[0]!;
    expect(planning.prompt).toContain('DECISION INDEX');
    expect(planning.prompt).toContain(decision.id);
    expect(planning.prompt).toContain('cache-ttl');
    expect(planning.prompt).not.toContain('Cache for 60 s');
    const lead = backend.calls.find((c) => c.role === 'lead' && c.mode === 'workspace_write')!;
    expect(lead.prompt).toContain(decision.documentId);
    expect(lead.prompt).not.toContain('Cache for 60 s');
    expect(rt.knowledge.decisions.get(project.id, decision.id, decision.version).choice).toBe('Cache for 60 s');
  });

  it('bounds the current decision index and excludes full choices', async () => {
    const { rt, project } = await setup();
    for (let i = 0; i < 40; i++) {
      recordHubDecisions(rt.knowledge, { projectId: project.id, conversationId: `c${i}`, title: `Talk ${i}`, decidedBy: 'Cortex', decisions: [{ questionId: `q-${i}`, class: 'taste', choice: `Choice ${i} ${'x'.repeat(200)}`, why: '', basis: 'principle', reversible: true }] });
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const block = projectDecisionsBlock(rt.knowledge, project.id);
    // The room bounds the decisions themselves; the instruction line before them is fixed text.
    expect(block.slice(block.indexOf('\n') + 1).length).toBeLessThan(4200);
    expect(block).toContain('q-39');
    expect(block).not.toContain('"questionId":"q-0"');
    expect(block).not.toContain('Choice 39');
    expect(block).toContain('read_decision required');
    expect(projectDecisionsBlock(rt.knowledge, 'nothing')).toBe('');
  });

  it('puts the goals block in the recovery prompt of a stuck work item', async () => {
    const { rt, backend, project } = await setup(REJECT);
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint', autonomy: 'autonomous' }, 'test');
    let task: ChatTask | undefined;
    await settle(rt, () => (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status === 'awaiting_unblock');
    expect(task!.question).toMatchObject({ kind: 'unblock', serious: true });
    const diagnosis = backend.calls.find((c) => c.prompt.includes('is stuck:'))!;
    expect(diagnosis.prompt).toContain('PROJECT GOALS');
    expect(diagnosis.prompt).toContain('Orders arrive by email.');
  });

  it('says when the goals were drafted and not yet confirmed', () => {
    expect(projectGoalsBlock({ content: 'x', drafted: true })[0]).toContain('drafted by the team from the brief; the person has not confirmed it');
    expect(projectGoalsBlock({ content: 'x', drafted: false })[0]).not.toContain('not confirmed');
    expect(projectGoalsBlock(undefined)).toEqual([]);
  });
});
