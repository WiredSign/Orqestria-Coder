/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted field by field */
import { writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { boardSnapshot } from '../src/board.ts';
import { BOARD_THRESHOLDS, type BoardThresholds } from '../src/boardSettings.ts';
import { DomainError } from '../src/errors.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import type { WorkItem } from '../src/workItems.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
const servers: Server[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const MAJOR = JSON.stringify({ verdict: 'changes_requested', summary: 'broken', findings: [{ severity: 'major', location: 'login.ts:12', evidence: 'returns 500 for valid users', fix: 'handle it' }] });

const cooperative = (overrides: Partial<Record<'lead' | 'reviewer', ScriptFn>> = {}): ScriptFn => async (req) => {
  if (req.role === 'reviewer') return overrides.reviewer ? overrides.reviewer(req) : { answer: APPROVE };
  if (overrides.lead) return overrides.lead(req);
  if (req.mode === 'workspace_write') {
    writeFileSync(join(req.cwd, `${req.phase}-${Date.now()}-${Math.random()}.txt`), `${req.phase} by ${req.agent.name}\n`);
    return { answer: 'changed files' };
  }
  return { answer: `# ${req.phase} document\n\nContent for ${req.phase}.` };
};

async function setup(script: ScriptFn = cooperative(), options: { thresholds?: Partial<BoardThresholds>; settings?: Record<string, unknown>; maxConcurrency?: number } = {}) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const rt = makeRuntime(dir, {}, { backend, arenaProtocol: 'fixture', ...(options.maxConcurrency ? { maxConcurrency: options.maxConcurrency } : {}) });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo, ...(options.settings ? { settings: options.settings } : {}) }, 'test');
  if (options.thresholds) rt.boardSettings.save(project.id, options.thresholds, 'test');
  const agents = [
    { name: 'Leo', role: 'Lead developer', provider: 'claude-code' },
    { name: 'Maya', role: 'Code reviewer', provider: 'codex' },
    { name: 'Nova', role: 'QA reviewer', provider: 'antigravity' },
    { name: 'Orion', role: 'Software architect and planner', provider: 'claude-code' },
  ].map((a) => rt.agents.create({ ...a, preferredModel: null, fallbackModels: [] } as never, 'test'));
  return { rt, backend, project, repo, agents };
}

const leadCalls = (b: ScriptedBackend, phase?: string) => b.calls.filter((c) => c.role === 'lead' && (!phase || c.phase === phase));
const eventsOf = (rt: Runtime, type: string) => rt.events.readAfter({ after: 0, limit: 10_000 }).filter((e) => e.type === type);

/** backlog → ready → running → validating → done, as a person dragging the card would. */
function finish(rt: Runtime, id: string): WorkItem {
  for (const to of ['ready', 'running', 'validating', 'done'] as const) rt.workItems.transition(id, to, { actor: 'test' });
  return rt.workItems.get(id);
}

function ageItem(rt: Runtime, id: string, days: number): void {
  rt.db.prepare('UPDATE work_items SET updated_at = ? WHERE id = ?').run(new Date(Date.now() - days * 86_400_000).toISOString(), id);
}

/** Automatic starts run after the current step; waits for them and the attempts they queue. */
async function waitUntil(rt: Runtime, done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) {
    await rt.orchestrator.waitForIdle();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function serve(rt: Runtime): Promise<{ base: string; token: string }> {
  const token = loadOrCreateToken(rt.config.tokenPath);
  const server = createHttpServer(rt, { token });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token };
}

describe('Board settings — storage (ContentTrail TaskBoardConfigService)', () => {
  it('returns ContentTrail’s defaults and ranges, in its order, when nothing is set', async () => {
    const { rt, project } = await setup();
    const view = rt.boardSettings.get(project.id);
    expect(view.values).toEqual({
      maxOpenSubtasksPerParent: 5,
      maxTotalSubtasksPerParent: 8,
      maxAgentExchangeRounds: 4,
      maxSubtaskDepth: 2,
      maxReviewRounds: 3,
      maxConversationContext: 15,
      maxCommentLength: 10_000,
      maxActiveRuns: 10,
      autoArchiveDoneDays: 20,
      maxTaskTokensMillions: 10,
      maxProjectDayTokensMillions: 60,
    });
    expect(view.thresholds.map((t) => `${t.key} ${t.min}–${t.max}`)).toEqual([
      'maxOpenSubtasksPerParent 1–20',
      'maxTotalSubtasksPerParent 2–30',
      'maxAgentExchangeRounds 1–10',
      'maxSubtaskDepth 1–5',
      'maxReviewRounds 1–10',
      'maxConversationContext 5–50',
      'maxCommentLength 1000–50000',
      'maxActiveRuns 1–50',
      'autoArchiveDoneDays 1–365',
      'maxTaskTokensMillions 1–2000',
      'maxProjectDayTokensMillions 1–20000',
    ]);
    expect(view.thresholds.every((t) => t.default === view.values[t.key] && t.icon.startsWith('bx-'))).toBe(true);
    expect(rt.projects.get(project.id).settings).toEqual({});
  });

  it('overrides the defaults for one project only and clamps stored values to their range', async () => {
    const { rt, project, repo, agents: _agents } = await setup();
    rt.boardSettings.save(project.id, { maxReviewRounds: 5, maxActiveRuns: 20 }, 'gabor');
    expect(rt.boardSettings.get(project.id).values).toMatchObject({ maxReviewRounds: 5, maxActiveRuns: 20, maxAgentExchangeRounds: 4 });

    // Another project keeps the defaults.
    const otherRepo = await makeRepo(dir!, 'other');
    const other = await rt.projects.register({ repoPath: otherRepo }, 'test');
    expect(rt.boardSettings.get(other.id).values.maxReviewRounds).toBe(3);
    expect(repo).not.toBe(otherRepo);

    // A value written by hand outside its range is read as the nearest allowed value.
    rt.projects.update(project.id, { settings: { boardThresholds: { maxReviewRounds: 999, maxSubtaskDepth: 0, maxCommentLength: 'lots', maxActiveRuns: 7.9 } } }, 'test');
    expect(rt.boardSettings.get(project.id).values).toMatchObject({ maxReviewRounds: 10, maxSubtaskDepth: 1, maxCommentLength: 10_000, maxActiveRuns: 7 });
  });

  it('stores only values that differ from the default, keeps the other project settings and records each change', async () => {
    const { rt, project } = await setup(cooperative(), { settings: { testCommand: ['npm', 'test'] } });
    rt.boardSettings.save(project.id, { maxOpenSubtasksPerParent: 5, maxReviewRounds: 7 }, 'gabor');
    expect(rt.projects.get(project.id).settings).toEqual({ testCommand: ['npm', 'test'], boardThresholds: { maxReviewRounds: 7 } });
    const changed = eventsOf(rt, 'project.board_settings_changed');
    expect(changed).toHaveLength(1);
    expect(changed[0]!.actor).toBe('gabor');
    expect(changed[0]!.payload.changes).toEqual({ maxReviewRounds: { from: 3, to: 7 } });

    // Saving the same values again changes nothing and records nothing.
    rt.boardSettings.save(project.id, { maxReviewRounds: 7 }, 'gabor');
    expect(eventsOf(rt, 'project.board_settings_changed')).toHaveLength(1);

    // Back to the default: the override is removed, not stored as a default.
    rt.boardSettings.save(project.id, { maxReviewRounds: 3 }, 'gabor');
    expect(rt.projects.get(project.id).settings).toEqual({ testCommand: ['npm', 'test'] });
    expect(eventsOf(rt, 'project.board_settings_changed').at(-1)!.payload.changes).toEqual({ maxReviewRounds: { from: 7, to: 3 } });
  });

  it('refuses unknown settings, fractions and values outside the range, and stores nothing then', async () => {
    const { rt, project } = await setup();
    expect(() => rt.boardSettings.save(project.id, { maxReviewRounds: 11 }, 't')).toThrow(/maxReviewRounds must be a whole number between 1 and 10/);
    expect(() => rt.boardSettings.save(project.id, { maxReviewRounds: 0 }, 't')).toThrow(/between 1 and 10/);
    expect(() => rt.boardSettings.save(project.id, { maxTotalSubtasksPerParent: 1 }, 't')).toThrow(/between 2 and 30/);
    expect(() => rt.boardSettings.save(project.id, { maxCommentLength: 1500.5 }, 't')).toThrow(/whole number/);
    expect(() => rt.boardSettings.save(project.id, { maxActiveRuns: 2, nope: 3 }, 't')).toThrow(/Unknown board setting nope/);
    expect(() => rt.boardSettings.get('missing')).toThrow(/Project not found/);
    expect(rt.projects.get(project.id).settings).toEqual({});
    expect(eventsOf(rt, 'project.board_settings_changed')).toHaveLength(0);
  });
});

