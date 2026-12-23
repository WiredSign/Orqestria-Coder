import { afterEach, describe, expect, it, vi } from 'vitest';
import { noticeTarget, noticeText } from '../app/noticeToast';
import { renderProjectReview } from '../app/roadmap/review';
import type { Notice, OrqestriaClient } from '../src/client/api';
import type { GradedIdea, ReviewFinding, ReviewView } from '../src/client/projectReview';

const tick = () => new Promise((r) => setTimeout(r, 0));
const finding = (over: Partial<ReviewFinding> = {}): ReviewFinding => ({ id: 'f1', kind: 'missing', impact: 'blocks_goal', title: 'No invoice export', what: 'There is no export.', consequence: 'Nobody can hand the books over.',
  certainty: 'certain', next: 'fix', question: null, options: [], asIs: null, proven: true, state: 'open', conversationId: null, roadmapItemId: null, ideaId: null, ...over });
const idea = (over: Partial<GradedIdea> = {}): GradedIdea => ({ id: 'i1', agent: 'Vera', title: 'Reminders', why: 'People forget.', decision: 'build', value: 5, effort: 'small', reason: 'It saves a late fee.', against: 'One more mail.', state: 'open', ...over });
const done = { id: 'r1', status: 'done' as const, verdict: 'at_risk' as const, summary: 'The export is missing.', journeys: [], error: null, startedAt: '2026-12-20T10:00:00Z', finishedAt: '2026-12-20T10:05:00Z' };
const view = (over: Partial<ReviewView> = {}): ReviewView => ({ enabled: true, acts: false, review: done, lastDone: done, findings: [], resolvedCount: 0, ideas: [], notDue: null, hold: null, ...over });

async function setup(start: ReviewView, answers: Record<string, unknown> = {}) {
  const root = document.createElement('section');
  document.body.append(root);
  const request = vi.fn(async (method: string, path: string, _body?: unknown) => (method === 'GET' ? start : Object.entries(answers).find(([end]) => path.endsWith(end))?.[1] ?? start));
  const openConversation = vi.fn();
  await renderProjectReview(root, { client: { request } as unknown as OrqestriaClient, projectId: 'p1', openConversation });
  const press = async (name: string) => { const button = [...root.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent) === name); if (!button) throw new Error(`no button ${name}`); button.click(); await tick(); };
  return { root, request, openConversation, press };
}
afterEach(() => document.body.replaceChildren());

