/** The project review: when it runs, what it keeps, and what the lead may do with it (docs/superpowers/specs/2026-12-20-project-review-design.hu.md). */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedBackend, type ExecutionRequest } from '../src/execution/backend.ts';
import { git } from '../src/git.ts';
import { HubSuggestionStore } from '../src/hubSuggestionStore.ts';
import { REVIEW_FENCE } from '../src/projectReview/prompt.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let rt: Runtime | undefined, dir: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  if (rt) { rt.chat.stop(); rt.projectReview.stop(); await rt.projectReview.idle(); await rt.chat.idle(); rt.close(); }
  if (dir) cleanup(dir);
  rt = undefined; dir = undefined;
});

const DAY = 86_400_000;
const finding = (over: object = {}) => ({ kind: 'missing', impact: 'blocks_goal', title: 'No export', what: 'Reports stay on screen', consequence: 'The accountant gets nothing', evidence: [{ type: 'file', path: 'README.md' }], roadmapItemId: null, sameAs: null, certainty: 'certain', next: 'fix', ownerField: 'none', question: null, options: [], ...over });
const unsure = finding({ title: 'Rounding', certainty: 'unsure', question: 'Should totals be rounded?', options: ['Round them', 'Keep every digit'] });
const verdict = (id: string, over: object = {}) => ({ id, decision: 'build', value: 4, effort: 'small', confidence: 'high', reason: 'Every user meets it weekly', against: 'It could wait', ownerField: 'none', ...over });
const block = (over: object = {}) => ({ answer: `\`\`\`${REVIEW_FENCE}\n${JSON.stringify({ verdict: 'at_risk', summary: 'Works, but no export.', previous: [], findings: [], journeys: [], ideas: [], ...over })}\n\`\`\`` });
const isReview = (req: ExecutionRequest) => req.prompt.includes(`\`\`\`${REVIEW_FENCE}`) || req.prompt.includes(`\`${REVIEW_FENCE}\``);

async function setup(script: (req: ExecutionRequest, call: number) => object = () => block(), autonomy: 'auto' | 'autonomous' | 'approval' = 'auto') {
  dir = scratchDir();
  let calls = 0;
  const reviews: ExecutionRequest[] = [];
  const backend = new ScriptedBackend({ script: async (req) => {
    if (!isReview(req)) return await new Promise((resolve) => { req.signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true }), { once: true }); });
    reviews.push(req);
    return script(req, ++calls) as never;
  } });
  rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend });
  const runtime = rt;
  rt.monitor.recordProbe((['claude-code', 'codex', 'antigravity'] as const).map((provider) => ({ provider, window: 'synthetic', source: 'test', usedPercent: 0, observedAt: new Date().toISOString() })));
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo, name: 'Ledger' }, 'test');
  const lead = rt.agents.create({ name: 'Orion', role: 'Project lead', provider: 'codex' }, 'test');
  const setLevel = (level: typeof autonomy) => runtime.projectLead.update(project.id, { agentId: lead.id, autonomy: level, instructions: '', expectedRevision: runtime.projectLead.get(project.id).policy.revision }, 'test');
  setLevel(autonomy);
  rt.roadmap.updatePlan(project.id, { goal: 'Small firms close their month in an hour', expectedVersion: rt.roadmap.plan(project.id).version }, 'test');
  const finish = (n: number) => { for (let i = 0; i < n; i++) { const item = runtime.workItems.create({ projectId: project.id, type: 'task', title: `Piece ${i}` }, 'test'); for (const state of ['ready', 'running', 'validating', 'done'] as const) runtime.workItems.transition(item.id, state, { actor: 'test' }); } };
  const change = async (name = `f${randomUUID()}.txt`) => { writeFileSync(join(repo, name), name); await git(repo, ['add', '.']); await git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-q', '-m', name]); };
  const review = async () => { runtime.projectReview.reviewNow(project.id, 'gabor'); await runtime.projectReview.idle(); return runtime.projectReview.view(project.id); };
  const ideas = (titles: string[]) => {
    const store = new HubSuggestionStore(runtime.db);
    store.opened(project.id, 'en');
    return store.storeBatch({ projectId: project.id, agentId: lead.id, locale: 'en' }, titles.map((title) => ({ kind: 'new_feature' as const, feature: null, icon: 'sparkles', title, why: 'People lose an hour on it', prompt: `Please build: ${title}` })), { headSha: null, overviewVersion: null, briefVersion: null, fingerprint: 'x' });
  };
  const tasks = () => runtime.db.prepare("SELECT id, title, status, roadmap_item_id AS itemId FROM chat_tasks WHERE project_id = ? ORDER BY rowid").all(project.id) as Array<{ id: string; title: string; status: string; itemId: string | null }>;
  const supervise = async () => { runtime.chat.recover(); await runtime.chat.supervise(); };
  return { rt, project, repo, lead, setLevel, finish, change, review, ideas, tasks, supervise, reviews };
}
/** The clock of the service's due check, moved on. */
const later = (ms: number) => vi.spyOn(Date, 'now').mockReturnValue(new Date().getTime() + ms);