describe('Board settings — test command', () => {
  it('shows what the main checkout’s files give when the project sets no command', async () => {
    const { rt, project, repo } = await setup();
    expect(rt.boardSettings.get(project.id).tests).toEqual({ command: null, off: false, detected: { kind: 'none' }, database: null });
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));
    expect(rt.boardSettings.get(project.id).tests).toEqual({ command: null, off: false, detected: { kind: 'command', argv: ['npm', 'run', 'test'] }, database: null });
  });

  it('saves a typed command as words, and an empty one as automatic, keeping the other settings', async () => {
    const { rt, project } = await setup(cooperative(), { thresholds: { maxReviewRounds: 5 } });
    rt.boardSettings.save(project.id, { testCommand: '  npm   run test:unit ' }, 'gabor');
    expect(rt.projects.get(project.id).settings).toEqual({ boardThresholds: { maxReviewRounds: 5 }, testCommand: ['npm', 'run', 'test:unit'] });
    expect(rt.boardSettings.get(project.id).tests.command).toEqual(['npm', 'run', 'test:unit']);
    expect(eventsOf(rt, 'project.board_settings_changed').at(-1)!.payload.changes).toEqual({ testCommand: { from: null, to: ['npm', 'run', 'test:unit'] } });

    rt.boardSettings.save(project.id, { testCommand: '   ' }, 'gabor');
    expect(rt.projects.get(project.id).settings).toEqual({ boardThresholds: { maxReviewRounds: 5 } });
    rt.boardSettings.save(project.id, { testCommand: 'make check' }, 'gabor');
    rt.boardSettings.save(project.id, { testCommand: null }, 'gabor');
    expect(rt.projects.get(project.id).settings).toEqual({ boardThresholds: { maxReviewRounds: 5 } });
  });

  it('lets the person, never an agent, allow desktop apps, and only writing runs and the tests get it', async () => {
    const leadRuns: Array<{ mode: string; role: string; desktopApps?: boolean; prompt: string }> = [];
    const { rt, project } = await setup(async (req) => {
      leadRuns.push({ mode: req.mode, role: req.role, prompt: req.prompt, ...(req.desktopApps ? { desktopApps: true } : {}) });
      return cooperative()(req);
    });
    expect(rt.boardSettings.get(project.id).options.desktopApps).toBe(false);
    const runOne = async () => {
      leadRuns.length = 0;
      const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Try the window', template: 'small' }, 'u');
      await rt.orchestrator.start(item.id, 'u');
      await rt.orchestrator.waitForIdle();
    };
    await runOne();
    expect(leadRuns.some((r) => r.desktopApps)).toBe(false);
    expect(leadRuns.some((r) => r.prompt.includes('open desktop apps in your sandbox'))).toBe(false);
    const closedWriting = leadRuns.filter((r) => r.mode === 'workspace_write' && r.role === 'lead');
    expect(closedWriting.length).toBeGreaterThan(0);
    for (const writer of closedWriting) {
      expect(writer.prompt).toContain('Project setting: desktop apps in the sandbox is off');
      expect(writer.prompt).toContain('does not replace the required test command');
      expect(writer.prompt).toContain('preserve the existing changes');
    }

    rt.boardSettings.save(project.id, { desktopApps: true }, 'person');
    await runOne();
    const writing = leadRuns.filter((r) => r.mode === 'workspace_write' && r.role === 'lead');
    expect(writing.length).toBeGreaterThan(0);
    expect(writing.every((r) => r.desktopApps)).toBe(true);
    expect(writing.every((r) => r.prompt.includes('open desktop apps in your sandbox'))).toBe(true);
    expect(writing.some((r) => r.prompt.includes('Project setting: desktop apps in the sandbox is off'))).toBe(false);
    // Reading runs and reviewers never get it.
    expect(leadRuns.filter((r) => r.mode === 'read_only').some((r) => r.desktopApps)).toBe(false);
  });

  it('switches the tests off and back on', async () => {
    const { rt, project } = await setup();
    rt.boardSettings.save(project.id, { testCommand: false }, 'gabor');
    expect(rt.projects.get(project.id).settings).toEqual({ testCommand: false });
    expect(rt.boardSettings.get(project.id).tests).toMatchObject({ command: null, off: true });
    expect(eventsOf(rt, 'project.board_settings_changed').at(-1)!.payload.changes).toEqual({ testCommand: { from: null, to: false } });
    // Saving the guardrails alone leaves it off.
    rt.boardSettings.save(project.id, { maxReviewRounds: 4 }, 'gabor');
    expect(rt.boardSettings.get(project.id).tests.off).toBe(true);
    rt.boardSettings.save(project.id, { testCommand: null }, 'gabor');
    expect(rt.boardSettings.get(project.id).tests).toMatchObject({ command: null, off: false });
  });

  it('refuses a test command that is not text', async () => {
    const { rt, project } = await setup();
    expect(() => rt.boardSettings.save(project.id, { testCommand: 5 }, 't')).toThrow(DomainError);
  });
});

