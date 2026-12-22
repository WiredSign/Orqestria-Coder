import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { makeRuntime, scratchDir } from './helpers.ts';
import { ScriptedBackend, type ExecutionRequest, type ExecutionResult } from '../src/execution/backend.ts';
import { ProjectIntakeVoice } from '../src/projectIntakeVoice.ts';
import { REPORT_PREFIX } from '../src/errorTracking.ts';

it('prepares in an isolated read-only run, then creates a real project once with its agreed brief', async () => {
  const dir = scratchDir(), requests: ExecutionRequest[] = [];
  const rt = makeRuntime(dir, {}, { setup: { home: dir }, backend: { name: 'scripted', run: async request => {
    requests.push(request);
    return { ok: true, exitCode: 0, cancelled: false, timedOut: false, answer: JSON.stringify({ reply: 'Ready to review.', options: [], proposal: { name: 'Bakery', description: 'A catalogue for the bakery.', templateId: null } }), quota: [], log: '', durationMs: 1 };
  } } });
  try {
    const s = rt.projectIntake.start('owner');
    expect(rt.projects.list()).toEqual([]);
    await rt.projectIntake.send(s.id, 'owner', { id: 'text-turn', message: 'Bakery catalogue', locale: 'en' });
    expect(requests[0]).toMatchObject({ mode: 'read_only', webSearch: true, phase: 'chat' });
    expect(requests[0]?.mcp).toMatchObject({ claude: { definitions: {} }, allow: [] });
    expect(rt.projects.list()).toEqual([]);
    const input = { mode: 'new' as const, name: 'My bakery', location: join(dir, 'Projects'), description: 'Edited agreed brief', projectLead: { agentId: null, autonomy: 'approval' as const, instructions: '' } };
    const result = await rt.projectIntake.finalize(s.id, 'owner', input);
    expect(await rt.projectIntake.finalize(s.id, 'owner', input)).toEqual(result);
    expect(rt.projects.list()).toHaveLength(1);
    const project = rt.projects.get(result.projectId);
    expect(existsSync(join(project.repoPath, '.git'))).toBe(true);
    expect(readFileSync(join(project.repoPath, 'README.md'), 'utf8')).toContain('Edited agreed brief');
    expect(rt.projectIntake.get(s.id, 'owner').state).toBe('created');
  } finally { rt.close(); /* Keep the fixture database and project: no data deletion. */ }
});

it('voice records complete turns into the same intake and cannot create a project', async () => {
  const dir = scratchDir();
  const rt = makeRuntime(dir, {}, { backend: { name: 'scripted', run: async () => ({ ok: true, exitCode: 0, cancelled: false, timedOut: false, answer: JSON.stringify({ reply: 'Which customers?', options: ['Local'], proposal: null }), quota: [], log: '', durationMs: 1 }) } });
  try {
    const s = rt.projectIntake.start('owner');
    const voice = new ProjectIntakeVoice(rt.projectIntake, s.id, 'owner', 'en');
    voice.record('speech', 'user', 'A catalogue'); voice.record('speech', 'user', 'A catalogue'); voice.close();
    await expect.poll(() => rt.projectIntake.get(s.id, 'owner').messages.length).toBe(2);
    expect(rt.projectIntake.get(s.id, 'owner').messages[0]?.text).toBe('A catalogue');
    expect(rt.projects.list()).toEqual([]);
    expect(voice.poll().join('')).toContain('Which customers?');
  } finally { rt.close(); }
});

