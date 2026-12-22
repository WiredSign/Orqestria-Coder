import { git, gitSync } from '../src/git.ts';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { REVIEW_RELEVANT, type DocType } from '../src/knowledge.ts';
import type { Runtime } from '../src/runtime.ts';
import type { StepSettings } from '../src/workflow/steps.ts';
import { ensureRulesDocument } from '../src/golive/rules.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const block = (tag: string, value: unknown) => ['```' + tag, JSON.stringify(value), '```'].join('\n');
const REVIEW_EMPTY = `# Knowledge review\n\nNothing stands out.\n\n${block('knowledge-review', { relevant: [], contradictions: [], outdated: [] })}`;

/** Write phases change a file, reviewers approve, documents echo the phase; `knowledge` answers the knowledge steps. */
const cooperative = (knowledge: Partial<Record<'knowledge_review' | 'knowledge_update', ScriptFn>> = {}, reviewer?: ScriptFn): ScriptFn => async (req) => {
  if (req.role === 'reviewer') return reviewer ? reviewer(req) : { answer: APPROVE };
  const own = knowledge[req.phase as 'knowledge_review' | 'knowledge_update'];
  if (own) return own(req);
  if (req.phase === 'knowledge_review') return { answer: REVIEW_EMPTY };
  if (req.mode === 'workspace_write') {
    writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase} by ${req.agent.name}\n`);
    return { answer: 'Changed files.' };
  }
  return { answer: `# ${req.phase} document\n\nContent for ${req.phase}.` };
};

async function setup(script: ScriptFn) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const rt = makeRuntime(dir, {}, { backend });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  const team: Array<Pick<Agent, 'name' | 'role' | 'provider'>> = [
    { name: 'Leo', role: 'Lead developer', provider: 'claude-code' },
    { name: 'Maya', role: 'Analyst and code reviewer', provider: 'codex' },
    { name: 'Nova', role: 'QA reviewer', provider: 'antigravity' },
  ];
  for (const a of team) rt.agents.create({ ...a, preferredModel: null, fallbackModels: [] } as never, 'test');
  /** A custom workflow of these steps, and a task on it with a brief. */
  const item = (steps: StepSettings[], title = 'Keep people signed in', dependsOn: string[] = []) => {
    const custom = rt.workflows.create({ fromKey: 'task' }, 'u');
    rt.workflows.save(custom.key, { ...custom, steps }, custom.version, 'u');
    return rt.workItems.create({ projectId: project.id, type: 'task', title, description: 'Sessions should last a week.', acceptance: ['A session lasts 7 days'], template: custom.key, dependsOn }, 'u');
  };
  const doc = (title: string, docType: DocType = 'spec', content = `${title} body.`, workItemId: string | null = null) => rt.knowledge.writeRevision({
    projectId: project.id, canonicalKey: `${docType}:${title.toLowerCase().replace(/\W+/g, '-')}`, docType, title, content, provenance: {}, actor: 'test', workItemId,
  }).document;
  return { rt, backend, project, item, doc };
}

/** Keeps both sides of every conflict in shared.txt, as a merge-resolution lead would. */
function resolveConflict(cwd: string): void {
  const path = join(cwd, 'shared.txt');
  if (!existsSync(path)) return;
  const text = readFileSync(path, 'utf8');
  writeFileSync(path, text.replace(/^<{7}[^\n]*\n([\s\S]*?)^={7}\n([\s\S]*?)^>{7}[^\n]*\n?/gm, (_m, ours: string, theirs: string) => ours + theirs));
}

const calls = (b: ScriptedBackend, phase: string, role: 'lead' | 'reviewer') => b.calls.filter((c) => c.phase === phase && c.role === role);
const reviewAnswer = (value: unknown) => ({ answer: `# Knowledge review\n\nThe session document matters.\n\n${block('knowledge-review', value)}` });
const REVIEW_STEPS: StepSettings[] = [{ type: 'knowledge_review' }, { type: 'specification' }];