describe('Board settings — HTTP API', () => {
  it('reads and saves the settings, and answers bad values with the field', async () => {
    const { rt, project } = await setup();
    const { base, token } = await serve(rt);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const url = `${base}/api/projects/${project.id}/board-settings`;

    expect((await fetch(url)).status).toBe(401);
    const read = await fetch(url, { headers });
    expect(read.status).toBe(200);
    const body = await read.json() as any;
    expect(body.values.maxSubtaskDepth).toBe(2);
    expect(body.thresholds).toHaveLength(Object.keys(BOARD_THRESHOLDS).length);

    const saved = await fetch(url, { method: 'PATCH', headers, body: JSON.stringify({ maxReviewRounds: 6, autoArchiveDoneDays: 30, testCommand: 'npm test' }) });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as any).values).toMatchObject({ maxReviewRounds: 6, autoArchiveDoneDays: 30 });
    expect(rt.boardSettings.get(project.id).tests.command).toEqual(['npm', 'test']);
    expect(((await (await fetch(url, { headers })).json()) as any).values.maxReviewRounds).toBe(6);

    const tooHigh = await fetch(url, { method: 'PATCH', headers, body: JSON.stringify({ maxReviewRounds: 999 }) });
    expect(tooHigh.status).toBe(400);
    const error = ((await tooHigh.json()) as any).error;
    expect(error.code).toBe('validation_error');
    expect(error.details).toEqual({ field: 'maxReviewRounds', min: 1, max: 10 });
    expect((await fetch(url, { method: 'PATCH', headers, body: JSON.stringify({ maxReviewRounds: '5' }) })).status).toBe(400);
    expect((await fetch(url, { method: 'PATCH', headers, body: JSON.stringify({ unknown: 5 }) })).status).toBe(400);
    expect((await fetch(`${base}/api/projects/nope/board-settings`, { headers })).status).toBe(404);
    expect(rt.boardSettings.get(project.id).values.maxReviewRounds).toBe(6);
  });

  it('takes comments up to the project’s comment length, beyond the old fixed 10 000', async () => {
    const { rt, project } = await setup();
    const { base, token } = await serve(rt);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Long comments' }, 't');
    const comment = (length: number) => fetch(`${base}/api/work-items/${item.id}/comments`, { method: 'POST', headers, body: JSON.stringify({ kind: 'comment', body: 'x'.repeat(length) }) });

    const refused = await comment(20_000);
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as any).error.message).toMatch(/at most 10000 characters/);
    rt.boardSettings.save(project.id, { maxCommentLength: 50_000 }, 't');
    expect((await comment(20_000)).status).toBe(201);
    expect((await comment(50_000)).status).toBe(201);
    expect((await comment(50_001)).status).toBe(400);
  });
});