describe('when a review is due', () => {
  it('runs once after enough finished work, and never again on unchanged code', async () => {
    const s = await setup();
    s.finish(4);
    expect(s.rt.projectReview.view(s.project.id).notDue).toBe('too_little_change');
    s.finish(1);
    await s.rt.projectReview.tick();
    expect(s.reviews).toHaveLength(1);
    s.finish(20);
    later(2 * DAY);
    await s.rt.projectReview.tick();
    expect(s.reviews).toHaveLength(1);
    expect(s.rt.projectReview.view(s.project.id).notDue).toBe('unchanged');
  });

  it('waits a day after a failed try, unless the person asks', async () => {
    const s = await setup((_req, call) => call <= 2 ? { answer: 'no block' } : block());
    s.finish(5);
    await s.rt.projectReview.tick();
    expect(s.reviews).toHaveLength(2); // asked once more for the block
    const failed = s.rt.projectReview.view(s.project.id);
    expect([failed.review?.status, failed.lastDone, failed.notDue]).toEqual(['failed', null, 'tried_recently']);
    await s.rt.projectReview.tick();
    expect(s.reviews).toHaveLength(2);
    expect((await s.review()).review?.status).toBe('done');
  });

  it('does not run on a paused project, without a lead, without a goal, or switched off', async () => {
    const s = await setup();
    s.finish(5);
    s.rt.projectReview.setEnabled(s.project.id, false, 'gabor');
    expect(s.rt.projectReview.view(s.project.id).notDue).toBe('off');
    s.rt.projectReview.setEnabled(s.project.id, true, 'gabor');
    s.rt.roadmap.updatePlan(s.project.id, { goal: '', expectedVersion: s.rt.roadmap.plan(s.project.id).version }, 'test');
    expect(s.rt.projectReview.view(s.project.id).notDue).toBe('nothing_to_measure');
    s.rt.agents.deactivateInProject(s.project.id, s.lead.id, 'gabor');
    expect(s.rt.projectReview.view(s.project.id).notDue).toBe('no_lead');
    await s.rt.projectReview.tick();
    expect(s.reviews).toHaveLength(0);
    expect(() => s.rt.projectReview.reviewNow(s.project.id, 'gabor')).toThrow();
  });

  it('spends nothing while the CLI is near its limit', async () => {
    const s = await setup();
    s.finish(5);
    vi.spyOn(s.rt.monitor, 'softLimited').mockReturnValue(true);
    await s.rt.projectReview.tick();
    expect(s.reviews).toHaveLength(0);
  });
});