it('serves the authenticated intake endpoints and rejects creation before a proposal', async () => {
  const { createHttpServer } = await import('../src/http.ts');
  const { loadOrCreateToken } = await import('../src/auth.ts');
  const dir = scratchDir();
  const rt = makeRuntime(dir, {}, { backend: { name: 'scripted', run: async () => ({ ok: true, exitCode: 0, cancelled: false, timedOut: false, answer: JSON.stringify({ reply: 'Ready', options: [], proposal: { name: 'Bakery', description: 'A catalogue', templateId: null } }), quota: [], log: '', durationMs: 1 }) } });
  const token = loadOrCreateToken(rt.config.tokenPath);
  const server = createHttpServer(rt, { token, allowedOrigins: [] });
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address() as import('node:net').AddressInfo;
    const base = `http://127.0.0.1:${address.port}/api/project-intakes`;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    expect((await fetch(base, { method: 'POST' })).status).toBe(401);
    const started = await fetch(base, { method: 'POST', headers }); expect(started.status).toBe(201);
    const session = await started.json() as { id: string };
    const path = `${base}/${session.id}`;
    const blocked = await fetch(`${path}/create`, { method: 'POST', headers, body: JSON.stringify({ project: { mode: 'new', name: 'Bakery', location: dir } }) });
    expect(blocked.ok).toBe(false); expect(rt.projects.list()).toEqual([]);
    const sent = await fetch(`${path}/messages`, { method: 'POST', headers, body: JSON.stringify({ id: 'http-turn', message: 'A catalogue', locale: 'en' }) });
    expect(sent.status).toBe(200);
    const loaded = await fetch(path, { headers });
    expect(await loaded.json()).toMatchObject({ proposal: { name: 'Bakery' }, state: 'discussing' });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve())); rt.close();
  }
});

it('saves operational choices and leaves the first version in the Hub, waiting for the person to start it', async () => {
  const { intakePlanSchema } = await import('../src/projectIntakePlan.ts');
  const dir = scratchDir();
  const plan = intakePlanSchema.parse({ mission: 'Help customers order', success: ['Customers can complete an order'], initialTasks: [{ title: 'Build catalogue', description: 'List products', acceptance: ['Products are visible'] }] });
  const rt = makeRuntime(dir, {}, { setup: { home: dir }, backend: { name: 'scripted', run: async () => ({ ok: true, exitCode: 0, cancelled: false, timedOut: false, answer: JSON.stringify({ reply: 'Ready', options: [], plan, proposal: { name: 'Bakery', description: 'A catalogue', templateId: null } }), quota: [], log: '', durationMs: 1 }) } });
  try {
    const s = rt.projectIntake.start('owner');
    await rt.projectIntake.send(s.id, 'owner', { id: 'turn', message: 'Bakery', locale: 'en' });
    const input = { mode: 'new' as const, name: 'Bakery', location: join(dir, 'Projects'), projectLead: { agentId: null, autonomy: 'approval' as const, instructions: '' }, launch: { createTask: true, startTask: false, operations: { target: 'local' as const, debugging: 'investigate' as const, security: 'off' as const } } };
    const result = await rt.projectIntake.finalize(s.id, 'owner', input);
    expect(await rt.projectIntake.finalize(s.id, 'owner', input)).toEqual(result);
    // The lead's planning decides what goes on the board, so nothing is there yet, and nothing runs before the person starts it.
    expect(rt.workItems.list(result.projectId)).toHaveLength(0);
    const tasks = rt.chat.tasks.listProject(result.projectId);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ conversationId: result.conversationId, status: 'choosing' });
    const opening = rt.chat.messages(result.conversationId!)[0]!;
    expect(opening).toMatchObject({ role: 'user' });
    expect(opening.content).toContain('Build catalogue');
    expect(rt.projects.get(result.projectId).settings.intakePlan).toMatchObject({ plan: { operations: input.launch.operations }, conversationId: result.conversationId, launchRequested: false });
  } finally { rt.close(); }
});

