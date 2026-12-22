/**
 * The hand-off at the end of an Agent Hub task: what the card says is read from the task's
 * specification, its notes and the facts the chat gathers (reviews, merge, go-live, people,
 * tokens), with no model asked.
 */
import { describe, expect, it } from 'vitest';
import type { ChatTask, TaskNote, TaskSpec } from '../src/chatTasks.ts';
import { noteContent } from '../src/chatTasks.ts';
import { handoffLive, handoffNote, type HandoffFacts } from '../src/handoff.ts';

const SPEC: TaskSpec = {
  title: 'Contact form',
  description: 'A form on /contact.\n\nIt mails the message to the owner.',
  acceptance: ['Empty fields show what is missing', 'A sent form opens /contact/thanks', 'The message arrives by email', 'The form works on a phone', 'Names with accents are kept', 'Spam is limited'],
  lead: { agent: 'Leo' },
  reviewers: [{ agent: 'Maya' }],
  dependsOn: [],
  subtasks: [],
  askBeforeStart: false,
  askBeforeMerge: false,
  reason: '',
};

const task = (patch: Partial<ChatTask> = {}): ChatTask => ({
  id: 't1', conversationId: 'c1', projectId: 'p1', speakerAgentId: null, originMessageId: null,
  title: 'Add a contact form', summary: 'A contact form on /contact that mails the message to you.', consult: [],
  path: 'chat', autonomy: 'auto', status: 'done', spec: SPEC, workItemIds: ['w1'], question: null, roadmapItemId: null,
  settings: { onTask: 'go', planningOpinions: 0, reviewRounds: 3, restarts: 1, strictness: 'balanced', mergeAtEnd: true, mergeBranch: null },
  error: null, failure: null, dismissed: false, unblock: { current: null, decided: [] }, createdAt: '', updatedAt: '',
  ...patch,
});

const FACTS: HandoffFacts = {
  end: { state: 'merged', branch: 'main' },
  live: null,
  reviewers: ['Maya', 'Orion'],
  reviewNotes: 0,
  workItemId: 'w1',
  gitItemId: 'w1',
  commit: 'abcdef1234567890abcdef1234567890abcdef12',
  tokens: null,
  people: ['Leo', 'Maya', 'Orion', 'Cortex'],
  goalsUnconfirmed: false,
};

const n = (note: TaskNote, attachmentIds: string[] = []) => ({ note, attachmentIds });

