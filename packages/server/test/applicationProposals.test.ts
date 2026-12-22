import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentRunScope } from '../src/mcp.ts';
import type { Runtime } from '../src/runtime.ts';
import { proposeSettings } from '../src/workflow/settingsProposal.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(async () => { for (const rt of runtimes.splice(0)) { rt.chat.stop(); rt.orchestrator.stop(); await rt.chat.idle(); await rt.orchestrator.waitForIdle(); rt.close(); } });
async function setup(deps: Parameters<typeof makeRuntime>[2] = {}) {
  const dir = scratchDir(), rt = makeRuntime(dir, {}, deps); runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'human');
  const agent = rt.agents.create({ name: 'Primary', role: 'Database reviewer', provider: 'codex' }, 'human');
  rt.applicationAgent.listening(12345);
  const reply = (options: { invited?: boolean; source?: boolean } = {}) => {
    const conversationId = randomUUID(), messageId = randomUUID(), userMessageId = randomUUID(), stamp = new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations (id,project_id,agent_id,title,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(conversationId, project.id, agent.id, 'Proposal', 'human', stamp, stamp);
    rt.db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,content,status,created_at) VALUES (?,?,'user','human','Please propose a teammate','done',?)").run(userMessageId, conversationId, stamp);
    rt.db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,agent_id,provider,status,created_at,invited_by) VALUES (?,?,'assistant','Primary',?,'codex','running',?,?)").run(messageId, conversationId, agent.id, stamp, options.invited ? agent.id : null);
    rt.events.append({ projectId: project.id, type: 'chat.message_posted', actor: 'human', payload: { conversationId, messageId, userMessageId, agentId: agent.id } });
    const scope: AgentRunScope = { mode: 'read_only', owner: { type: 'chat_reply', conversationId, messageId }, publish: { kind: 'chat', conversationId, messageId, ...(options.source === false ? {} : { userMessageId }), signal: new AbortController().signal } };
    const access = rt.applicationAgent.runAccess(agent, project.id, project.repoPath, scope)!;
    const call = async (name: string, args: object) => {
      const response = await rt.applicationAgent.handle(access.codex.env!.ORQESTRIA_APPLICATION_RUN_TOKEN!, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      return response!.result as { isError?: boolean; structuredContent?: any; content: Array<{ text: string }> };
    };
    return { messageId, conversationId, userMessageId, call };
  };
  return { rt, project, agent, reply };
}
const draft = { operation: 'create', agent: { name: 'Data Steward', role: 'Database reliability', provider: 'codex', preferredModel: null, preferredEffort: null, roleKinds: ['reviewer'], persona: { expertise: 'Data integrity' } }, skills: [], mcp: [] };
const propose = async (reply: ReturnType<Awaited<ReturnType<typeof setup>>['reply']>, input: object = draft) => {
  const result = await reply.call('propose_project_agent', input);
  expect(result.isError, result.content[0]?.text).toBeUndefined();
  return result;
};

describe('structured owner proposals', () => {
  it('persists a proposal without creating an agent, survives finish and creates once on owner approval', async () => {
    const { rt, reply } = await setup(), r = reply();
    await propose(r);
    expect(rt.agents.list()).toHaveLength(1);
    expect(rt.chat.message(r.messageId).agentProposal).toMatchObject({ name: 'Data Steward', agentId: null });
    (rt.chat as any).finish(r.messageId, { status: 'done', content: 'Please review.', agentProposal: null }, 'agent');
    expect(rt.chat.message(r.messageId).agentProposal).toMatchObject({ name: 'Data Steward' });
    const hash = rt.chat.message(r.messageId).agentProposal!.approvalHash!;
    const first = await rt.chat.applyAgentProposal(r.messageId, 'human', hash);
    expect((await rt.chat.applyAgentProposal(r.messageId, 'human', hash)).agent.id).toBe(first.agent.id);
    expect(rt.agents.list()).toHaveLength(2);
  });
  it('rejects direct owner proposals from an invited guest even with a valid human source', async () => {
    const { rt, reply } = await setup(), r = reply({ invited: true });
    expect((await r.call('propose_project_agent', draft)).isError).toBe(true);
    expect(rt.chat.message(r.messageId).agentProposal).toBeNull();
  });
  it('refuses legacy approval of mixed ticket and Board changes before any effect', async () => {
    const { rt, project, reply } = await setup(), r = reply();
    proposeSettings(rt.db, r.messageId, { board: { before: { reviewColumn: false }, changes: { reviewColumn: true } } });
    proposeSettings(rt.db, r.messageId, { errorTicket: { ticketId: 'unknown', before: 'open', after: 'ignored', expectedFingerprint: 'a'.repeat(64), reason: 'duplicate' } } as any);
    expect(() => rt.chat.applySettingsProposal(r.messageId, 'human')).toThrow();
    expect(rt.boardSettings.get(project.id).options.reviewColumn).toBe(false);
    expect(rt.chat.message(r.messageId).settingsProposal?.applied).toBe(false);
  });
});