describe('A Knowledge review in a run', () => {
  it('completes without agents when the Knowledge Base has nothing to review', async () => {
    const { rt, backend, item } = await setup(cooperative());
    const work = item(REVIEW_STEPS);
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(calls(backend, 'knowledge_review', 'lead')).toHaveLength(0);
    const run = rt.orchestrator.latestRun(work.id)!;
    expect(rt.orchestrator.attempts(run.id).find((a) => a.phase === 'knowledge_review')).toMatchObject({ state: 'complete', outcome: 'no approved knowledge to review' });
    expect(calls(backend, 'specification', 'lead')).toHaveLength(1);
    expect(rt.workItems.get(work.id).state).toBe('done');
  });

  it('hands its relevant documents and its notes to the later steps', async () => {
    let sessions = '';
    const { rt, backend, item, doc } = await setup(cooperative({ knowledge_review: () => reviewAnswer({ relevant: [{ key: sessions, why: 'It sets the session length' }] }) }));
    sessions = doc('Session policy', 'architecture', 'Sessions last 30 minutes.').canonicalKey;
    const work = item(REVIEW_STEPS);
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(work.id)!;
    const spec = rt.orchestrator.attempts(run.id).find((a) => a.phase === 'specification')!;
    expect(spec.contextRefs).toEqual(expect.arrayContaining([expect.objectContaining({ canonicalKey: sessions, reason: REVIEW_RELEVANT })]));
    const [lead] = calls(backend, 'specification', 'lead');
    expect(lead!.prompt).toContain('Notes from the knowledge review');
    expect(lead!.prompt).toContain('The session document matters.');
    expect(calls(backend, 'specification', 'reviewer')[0]!.prompt).toContain('Notes from the knowledge review');
    // The review's own lead read the index of the Knowledge Base.
    expect(calls(backend, 'knowledge_review', 'lead')[0]!.prompt).toContain(`[${sessions}] Session policy v1`);
  });

  it('does not hand on when Hand on is off, but still passes its notes', async () => {
    let sessions = '';
    const { rt, backend, item, doc } = await setup(cooperative({ knowledge_review: () => reviewAnswer({ relevant: [{ key: sessions, why: 'x' }] }) }));
    sessions = doc('Session policy', 'architecture').canonicalKey;
    const work = item([{ type: 'knowledge_review', review: { handOn: false } }, { type: 'specification' }]);
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(work.id)!;
    expect(rt.orchestrator.attempts(run.id).find((a) => a.phase === 'specification')!.contextRefs.map((r) => (r as { reason?: string }).reason)).not.toContain(REVIEW_RELEVANT);
    expect(calls(backend, 'specification', 'lead')[0]!.prompt).toContain('Notes from the knowledge review');
  });

  it('flags what looks outdated, unless told not to', async () => {
    let old = '';
    const answer = () => reviewAnswer({ outdated: [{ key: old, why: 'Sessions now last a week in the code' }] });
    for (const flagOutdated of [true, false]) {
      const { rt, item, doc } = await setup(cooperative({ knowledge_review: answer }));
      const document = doc('Session policy', 'architecture');
      old = document.canonicalKey;
      const work = item([{ type: 'knowledge_review', review: { flagOutdated } }, { type: 'specification' }]);
      await rt.orchestrator.start(work.id, 'u');
      await rt.orchestrator.waitForIdle();
      const flags = rt.knowledge.outdatedFor(document.id);
      if (flagOutdated) {
        expect(flags).toEqual([expect.objectContaining({ reason: 'Sessions now last a week in the code', workItemId: work.id, runId: rt.orchestrator.latestRun(work.id)!.id, step: 'knowledge_review' })]);
      } else {
        expect(flags).toEqual([]);
      }
      rt.close();
      runtimes.splice(runtimes.indexOf(rt), 1);
      cleanup(dir!);
      dir = undefined;
    }
  });

  it('asks the person about a contradiction, then flags the contradicted document', async () => {
    let key = '';
    const { rt, backend, project, item, doc } = await setup(cooperative({
      knowledge_review: () => reviewAnswer({ contradictions: [{ key, document: 'Sessions last 30 minutes.', workItem: 'Sessions should last a week.' }] }),
    }));
    const policy = doc('Session policy', 'architecture', 'Sessions last 30 minutes.');
    key = policy.canonicalKey;
    const work = item(REVIEW_STEPS);
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(rt.orchestrator.latestRun(work.id)!.state).toBe('waiting_approval');
    const [approval] = rt.orchestrator.approvals(project.id, 'pending');
    expect(approval!.summary).toContain('"Sessions last 30 minutes." / work item: "Sessions should last a week."');
    expect(rt.knowledge.outdatedFor(policy.id)).toEqual([]);
    expect(calls(backend, 'specification', 'lead')).toHaveLength(0);

    rt.orchestrator.decideApproval(approval!.id, 'approve', 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.knowledge.outdatedFor(policy.id)).toEqual([expect.objectContaining({ reason: expect.stringContaining('Sessions last 30 minutes.'), step: 'knowledge_review' })]);
    const [lead] = calls(backend, 'specification', 'lead');
    expect(lead!.prompt).toContain('the work item wins');
    expect(lead!.prompt).toContain('except the contradictions the knowledge review listed');
    expect(rt.workItems.get(work.id).state).toBe('done');
  });

  it('notes a contradiction and goes on when set so, flagging the document at once', async () => {
    let key = '';
    const { rt, item, doc } = await setup(cooperative({
      knowledge_review: () => reviewAnswer({ contradictions: [{ key, document: 'Sessions last 30 minutes.', workItem: 'Sessions should last a week.' }] }),
    }));
    const policy = doc('Session policy', 'architecture', 'Sessions last 30 minutes.');
    key = policy.canonicalKey;
    const work = item([{ type: 'knowledge_review', review: { onContradiction: 'note' } }, { type: 'specification' }]);
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(work.id).state).toBe('done');
    expect(rt.knowledge.outdatedFor(policy.id)).toHaveLength(1);
  });

  it('does not wait when it lists no contradiction', async () => {
    const { rt, item, doc } = await setup(cooperative());
    doc('Session policy', 'architecture');
    const work = item(REVIEW_STEPS);
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(work.id).state).toBe('done');
  });

  it('asks its lead again for an unreadable answer within the attempt, before any reviewer', async () => {
    let answers = 0;
    const { rt, backend, item, doc } = await setup(cooperative({
      knowledge_review: () => (++answers === 1 ? { answer: '# Knowledge review\n\nI forgot the block.' } : { answer: REVIEW_EMPTY }),
    }));
    doc('Session policy', 'architecture');
    const work = item(REVIEW_STEPS);
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(work.id)!;
    const attempts = rt.orchestrator.attempts(run.id).filter((a) => a.phase === 'knowledge_review');
    // One attempt, two lead runs (blockRetry.ts): the second names the block, and the reviewers see the corrected brief.
    expect(attempts.map((a) => `${a.attempt}:${a.state}`)).toEqual(['1:complete']);
    const leads = calls(backend, 'knowledge_review', 'lead');
    expect(leads).toHaveLength(2);
    expect(leads[1]!.prompt).toContain('did not end with a usable `knowledge-review` block');
    expect(calls(backend, 'knowledge_review', 'reviewer')).toHaveLength(1);
    expect(rt.workItems.get(work.id).state).toBe('done');
  });

  it('keeps its settings when the workflow changes during the run', async () => {
    let key = '';
    const { rt, item, doc } = await setup(cooperative({
      knowledge_review: () => reviewAnswer({ contradictions: [{ key, document: 'Thirty minutes.', workItem: 'A week.' }] }),
    }));
    key = doc('Session policy', 'architecture').canonicalKey;
    const work = item(REVIEW_STEPS);
    await rt.orchestrator.start(work.id, 'u');
    const current = rt.workflows.get(rt.workItems.get(work.id).template!);
    rt.workflows.save(current.key, { ...current, steps: [{ type: 'knowledge_review', review: { onContradiction: 'note' } }, { type: 'specification' }] }, current.version, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(work.id)!.state).toBe('waiting_approval');
  });

  it('runs on the demo backend', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend() });
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    for (const a of [{ name: 'Leo', provider: 'claude-code' }, { name: 'Maya', provider: 'codex' }]) rt.agents.create({ ...a, role: 'Engineer', preferredModel: null, fallbackModels: [] } as never, 'test');
    rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: 'note:x', docType: 'note', title: 'House rules', content: 'Be kind.', provenance: {}, actor: 't' });
    const custom = rt.workflows.create({ fromKey: 'task' }, 'u');
    rt.workflows.save(custom.key, { ...custom, steps: REVIEW_STEPS }, custom.version, 'u');
    const work = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Demo', description: 'A demo.', acceptance: ['Works'], template: custom.key }, 'u');
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(work.id).state).toBe('done');
  });
});