describe('Board settings — subtasks', () => {
  it('limits how deep anyone can nest work items', async () => {
    const { rt, project } = await setup();
    const top = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Top' }, 'gabor');
    const level1 = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Level 1', parentId: top.id }, 'gabor');
    const level2 = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Level 2', parentId: level1.id }, 'gabor');
    expect(rt.workItems.depth(level2.id)).toBe(2);
    expect(() => rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Level 3', parentId: level2.id }, 'gabor'))
      .toThrow('Subtasks cannot be nested deeper than 2 levels.');
    expect(() => rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Level 3', parentId: level2.id, source: 'agent' }, 'orchestrator'))
      .toThrow('Subtasks cannot be nested deeper than 2 levels. Finish or block the current subtask instead.');

    rt.boardSettings.save(project.id, { maxSubtaskDepth: 3 }, 'gabor');
    const level3 = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Level 3', parentId: level2.id }, 'gabor');
    expect(rt.workItems.depth(level3.id)).toBe(3);

    rt.boardSettings.save(project.id, { maxSubtaskDepth: 1 }, 'gabor');
    expect(() => rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Second', parentId: level1.id }, 'gabor')).toThrow(/deeper than 1 levels/);
    expect(rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Sibling', parentId: top.id }, 'gabor').parentId).toBe(top.id);
  });

  it('limits the open and total subtasks an agent creates under one parent; people are not limited', async () => {
    const { rt, project } = await setup(cooperative(), { thresholds: { maxOpenSubtasksPerParent: 2, maxTotalSubtasksPerParent: 3 } });
    const parent = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Parent' }, 'gabor');
    const agentChild = (title: string) => rt.workItems.create({ projectId: project.id, type: 'subtask', title, parentId: parent.id, source: 'agent' }, 'orchestrator');
    const a = agentChild('A');
    agentChild('B');
    expect(rt.workItems.childCapacity(parent.id)).toBe(0);
    expect(() => agentChild('C')).toThrow('This parent task already has the maximum number of open subtasks (2). Finish or archive an existing subtask before creating another one.');

    // A finished subtask is no longer open, but it still counts towards the total.
    finish(rt, a.id);
    expect(rt.workItems.childCapacity(parent.id)).toBe(1);
    agentChild('C');
    expect(() => agentChild('D')).toThrow('This parent task already has the maximum total number of subtasks (3). Reuse, finish, or archive existing subtasks instead of creating more.');

    // An archived subtask leaves the board and no longer counts.
    rt.workItems.archive(a.id, 'gabor');
    expect(() => agentChild('D')).toThrow(/maximum number of open subtasks \(2\)/);
    finish(rt, rt.workItems.children(parent.id)[0]!.id);
    expect(agentChild('D').title).toBe('D');

    // A person can still add subtasks (ContentTrail checks only the agent path).
    for (const title of ['P1', 'P2', 'P3']) rt.workItems.create({ projectId: project.id, type: 'subtask', title, parentId: parent.id }, 'gabor');
    expect(rt.workItems.children(parent.id)).toHaveLength(6);
    const refused = (() => {
      try {
        agentChild('E');
      } catch (error) {
        return error as { code: string; details: Record<string, unknown> };
      }
      return null;
    })();
    expect(refused?.code).toBe('validation_error');
    expect(refused?.details).toEqual({ parentId: parent.id, limit: 'maxTotalSubtasksPerParent' });
  });

  it('refuses an agent subtask that duplicates the title of an open one, ignoring case and punctuation', async () => {
    const { rt, project } = await setup();
    const parent = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Parent' }, 'gabor');
    const first = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add login page', parentId: parent.id, source: 'agent' }, 'orchestrator');
    expect(() => rt.workItems.create({ projectId: project.id, type: 'subtask', title: '  add LOGIN-page! ', parentId: parent.id, source: 'agent' }, 'orchestrator'))
      .toThrow(/A similar open subtask already exists under this parent task \("add LOGIN-page!"\)/);
    expect(rt.workItems.childLimit(parent.id, ['Write docs', 'write docs.'], 'agent')?.limit).toBe('duplicate');
    // A person may, and once the first one is done, so may an agent.
    rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add login page', parentId: parent.id }, 'gabor');
    finish(rt, first.id);
    const others = rt.workItems.children(parent.id).filter((c) => c.id !== first.id);
    for (const other of others) finish(rt, other.id);
    expect(rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add login page', parentId: parent.id, source: 'agent' }, 'orchestrator').state).toBe('backlog');
  });
});

describe('Board settings — planning', () => {
  it('tells the planner how many items it may create, and asks for a smaller plan when it returns more', async () => {
    let plans = 0;
    const items = (n: number) => JSON.stringify({ items: Array.from({ length: n }, (_, i) => ({ key: `k${i}`, title: `Item ${i + 1}`, type: 'subtask' })) });
    const { rt, backend, project } = await setup(cooperative({ lead: (req) => ({ answer: req.phase === 'planning' ? items(plans++ === 0 ? 3 : 2) : 'done' }) }), {
      thresholds: { maxOpenSubtasksPerParent: 2 },
      settings: { autoStartPlanned: false },
    });
    const epic = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Plan me', description: 'Plan the work.' }, 'gabor');
    await rt.orchestrator.start(epic.id, 'gabor');
    await rt.orchestrator.waitForIdle();

    expect(leadCalls(backend, 'planning')[0]!.prompt).toContain('At most 2 items, each with its own title');
    const run = rt.orchestrator.latestRun(epic.id)!;
    const attempts = rt.orchestrator.attempts(run.id);
    expect(attempts.map((a) => a.state)).toEqual(['revision_requested', 'complete']);
    expect(attempts[1]!.findings[0]!.evidence).toContain('maximum number of open subtasks (2)');
    expect(attempts[1]!.findings[0]!.fix).toContain('at most 2 work items');
    // The orchestrator's own plan check is not an agent exchange.
    expect(run.agentExchangeCount).toBe(0);
    expect(rt.workItems.children(epic.id).map((c) => [c.title, c.source])).toEqual([['Item 1', 'agent'], ['Item 2', 'agent']]);
  });

  it('blocks a plan that would nest work deeper than the limit, without creating anything', async () => {
    const plan = JSON.stringify({ items: [{ key: 'a', title: 'Child', type: 'subtask' }] });
    const { rt, backend, project } = await setup(cooperative({ lead: () => ({ answer: plan }) }), { thresholds: { maxSubtaskDepth: 1 } });
    const top = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Top' }, 'gabor');
    const epic = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Nested epic', description: 'Plan the work.', parentId: top.id }, 'gabor');
    await rt.orchestrator.start(epic.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(epic.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedReason).toBe('The plan cannot be applied: Subtasks cannot be nested deeper than 1 levels. Finish or block the current subtask instead.');
    expect(leadCalls(backend, 'planning')).toHaveLength(1);
    expect(rt.workItems.children(epic.id)).toEqual([]);
    expect(rt.workItems.get(epic.id).state).toBe('blocked');
  });
});

describe('Board settings — review and exchange rounds', () => {
  it('uses the project’s review rounds, the last one by an alternative lead, then blocks (never approves)', async () => {
    const { rt, backend, project } = await setup(cooperative({ reviewer: (req) => ({ answer: req.phase === 'implementation' ? MAJOR : APPROVE }) }), { thresholds: { maxReviewRounds: 1 } });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Login' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    const leads = leadCalls(backend, 'implementation').map((c) => c.agent.id);
    // One round: the alternative lead takes over at once, and gets one revision of its own.
    expect(leads).toHaveLength(3);
    expect(leads[1]).not.toBe(leads[0]);
    expect(leads[2]).toBe(leads[1]);
    expect(run.state).toBe('blocked');
    expect(run.blockedReason).toMatch(/^Implementation still has blocking review findings after 1 revision rounds and an alternative lead/);
    expect(rt.orchestrator.attempts(run.id).some((a) => a.state === 'complete')).toBe(false);
    expect(rt.workItems.get(item.id).state).toBe('blocked');
  });

  it('uses the review rounds for test fix rounds too', async () => {
    const { rt, backend, project } = await setup(cooperative(), {
      thresholds: { maxReviewRounds: 1 },
      settings: { testCommand: [process.execPath, '-e', 'process.exit(1)'] },
    });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Always red' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.blockedReason).toBe('Tests still fail after 1 fix rounds');
    expect(leadCalls(backend, 'implementation')).toHaveLength(2);
  });

  it('blocks for a person after the agents’ exchange rounds; a person’s comment or resume gives them a fresh budget', async () => {
    let fixed = false;
    const { rt, backend, project } = await setup(cooperative({ reviewer: (req) => ({ answer: req.phase === 'implementation' && !fixed ? MAJOR : APPROVE }) }), {
      thresholds: { maxAgentExchangeRounds: 2, maxReviewRounds: 10 },
    });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Ping-pong' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();

    let run = rt.orchestrator.latestRun(item.id)!;
    expect(leadCalls(backend, 'implementation')).toHaveLength(3);
    expect(run.state).toBe('blocked');
    expect(run.agentExchangeCount).toBe(2);
    expect(run.blockedReason).toMatch(/^The agents went back and forth 2 rounds without a decision from a person \(Board settings: agent exchange rounds\)\. Implementation still has blocking review findings/);
    expect(eventsOf(rt, 'run.exchange_limit_reached').map((e) => e.payload.limit)).toEqual([2]);
    expect(rt.workItems.get(item.id).state).toBe('blocked');

    // The scheduler is not a person: resuming does not reset the count, so the next rejection blocks again.
    rt.orchestrator.resume(item.id, 'scheduler');
    await rt.orchestrator.waitForIdle();
    run = rt.orchestrator.latestRun(item.id)!;
    expect(leadCalls(backend, 'implementation')).toHaveLength(4);
    expect(run.state).toBe('blocked');
    expect(run.agentExchangeCount).toBe(2);

    // A person's comment resets it, and reaches the lead.
    rt.conversation.post(item.id, { kind: 'comment', body: 'Use the session cache for this.' }, 'gabor');
    expect(rt.orchestrator.latestRun(item.id)!.agentExchangeCount).toBe(0);
    rt.orchestrator.resume(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    expect(leadCalls(backend, 'implementation')).toHaveLength(7);
    expect(leadCalls(backend, 'implementation').at(-1)!.prompt).toContain('Use the session cache for this.');
    expect(rt.orchestrator.latestRun(item.id)!.agentExchangeCount).toBe(2);

    // A person's resume resets it too; with the fix the run finishes.
    fixed = true;
    rt.orchestrator.resume(item.id, 'gabor');
    expect(rt.orchestrator.latestRun(item.id)!.agentExchangeCount).toBe(0);
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('resets the count when a person decides an approval', async () => {
    let round = 0;
    // The small workflow has one implementation reviewer, so one rejection is one exchange round.
    const { rt, project } = await setup(cooperative({ reviewer: (req) => ({ answer: req.phase === 'implementation' && round++ < 1 ? MAJOR : APPROVE }) }), {
      thresholds: { maxAgentExchangeRounds: 3 },
    });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Gated', approvalPhases: ['implementation'] }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('waiting_approval');
    expect(run.agentExchangeCount).toBe(1);
    rt.orchestrator.decideApproval(rt.orchestrator.approvals(project.id, 'pending')[0]!.id, 'approve', 'gabor');
    expect(rt.orchestrator.latestRun(item.id)!.agentExchangeCount).toBe(0);
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(item.id).state).toBe('done');
  });
});

describe('Board settings — conversation', () => {
  it('gives the agents only the latest comments, oldest first, including those posted before the run', async () => {
    const { rt, backend, project } = await setup(cooperative(), { thresholds: { maxConversationContext: 5 } });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'With notes' }, 'gabor');
    for (let i = 1; i <= 7; i++) rt.conversation.post(item.id, { kind: 'comment', body: `context-note-${i}` }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const prompt = leadCalls(backend, 'implementation')[0]!.prompt;
    expect(prompt).not.toContain('context-note-1');
    expect(prompt).not.toContain('context-note-2');
    const positions = [3, 4, 5, 6, 7].map((i) => prompt.indexOf(`context-note-${i}`));
    expect(positions.every((p) => p > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it('gives all of them within the default of 15', async () => {
    const { rt, backend, project } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'With notes' }, 'gabor');
    for (let i = 1; i <= 16; i++) rt.conversation.post(item.id, { kind: 'comment', body: `note-${String(i).padStart(2, '0')}` }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const prompt = leadCalls(backend, 'implementation')[0]!.prompt;
    expect(prompt).not.toContain('note-01');
    for (let i = 2; i <= 16; i++) expect(prompt).toContain(`note-${String(i).padStart(2, '0')}`);
  });

  it('refuses a comment longer than the project’s limit', async () => {
    const { rt, project } = await setup(cooperative(), { thresholds: { maxCommentLength: 1000 } });
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Short comments' }, 'gabor');
    expect(rt.conversation.post(item.id, { kind: 'comment', body: 'x'.repeat(1000) }, 'gabor').comment.body).toHaveLength(1000);
    expect(() => rt.conversation.post(item.id, { kind: 'comment', body: 'x'.repeat(1001) }, 'gabor'))
      .toThrow('A comment can be at most 1000 characters (Board settings: comment max length); this one has 1001');
    // Surrounding whitespace does not count.
    expect(rt.conversation.post(item.id, { kind: 'comment', body: `  ${'y'.repeat(1000)}  ` }, 'gabor').comment.body).toHaveLength(1000);
    expect(rt.conversation.comments(item.id)).toHaveLength(2);
  });
});

describe('Board settings — active runs', () => {
  it('refuses to start or resume a run beyond the limit', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const script = cooperative({
      lead: async (req) => {
        if (req.phase === 'implementation') {
          await Promise.race([gate, new Promise<void>((resolve) => req.signal.addEventListener('abort', () => resolve(), { once: true }))]);
          writeFileSync(join(req.cwd, `impl-${Math.random()}.txt`), 'x\n');
          return { answer: 'done' };
        }
        return { answer: `# ${req.phase}\n\nok` };
      },
    });
    const { rt, project } = await setup(script, { thresholds: { maxActiveRuns: 1 }, maxConcurrency: 4 });
    const a = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'A' }, 'gabor');
    const b = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'B' }, 'gabor');
    await rt.orchestrator.start(a.id, 'gabor');
    await expect(rt.orchestrator.start(b.id, 'gabor')).rejects.toThrow('This project already has 1 active run, the most its Board settings allow; wait for one to finish or raise "Active runs"');
    expect(rt.orchestrator.latestRun(b.id)).toBeNull();

    // A paused run frees its slot; resuming it needs one again.
    rt.orchestrator.pause(a.id, 'gabor');
    await rt.orchestrator.start(b.id, 'gabor');
    expect(() => rt.orchestrator.resume(a.id, 'gabor')).toThrow(/already has 1 active run/);
    expect(rt.orchestrator.latestRun(a.id)!.state).toBe('paused');

    rt.boardSettings.save(project.id, { maxActiveRuns: 2 }, 'gabor');
    rt.orchestrator.resume(a.id, 'gabor');
    release();
    await rt.orchestrator.waitForIdle();
    expect([rt.workItems.get(a.id).state, rt.workItems.get(b.id).state]).toEqual(['done', 'done']);
  });

  it('keeps planned work in Ready while the project is at the limit and starts it as runs finish', async () => {
    const plan = JSON.stringify({ items: [
      { key: 'a', title: 'First', type: 'subtask' },
      { key: 'b', title: 'Second', type: 'subtask' },
      { key: 'c', title: 'Third', type: 'subtask' },
    ] });
    const running = new Set<string>();
    let peak = 0;
    const script = cooperative({
      lead: async (req) => {
        if (req.phase === 'planning') return { answer: plan };
        running.add(req.cwd);
        peak = Math.max(peak, running.size);
        await new Promise((resolve) => setTimeout(resolve, 30));
        running.delete(req.cwd);
        if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}-${Math.random()}.txt`), 'x\n');
        return { answer: `# ${req.phase}\n\nok` };
      },
    });
    const { rt, project } = await setup(script, { thresholds: { maxActiveRuns: 1 }, maxConcurrency: 4 });
    const epic = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Three at once', description: 'Three independent items.' }, 'gabor');
    await rt.orchestrator.start(epic.id, 'gabor');
    // Each child starts only when the previous one finished.
    await waitUntil(rt, () => rt.workItems.get(epic.id).state === 'done');
    const children = rt.workItems.children(epic.id);
    expect(children.map((c) => [c.title, c.state])).toEqual([['First', 'done'], ['Second', 'done'], ['Third', 'done']]);
    expect(rt.workItems.get(epic.id).state).toBe('done');
    expect(peak).toBe(1);
    const deferred = eventsOf(rt, 'run.autostart_deferred');
    expect(new Set(deferred.map((e) => e.payload.workItemId))).toEqual(new Set([children[1]!.id, children[2]!.id]));
    expect(deferred[0]!.payload.reason).toBe('the project already has 1 active runs (Board settings: tasks at once)');
    expect(eventsOf(rt, 'run.autostart_failed')).toEqual([]);
    expect(eventsOf(rt, 'run.started').filter((e) => e.actor === 'orchestrator')).toHaveLength(3);
  });

  it('at recovery starts the work queued in Ready, highest priority first; the Backlog only after a finished task', async () => {
    const { rt, project } = await setup(cooperative(), { thresholds: { maxActiveRuns: 1 } });
    const ready = (title: string, priority: 'low' | 'urgent') => {
      const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title, priority }, 'gabor');
      rt.workItems.transition(item.id, 'ready', { actor: 'gabor' });
      return item;
    };
    const low = ready('Low', 'low');
    const urgent = ready('Urgent', 'urgent');
    const backlog = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'In the backlog' }, 'gabor');
    rt.orchestrator.recover();
    await waitUntil(rt, () => rt.workItems.get(backlog.id).state === 'done');
    expect(eventsOf(rt, 'run.started').map((e) => e.payload.workItemId)).toEqual([urgent.id, low.id, backlog.id]);
    expect(eventsOf(rt, 'run.pulled_from_backlog').map((e) => e.payload.workItemId)).toEqual([backlog.id]);
  });

  it('pulls nothing from the Backlog at recovery while no task has finished', async () => {
    const { rt, project } = await setup();
    const backlog = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Waiting' }, 'gabor');
    rt.orchestrator.recover();
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(backlog.id)).toBeNull();
    expect(rt.workItems.get(backlog.id).state).toBe('backlog');
  });
});

