/**
 * The Hub's closing hand-off and the Roadmap (Roadmap design C25): one line per criterion the task's
 * work served, proven on the merged code or not yet, with why; the card follows the check run after
 * the merge.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handoffContent, handoffNote, type TaskHandoff } from '../src/handoff.ts';
import type { ChatTask } from '../src/chatTasks.ts';
import { gitText } from '../src/git.ts';
import type { PreviewStart } from '../src/launch/service.ts';
import type { Runtime } from '../src/runtime.ts';
import type { CheckRunners } from '../src/tryout.ts';
import { cleanup, makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';
import { completedRoadmapIntegration, savePendingChecks } from './roadmapFixtures.ts';

let dir: string;
let rt: Runtime;

beforeEach(() => {
  dir = scratchDir();
});
afterEach(async () => {
  await rt?.roadmapVerifier.idle();
  rt?.close();
  cleanup(dir);
});

const task = (over: Partial<ChatTask> = {}): ChatTask => ({
  id: 't1', conversationId: 'c1', projectId: 'p1', speakerAgentId: null, originMessageId: null, title: 'Notes', summary: 'Notes on clients.', consult: [],
  path: 'chat', autonomy: 'auto', status: 'done', spec: null, workItemIds: ['w1'], question: null, roadmapItemId: null,
  settings: { onTask: 'go', planningOpinions: 0, reviewRounds: 3, restarts: 1, strictness: 'balanced', mergeAtEnd: true, mergeBranch: null },
  error: null, failure: null, dismissed: false, unblock: { current: null, decided: [] }, createdAt: '', updatedAt: '', ...over,
});

describe('the card', () => {
  it('carries a line per criterion and says it in its text', () => {
    const { note } = handoffNote(task(), [], {
      end: { state: 'merged', branch: 'main' }, live: null, reviewers: [], reviewNotes: 0, workItemId: 'w1', gitItemId: 'w1', commit: 'abc', tokens: null, people: [], goalsUnconfirmed: false,
      roadmap: [
        { path: 'Ügyfelek › Jegyzetek', criterion: 'A jegyzet megmarad', state: 'proven', reason: null },
        { path: 'Ügyfelek › Jegyzetek', criterion: 'A jegyzet törölhető', state: 'failed', reason: 'the text "Törölve" is not on the page' },
      ],
    });
    expect(note.roadmap).toHaveLength(2);
    expect(handoffContent(note)).toContain('Roadmap: proven on the merged code: A jegyzet megmarad; not proven: A jegyzet törölhető (the text "Törölve" is not on the page).');
  });
});

describe('after the merge', () => {
  it('the check run after the merge updates the card it served', async () => {
    const launch = { startForCheck: async (): Promise<PreviewStart> => ({ state: 'running', environmentId: 'e', url: 'http://app', dbCopy: true, env: {} }), release: async () => undefined };
    const pass = vi.fn(async () => ({ result: 'passed' as const, log: ['ok'], failedStep: null, reason: null, pictures: [] }));
    rt = makeRuntime(dir, {}, { roadmapChecks: { launch: () => launch, runners: { browser: pass, api: pass, test: pass } as unknown as CheckRunners, prepareTests: async () => undefined } });
    const repo = await makeRepo(dir);
    const project = await rt.projects.register({ repoPath: repo, name: 'Notes' }, 't');
    const group = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Ügyfelek', committed: true, kind: 'group' }, 't');
    const part = rt.roadmap.createItem({ projectId: project.id, parentId: group.id, title: 'Jegyzetek', committed: true }, 't');
    const c = rt.roadmap.addCriterion(project.id, part.id, 'A jegyzet megmarad', 't');
    const work = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Notes' }, 't');
    rt.roadmap.link(project.id, part.id, work.id, 't');
    const head = await gitText(repo, ['rev-parse', 'HEAD']);
    savePendingChecks(rt, project.id, work.id, [{ criterionId: c.id, kind: 'browser', steps: [{ goto: '/' }, { click: 'Mentés' }, { expectText: 'Mentve' }] }], head);
    rt.roadmapEvidence.record(project.id, { criterionId: c.id, checkId: null, kind: 'browser', result: 'passed', stage: 'branch', evidence: { log: [], pictures: [], failedStep: null, reason: null, commit: null, workItemId: work.id }, by: 'orchestrator' });
    // A done task and its hand-off card, as the chat writes them.
    rt.db.prepare("INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES ('c1', ?, 'Notes', 't', '', '')").run(project.id);
    rt.db.prepare("INSERT INTO chat_tasks (id, conversation_id, project_id, title, summary, consult, autonomy, status, settings, work_item_ids, created_at, updated_at) VALUES ('t1', 'c1', ?, 'Notes', '', '[]', 'auto', 'done', '{}', ?, '', '')").run(project.id, JSON.stringify([work.id]));
    const card: Partial<TaskHandoff> = { kind: 'handoff', title: 'Notes', summary: '', end: { state: 'merged', branch: 'main' }, live: null, steps: [], moreSteps: 0, screens: [], tests: [], tryout: null, reviewers: [], limits: [], workItemId: work.id, gitItemId: work.id, commit: null, tokens: null, people: [], roadmap: [{ path: 'Ügyfelek › Jegyzetek', criterion: 'A jegyzet megmarad', state: 'waiting', reason: null }] };
    rt.db.prepare("INSERT INTO chat_messages (id, conversation_id, role, author, content, status, kind, note, task_id, created_at) VALUES ('n1', 'c1', 'assistant', 'Cortex', 'x', 'done', 'note', ?, 't1', '')").run(JSON.stringify(card));

    rt.roadmapVerifier.afterMerge(completedRoadmapIntegration(rt, project.id, work.id, head));
    await rt.roadmapVerifier.idle();

    const updated = JSON.parse((rt.db.prepare("SELECT note FROM chat_messages WHERE id = 'n1'").get() as { note: string }).note) as TaskHandoff;
    expect(updated.roadmap).toEqual([{ path: 'Ügyfelek › Jegyzetek', criterion: 'A jegyzet megmarad', state: 'proven', reason: null }]);

    rt.roadmapVerifier.invalidateParts(project.id, [part.id]);
    rt.chat.noteRoadmapChecked(work.id);
    const stale = JSON.parse((rt.db.prepare("SELECT note FROM chat_messages WHERE id = 'n1'").get() as { note: string }).note) as TaskHandoff;
    expect(stale.roadmap?.[0]?.state).toBe('waiting');
    rt.roadmap.archiveItem(project.id, part.id, { expectedVersion: rt.roadmap.item(project.id, part.id).version }, 'person');
    rt.chat.noteRoadmapChecked(work.id);
    const archived = JSON.parse((rt.db.prepare("SELECT note FROM chat_messages WHERE id = 'n1'").get() as { note: string }).note) as TaskHandoff;
    expect(archived.roadmap).toEqual([]);
  });
});