// The example was a designer left out of a web app; the rule is "the plan's team plans the first version with the lead", whatever the field.
it.each([true, false])('hands the agreed first version to the Hub in the lead\'s name, with the plan\'s team asked for planning views (started: %s)', async (start) => {
  const { intakePlanSchema } = await import('../src/projectIntakePlan.ts');
  const { intakeStartup } = await import('../src/projectIntakeStartup.ts');
  const dir = scratchDir(), held: Array<{ request: ExecutionRequest; resolve: (result: Partial<ExecutionResult>) => void }> = [];
  const rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend: new ScriptedBackend({ script: request => new Promise(resolve => { held.push({ request, resolve }); }) }) });
  try {
    vi.spyOn(rt.mcp, 'forDecision').mockResolvedValue({ disable: [] });
    const { project } = await rt.setup.createProject({ mode: 'new', name: 'Contract archive', location: join(dir, 'Projects') }, 'owner');
    const lead = rt.agents.create({ name: 'Vera', role: 'Legal operations lead', provider: 'codex' }, 'owner');
    const editor = rt.agents.create({ name: 'Tomas', role: 'Terminology editor', provider: 'codex' }, 'owner');
    const archivist = rt.agents.create({ name: 'Ilka', role: 'Records archivist', provider: 'codex' }, 'owner');
    rt.projectLead.update(project.id, { agentId: lead.id, autonomy: 'autonomous', instructions: '', expectedRevision: rt.projectLead.get(project.id).policy.revision }, 'owner');
    const initialize = intakeStartup({ db: rt.db, errorTracking: rt.errorTracking, projects: rt.projects, agents: rt.agents, startTask: (...args) => rt.chat.startIntakeTask(...args) });
    const plan = intakePlanSchema.parse({ mission: 'Keep every signed contract findable by clause', success: ['A clerk finds a clause by its term in one search'],
      leader: { agentId: lead.id, reason: 'Runs the office', instructions: '' },
      team: [{ agentId: lead.id, responsibility: 'Priorities' }, { agentId: editor.id, responsibility: 'Clause terms' }, { agentId: archivist.id, responsibility: 'Retention rules' }] });
    const session = { id: 'intake', actor: 'owner', messages: [], proposal: null, state: 'discussing' as const, locale: 'en' as const, plan };
    const input = { mode: 'new' as const, name: 'Contract archive', location: dir, description: 'Agreed brief for the archive', launch: { createTask: true, startTask: start } };
    const conversationId = await initialize(project.id, session, input, 'owner');
    expect(await initialize(project.id, session, input, 'owner')).toBe(conversationId);
    const tasks = rt.chat.tasks.listProject(project.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ conversationId, speakerAgentId: lead.id, title: 'Implement the agreed first version', consult: ['Tomas', 'Ilka'] });
    // The specification decides the shape of the work (one task, or a foundation per area and its parts): nothing is on the board before it.
    expect(rt.workItems.list(project.id)).toHaveLength(0);
    const opening = rt.chat.messages(conversationId!)[0]!;
    expect(opening).toMatchObject({ role: 'user' });
    for (const text of ['Agreed brief for the archive', 'Keep every signed contract findable by clause', 'A clerk finds a clause by its term in one search', 'Clause terms']) expect(opening.content).toContain(text);
    if (start) {
      // Planning begins at once, with the first teammate's view, at the lead's own level.
      expect(tasks[0]).toMatchObject({ autonomy: 'autonomous' });
      await vi.waitFor(() => expect(held).toHaveLength(1));
      expect(held[0]!.request.agent.id).toBe(editor.id);
      expect(held[0]!.request.prompt).toContain('asks for your view');
    } else {
      // Not started: it waits on "how should I carry it through?", also under a lead who would start by itself.
      expect(tasks[0]).toMatchObject({ status: 'choosing' });
      await rt.chat.idle();
      expect(held).toHaveLength(0);
    }
  } finally {
    rt.chat.stop(); rt.orchestrator.stop(); held.forEach(call => call.resolve({ ok: false, cancelled: true }));
    await rt.chat.idle(); await rt.orchestrator.waitForIdle(); rt.close();
  }
});

it('keeps removed default agents inactive in the created project before startup', async () => {
  const { intakePlanSchema } = await import('../src/projectIntakePlan.ts');
  const { intakeStartup } = await import('../src/projectIntakeStartup.ts');
  const dir = scratchDir(), rt = makeRuntime(dir);
  try {
    const { project } = await rt.setup.createProject({ mode: 'new', name: 'Team', location: join(dir, 'Projects') }, 'owner');
    const agent = rt.agents.list()[0]!;
    rt.agents.activateInProject(project.id, [agent.id], 'owner');
    const startTask = vi.fn(() => ({ conversationId: 'unused' }));
    const initialize = intakeStartup({ db: rt.db, errorTracking: rt.errorTracking, projects: rt.projects, agents: rt.agents, startTask });
    await initialize(project.id, { id:'removed-team', actor:'owner', messages:[], proposal:null, state:'discussing', excludedAgentIds:[agent.id], plan:intakePlanSchema.parse({}) }, {mode:'new',name:'Team',location:dir}, 'owner');
    expect(rt.projects.get(project.id).settings.inactiveAgentIds).toContain(agent.id);
    expect(startTask).not.toHaveBeenCalled();
  } finally { rt.close(); }
});