async function createdTarget(s: Awaited<ReturnType<typeof setup>>) {
  const r = s.reply(); await propose(r);
  return (await s.rt.chat.applyAgentProposal(r.messageId, 'human', s.rt.chat.message(r.messageId).agentProposal!.approvalHash!)).agent;
}
async function ticket(s: Awaited<ReturnType<typeof setup>>) {
  s.rt.errorTracking.configure(s.project.id, { mode: 'monitor' }, 'human');
  const report = { v: 1, kind: 'server', level: 'error', type: 'DataError', message: 'Integrity constraint violation', frames: [], environment: 'local', release: null, at: new Date().toISOString() };
  await s.rt.errorTracking.reportLine(s.project.id, `orqestria-error ${JSON.stringify(report)}`);
  return s.rt.errorTracking.ticketsWithStatus(s.project.id)[0]!;
}
const acknowledgement = (p: any) => ({ errorTicket: { ticketId: p.ticketId, status: p.after, expectedFingerprint: p.expectedFingerprint } });

describe('agent proposal ownership and exact updates', () => {
  it('allows a newly proposal-created exclusive agent to be updated, keeps unrelated fields and applies once', async () => {
    const s = await setup(), target = await createdTarget(s), r = s.reply();
    const before = s.rt.agents.get(target.id);
    await propose(r, { operation: 'update', agentId: target.id, patch: { name: 'Integrity Reviewer', persona: { expertise: 'Transactions' } } });
    expect(s.rt.agents.get(target.id)).toEqual(before);
    const p = s.rt.chat.message(r.messageId).agentProposal!;
    expect(p.update).toMatchObject({ agentId: target.id, before: { agent: { name: 'Data Steward' } }, after: { agent: { name: 'Integrity Reviewer' } } });
    expect(() => s.rt.chat.createAgentFromProposal(r.messageId, { agent: draft.agent as any, skills: [] }, 'human')).toThrow();
    const result = await s.rt.chat.applyAgentProposal(r.messageId, 'human', s.rt.chat.message(r.messageId).agentProposal!.approvalHash!);
    expect(result.agent).toMatchObject({ ...before, name: 'Integrity Reviewer', persona: { expertise: 'Transactions' }, updatedAt: expect.any(String) });
    await s.rt.chat.applyAgentProposal(r.messageId, 'human', s.rt.chat.message(r.messageId).agentProposal!.approvalHash!);
    expect(s.rt.db.prepare("SELECT 1 FROM events WHERE type='chat.agent_proposal_updated'").all()).toHaveLength(1);
    (s.rt.chat as any).finish(r.messageId, { status: 'done', agentProposal: null }, 'agent');
    expect(s.rt.chat.get(r.conversationId).messages.find(m => m.id === r.messageId)?.agentProposal?.agentId).toBe(target.id);
    expect(s.rt.chat.dismissAgentProposal(r.messageId, 'human').agentProposal?.dismissed).toBe(false);
  });
  it.each(['unowned', 'shared', 'previously-activated', 'foreign-provenance', 'disabled', 'project-disabled', 'system'] as const)('refuses %s targets without any changes', async reason => {
    const s = await setup();
    const other = await s.rt.projects.register({ repoPath: await makeRepo(scratchDir()), name: 'Other' }, 'human');
    let target = await createdTarget(s);
    if (reason === 'unowned') target = s.agent;
    if (reason === 'shared') s.rt.agents.activateInProject(other.id, [target.id], 'human');
    if (reason === 'previously-activated') { s.rt.agents.activateInProject(other.id, [target.id], 'human'); s.rt.agents.deactivateInProject(other.id, target.id, 'human'); }
    if (reason === 'foreign-provenance') { target = s.rt.agents.create({ ...draft.agent as any, name: 'Foreign' }, 'human'); s.rt.agents.keepToProject(target.id, s.project.id, 'human'); s.rt.events.append({ projectId: other.id, type: 'chat.agent_proposal_created', actor: 'human', payload: { agentId: target.id } }); }
    if (reason === 'disabled') s.rt.agents.update(target.id, { active: false }, 'human');
    if (reason === 'project-disabled') s.rt.agents.deactivateInProject(s.project.id, target.id, 'human');
    if (reason === 'system') s.rt.db.prepare("UPDATE agents SET system='cortex' WHERE id=?").run(target.id);
    const before = s.rt.agents.get(target.id), r = s.reply();
    expect((await r.call('propose_project_agent', { operation: 'update', agentId: target.id, patch: { role: 'Changed' } })).isError).toBe(true);
    expect(s.rt.agents.get(target.id)).toEqual(before);
  });
  it.each(['identity', 'disabled', 'activation', 'assignment'] as const)('revalidates stale %s state at owner apply', async changed => {
    const s = await setup(), target = await createdTarget(s), r = s.reply();
    await propose(r, { operation: 'update', agentId: target.id, patch: { role: 'Changed' } });
    if (changed === 'identity') s.rt.agents.update(target.id, { name: 'Owner edit' }, 'human');
    if (changed === 'disabled') s.rt.agents.deactivateInProject(s.project.id, target.id, 'human');
    if (changed === 'activation') { const other = await s.rt.projects.register({ repoPath: await makeRepo(scratchDir()) }, 'human'); s.rt.agents.activateInProject(other.id, [target.id], 'human'); }
    if (changed === 'assignment') { const skill = s.rt.skills.create({ name: 'Audit', description: 'Check data', body: 'Inspect constraints' }, 'human'); s.rt.skills.assign({ agentId: target.id, skillId: skill.id, mode: 'dynamic' }, 'human'); }
    await expect(s.rt.chat.applyAgentProposal(r.messageId, 'human', s.rt.chat.message(r.messageId).agentProposal!.approvalHash!)).rejects.toThrow();
    expect(s.rt.agents.get(target.id).role).toBe('Database reliability');
    expect(s.rt.chat.message(r.messageId).agentProposal?.agentId).toBeNull();
  });
  it.each([
    { ...draft, projectId: 'spoof' }, { ...draft, actor: 'human' }, { ...draft, source: { kind: 'human' } },
    { ...draft, agent: { ...draft.agent, active: true } }, { ...draft, agent: { ...draft.agent, provider: 'invented' } },
    { ...draft, agent: { ...draft.agent, preferredModel: 'invented-model', modelSelection: 'auto' } },
    { ...draft, agent: { ...draft.agent, preferredModel: 'invented-model' } },
    { ...draft, agent: { ...draft.agent, preferredEffort: 'invented-effort' } },
    { ...draft, agent: { ...draft.agent, roleKinds: ['invented'] } },
    { ...draft, skills: [{ skillId: 'foreign-or-missing', mode: 'mandatory' }] },
    { ...draft, mcp: [{ serverName: 'invented', instruction: 'read' }] },
  ])('refuses spoofed fields and invalid selections %#', async input => {
    const s = await setup(), r = s.reply();
    expect((await r.call('propose_project_agent', input)).isError).toBe(true);
    expect(s.rt.chat.message(r.messageId).agentProposal).toBeNull();
  });
  it('preserves dismissed cards through finish and refuses their apply or replacement', async () => {
    const s = await setup(), r = s.reply(); await propose(r);
    s.rt.chat.dismissAgentProposal(r.messageId, 'human');
    expect((await r.call('propose_project_agent', { ...draft, agent: { ...draft.agent, name: 'Replacement' } })).isError).toBe(true);
    expect(() => s.rt.chat.createAgentFromProposal(r.messageId, { agent: draft.agent as any, skills: [] }, 'human')).toThrow();
    await expect(s.rt.chat.applyAgentProposal(r.messageId, 'human', s.rt.chat.message(r.messageId).agentProposal!.approvalHash!)).rejects.toThrow();
    (s.rt.chat as any).finish(r.messageId, { status: 'done', agentProposal: null }, 'agent');
    expect(s.rt.chat.message(r.messageId).agentProposal).toMatchObject({ dismissed: true, name: 'Data Steward' });
  });
  it('revokes a valid source after it changes, and denies an unverified human source', async () => {
    const s = await setup(), r = s.reply();
    s.rt.db.prepare("UPDATE chat_messages SET content='changed' WHERE id=?").run(r.userMessageId);
    await expect(r.call('propose_project_agent', draft)).rejects.toMatchObject({ code: 'unauthorized' });
    expect((await s.reply({ source: false }).call('propose_project_agent', draft)).isError).toBe(true);
  });
});

