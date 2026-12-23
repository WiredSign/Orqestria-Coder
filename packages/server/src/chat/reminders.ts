/** Work that waits for the person is told again after a day, three days and a week: one notice is easily missed. */
import type { ChatService } from '../chat.ts';
import type { ChatTaskStatus } from '../chatTasks.ts';
import { projectPause } from '../projects.ts';
import { tellWaiting } from './unblock.ts';

const DAY_MS = 24 * 60 * 60_000;
const REMIND_AFTER_DAYS = [1, 3, 7];
const TOLD_AS = { awaiting_unblock: 'stuck', awaiting_start: 'start', awaiting_merge: 'merge' } as const satisfies Partial<Record<ChatTaskStatus, string>>;

export function remindWaiting(o: ChatService): void {
  const rows = o.d.db.prepare(`SELECT t.id FROM chat_tasks t JOIN projects p ON p.id = t.project_id
    WHERE p.status = 'active' AND t.updated_at < ? AND t.status IN (${Object.keys(TOLD_AS).map(() => '?').join(', ')})`)
    .all(new Date(Date.now() - DAY_MS).toISOString(), ...Object.keys(TOLD_AS)) as Array<{ id: string }>;
  for (const { id } of rows) {
    const task = o.tasks.get(id);
    if (projectPause(o.d.projects.get(task.projectId)) || o.retakeOf(task)) continue;
    const step = REMIND_AFTER_DAYS.filter((days) => Date.now() - Date.parse(task.updatedAt) >= days * DAY_MS).length;
    // A change of the task starts a new wait; a runtime that was off tells the latest step only.
    const told = o.d.events.matching(task.projectId, 'chat.task_reminded', 'taskId', id).some((event) => event.payload.since === task.updatedAt && Number(event.payload.step) >= step);
    if (told) continue;
    o.d.events.append({ projectId: task.projectId, type: 'chat.task_reminded', payload: { taskId: id, since: task.updatedAt, step }, actor: 'system' });
    const { question } = task;
    tellWaiting(o, task, TOLD_AS[task.status as keyof typeof TOLD_AS], question?.kind === 'unblock' ? question.title : task.spec?.title ?? task.title);
  }
}