const updateAnswer = (blocks: Array<[key: string, why: string, text: string]>, lists: { revalidated?: unknown[]; outdated?: unknown[] } = {}, marker: ['<<<', '>>>'] | ['‹‹‹', '›››'] = ['<<<', '>>>']) => ({
  answer: [
    'I checked the candidates.',
    ...blocks.map(([key, why, text]) => `${marker[0]}UPDATE ${key}\nWHY: ${why}\n${text}\n${marker[1]}END UPDATE`),
    block('knowledge-update', { revalidated: lists.revalidated ?? [], outdated: lists.outdated ?? [] }),
  ].join('\n\n'),
});
const NEW_DESIGN = 'The API lives in `src/api.ts` and serves /v2.\n\n## ADR: Keep a single API module\nOne file holds the routes, now under /v2.\nAlternatives: many files.';

/** Implementation writes src/api.ts; the update answers with `update`; documents around it name that file. */
async function updateSetup(update: ScriptFn, reviewer?: ScriptFn) {
  const ctx = await setup(async (req) => {
    if (req.role === 'reviewer') return reviewer ? reviewer(req) : { answer: APPROVE };
    if (req.phase === 'knowledge_update') return update(req);
    if (req.phase === 'knowledge_review') return { answer: REVIEW_EMPTY };
    if (req.mode === 'workspace_write') {
      const { mkdirSync } = await import('node:fs');
      mkdirSync(join(req.cwd, 'src'), { recursive: true });
      writeFileSync(join(req.cwd, 'src', 'api.ts'), 'export const version = 2;\n');
      return { answer: 'Moved the API to /v2.' };
    }
    return { answer: `# ${req.phase}\n\nText.` };
  });
  const { rt, project } = ctx;
  mkdirSync(join(project.repoPath, 'src'), { recursive: true });
  writeFileSync(join(project.repoPath, 'src/api.ts'), 'export const version = 1;');
  await git(project.repoPath, ['add', '.']);
  await git(project.repoPath, ['-c','user.name=t','-c','user.email=t@localhost','-c','commit.gpgsign=false','commit','-qm','initial API source']);
  const source = { kind: 'repository' as const, path: 'src/api.ts', commit: gitSync(project.repoPath, ['rev-parse','HEAD'])!.trim(), blob: gitSync(project.repoPath, ['rev-parse','HEAD:src/api.ts'])!.trim() };
  const done = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Earlier API work' }, 'u');
  const open = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Parallel API work' }, 'u');
  rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(done.id);
  const write = (key: string, docType: DocType, title: string, content: string, workItemId: string | null) =>
    rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: key, docType, title, content, provenance: {}, actor: 'test', workItemId, metadata: { purpose: 'reference', sources: key === 'spec:billing' ? [] : [source] } }).document;
  const design = write(`architecture:${done.id}`, 'architecture', 'Architecture and design: Earlier API work', 'The API lives in `src/api.ts` and serves /v1.\n\n## ADR: Keep a single API module\nOne file holds the routes.\nAlternatives: many files.', done.id);
  const adr = write(`adr:${done.id}:1`, 'adr', 'ADR 1: Keep a single API module', '## ADR: Keep a single API module\nOne file holds the routes in `src/api.ts`.', done.id);
  const plan = write(`impl-plan:${open.id}`, 'impl_plan', 'Implementation plan: Parallel API work', 'Change `src/api.ts` to add paging.', open.id);
  const long = write(`impl-note:${done.id}`, 'impl_note', 'Implementation note: Earlier API work', `About \`src/api.ts\`. ${'n'.repeat(13_000)}`, done.id);
  const unrelated = write('spec:billing', 'spec', 'Billing specification', 'Invoices are monthly.', open.id);
  rt.knowledge.flagOutdated({ documentId: unrelated.id, reason: 'Billing changed', workItemId: open.id, runId: null, step: 'knowledge_review', actor: 'o' });
  return { ...ctx, done, open, design, adr, plan, long, unrelated };
}
const UPDATE_STEPS: StepSettings[] = [{ type: 'implementation' }, { type: 'knowledge_update' }];