describe('ticket proposals use native fingerprints and exact approval', () => {
  it('persists before/after/reason and atomically applies a mixed proposal only after exact acknowledgement', async () => {
    const s = await setup(), t = await ticket(s), r = s.reply();
    const result = await r.call('propose_error_ticket_status', { ticketId: t.id, status: 'ignored', reason: 'Duplicate incident' });
    expect(result.isError, result.content[0]?.text).toBeUndefined();
    const part = s.rt.chat.message(r.messageId).settingsProposal!.errorTicket!;
    expect(part).toEqual({ ticketId: t.id, before: 'open', after: 'ignored', expectedFingerprint: t.statusFingerprint, reason: 'Duplicate incident' });
    proposeSettings(s.rt.db, r.messageId, { board: { before: { reviewColumn: false }, changes: { reviewColumn: true } } });
    expect(() => s.rt.chat.applySettingsProposal(r.messageId, 'human')).toThrow();
    expect(() => s.rt.chat.applySettingsProposal(r.messageId, 'human', { errorTicket: { ...acknowledgement(part).errorTicket, status: 'resolved' } })).toThrow();
    expect(s.rt.errorTracking.ticket(s.project.id, t.id)?.status).toBe('open');
    expect(s.rt.boardSettings.get(s.project.id).options.reviewColumn).toBe(false);
    s.rt.chat.applySettingsProposal(r.messageId, 'human', acknowledgement(part));
    s.rt.chat.applySettingsProposal(r.messageId, 'human', acknowledgement(part));
    expect(s.rt.errorTracking.ticket(s.project.id, t.id)?.status).toBe('ignored');
    expect(s.rt.boardSettings.get(s.project.id).options.reviewColumn).toBe(true);
    expect(s.rt.db.prepare("SELECT actor FROM events WHERE type='errors.ticket_status'").all()).toEqual([{ actor: 'human' }]);
    expect((await r.call('propose_error_ticket_status', { ticketId: t.id, status: 'open', reason: 'Replace' })).isError).toBe(true);
    (s.rt.chat as any).finish(r.messageId, { status: 'done' }, 'agent');
    expect(s.rt.chat.message(r.messageId).settingsProposal?.applied).toBe(true);
  });
  it.each(['status', 'count', 'linked-state'] as const)('refuses stale ticket %s before applying any mixed part', async changed => {
    const s = await setup(), t = await ticket(s), r = s.reply();
    expect((await r.call('propose_error_ticket_status', { ticketId: t.id, status: 'ignored', reason: 'Duplicate' })).isError).toBeUndefined();
    proposeSettings(s.rt.db, r.messageId, { board: { before: { reviewColumn: false }, changes: { reviewColumn: true } } });
    const part = s.rt.chat.message(r.messageId).settingsProposal!.errorTicket!;
    if (changed === 'status') s.rt.errorTracking.setStatus(s.project.id, t.id, 'resolved', 'human');
    if (changed === 'count') s.rt.db.prepare('UPDATE error_tickets SET event_count=event_count+1 WHERE id=?').run(t.id);
    if (changed === 'linked-state') { const work = s.rt.workItems.create({ projectId: s.project.id, title: 'Investigate', type: 'bug' }, 'human'); s.rt.db.prepare('UPDATE error_tickets SET work_item_id=? WHERE id=?').run(work.id, t.id); }
    expect(() => s.rt.chat.applySettingsProposal(r.messageId, 'human', acknowledgement(part))).toThrow();
    expect(s.rt.boardSettings.get(s.project.id).options.reviewColumn).toBe(false);
    expect(s.rt.chat.message(r.messageId).settingsProposal?.applied).toBe(false);
  });
  it('refuses effective reopen of a ticket resolved by a completed linked task', async () => {
    const s = await setup(), t = await ticket(s), r = s.reply();
    const work = s.rt.workItems.create({ projectId: s.project.id, title: 'Investigate', type: 'bug' }, 'human');
    s.rt.db.prepare("UPDATE work_items SET state='done' WHERE id=?").run(work.id);
    s.rt.db.prepare('UPDATE error_tickets SET work_item_id=? WHERE id=?').run(work.id, t.id);
    expect(s.rt.errorTracking.ticket(s.project.id, t.id)?.status).toBe('resolved');
    expect((await r.call('propose_error_ticket_status', { ticketId: t.id, status: 'open', reason: 'Again' })).isError).toBe(true);
    expect(s.rt.chat.message(r.messageId).settingsProposal).toBeNull();
  });
  it('keeps dismissed ticket proposals terminal and denies foreign ticket and invited speaker', async () => {
    const s = await setup(), t = await ticket(s), r = s.reply();
    expect((await s.reply({ invited: true }).call('propose_error_ticket_status', { ticketId: t.id, status: 'ignored', reason: 'No' })).isError).toBe(true);
    expect((await r.call('propose_error_ticket_status', { ticketId: randomUUID(), status: 'ignored', reason: 'Foreign' })).isError).toBe(true);
    await r.call('propose_error_ticket_status', { ticketId: t.id, status: 'ignored', reason: 'No' });
    const part = s.rt.chat.message(r.messageId).settingsProposal!.errorTicket!;
    s.rt.chat.dismissSettingsProposal(r.messageId, 'human');
    expect(() => s.rt.chat.applySettingsProposal(r.messageId, 'human', acknowledgement(part))).toThrow();
    expect((await r.call('propose_error_ticket_status', { ticketId: t.id, status: 'resolved', reason: 'Replace' })).isError).toBe(true);
    (s.rt.chat as any).finish(r.messageId, { status: 'done' }, 'agent');
    expect(s.rt.chat.message(r.messageId).settingsProposal?.dismissed).toBe(true);
  });
});