describe('the hand-off note', () => {
  it('says what was built, how to try it and what was checked, from the latest screenshots', () => {
    const { note, attachmentIds } = handoffNote(task(), [
      n({ kind: 'started', title: 'Contact form', lead: 'Leo', reviewers: ['Maya'] }),
      n({ kind: 'screenshots', title: 'Contact form', count: 3, failed: 1, decision: false, screens: [{ title: 'Contact', path: '/contact' }] }, ['a1', 'a2', 'a3']),
      n({ kind: 'tests', title: 'Contact form', result: 'passed', command: 'npm test' }),
      n({ kind: 'unblock_chosen', title: 'Contact form', choice: 'Leave reCAPTCHA for later', speaker: 'Cortex' }),
      n({ kind: 'unblock_chosen', title: 'Contact form', choice: null, speaker: null }),
      n({ kind: 'screenshots', title: 'Contact form', count: 2, failed: 0, decision: false, screens: [{ title: 'Contact', path: '/contact' }, { title: 'Thanks', path: '/contact/thanks' }] }, ['b1', 'b2']),
      n({ kind: 'done', title: 'Contact form' }),
      n({ kind: 'merged', branch: 'main' }),
    ], { ...FACTS, reviewNotes: 2, tokens: 1_234_567 });

    expect(note).toEqual({
      kind: 'handoff',
      title: 'Contact form',
      summary: 'A contact form on /contact that mails the message to you.',
      end: { state: 'merged', branch: 'main' },
      live: null,
      steps: SPEC.acceptance.slice(0, 4),
      moreSteps: 2,
      screens: [{ title: 'Contact', path: '/contact' }, { title: 'Thanks', path: '/contact/thanks' }],
      tests: [{ result: 'passed', command: 'npm test' }],
      tryout: { state: 'ok', pictures: 2 },
      reviewers: ['Maya', 'Orion'],
      limits: [{ kind: 'review_notes', count: 2 }],
      decided: [{ title: 'Contact form', choice: 'Leave reCAPTCHA for later', why: null, assumed: false, by: 'Cortex' }],
      workItemId: 'w1',
      gitItemId: 'w1',
      commit: 'abcdef1234567890abcdef1234567890abcdef12',
      tokens: 1_234_567,
      people: ['Leo', 'Maya', 'Orion', 'Cortex'],
    });
    // The latest pictures of each work item go with the card.
    expect(attachmentIds).toEqual(['b1', 'b2']);
  });

  // Principle 7: an assumption the speaker recorded in the conversation's decision record is on the card too, to confirm.
  it('lists the assumed decisions of the task\'s conversation with the ways the team chose', () => {
    const { note } = handoffNote(task(), [n({ kind: 'merged', branch: 'main' })],
      { ...FACTS, assumed: [{ choice: 'ISO dates in the list', why: 'Nothing in the goals says otherwise', by: 'Leo' }] });
    expect(note.decided).toEqual([{ title: 'Contact form', choice: 'ISO dates in the list', why: 'Nothing in the goals says otherwise', assumed: true, by: 'Leo' }]);
    expect(noteContent(note)).toContain('1 assumption to confirm');
  });

  it('lists what the team decided, marks assumptions, counts insights and asks to confirm a goals draft', () => {
    const why = 'The brief says speed matters more than old data';
    const { note } = handoffNote(task(), [
      n({ kind: 'unblock_chosen', title: 'Contact form', choice: 'Skip old rows', speaker: 'Cortex', why, assumed: true }),
      n({ kind: 'unblock_chosen', title: 'Contact form', choice: 'Retry with cache', speaker: null }),
      n({ kind: 'review_insights', title: 'Contact form', count: 2 }),
      n({ kind: 'review_insights', title: 'Contact form', count: 3 }),
      n({ kind: 'review_insights', title: 'Thanks page', count: 1 }),
      n({ kind: 'done', title: 'Contact form' }),
      n({ kind: 'merged', branch: 'main' }),
    ], { ...FACTS, goalsUnconfirmed: true });
    expect(note).toMatchObject({
      decided: [{ title: 'Contact form', choice: 'Skip old rows', why, assumed: true, by: 'Cortex' }],
      limits: [{ kind: 'way_forward', title: 'Contact form', choice: 'Retry with cache' }],
      learned: 4,
      goalsUnconfirmed: true,
    });
    const content = noteContent(note);
    expect(content).toContain(`Decided for you: "Contact form": Skip old rows (assumed: ${why}; Cortex).`);
    expect(content).toContain('Learned: 4 insights are on the Roadmap as ideas.');
    expect(content).toContain('Needs you: confirm the goals draft; 1 assumption to confirm.');
    // The same decision noted twice is listed once; nothing to say stays off the card.
    const twice = handoffNote(task(), [
      n({ kind: 'unblock_chosen', title: 'Contact form', choice: 'Skip old rows', speaker: 'Cortex' }),
      n({ kind: 'unblock_chosen', title: 'Contact form', choice: 'Skip old rows', speaker: 'Cortex' }),
    ], FACTS).note;
    expect(twice.decided).toHaveLength(1);
    expect(twice).not.toHaveProperty('learned');
    expect(twice).not.toHaveProperty('goalsUnconfirmed');
    expect(noteContent(twice)).toContain('Decided for you: "Contact form": Skip old rows (Cortex).');
    for (const line of ['Learned:', 'Needs you:']) expect(noteContent(twice)).not.toContain(line);
    expect(handoffNote(task(), [], FACTS).note).not.toHaveProperty('decided');
  });

  it('gathers a split task from its subtasks: their checks, pictures and criteria', () => {
    const spec: TaskSpec = {
      ...SPEC, acceptance: [],
      subtasks: [
        { title: 'API', description: '', acceptance: ['POST /api/contact returns 202'], lead: null, reviewers: [], dependsOn: [] },
        { title: 'Form', description: '', acceptance: ['The form sends to the API'], lead: null, reviewers: [], dependsOn: [0] },
      ],
    };
    const { note, attachmentIds } = handoffNote(task({ spec, summary: '' }), [
      n({ kind: 'no_screenshots', title: 'API', error: 'no page to open' }),
      n({ kind: 'tests', title: 'API', result: 'passed', command: 'npm test' }),
      n({ kind: 'screenshots', title: 'Form', count: 1, failed: 2, decision: false, screens: [{ title: 'Contact', path: '/contact' }] }, ['f1']),
      n({ kind: 'tests', title: 'Form', result: 'none', command: null }),
    ], FACTS);
    // Without the task's own summary, the first paragraph of the description says what was built.
    expect(note.summary).toBe('A form on /contact.');
    expect(note.steps).toEqual(['POST /api/contact returns 202', 'The form sends to the API']);
    expect(note.moreSteps).toBe(0);
    expect(note.tests).toEqual([{ result: 'passed', command: 'npm test' }, { result: 'none', command: null }]);
    expect(note.tryout).toEqual({ state: 'ok', pictures: 1 });
    expect(note.limits).toEqual([{ kind: 'screens_failed', count: 2 }]);
    expect(attachmentIds).toEqual(['f1']);
  });

  it('says when the try-out found the whole app failing, or took no picture', () => {
    const failing = handoffNote(task(), [
      n({ kind: 'screenshots', title: 'Contact form', count: 1, failed: 0, decision: false }, ['a1']),
      n({ kind: 'tryout', title: 'Contact form', result: 'app_failing' }),
    ], FACTS).note;
    expect(failing.tryout).toEqual({ state: 'app_failing' });
    const none = handoffNote(task(), [n({ kind: 'no_screenshots', title: 'Contact form', error: null })], FACTS).note;
    expect(none.tryout).toEqual({ state: 'none', error: null });
    expect(handoffNote(task(), [], FACTS).note).toMatchObject({ tryout: null, tests: [], screens: [] });
  });

  it('takes what go-live said', () => {
    expect(handoffLive({ kind: 'published', environment: 'live', url: 'https://shop.vercel.app', sha: 'a', subject: null, by: 'rules' })).toEqual({ state: 'published', url: 'https://shop.vercel.app' });
    expect(handoffLive({ kind: 'publish_waiting', reason: { code: 'merge_only' } })).toEqual({ state: 'waiting', reason: { code: 'merge_only' } });
    expect(handoffLive({ kind: 'publish_failed', environment: 'live' })).toEqual({ state: 'failed', environment: 'live' });
    expect(handoffLive({ kind: 'publish_other_branch', branch: 'develop' })).toEqual({ state: 'other_branch', branch: 'develop' });
  });

  it('is stored in English for everyone without the UI, the agents of the conversation too', () => {
    const { note } = handoffNote(task(), [
      n({ kind: 'screenshots', title: 'Contact form', count: 2, failed: 1, decision: false }, ['a1', 'a2']),
      n({ kind: 'tests', title: 'Contact form', result: 'passed', command: 'npm test' }),
      n({ kind: 'unblock_chosen', title: 'Contact form', choice: 'Leave reCAPTCHA for later', speaker: 'Cortex' }),
    ], { ...FACTS, live: { state: 'published', url: 'https://shop.vercel.app' }, reviewNotes: 1, tokens: 12_345 });
    expect(noteContent(note)).toBe([
      'Ready for you: "Contact form". A contact form on /contact that mails the message to you.',
      'Merged into main. Live at https://shop.vercel.app',
      'Try: Empty fields show what is missing; A sent form opens /contact/thanks; The message arrives by email; The form works on a phone (and 2 more on the task card).',
      'Checked: tests passed (npm test); tried out: 2 pictures of the running app; approved by Maya and Orion.',
      'Decided for you: "Contact form": Leave reCAPTCHA for later (Cortex).',
      'Good to know: 1 smaller review finding left open; 1 screen could not be taken.',
      'Worked on it: Leo, Maya, Orion, and Cortex; 12,345 tokens.',
    ].join('\n'));
    const quiet = handoffNote(task({ spec: { ...SPEC, acceptance: [] } }), [], { ...FACTS, end: { state: 'no_merge' }, reviewers: [], people: [] }).note;
    expect(noteContent(quiet)).toBe([
      'Ready for you: "Contact form". A contact form on /contact that mails the message to you.',
      'Not merged: merging at the end is off in the task settings.',
    ].join('\n'));
  });

  it('says where the work is in every way a task ends', () => {
    const where = (facts: Partial<HandoffFacts>) => noteContent(handoffNote(task({ spec: { ...SPEC, acceptance: [] } }), [], { ...FACTS, reviewers: [], people: [], ...facts }).note).split('\n')[1];
    expect(where({ live: { state: 'pending' } })).toBe('Merged into main. Going live next.');
    expect(where({ live: { state: 'waiting', reason: { code: 'merge_only' } } })).toBe('Merged into main. Waiting for you to publish.');
    expect(where({ live: { state: 'failed', environment: 'live' } })).toBe('Merged into main. The publish to Live did not go through.');
    expect(where({ live: { state: 'other_branch', branch: 'develop' } })).toBe('Merged into main. Publish does not publish from this branch.');
    expect(where({ live: { state: 'published', url: null } })).toBe('Merged into main. Published to Live.');
    expect(where({ end: { state: 'not_merged' } })).toBe('Not merged: the finished work stays on its branches.');
    expect(where({ end: { state: 'merge_problems', branch: 'main', problems: [{ title: 'Form', state: 'conflict' }] } })).toBe('Not everything could be merged into main: "Form": conflict.');
  });
});
