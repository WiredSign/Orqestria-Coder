/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted field by field */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
let server: Server;
let base: string;
let token: string;

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  token = loadOrCreateToken(rt.config.tokenPath);
  server = createHttpServer(rt, { token });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rt.close();
  cleanup(dir);
});

const auth = (extra: Record<string, string> = {}) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extra });
const send = (method: string, path: string, body?: unknown) =>
  fetch(`${base}${path}`, { method, headers: auth(), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const get = (path: string) => send('GET', path);
const post = (path: string, body: unknown = {}) => send('POST', path, body);
const put = (path: string, body: unknown) => send('PUT', path, body);
const patch = (path: string, body: unknown) => send('PATCH', path, body);
const json = async (res: Response): Promise<any> => res.json();

/** What the builder sends back for a stored workflow: everything but what the store assigns. */
const draft = (w: any) => ({ name: w.name, defaultFor: w.defaultFor, steps: w.steps, automatic: w.automatic, layout: w.layout, budget: w.budget });

/** Saves a built-in with an approval gate on one of its steps. */
async function gate(key: string, stepType: string): Promise<any> {
  const current = await json(await get(`/api/workflows/${key}`));
  const steps = current.steps.map((step: any) => (step.type === stepType ? { ...step, gate: true } : step));
  const res = await put(`/api/workflows/${key}`, { ...draft(current), steps, version: current.version });
  expect(res.status).toBe(200);
  return json(res);
}

async function registerProject(name = 'repo'): Promise<any> {
  return json(await post('/api/projects', { repoPath: await makeRepo(dir, name) }));
}

/** Reads the event stream until it holds `needle`. */
function reader(res: Response) {
  const body = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  return {
    get text() {
      return text;
    },
    async readUntil(needle: string) {
      while (!text.includes(needle)) {
        const { value, done } = await body.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
    },
  };
}

describe('Workflow routes', () => {
  it('lists, checks and saves a workflow over HTTP', async () => {
    const list = await json(await get('/api/workflows'));
    expect(list.map((w: { key: string }) => w.key)).toEqual(['dynamic', 'task', 'small', 'bug', 'spike', 'epic']);

    const task = await json(await get('/api/workflows/task'));
    expect(task).toMatchObject({ key: 'task', name: 'Full workflow', builtIn: true, version: 1, problems: [] });
    expect(Array.isArray(task.warnings)).toBe(true);

    const checked = await post('/api/workflows/task/check', { ...draft(task), steps: [] });
    expect(checked.status).toBe(200);
    const { problems, warnings } = await json(checked);
    expect(problems[0].code).toBe('empty');
    expect(Array.isArray(warnings)).toBe(true);
    expect((await json(await get('/api/workflows/task'))).version).toBe(1);

    const saved = await put('/api/workflows/task', { ...draft(task), name: 'Everything', version: task.version });
    expect(saved.status).toBe(200);
    expect(await json(saved)).toMatchObject({ key: 'task', name: 'Everything', version: task.version + 1 });
    expect((await json(await get('/api/workflows/task'))).name).toBe('Everything');
  });

  it('refuses a save with a stale version', async () => {
    const task = await json(await get('/api/workflows/task'));
    expect((await put('/api/workflows/task', { ...draft(task), name: 'First', version: task.version })).status).toBe(200);
    const stale = await put('/api/workflows/task', { ...draft(task), name: 'Second', version: task.version });
    expect(stale.status).toBe(409);
    expect((await json(stale)).error).toMatchObject({ code: 'version_conflict', details: { version: task.version + 1 } });
    expect((await json(await get('/api/workflows/task'))).name).toBe('First');
  });

  it('answers a workflow with problems, an unknown key and a malformed body', async () => {
    const task = await json(await get('/api/workflows/task'));
    const invalid = await put('/api/workflows/task', { ...draft(task), steps: [], version: task.version });
    expect(invalid.status).toBe(400);
    const error = (await json(invalid)).error;
    expect(error.code).toBe('validation_error');
    expect(error.details.problems[0].code).toBe('empty');

    expect((await get('/api/workflows/nope')).status).toBe(404);
    expect((await post('/api/workflows/nope/check', draft(task))).status).toBe(404);
    expect((await put('/api/workflows/nope', { ...draft(task), version: 1 })).status).toBe(404);

    const stray = await put('/api/workflows/task', { ...draft(task), version: task.version, colour: 'red' });
    expect(stray.status).toBe(400);
    expect((await put('/api/workflows/task', { ...draft(task), steps: [{ type: 'implementation', model: '--dangerous' }], version: task.version })).status).toBe(400);
    expect((await put('/api/workflows/task', { ...draft(task), name: '   ', version: task.version })).status).toBe(400);
    expect((await post('/api/workflows', { fromKey: 'task', name: 'x'.repeat(121) })).status).toBe(400);
    expect((await json(await get('/api/workflows/task'))).version).toBe(task.version);
  });

  it('answers the check in the language of the request, with the same codes', async () => {
    const task = await json(await get('/api/workflows/task'));
    const body = JSON.stringify({ ...draft(task), steps: [{ type: 'design' }, { type: 'design' }] });
    const check = async (language: string) => {
      const res = await fetch(`${base}/api/workflows/task/check`, { method: 'POST', headers: auth({ 'Accept-Language': language }), body });
      expect(res.status).toBe(200);
      return (await json(res)).problems.find((p: { code: string }) => p.code === 'duplicate_step');
    };
    expect(await check('hu-HU,hu;q=0.9')).toEqual({
      code: 'duplicate_step',
      stepType: 'design',
      message: '„Architektúra és UX-tervezés” többször szerepel. Egy lépéstípus csak egyszer használható egy munkafolyamatban.',
    });
    expect((await check('en')).message).toBe('Architecture and UX design appears more than once. A step type can be used only once in a workflow.');
  });

  it('reports a value outside its range as a problem, and refuses an absurd one', async () => {
    const task = await json(await get('/api/workflows/task'));
    const code = [{ type: 'implementation' }];
    const cases: Array<{ what: string; change: Record<string, unknown>; stepType?: string }> = [
      { what: 'reviewer count', change: { steps: [{ type: 'implementation', reviewerCount: 4 }] }, stepType: 'implementation' },
      { what: 'reviewer count of 0', change: { steps: [{ type: 'implementation', reviewerCount: 0 }] }, stepType: 'implementation' },
      { what: 'revision rounds', change: { steps: [{ type: 'implementation', revisionRounds: 11 }] }, stepType: 'implementation' },
      { what: 'fix attempts', change: { steps: [...code, { type: 'testing', tests: { fixAttempts: 6 } }] }, stepType: 'testing' },
      { what: 'instructions', change: { steps: [{ type: 'implementation', instructions: 'x'.repeat(4001) }] }, stepType: 'implementation' },
      { what: 'budget', change: { budget: 9 } },
      { what: 'budget', change: { budget: 201 } },
    ];
    for (const { what, change, stepType } of cases) {
      const body = { ...draft(task), ...change };
      const checked = await post('/api/workflows/task/check', body);
      expect(checked.status, `check: ${what}`).toBe(200);
      const { problems } = await json(checked);
      expect(problems, `check: ${what}`).toContainEqual(expect.objectContaining({ code: 'out_of_range', ...(stepType ? { stepType } : {}) }));
      expect(problems.find((p: { code: string }) => p.code === 'out_of_range').message).toMatch(/\.$/);

      const saved = await put('/api/workflows/task', { ...body, version: task.version });
      expect(saved.status, `save: ${what}`).toBe(400);
      const error = (await json(saved)).error;
      expect(error.code).toBe('validation_error');
      expect(error.details.problems, `save: ${what}`).toContainEqual(expect.objectContaining({ code: 'out_of_range' }));
    }
    expect((await json(await get('/api/workflows/task'))).version).toBe(task.version);

    // Far outside any sensible value, or not a whole number: not a workflow the check can describe.
    const absurd: Array<Record<string, unknown>> = [
      { steps: [{ type: 'implementation', reviewerCount: 5000 }] },
      { steps: [{ type: 'implementation', reviewerCount: -1 }] },
      { steps: [{ type: 'implementation', reviewerCount: 1.5 }] },
      { steps: [{ type: 'implementation', revisionRounds: 5000 }] },
      { steps: [...code, { type: 'testing', tests: { fixAttempts: 5000 } }] },
      { steps: [{ type: 'implementation', instructions: 'x'.repeat(20_001) }] },
      { budget: 5000 },
    ];
    for (const change of absurd) {
      const body = { ...draft(task), ...change };
      for (const res of [await post('/api/workflows/task/check', body), await put('/api/workflows/task', { ...body, version: task.version })]) {
        expect(res.status, JSON.stringify(change)).toBe(400);
        const error = (await json(res)).error;
        expect(error.code).toBe('validation_error');
        expect(error.details.issues.length).toBeGreaterThan(0);
        expect(error.details.problems).toBeUndefined();
      }
    }
    // Left to the Board setting: null is not out of range.
    const open = await post('/api/workflows/task/check', { ...draft(task), budget: null, steps: [{ type: 'implementation', revisionRounds: null }] });
    expect((await json(open)).problems).toEqual([]);
  });

  it('takes the knowledge steps’ own settings and refuses unknown ones', async () => {
    const task = await json(await get('/api/workflows/task'));
    const steps = [{ type: 'knowledge_review', review: { onContradiction: 'note', handOn: false } }, { type: 'implementation' }, { type: 'knowledge_update', update: { propose: true } }];
    const checked = await post('/api/workflows/task/check', { ...draft(task), steps });
    expect(checked.status).toBe(200);
    expect((await json(checked)).problems).toEqual([]);
    const stray = await post('/api/workflows/task/check', { ...draft(task), steps: [{ type: 'knowledge_review', review: { other: true } }] });
    expect(stray.status).toBe(400);
    expect((await json(stray)).error.code).toBe('validation_error');
    const wrong = await post('/api/workflows/task/check', { ...draft(task), steps: [{ type: 'knowledge_review', review: { onContradiction: 'shout' } }] });
    expect(wrong.status).toBe(400);
  });

  it('saves the reviewerModes of a step and refuses an unknown mode', async () => {
    const small = await json(await get('/api/workflows/small'));
    const steps = [{ type: 'implementation', reviewerCount: 1, reviewerModes: ['challenge'] }];
    const saved = await put('/api/workflows/small', { ...draft(small), steps, version: small.version });
    expect(saved.status).toBe(200);
    expect((await json(await get('/api/workflows/small'))).steps).toEqual(steps);
    const wrong = await post('/api/workflows/small/check', { ...draft(small), steps: [{ type: 'implementation', reviewerModes: ['wrong'] }] });
    expect(wrong.status).toBe(400);
    expect((await json(wrong)).error.code).toBe('validation_error');
  });

  it('copies, archives and resets workflows', async () => {
    const created = await post('/api/workflows', { fromKey: 'bug', name: 'Hotfix' });
    expect(created.status).toBe(201);
    const copy = await json(created);
    expect(copy).toMatchObject({ name: 'Hotfix', builtIn: false, defaultFor: [], version: 1 });
    expect((await json(await get('/api/workflows'))).map((w: { key: string }) => w.key)).toContain(copy.key);
    expect((await post('/api/workflows', { fromKey: 'nope' })).status).toBe(404);

    const archived = await send('DELETE', `/api/workflows/${copy.key}`);
    expect(archived.status).toBe(200);
    expect((await json(archived)).archivedAt).toBeTruthy();
    expect((await json(await get('/api/workflows'))).map((w: { key: string }) => w.key)).not.toContain(copy.key);
    expect((await json(await get('/api/workflows?archived=1'))).map((w: { key: string }) => w.key)).toContain(copy.key);
    const refused = await send('DELETE', '/api/workflows/task');
    expect(refused.status).toBe(409);
    expect((await json(refused)).error.code).toBe('conflict');

    const small = await json(await get('/api/workflows/small'));
    await put('/api/workflows/small', { ...draft(small), name: 'Tiny', version: small.version });
    const reset = await post('/api/workflows/small/reset');
    expect(reset.status).toBe(200);
    expect(await json(reset)).toMatchObject({ name: 'Small task', version: small.version + 2 });
    expect((await post(`/api/workflows/${copy.key}/reset`)).status).toBe(409);
  });

  it('reads and changes the model levels', async () => {
    const levels = await json(await get('/api/model-levels'));
    expect(levels['claude-code']).toEqual({ light: 'haiku', balanced: 'sonnet', strong: 'opus' });
    const changed = await put('/api/model-levels', { codex: { light: 'gpt-6-luna' } });
    expect(changed.status).toBe(200);
    const after = await json(changed);
    expect(after.codex).toEqual({ light: 'gpt-6-luna', balanced: 'sol', strong: 'astra' });
    expect(after['claude-code']).toEqual(levels['claude-code']);
    expect(await json(await get('/api/model-levels'))).toEqual(after);
    expect((await put('/api/model-levels', { codex: { medium: 'x' } })).status).toBe(400);
    expect((await put('/api/model-levels', { vim: { light: 'x' } })).status).toBe(400);
    expect((await put('/api/model-levels', { codex: { light: '' } })).status).toBe(400);
    expect((await put('/api/model-levels', { codex: { light: '--model' } })).status).toBe(400);
  });
});

describe('Work items and workflows', () => {
  it('stores the type default and copies gates on create', async () => {
    await gate('task', 'design');
    const project = await registerProject();

    const item = await json(await post(`/api/projects/${project.id}/work-items`, { type: 'task', title: 'Gated by default' }));
    expect(item.template).toBe('task');
    expect(item.approvalPhases).toEqual(['design']);

    const open = await json(await post(`/api/projects/${project.id}/work-items`, { type: 'task', title: 'Ungated', approvalPhases: [] }));
    expect(open.template).toBe('task');
    expect(open.approvalPhases).toEqual([]);

    const sent = await json(await post(`/api/projects/${project.id}/work-items`, { type: 'task', title: 'Own gates', approvalPhases: ['testing'] }));
    expect(sent.approvalPhases).toEqual(['testing']);

    const bug = await json(await post(`/api/projects/${project.id}/work-items`, { type: 'bug', title: 'No gates' }));
    expect(bug).toMatchObject({ template: 'bug', approvalPhases: [] });
    const subtask = await json(await post(`/api/projects/${project.id}/work-items`, { type: 'subtask', title: 'Small one' }));
    expect(subtask.template).toBe('small');
  });

  it('follows the workflow a custom default points to', async () => {
    const project = await registerProject();
    const copy = await json(await post('/api/workflows', { fromKey: 'task', name: 'Mine' }));
    const steps = copy.steps.map((step: any) => (step.type === 'specification' ? { ...step, gate: true } : step));
    expect((await put(`/api/workflows/${copy.key}`, { ...draft(copy), steps, defaultFor: ['task'], version: copy.version })).status).toBe(200);
    // The type's default moved off the built-in, and the item gets the new one's key and gates.
    expect((await json(await get('/api/workflows/task'))).defaultFor).toEqual([]);
    const item = await json(await post(`/api/projects/${project.id}/work-items`, { type: 'task', title: 'Takes the new default' }));
    expect(item).toMatchObject({ template: copy.key, approvalPhases: ['specification'] });
  });

  it('changes an un-started item’s workflow and its gates', async () => {
    await gate('task', 'design');
    await gate('small', 'implementation');
    const project = await registerProject();
    const item = await json(await post(`/api/projects/${project.id}/work-items`, { type: 'task', title: 'Change my workflow', acceptance: ['works'] }));
    expect(item).toMatchObject({ template: 'task', approvalPhases: ['design'] });

    const changed = await patch(`/api/work-items/${item.id}`, { template: 'small' });
    expect(changed.status).toBe(200);
    expect(await json(changed)).toMatchObject({ template: 'small', approvalPhases: rt.workflows.gatedTypes('small'), version: 2 });
    expect(rt.workflows.gatedTypes('small')).toEqual(['implementation']);

    // The gates sent with the new workflow are the person's choice, and are kept.
    const own = await json(await patch(`/api/work-items/${item.id}`, { template: 'task', approvalPhases: ['testing'] }));
    expect(own).toMatchObject({ template: 'task', approvalPhases: ['testing'] });
    // Without a workflow in the patch the gates and the workflow stay as they are.
    const renamed = await json(await patch(`/api/work-items/${item.id}`, { title: 'Renamed' }));
    expect(renamed).toMatchObject({ template: 'task', approvalPhases: ['testing'] });
    // Ready is un-started too (with no agent in the team, nothing picks the item up from the queue).
    expect((await post(`/api/work-items/${item.id}/transition`, { to: 'ready' })).status).toBe(200);
    expect(await json(await patch(`/api/work-items/${item.id}`, { template: 'small' }))).toMatchObject({ template: 'small', approvalPhases: ['implementation'] });

    await post('/api/agents/seed');
    expect((await post(`/api/work-items/${item.id}/start`, {})).status).toBe(201);
    await rt.orchestrator.waitForIdle();
    const late = await patch(`/api/work-items/${item.id}`, { template: 'task' });
    expect(late.status).toBe(409);
    expect((await json(late)).error.code).toBe('invalid_transition');
    expect(rt.workItems.get(item.id).template).toBe('small');
  });

  it('refuses an unknown or archived workflow on create, change and start', async () => {
    const project = await registerProject();
    const created = (template: string) => post(`/api/projects/${project.id}/work-items`, { type: 'task', title: 'Pick one', template });
    const unknown = await created('nope');
    expect(unknown.status).toBe(400);
    expect((await json(unknown)).error.code).toBe('validation_error');
    expect((await get(`/api/projects/${project.id}/work-items`).then(json))).toHaveLength(0);

    const copy = await json(await post('/api/workflows', { fromKey: 'task', name: 'Short lived' }));
    const picked = await json(await created(copy.key));
    expect(picked.template).toBe(copy.key);
    const item = await json(await post(`/api/projects/${project.id}/work-items`, { type: 'task', title: 'Plain' }));
    expect((await send('DELETE', `/api/workflows/${copy.key}`)).status).toBe(200);
    expect((await created(copy.key)).status).toBe(400);

    const change = await patch(`/api/work-items/${item.id}`, { template: copy.key });
    expect(change.status).toBe(400);
    expect((await json(change)).error.code).toBe('validation_error');
    expect((await patch(`/api/work-items/${item.id}`, { template: 'nope' })).status).toBe(400);
    expect(rt.workItems.get(item.id).template).toBe('task');

    await post('/api/agents/seed');
    const start = await post(`/api/work-items/${item.id}/start`, { template: copy.key });
    expect(start.status).toBe(400);
    expect((await json(start)).error.code).toBe('validation_error');
    expect((await post(`/api/work-items/${item.id}/start`, { template: 'nope' })).status).toBe(400);
    expect(rt.workItems.get(item.id).state).toBe('backlog');
    expect(rt.orchestrator.openRun(item.id)).toBeFalsy();
  });
});

describe('Event stream', () => {
  it('streams workflow.changed to a project stream', async () => {
    const a = await registerProject('a');
    const b = await registerProject('b');
    const controller = new AbortController();
    const res = await fetch(`${base}/api/events/stream?projectId=${a.id}`, { headers: auth(), signal: controller.signal });
    const stream = reader(res);
    await stream.readUntil(': connected');

    expect((await patch('/api/settings', { 'backups.keep': 5 })).status).toBe(200);
    await post(`/api/projects/${b.id}/work-items`, { type: 'task', title: 'Other project' });
    const task = await json(await get('/api/workflows/task'));
    expect((await put('/api/workflows/task', { ...draft(task), name: 'Streamed', version: task.version })).status).toBe(200);
    await post(`/api/projects/${a.id}/work-items`, { type: 'task', title: 'Marker' });
    await stream.readUntil('Marker');
    controller.abort();

    expect(stream.text).toContain('event: workflow.changed');
    expect(stream.text).toContain('"projectId":null');
    expect(stream.text).toContain('event: work_item.created');
    expect(stream.text).not.toContain('Other project');
    expect(stream.text).not.toContain('settings.changed');
  });

  it("sends a notice of no project to every project's stream, live and replayed, and another project's notice to none", async () => {
    const a = await registerProject('a');
    const b = await registerProject('b');
    const before = rt.events.lastId();
    const notice = (projectId: string | null, title: string) => rt.events.append({ projectId, actor: 'system', type: 'notice.posted', payload: { notice: { type: 'cli', what: 'rolled_back', version: '1.2.3', missing: [], subject: { kind: 'cli', projectId, provider: 'codex', title } } } });
    notice(null, 'Missed CLI');
    notice(b.id, 'Other project CLI');

    const controller = new AbortController();
    const res = await fetch(`${base}/api/events/stream?projectId=${a.id}`, { headers: auth({ 'Last-Event-ID': String(before) }), signal: controller.signal });
    const stream = reader(res);
    await stream.readUntil(': connected');
    notice(null, 'Live CLI');
    await post(`/api/projects/${a.id}/work-items`, { type: 'task', title: 'Marker' });
    await stream.readUntil('Marker');
    controller.abort();

    expect(stream.text).toContain('Missed CLI');
    expect(stream.text).toContain('Live CLI');
    expect(stream.text).not.toContain('Other project CLI');
  });

  it('replays workflow.changed to a project stream that reconnects, and only that global event', async () => {
    const a = await registerProject('a');
    const before = rt.events.lastId();
    await patch('/api/settings', { 'backups.keep': 5 });
    const task = await json(await get('/api/workflows/task'));
    await put('/api/workflows/task', { ...draft(task), name: 'Missed', version: task.version });
    await post('/api/agents/seed');
    await post(`/api/projects/${a.id}/work-items`, { type: 'task', title: 'Marker' });

    const controller = new AbortController();
    const res = await fetch(`${base}/api/events/stream?projectId=${a.id}`, { headers: auth({ 'Last-Event-ID': String(before) }), signal: controller.signal });
    const stream = reader(res);
    await stream.readUntil('Marker');
    controller.abort();

    expect(stream.text).toContain('event: workflow.changed');
    expect(stream.text).not.toContain('settings.changed');
    expect(stream.text).not.toContain('agent.created');
    const ids = [...stream.text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(ids).toEqual([...ids].sort((x, y) => x - y));
  });
});