it('does not admit a task-step or round reply as an owner proposal source', async () => {
  const s = await setup(), r = s.reply();
  s.rt.db.prepare("UPDATE chat_messages SET round=? WHERE id=?").run(JSON.stringify({ step: 'final', of: 'draft' }), r.messageId);
  expect((await r.call('propose_project_agent', draft)).isError).toBe(true);
  expect(s.rt.chat.message(r.messageId).agentProposal).toBeNull();
});

it('rejects an unknown stored settings part or malformed ticket before any owner effects', async () => {
  const s = await setup(), r = s.reply();
  for (const extra of [{ unrecognizedOperation: { active: true } }, { errorTicket: { ticketId: 'missing', before: 'open', after: 'invented', expectedFingerprint: 'a'.repeat(64), reason: 'bad' } }]) {
    s.rt.db.prepare('UPDATE chat_messages SET proposals=? WHERE id=?').run(JSON.stringify([{ kind: 'settings', applied: false, dismissed: false, board: { before: { reviewColumn: false }, changes: { reviewColumn: true } }, ...extra }]), r.messageId);
    expect(() => s.rt.chat.applySettingsProposal(r.messageId, 'human')).toThrow();
    expect(s.rt.boardSettings.get(s.project.id).options.reviewColumn).toBe(false);
  }
});