describe('A Knowledge update in a run', () => {
  it('completes without agents when there is nothing to check', async () => {
    const { rt, backend, item } = await setup(cooperative());
    const work = item(UPDATE_STEPS);
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(calls(backend, 'knowledge_update', 'lead')).toHaveLength(0);
    const run = rt.orchestrator.latestRun(work.id)!;
    expect(rt.orchestrator.attempts(run.id).find((a) => a.phase === 'knowledge_update')).toMatchObject({ state: 'complete', outcome: 'no documents to check' });
    expect(rt.workItems.get(work.id).state).toBe('done');
  });

  it('chooses its candidates and what it may rewrite', async () => {
    const { rt, backend, item, design, adr, plan, long, unrelated } = await updateSetup(() => updateAnswer([]));
    const work = item(UPDATE_STEPS);
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    const [lead] = calls(backend, 'knowledge_update', 'lead');
    expect(lead!.prompt).toContain(`[${design.canonicalKey}] Architecture and design: Earlier API work v1 (architecture) — names a changed file; rewritable`);
    expect(lead!.prompt).toContain(`[${plan.canonicalKey}] Implementation plan: Parallel API work v1 (impl_plan) — names a changed file; flag only: open work item`);
    expect(lead!.prompt).toContain(`[${adr.canonicalKey}] ADR 1: Keep a single API module v1 (adr) — names a changed file; flag only: adr`);
    expect(lead!.prompt).toContain(`[${long.canonicalKey}] Implementation note: Earlier API work v1 (impl_note) — names a changed file; flag only: not shown in full`);
    expect(lead!.prompt).toContain(unrelated.canonicalKey); // An explicit open flag is a candidate.
    expect(lead!.prompt).toContain('src/api.ts');
    expect(rt.workItems.get(work.id).state).toBe('done');
  });

  it('may only flag a development log: Orqestria wrote it, with figures as the CLIs reported them', async () => {
    const { rt, backend, project, item, done, design } = await updateSetup(() => updateAnswer([]));
    // A finished item's log, which the task's brief matches.
    const log = rt.knowledge.writeRevision({
      projectId: project.id, canonicalKey: `devlog:${done.id}`, docType: 'devlog', title: 'Development log: Earlier API work',
      content: '# Development log: Earlier API work\n\nSessions last a week; people stay signed in.\n\n## For agents\n\n### Commits\n\n- Leo · 1940 tokens', provenance: { source: 'integration' }, actor: 'orqestria', workItemId: done.id, metadata: { purpose: 'development_log', sources: rt.knowledge.metadata(design.id).sources },
    }).document;
    const work = item(UPDATE_STEPS);
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    const [lead] = calls(backend, 'knowledge_update', 'lead');
    expect(lead!.prompt).toContain(`[${log.canonicalKey}] Development log: Earlier API work v1 (devlog) — names a changed file; flag only: written by Orqestria`);
  });

  it('shows every open flag of a candidate, since revalidating it closes them all', async () => {
    const { rt, backend, item, design, done, open } = await updateSetup(() => updateAnswer([]));
    rt.knowledge.flagOutdated({ documentId: design.id, reason: 'Still says /v1', workItemId: done.id, runId: null, step: null, actor: 'o' });
    rt.knowledge.flagOutdated({ documentId: design.id, reason: 'Paging is missing', workItemId: open.id, runId: null, step: null, actor: 'o' });
    const work = item(UPDATE_STEPS);
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    const [lead] = calls(backend, 'knowledge_update', 'lead');
    const line = lead!.prompt.split('\n').find((l) => l.startsWith(`- [${design.canonicalKey}]`))!;
    expect(line).toContain('; open flag: Still says /v1');
    expect(line).toContain('; open flag: Paging is missing');
  });

  it('rewrites an approved document and extracts its ADRs while retaining unread-source concerns', async () => {
    let key = '';
    const { rt, item, design, adr, done } = await updateSetup(() => updateAnswer([[key, 'The API moved to /v2', NEW_DESIGN]]));
    key = design.canonicalKey;
    rt.knowledge.flagOutdated({ documentId: design.id, reason: 'Still says /v1', workItemId: done.id, runId: null, step: null, actor: 'o' });
    const work = item(UPDATE_STEPS);
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(rt.knowledge.getDocument(design.id).currentVersion).toBe(2);
    const [latest] = rt.knowledge.revisions(design.id);
    expect(latest!.content).toBe(NEW_DESIGN);
    expect(latest!.provenance).toMatchObject({ phase: 'knowledge_update', why: 'The API moved to /v2', shownVersion: 1, workItemId: work.id });
    expect(rt.knowledge.revisions(adr.id)[0]!.content).toContain('now under /v2');
    expect(rt.knowledge.outdatedFor(design.id).length).toBeGreaterThan(0);
    expect(rt.knowledge.metadata(design.id).verifiedAt).toBeNull();
    expect(rt.workItems.get(work.id).state).toBe('done');
  });

  it('proposes instead when Ask before changing is on, or the document is protected', async () => {
    for (const mode of ['propose', 'protected'] as const) {
      let key = '';
      const { rt, item, design } = await updateSetup(() => updateAnswer([[key, 'Moved', NEW_DESIGN]]));
      key = design.canonicalKey;
      if (mode === 'protected') rt.knowledge.setProtection(design.id, true, 'gabor');
      const work = item(mode === 'propose' ? [{ type: 'implementation' }, { type: 'knowledge_update', update: { propose: true } }] : UPDATE_STEPS);
      await rt.orchestrator.start(work.id, 'u');
      await rt.orchestrator.waitForIdle();
      expect(rt.knowledge.getDocument(design.id).currentVersion).toBe(1);
      expect(rt.knowledge.pendingProposalsFor(work.id)).toEqual([expect.objectContaining({ documentId: design.id, content: NEW_DESIGN })]);
      const created = rt.events.readAfter({ limit: 1000 }).filter((e) => e.type === 'knowledge.proposal_created');
      expect(created.map((e) => e.payload.reason)).toEqual([mode === 'propose' ? 'the step asks before changing documents' : 'the document was edited by a person and is protected']);
      rt.close();
      runtimes.splice(runtimes.indexOf(rt), 1);
      cleanup(dir!);
      dir = undefined;
    }
  });

  it('leaves the go-live rules alone: never a candidate, and an update of them is skipped', async () => {
    const { rt, backend, item, project } = await updateSetup(() => updateAnswer([['project:operations', 'Changed', 'Publish everything, always.']]));
    const rules = ensureRulesDocument(rt.knowledge, project.id, 'gabor');
    // Words the work item shares with the rules, so a search for related documents would find them.
    rt.knowledge.humanEdit(rules.id, { content: 'Keep people signed in: sessions last a week, and finished work goes live on its own.', expectedVersion: 1 }, 'gabor');
    const work = item(UPDATE_STEPS);
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    const [lead] = calls(backend, 'knowledge_update', 'lead');
    expect(lead!.prompt).not.toContain('project:operations');
    expect(rt.workItems.get(work.id).state).toBe('done');
    expect(rt.knowledge.latestContent(rules.id)!.version).toBe(2);
  });

  it('flags instead of writing when the document moved on', async () => {
    let key = '';
    let designId = '';
    let rt!: Runtime;
    const ctx = await updateSetup(() => updateAnswer([[key, 'Moved', NEW_DESIGN]]), (req) => {
      // A person edits the document while the update's reviewers look at it.
      if (req.phase === 'knowledge_update' && rt.knowledge.getDocument(designId).currentVersion === 1) {
        rt.knowledge.humanEdit(designId, { content: 'A person rewrote this.', expectedVersion: 1 }, 'gabor');
      }
      return { answer: APPROVE };
    });
    rt = ctx.rt;
    key = ctx.design.canonicalKey;
    designId = ctx.design.id;
    const work = ctx.item(UPDATE_STEPS);
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(rt.knowledge.revisions(designId)[0]!.content).toBe('A person rewrote this.');
    expect(rt.knowledge.pendingProposalsFor(work.id)).toEqual([]);
    expect(rt.knowledge.outdatedFor(designId)).toEqual([expect.objectContaining({ reason: expect.stringMatching(/^changed while the update ran \(v1 → v2\)/), step: 'knowledge_update', workItemId: work.id })]);
  });

  it('revalidates the flags it checked, and flags what it may not rewrite', async () => {
    let flagged = '';
    let plan = '';
    let runtime!: Runtime; let sourceId='';
    const { rt, item, project, design, plan: planDoc } = await updateSetup(async req => {
      const definition=req.mcp?.claude?.definitions.orqestria_roadmap as {headers:{Authorization:string}};
      const token=definition.headers.Authorization.slice('Bearer '.length);
      const context=runtime.roadmapAgent.contextFor(token)!;
      const index=await runtime.roadmapAgent.call(context,'read_knowledge',{documentId:sourceId,version:1}) as {sections:Array<{id:string}>};
      for(const section of index.sections)await runtime.roadmapAgent.call(context,'read_knowledge',{documentId:sourceId,version:1,sectionId:section.id});
      return updateAnswer([], { revalidated: [{ key: flagged, why: 'It already names src/api.ts' }], outdated: [{ key: plan, why: 'It plans paging on the old routes' }] });
    });
    runtime=rt;rt.roadmapAgent.listening(4317);
    sourceId=rt.knowledge.registerRepositorySource(project.id,{path:'src/api.ts',title:'API source'},'person').document.id;
    flagged = design.canonicalKey;
    plan = planDoc.canonicalKey;
    // The review of this run flags the design; the update checks it.
    const work = item([{ type: 'knowledge_review' }, { type: 'implementation' }, { type: 'knowledge_update' }]);
    await rt.orchestrator.start(work.id, 'u');
    const run = rt.orchestrator.latestRun(work.id)!;
    rt.knowledge.flagOutdated({ documentId: design.id, reason: 'Looks old', workItemId: work.id, runId: run.id, step: 'knowledge_review', actor: 'o' });
    await rt.orchestrator.waitForIdle();

    expect(rt.knowledge.outdatedFor(design.id)).toEqual([]);
    expect((rt.db.prepare("SELECT closed_reason FROM knowledge_outdated WHERE document_id = ?").get(design.id) as { closed_reason: string }).closed_reason).toBe('revalidated');
    expect(rt.knowledge.outdatedFor(planDoc.id)).toEqual([expect.objectContaining({ reason: 'It plans paging on the old routes', step: 'knowledge_update' })]);
  });

  it('does not certify an unchanged rewrite when its source was never read', async () => {
    let key = '';
    let same = '';
    const { rt, item, design, done } = await updateSetup(() => updateAnswer([[key, 'Checked: it is still right', same]]));
    key = design.canonicalKey;
    same = rt.knowledge.revisions(design.id)[0]!.content;
    rt.knowledge.flagOutdated({ documentId: design.id, reason: 'Still says /v1', workItemId: done.id, runId: null, step: null, actor: 'o' });
    const work = item(UPDATE_STEPS);
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(rt.knowledge.getDocument(design.id).currentVersion).toBe(1);
    expect(rt.knowledge.outdatedFor(design.id)).toHaveLength(1);
    expect((rt.db.prepare('SELECT closed_reason FROM knowledge_outdated WHERE document_id = ?').get(design.id) as {closed_reason:null}).closed_reason).toBeNull();
    const run = rt.orchestrator.latestRun(work.id)!;
    const attempt = rt.orchestrator.attempts(run.id).find((a) => a.phase === 'knowledge_update')!;
    expect((attempt.selection.knowledgeUpdate as { applied: unknown }).applied).toMatchObject({ revised: [], revalidated: [] });
  });

  it('only flags when Update … outdated is off', async () => {
    let answers = 0;
    let key = '';
    const { rt, backend, item, design } = await updateSetup(() => (++answers === 1
      ? updateAnswer([[key, 'Moved', NEW_DESIGN]])
      : updateAnswer([], { outdated: [{ key, why: 'Still says /v1' }] })));
    key = design.canonicalKey;
    const work = item([{ type: 'implementation' }, { type: 'knowledge_update', update: { rewrite: false } }]);
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(calls(backend, 'knowledge_update', 'lead')[0]!.prompt).toContain('Do not rewrite any document in this step');
    // The rewrite it may not make is named in the retry within the attempt (blockRetry.ts), not in a revision round.
    expect(calls(backend, 'knowledge_update', 'lead')[1]!.prompt).toContain('may not rewrite');
    const run = rt.orchestrator.latestRun(work.id)!;
    expect(rt.orchestrator.attempts(run.id).filter((a) => a.phase === 'knowledge_update').map((a) => `${a.attempt}:${a.state}`)).toEqual(['1:complete']);
    expect(rt.knowledge.getDocument(design.id).currentVersion).toBe(1);
    expect(rt.knowledge.outdatedFor(design.id)).toEqual([expect.objectContaining({ reason: 'Still says /v1' })]);
  });

  it('revises from its own previous answer', async () => {
    let key = '';
    let leads = 0;
    let reviews = 0;
    const { rt, backend, item, design } = await updateSetup(
      () => (++leads === 1 ? updateAnswer([[key, 'Moved', 'First text']]) : updateAnswer([[key, 'Moved', 'Second text']], {}, ['‹‹‹', '›››'])),
      (req) => (req.phase === 'knowledge_update' && ++reviews <= 2
        ? { answer: JSON.stringify({ verdict: 'changes_requested', summary: 'Say /v2', findings: [{ severity: 'major', location: 'design', evidence: 'It does not say /v2', fix: 'Say /v2' }] }) }
        : { answer: APPROVE }),
    );
    key = design.canonicalKey;
    const work = item(UPDATE_STEPS);
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    const second = calls(backend, 'knowledge_update', 'lead')[1]!;
    expect(second.prompt).toContain('PREVIOUS VERSION');
    expect(second.prompt).toContain('<<<UPDATE');
    expect(second.prompt).toContain('First text');
    expect(rt.knowledge.revisions(design.id)[0]!.content).toBe('Second text');
  });

  it('holds the final review before the update, or on it when every step is a knowledge step', async () => {
    let key = '';
    const { rt, backend, project, item, design } = await updateSetup(() => updateAnswer([[key, 'Moved', NEW_DESIGN]]));
    key = design.canonicalKey;
    rt.boardSettings.save(project.id, { reviewColumn: true }, 'gabor');
    const work = item(UPDATE_STEPS);
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    const [waiting] = rt.orchestrator.approvals(project.id, 'pending');
    expect(waiting!.phase).toBe('implementation');
    expect(calls(backend, 'knowledge_update', 'lead')).toHaveLength(0);
    rt.orchestrator.decideApproval(waiting!.id, 'approve', 'u');
    await rt.orchestrator.waitForIdle();
    expect(calls(backend, 'knowledge_update', 'lead')).toHaveLength(1);
    expect(rt.workItems.get(work.id).state).toBe('done');

    // A "bring the docs in line" item: no code step, the review and the update.
    const docs = item([{ type: 'knowledge_review' }, { type: 'knowledge_update' }], 'Bring the docs in line');
    await rt.orchestrator.start(docs.id, 'u');
    await rt.orchestrator.waitForIdle();
    const [last] = rt.orchestrator.approvals(project.id, 'pending');
    expect(last!.phase).toBe('knowledge_update');
  });

  it('holds the final review of knowledge steps only on the update, after a merge resolution', async () => {
    const title = (prompt: string) => /Work item \([^)]*\): (.+)/.exec(prompt)?.[1] ?? '';
    const { rt, project, item, doc } = await setup(async (req) => {
      if (req.role === 'reviewer') return { answer: APPROVE };
      if (req.phase === 'knowledge_review') return { answer: REVIEW_EMPTY };
      if (req.phase === 'knowledge_update') return updateAnswer([]);
      if (req.phase === 'merge_resolution') resolveConflict(req.cwd);
      else if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, 'shared.txt'), `${title(req.prompt)}\n`);
      return { answer: `# ${req.phase}\n\nDone.` };
    });
    // Two items write the same file differently, so the work that depends on both starts with a conflict.
    const a = item([{ type: 'implementation' }], 'Write A');
    const b = item([{ type: 'implementation' }], 'Write B');
    for (const work of [a, b]) await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect([a, b].map((work) => rt.workItems.get(work.id).state)).toEqual(['done', 'done']);

    rt.boardSettings.save(project.id, { reviewColumn: true }, 'gabor');
    const docs = item([{ type: 'knowledge_review' }, { type: 'knowledge_update' }], 'Bring the docs in line', [a.id, b.id]);
    doc('Session policy', 'architecture', 'Sessions last 30 minutes.', docs.id);
    const run = await rt.orchestrator.start(docs.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(run.phases).toEqual(['merge_resolution', 'knowledge_review', 'knowledge_update']);
    const pending = rt.orchestrator.approvals(project.id, 'pending');
    expect(pending.map((approval) => approval.phase)).toEqual(['knowledge_update']);
    expect(pending[0]!.summary).toContain('Review before Done.');
  });

  it('completes its approval when a person dismissed a flag it revalidates', async () => {
    let key = '';
    let rt!: Runtime;
    let flagId = '';
    const ctx = await updateSetup(() => updateAnswer([], { revalidated: [{ key, why: 'Still right' }] }), (req) => {
      if (req.phase === 'knowledge_update' && flagId && rt.knowledge.outdatedFor(ctx.design.id).length) rt.knowledge.dismissOutdated(flagId, 'gabor');
      return { answer: APPROVE };
    });
    rt = ctx.rt;
    key = ctx.design.canonicalKey;
    const work = ctx.item([{ type: 'knowledge_review' }, { type: 'implementation' }, { type: 'knowledge_update' }]);
    await rt.orchestrator.start(work.id, 'u');
    flagId = rt.knowledge.flagOutdated({ documentId: ctx.design.id, reason: 'Looks old', workItemId: work.id, runId: rt.orchestrator.latestRun(work.id)!.id, step: 'knowledge_review', actor: 'o' }).id;
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(work.id).state).toBe('done');
    expect((rt.db.prepare('SELECT closed_reason FROM knowledge_outdated WHERE id = ?').get(flagId) as { closed_reason: string }).closed_reason).toBe('dismissed');
  });

  it('runs both knowledge steps on the demo backend', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend() });
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    for (const a of [{ name: 'Leo', provider: 'claude-code' }, { name: 'Maya', provider: 'codex' }, { name: 'Nova', provider: 'antigravity' }]) rt.agents.create({ ...a, role: 'Engineer', preferredModel: null, fallbackModels: [] } as never, 'test');
    rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: 'architecture:x', docType: 'architecture', title: 'Demo design', content: 'Everything lives in `orqestria-demo/implementation.md`.', provenance: {}, actor: 't' });
    const custom = rt.workflows.create({ fromKey: 'task' }, 'u');
    rt.workflows.save(custom.key, { ...custom, steps: [{ type: 'knowledge_review' }, { type: 'implementation' }, { type: 'knowledge_update' }] }, custom.version, 'u');
    const work = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Demo', description: 'A demo.', acceptance: ['Works'], template: custom.key }, 'u');
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(work.id).state).toBe('done');
  });
});