describe('Board settings — auto-archive', () => {
  it('archives work that has been done longer than the project’s limit', async () => {
    const { rt, project } = await setup();
    const old = finish(rt, rt.workItems.create({ projectId: project.id, type: 'task', title: 'Old' }, 'gabor').id);
    const recent = finish(rt, rt.workItems.create({ projectId: project.id, type: 'task', title: 'Recent' }, 'gabor').id);
    const open = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Open' }, 'gabor');
    ageItem(rt, old.id, 25);
    ageItem(rt, recent.id, 5);
    ageItem(rt, open.id, 400);

    expect(rt.boardSettings.autoArchiveDone()).toEqual([old.id]);
    expect(rt.workItems.get(old.id).archivedAt).not.toBeNull();
    expect(rt.workItems.get(recent.id).archivedAt).toBeNull();
    expect(rt.workItems.get(open.id).archivedAt).toBeNull();
    const archived = eventsOf(rt, 'work_item.archived');
    expect(archived.map((e) => [e.payload.workItemId, e.actor])).toEqual([[old.id, 'system']]);

    // A shorter limit takes the recent one on the next pass; nothing is archived twice.
    rt.boardSettings.save(project.id, { autoArchiveDoneDays: 3 }, 'gabor');
    expect(rt.boardSettings.autoArchiveDone()).toEqual([recent.id]);
    expect(rt.boardSettings.autoArchiveDone()).toEqual([]);
    expect(rt.workItems.list(project.id).map((i) => i.title)).toEqual(['Open']);
    expect(rt.workItems.list(project.id, { archived: true }).map((i) => i.title).sort()).toEqual(['Old', 'Recent']);
  });

  it('keeps a done item whose subtask is still open, archives a finished subtask of open work alone, and a finished tree together', async () => {
    const { rt, project } = await setup();
    const parent = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Parent' }, 'gabor');
    const openChild = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Open child', parentId: parent.id }, 'gabor');
    finish(rt, parent.id);
    ageItem(rt, parent.id, 30);

    const work = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Open work' }, 'gabor');
    const doneChild = finish(rt, rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Done child', parentId: work.id }, 'gabor').id);
    ageItem(rt, doneChild.id, 30);

    const tree = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Tree' }, 'gabor');
    const leaf = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Leaf', parentId: tree.id }, 'gabor');
    finish(rt, leaf.id);
    finish(rt, tree.id);
    ageItem(rt, leaf.id, 30);
    ageItem(rt, tree.id, 30);

    expect(rt.boardSettings.autoArchiveDone().sort()).toEqual([doneChild.id, tree.id, leaf.id].sort());
    expect(rt.workItems.onBoard(parent.id)).toBe(true);
    expect(rt.workItems.onBoard(openChild.id)).toBe(true);
    expect(rt.workItems.onBoard(work.id)).toBe(true);
    // The tree went to the archive in one move, so restoring it brings the leaf back too.
    expect(eventsOf(rt, 'work_item.archived').find((e) => e.payload.workItemId === tree.id)!.payload.workItemIds).toEqual([tree.id, leaf.id]);
  });

  it('runs at startup and then every hour, and stops with the runtime', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { rt, project } = await setup();
    const first = finish(rt, rt.workItems.create({ projectId: project.id, type: 'task', title: 'First' }, 'gabor').id);
    ageItem(rt, first.id, 21);
    rt.boardSettings.start();
    expect(rt.workItems.onBoard(first.id)).toBe(false);

    const second = finish(rt, rt.workItems.create({ projectId: project.id, type: 'task', title: 'Second' }, 'gabor').id);
    ageItem(rt, second.id, 21);
    vi.advanceTimersByTime(59 * 60_000);
    expect(rt.workItems.onBoard(second.id)).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(rt.workItems.onBoard(second.id)).toBe(false);

    rt.boardSettings.stop();
    const third = finish(rt, rt.workItems.create({ projectId: project.id, type: 'task', title: 'Third' }, 'gabor').id);
    ageItem(rt, third.id, 21);
    vi.advanceTimersByTime(2 * 3_600_000);
    expect(rt.workItems.onBoard(third.id)).toBe(true);
  });
});

