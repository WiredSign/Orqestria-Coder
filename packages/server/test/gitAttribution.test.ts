import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { git } from '../src/git.ts';
import { GitAttribution, titleFromSubject } from '../src/gitAttribution.ts';
import { readLog, readTips, type LogCommit } from '../src/gitLog.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const LEAD_USAGE = { inputTokens: 100, outputTokens: 20 };
const REVIEW_USAGE = { inputTokens: 30, outputTokens: 3 };
/** One attempt of a write phase: Leo leads, Maya and Nova review. */
const ATTEMPT = { inputTokens: 100 + 2 * 30, outputTokens: 20 + 2 * 3 };
const ZERO = {
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, runs: 0, reported: 0,
  inputReported: 0, outputReported: 0, cacheReadReported: 0, cacheWriteReported: 0, costReported: 0,
};
/** Runs that reported usage with input and output only, as every run of `writer()` does. */
const inOut = (runs: number) => ({ runs, reported: runs, inputReported: runs, outputReported: runs });

/** Writes `<phase>.txt` in the given write phases (all of them by default); everyone reports usage. */
function writer(writePhases?: string[]): ScriptFn {
  return async (req) => {
    if (req.role === 'reviewer') return { answer: APPROVE, usage: REVIEW_USAGE };
    if (req.mode === 'workspace_write' && (!writePhases || writePhases.includes(req.phase))) {
      writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase}\n`);
    }
    return { answer: `${req.phase} done`, usage: LEAD_USAGE };
  };
}

async function setup(script: ScriptFn = writer()) {
  dir = scratchDir();
  const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script }) });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo }, 'test');
  for (const [name, provider] of [['Leo', 'claude-code'], ['Maya', 'codex'], ['Nova', 'antigravity']] as const) {
    // Keep one legacy model per agent so this fixture tests usage aggregation across phases.
    rt.agents.create({ name, role: name === 'Leo' ? 'Lead developer' : 'Reviewer', provider, modelSelection: null }, 'test');
  }
  // Two write phases with two reviewers each: the small workflow before it lost its documentation
  // step and second reviewer, so attribution sees several attempts and reviewers per commit.
  const small = rt.workflows.get('small');
  rt.workflows.save('small', { ...small, steps: [{ type: 'implementation', tdd: true }, { type: 'testing' }, { type: 'documentation' }] }, small.version, 'test');
  const attribution = new GitAttribution({ db: rt.db, workItems: rt.workItems, agents: rt.agents });
  return { rt, project, repo, attribution };
}

async function finishedItem(rt: Runtime, projectId: string, title = 'Feature', parentId?: string) {
  const item = rt.workItems.create({ projectId, type: 'subtask', title, ...(parentId ? { parentId } : {}) }, 'gabor');
  await rt.orchestrator.start(item.id, 'gabor');
  await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).state).toBe('done');
  return item;
}

/** Every commit of the repository, task branches included, newest first. */
async function log(repo: string): Promise<LogCommit[]> {
  return (await readLog(repo, await readTips(repo, []), { limit: 100, skip: 0 })).commits;
}

function bySubject(commits: LogCommit[], subject: string): LogCommit {
  const commit = commits.find((c) => c.subject === subject);
  expect(commit, subject).toBeDefined();
  return commit!;
}

function synthetic(subject: string, workItemId: string | null): LogCommit {
  return {
    sha: Math.random().toString(16).slice(2).padEnd(40, '0').slice(0, 40),
    parents: [],
    refs: [],
    author: 'Orqestria',
    authorEmail: 'orqestria@localhost',
    date: '2026-10-19T10:00:00+02:00',
    subject,
    workItemId,
    actor: 'Leo',
    coAuthors: [],
  };
}

describe('GitAttribution', () => {
  it("attributes a checkpoint commit to its attempt's lead and reviewers", async () => {
    const { rt, project, repo, attribution } = await setup();
    const item = await finishedItem(rt, project.id);
    const commits = await log(repo);
    const impl = bySubject(commits, 'Implementation: Feature (attempt 1)');

    const commit = attribution.commits(project.id, commits)[impl.sha]!;
    expect(commit.kind).toBe('checkpoint');
    expect(commit.executions[0]).toMatchObject({ role: 'lead', agent: { name: 'Leo', provider: 'claude-code', avatarUrl: null }, provider: 'claude-code', usage: LEAD_USAGE });
    const reviewers = commit.executions.filter((e) => e.role === 'reviewer');
    expect(reviewers.map((e) => e.agent.name).sort()).toEqual(['Maya', 'Nova']);
    expect(reviewers.every((e) => e.provider === e.agent.provider)).toBe(true);
    expect(commit.tokens).toEqual({ ...ZERO, inputTokens: 100 + 30 * reviewers.length, outputTokens: 20 + 3 * reviewers.length, ...inOut(3) });
    expect(commit.tokens!.reported).toBe(commit.tokens!.runs);

    const summary = attribution.summaries(project.id, commits)[item.id]!;
    expect(summary).toMatchObject({ workItemId: item.id, known: true, title: 'Feature', parentTitle: null, type: 'subtask', state: 'done', chatConversationId: null });
    expect(summary.agents.map((a) => a.name)[0]).toBe('Leo');
    expect(summary.agents.map((a) => a.name).sort()).toEqual(['Leo', 'Maya', 'Nova']);
    expect(summary.tokens).toEqual({ ...ZERO, inputTokens: 2 * ATTEMPT.inputTokens, outputTokens: 2 * ATTEMPT.outputTokens, ...inOut(6) });
  });

  it('an attempt that made no changes is not attributed to the earlier commit', async () => {
    const { rt, project, repo, attribution } = await setup(writer(['implementation']));
    const item = await finishedItem(rt, project.id);
    const commits = await log(repo);
    expect(commits.some((c) => c.subject.startsWith('Documentation:'))).toBe(false);
    const impl = bySubject(commits, 'Implementation: Feature (attempt 1)');
    // The documentation attempt changed nothing: its artifact records the existing HEAD.
    const artifacts = (rt.db.prepare("SELECT phase, commit_sha FROM artifacts WHERE kind = 'change' ORDER BY created_at").all() as Array<{ phase: string; commit_sha: string }>)
      .map((a) => [a.phase, a.commit_sha]);
    expect(artifacts).toEqual([['implementation', impl.sha], ['documentation', impl.sha]]);

    const commit = attribution.commits(project.id, commits)[impl.sha]!;
    expect(commit.executions).toHaveLength(3);
    expect(commit.tokens).toMatchObject({ ...ATTEMPT, runs: 3, reported: 3 });
    expect(attribution.card(item.id).tokens).toMatchObject({ inputTokens: 2 * ATTEMPT.inputTokens, outputTokens: 2 * ATTEMPT.outputTokens, runs: 6, reported: 6 });
  });

  it("integration merges are 'merge' with null tokens", async () => {
    const { rt, project, repo, attribution } = await setup();
    const item = await finishedItem(rt, project.id);
    await rt.integration.integrate(item.id, 'gabor');
    const commits = await log(repo);
    const merge = bySubject(commits, 'Integrate: Feature');
    expect(merge.workItemId).toBe(item.id);
    const dependency = synthetic('Bring in dependency cai/other', item.id);

    const attributed = attribution.commits(project.id, [...commits, dependency]);
    expect(attributed[merge.sha]).toEqual({ sha: merge.sha, kind: 'merge', executions: [], tokens: null });
    expect(attributed[dependency.sha]).toEqual({ sha: dependency.sha, kind: 'merge', executions: [], tokens: null });
    expect(attribution.summaries(project.id, commits)[item.id]).toMatchObject({ known: true, title: 'Feature' });
  });

  it('unknown work item ids are foreign with a title from the subject', async () => {
    const { project, attribution } = await setup();
    const commit = synthetic('Implementation: Dark mode (attempt 2)', 'gone');

    expect(attribution.summaries(project.id, [commit])).toEqual({
      gone: { workItemId: 'gone', known: false, title: 'Dark mode', parentTitle: null, type: null, state: null, agents: [], tokens: ZERO, chatConversationId: null },
    });
    expect(attribution.commits(project.id, [commit])).toEqual({ [commit.sha]: { sha: commit.sha, kind: 'foreign', executions: [], tokens: null } });
    // The newest commit names the development.
    const older = synthetic('Implementation: Night shift (attempt 1)', 'away');
    const newer = synthetic('Integrate: Night shift v2', 'away');
    expect(attribution.summaries(project.id, [newer, older]).away!.title).toBe('Night shift v2');
    // A dependency merge names the branch it brought in, not the development: another commit of
    // the development names it, else the subject is shown as it is.
    const merged = synthetic('Bring in dependency cai/other', 'away');
    expect(attribution.summaries(project.id, [merged, older]).away!.title).toBe('Night shift');
    expect(attribution.summaries(project.id, [merged]).away!.title).toBe('Bring in dependency cai/other');
  });

  it('reads development titles from the subjects Orqestria writes', () => {
    expect(titleFromSubject('Implementation: Dark mode (attempt 2)')).toBe('Dark mode');
    expect(titleFromSubject('Merge resolution: Dark mode (attempt 1)')).toBe('Dark mode');
    expect(titleFromSubject('Integrate: Dark mode')).toBe('Dark mode');
    expect(titleFromSubject('Dark mode')).toBe('Dark mode');
    // A dependency merge names only the branch it brought in.
    expect(titleFromSubject('Bring in dependency cai/other')).toBeNull();
  });

  it('manual commits have no executions', async () => {
    const { project, repo, attribution } = await setup();
    const commits = await log(repo);
    const init = bySubject(commits, 'init');
    expect(init.workItemId).toBeNull();

    expect(attribution.commits(project.id, commits)[init.sha]).toEqual({ sha: init.sha, kind: 'manual', executions: [], tokens: null });
    expect(attribution.summaries(project.id, commits)).toEqual({});
  });

  it("a person's commit in a task worktree is manual, and still part of the development", async () => {
    const { rt, project, repo, attribution } = await setup();
    await git(repo, ['config', 'user.name', 'Gábor']);
    await git(repo, ['config', 'user.email', 'gabor@localhost']);
    const item = await finishedItem(rt, project.id);
    const wt = rt.worktrees.forWorkItem(item.id)!;
    writeFileSync(join(wt.path, 'leftover.txt'), 'x\n');
    const { sha } = await rt.git.commit(project.id, { scope: wt.id, paths: ['leftover.txt'], seen: [{ status: '??', path: 'leftover.txt' }], message: 'Keep the leftover' }, 'user');

    const commits = await log(repo);
    expect(commits.find((c) => c.sha === sha)).toMatchObject({ workItemId: item.id, author: 'Gábor' });
    const attributed = attribution.commits(project.id, commits);
    expect(attributed[sha]).toEqual({ sha, kind: 'manual', executions: [], tokens: null });
    expect(attributed[bySubject(commits, 'Implementation: Feature (attempt 1)').sha]).toMatchObject({ kind: 'checkpoint', tokens: { runs: 3 } });
    expect(attribution.summaries(project.id, commits)[item.id]).toMatchObject({ known: true, title: 'Feature' });
    // A checkpoint from before the rename was made by CodersAI.
    const older = { ...synthetic('Implementation: Feature (attempt 1)', item.id), author: 'CodersAI', authorEmail: 'codersai@localhost' };
    expect(attribution.commits(project.id, [older])[older.sha]).toMatchObject({ kind: 'checkpoint' });
    // One with the local address: from before the author link, or with the link off.
    const local = { ...older, author: 'Orqestria', authorEmail: 'orqestria@localhost' };
    expect(attribution.commits(project.id, [local])[local.sha]).toMatchObject({ kind: 'checkpoint' });
  });

  it('card() adds chat tokens of the chat task that produced the item', async () => {
    const { rt, project, attribution } = await setup();
    const epic = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Dark mode' }, 'gabor');
    const sibling = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Colours', parentId: epic.id }, 'gabor');
    const item = await finishedItem(rt, project.id, 'Toggle', epic.id);
    const at = new Date().toISOString();
    rt.db.prepare("INSERT INTO chat_conversations (id, project_id, agent_id, title, created_by, created_at, updated_at) VALUES ('c1', ?, NULL, 'Dark mode chat', 'gabor', ?, ?)")
      .run(project.id, at, at);
    const task = (id: string, workItemIds: string[]) => rt.db.prepare(`
      INSERT INTO chat_tasks (id, conversation_id, project_id, title, status, work_item_ids, created_at, updated_at) VALUES (?, 'c1', ?, 'Dark mode', 'done', ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET work_item_ids = excluded.work_item_ids
    `).run(id, project.id, JSON.stringify(workItemIds), at, at);
    const message = (id: string, taskId: string, role: 'user' | 'assistant', usage: object | null) => rt.db.prepare(`
      INSERT INTO chat_messages (id, conversation_id, role, author, content, status, task_id, usage, created_at) VALUES (?, 'c1', ?, 'Cortex', 'ok', 'done', ?, ?, ?)
    `).run(id, role, taskId, usage ? JSON.stringify(usage) : null, at);
    task('t1', [item.id]);
    task('t2', []);
    message('m1', 't1', 'assistant', { inputTokens: 500, outputTokens: 50, cacheReadTokens: 7, costUsd: 0.25 });
    message('m2', 't1', 'assistant', null); // a reply whose CLI reported nothing
    message('m3', 't1', 'user', null);
    message('m4', 't2', 'assistant', { inputTokens: 9000, outputTokens: 900 }); // another task's
    rt.db.prepare("INSERT INTO chat_messages (id, conversation_id, role, author, content, status, kind, task_id, created_at) VALUES ('m5', 'c1', 'assistant', 'Orqestria', 'Leo started', 'done', 'note', 't1', ?)")
      .run(at); // a task note, not a reply
    rt.db.prepare("UPDATE work_items SET chat_conversation_id = 'c1' WHERE id = ?").run(item.id);

    const card = attribution.card(item.id);
    // One reply reported its figures, cache reads and a cost included; the other reported nothing.
    const chatTokens = { ...ZERO, inputTokens: 500, outputTokens: 50, cacheReadTokens: 7, costUsd: 0.25, runs: 2, reported: 1, inputReported: 1, outputReported: 1, cacheReadReported: 1, costReported: 1 };
    expect(card.chatTokens).toEqual(chatTokens);
    expect(card).toMatchObject({ workItemId: item.id, title: 'Toggle', parentTitle: 'Dark mode', chatShared: false, chatConversationId: 'c1', chat: { conversationId: 'c1', title: 'Dark mode chat' } });
    const runs = card.byAgent.reduce((sum, a) => sum + a.tokens.inputTokens, 0);
    expect(runs).toBe(2 * ATTEMPT.inputTokens);
    expect(card.byAgent[0]).toMatchObject({ role: 'lead', agent: { name: 'Leo' }, provider: 'claude-code', tokens: { inputTokens: 200, runs: 2, reported: 2 } });
    expect(card.tokens).toMatchObject({ inputTokens: runs + 500, cacheReadTokens: 7, costUsd: 0.25, runs: 6 + 2, reported: 6 + 1 });
    // The agents' runs reported tokens but no cost: the cost is the chat's, from one of the eight runs.
    expect(card.tokens).toMatchObject({ inputReported: 6 + 1, cacheReadReported: 1, cacheWriteReported: 0, costReported: 1 });
    expect(attribution.summaries(project.id, [synthetic('Implementation: Toggle (attempt 1)', item.id)])[item.id]!.tokens).toEqual(card.tokens);

    // Split into subtasks: the task lists the epic and its children, so its messages are shared.
    task('t1', [epic.id, item.id, sibling.id]);
    expect(attribution.card(item.id)).toMatchObject({ chatShared: true, chatTokens });
    // A subtask planned under the epic is reached through its parent.
    task('t1', [epic.id]);
    expect(attribution.card(item.id)).toMatchObject({ chatShared: false, chatTokens });
    expect(attribution.card(sibling.id)).toMatchObject({ chatTokens, tokens: chatTokens, agents: [] });
    task('t1', []);
    expect(attribution.card(item.id).chatTokens).toBeNull();
  });

  it('task() names who worked on an Agent Hub task and sums its tokens: its runs and its own replies', async () => {
    const { rt, project, attribution } = await setup();
    const item = await finishedItem(rt, project.id, 'Toggle');
    const at = new Date().toISOString();
    rt.db.prepare("INSERT INTO chat_conversations (id, project_id, agent_id, title, created_by, created_at, updated_at) VALUES ('c1', ?, NULL, 'Dark mode chat', 'gabor', ?, ?)")
      .run(project.id, at, at);
    rt.db.prepare("INSERT INTO chat_tasks (id, conversation_id, project_id, title, status, work_item_ids, created_at, updated_at) VALUES ('t1', 'c1', ?, 'Dark mode', 'done', ?, ?, ?)")
      .run(project.id, JSON.stringify([item.id]), at, at);
    const message = (id: string, author: string, role: 'user' | 'assistant', usage: object | null, kind = 'message') => rt.db.prepare(`
      INSERT INTO chat_messages (id, conversation_id, role, author, content, status, kind, task_id, usage, created_at) VALUES (?, 'c1', ?, ?, 'ok', 'done', ?, 't1', ?, ?)
    `).run(id, role, author, kind, usage ? JSON.stringify(usage) : null, at);
    message('m1', 'Orion', 'assistant', { inputTokens: 500, outputTokens: 50 });
    message('m2', 'Cortex', 'assistant', null);
    message('m3', 'Gabor', 'user', null);
    message('m4', 'Orqestria', 'assistant', null, 'note');

    const use = attribution.task('t1', [item.id]);
    // Leo led and Maya and Nova reviewed both write phases; Orion gave a planning view and Cortex wrote the specification.
    expect(use.names).toEqual(['Leo', 'Maya', 'Nova', 'Orion', 'Cortex']);
    expect(use.tokens).toMatchObject({ inputTokens: 2 * ATTEMPT.inputTokens + 500, outputTokens: 2 * ATTEMPT.outputTokens + 50, runs: 6 + 2, reported: 6 + 1 });
    // Another work item's runs are not the task's.
    await finishedItem(rt, project.id, 'Not this task');
    expect(attribution.task('t1', [item.id]).tokens.inputTokens).toBe(2 * ATTEMPT.inputTokens + 500);
    expect(attribution.task('t1', []).tokens).toMatchObject({ inputTokens: 500, runs: 2, reported: 1 });
    expect(attribution.task('none', [])).toEqual({ names: [], tokens: ZERO });
  });

  it('commitKnowledge and documentDevelopments link both ways', async () => {
    const { rt, project, repo, attribution } = await setup();
    const base = rt.knowledge.writeRevision({
      projectId: project.id, canonicalKey: 'architecture:project', docType: 'architecture', title: 'Architecture', content: 'Layers', metadata:{purpose:'reference',sources:[]}, provenance: { source: 'test' }, actor: 'test',
    }).document;
    const item = await finishedItem(rt, project.id);
    const commits = await log(repo);
    const documentation = bySubject(commits, 'Documentation: Feature (attempt 1)');
    const note = rt.knowledge.list(project.id).find((d) => d.canonicalKey === `impl-note:${item.id}`)!;
    const noteRef = { documentId: note.id, title: note.title, docType: 'impl_note', version: 1, stale: false };
    const baseRef = { documentId: base.id, title: 'Architecture', docType: 'architecture', version: 1, stale: false };

    const implementation = bySubject(commits, 'Implementation: Feature (attempt 1)');
    expect(attribution.commitKnowledge(project.id, documentation.sha, documentation.workItemId)).toEqual({ wrote: [noteRef], builtOn: [baseRef] });
    expect(attribution.commitKnowledge(project.id, implementation.sha, implementation.workItemId)).toEqual({ wrote: [], builtOn: [baseRef] });
    expect(attribution.card(item.id).knowledge).toEqual({ wrote: [noteRef], builtOn: [baseRef] });
    const feature = { workItemId: item.id, title: 'Feature', parentTitle: null, state: 'done' };
    expect(attribution.documentDevelopments(note.id)).toEqual({ wrote: [feature], usedBy: [] });
    expect(attribution.documentDevelopments(base.id)).toEqual({ wrote: [], usedBy: [{ ...feature, version: 1, stale: false }] });
    // The run's observed experience is the host's record of the run, not a document the development wrote.
    const experience = rt.knowledge.list(project.id).find((d) => d.canonicalKey.startsWith('experience:'))!;
    expect(experience.workItemId).toBe(item.id);
    expect(attribution.documentDevelopments(experience.id).wrote).toEqual([]);

    // A newer revision the work was not built on makes the link stale.
    rt.knowledge.writeRevision({
      projectId: project.id, canonicalKey: 'architecture:project', docType: 'architecture', title: 'Architecture', content: 'Layers and ports', provenance: { source: 'test' }, actor: 'test',
    });
    rt.db.prepare("INSERT INTO knowledge_stale (id, project_id, work_item_id, document_id, used_version, current_version, state, flagged_at) VALUES ('s1', ?, ?, ?, 1, 2, 'stale', ?)")
      .run(project.id, item.id, base.id, new Date().toISOString());
    expect(attribution.documentDevelopments(base.id).usedBy).toEqual([{ ...feature, version: 1, stale: true }]);
    expect(attribution.card(item.id).knowledge.builtOn).toEqual([{ ...baseRef, stale: true }]);
    expect(attribution.commitKnowledge(project.id, documentation.sha, item.id).builtOn).toEqual([{ ...baseRef, stale: true }]);

    // An epic has no commits: its children stand for it.
    const epic = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Dark mode' }, 'gabor');
    const first = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Toggle', parentId: epic.id }, 'gabor');
    const second = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Colours', parentId: epic.id }, 'gabor');
    const plan = rt.knowledge.writeRevision({
      projectId: project.id, canonicalKey: `plan:${epic.id}`, docType: 'plan', title: 'Plan: Dark mode', content: 'Two tasks', provenance: { workItemId: epic.id }, actor: 'test', workItemId: epic.id,
    }).document;
    expect(attribution.documentDevelopments(plan.id).wrote).toEqual([
      { workItemId: first.id, title: 'Toggle', parentTitle: 'Dark mode', state: 'backlog' },
      { workItemId: second.id, title: 'Colours', parentTitle: 'Dark mode', state: 'backlog' },
    ]);
    // A child's card lists what its parent wrote.
    expect(attribution.card(first.id).knowledge.wrote).toEqual([{ documentId: plan.id, title: 'Plan: Dark mode', docType: 'plan', version: null, stale: false }]);
  });

  it("commitKnowledge stays within the project and the commit's own work item", async () => {
    // Once `writing` is off the leads change nothing, so their attempts record the existing HEAD.
    let writing = true;
    const writeAll = writer();
    const { rt, project, repo, attribution } = await setup(async (req) => (writing || req.role === 'reviewer' ? writeAll(req) : { answer: 'nothing to change', usage: LEAD_USAGE }));
    const first = await finishedItem(rt, project.id);
    await rt.integration.integrate(first.id, 'gabor');
    rt.knowledge.writeRevision({
      projectId: project.id, canonicalKey: 'architecture:project', docType: 'architecture', title: 'Architecture', content: 'Layers', metadata:{purpose:'reference',sources:[]}, provenance: { source: 'test' }, actor: 'test',
    });
    writing = false;
    const second = await finishedItem(rt, project.id, 'Second');
    const commits = await log(repo);
    const merge = bySubject(commits, 'Integrate: Feature');
    const recorded = (rt.db.prepare("SELECT DISTINCT a.commit_sha AS sha FROM artifacts a JOIN runs r ON r.id = a.run_id WHERE r.work_item_id = ? AND a.kind = 'change'")
      .all(second.id) as Array<{ sha: string }>).map((r) => r.sha);
    expect(recorded).toEqual([merge.sha]);
    const empty = { wrote: [], builtOn: [] };

    // The merge was not built on the second item's attempts, nor did it write their note; it wrote
    // the first item's development log (devlog.ts), whose provenance names the merge.
    expect(attribution.commitKnowledge(project.id, merge.sha, merge.workItemId)).toEqual({
      wrote: [expect.objectContaining({ title: 'Development log: Feature', docType: 'devlog', version: 1 })],
      builtOn: [],
    });
    expect(attribution.commitKnowledge(project.id, merge.sha, second.id).wrote).toHaveLength(1);
    // A manual commit has no work item.
    const init = bySubject(commits, 'init');
    expect(attribution.commitKnowledge(project.id, init.sha, init.workItemId)).toEqual(empty);

    // Another project on a clone of the same history sees nothing of this one.
    const clone = join(dir!, 'clone');
    await git(dir!, ['clone', '-q', repo, clone]);
    const other = await rt.projects.register({ repoPath: clone }, 'test');
    const documentation = bySubject(commits, 'Documentation: Feature (attempt 1)');
    expect(attribution.commitKnowledge(project.id, documentation.sha, first.id).wrote).toHaveLength(1);
    expect(attribution.commitKnowledge(other.id, documentation.sha, first.id)).toEqual(empty);
    expect(attribution.commits(other.id, [documentation])[documentation.sha]).toMatchObject({ kind: 'foreign', tokens: null });
  });

  it('activity reports the open run state', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let started!: () => void;
    const leadStarted = new Promise<void>((r) => { started = r; });
    const gated: ScriptFn = async (req) => {
      if (req.role === 'reviewer') return { answer: APPROVE };
      started();
      await Promise.race([gate, new Promise((r) => req.signal.addEventListener('abort', r))]);
      if (req.signal.aborted) return { ok: false, cancelled: true };
      return { answer: 'done' };
    };
    const { rt, project, attribution } = await setup(gated);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Feature' }, 'gabor');
    expect(attribution.activity(item.id)).toEqual({ runState: null, agent: null });

    await rt.orchestrator.start(item.id, 'gabor');
    await leadStarted;
    expect(attribution.activity(item.id)).toMatchObject({ runState: 'active', agent: { name: 'Leo', provider: 'claude-code' } });
    rt.orchestrator.pause(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    expect(attribution.activity(item.id)).toEqual({ runState: 'paused', agent: null });

    release();
    rt.orchestrator.resume(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(item.id).state).toBe('done');
    expect(attribution.activity(item.id)).toEqual({ runState: null, agent: null });
  });
});
