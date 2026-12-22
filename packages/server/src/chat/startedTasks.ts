/**
 * Tasks the runtime starts itself, each in a conversation of its own (ChatService): a new project's agreed first
 * version and the design directions a held task waits for. Both enter the Hub through startTask, the way a request does.
 */
import { type Locale, m } from '@orqestria/i18n';
import { randomUUID } from 'node:crypto';
import { type ChatService, titleFrom } from '../chat.ts';
import type { ChatTask } from '../chatTasks.ts';
import { now, transaction } from '../db.ts';
import { currentLocale } from '../locale.ts';

/**
 * A new project's agreed first version enters the Hub the way any request does, instead of going to
 * the board as one item for one lead: the plan the person accepted is their opening message, the
 * teammates it names give their planning views, and the lead's specification decides the shape of the
 * work (one task, or a foundation per area and the parts that build on them, each with the reviewers
 * its areas need). `start: false` leaves it on "how should I carry it through?" until the person starts it.
 */
export function startIntakeTask(o: ChatService, projectId: string, input: { title: string; body: string; consult: string[]; start: boolean; locale: Locale; attachmentIds?: string[] }, actor: string): { conversationId: string; taskId: string } {
  const project = o.d.projects.get(projectId);
  const owner = o.projectLead(project.id);
  const agent = owner?.available && owner.policy.agentId ? o.d.agents.get(owner.policy.agentId) : null;
  const conversationId = randomUUID(), messageId = randomUUID(), timestamp = now();
  return transaction(o.d.db, () => {
    o.d.db.prepare('INSERT INTO chat_conversations (id, project_id, agent_id, title, created_by, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?)')
      .run(conversationId, project.id, titleFrom(input.title), actor, timestamp, timestamp);
    o.d.db.prepare("INSERT INTO chat_messages (id, conversation_id, role, author, content, status, created_at, completed_at) VALUES (?, ?, 'user', ?, ?, 'done', ?, ?)")
      .run(messageId, conversationId, actor, input.body, timestamp, timestamp);
    o.d.attachments.link(input.attachmentIds ?? [], 'chat_message', messageId);
    o.d.events.append({ projectId: project.id, type: 'chat.message_posted', payload: { conversationId, userMessageId: messageId, messageId, agentId: null, invitedBy: null, preview: input.body.slice(0, 200) }, actor });
    const task = o.startTask({ project, conversationId, messageId, agent, actor, autonomy: owner?.available ? owner.policy.autonomy : 'auto', locale: input.locale },
      { title: input.title, summary: input.body, consult: input.consult, ...(input.start ? {} : { hold: true as const }) });
    return { conversationId, taskId: task.id };
  });
}

/** The task that makes the design directions, in its own conversation, planned by the held task's speaker. */
export function startDesignDirections(o: ChatService, held: ChatTask): ChatTask {
  const project = o.d.projects.get(held.projectId);
  const agent = held.speakerAgentId ? o.d.agents.get(held.speakerAgentId) : null;
  const conversationId = randomUUID(), messageId = randomUUID(), timestamp = now();
  const title = m.srv_chat_design_directions_title({ project: project.name }, { locale: held.settings.locale });
  o.d.db.prepare('INSERT INTO chat_conversations (id,project_id,agent_id,title,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run(conversationId, project.id, agent?.id ?? null, title, 'system', timestamp, timestamp);
  o.d.db.prepare(`INSERT INTO chat_messages (id, conversation_id, role, author, agent_id, content, status, created_at, completed_at)
    VALUES (?, ?, 'assistant', ?, ?, ?, 'done', ?, ?)`).run(messageId, conversationId, agent?.name ?? 'Cortex', agent?.id ?? null, title, timestamp, timestamp);
  return o.startTask({ project, conversationId, messageId, agent, actor: 'system', autonomy: held.autonomy, locale: held.settings.locale ?? currentLocale() },
    { title, summary: [held.title, held.summary].filter(Boolean).join('\n\n'), consult: [], designDirections: true });
}