describe('what a review keeps', () => {
  it('reads only, on the strong level, with the goal, the finished work and the dismissed findings in front of it', async () => {
    const s = await setup((_req, call) => block({ findings: call === 1 ? [finding()] : [] }));
    s.finish(1);
    const first = await s.review();
    s.rt.projectReview.dismiss(s.project.id, first.findings[0]!.id, 'Not needed this year', 'gabor');
    await s.review();
    const [a, b] = s.reviews;
    expect([a!.mode, a!.role]).toEqual(['read_only', 'lead']);
    expect(a!.model).toBeTruthy();
    expect(a!.prompt).toContain('Small firms close their month in an hour');
    expect(a!.prompt).toContain('Piece 0');
    expect(b!.prompt).toContain('Not needed this year');
  });

  it('drops a finding whose evidence does not exist, and keeps the rest', async () => {
    const s = await setup(() => block({ findings: [finding({ title: 'Invented', evidence: [{ type: 'file', path: 'src/nope.ts' }, { type: 'work_item', id: 'other' }] }), finding()] }));
    expect((await s.review()).findings.map((f) => f.title)).toEqual(['No export']);
  });

  it('updates a finding it brings again, resolves one it proves gone, and does not bring back a dismissed one until its evidence changed', async () => {
    let id = '';
    const s = await setup((_req, call) => block(call === 1 ? { findings: [finding()] }
      : call === 2 ? { findings: [finding({ title: 'Still no export', sameAs: id })] }
      : call === 5 ? { previous: [{ findingId: id, state: 'resolved', evidence: [{ type: 'file', path: 'README.md' }] }] }
      : { findings: [finding({ title: 'Again', sameAs: id })] }));
    id = (await s.review()).findings[0]!.id;
    expect((await s.review()).findings.map((f) => [f.id, f.title])).toEqual([[id, 'Still no export']]);
    s.rt.projectReview.dismiss(s.project.id, id, null, 'gabor');
    expect((await s.review()).findings).toEqual([]);
    await s.change('README.md');
    const back = await s.review();
    expect(back.findings.map((f) => f.title)).toEqual(['Again']);
    id = back.findings[0]!.id;
    const after = await s.review();
    expect([after.findings, after.resolvedCount]).toEqual([[], 1]);
  });

  it('gives the one running review to everyone who asks', async () => {
    let open = () => {};
    const s = await setup(() => new Promise<object>((resolve) => { open = () => resolve(block()); }));
    const a = s.rt.projectReview.reviewNow(s.project.id, 'gabor'), b = s.rt.projectReview.reviewNow(s.project.id, 'anna');
    expect(b.id).toBe(a.id);
    await vi.waitFor(() => expect(s.reviews).toHaveLength(1));
    open();
    await s.rt.projectReview.idle();
  });

  it('ends as failed when it is stopped, never as fine', async () => {
    const s = await setup((req) => new Promise<object>((resolve) => { req.signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true }), { once: true }); }));
    s.rt.projectReview.reviewNow(s.project.id, 'gabor');
    await vi.waitFor(() => expect(s.reviews).toHaveLength(1));
    s.rt.projectReview.pause();
    await s.rt.projectReview.idle();
    expect(s.rt.projectReview.view(s.project.id).review).toMatchObject({ status: 'failed' });
    expect(s.rt.projectReview.view(s.project.id).review?.error).toBeTruthy();
  });

  it('tells the person once about a new blocking finding or question, not about smaller ones or old news', async () => {
    const s = await setup((_req, call) => block({ findings: call === 1 ? [finding({ impact: 'hurts_goal' })] : [finding({ title: 'B' }), unsure] }));
    const told = () => s.rt.db.prepare("SELECT payload FROM events WHERE type = 'notice.posted' AND json_extract(payload, '$.notice.type') = 'project_review'").all();
    await s.review();
    expect(told()).toHaveLength(0);
    await s.review();
    expect(told()).toHaveLength(1);
  });
});