it('validates trusted skills and MCP choices again at owner apply and applies exact replacement assignments', async () => {
  const s = await setup(), target = await createdTarget(s);
  const first = s.rt.skills.create({ name: 'Existing audit', description: 'Before', body: 'Inspect rows' }, 'human');
  const second = s.rt.skills.create({ name: 'New audit', description: 'After', body: 'Inspect constraints' }, 'human');
  s.rt.skills.assign({ agentId: target.id, skillId: first.id, mode: 'dynamic' }, 'human');
  const r = s.reply();
  await propose(r, { operation: 'update', agentId: target.id, patch: {}, skills: [{ skillId: second.id, mode: 'mandatory' }], mcp: [] });
  s.rt.skills.setTrust(second.id, 'untrusted', 'human');
  await expect(s.rt.chat.applyAgentProposal(r.messageId, 'human', s.rt.chat.message(r.messageId).agentProposal!.approvalHash!)).rejects.toThrow();
  expect(s.rt.skills.assignments({ agentId: target.id }).map(a => a.skillId)).toEqual([first.id]);
  s.rt.skills.setTrust(second.id, 'trusted', 'human');
  await s.rt.chat.applyAgentProposal(r.messageId, 'human', s.rt.chat.message(r.messageId).agentProposal!.approvalHash!);
  expect(s.rt.skills.assignments({ agentId: target.id }).map(a => [a.skillId, a.mode, a.projectId])).toEqual([[second.id, 'mandatory', s.project.id]]);
});

it('revalidates an explicit manual model and logged-in provider at owner approval', async () => {
  const s = await setup(), r = s.reply();
  const catalog = await s.rt.providers.models('codex');
  const model = catalog.models[0]!;
  await propose(r, { ...draft, agent: { ...draft.agent, preferredModel: model } });
  const models = vi.spyOn(s.rt.providers, 'models').mockResolvedValue({ ...catalog, models: [], options: [] });
  await expect(s.rt.chat.applyAgentProposal(r.messageId, 'human', s.rt.chat.message(r.messageId).agentProposal!.approvalHash!)).rejects.toThrow();
  models.mockRestore();
  const health = await s.rt.providers.get();
  const get = vi.spyOn(s.rt.providers, 'get').mockResolvedValue(health.map(p => ({ ...p, installed: false })));
  await expect(s.rt.chat.applyAgentProposal(r.messageId, 'human', s.rt.chat.message(r.messageId).agentProposal!.approvalHash!)).rejects.toThrow();
  get.mockRestore();
  const result = await s.rt.chat.applyAgentProposal(r.messageId, 'human', s.rt.chat.message(r.messageId).agentProposal!.approvalHash!);
  expect(result.agent).toMatchObject({ modelSelection: 'manual', preferredModel: model });
});

it('rechecks source authority after awaited model validation', async () => {
  const s = await setup(), r = s.reply();
  const catalog = await s.rt.providers.models('codex');
  const models = vi.spyOn(s.rt.providers, 'models').mockImplementation(async () => {
    s.rt.db.prepare("UPDATE chat_messages SET content='Edited during validation' WHERE id=?").run(r.userMessageId);
    return catalog;
  });
  await expect(r.call('propose_project_agent', { ...draft, agent: { ...draft.agent, preferredModel: catalog.models[0] } })).rejects.toMatchObject({ code: 'unauthorized' });
  expect(s.rt.chat.message(r.messageId).agentProposal).toBeNull();
  models.mockRestore();
});

it('revalidates exact native MCP choices at owner approval and updates their instructions', async () => {
  let servers = [{ name: 'database', kind: 'own' as const, transport: 'stdio' as const, host: null, status: 'on' as const }];
  const s = await setup({ mcpList: async adapter => ({ provider: adapter.id, servers: adapter.id === 'codex' ? servers : [], skipped: 0, checkedAt: new Date().toISOString() }) });
  await s.rt.mcp.refresh(s.project.id, 'codex', 'human');
  const r = s.reply();
  await propose(r, { ...draft, mcp: [{ serverName: 'database', instruction: 'Inspect constraints' }] });
  servers = [];
  await s.rt.mcp.refresh(s.project.id, 'codex', 'human');
  await expect(s.rt.chat.applyAgentProposal(r.messageId, 'human', s.rt.chat.message(r.messageId).agentProposal!.approvalHash!)).rejects.toThrow();
  expect(s.rt.agents.list()).toHaveLength(1);
  servers = [{ name: 'database', kind: 'own', transport: 'stdio', host: null, status: 'on' }];
  await s.rt.mcp.refresh(s.project.id, 'codex', 'human');
  const target = (await s.rt.chat.applyAgentProposal(r.messageId, 'human', s.rt.chat.message(r.messageId).agentProposal!.approvalHash!)).agent;
  const update = s.reply();
  await propose(update, { operation: 'update', agentId: target.id, patch: {}, mcp: [{ serverName: 'database', instruction: 'Read schema metadata only' }] });
  await s.rt.chat.applyAgentProposal(update.messageId, 'human', s.rt.chat.message(update.messageId).agentProposal!.approvalHash!);
  expect(s.rt.mcp.assignments(s.project.id)).toEqual([expect.objectContaining({ agentId: target.id, instruction: 'Read schema metadata only' })]);
});