describe('Board settings — agent capacity, queue and columns', () => {
  /** Reviewers reject the implementation of work items whose title is in `titles`. */
  const rejecting = (titles: string[]): ScriptFn => cooperative({
    reviewer: (req) => {
      const title = /Work item \([^)]*\): (.+)/.exec(req.prompt)?.[1] ?? '';
      return { answer: req.phase === 'implementation' && titles.includes(title) ? MAJOR : APPROVE };
    },
  });

  it('stores the switches like the limits: defaults, only differences, true or false only', async () => {
    const { rt, project } = await setup();
    expect(rt.boardSettings.get(project.id).options).toEqual({ autoPullBacklog: true, reviewColumn: false, deployColumn: false, desktopApps: false });
    rt.boardSettings.save(project.id, { autoPullBacklog: false, reviewColumn: true, maxActiveRuns: 3 }, 'gabor');
    expect(rt.projects.get(project.id).settings).toEqual({ boardThresholds: { maxActiveRuns: 3 }, boardOptions: { autoPullBacklog: false, reviewColumn: true } });
    expect(eventsOf(rt, 'project.board_settings_changed')[0]!.payload.changes).toEqual({
      maxActiveRuns: { from: 10, to: 3 }, autoPullBacklog: { from: true, to: false }, reviewColumn: { from: false, to: true },
    });
    expect(() => rt.boardSettings.save(project.id, { deployColumn: 1 }, 'gabor')).toThrow('deployColumn must be true or false');
    expect(() => rt.boardSettings.save(project.id, { maxActiveRuns: true }, 'gabor')).toThrow(/whole number/);
    rt.boardSettings.save(project.id, { autoPullBacklog: true, reviewColumn: false }, 'gabor');
    expect(rt.projects.get(project.id).settings).toEqual({ boardThresholds: { maxActiveRuns: 3 } });
  });

  it('queues work in Ready at the limit; a blocked run does not count, so the queue moves on', async () => {
    const { rt, project } = await setup(rejecting(['Stuck']), { thresholds: { maxActiveRuns: 1, maxAgentExchangeRounds: 1 } });
    const stuck = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Stuck' }, 'gabor');
    const next = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Next' }, 'gabor');
    await rt.orchestrator.start(stuck.id, 'gabor');
    const queued = await rt.orchestrator.startOrQueue(next.id, 'gabor');
    expect(queued).toMatchObject({ queued: true, workItem: { id: next.id, state: 'ready' } });
    expect(eventsOf(rt, 'run.queued').map((e) => e.payload)).toEqual([{ workItemId: next.id, limit: 1 }]);
    await waitUntil(rt, () => rt.workItems.get(next.id).state === 'done');
    expect(rt.orchestrator.latestRun(stuck.id)!.state).toBe('blocked');
    expect(rt.workItems.get(next.id).state).toBe('done');
    const blockedAt = eventsOf(rt, 'run.blocked')[0]!.id!;
    expect(eventsOf(rt, 'run.started').find((e) => e.payload.workItemId === next.id)!.id!).toBeGreaterThan(blockedAt);
    // Under the limit it simply starts.
    const free = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Free' }, 'gabor');
    expect('queued' in await rt.orchestrator.startOrQueue(free.id, 'gabor')).toBe(false);
    await rt.orchestrator.waitForIdle();
  });

  it('after a finished task pulls the next Backlog task by priority, never a Sentry bug, and only with the switch on', async () => {
    for (const autoPullBacklog of [true, false]) {
      const { rt, project } = await setup(cooperative(), { thresholds: { maxActiveRuns: 1 } });
      if (!autoPullBacklog) rt.boardSettings.save(project.id, { autoPullBacklog }, 'gabor');
      const first = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'First' }, 'gabor');
      const low = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Low', priority: 'low' }, 'gabor');
      const urgent = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Urgent', priority: 'urgent' }, 'gabor');
      const bug = rt.workItems.create({ projectId: project.id, type: 'bug', title: 'Sentry bug', priority: 'urgent', source: 'sentry' }, 'sentry');
      await rt.orchestrator.start(first.id, 'gabor');
      await waitUntil(rt, () => !autoPullBacklog || rt.workItems.get(low.id).state === 'done');
      await rt.orchestrator.waitForIdle();
      const started = eventsOf(rt, 'run.started').map((e) => e.payload.workItemId);
      if (autoPullBacklog) {
        expect(started).toEqual([first.id, urgent.id, low.id]);
        expect(eventsOf(rt, 'run.pulled_from_backlog').map((e) => e.payload.workItemId)).toEqual([urgent.id, low.id]);
      } else {
        expect(started).toEqual([first.id]);
        expect([low.id, urgent.id].map((id) => rt.workItems.get(id).state)).toEqual(['backlog', 'backlog']);
      }
      expect(rt.workItems.get(bug.id).state).toBe('backlog');
      for (const r of runtimes.splice(0)) r.close();
      cleanup(dir!);
    }
  });

  it('does not pull from the Backlog when a run blocks instead of finishing', async () => {
    const { rt, project } = await setup(rejecting(['Stuck']), { thresholds: { maxActiveRuns: 1, maxAgentExchangeRounds: 1 } });
    const stuck = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Stuck' }, 'gabor');
    const waiting = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Waiting' }, 'gabor');
    await rt.orchestrator.start(stuck.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rt.orchestrator.latestRun(stuck.id)!.state).toBe('blocked');
    expect(rt.orchestrator.latestRun(waiting.id)).toBeNull();
  });

  it('with the Review column, finished work waits for a person before Done; changes go back to the code', async () => {
    const { rt, backend, project } = await setup(cooperative(), { thresholds: { maxActiveRuns: 1 } });
    rt.boardSettings.save(project.id, { reviewColumn: true, autoPullBacklog: false }, 'gabor');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Reviewed' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    let run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('waiting_approval');
    expect(rt.workItems.get(item.id).state).toBe('waiting_approval');
    const requested = eventsOf(rt, 'approval.requested');
    expect(requested.map((e) => [e.payload.phase, e.payload.finalReview])).toEqual([['testing', true]]);
    const card = () => boardSnapshot(rt, project.id).cards.find((c) => c.id === item.id)!;
    expect(card().reviewPending).toBe(true);
    const approval = () => rt.orchestrator.approvals(project.id, 'pending')[0]!;
    expect(approval().summary).toContain('Review before Done.');

    rt.orchestrator.decideApproval(approval().id, 'request_changes', 'gabor', 'Rename the endpoint to /health.');
    expect(card().reviewPending).toBe(false);
    await rt.orchestrator.waitForIdle();
    run = rt.orchestrator.latestRun(item.id)!;
    expect(leadCalls(backend, 'implementation')).toHaveLength(2);
    expect(leadCalls(backend, 'implementation')[1]!.prompt).toContain('Rename the endpoint to /health.');
    expect(rt.orchestrator.attempts(run.id).map((a) => a.phase)).toEqual(['implementation', 'testing', 'implementation', 'testing']);
    expect(run.state).toBe('waiting_approval');
    expect(card().reviewPending).toBe(true);

    rt.orchestrator.decideApproval(approval().id, 'approve', 'gabor');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(item.id).state).toBe('done');
    expect(card().reviewPending).toBe(false);
  });

  it('an agent whose work waits in Review pulls the next task; an epic needs no review', async () => {
    const plan = JSON.stringify({ items: [{ key: 'a', title: 'Planned', type: 'subtask' }] });
    const { rt, project } = await setup(cooperative({
      lead: (req) => (req.phase === 'planning' ? { answer: plan } : req.mode === 'workspace_write'
        ? (writeFileSync(join(req.cwd, `${req.phase}-${Math.random()}.txt`), 'x\n'), { answer: 'done' })
        : { answer: `# ${req.phase}\n\nok` }),
    }), { thresholds: { maxActiveRuns: 1 }, settings: { autoStartPlanned: false } });
    rt.boardSettings.save(project.id, { reviewColumn: true }, 'gabor');
    const first = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'First' }, 'gabor');
    const second = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Second' }, 'gabor');
    await rt.orchestrator.start(first.id, 'gabor');
    await waitUntil(rt, () => rt.workItems.get(second.id).state === 'waiting_approval');
    expect([first.id, second.id].map((id) => rt.workItems.get(id).state)).toEqual(['waiting_approval', 'waiting_approval']);

    const epic = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Epic', description: 'Split the work.' }, 'gabor');
    await rt.orchestrator.start(epic.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(epic.id)!.state).toBe('completed');
    expect(rt.workItems.children(epic.id).map((c) => c.title)).toEqual(['Planned']);
  });

  it('over HTTP: saves the switches, and a start at the limit queues the card in Ready', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { rt, project } = await setup(cooperative({
      lead: async (req) => {
        await gate;
        if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}-${Math.random()}.txt`), 'x\n');
        return { answer: `# ${req.phase}\n\nok` };
      },
    }));
    const { base, token } = await serve(rt);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const patched = await fetch(`${base}/api/projects/${project.id}/board-settings`, { method: 'PATCH', headers, body: JSON.stringify({ maxActiveRuns: 1, reviewColumn: true, deployColumn: true }) });
    expect(((await patched.json()) as any).options).toEqual({ autoPullBacklog: true, reviewColumn: true, deployColumn: true, desktopApps: false });
    expect((await fetch(`${base}/api/projects/${project.id}/board-settings`, { method: 'PATCH', headers, body: JSON.stringify({ reviewColumn: 'yes' }) })).status).toBe(400);

    const a = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'A' }, 'gabor');
    const b = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'B' }, 'gabor');
    const start = (id: string, body: unknown) => fetch(`${base}/api/work-items/${id}/start`, { method: 'POST', headers, body: JSON.stringify(body) });
    expect((await start(a.id, { queue: true })).status).toBe(201);
    expect((await start(b.id, {})).status).toBe(409);
    const queued = await start(b.id, { queue: true });
    expect(queued.status).toBe(201);
    expect(((await queued.json()) as any)).toMatchObject({ queued: true, workItem: { state: 'ready' } });
    release();
    await waitUntil(rt, () => rt.workItems.get(b.id).state === 'waiting_approval');
    const cards = boardSnapshot(rt, project.id).cards;
    expect(cards.filter((c) => c.reviewPending).map((c) => c.title).sort()).toEqual(['A', 'B']);
  });

  it('publishes live events in id order while pulling work, so the board stream misses none', async () => {
    const { rt, project } = await setup(cooperative(), { thresholds: { maxActiveRuns: 1 } });
    rt.boardSettings.save(project.id, { reviewColumn: true }, 'gabor');
    const live: number[] = [];
    const unsubscribe = rt.events.subscribe((e) => live.push(e.id));
    const first = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'First', description: 'x' }, 'gabor');
    const pulled = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Pulled', description: 'x' }, 'gabor');
    await rt.orchestrator.start(first.id, 'gabor');
    await waitUntil(rt, () => rt.workItems.get(pulled.id).state === 'waiting_approval');
    unsubscribe();
    expect(eventsOf(rt, 'run.pulled_from_backlog').map((e) => e.payload.workItemId)).toEqual([pulled.id]);
    expect(live).toEqual([...live].sort((a, b) => a - b));
    const stored = rt.events.readAfter({ after: live[0]! - 1, limit: 10_000 }).map((e) => e.id).filter((id) => id <= live.at(-1)!);
    expect(live).toEqual(stored);
  });

  it('marks work merged into the default branch for the Deploy column', async () => {
    const { rt, project } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Ship it' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const card = () => boardSnapshot(rt, project.id).cards.find((c) => c.id === item.id)!;
    expect(card()).toMatchObject({ state: 'done', integrated: false, reviewPending: false });
    const result = await rt.integration.integrate(item.id, 'gabor');
    expect(result.state).toBe('completed');
    expect(card().integrated).toBe(true);
  });
});