describe('what the person does with a finding', () => {
  it('starts one task for a fix, with the problem, its consequence and its evidence', async () => {
    const s = await setup(() => block({ findings: [finding()] }));
    const id = (await s.review()).findings[0]!.id;
    const started = s.rt.projectReview.fix(s.project.id, id, 'gabor');
    expect(s.rt.projectReview.fix(s.project.id, id, 'gabor').taskId).toBe(started.taskId);
    expect(s.tasks()).toHaveLength(1);
    const opening = (s.rt.db.prepare("SELECT content FROM chat_messages WHERE conversation_id = ? AND role = 'user'").get(started.conversationId) as { content: string }).content;
    for (const part of ['Reports stay on screen', 'The accountant gets nothing', 'README.md']) expect(opening).toContain(part);
    expect(s.rt.projectReview.view(s.project.id).findings[0]).toMatchObject({ state: 'in_work', conversationId: started.conversationId });
    s.rt.chat.cancelTask(started.taskId, 'gabor');
    expect(s.rt.projectReview.view(s.project.id).findings[0]!.state).toBe('open');
  });

  it('an unsure one starts only with the person’s answer', async () => {
    const s = await setup(() => block({ findings: [unsure] }), 'autonomous');
    const id = (await s.review()).findings[0]!.id;
    expect(() => s.rt.projectReview.fix(s.project.id, id, 'gabor')).toThrow();
    await s.supervise();
    expect(s.tasks()).toHaveLength(0);
    const { conversationId } = s.rt.projectReview.answer(s.project.id, id, 1, 'gabor');
    expect((s.rt.db.prepare("SELECT content FROM chat_messages WHERE conversation_id = ? AND role = 'user'").get(conversationId!) as { content: string }).content).toContain('Keep every digit');
  });

  it('closes a question answered with leaving things as they are, and tells the next review', async () => {
    const s = await setup((_req, call) => block({ findings: call === 1 ? [{ ...unsure, asIs: 1 }] : [] }), 'autonomous');
    const id = (await s.review()).findings[0]!.id;
    expect(s.rt.projectReview.answer(s.project.id, id, 1, 'gabor')).toEqual({ conversationId: null, taskId: null });
    expect(s.tasks()).toHaveLength(0);
    await s.review();
    expect(s.reviews.at(-1)!.prompt).toContain('Keep every digit');
  });

  it('puts a missing part on the Roadmap once, and keeps projects apart', async () => {
    const s = await setup(() => block({ findings: [finding({ next: 'add_part' })] }));
    const id = (await s.review()).findings[0]!.id;
    s.rt.projectReview.toRoadmap(s.project.id, id, 'gabor');
    s.rt.projectReview.toRoadmap(s.project.id, id, 'gabor');
    expect(s.rt.roadmap.proposals(s.project.id).map((p) => p.title)).toEqual(['No export']);
    const other = await s.rt.projects.register({ repoPath: await makeRepo(dir!, 'other'), name: 'Other' }, 'test');
    expect(() => s.rt.projectReview.dismiss(other.id, id, null, 'gabor')).toThrow();
  });
});