it('records host-derived model-selection effects when an owner changes an adaptive agent to an explicit model', async () => {
  const s = await setup(), target = await createdTarget(s), r = s.reply();
  s.rt.agents.update(target.id, { modelSelection: 'auto' }, 'human');
  const catalog = await s.rt.providers.models('codex');
  await propose(r, { operation: 'update', agentId: target.id, patch: { preferredModel: catalog.models[0] } });
  expect(s.rt.chat.message(r.messageId).agentProposal?.update).toMatchObject({ modelSelection: { before: 'auto', after: 'manual' } });
  expect((await s.rt.chat.applyAgentProposal(r.messageId, 'human', s.rt.chat.message(r.messageId).agentProposal!.approvalHash!)).agent.modelSelection).toBe('manual');
});

it('uses the registry provider/default rules for the displayed and applied effort and model-selection effects', async () => {
  const s = await setup(), target = await createdTarget(s), r = s.reply();
  const catalog = await s.rt.providers.models('codex');
  s.rt.agents.update(target.id, { preferredModel: catalog.models[0], preferredEffort: 'high', modelSelection: 'auto' }, 'human');
  await propose(r, { operation: 'update', agentId: target.id, patch: { provider: 'claude-code', preferredModel: null } });
  const proposal = s.rt.chat.message(r.messageId).agentProposal!;
  expect(proposal).toMatchObject({ preferredEffort: null, update: { after: { agent: { provider: 'claude-code', preferredModel: null, preferredEffort: null } }, modelSelection: { before: 'auto', after: 'auto' } } });
  expect((await s.rt.chat.applyAgentProposal(r.messageId, 'human', s.rt.chat.message(r.messageId).agentProposal!.approvalHash!)).agent).toMatchObject({ provider: 'claude-code', preferredModel: null, preferredEffort: null, modelSelection: 'auto' });
});

describe('explicit skill denials survive proposal edits', () => {
  it('retains an existing deny when replacing selected skills with an empty list, including fallback availability', async () => {
    const s = await setup(), target = await createdTarget(s), r = s.reply();
    const skill = s.rt.skills.create({ name: 'Data export', description: 'Export rows', body: 'Export audited records', projectId: s.project.id }, 'human');
    const denied = s.rt.skills.assign({ skillId: skill.id, agentId: target.id, mode: 'disabled' }, 'human');
    const scope = { projectId: s.project.id, agentId: target.id, phase: 'implementation' };
    expect(s.rt.skills.listAvailableSkills(scope).skills.map(k => k.id)).not.toContain(skill.id);
    await propose(r, { operation: 'update', agentId: target.id, patch: {}, skills: [] });
    await s.rt.chat.applyAgentProposal(r.messageId, 'human', s.rt.chat.message(r.messageId).agentProposal!.approvalHash!);
    expect(s.rt.skills.assignments({ agentId: target.id })).toContainEqual(denied);
    expect(s.rt.skills.listAvailableSkills(scope).skills.map(k => k.id)).not.toContain(skill.id);
  });

  it.each(['agent-global', 'agent-project', 'all-project', 'phase'] as const)('refuses selection of a skill explicitly denied by %s scope', async scope => {
    const s = await setup(), target = await createdTarget(s), r = s.reply();
    const skill = s.rt.skills.create({ name: 'Data export', description: 'Export rows', body: 'Export audited records', projectId: s.project.id }, 'human');
    const denied = s.rt.skills.assign({ skillId: skill.id, agentId: scope === 'all-project' ? null : target.id, projectId: scope === 'agent-global' ? null : s.project.id, phase: scope === 'phase' ? 'review' : null, mode: 'disabled' }, 'human');
    const access = { projectId: s.project.id, agentId: target.id, phase: scope === 'phase' ? 'review' : 'implementation' };
    expect(s.rt.skills.listAvailableSkills(access).skills.map(k => k.id)).not.toContain(skill.id);
    expect((await r.call('propose_project_agent', { operation: 'update', agentId: target.id, patch: {}, skills: [{ skillId: skill.id, mode: 'mandatory' }] })).isError).toBe(true);
    expect(s.rt.skills.listAvailableSkills(access).skills.map(k => k.id)).not.toContain(skill.id);
    expect(s.rt.chat.message(r.messageId).agentProposal).toBeNull();
    expect(s.rt.skills.assignments({ skillId: skill.id })).toContainEqual(denied);
  });

  it.each(['agent', 'project'] as const)('keeps %s denied-rule changes in the freshness fingerprint even though denies are not editable selections', async scope => {
    const s = await setup(), target = await createdTarget(s), r = s.reply();
    const skill = s.rt.skills.create({ name: 'Data export', description: 'Export rows', body: 'Export audited records', projectId: s.project.id }, 'human');
    const rule = { skillId: skill.id, agentId: scope === 'agent' ? target.id : null, projectId: scope === 'project' ? s.project.id : null };
    s.rt.skills.assign({ ...rule, mode: 'disabled' }, 'human');
    await propose(r, { operation: 'update', agentId: target.id, patch: { role: 'New role' }, skills: [] });
    s.rt.skills.assign({ ...rule, mode: 'dynamic' }, 'human');
    await expect(s.rt.chat.applyAgentProposal(r.messageId, 'human', s.rt.chat.message(r.messageId).agentProposal!.approvalHash!)).rejects.toMatchObject({ code: 'version_conflict' });
    expect(s.rt.agents.get(target.id).role).toBe('Database reliability');
  });

  it('rechecks a newly introduced project-wide deny at owner apply before changing any assignments', async () => {
    const s = await setup(), target = await createdTarget(s), r = s.reply();
    const skill = s.rt.skills.create({ name: 'Data export', description: 'Export rows', body: 'Export audited records', projectId: s.project.id }, 'human');
    await propose(r, { operation: 'update', agentId: target.id, patch: { role: 'New role' }, skills: [{ skillId: skill.id, mode: 'mandatory' }] });
    const denied = s.rt.skills.assign({ skillId: skill.id, projectId: s.project.id, mode: 'disabled' }, 'human');
    await expect(s.rt.chat.applyAgentProposal(r.messageId, 'human', s.rt.chat.message(r.messageId).agentProposal!.approvalHash!)).rejects.toThrow();
    expect(s.rt.agents.get(target.id).role).toBe('Database reliability');
    expect(s.rt.skills.assignments({ skillId: skill.id })).toEqual([denied]);
  });
});