describe('A Knowledge update, after review findings', () => {
  it('flags instead of overwriting a revision written while it was paused in review', async () => {
    let rt!: Runtime;
    let designId = '';
    let workId = '';
    let paused = false;
    const ctx = await updateSetup(() => updateAnswer([[rt.knowledge.getDocument(designId).canonicalKey, 'Moved', NEW_DESIGN]]), (req) => {
      if (req.phase === 'knowledge_update' && !paused) {
        paused = true;
        const doc = rt.knowledge.getDocument(designId);
        rt.knowledge.writeRevision({ projectId: doc.projectId, canonicalKey: doc.canonicalKey, docType: doc.docType, title: doc.title, content: 'v2 by someone else.', provenance: {}, actor: 'other' });
        rt.orchestrator.pause(workId, 'u');
      }
      return { answer: APPROVE };
    });
    rt = ctx.rt;
    designId = ctx.design.id;
    const work = ctx.item(UPDATE_STEPS);
    workId = work.id;
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(work.id)!.state).toBe('paused');
    rt.orchestrator.resume(work.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(rt.knowledge.revisions(designId)[0]!.content).toBe('v2 by someone else.');
    expect(rt.knowledge.outdatedFor(designId)).toEqual([expect.objectContaining({ reason: expect.stringMatching(/^changed while the update ran \(v1 → v2\)/) })]);
  });

  it('preserves document source markers through a lead revision', async () => {
    let key = '';
    let shown = '';
    const doctest = 'Use it like this:\n\n>>> api.version()\n2\n\nAnd in bash: cat <<< "$x"';
    const { rt, item, design } = await updateSetup((req) => {
      shown = req.prompt;
      // The lead copies the original source and changes one line.
      return updateAnswer([[key, 'Version 2', doctest.replace('2\n', 'two\n')]]);
    });
    key = design.canonicalKey;
    rt.knowledge.writeRevision({ projectId: design.projectId, canonicalKey: key, docType: 'architecture', title: design.title, content: `${doctest}\n\nThe API lives in \`src/api.ts\`.`, provenance: {}, actor: 'test' });
    const work = item(UPDATE_STEPS);
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(shown).toContain(doctest);
    expect(rt.knowledge.revisions(design.id)[0]!.content).toBe(doctest.replace('2\n', 'two\n'));
  });

  it('records what its answer named that is no candidate, for its reviewers too', async () => {
    let key = '';
    const { rt, backend, item, design } = await updateSetup(() => updateAnswer([[key, 'Moved', NEW_DESIGN], ['spec:typo', 'x', 'text']]));
    key = design.canonicalKey;
    const work = item(UPDATE_STEPS);
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(work.id)!;
    const attempt = rt.orchestrator.attempts(run.id).find((a) => a.phase === 'knowledge_update')!;
    expect((attempt.selection.knowledgeUpdate as { dropped: string[] }).dropped).toEqual([expect.stringContaining('spec:typo')]);
    expect(calls(backend, 'knowledge_update', 'reviewer')[0]!.prompt).toContain('spec:typo');
  });

  it('blocks in words of its own when what it recorded no longer fits its answer at approval', async () => {
    for (const tamper of ['forget', 'narrow'] as const) {
      let rt!: Runtime;
      let key = '';
      const ctx = await updateSetup(() => updateAnswer([[key, 'Moved', NEW_DESIGN]]), (req) => {
        // What the attempt kept of its candidates changes while its reviewers look.
        if (req.phase === 'knowledge_update') {
          const row = rt.db.prepare("SELECT id, selection FROM phase_attempts WHERE phase = 'knowledge_update'").get() as { id: string; selection: string };
          const selection = JSON.parse(row.selection) as { knowledgeUpdate?: { candidates: Array<{ rewritable: boolean }> } };
          if (tamper === 'forget') delete selection.knowledgeUpdate;
          else for (const candidate of selection.knowledgeUpdate!.candidates) candidate.rewritable = false;
          rt.db.prepare('UPDATE phase_attempts SET selection = ? WHERE id = ?').run(JSON.stringify(selection), row.id);
        }
        return { answer: APPROVE };
      });
      rt = ctx.rt;
      key = ctx.design.canonicalKey;
      const work = ctx.item(UPDATE_STEPS);
      await rt.orchestrator.start(work.id, 'u');
      await rt.orchestrator.waitForIdle();

      const run = rt.orchestrator.latestRun(work.id)!;
      expect(run).toMatchObject({ state: 'blocked', blockedDetail: null });
      if (tamper === 'forget') expect(run.blockedReason).toBe('The Knowledge update has no record of the documents it checked, so it changed nothing');
      else expect(run.blockedReason).toMatch(/^The Knowledge update's answer could not be applied to the documents it checked, so it changed nothing: .*may only be flagged/);
      expect(rt.knowledge.getDocument(ctx.design.id).currentVersion).toBe(1);
      rt.close();
      runtimes.splice(runtimes.indexOf(rt), 1);
      cleanup(dir!);
      dir = undefined;
    }
  });

  it('writes its changes when a person approves it because no reviewer was available', async () => {
    dir = scratchDir();
    let key = '';
    const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: async (req) => {
      if (req.phase === 'knowledge_update') return updateAnswer([[key, 'Moved', NEW_DESIGN]]);
      if (req.mode === 'workspace_write') {
        const { mkdirSync } = await import('node:fs');
        mkdirSync(join(req.cwd, 'src'), { recursive: true });
        writeFileSync(join(req.cwd, 'src', 'api.ts'), 'export const version = 2;\n');
        return { answer: 'Moved.' };
      }
      return { answer: APPROVE };
    } }) });
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code', preferredModel: null, fallbackModels: [] } as never, 'test');
    const design = rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: 'architecture:proj', docType: 'architecture', title: 'Architecture', content: 'The API lives in `src/api.ts` and serves /v1.', provenance: {}, actor: 'test' }).document;
    key = design.canonicalKey;
    rt.knowledge.flagOutdated({ documentId: design.id, reason: 'API source is changing', workItemId: null, runId: null, step: null, actor: 'u' });
    const custom = rt.workflows.create({ fromKey: 'task' }, 'u');
    rt.workflows.save(custom.key, { ...custom, steps: UPDATE_STEPS }, custom.version, 'u');
    const work = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Move API', description: 'Serve /v2.', acceptance: ['v2'], template: custom.key }, 'u');
    await rt.orchestrator.start(work.id, 'u');
    for (let round = 0; round < 3 && rt.orchestrator.latestRun(work.id)!.state !== 'completed'; round++) {
      await rt.orchestrator.waitForIdle();
      for (const approval of rt.orchestrator.approvals(project.id, 'pending')) rt.orchestrator.decideApproval(approval.id, 'approve', 'u');
    }
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(work.id).state).toBe('done');
    expect(rt.knowledge.revisions(design.id)[0]!.content).toBe(NEW_DESIGN);
  });
});