describe('what an Autonomous lead does by itself', () => {
  it('fixes the blocking certain finding first, one task at a time, before the next Roadmap part', async () => {
    const s = await setup(() => block({ findings: [finding({ title: 'Small', impact: 'hurts_goal' }), finding({ title: 'Big' })] }), 'autonomous');
    s.rt.roadmap.createItem({ projectId: s.project.id, parentId: null, title: 'Reports', committed: true }, 'test');
    await s.review();
    for (let i = 0; i < 3; i++) await s.supervise();
    expect(s.tasks().map((t) => t.title)).toEqual(['Big']);
    s.rt.chat.cancelTask(s.tasks()[0]!.id, 'gabor');
    await s.supervise();
    // The failed try is the person's now; the lead goes on with the next one.
    expect(s.tasks().map((t) => t.title)).toEqual(['Big', 'Small']);
    expect(s.rt.projectReview.view(s.project.id).findings.find((f) => f.title === 'Big')!.state).toBe('open');
  });

  it('fixes beside work that waits, but not in the part that work belongs to', async () => {
    const s = await setup(() => block({ findings: [finding({ title: 'Held', roadmapItemId: part.id }), finding({ title: 'Free', impact: 'hurts_goal' })] }), 'autonomous');
    const part = s.rt.roadmap.createItem({ projectId: s.project.id, parentId: null, title: 'Reports', committed: true }, 'test');
    const waiting = s.rt.workItems.create({ projectId: s.project.id, type: 'task', title: 'Report totals', source: 'agent' }, 'test');
    s.rt.roadmap.link(s.project.id, part.id, waiting.id, 'test');
    await s.review();
    await s.supervise();
    expect(s.tasks().map((t) => t.title)).toEqual(['Free']);
  });

  it('builds a part the goal needs and nobody planned through the Roadmap', async () => {
    const s = await setup(() => block({ findings: [finding({ next: 'add_part' })] }), 'autonomous');
    expect((await s.review()).findings[0]!.state).toBe('in_work');
    await s.supervise();
    expect(s.tasks().map((t) => t.title)).toEqual(['No export']);
  });

  it('hands certain fixes to a running project run instead of a task of its own', async () => {
    const s = await setup(() => block({ findings: [finding(), unsure] }), 'autonomous');
    await s.review();
    const slice = { id: 'slice-1', conversationId: 'c1' }, next = { id: 'slice-2', conversationId: 'c2' };
    const told = s.rt.projectReview.runBlock(s.project.id, slice);
    expect(told).toContain('No export');
    expect(told).not.toContain('Rounding');
    expect(s.rt.projectReview.runBlock(s.project.id, slice)).toBe(told); // the same slice asks for its brief several times
    expect(s.rt.projectReview.runBlock(s.project.id, next)).toBeNull();
    s.rt.db.prepare("UPDATE projects SET settings = json_set(settings, '$.projectRun', json('{\"status\":\"active\"}')) WHERE id = ?").run(s.project.id);
    s.rt.projectReview.act();
    expect(s.tasks()).toHaveLength(0);
  });

  it.each(['auto', 'approval'] as const)('only reports at the %s level', async (level) => {
    const s = await setup(() => block({ findings: [finding()] }), level);
    await s.review(); await s.supervise();
    expect(s.tasks()).toHaveLength(0);
  });

  it.each(['access', 'scope', 'direction', 'legal'])('leaves a fix and an idea of the owner’s field "%s" to the person', async (ownerField) => {
    const s = await setup(() => block({ findings: [finding({ ownerField })], ideas: [verdict(made[0]!.id, { ownerField })] }), 'autonomous');
    const made = s.ideas(['One']);
    expect((await s.review()).ideas[0]).toMatchObject({ decision: 'ask', state: 'open' });
    await s.supervise();
    expect(s.tasks()).toHaveLength(0);
  });

  it('does not bring a dismissed finding back because it now cites more', async () => {
    const s = await setup((_req, call) => block({ findings: [finding(call === 1 ? {} : { evidence: [{ type: 'file', path: 'README.md' }, { type: 'file', path: 'more.txt' }] })] }), 'autonomous');
    await s.change('more.txt');
    const id = (await s.review()).findings[0]!.id;
    s.rt.projectReview.dismiss(s.project.id, id, null, 'gabor');
    expect((await s.review()).findings).toEqual([]);
  });

  it('tries a finding once, also when it comes back after it was dismissed or solved', async () => {
    const s = await setup((_req, call) => block(call === 3 ? { previous: [{ findingId: id, state: 'resolved', evidence: [{ type: 'file', path: 'README.md' }] }] } : { findings: [finding()] }), 'autonomous');
    let id = (await s.review()).findings[0]!.id;
    await s.supervise();
    expect(s.tasks()).toHaveLength(1);
    s.rt.chat.cancelTask(s.tasks()[0]!.id, 'gabor');
    s.rt.projectReview.dismiss(s.project.id, id, null, 'gabor');
    await s.change('README.md');
    id = (await s.review()).findings[0]!.id;
    expect((await s.review()).findings).toEqual([]);
    const again = await s.review();
    expect(again.findings).toHaveLength(1);
    expect((await s.review()).findings.map((f) => f.id)).toEqual(again.findings.map((f) => f.id)); // the live one is matched, not an old one
    await s.supervise();
    expect(s.tasks()).toHaveLength(1);
  });

  it('does not call a finished fix solved without evidence', async () => {
    const s = await setup((_req, call) => block({ findings: call === 1 ? [finding()] : [] }));
    const id = (await s.review()).findings[0]!.id;
    const { taskId } = s.rt.projectReview.fix(s.project.id, id, 'gabor');
    s.rt.db.prepare("UPDATE chat_tasks SET status = 'done' WHERE id = ?").run(taskId);
    const after = await s.review();
    expect([after.findings.map((f) => f.state), after.resolvedCount]).toEqual([['open'], 0]);
  });

  it('a part that went to the Roadmap and was archived there is open again', async () => {
    const s = await setup(() => block({ findings: [finding({ next: 'add_part' })] }), 'autonomous');
    await s.review();
    const part = s.rt.roadmap.items(s.project.id)[0]!;
    s.rt.roadmap.archiveItem(s.project.id, part.id, { expectedVersion: part.version }, 'gabor');
    const after = await s.review();
    expect(after.findings[0]!.state).toBe('open');
    expect(s.rt.roadmap.items(s.project.id)).toEqual([]);
  });

  it('puts a missing part at the top when the part it names is too deep, and goes on', async () => {
    const s = await setup(() => block({ findings: [finding({ next: 'add_part', roadmapItemId: deep }), finding({ title: 'Fix me' })] }), 'autonomous');
    let deep: string | null = null;
    for (let i = 0; i < 4; i++) deep = s.rt.roadmap.createItem({ projectId: s.project.id, parentId: deep, title: `L${i}`, committed: false }, 'test').id;
    await s.review();
    expect(s.rt.roadmap.items(s.project.id).find((i) => i.title === 'No export')?.parentId).toBeNull();
    await s.supervise();
    expect(s.tasks().map((t) => t.title)).toEqual(['Fix me']);
  });

  it('starts nothing that is the owner’s, unproven, dismissed meanwhile, or after the level changed', async () => {
    const s = await setup(() => block({ findings: [finding({ title: 'Pay', ownerField: 'money' }), finding({ title: 'Guess', kind: 'unusable' }), finding({ title: 'Gone' })] }), 'autonomous');
    const view = await s.review();
    expect(view.findings.find((f) => f.title === 'Guess')!.proven).toBe(false);
    s.rt.projectReview.dismiss(s.project.id, view.findings.find((f) => f.title === 'Gone')!.id, null, 'gabor');
    await s.supervise();
    expect(s.tasks()).toHaveLength(0);
    s.setLevel('auto');
    await s.supervise();
    expect(s.tasks()).toHaveLength(0);
  });
});