it.each(['project', 'phase'] as const)('preserves unchanged assignments masked by a %s deny when skills is omitted', async scope => {
  const s = await setup(), target = await createdTarget(s), r = s.reply();
  const skill = s.rt.skills.create({ name: 'Data export', description: 'Export rows', body: 'Export audited records', projectId: s.project.id }, 'human');
  s.rt.skills.assign({ skillId: skill.id, agentId: target.id, mode: 'dynamic' }, 'human');
  s.rt.skills.assign({ skillId: skill.id, projectId: s.project.id, phase: scope === 'phase' ? 'review' : null, mode: 'disabled' }, 'human');
  const rules = s.rt.skills.assignments({ skillId: skill.id });
  const access = { projectId: s.project.id, agentId: target.id, phase: 'review' };
  expect(s.rt.skills.listAvailableSkills(access).skills.map(k => k.id)).not.toContain(skill.id);
  await propose(r, { operation: 'update', agentId: target.id, patch: { name: 'Renamed steward', persona: { expertise: 'Auditing' } } });
  const result = await s.rt.chat.applyAgentProposal(r.messageId, 'human', s.rt.chat.message(r.messageId).agentProposal!.approvalHash!);
  expect(result.agent).toMatchObject({ name: 'Renamed steward', persona: { expertise: 'Auditing' } });
  expect(s.rt.skills.assignments({ skillId: skill.id })).toEqual(rules);
  expect(s.rt.skills.listAvailableSkills(access).skills.map(k => k.id)).not.toContain(skill.id);
});

describe('displayed agent approval acknowledgement', () => {
  it.each(['create', 'update'] as const)('rejects a displayed %s card after replacement and accepts only the exact replacement', async operation => {
    const s = await setup({ mcpList: async adapter => ({ provider: adapter.id, servers: [{ name: 'database', kind: 'own', transport: 'stdio', host: null, status: 'on' }], skipped: 0, checkedAt: new Date().toISOString() }) });
    const target = operation === 'update' ? await createdTarget(s) : null, r = s.reply();
    await s.rt.mcp.refresh(s.project.id, 'codex', 'human');
    const skill = s.rt.skills.create({ name: 'Integrity audit', description: 'Review constraints', body: 'Check data integrity' }, 'human');
    const choices = { skills: [{ skillId: skill.id, mode: 'mandatory' }], mcp: [{ serverName: 'database', instruction: 'Inspect constraints' }] };
    const input = (name: string) => target ? { operation, agentId: target.id, patch: { name }, ...choices } : { ...draft, agent: { ...draft.agent, name }, ...choices };
    await propose(r, input('Card A'));
    const a = s.rt.chat.message(r.messageId).agentProposal!;
    await propose(r, input('Card B'));
    const b = s.rt.chat.message(r.messageId).agentProposal!;
    const agents = s.rt.agents.list(), skills = s.rt.skills.assignments(), mcp = s.rt.mcp.assignments(s.project.id);
    await expect(s.rt.chat.applyAgentProposal(r.messageId, 'human', a.approvalHash!)).rejects.toMatchObject({ code: 'version_conflict' });
    expect(s.rt.agents.list()).toEqual(agents);
    expect(s.rt.skills.assignments()).toEqual(skills);
    expect(s.rt.mcp.assignments(s.project.id)).toEqual(mcp);
    const [applied, duplicate] = await Promise.all([s.rt.chat.applyAgentProposal(r.messageId, 'human', b.approvalHash!), s.rt.chat.applyAgentProposal(r.messageId, 'human', b.approvalHash!)]);
    expect(duplicate.agent.id).toBe(applied.agent.id);
    expect(s.rt.skills.assignments({ agentId: applied.agent.id })).toHaveLength(1);
    expect(s.rt.mcp.assignments(s.project.id).filter(row => row.agentId === applied.agent.id)).toHaveLength(1);
    expect(applied.agent.name).toBe('Card B');
    expect((await s.rt.chat.applyAgentProposal(r.messageId, 'human', b.approvalHash!)).agent.id).toBe(applied.agent.id);
    await expect(s.rt.chat.applyAgentProposal(r.messageId, 'human', a.approvalHash!)).rejects.toMatchObject({ code: 'version_conflict' });
  });
  it('rejects missing acknowledgement and a legacy-route bypass for a structured create', async () => {
    const s = await setup(), r = s.reply(); await propose(r);
    await expect((s.rt.chat.applyAgentProposal as any)(r.messageId, 'human')).rejects.toMatchObject({ code: 'version_conflict' });
    expect(() => s.rt.chat.createAgentFromProposal(r.messageId, { agent: draft.agent as any, skills: [] }, 'human')).toThrow();
    expect(s.rt.agents.list()).toHaveLength(1);
  });
});

