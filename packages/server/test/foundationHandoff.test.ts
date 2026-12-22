import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { extractFoundationRouting } from '../src/catalog/foundationChat.ts';
import { attachFoundationExperts } from '../src/catalog/foundationExperts.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';
import { withRequestLocale } from '../src/locale.ts';
const runtimes: Runtime[] = [];
afterEach(async () => { for (const runtime of runtimes.splice(0)) { await runtime.chat.idle(); runtime.close(); } });
async function fixture(intent: 'plan' | 'implement', activation = false, blockingQuestion?: string, split = false, blockingField?: string) {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script: request => ({ answer: request.prompt.includes('Now write the specification')
    ? 'A concrete plan.\n```orqestria-task-spec\n' + JSON.stringify({...(blockingQuestion ? {blockingQuestion} : {}), ...(blockingField ? {blockingField} : {}), title: 'Build repair intake', description: 'Implement the supplied specification.', acceptance: ['Customers can book a repair'], lead: {agent: 'Bram'}, reviewers: [{agent: 'Yara'}], subtasks: split ? [
      { title: 'Customer records', description: 'Store customers before accepting a booking.', acceptance: ['A customer can be selected'], lead: {agent: 'Bram'}, reviewers: [{agent: 'Yara'}], dependsOn: [] },
      { title: 'Repair booking', description: 'Book a repair for an existing customer.', acceptance: ['Customers can book a repair'], lead: {agent: 'Elara'}, reviewers: [{agent: 'Yara'}], dependsOn: [0] },
    ] : []}) + '\n```'
    : request.prompt.includes('YOUR DRAFT') ? 'Joint recommendation.' + (activation ? '\n```orqestria-agent\n{"activate":"Elara","framework":"React"}\n```' : '')
    : request.prompt.includes('FOUNDATION ROUTING REQUIRED:') ? 'Preliminary assessment.\n```orqestria-foundation\n' + JSON.stringify({review: true, question: 'Evaluate the repair portal.', intent}) + '\n```'
    : `${request.agent.name}: Actual specialist view.` }) });
  const runtime = makeRuntime(dir, {}, {backend, foundationProtocol: 'script', builtinSkillDir: new URL('../skills', import.meta.url).pathname, skillHomeDir: join(dir, 'skills')});
  runtimes.push(runtime);
  vi.spyOn(runtime.mcp, 'forDecision').mockResolvedValue({allow: []});
  await runtime.skills.discover('test');
  const project = await runtime.projects.register({repoPath: await makeRepo(dir)}, 'test');
  const [bram] = attachFoundationExperts(runtime, project.id, 'test');
  runtime.projectLead.update(project.id, {agentId: bram!.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0}, 'test');
  const elara = runtime.agents.create({name: 'Elara', role: 'React developer', provider: 'codex'}, 'test');
  runtime.agents.deactivateInProject(project.id, elara.id, 'test');
  return {dir, runtime, backend, project, elara};
}
it('records a planning task after assessment, waits for its expert, and resumes only that task after activation', async () => {
  const {runtime, project, backend} = await fixture('implement', true);
  vi.spyOn(runtime.orchestrator, 'startOrQueue').mockResolvedValue({} as never);
  const sent = await runtime.chat.send(project.id, {message: 'Implement this detailed repair portal specification: booking, customer records and staff dashboard.', autonomy: 'autonomous'}, 'test');
  await runtime.chat.idle();
  const final = runtime.chat.messages(sent.conversation.id).find(message => message.round?.step === 'final')!;
  const tasks = runtime.chat.tasks.list(sent.conversation.id);
  expect(tasks).toHaveLength(1);
  expect(tasks[0]).toMatchObject({status: 'awaiting_unblock', autonomy: 'autonomous', question: {why: expect.stringContaining('Elara')}});
  expect(backend.calls.filter(call => call.prompt.includes('Now write the specification'))).toHaveLength(0);
  expect(runtime.chat.unblock(tasks[0]!.id, 'retry', 'test').status).toBe('awaiting_unblock');
  runtime.chat.activateProposedAgent(final.id, 'test');
  await runtime.chat.idle();
  expect(runtime.chat.tasks.list(sent.conversation.id)).toHaveLength(1);
  expect(backend.calls.filter(call => call.prompt.includes('Now write the specification'))).toHaveLength(1);
  const prompt = backend.calls.find(call => call.prompt.includes('Now write the specification'))!.prompt;
  expect(prompt).toContain('customer records and staff dashboard');
  expect(prompt).toContain('Actual specialist view.');
  expect(runtime.chat.tasks.get(tasks[0]!.id).status).not.toBe('awaiting_unblock');
  expect(runtime.orchestrator.startOrQueue).toHaveBeenCalled();
  runtime.chat.activateProposedAgent(final.id, 'test');
  await runtime.chat.idle();
  expect(backend.calls.filter(call => call.prompt.includes('Now write the specification'))).toHaveLength(1);
});
it('a plan request remains approval-only even with an autonomous project lead', async () => {
  const {runtime, project} = await fixture('plan');
  const sent = await runtime.chat.send(project.id, {message: 'Only plan the repair portal; do not implement.', autonomy: 'autonomous'}, 'test');
  await runtime.chat.idle();
  expect(runtime.chat.tasks.list(sent.conversation.id)).toEqual([expect.objectContaining({status: 'awaiting_start', autonomy: 'approval'})]);
  expect(runtime.db.prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({n: 0});
});
it('hands both specialist views and the full brief back to Orion and creates dependent tasks with acceptance criteria', async () => {
  const {runtime, project, backend} = await fixture('plan', true, undefined, true);
  const orion = runtime.agents.create({name: 'Orion', role: 'Project planner', provider: 'codex'}, 'test');
  const policy = runtime.projectLead.get(project.id).policy;
  runtime.projectLead.update(project.id, {...policy, agentId: orion.id, expectedRevision: policy.revision}, 'test');
  const sent = await runtime.chat.send(project.id, {message: 'Plan this detailed specification: customer records, repair booking and a staff dashboard. Use original UI and wording; do not implement yet.', autonomy: 'autonomous'}, 'test');
  await runtime.chat.idle();
  const final = runtime.chat.messages(sent.conversation.id).find(message => message.round?.step === 'final')!;
  const task = runtime.chat.tasks.list(sent.conversation.id)[0]!;
  expect(task).toMatchObject({speakerAgentId: orion.id, status: 'awaiting_unblock', question: {waitingForAgentId: expect.any(String)}});
  runtime.chat.activateProposedAgent(final.id, 'test');
  await runtime.chat.idle();
  const planned = runtime.chat.tasks.get(task.id);
  expect(planned).toMatchObject({speakerAgentId: orion.id, status: 'awaiting_start', autonomy: 'approval'});
  const request = backend.calls.find(call => call.prompt.includes('Now write the specification'))!;
  expect(request.agent.name).toBe('Orion');
  expect(request.prompt).toContain('customer records, repair booking and a staff dashboard');
  expect(request.prompt).toContain('Bram: Actual specialist view.');
  expect(request.prompt).toContain('Yara: Actual specialist view.');
  const items = planned.workItemIds.map(id => runtime.workItems.get(id));
  expect(items.map(item => item.title)).toEqual(['Build repair intake', 'Customer records', 'Repair booking']);
  expect(items[1]!.acceptance).toEqual(['A customer can be selected']);
  expect(items[2]!.acceptance).toEqual(['Customers can book a repair']);
  expect(runtime.workItems.dependencies(items[2]!.id).map(item => item.id)).toEqual([items[1]!.id]);
  expect(runtime.db.prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({n: 0});
});

it('does not revive a stopped handoff when its specialist is activated', async () => {
  const {runtime, project} = await fixture('implement', true);
  const sent = await runtime.chat.send(project.id, {message: 'Implement the repair portal.', autonomy: 'autonomous'}, 'test');
  await runtime.chat.idle();
  const final = runtime.chat.messages(sent.conversation.id).find(message => message.round?.step === 'final')!;
  const task = runtime.chat.tasks.list(sent.conversation.id)[0]!;
  runtime.chat.unblock(task.id, 'stop', 'test');
  runtime.chat.activateProposedAgent(final.id, 'test');
  await runtime.chat.idle();
  expect(runtime.chat.tasks.get(task.id).status).toBe('cancelled');
  expect(runtime.chat.tasks.list(sent.conversation.id)).toHaveLength(1);
  expect(runtime.workItems.list(project.id)).toEqual([]);
});

it('activating a teammate alone creates no planning task or executable work', async () => {
  const {runtime, project, elara, backend} = await fixture('implement', true);
  runtime.agents.activateInProject(project.id, [elara.id], 'test');
  await runtime.chat.idle();
  expect(runtime.db.prepare('SELECT COUNT(*) AS n FROM chat_tasks').get()).toEqual({n: 0});
  expect(runtime.workItems.list(project.id)).toEqual([]);
  expect(backend.calls).toEqual([]);
});
it('keeps the expert wait through restart and resumes when activated outside the proposal card', async () => {
  const {dir, runtime, project, elara} = await fixture('plan', true);
  const sent = await runtime.chat.send(project.id, {message: 'Plan the detailed portal specification.'}, 'test');
  await runtime.chat.idle();
  const task = runtime.chat.tasks.list(sent.conversation.id)[0]!;
  expect(task).toMatchObject({status: 'awaiting_unblock', question: {waitingForAgentId: elara.id}});
  const home = runtime.config.home;
  runtime.close(); runtimes.splice(runtimes.indexOf(runtime), 1);
  const backend = new ScriptedBackend({script: () => ({answer: 'Plan.\n```orqestria-task-spec\n' + JSON.stringify({title: 'Portal plan', description: 'The implementation plan.', acceptance: ['Booking is specified'], lead: {agent: 'Bram'}, reviewers: [{agent: 'Yara'}], subtasks: []}) + '\n```'})});
  const resumed = makeRuntime(dir, {home}, {backend}); runtimes.push(resumed);
  resumed.chat.recover(); await resumed.chat.idle();
  expect(backend.calls).toHaveLength(0);
  resumed.agents.activateInProject(project.id, [elara.id], 'test');
  await resumed.chat.supervise();
  await resumed.chat.idle();
  expect(resumed.chat.tasks.get(task.id)).toMatchObject({status: 'awaiting_start', autonomy: 'approval'});
  expect(backend.calls).toHaveLength(1);
});
it('recovers a completed assessment whose task handoff was interrupted, exactly once', async () => {
  const {dir, runtime, project} = await fixture('plan');
  // Simulate shutdown at the durable final-reply boundary, before the handoff is recorded.
  vi.spyOn(runtime.chat as never as {foundationHandoff: () => void}, 'foundationHandoff').mockImplementation(() => {});
  const sent = await withRequestLocale('hu', () => runtime.chat.send(project.id, {message: 'Tervezd meg a portál részletes specifikációját.'}, 'test'));
  await runtime.chat.idle();
  expect(runtime.chat.tasks.list(sent.conversation.id)).toHaveLength(0);
  const home = runtime.config.home;
  runtime.close(); runtimes.splice(runtimes.indexOf(runtime), 1);
  const backend = new ScriptedBackend({script: () => ({answer: 'Plan.\n```orqestria-task-spec\n' + JSON.stringify({title: 'Portal plan', description: 'The implementation plan.', acceptance: ['Booking is specified'], lead: {agent: 'Bram'}, reviewers: [{agent: 'Yara'}], subtasks: []}) + '\n```'})});
  const resumed = makeRuntime(dir, {home}, {backend}); runtimes.push(resumed);
  resumed.chat.recover(); await resumed.chat.idle();
  expect(resumed.chat.tasks.list(sent.conversation.id)).toEqual([expect.objectContaining({status: 'awaiting_start', settings: expect.objectContaining({locale: 'hu'})})]);
  resumed.chat.recover(); await resumed.chat.idle();
  expect(backend.calls).toHaveLength(1);
});

it('does not silently accept a new review without its mandate classification', () => {
  expect(extractFoundationRouting('Assessment.\n```orqestria-foundation\n{"review":true,"question":"Assess this portal"}\n```').decision).toBeNull();
});

it('a genuine missing decision asks a concrete question even under autonomous implementation authority', async () => {
  const {runtime, project} = await fixture('implement', false, 'Should customers authenticate using your existing SSO or a new login?', false, 'asked');
  const sent = await runtime.chat.send(project.id, {message: 'Implement the portal, but ask me which authentication system to use.', autonomy: 'autonomous'}, 'test');
  await runtime.chat.idle();
  expect(runtime.chat.tasks.list(sent.conversation.id)).toEqual([expect.objectContaining({status: 'awaiting_start', question: expect.objectContaining({reason: 'Should customers authenticate using your existing SSO or a new login?'})})]);
  expect(runtime.db.prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({n: 0});
});

it('a planning question that names no business field does not hold an Autonomous start: the agents settle it', async () => {
  const question = 'Which date picker should the booking form use?';
  const {runtime, project} = await fixture('implement', false, question);
  vi.spyOn(runtime.orchestrator, 'startOrQueue').mockResolvedValue({} as never);
  const sent = await runtime.chat.send(project.id, {message: 'Implement the repair portal.', autonomy: 'autonomous'}, 'test');
  await runtime.chat.idle();
  const task = runtime.chat.tasks.list(sent.conversation.id)[0]!;
  expect(task.status).not.toBe('awaiting_start');
  expect(runtime.orchestrator.startOrQueue).toHaveBeenCalled();
  expect(runtime.workItems.get(task.workItemIds[0]!).description).toContain(question);
  const notes = runtime.chat.messages(sent.conversation.id).flatMap(message => message.note ? [message.note] : []);
  expect(notes).toContainEqual(expect.objectContaining({kind: 'settled_by_agents', question}));
});
it('a planning question in a business field still holds an Autonomous start', async () => {
  const {runtime, project} = await fixture('implement', false, 'Which paid map service should the portal use?', false, 'money');
  const sent = await runtime.chat.send(project.id, {message: 'Implement the repair portal.', autonomy: 'autonomous'}, 'test');
  await runtime.chat.idle();
  expect(runtime.chat.tasks.list(sent.conversation.id)).toEqual([expect.objectContaining({status: 'awaiting_start', question: expect.objectContaining({reason: 'Which paid map service should the portal use?'})})]);
});