describe('the lead grades the team’s ideas', () => {
  it('builds the best at Autonomous through the Roadmap, at most two, and keeps the reasons', async () => {
    const s = await setup(() => block({ ideas: made.map((idea, i) => verdict(idea.id, { value: [4, 4, 5, 3][i] })) }), 'autonomous');
    const made = s.ideas(['One', 'Two', 'Three', 'Four']);
    const view = await s.review();
    expect(view.ideas.map((i) => [i.title, i.decision, i.state])).toEqual([['Three', 'build', 'building'], ['One', 'build', 'building'], ['Two', 'later', 'open'], ['Four', 'later', 'open']]);
    expect(view.ideas[0]).toMatchObject({ agent: 'Orion', reason: 'Every user meets it weekly', against: 'It could wait' });
    expect(s.rt.roadmap.items(s.project.id).filter((i) => i.committed).map((i) => i.title)).toEqual(['Three', 'One']);
    expect(new HubSuggestionStore(s.rt.db).teamReady(s.project.id, 9).map((i) => i.title)).toEqual(['Two', 'Four']);
    await s.supervise();
    expect(s.tasks().map((t) => t.title)).toEqual(['Three']);
  });

  it('only recommends at another level; the person’s yes starts it', async () => {
    const s = await setup(() => block({ ideas: [verdict(made[0]!.id)] }));
    const made = s.ideas(['One']);
    const [idea] = (await s.review()).ideas;
    expect(idea).toMatchObject({ decision: 'build', state: 'open' });
    await s.supervise();
    expect(s.tasks()).toHaveLength(0);
    s.rt.projectReview.buildIdea(s.project.id, idea!.id, 'gabor');
    s.rt.projectReview.buildIdea(s.project.id, idea!.id, 'gabor');
    expect(s.tasks().map((t) => t.title)).toEqual(['One']);
  });

  it('asks about an idea that touches the owner’s business, even at Autonomous', async () => {
    const s = await setup(() => block({ ideas: [verdict(made[0]!.id, { ownerField: 'privacy' })] }), 'autonomous');
    const made = s.ideas(['One']);
    expect((await s.review()).ideas[0]).toMatchObject({ decision: 'ask', state: 'open' });
    expect(s.rt.roadmap.items(s.project.id)).toEqual([]);
  });

  it('takes a rejected idea out of the cards and keeps its title from coming back, and the person may still build it', async () => {
    const s = await setup(() => block({ ideas: [verdict(made[0]!.id, { decision: 'reject', value: 1 })] }));
    const made = s.ideas(['One']);
    const [idea] = (await s.review()).ideas;
    const store = new HubSuggestionStore(s.rt.db);
    expect(store.teamReady(s.project.id, 9)).toEqual([]);
    expect(store.recentTitles(s.project.id, s.lead.id, '2000-01-01', true)).toEqual(['One']);
    s.rt.projectReview.buildIdea(s.project.id, idea!.id, 'gabor');
    expect(s.tasks()).toHaveLength(1);
  });

  it('leaves an idea alone that the person took up while the review ran', async () => {
    const s = await setup(() => { new HubSuggestionStore(s.rt.db).use(s.project.id, made[0]!.id); return block({ ideas: [verdict(made[0]!.id)] }); }, 'autonomous');
    const made = s.ideas(['One']);
    expect((await s.review()).ideas).toEqual([]);
    expect(s.rt.roadmap.items(s.project.id)).toEqual([]);
  });

  it('asks the same question about an idea only once', async () => {
    const s = await setup(() => block({ ideas: [verdict(made[0]!.id, { decision: 'ask' })] }));
    const made = s.ideas(['One']);
    await s.review(); await s.review();
    expect(s.rt.db.prepare("SELECT 1 FROM events WHERE type = 'notice.posted' AND json_extract(payload, '$.notice.type') = 'project_review'").all()).toHaveLength(1);
  });

  it('wants new ideas when the review turned all of them down', async () => {
    const s = await setup(() => block({ ideas: [verdict(made[0]!.id, { decision: 'reject', value: 1 })] }));
    const made = s.ideas(['One']);
    await s.review();
    expect(new HubSuggestionStore(s.rt.db).usedUp({ projectId: s.project.id, agentId: s.lead.id, locale: 'en' })).toBe(true);
  });

  it('asks once more when it left an idea ungraded, and ignores ids that are not ideas of the project', async () => {
    const s = await setup((_req, call) => block({ ideas: call === 1 ? [verdict(made[0]!.id)] : [verdict(made[0]!.id, { decision: 'later' }), verdict(made[1]!.id, { decision: 'later' }), verdict('foreign')] }));
    const made = s.ideas(['One', 'Two']);
    expect((await s.review()).ideas.map((i) => i.title).sort()).toEqual(['One', 'Two']);
    expect(s.reviews).toHaveLength(2);
  });
});
