import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractFoundationRouting, foundationCatalogPrompt, stackCoverage, type CoverageAgent } from '../src/catalog/foundationChat.ts';
import { attachFoundationExperts } from '../src/catalog/foundationExperts.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
// Keep all fixture databases available for recovery and review.
afterEach(async () => { for (const runtime of runtimes.splice(0)) { await runtime.chat.idle(); runtime.close(); } });
const route = (review: boolean) => '\n```orqestria-foundation\n' + JSON.stringify({ review, ...(review ? { intent: 'none' } : {}), question: review ? 'Which foundation fits this repair business, and what are its adoption limits?' : '' }) + '\n```';
const normal: ScriptFn = request => ({ answer: request.prompt.includes('YOUR DRAFT') ? 'A joint recommendation with both actual views.'
  : request.prompt.includes('FOUNDATION ROUTING REQUIRED:') ? 'A preliminary catalogue assessment.' + route(true) : 'My actual specialist view.' });
async function setup(script: ScriptFn = normal) {
  const dir = scratchDir(), backend = new ScriptedBackend({ script });
  const runtime = makeRuntime(dir, {}, { backend, foundationProtocol: 'script', builtinSkillDir: new URL('../skills', import.meta.url).pathname, skillHomeDir: join(dir, 'skills') });
  runtimes.push(runtime);
  vi.spyOn(runtime.mcp, 'forDecision').mockResolvedValue({ allow: [] });
  await runtime.skills.discover('test');
  const project = await runtime.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  const [bram, yara] = attachFoundationExperts(runtime, project.id, 'test');
  return { dir, runtime, backend, project, bram: bram!, yara: yara! };
}

