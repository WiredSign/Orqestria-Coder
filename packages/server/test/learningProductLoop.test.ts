import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatTask } from '../src/chatTasks.ts';
import { ScriptedBackend, type ExecutionRequest } from '../src/execution/backend.ts';
import { CORTEX_AUTHOR } from '../src/learning/briefAuthor.ts';
import { LESSONS_FENCE } from '../src/learning/lessonTurn.ts';
import { readRepoLessons } from '../src/learning/repoLessons.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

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

const lessonsBlock = (value: unknown) => `Done.\n\`\`\`${LESSONS_FENCE}\n${JSON.stringify(value)}\n\`\`\``;
const isLessonsTurn = (req: ExecutionRequest) => req.prompt.includes(`\`\`\`${LESSONS_FENCE}`);

describe('product-level institutional learning loop (builders_call -> lessons:repo -> Agent Hub)', () => {
  it('routes builders_call human corrections into module-scoped repo rules, injects them into Agent Hub chat, isolates across projects, and respects human deletion', async () => {
    dir = scratchDir();
    const repoAPath = await makeRepo(dir);
    mkdirSync(join(repoAPath, 'contracts', 'procurement'), { recursive: true });
    writeFileSync(join(repoAPath, 'contracts', 'procurement', 'master.md'), '# Master Supplier Agreement\n');

    const repoBDir = join(dir, 'other-project');
    mkdirSync(repoBDir, { recursive: true });
    const repoBPath = await makeRepo(repoBDir);

    const backend = new ScriptedBackend({
      script: async (req) => {
        if (isLessonsTurn(req)) {
          const ids = [...req.prompt.matchAll(/^- ([FACE]:[\w:-]+)/gm)].map((m) => m[1]!);
          return {
            answer: lessonsBlock({
              signals: ids.map((id) => ({
                id,
                verdict: 'builders_call',
                why: 'Clause drafting convention belongs to the procurement module rules, not task scope.',
              })),
              ops: [],
              repoOps: [
                {
                  op: 'add',
                  modulePath: 'contracts/procurement',
                  rule: 'Include a 30-day cure period and cite GDPR DPA Annex B in every supplier termination clause.',
                  files: ['contracts/procurement/master.md'],
                  evidence: ids,
                },
              ],
            }),
          };
        }
        return { answer: 'Understood, we will follow the procurement rules.' };
      },
    });

    const rt = makeRuntime(dir, {}, { backend });
    runtimes.push(rt);
    rt.monitor.recordProbe(
      (['claude-code', 'codex', 'antigravity'] as const).map((provider) => ({
        provider,
        window: 'synthetic',
        source: 'test',
        usedPercent: 0,
        observedAt: new Date().toISOString(),
      })),
    );

    const projectA = await rt.projects.register({ repoPath: repoAPath, name: 'LegalOps' }, 'test');
    const projectB = await rt.projects.register({ repoPath: repoBPath, name: 'BrandStudio' }, 'test');

    // 1. Finish a task where the person sent back a change_request on procurement clauses.
    const convId = randomUUID();
    const at = new Date().toISOString();
    rt.db
      .prepare('INSERT INTO chat_conversations (id, project_id, agent_id, title, created_by, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?)')
      .run(convId, projectA.id, 'Supplier renewal', 'gabor', at, at);
    const item = rt.workItems.create(
      {
        projectId: projectA.id,
        type: 'task',
        title: 'Draft supplier termination addendum',
        description: 'Prepare the supplier termination addendum for Q4 renewals.',
        briefAuthor: CORTEX_AUTHOR,
        chatConversationId: convId,
      },
      'gabor',
    );
    rt.conversation.post(
      item.id,
      {
        kind: 'change_request',
        body: 'In contracts/procurement/master.md we always require a 30-day cure period and GDPR DPA Annex B reference.',
      },
      'gabor',
    );
    const createdTask = rt.chat.tasks.create(
      {
        id: randomUUID(),
        conversationId: convId,
        projectId: projectA.id,
        speakerAgentId: null,
        originMessageId: null,
        title: 'Supplier renewal',
        summary: '',
        consult: [],
        path: 'chat',
        autonomy: 'auto',
        status: 'done',
        settings: {} as never,
      },
      'gabor',
    );
    const doneTask: ChatTask = rt.chat.tasks.update(createdTask.id, { workItemIds: [item.id] }, 'gabor');

    await rt.chat.lessons.afterTask(doneTask);

    // Verify lessons:repo stored the builders_call rule and posted a repo_lessons_learned note.
    const storedRepo = readRepoLessons(rt.knowledge, projectA.id);
    expect(storedRepo.documentId).toBeTruthy();
    expect(storedRepo.record.rules).toHaveLength(1);
    expect(storedRepo.record.rules[0]!.modulePath).toBe('contracts/procurement');
    expect(storedRepo.record.rules[0]!.rule).toContain('30-day cure period');

    const repoNotes = rt.chat
      .get(convId)
      .messages.filter((msg) => msg.kind === 'note' && msg.note?.kind === 'repo_lessons_learned');
    expect(repoNotes).toHaveLength(1);
    expect(repoNotes[0]!.note).toEqual(
      expect.objectContaining({
        kind: 'repo_lessons_learned',
        count: 1,
        documentId: storedRepo.documentId,
      }),
    );

    // 2. Verify Agent Hub chat in projectA receives the learned rule in its prompt, while projectB does not!
    await rt.chat.send(projectA.id, { message: 'Check contracts/procurement/master.md for our next vendor.' }, 'gabor');
    await rt.chat.idle();
    const projectAChatCall = backend.calls.findLast((c) => !isLessonsTurn(c) && c.cwd === repoAPath);
    expect(projectAChatCall?.prompt).toContain('30-day cure period');

    await rt.chat.send(projectB.id, { message: 'Check contracts/procurement/master.md in BrandStudio.' }, 'gabor');
    await rt.chat.idle();
    const projectBChatCall = backend.calls.findLast((c) => !isLessonsTurn(c) && c.cwd === repoBPath);
    expect(projectBChatCall?.prompt).not.toContain('30-day cure period');

    // 3. Human deletes the rule in Knowledge Base -> removedByPerson blocks re-learning it later.
    const doc = rt.knowledge.getDocument(storedRepo.documentId!);
    rt.knowledge.humanEdit(storedRepo.documentId!, { content: '# Module & repository rules\n', expectedVersion: doc.currentVersion }, 'gabor');
    expect(readRepoLessons(rt.knowledge, projectA.id).record.rules).toHaveLength(0);
    expect(readRepoLessons(rt.knowledge, projectA.id).record.removedByPerson.length).toBeGreaterThan(0);

    // Trigger another task with a new change_request trying to add the exact same rule
    const item2 = rt.workItems.create(
      {
        projectId: projectA.id,
        type: 'task',
        title: 'Second addendum',
        description: 'Prepare addendum 2.',
        briefAuthor: CORTEX_AUTHOR,
        chatConversationId: convId,
      },
      'gabor',
    );
    rt.conversation.post(item2.id, { kind: 'change_request', body: 'Remember the cure period rule.' }, 'gabor');
    const task2 = rt.chat.tasks.update(
      rt.chat.tasks.create(
        {
          id: randomUUID(),
          conversationId: convId,
          projectId: projectA.id,
          speakerAgentId: null,
          originMessageId: null,
          title: 'Second addendum',
          summary: '',
          consult: [],
          path: 'chat',
          autonomy: 'auto',
          status: 'done',
          settings: {} as never,
        },
        'gabor',
      ).id,
      { workItemIds: [item2.id] },
      'gabor',
    );
    await rt.chat.lessons.afterTask(task2);
    expect(readRepoLessons(rt.knowledge, projectA.id).record.rules).toHaveLength(0);
  });
});