describe('the project review band', () => {
  it('says it has not run yet and starts one', async () => {
    const s = await setup(view({ review: null, lastDone: null }));
    expect(s.root.textContent).toContain('has not looked over the whole project');
    await s.press('Review now');
    expect(s.request).toHaveBeenCalledWith('POST', '/api/projects/p1/review/now', {});
  });

  it('says why nothing new starts, also before the first review', async () => {
    const s = await setup(view({ review: null, lastDone: null, hold: { reason: 'waiting_limit', count: 3 } }));
    expect(s.root.textContent).toContain('3 pieces of work are waiting');
    const t = await setup(view({ hold: { reason: 'nothing_left', count: 2 } }));
    expect(t.root.textContent).toContain('Roadmap parts not proven yet: 2');
  });

  it('shows the verdict, what it causes, and starts a fix on a click', async () => {
    const s = await setup(view({ findings: [finding()] }), { '/fix': { conversationId: 'c1', taskId: 't1' } });
    for (const text of ['At risk', 'The export is missing.', 'Blocks the goal', 'Nobody can hand the books over.', 'It only reports']) expect(s.root.textContent).toContain(text);
    await s.press('Fix it: No invoice export');
    expect(s.request).toHaveBeenCalledWith('POST', '/api/projects/p1/review/findings/f1/fix', {});
    expect(s.openConversation).toHaveBeenCalledWith('c1');
  });

  it('asks an unsure finding and offers no fix', async () => {
    const s = await setup(view({ findings: [finding({ certainty: 'unsure', next: 'ask_owner', question: 'Round to cents?', options: ['Yes', 'Leave it'], asIs: 1 })] }), { '/answer': { conversationId: null, taskId: null } });
    expect(s.root.textContent).toContain('Round to cents?');
    expect(s.root.textContent).not.toContain('Fix it');
    await s.press('Leave it (answer to: No invoice export)');
    expect(s.request).toHaveBeenCalledWith('POST', '/api/projects/p1/review/findings/f1/answer', { option: 1 });
    expect(s.openConversation).not.toHaveBeenCalled();
  });

  it('a missing part goes to the Roadmap, and work in progress links to its task', async () => {
    const s = await setup(view({ findings: [finding({ next: 'add_part' }), finding({ id: 'f2', title: 'Login', state: 'in_work', conversationId: 'c2' })] }));
    await s.press('Open the task: Login');
    expect(s.openConversation).toHaveBeenCalledWith('c2');
    await s.press('Add to the Roadmap: No invoice export');
    expect(s.request).toHaveBeenCalledWith('POST', '/api/projects/p1/review/findings/f1/roadmap', {});
  });

  it('shows the judged ideas with the reason and the counter-argument, the rest folded', async () => {
    const s = await setup(view({ ideas: [idea(), idea({ id: 'i2', title: 'Themes', decision: 'reject', reason: 'Nobody needs it.' })] }));
    for (const text of ['Recommended', 'Reminders', 'It saves a late fee.', 'One more mail.']) expect(s.root.textContent).toContain(text);
    const folded = s.root.querySelector('details')!;
    expect(folded.open).toBe(false);
    expect(folded.textContent).toContain('Nobody needs it.');
    await s.press('Build it: Themes');
    expect(s.request).toHaveBeenCalledWith('POST', '/api/projects/p1/review/ideas/i2/build', {});
  });

  it('says why there is no review yet, and why a path was not walked', async () => {
    const none = await setup(view({ review: null, lastDone: null, notDue: 'nothing_to_measure' }));
    expect(none.root.textContent).toContain('nothing to measure it against');
    const s = await setup(view({ lastDone: { ...done, journeys: [{ title: 'Borrow', result: 'not_run', reason: 'No start command' }] } }));
    expect(s.root.textContent).toContain('No start command');
  });

  it('lets the person close a finding whose part is on the Roadmap', async () => {
    const s = await setup(view({ findings: [finding({ state: 'in_work', next: 'add_part', ideaId: 'i9' })] }));
    await s.press('Not a problem: No invoice export');
    expect(s.request).toHaveBeenCalledWith('POST', '/api/projects/p1/review/findings/f1/dismiss', {});
  });

  it('takes one answer only', async () => {
    const s = await setup(view({ findings: [finding({ certainty: 'unsure', question: 'Round?', options: ['Yes', 'No'] })] }));
    s.request.mockImplementationOnce(() => new Promise(() => {}));
    await s.press('Yes (answer to: No invoice export)');
    expect([...s.root.querySelectorAll('button')].every((b) => b.disabled)).toBe(true);
  });

  it('keeps the page and names the error when an action fails', async () => {
    const s = await setup(view({ findings: [finding()] }));
    s.request.mockRejectedValueOnce(new Error('Runtime is off'));
    await s.press('Not a problem: No invoice export');
    expect(s.root.querySelector('[role=alert]')!.textContent).toBe('Runtime is off');
    expect(s.root.textContent).toContain('No invoice export');
  });

  it('a notice leads to the Roadmap and counts what waits', () => {
    const notice: Notice = { type: 'project_review', blocking: 1, asks: 2, subject: { kind: 'project_review', projectId: 'p1', reviewId: 'r1', title: 'Ledger' } };
    expect(noticeText(notice)).toContain('Ledger');
    expect(noticeText(notice)).toContain('2 questions');
    expect(noticeTarget(notice)).toEqual({ kind: 'hash', hash: '#/roadmap' });
  });
});