describe('internal foundation routing', () => {
  it('reads a newly published foundation from the shared live directory', async () => {
    const candidate = { slug: 'new-portal', name: 'New portal', repoUrl: 'https://github.com/example/new-portal', kind: 'starter', stack: [], licenseLabel: 'MIT', summary: 'A portal', why: 'Client collaboration', limitations: [], recommendedTeam: { package: { slug: 'portal-team', version: '1.0.0' }, members: [{ name: 'Published expert', role: 'Portal expert' }] } };
    const candidates = vi.fn(async () => ({ source: 'online', stale: false, checkedAt: '2026-10-26', repositories: [candidate] }));
    const prompt = await foundationCatalogPrompt({ candidates } as never);
    expect(prompt).toContain('new-portal'); expect(prompt).toContain('Published expert'); expect(prompt).toContain('"source":"online"');
    expect(candidates).toHaveBeenCalledWith('en');
  });
  it('shares one catalog snapshot within a real expert round and refreshes the next request', async () => {
    const { runtime, project, backend } = await setup();
    const original = await runtime.repositoryDirectory.bundled('en');
    let publication = 0;
    const candidates = vi.spyOn(runtime.repositoryDirectory, 'candidates').mockImplementation(async () => ({ ...original, source: 'online', stale: false,
      repositories: [{ ...original.repositories[0]!, name: `Publication ${++publication}` }] }));
    await runtime.chat.send(project.id, { message: 'Build a customer portal.' }, 'test'); await runtime.chat.idle();
    expect(candidates).toHaveBeenCalledTimes(1);
    expect(backend.calls).toHaveLength(4);
    for (const request of backend.calls) expect(request.prompt).toContain('Publication 1');
    await runtime.chat.send(project.id, { message: 'Reconsider the starting repository for this customer portal.' }, 'test'); await runtime.chat.idle();
    expect(candidates).toHaveBeenCalledTimes(2);
    for (const request of backend.calls.slice(4)) expect(request.prompt).toContain('Publication 2');
  });
  it.each(['```orqestria-foundation', '```orqestria-foundation {bad}', '```orqestria-foundation\n{bad}', '```orqestria-foundation {bad}```'])('hides a malformed or truncated marker: %s', marker => {
    expect(extractFoundationRouting('Visible answer.\n' + marker)).toEqual({ content: 'Visible answer.', decision: null });
  });
  it('accepts one strict decision and never chooses one of conflicting blocks', () => {
    expect(extractFoundationRouting('Hello.' + route(false))).toEqual({ content: 'Hello.', decision: { review: false, question: '' } });
    expect(extractFoundationRouting('Hello.' + route(false) + route(true))).toEqual({ content: 'Hello.', decision: null });
  });
  it('supplies the same trusted Laravel React team and roles as the project preview', async () => {
    const { runtime } = await setup();
    const preview = await runtime.repositoryProjects.preview('laravel-react');
    const prompt = await foundationCatalogPrompt(runtime.repositoryDirectory);
    expect(prompt.includes(JSON.stringify({ recommendedTeam: preview.agents.map(agent => ({ name: agent.name, role: agent.role })) }).slice(1, -1))).toBe(true);
  });
  it('hides internal routing in a failed backend partial answer', async () => {
    const { runtime, project } = await setup(() => ({ ok: false, errorClass: 'unknown', answer: 'Partial answer.' + route(true) }));
    const sent = await runtime.chat.send(project.id, { message: 'Describe a repair portal.' }, 'test');
    await runtime.chat.idle();
    expect(runtime.chat.message(sent.messages[1]!.id).content).toBe('Partial answer.');
    expect(runtime.chat.message(sent.messages[1]!.id).status).toBe('failed');
  });
  it('does not run a disabled initial speaker again to synthesize the final', async () => {
    let runtime: Runtime, bramId: string;
    const fixture = await setup(request => {
      if (request.agent.name === 'Yara') runtime.agents.update(bramId, { active: false }, 'test');
      return normal(request);
    });
    runtime = fixture.runtime; bramId = fixture.bram.id;
    const sent = await runtime.chat.send(fixture.project.id, { agentId: bramId, message: 'Build a repair portal.' }, 'test');
    await runtime.chat.idle();
    expect(fixture.backend.calls.map(call => call.agent.name)).toEqual(['Bram', 'Yara']);
    expect(runtime.chat.messages(sent.conversation.id).at(-1)!.status).toBe('failed');
    expect(runtime.agents.get(bramId).active).toBe(false);
  });

  it('lets a human mention of the canonical specialist obtain the other real view without changing the conversation speaker', async () => {
    const { runtime, backend, project, bram } = await setup();
    const sent = await runtime.chat.send(project.id, { message: '@Bram, build a repair portal. Which foundation would fit?' }, 'test');
    await runtime.chat.idle();
    expect(backend.calls.map(call => call.agent.name)).toEqual(['Bram', 'Yara', 'Bram']);
    expect(runtime.chat.conversation(sent.conversation.id).agentId).toBeNull();
    expect(runtime.chat.message(sent.messages[1]!.id)).toMatchObject({ agentId: bram.id, invitedBy: 'person' });
    expect(backend.calls.every(call => call.prompt.includes('TRUSTED FOUNDATION CATALOG'))).toBe(true);
  });

  it('never turns a foundation recommendation into a task or actionable work proposals', async () => {
    const { runtime, backend, project } = await setup(request => request.prompt.includes('YOUR DRAFT') ? { answer: 'Use Kanboard.\n```orqestria-task\n{"title":"Clone and implement now","summary":"Start immediately","consult":[]}\n```\n```orqestria-work-items\n[{"title":"Install dependencies"}]\n```' } : normal(request));
    const sent = await runtime.chat.send(project.id, { message: 'Which foundation would fit a repair portal?' }, 'test');
    await runtime.chat.idle();
    const final = runtime.chat.messages(sent.conversation.id).find(message => message.round?.step === 'final')!;
    expect(final).toMatchObject({ status: 'done', content: 'Use Kanboard.', proposals: [] });
    expect(runtime.db.prepare('SELECT COUNT(*) AS n FROM chat_tasks').get()).toEqual({ n: 0 });
    expect(runtime.workItems.list(project.id)).toEqual([]);
    expect(backend.calls).toHaveLength(4);
  });

  it('offers a durable planning starter after an idle foundation discussion and a later clarification', async () => {
    const { runtime, project } = await setup();
    const sent = await runtime.chat.send(project.id, { message: 'Build a repair portal.' }, 'test');
    await runtime.chat.idle();
    const final = runtime.chat.messages(sent.conversation.id).at(-1)!;
    expect(runtime.chat.get(sent.conversation.id).nextStep).toEqual({ kind: 'plan', messageId: final.id });
    expect(runtime.chat.get(sent.conversation.id).tasks).toEqual([]);
    // Existing stored conversations need no migration or new model reply to offer the action.
    runtime.chat.recordVoice(project.id, { id: 'clarification', conversationId: sent.conversation.id, role: 'user', text: 'Use our own interface and wording.' }, 'test');
    runtime.chat.recordVoice(project.id, { id: 'acknowledged', conversationId: sent.conversation.id, role: 'assistant', text: 'The design includes the new interface requirement.' }, 'test');
    expect(runtime.chat.get(sent.conversation.id).nextStep).toEqual({ kind: 'plan', messageId: 'acknowledged' });
    expect(() => runtime.chat.planNextStep(final.id, 'test')).toThrow(expect.objectContaining({ code: 'conflict' }));
    expect(runtime.chat.get(sent.conversation.id).tasks).toEqual([]);
  });

  it('starts real planning once from the card, keeps the conversation context and waits for approval before work', async () => {
    const { dir, runtime, project, backend, bram } = await setup(request => request.prompt.includes('Now write the specification')
      ? { answer: 'The first bounded step.\n```orqestria-task-spec\n' + JSON.stringify({ title: 'Design the first repair flow', description: 'A new interface and original wording.', acceptance: ['The intake flow has an approved design'], lead: { agent: 'Bram' }, reviewers: [{ agent: 'Yara' }], subtasks: [] }) + '\n```' }
      : normal(request));
    runtime.projectLead.update(project.id, { agentId: bram.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'test');
    const sent = await runtime.chat.send(project.id, { message: 'Build a repair portal with an original interface.', autonomy: 'autonomous' }, 'test');
    await runtime.chat.idle();
    const final = runtime.chat.messages(sent.conversation.id).at(-1)!;
    expect(runtime.chat.get(sent.conversation.id).nextStep).toEqual({ kind: 'plan', messageId: final.id });
    const task = runtime.chat.planNextStep(final.id, 'test');
    expect(runtime.chat.planNextStep(final.id, 'test').id).toBe(task.id);
    await runtime.chat.idle();
    expect(runtime.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_start', autonomy: 'approval', originMessageId: final.id });
    expect(runtime.chat.get(sent.conversation.id).nextStep).toBeNull();
    expect(runtime.chat.get(sent.conversation.id).tasks).toHaveLength(1);
    expect(backend.calls.filter(call => call.prompt.includes('Now write the specification'))).toHaveLength(1);
    expect(backend.calls.at(-1)!.prompt).toContain('Build a repair portal with an original interface.');
    expect(backend.calls.every(call => call.phase === 'chat')).toBe(true);
    expect(runtime.db.prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({ n: 0 });
    // Replaying the same click after a restart returns the original task, without a new model call.
    runtime.close();
    runtimes.splice(runtimes.indexOf(runtime), 1);
    const resumedBackend = new ScriptedBackend({ script: () => { throw new Error('No new planning dispatch expected'); } });
    const resumed = makeRuntime(dir, {}, { backend: resumedBackend });
    runtimes.push(resumed);
    expect(resumed.chat.planNextStep(final.id, 'test')).toMatchObject({ id: task.id, status: 'awaiting_start', autonomy: 'approval' });
    await resumed.chat.idle();
    expect(resumedBackend.calls).toEqual([]);
    expect(resumed.chat.get(sent.conversation.id).nextStep).toBeNull();
  });

  it('carries a planning starter through without an approval stop when the person chose Autonomous', async () => {
    const { runtime, project, bram } = await setup(request => request.prompt.includes('Now write the specification')
      ? { answer: 'The first bounded step.\n```orqestria-task-spec\n' + JSON.stringify({ title: 'Design the first repair flow', description: 'A new interface and original wording.', acceptance: ['The intake flow has a design'], lead: { agent: 'Bram' }, reviewers: [{ agent: 'Yara' }], subtasks: [] }) + '\n```' }
      : normal(request));
    runtime.projectLead.update(project.id, { agentId: bram.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'test');
    const sent = await runtime.chat.send(project.id, { message: 'Build a repair portal with an original interface.', autonomy: 'autonomous' }, 'test');
    await runtime.chat.idle();
    const final = runtime.chat.messages(sent.conversation.id).at(-1)!;
    const task = runtime.chat.planNextStep(final.id, 'test', 'autonomous');
    await runtime.chat.idle();
    const stored = runtime.chat.tasks.get(task.id);
    expect(stored.autonomy).toBe('autonomous');
    expect(stored.status).not.toBe('awaiting_start');
    expect(stored.summary).toBe(m.srv_chat_next_step_summary_autonomous());
  });

  it('offers a next-step planning starter after a completed task posts its closing handoff card without overwriting the handoff task_id', async () => {
    const { runtime, project, backend } = await setup(request => request.prompt.includes('Now write the specification')
      ? { answer: 'Next slice.\n```orqestria-task-spec\n' + JSON.stringify({ title: 'Build the document list filter', description: 'Add status filter to the document list.', acceptance: ['Status filter works'], lead: { agent: 'Bram' }, reviewers: [{ agent: 'Yara' }], subtasks: [] }) + '\n```' }
      : normal(request));
    const sent = await runtime.chat.send(project.id, { message: 'Build the intake frame.' }, 'test');
    await runtime.chat.idle();
    const final = runtime.chat.messages(sent.conversation.id).at(-1)!;
    const doneTask = runtime.chat.tasks.create({
      id: 'done-task',
      conversationId: sent.conversation.id,
      projectId: project.id,
      speakerAgentId: null,
      originMessageId: final.id,
      title: 'Unify shared frame and daily views',
      summary: 'Shared tokens and closed plan panel.',
      consult: [],
      path: 'board',
      autonomy: 'approval',
      status: 'done',
      settings: runtime.chat.hubSettings(project.id),
    }, 'test');
    const handoffNote = {
      kind: 'handoff',
      title: doneTask.title,
      summary: doneTask.summary,
      done: [{ title: doneTask.title, done: true }],
      checks: { tests: 'passed', screens: 5, screensFailed: 0, reviewNotes: 0, reviewers: ['Yara'] },
      end: { state: 'merged', branch: 'main' },
      live: null,
      workItemId: null,
      gitItemId: null,
      commit: '26151f5',
      tokens: 1200,
      people: ['Bram', 'Yara'],
      open: [],
    };
    runtime.db.prepare(`
      INSERT INTO chat_messages (id, conversation_id, role, kind, author, content, status, task_id, note, created_at, completed_at)
      VALUES (?, ?, 'assistant', 'note', '', ?, 'done', ?, ?, ?, ?)
    `).run('handoff-msg', sent.conversation.id, 'Ready: Unify shared frame and daily views — merged into main.', doneTask.id, JSON.stringify(handoffNote), new Date().toISOString(), new Date().toISOString());

    expect(runtime.chat.get(sent.conversation.id).nextStep).toEqual({ kind: 'plan', messageId: 'handoff-msg' });
    const nextTask = runtime.chat.planNextStep('handoff-msg', 'test');
    await runtime.chat.idle();
    expect(nextTask.originMessageId).toBe('handoff-msg');
    expect(runtime.chat.message('handoff-msg').taskId).toBe(doneTask.id);
    expect(runtime.chat.get(sent.conversation.id).nextStep).toBeNull();
    expect(backend.calls.at(-1)!.prompt).toContain('Ready: Unify shared frame and daily views');
  });

  it('does not replace a held task with another planning starter after a follow-up discussion', async () => {
    const { runtime, project } = await setup();
    const sent = await runtime.chat.send(project.id, { message: 'Build a repair portal.' }, 'test');
    await runtime.chat.idle();
    const final = runtime.chat.messages(sent.conversation.id).at(-1)!;
    const held = runtime.chat.tasks.create({ id: 'held-task', conversationId: sent.conversation.id, projectId: project.id, speakerAgentId: null,
      originMessageId: final.id, title: 'Existing scope', summary: 'Wait for a human decision', consult: [], path: null, autonomy: 'approval',
      status: 'awaiting_unblock', settings: runtime.chat.hubSettings(project.id) }, 'test');
    runtime.chat.recordVoice(project.id, { id: 'followup-question', conversationId: sent.conversation.id, role: 'user', text: 'Explain the plan.' }, 'test');
    runtime.chat.recordVoice(project.id, { id: 'followup-answer', conversationId: sent.conversation.id, role: 'assistant', text: 'The plan is ready for your decision.' }, 'test');
    expect(runtime.chat.get(sent.conversation.id).nextStep).toBeNull();
    expect(() => runtime.chat.planNextStep('followup-answer', 'test')).toThrow(expect.objectContaining({ code: 'conflict' }));
    expect(runtime.chat.tasks.get(held.id).status).toBe('awaiting_unblock');
    expect(runtime.chat.tasks.list(sent.conversation.id)).toHaveLength(1);
  });

  it.each(['power', 'archive'] as const)('does not start planning after %s is disabled', async gate => {
    const { runtime, project } = await setup();
    const sent = await runtime.chat.send(project.id, { message: 'Build a repair portal.' }, 'test');
    await runtime.chat.idle();
    const final = runtime.chat.messages(sent.conversation.id).at(-1)!;
    if (gate === 'power') await runtime.power.set(false);
    else runtime.projects.archive(project.id, 'test');
    expect(() => runtime.chat.planNextStep(final.id, 'test')).toThrow();
    expect(runtime.chat.tasks.list(sent.conversation.id)).toEqual([]);
  });

  it('rejects a planning starter when the project owner has been disabled', async () => {
    const { runtime, project, bram } = await setup();
    runtime.projectLead.update(project.id, { agentId: bram.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'test');
    const sent = await runtime.chat.send(project.id, { message: 'Build a repair portal.' }, 'test');
    await runtime.chat.idle();
    const final = runtime.chat.messages(sent.conversation.id).at(-1)!;
    expect(runtime.chat.get(sent.conversation.id).nextStep).toEqual({ kind: 'plan', messageId: final.id });
    runtime.agents.update(bram.id, { active: false }, 'test');
    expect(() => runtime.chat.planNextStep(final.id, 'test')).toThrow(expect.objectContaining({ code: 'conflict' }));
    expect(runtime.chat.get(sent.conversation.id).tasks).toEqual([]);
  });

  it('repairs the marker once but obtains an explicit specialist view when the first speaker did not supply a qualifying draft', async () => {
    const { runtime, backend, project, bram } = await setup(request => request.prompt.includes('FOUNDATION ROUTING REPAIR:')
      ? { answer: route(true) }
      : request.prompt.includes('FOUNDATION ROUTING REQUIRED:') ? { answer: 'Hello.\n```orqestria-foundation' } : normal(request));
    const sent = await runtime.chat.send(project.id, { agentId: bram.id, message: 'Build a repair portal.' }, 'test');
    await runtime.chat.idle();
    expect(backend.calls.map(call => call.agent.name)).toEqual(['Bram', 'Bram', 'Bram', 'Yara', 'Bram']);
    expect(backend.calls[1]).toMatchObject({ webSearch: true, mcp: { allow: [] } });
    expect(runtime.chat.messages(sent.conversation.id).at(-1)!.status).toBe('done');
    expect(runtime.chat.messages(sent.conversation.id).every(message => !message.content.includes('orqestria-foundation'))).toBe(true);
  });

  it('stops after one unusable routing repair without presenting a recommendation', async () => {
    const { runtime, backend, project } = await setup(() => ({ answer: 'This is not a routing decision.' }));
    const sent = await runtime.chat.send(project.id, { message: 'Build a repair portal.' }, 'test');
    await runtime.chat.idle();
    expect(backend.calls).toHaveLength(2);
    expect(runtime.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'failed', content: '', error: expect.stringContaining('could not reliably determine') });
    expect(runtime.chat.messages(sent.conversation.id).some(message => message.round)).toBe(false);
  });

  it.each(['Hello.', 'Continue with the Laravel foundation we already accepted.'])('does not consult the pair for a semantic ordinary reply: %s', async message => {
    const { runtime, backend, project } = await setup(request => {
      request.onActivity?.('internal ' + route(false));
      return { answer: 'An ordinary answer.' + route(false) };
    });
    const activity: string[] = [];
    runtime.events.subscribeEphemeral(event => { if (event.type === 'chat.activity') activity.push(String(event.payload.text)); });
    const sent = await runtime.chat.send(project.id, { message }, 'test');
    await runtime.chat.idle();
    expect(backend.calls).toHaveLength(1);
    expect(backend.calls[0]!.webSearch).toBe(true);
    expect(runtime.mcp.forDecision).not.toHaveBeenCalled();
    expect(runtime.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'done', content: 'An ordinary answer.', round: null });
    expect(activity.length).toBeGreaterThan(0);
    expect(activity.every(text => !text.includes('orqestria-foundation'))).toBe(true);
  });

  it('uses the actual renamed profile, configured engine and skill instead of an unrelated same-name agent', async () => {
    const { runtime, backend, project, bram } = await setup();
    runtime.agents.update(bram.id, { name: 'My extension reviewer', provider: 'codex', preferredModel: 'gpt-6-sol', preferredEffort: 'high', persona: { expertise: 'Preserved custom integration expertise.' } }, 'test');
    const collision = runtime.agents.create({ name: 'Bram', role: 'Unrelated', provider: 'codex' }, 'test');
    const preserved = runtime.agents.get(bram.id);
    await runtime.chat.send(project.id, { message: 'Build a repair portal.' }, 'test');
    await runtime.chat.idle();
    const view = backend.calls.find(call => call.agent.id === bram.id)!;
    expect(view).toMatchObject({ agent: { id: bram.id, name: 'My extension reviewer' }, model: 'gpt-6-sol', effort: 'high', webSearch: true, mode: 'read_only' });
    expect(view.prompt).toContain('Preserved custom integration expertise.');
    expect(view.prompt).toContain('business-project-foundations');
    expect(backend.calls.some(call => call.agent.id === collision.id)).toBe(false);
    expect(runtime.agents.get(bram.id)).toEqual(preserved);
  });

  it.each(['global', 'project'] as const)('keeps a %s opt-out and marks the pair incomplete without a synthesis call', async scope => {
    const { runtime, backend, project, yara } = await setup();
    if (scope === 'global') runtime.agents.update(yara.id, { active: false }, 'test');
    else runtime.projects.update(project.id, { settings: { ...runtime.projects.get(project.id).settings, inactiveAgentIds: [yara.id] } }, 'test');
    const sent = await runtime.chat.send(project.id, { message: 'Build a repair portal.' }, 'test');
    await runtime.chat.idle();
    expect(backend.calls.map(call => call.agent.name)).toEqual(['Cortex', 'Bram']);
    expect(runtime.agents.listForProject(project.id).some(agent => agent.id === yara.id)).toBe(false);
    expect(runtime.chat.messages(sent.conversation.id).at(-1)).toMatchObject({ status: 'failed', error: expect.stringContaining('No joint recommendation') });
  });

  it.each(['empty', 'quota'] as const)('does not treat a specialist %s answer as a completed joint review', async failure => {
    const { runtime, backend, project, yara } = await setup(request => request.agent.name === 'Yara'
      ? failure === 'empty' ? { answer: '  ' } : { ok: false, errorClass: 'quota_exhausted' }
      : normal(request));
    runtime.agents.update(yara.id, { fallbackEngines: [], fallbackModels: [] }, 'test');
    const sent = await runtime.chat.send(project.id, { message: 'Build a repair portal.' }, 'test');
    await runtime.chat.idle();
    expect(backend.calls.filter(call => call.agent.name === 'Cortex')).toHaveLength(1);
    expect(runtime.chat.messages(sent.conversation.id).at(-1)).toMatchObject({ status: 'failed', error: expect.stringContaining('No joint recommendation') });
  });

  it('cancels both running real views and does not synthesize after Stop', async () => {
    const { runtime, backend, project } = await setup(request => request.agent.name === 'Cortex' ? normal(request)
      : new Promise(resolve => request.signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true }), { once: true })));
    const sent = await runtime.chat.send(project.id, { message: 'Build a repair portal.' }, 'test');
    await vi.waitFor(() => expect(backend.calls).toHaveLength(3));
    runtime.chat.cancel(sent.messages[1]!.id, 'test');
    await runtime.chat.idle();
    expect(backend.calls.slice(1).every(call => call.signal.aborted)).toBe(true);
    expect(runtime.chat.messages(sent.conversation.id).filter(message => message.round?.step === 'view').map(message => message.status)).toEqual(['cancelled', 'cancelled']);
    expect(runtime.chat.messages(sent.conversation.id).some(message => message.round?.step === 'final')).toBe(false);
  });

  it('preserves the routing intent through a licence wait and a restart, then obtains both actual views', async () => {
    const { dir, runtime, backend, project } = await setup();
    vi.spyOn(runtime.licence, 'allowsAgents').mockReturnValue(false);
    const sent = await runtime.chat.send(project.id, { message: 'Build a repair portal.' }, 'test');
    await runtime.chat.idle();
    expect(runtime.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'waiting', waitLicence: true });
    expect(backend.calls).toHaveLength(0);
    const stored = runtime.db.prepare('SELECT wait_job AS job FROM chat_messages WHERE id = ?').get(sent.messages[1]!.id) as { job: string };
    expect(JSON.parse(stored.job)).toMatchObject({ foundationRoute: true, licence: true });
    const home = runtime.config.home;
    runtime.close();
    runtimes.splice(runtimes.indexOf(runtime), 1);
    const resumedBackend = new ScriptedBackend({ script: normal });
    const resumed = makeRuntime(dir, { home }, { backend: resumedBackend, foundationProtocol: 'script', builtinSkillDir: new URL('../skills', import.meta.url).pathname, skillHomeDir: join(dir, 'skills') });
    runtimes.push(resumed);
    vi.spyOn(resumed.mcp, 'forDecision').mockResolvedValue({ allow: [] });
    resumed.chat.recover();
    await resumed.chat.idle();
    expect(resumedBackend.calls.map(call => call.agent.name)).toEqual(['Cortex', 'Bram', 'Yara', 'Cortex']);
    expect(resumed.chat.messages(sent.conversation.id).at(-1)!.status).toBe('done');
  });
});