it.each(['create', 'update'] as const)('rejects %s approval when the card changes during awaited validation', async operation => {
  const s = await setup(), target = operation === 'update' ? await createdTarget(s) : null, r = s.reply();
  const catalog = await s.rt.providers.models('codex');
  const input = (name: string) => target ? { operation, agentId: target.id, patch: { name, preferredModel: catalog.models[0] } } : { ...draft, agent: { ...draft.agent, name, preferredModel: catalog.models[0] } };
  await propose(r, input('Awaited A'));
  const a = s.rt.chat.message(r.messageId).agentProposal!;
  const before = s.rt.agents.list();
  const original = s.rt.providers.models.bind(s.rt.providers);
  const models = vi.spyOn(s.rt.providers, 'models').mockImplementationOnce(async () => {
    models.mockImplementation(original);
    await propose(r, input('Awaited B'));
    return catalog;
  });
  await expect(s.rt.chat.applyAgentProposal(r.messageId, 'human', a.approvalHash!)).rejects.toMatchObject({ code: 'version_conflict' });
  expect(s.rt.agents.list()).toEqual(before);
  expect(s.rt.chat.message(r.messageId).agentProposal).toMatchObject({ name: 'Awaited B', agentId: null });
  models.mockRestore();
  const b = s.rt.chat.message(r.messageId).agentProposal!;
  expect((await s.rt.chat.applyAgentProposal(r.messageId, 'human', b.approvalHash!)).agent.name).toBe('Awaited B');
});

it('binds approval to its reply and recomputes all stored reviewed fields before effects', async () => {
  const s = await setup(), r = s.reply(), other = s.reply();
  await propose(r); await propose(other);
  const a = s.rt.chat.message(r.messageId).agentProposal!;
  const b = s.rt.chat.message(other.messageId).agentProposal!;
  expect(a.approvalHash).not.toBe(b.approvalHash);
  await expect(s.rt.chat.applyAgentProposal(other.messageId, 'human', a.approvalHash!)).rejects.toMatchObject({ code: 'version_conflict' });
  const mutations = [
    { ...a, name: 'Changed display' },
    { ...a, structured: { ...a.structured!, agent: { ...a.structured!.agent, name: 'Changed effect' } } },
    { ...a, structured: { ...a.structured!, skills: [{ skillId: 'different', mode: 'dynamic' }] } },
    { ...a, structured: { ...a.structured!, mcp: [{ serverName: 'different', instruction: 'Changed' }] } },
    { ...a, approvalHash: undefined },
  ];
  for (const altered of mutations) {
    s.rt.db.prepare('UPDATE chat_messages SET proposals=? WHERE id=?').run(JSON.stringify([altered]), r.messageId);
    await expect(s.rt.chat.applyAgentProposal(r.messageId, 'human', a.approvalHash!)).rejects.toMatchObject({ code: 'version_conflict' });
    expect(s.rt.agents.list()).toHaveLength(1);
  }
});

it('binds update approval to its exact target, patch, before state and host-derived model selection', async () => {
  const s = await setup(), target = await createdTarget(s), r = s.reply();
  const catalog = await s.rt.providers.models('codex');
  await propose(r, { operation: 'update', agentId: target.id, patch: { preferredModel: catalog.models[0] } });
  const a = s.rt.chat.message(r.messageId).agentProposal!, update = a.update!;
  for (const altered of [
    { ...update, agentId: s.agent.id }, { ...update, expectedHash: 'changed' },
    { ...update, patch: { ...update.patch, name: 'Unreviewed' } },
    { ...update, before: { ...update.before, agent: { ...update.before.agent, name: 'Unreviewed before' } } },
    { ...update, modelSelection: { before: 'auto', after: 'auto' } },
  ]) {
    s.rt.db.prepare('UPDATE chat_messages SET proposals=? WHERE id=?').run(JSON.stringify([{ ...a, update: altered }]), r.messageId);
    await expect(s.rt.chat.applyAgentProposal(r.messageId, 'human', a.approvalHash!)).rejects.toMatchObject({ code: 'version_conflict' });
    expect(s.rt.agents.get(target.id).preferredModel).toBeNull();
  }
});
