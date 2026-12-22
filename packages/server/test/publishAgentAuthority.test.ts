import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { PublishAgentAuthority, type PublishRunScope } from '../src/publish/agentAuthority.ts';
import { roadmapTaskFingerprint } from '../src/roadmap/agentMcp.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string, rt: Runtime, agent: Agent, projectId: string, authority: PublishAgentAuthority;
beforeEach(async () => {
  dir = scratchDir(); rt = makeRuntime(dir);
  projectId = (await rt.projects.register({ repoPath: await makeRepo(dir) }, 'person')).id;
  agent = rt.agents.create({ name: 'Hosting expert', role: 'Operations', provider: 'codex' }, 'person');
  authority = new PublishAgentAuthority(rt.db);
});
afterEach(() => { rt.close(); cleanup(dir); });

function chat(human = true): PublishRunScope {
  const conversationId = randomUUID(), messageId = randomUUID(), userMessageId = randomUUID(), timestamp = new Date().toISOString();
  rt.db.prepare('INSERT INTO chat_conversations (id,project_id,agent_id,title,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(conversationId, projectId, agent.id, 'Publish', 'person', timestamp, timestamp);
  rt.db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,content,status,created_at,completed_at) VALUES (?,?,'user','person','Publish my app','done',?,?)").run(userMessageId, conversationId, timestamp, timestamp);
  rt.db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,agent_id,status,provider,created_at) VALUES (?,?,'assistant',?,?,'running','codex',?)").run(messageId, conversationId, agent.name, agent.id, timestamp);
  if (human) rt.events.append({ projectId, type: 'chat.message_posted', payload: { conversationId, userMessageId, messageId, agentId: agent.id }, actor: 'person' });
  return { mode: 'read_only', owner: { type: 'chat_reply', conversationId, messageId }, publish: { kind: 'chat', conversationId, messageId, ...(human ? { userMessageId } : {}), signal: new AbortController().signal } };
}
function task(): PublishRunScope {
  const item = rt.workItems.create({ projectId, title: 'Publish my app', type: 'task' }, 'person');
  const runId = randomUUID(), attemptId = randomUUID(), timestamp = new Date().toISOString();
  rt.db.prepare("INSERT INTO runs (id,project_id,work_item_id,template,phases,state,lead_agent_id,created_at,updated_at) VALUES (?,?,?,'task','[\"implementation\"]','active',?,?,?)").run(runId,projectId,item.id,agent.id,timestamp,timestamp);
  rt.db.prepare("INSERT INTO phase_attempts (id,run_id,phase,attempt,state,lead_agent_id,created_at,updated_at) VALUES (?,?,'implementation',1,'executing',?,?,?)").run(attemptId,runId,agent.id,timestamp,timestamp);
  rt.db.prepare("INSERT INTO executions (id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,started_at) VALUES (?,?,?,?,?,'lead','codex','workspace_write',?,'running',?)").run(randomUUID(),projectId,runId,attemptId,agent.id,`${attemptId}:lead`,timestamp);
  return { mode:'workspace_write', owner:{type:'work_item',workItemId:item.id}, publish:{kind:'task',runId,attemptId,role:'lead',taskFingerprint:roadmapTaskFingerprint(item),signal:new AbortController().signal} };
}
describe('live hosting authority', () => {
  it('allows an exact human reply but not an automated reply with the same actor', () => {
    const human = authority.bind(agent, projectId, chat())!;
    expect(human.context.externalOperations).toBe(true); expect(human.valid()).toBe(true);
    const automatic = authority.bind(agent, projectId, chat(false))!;
    expect(automatic.context.externalOperations).toBe(false); expect(automatic.valid()).toBe(true);
  });
  it('rejects fabricated causal user IDs and another project or agent', () => {
    const scope = chat();
    expect(authority.bind(agent, 'foreign', scope)).toBeNull();
    expect(authority.bind({ ...agent, id: 'foreign' }, projectId, scope)).toBeNull();
    scope.publish = { ...scope.publish!, kind:'chat', conversationId:(scope.publish as {conversationId:string}).conversationId, messageId:(scope.publish as {messageId:string}).messageId, userMessageId:'fabricated' };
    expect(authority.bind(agent, projectId, scope)?.context.externalOperations).not.toBe(true);
  });
  it('revokes chat authority on completion, source edits, abort, release and replacement', () => {
    const scope = chat(), first = authority.bind(agent, projectId, scope)!;
    const replacement = authority.bind(agent, projectId, scope)!;
    expect(first.valid()).toBe(false); expect(replacement.valid()).toBe(true);
    replacement.release(); expect(replacement.valid()).toBe(false);
    const third = authority.bind(agent, projectId, scope)!;
    const binding = scope.publish as Extract<NonNullable<PublishRunScope['publish']>, {kind:'chat'}>;
    rt.db.prepare('UPDATE chat_messages SET content = ? WHERE id = ?').run('A different request', binding.userMessageId!);
    expect(third.valid()).toBe(false);
    const fourth = authority.bind(agent, projectId, scope)!;
    rt.db.prepare("UPDATE chat_messages SET status = 'done' WHERE id = ?").run(binding.messageId);
    expect(fourth.valid()).toBe(false);
    const stopped = chat(), controller = new AbortController(); stopped.publish!.signal = controller.signal;
    const fifth = authority.bind(agent, projectId, stopped)!; controller.abort(); expect(fifth.valid()).toBe(false);
  });
  it('binds task authority to the current prompt, attempt and execution', () => {
    const scope = task(), lease = authority.bind(agent, projectId, scope)!;
    expect(lease.context.externalOperations).toBe(true); expect(lease.valid()).toBe(true);
    rt.db.prepare('UPDATE executions SET id = ?').run(randomUUID()); expect(lease.valid()).toBe(false);
    const next = authority.bind(agent, projectId, scope)!; expect(next.valid()).toBe(true);
    rt.db.prepare('UPDATE work_items SET title = ? WHERE id = ?').run('Changed scope', scope.owner.type === 'work_item' ? scope.owner.workItemId : '');
    expect(next.valid()).toBe(false); expect(authority.bind(agent, projectId, scope)).toBeNull();
  });
  it('never treats readonly task work as external mutation authority', () => {
    const scope = task(); scope.mode = 'read_only'; rt.db.prepare("UPDATE executions SET mode='read_only'").run();
    const lease = authority.bind(agent, projectId, scope)!;
    expect(lease.context.externalOperations).toBe(false); expect(lease.valid()).toBe(true);
  });
  it('keeps chat authority alive when a follow-up user turn is queued after the running reply', () => {
    const scope = chat(), lease = authority.bind(agent, projectId, scope)!;
    const binding = scope.publish as Extract<NonNullable<PublishRunScope['publish']>, { kind: 'chat' }>;
    const followUpUserId = randomUUID(), followUpReplyId = randomUUID(), timestamp = new Date().toISOString();
    rt.db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,content,status,created_at,completed_at) VALUES (?,?,'user','person','How is it going?','done',?,?)")
      .run(followUpUserId, binding.conversationId, timestamp, timestamp);
    rt.db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,agent_id,status,provider,wait_job,created_at) VALUES (?,?,'assistant',?,?,'waiting','codex',?,?)")
      .run(followUpReplyId, binding.conversationId, agent.name, agent.id, JSON.stringify({ queued: true, humanUserMessageId: followUpUserId }), timestamp);
    expect(lease.valid()).toBe(true);
    expect(authority.bind(agent, projectId, scope)?.context.externalOperations).toBe(true);
  });
});

it('keeps explicit dispatch pins fixed before first validation and rejects unadmitted task leases', () => {
  const scope = task(); if (scope.publish?.kind !== 'task') throw new Error('test task binding');
  const row = rt.db.prepare('SELECT id FROM executions WHERE attempt_id=?').get(scope.publish.attemptId) as { id: string };
  const prepared = authority.bind(agent, projectId, { ...scope, publish: { ...scope.publish, executionId: null } })!;
  expect(prepared.valid()).toBe(false);
  const granted = authority.bind(agent, projectId, { ...scope, publish: { ...scope.publish, executionId: row.id } })!;
  rt.db.prepare('UPDATE executions SET id=? WHERE id=?').run(randomUUID(), row.id);
  expect(granted.valid()).toBe(false);
});