// Coffee run 11 (2026-10-31): Laravel and general frontend developers on, every Vue and React expert off in the project.
const RUN_11_TEAM: CoverageAgent[] = [
  { name: 'Lara', role: 'Laravel developer, backend developer, reviewer', skills: ['laravel-conventions', 'laravel-api-inertia'], active: true },
  { name: 'Leo', role: 'Backend developer, developer', skills: ['backend-implementation'], active: true },
  { name: 'Ada', role: 'Angular developer, frontend developer, reviewer', skills: ['angular-signals'], active: true },
  { name: 'Rhea', role: 'Reactive streams developer', skills: ['reactivity-patterns'], active: true },
  { name: 'Vera', role: 'Vue developer, frontend developer, reviewer', skills: ['vue-reactivity', 'inertia-laravel-vue'], active: false },
  { name: 'Henrik', role: 'Vue and Nuxt SSR isolation engineer', skills: ['vue-nuxt-request-isolation'], active: false },
  { name: 'Elara', role: 'React and Next.js server-boundary engineer', skills: ['react-next-server-boundaries'], active: false },
];

describe('team fit of a foundation', () => {
  it("names each framework's active and inactive experts by a word of their role or skill names", () => {
    expect(stackCoverage(['PHP', 'Laravel', 'Vue', 'Inertia', 'TypeScript'], RUN_11_TEAM)).toEqual([
      { framework: 'PHP', active: [], inactive: [] },
      { framework: 'Laravel', active: ['Lara'], inactive: ['Vera'] },
      { framework: 'Vue', active: [], inactive: ['Vera', 'Henrik'] },
      { framework: 'Inertia', active: ['Lara'], inactive: ['Vera'] },
      { framework: 'TypeScript', active: [], inactive: [] },
    ]);
    // "Reactive" and "reactivity" are not React; "next.js" is matched as written, any case.
    expect(stackCoverage(['React', 'next.js'], RUN_11_TEAM)).toEqual([
      { framework: 'React', active: [], inactive: ['Elara'] },
      { framework: 'next.js', active: [], inactive: ['Elara'] },
    ]);
  });

  it('gives the speaker the coverage of every offered stack and the team-fit rule', async () => {
    const candidates = vi.fn(async () => ({ source: 'online', stale: false, checkedAt: '2026-10-31', repositories: [
      { slug: 'laravel-vue', name: 'Laravel Vue Starter Kit', repoUrl: 'https://github.com/laravel/vue-starter-kit', kind: 'starter', stack: ['Laravel', 'Vue'], licenseLabel: 'MIT', summary: '', why: '', limitations: [] },
      { slug: 'laravel-react', name: 'Laravel React Starter Kit', repoUrl: 'https://github.com/laravel/react-starter-kit', kind: 'starter', stack: ['Laravel', 'React'], licenseLabel: 'MIT', summary: '', why: '', limitations: [] },
    ] }));
    const prompt = await foundationCatalogPrompt({ candidates } as never, RUN_11_TEAM);
    expect(prompt).toContain('TEAM COVERAGE OF FOUNDATION STACKS');
    expect(prompt).toContain('laravel-vue: Laravel (active: Lara; inactive: Vera); Vue (active: none; inactive: Vera, Henrik)');
    expect(prompt).toContain('laravel-react: Laravel (active: Lara; inactive: Vera); React (active: none; inactive: Elara)');
    expect(prompt).toContain('Prefer a foundation the active team covers');
    expect(prompt).toContain('{"activate": "<inactive agent name>", "framework": "<framework>"}');
    // Without a team the catalogue is as before.
    expect(await foundationCatalogPrompt({ candidates } as never)).not.toContain('TEAM COVERAGE');
  });

  const turnOnVera = 'Use the [Laravel Vue Starter Kit](#/catalog?repository=laravel-vue). Vue has no active expert here, so turn on Vera.';
  async function teamFitRound(henrikActive: boolean) {
    const fixture = await setup(request => request.prompt.includes('YOUR DRAFT')
      ? { answer: turnOnVera + '\n```orqestria-agent\n{"activate": "Vera", "framework": "Vue"}\n```' } : normal(request));
    const bundled = await fixture.runtime.repositoryDirectory.bundled('en');
    vi.spyOn(fixture.runtime.repositoryDirectory, 'candidates').mockResolvedValue(bundled);
    const agents = fixture.runtime.agents;
    agents.create({ name: 'Lara', role: 'Laravel developer, backend developer, reviewer', provider: 'codex' }, 'test');
    const vera = agents.create({ name: 'Vera', role: 'Vue developer, frontend developer, reviewer', provider: 'codex' }, 'test');
    const henrik = agents.create({ name: 'Henrik', role: 'Vue and Nuxt SSR isolation engineer', provider: 'codex' }, 'test');
    agents.deactivateInProject(fixture.project.id, vera.id, 'test');
    if (!henrikActive) agents.deactivateInProject(fixture.project.id, henrik.id, 'test');
    const sent = await fixture.runtime.chat.send(fixture.project.id, { message: 'Build a booking app for my salon.' }, 'test');
    await fixture.runtime.chat.idle();
    const final = fixture.runtime.chat.messages(sent.conversation.id).find(message => message.round?.step === 'final')!;
    return { ...fixture, vera, final };
  }

  it("shows the speaker every offered stack's team coverage and carries its proposal to turn on the inactive expert", async () => {
    const { runtime, backend, project, vera, final } = await teamFitRound(false);
    expect(backend.calls).toHaveLength(4);
    for (const call of backend.calls) {
      expect(call.prompt).toContain('TEAM COVERAGE OF FOUNDATION STACKS');
      expect(call.prompt).toMatch(/laravel-vue: .*Laravel \(active: Lara; inactive: none\); Vue \(active: none; inactive: Henrik, Vera\)/);
      expect(call.prompt).toContain('TEAM FIT:');
    }
    expect(backend.calls[3]!.prompt).toContain('the TEAM FIT block is the exception');
    expect(final).toMatchObject({ status: 'done', content: turnOnVera, proposals: [] });
    expect(final.agentProposal).toMatchObject({ kind: 'agent', name: 'Vera', role: 'Vue developer, frontend developer, reviewer', activate: { agentId: vera.id, framework: 'Vue' }, agentId: null, dismissed: false });
    expect(runtime.agents.listForProject(project.id).some(agent => agent.id === vera.id)).toBe(false);

    const accepted = runtime.chat.activateProposedAgent(final.id, 'test');
    expect(accepted.agent.id).toBe(vera.id);
    expect(accepted.message.agentProposal).toMatchObject({ agentId: vera.id, dismissed: false });
    expect(runtime.agents.listForProject(project.id).some(agent => agent.id === vera.id)).toBe(true);
    expect(runtime.events.readAfter({ projectId: project.id }).map(event => event.type)).toContain('chat.agent_proposal_activated');
    // A second click changes nothing.
    expect(runtime.chat.activateProposedAgent(final.id, 'test').message.agentProposal!.agentId).toBe(vera.id);
    expect(runtime.chat.tasks.list(final.conversationId)).toEqual([]);
  });

  it('proposes no agent when an active expert already covers the framework', async () => {
    const { backend, final } = await teamFitRound(true);
    expect(backend.calls[0]!.prompt).toMatch(/laravel-vue: .*Vue \(active: Henrik; inactive: Vera\)/);
    expect(final).toMatchObject({ status: 'done', content: turnOnVera, agentProposal: null });
  });
});