// Confirmed local operational choices must reach their existing service; a model plan alone cannot activate them.
it.each([
  ['fix', true, 'auto_fix'],
  ['investigate', true, 'auto_investigate'],
  ['off', false, 'auto_investigate'],
] as const)('applies the confirmed local %s policy once before startup, only to the new project', async (debugging, enabled, mode) => {
  const { intakePlanSchema } = await import('../src/projectIntakePlan.ts');
  const dir = scratchDir();
  const plan = intakePlanSchema.parse({ mission: 'Schedule laboratory equipment', operations: { target: 'production', debugging: 'fix', security: 'fix' } });
  const rt = makeRuntime(dir, {}, { setup: { home: dir }, backend: { name: 'scripted', run: async () => ({ ok: true, exitCode: 0, cancelled: false, timedOut: false, answer: JSON.stringify({ reply: 'Ready', options: [], plan, proposal: { name: 'Laboratory', description: 'Equipment reservations', templateId: null } }), quota: [], log: '', durationMs: 1 }) } });
  try {
    const other = (await rt.setup.createProject({ mode: 'new', name: 'Existing project', location: join(dir, 'Projects') }, 'owner')).project;
    rt.errorTracking.configure(other.id, { enabled: false, environments: ['production'] }, 'owner');
    const before = rt.errorTracking.settings(other.id);
    const start = vi.spyOn(rt.chat, 'startIntakeTask').mockImplementation(projectId => {
      expect(rt.errorTracking.settings(projectId)).toMatchObject({ enabled, mode, environments: ['local'] });
      return { conversationId: 'first-version', taskId: 'first-version-task' };
    });
    const session = rt.projectIntake.start('owner');
    await rt.projectIntake.send(session.id, 'owner', { id: 'choice', message: 'Equipment reservations', locale: 'en' });
    const input = { mode: 'new' as const, name: 'Laboratory', location: join(dir, 'Projects'), launch: { createTask: true, startTask: true, operations: { target: 'local' as const, debugging, security: 'off' as const } } };
    const result = await rt.projectIntake.finalize(session.id, 'owner', input);
    await rt.projectIntake.finalize(session.id, 'owner', input);
    expect(start).toHaveBeenCalledTimes(1);
    expect(result.conversationId).toBe('first-version');
    expect(rt.errorTracking.settings(result.projectId)).toMatchObject({ enabled, mode, environments: ['local'] });
    expect(rt.errorTracking.settings(other.id)).toEqual(before);
    const events = rt.events.readAfter({ projectId: result.projectId, limit: 500 });
    expect(events.filter(e => e.type === 'errors.configured')).toHaveLength(1);
    expect(events.some(e => e.type.startsWith('security.') || e.type.startsWith('publish.'))).toBe(false);
    const report = { v: 1, kind: 'server', level: 'error', type: 'FixtureError', message: 'A synthetic reservation lookup failed', frames: [], environment: 'local' };
    const external = await rt.errorTracking.reportLine(result.projectId, REPORT_PREFIX + JSON.stringify({ ...report, environment: 'production' }));
    expect(external).toMatchObject({ outcome: 'ignored' });
    const local = await rt.errorTracking.reportLine(result.projectId, REPORT_PREFIX + JSON.stringify(report));
    if (!enabled) {
      expect(local).toMatchObject({ outcome: 'ignored', reason: 'off' });
      expect(rt.errorTracking.tickets(result.projectId)).toHaveLength(0);
    } else {
      const ticket = rt.errorTracking.tickets(result.projectId)[0]!;
      expect(ticket).toBeDefined();
      expect(rt.workItems.get(ticket.workItemId!).approvalPhases).toEqual(debugging === 'fix' ? [] : ['fix_plan']);
    }

  } finally { rt.close(); }
});

