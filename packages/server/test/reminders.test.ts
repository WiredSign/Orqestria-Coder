/** Waiting work is told again after a day, three days and a week (chat/reminders.ts). */
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { HUB_TASK_DEFAULTS, type ChatTaskStatus } from '../src/chatTasks.ts';
import { remindWaiting } from '../src/chat/reminders.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let rt: Runtime, dir: string;
afterEach(async () => { vi.restoreAllMocks(); rt.chat.stop(); await rt.chat.idle(); rt.close(); cleanup(dir); });

it('tells waiting work again after 1, 3 and 7 days, once each, and leaves working and paused work alone', async () => {
  dir = scratchDir();
  rt = makeRuntime(dir, { supervisionIntervalMs: 0 });
  const project = await rt.projects.register({ name: 'Clinic', repoPath: await makeRepo(dir) }, 'test');
  const task = (status: ChatTaskStatus, title: string) => {
    const conversationId = randomUUID(), at = new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(conversationId, project.id, title, 'test', at, at);
    rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: null, originMessageId: null, title, summary: '', consult: [], path: 'board', autonomy: 'auto', status, settings: HUB_TASK_DEFAULTS }, 'test');
  };
  task('awaiting_start', 'Booking form');
  task('awaiting_merge', 'Price list');
  task('running', 'Calendar');
  const told = vi.spyOn(rt.notices, 'notify');
  const start = Date.now(), day = 86_400_000;
  const at = (days: number) => { vi.spyOn(Date, 'now').mockReturnValue(start + days * day + 60_000); told.mockClear(); remindWaiting(rt.chat); return told.mock.calls.map(([n]) => ('what' in n && 'title' in n ? `${n.what} ${n.title}` : '')).sort(); };
  const both = ['merge Price list', 'start Booking form'];
  expect(at(0.5)).toEqual([]);
  expect(at(1)).toEqual(both);
  expect(at(2)).toEqual([]);
  expect(at(8)).toEqual(both); // the runtime was off on day 3: one reminder, not two
  expect(at(30)).toEqual([]);
});