it.each(['plan_only', 'undecided', 'later', 'production', 'local_undecided'] as const)('does not activate a debugging policy from %s', async choice => {
  const { intakePlanSchema } = await import('../src/projectIntakePlan.ts');
  const dir = scratchDir();
  const plan = intakePlanSchema.parse({ mission: 'Archive research notes', operations: { target: 'local', debugging: 'fix', security: 'fix' } });
  const rt = makeRuntime(dir, {}, { setup: { home: dir }, backend: { name: 'scripted', run: async () => ({ ok: true, exitCode: 0, cancelled: false, timedOut: false, answer: JSON.stringify({ reply: 'Ready', options: [], plan, proposal: { name: 'Archive', description: 'Research notes', templateId: null } }), quota: [], log: '', durationMs: 1 }) } });
  try {
    const session = rt.projectIntake.start('owner');
    await rt.projectIntake.send(session.id, 'owner', { id: 'choice', message: 'Research notes', locale: 'en' });
    const operations = choice === 'plan_only' ? undefined : { target: choice === 'local_undecided' ? 'local' as const : choice, debugging: choice === 'local_undecided' ? 'undecided' as const : 'fix' as const, security: 'off' as const };
    const result = await rt.projectIntake.finalize(session.id, 'owner', { mode: 'new', name: 'Archive', location: join(dir, 'Projects'), launch: { createTask: false, startTask: false, ...(operations ? { operations } : {}) } });
    expect(rt.events.readAfter({ projectId: result.projectId, limit: 500 }).filter(e => e.type === 'errors.configured')).toHaveLength(0);
    expect(rt.errorTracking.settings(result.projectId).mode).toBe('auto_investigate');
    expect(rt.workItems.list(result.projectId)).toHaveLength(0);
  } finally { rt.close(); }
});

it('gives a file of the discussion to Cortex, then to the project and the conversation that plans its first version', async () => {
  const dir = scratchDir(), requests: ExecutionRequest[] = [];
  const rt = makeRuntime(dir, {}, { setup: { home: dir }, backend: { name: 'scripted', run: async request => {
    requests.push(request);
    return { ok: true, exitCode: 0, cancelled: false, timedOut: false, answer: JSON.stringify({ reply: 'Ready to review.', options: [], proposal: { name: 'Choir', description: 'A rehearsal planner.', templateId: null },
      plan: { executionIntent: 'build', mission: 'Plan rehearsals' } }), quota: [] } as unknown as ExecutionResult;
  } } });
  try {
    const s = rt.projectIntake.start('owner');
    const notes = await rt.projectIntake.attach(s.id, 'owner', { name: 'colours.txt', mime: 'text/plain', bytes: Buffer.from('Our green is #0a5c36.') });
    const dropped = await rt.projectIntake.attach(s.id, 'owner', { name: 'old.txt', mime: 'text/plain', bytes: Buffer.from('not sent') });
    await expect(rt.projectIntake.attach(s.id, 'other', { name: 'x.txt', mime: 'text/plain', bytes: Buffer.from('x') })).rejects.toThrow();
    const other = rt.projectIntake.start('owner');
    await expect(rt.projectIntake.send(other.id, 'owner', { id: 'stolen', message: 'A', locale: 'en', attachmentIds: [notes.id] })).rejects.toThrow();

    // A file may go without words.
    const said = await rt.projectIntake.send(s.id, 'owner', { id: 'one', message: '', locale: 'en', attachmentIds: [notes.id] });
    expect(said.messages[0]?.attachments?.map(a => a.name)).toEqual(['colours.txt']);
    expect(requests[0]?.prompt).toContain('Our green is #0a5c36.');
    expect(requests[0]?.attachments?.map(f => f.path)).toEqual([join(rt.attachments.root, notes.id, 'colours.txt')]);
    // Later turns still name it, without its text again.
    await rt.projectIntake.send(s.id, 'owner', { id: 'two', message: 'Build it', locale: 'en' });
    expect(requests[1]?.prompt).toContain('colours.txt');
    expect(requests[1]?.prompt).not.toContain('Our green is #0a5c36.');

    const result = await rt.projectIntake.finalize(s.id, 'owner', { mode: 'new', name: 'Choir', location: join(dir, 'Projects'), description: 'A rehearsal planner.',
      projectLead: { agentId: null, autonomy: 'approval', instructions: '' },
      launch: { createTask: true, startTask: false, operations: { target: 'undecided', debugging: 'undecided', security: 'undecided' } } });
    expect(rt.attachments.get(notes.id).projectId).toBe(result.projectId);
    expect((await rt.attachments.content(notes.id)).bytes.toString()).toBe('Our green is #0a5c36.');
    const first = rt.db.prepare("SELECT id FROM chat_messages WHERE conversation_id = ? AND role = 'user'").get(result.conversationId!) as { id: string };
    expect(rt.attachments.forOwner('chat_message', first.id).map(a => a.id)).toEqual([notes.id]);
    expect(rt.attachments.get(dropped.id).projectId).toBe('');
  } finally { rt.close(); }
});
