/**
 * Acceptance run with the REAL agent CLIs (MASTER-PRD "Acceptance criteria", DELIVERY-PLAN
 * release gate). THIS COSTS REAL QUOTA: about 40–80 agent runs on the cheapest models
 * (Claude Code haiku, Codex gpt-5.6-luna, Antigravity gemini-3.8-flash-low), capped at
 * --max-runs (default 85), after which remaining runs are cancelled.
 *
 *   npm run acceptance                         all scenarios
 *   npm run acceptance -- --scenarios S1,S2    a subset (S5 needs S1's integrated code)
 *
 * It starts the runtime as a child process (`orqestria start`, ORQESTRIA_BACKEND=cli) with its own
 * data folder under .scratch/acceptance-<timestamp>, creates a sample CommonJS repository and a
 * five-agent team, and drives everything through the HTTP API, as the UI would. Checks read the
 * SQLite database read-only. Results go to results.json in that folder; runtime logs next to it.
 *
 *   S1  task template end to end, Knowledge Base write points, integration into main
 *   S2  approval gate pauses exactly where configured
 *   S3  runtime killed (SIGKILL) during an agent run: orphan stopped, no duplicate work
 *   S4  epic planned into dependent subtasks that start by themselves and run in parallel
 *   S5  signed Sentry delivery creates one Bug, investigated up to the fix plan
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { groupAlive } from '../packages/providers/src/index.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const SCENARIOS = (arg('scenarios') ?? 'S1,S2,S3,S4,S5').split(',').map((s) => s.trim().toUpperCase());
const MAX_RUNS = Number(arg('max-runs') ?? 85);
const STAMP = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
const BASE = join(ROOT, '.scratch', `acceptance-${STAMP}`);
const HOME = join(BASE, 'home');
const REPO = join(BASE, 'strings');
const DB_PATH = join(HOME, 'orqestria.db');
const SENTRY_SECRET = `acceptance-${STAMP}-webhook`;

type Check = { name: string; ok: boolean; detail?: unknown };
interface ScenarioResult { id: string; title: string; ok: boolean; checks: Check[]; notes: string[]; startedAt: string; finishedAt?: string; error?: string }

const results: ScenarioResult[] = [];
let runtime: ChildProcess | null = null;
let runtimeIndex = 0;
let port = 0;
let token = '';
let projectId = '';

function log(message: string): void {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${message}`);
}

// ------------------------------------------------------------------ runtime and API

async function freePort(): Promise<number> {
  return new Promise((done) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => done(p));
    });
  });
}

async function startRuntime(): Promise<void> {
  runtimeIndex += 1;
  const out = openSync(join(BASE, `runtime-${runtimeIndex}.log`), 'a');
  runtime = spawn(process.execPath, [join(ROOT, 'bin/orqestria.mjs'), 'start', '--port', String(port)], {
    cwd: ROOT,
    // ACCEPTANCE_BACKEND=scripted tests this script itself without model calls (content checks then fail by design).
    env: { ...process.env, ORQESTRIA_HOME: HOME, ORQESTRIA_BACKEND: process.env.ACCEPTANCE_BACKEND ?? 'cli' },
    stdio: ['ignore', out, out],
  });
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    if (await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false)) {
      token = readFileSync(join(HOME, 'token'), 'utf8').trim();
      log(`runtime ${runtimeIndex} up on port ${port} (pid ${runtime.pid})`);
      return;
    }
  }
  throw new Error('the runtime did not become healthy');
}

async function stopRuntime(signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  if (!runtime || runtime.exitCode !== null) return;
  const exited = new Promise((r) => runtime!.once('exit', r));
  runtime.kill(signal);
  await exited;
  runtime = null;
}

async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), 'X-Orqestria-Actor': 'acceptance' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  const json = text ? JSON.parse(text) : null;
  if (!response.ok) throw new Error(`${method} ${path} → ${response.status}: ${JSON.stringify(json?.error ?? json)}`);
  return json as T;
}

function db<T>(fn: (d: DatabaseSync) => T): T {
  const d = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    return fn(d);
  } finally {
    d.close();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function executionCount(): number {
  return db((d) => (d.prepare('SELECT count(*) AS n FROM executions').get() as { n: number }).n);
}

/** Waits for a condition, cancelling everything when the run ceiling is reached. */
async function waitFor<T>(label: string, fn: () => Promise<T | null | undefined | false>, timeoutMs: number, everyMs = 5000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last = 0;
  for (;;) {
    const value = await fn();
    if (value) return value;
    const runs = executionCount();
    if (runs >= MAX_RUNS) throw new Error(`run ceiling of ${MAX_RUNS} agent runs reached while waiting for ${label}`);
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    if (Date.now() - last > 60_000) {
      log(`… waiting for ${label} (${runs} agent runs so far)`);
      last = Date.now();
    }
    await sleep(everyMs);
  }
}

async function item(id: string): Promise<{ id: string; state: string; title: string }> {
  return api('GET', `/api/work-items/${id}`);
}

async function waitForState(id: string, states: string[], timeoutMs: number): Promise<string> {
  return waitFor(`${id.slice(0, 8)} in ${states.join('/')}`, async () => {
    const it = await item(id);
    if (states.includes(it.state)) return it.state;
    if (['blocked', 'failed', 'cancelled'].includes(it.state) && !states.includes(it.state)) {
      const run = await api('GET', `/api/work-items/${id}/run`);
      throw new Error(`work item ${it.title} is ${it.state}: ${run?.blockedReason ?? 'no reason'}`);
    }
    return null;
  }, timeoutMs);
}

function events(type?: string): Array<{ id: number; type: string; payload: any; actor: string; createdAt: string }> {
  return db((d) => (d.prepare(`SELECT id, type, payload, actor, created_at FROM events WHERE (? IS NULL OR type = ?) ORDER BY id`).all(type ?? null, type ?? null) as Array<{ id: number; type: string; payload: string; actor: string; created_at: string }>)
    .map((e) => ({ id: e.id, type: e.type, payload: JSON.parse(e.payload), actor: e.actor, createdAt: e.created_at })));
}

async function scenario(id: string, title: string, body: (r: ScenarioResult) => Promise<void>): Promise<void> {
  if (!SCENARIOS.includes(id)) return;
  const r: ScenarioResult = { id, title, ok: false, checks: [], notes: [], startedAt: new Date().toISOString() };
  results.push(r);
  log(`=== ${id} ${title}`);
  try {
    await body(r);
  } catch (error) {
    r.error = error instanceof Error ? error.message : String(error);
    log(`${id} error: ${r.error}`);
  }
  r.finishedAt = new Date().toISOString();
  r.ok = !r.error && r.checks.every((c) => c.ok);
  log(`=== ${id} ${r.ok ? 'PASSED' : 'FAILED'} (${r.checks.filter((c) => c.ok).length}/${r.checks.length} checks)`);
  for (const c of r.checks.filter((x) => !x.ok)) log(`   ✗ ${c.name} ${JSON.stringify(c.detail ?? '')}`);
  save();
}

function check(r: ScenarioResult, name: string, ok: boolean, detail?: unknown): void {
  r.checks.push({ name, ok, ...(detail !== undefined ? { detail } : {}) });
}

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: REPO, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
}

function nodeTest(cwd: string): { ok: boolean; output: string } {
  try {
    return { ok: true, output: execFileSync(process.execPath, ['--test'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 }).slice(-400) };
  } catch (error) {
    return { ok: false, output: String((error as { stdout?: string }).stdout ?? error).slice(-800) };
  }
}

// ------------------------------------------------------------------ setup

function makeRepo(): void {
  mkdirSync(join(REPO, 'test'), { recursive: true });
  writeFileSync(join(REPO, 'package.json'), `${JSON.stringify({ name: 'strings', version: '1.0.0', private: true, type: 'commonjs', scripts: { test: 'node --test' } }, null, 2)}\n`);
  writeFileSync(join(REPO, 'README.md'), '# strings\n\nSmall string helpers (CommonJS, no dependencies). Tests: `node --test`.\n');
  writeFileSync(join(REPO, 'test', 'package.test.js'), "const test = require('node:test');\nconst assert = require('node:assert');\n\ntest('package.json is CommonJS', () => {\n  assert.strictEqual(require('../package.json').type, 'commonjs');\n});\n");
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: REPO });
  git('add', '.');
  git('-c', 'user.name=acceptance', '-c', 'user.email=acceptance@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Initial commit');
}

const TEAM = [
  { name: 'Leo', role: 'Lead developer', provider: 'claude-code', preferredModel: 'haiku', persona: { expertise: 'JavaScript, Node, testing', mustDo: 'Keep changes small and tested' } },
  { name: 'Orion', role: 'Software architect and planner', provider: 'claude-code', preferredModel: 'haiku', persona: { expertise: 'System design, decomposition' } },
  { name: 'Maya', role: 'Code reviewer and product analyst', provider: 'codex', preferredModel: 'gpt-5.6-luna', persona: { expertise: 'Specifications, code review' } },
  { name: 'Nova', role: 'QA reviewer and researcher', provider: 'antigravity', preferredModel: 'gemini-3.8-flash-low', persona: { expertise: 'Testing, edge cases' } },
  { name: 'Cleo', role: 'Technical writer and documentation', provider: 'codex', preferredModel: 'gpt-5.6-luna', persona: { expertise: 'Clear developer documentation' } },
];

// ------------------------------------------------------------------ scenarios

let s1Item = '';

async function s1(r: ScenarioResult): Promise<void> {
  const it = await api('POST', `/api/projects/${projectId}/work-items`, {
    type: 'task',
    title: 'Add slugify(text)',
    description: 'Add src/slugify.js (CommonJS, module.exports = { slugify }) and test/slugify.test.js using node:test and node:assert. slugify lowercases, removes accents (é → e), turns every run of non-alphanumeric characters into one hyphen and trims hyphens at both ends. Keep it small; no dependencies.',
    acceptance: ['slugify("Hello, World!") returns "hello-world"', 'slugify("  Árvíztűrő tükörfúrógép ") returns "arvizturo-tukorfurogep"', 'node --test passes'],
  });
  s1Item = it.id;
  await api('POST', `/api/work-items/${it.id}/start`, { maxExecutions: 24 });
  await waitForState(it.id, ['done'], 50 * 60_000);
  const run = await api('GET', `/api/work-items/${it.id}/run`);
  check(r, 'run completed', run.state === 'completed', run.state);
  const docs = await api<Array<{ id: string; canonicalKey: string; docType: string; currentVersion: number }>>('GET', `/api/projects/${projectId}/knowledge`);
  const mine = docs.filter((d) => d.canonicalKey.endsWith(it.id) || d.canonicalKey.includes(`:${it.id}:`));
  const types = [...new Set(mine.map((d) => d.docType))].sort();
  check(r, 'KB has spec, architecture, implementation plan and implementation note', ['architecture', 'impl_note', 'impl_plan', 'spec'].every((t) => types.includes(t)), types);
  r.notes.push(`ADR documents: ${mine.filter((d) => d.docType === 'adr').length}`);
  const spec = mine.find((d) => d.docType === 'spec');
  const architecture = mine.find((d) => d.docType === 'architecture');
  const all = events();
  const specRevised = all.find((e) => e.type === 'knowledge.revised' && e.payload.documentId === spec?.id);
  const designStarted = all.find((e) => e.type === 'run.phase_started' && e.payload.phase === 'design' && (e.payload.workItemId ?? it.id) === it.id);
  check(r, 'the approved specification is in the KB before design starts', Boolean(specRevised && designStarted && specRevised.id < designStarted.id), { specRevised: specRevised?.id, designStarted: designStarted?.id });
  const attempts = run.attempts as Array<{ phase: string; attempt: number; contextRefs: Array<{ documentId: string; version: number }>; reviews: Array<{ verdict: string }> }>;
  const design = attempts.filter((a) => a.phase === 'design');
  check(r, 'design attempts record the specification revision they used', design.length > 0 && design.every((a) => a.contextRefs.some((c) => c.documentId === spec?.id)), design.map((a) => a.contextRefs));
  const plan = attempts.filter((a) => a.phase === 'implementation_plan');
  check(r, 'implementation plan attempts record the architecture revision', plan.length > 0 && plan.every((a) => a.contextRefs.some((c) => c.documentId === architecture?.id)));
  const tests = all.filter((e) => e.type === 'tests.finished' && e.payload.workItemId === it.id);
  check(r, 'the project tests ran and passed in the task worktree', tests.length > 0 && tests.at(-1)!.payload.passed === true, tests.map((t) => t.payload.passed));
  r.notes.push(`attempts per phase: ${JSON.stringify(attempts.reduce<Record<string, number>>((m, a) => ({ ...m, [a.phase]: (m[a.phase] ?? 0) + 1 }), {}))}`);
  const integration = await api('POST', `/api/work-items/${it.id}/integrate`);
  check(r, 'integration into main completed', integration.state === 'completed', { state: integration.state, details: integration.details });
  const onMain = nodeTest(REPO);
  check(r, 'node --test passes on main after integration', onMain.ok && existsSync(join(REPO, 'src', 'slugify.js')), onMain.output);
}

async function s2(r: ScenarioResult): Promise<void> {
  const it = await api('POST', `/api/projects/${projectId}/work-items`, {
    type: 'subtask',
    title: 'Add clamp(n, min, max)',
    description: 'Add src/clamp.js (CommonJS, module.exports = { clamp }) and test/clamp.test.js with node:test.',
    acceptance: ['clamp(5, 0, 3) returns 3', 'clamp(-1, 0, 3) returns 0', 'node --test passes'],
    approvalPhases: ['implementation'],
  });
  await api('POST', `/api/work-items/${it.id}/start`, { maxExecutions: 10 });
  await waitForState(it.id, ['waiting_approval'], 25 * 60_000);
  const pending = await api<Array<{ id: string; phase: string; runId: string }>>('GET', `/api/projects/${projectId}/approvals?state=pending`);
  const approval = pending.find((p) => p.phase === 'implementation');
  check(r, 'the run waits for approval at implementation', Boolean(approval), pending.map((p) => p.phase));
  const before = await api('GET', `/api/work-items/${it.id}/run`);
  check(r, 'nothing after implementation has started', !(before.attempts as Array<{ phase: string }>).some((a) => a.phase !== 'implementation'), (before.attempts as Array<{ phase: string }>).map((a) => a.phase));
  await api('POST', `/api/approvals/${approval!.id}/decision`, { decision: 'approve' });
  await waitForState(it.id, ['done'], 25 * 60_000);
  const after = await api('GET', `/api/work-items/${it.id}/run`);
  check(r, 'after approval the run completes', after.state === 'completed', after.state);
}

async function s3(r: ScenarioResult): Promise<void> {
  const it = await api('POST', `/api/projects/${projectId}/work-items`, {
    type: 'subtask',
    title: 'Add capitalize(text)',
    description: 'Add src/capitalize.js (CommonJS, module.exports = { capitalize }) and test/capitalize.test.js with node:test.',
    acceptance: ['capitalize("hello world") returns "Hello world"', 'capitalize("") returns ""', 'node --test passes'],
  });
  await api('POST', `/api/work-items/${it.id}/start`, { maxExecutions: 10 });
  const running = await waitFor('a running lead execution with a process group', async () => db((d) => d.prepare(`
    SELECT e.id, e.pgid, e.provider, e.step_key FROM executions e JOIN runs r ON r.id = e.run_id
    WHERE r.work_item_id = ? AND e.role = 'lead' AND e.state = 'running' AND e.pgid IS NOT NULL
  `).get(it.id) as { id: string; pgid: number; provider: string; step_key: string } | undefined), 10 * 60_000, 500);
  await sleep(4000);
  const aliveBefore = groupAlive(running.pgid);
  log(`S3: killing the runtime (SIGKILL) while ${running.provider} runs as pgid ${running.pgid} (alive: ${aliveBefore})`);
  await stopRuntime('SIGKILL');
  await sleep(500);
  const orphanAfterKill = groupAlive(running.pgid);
  // A CLI may also end by itself when its output pipe closes; only an orphan that lived on can be stopped.
  r.notes.push(`the ${running.provider} CLI ${orphanAfterKill ? 'outlived' : 'did not outlive'} the killed runtime (alive before the kill: ${aliveBefore})`);
  await startRuntime();
  await waitFor('no process of the interrupted run to be left', async () => !groupAlive(running.pgid), 30_000, 500);
  const stoppedEvent = events('execution.orphan_stopped').find((e) => e.payload.executionId === running.id);
  if (orphanAfterKill) check(r, 'recovery stopped the orphaned CLI before re-running the attempt', Boolean(stoppedEvent?.payload.stopped), stoppedEvent?.payload);
  check(r, 'no process of the interrupted run is left', !groupAlive(running.pgid));
  const state = db((d) => (d.prepare('SELECT state FROM executions WHERE id = ?').get(running.id) as { state: string }).state);
  check(r, 'the interrupted execution is marked interrupted', state === 'interrupted', state);
  await waitForState(it.id, ['done'], 30 * 60_000);
  const dupes = db((d) => d.prepare(`
    SELECT e.step_key, count(*) AS n FROM executions e JOIN runs r ON r.id = e.run_id
    WHERE r.work_item_id = ? AND e.state = 'succeeded' GROUP BY e.step_key HAVING n > 1
  `).all(it.id));
  check(r, 'no step has two successful executions', dupes.length === 0, dupes);
  const run = await api('GET', `/api/work-items/${it.id}/run`);
  check(r, 'the run completes after the restart', run.state === 'completed', run.state);
}

async function s4(r: ScenarioResult): Promise<void> {
  const epic = await api('POST', `/api/projects/${projectId}/work-items`, {
    type: 'epic',
    title: 'truncate and padCenter helpers, documented',
    description: 'Plan exactly three items, each with "type": "subtask" (they use the short implementation → testing → documentation workflow): (1) "Add truncate(text, max)": src/truncate.js (CommonJS) returning text cut to max characters with "…" appended when cut, plus test/truncate.test.js; (2) "Add padCenter(text, width)": src/padCenter.js (CommonJS) centring text with spaces, plus test/padCenter.test.js; (3) "Document truncate and padCenter": a README.md section for both functions, which depends on (1) and (2). Subtasks (1) and (2) are independent of each other.',
    acceptance: ['three subtasks, the documentation one depends on the other two', 'node --test passes'],
  });
  await api('POST', `/api/work-items/${epic.id}/start`, { maxExecutions: 6 });
  await waitFor('the plan to be applied', async () => events('plan.applied').find((e) => e.payload.workItemId === epic.id), 25 * 60_000);
  const children = await waitFor('planned children', async () => {
    const list = (await api<Array<{ id: string; parentId: string | null; title: string }>>('GET', `/api/projects/${projectId}/work-items`)).filter((w) => w.parentId === epic.id);
    return list.length ? list : null;
  }, 60_000, 1000);
  r.notes.push(`planned: ${children.map((c) => c.title).join(' | ')}`);
  const deps = db((d) => d.prepare(`SELECT work_item_id, depends_on_id FROM work_item_dependencies WHERE work_item_id IN (${children.map(() => '?').join(',')})`).all(...children.map((c) => c.id)) as Array<{ work_item_id: string; depends_on_id: string }>);
  const dependent = children.filter((c) => deps.some((d) => d.work_item_id === c.id));
  const independent = children.filter((c) => !deps.some((d) => d.work_item_id === c.id));
  check(r, 'the plan has three subtasks: two independent, one depending on both', children.length === 3 && independent.length === 2 && dependent.length === 1 && deps.filter((d) => d.work_item_id === dependent[0]!.id).length === 2, { children: children.map((c) => c.title), deps });
  let stuck: Error | null = null;
  try {
    await waitFor('the epic to finish', async () => {
      const e = await item(epic.id);
      if (e.state === 'done') return true;
      for (const c of children) {
        const ci = await item(c.id);
        if (['blocked', 'failed', 'cancelled'].includes(ci.state)) {
          const board = await api<{ cards: Array<{ id: string; blockedReason: string | null }> }>('GET', `/api/projects/${projectId}/board`);
          throw new Error(`child "${ci.title}" is ${ci.state}: ${board.cards.find((x) => x.id === c.id)?.blockedReason ?? 'no reason'}`);
        }
      }
      return null;
    }, 80 * 60_000);
  } catch (error) {
    // Record what did work before reporting why the epic could not finish.
    stuck = error instanceof Error ? error : new Error(String(error));
  }
  const started = events('run.started').filter((e) => children.some((c) => c.id === e.payload.workItemId));
  check(r, 'all planned subtasks started by themselves', started.length === children.length && started.every((e) => e.actor === 'orchestrator'), started.map((e) => e.actor));
  const windows = independent.map((c) => db((d) => d.prepare(`
    SELECT min(e.started_at) AS first, max(e.finished_at) AS last FROM executions e JOIN runs r ON r.id = e.run_id WHERE r.work_item_id = ?
  `).get(c.id) as { first: string; last: string }));
  const overlap = windows.length === 2 && windows[0]!.first < windows[1]!.last && windows[1]!.first < windows[0]!.last;
  check(r, 'the two independent subtasks ran at the same time', overlap, windows);
  if (dependent[0]) {
    const startedDependent = started.find((e) => e.payload.workItemId === dependent[0]!.id);
    check(r, 'the dependent subtask started from both dependency branches', (startedDependent?.payload.basedOn as string[] | undefined)?.length === 2, startedDependent?.payload.basedOn);
    const wt = await api<{ worktree: { path: string } } | null>('GET', `/api/work-items/${dependent[0].id}/worktree`);
    const path = wt?.worktree.path ?? '';
    check(r, 'its worktree contains both functions', existsSync(join(path, 'src', 'truncate.js')) && existsSync(join(path, 'src', 'padCenter.js')), path);
    const conflict = startedDependent?.payload.mergeConflict as { ref: string; files: string[] } | undefined;
    if (conflict) {
      r.notes.push(`the dependency branches conflicted in ${conflict.files.join(', ')}; the run started with merge resolution`);
      const resolved = events('worktree.merge_resolved').find((e) => e.payload.workItemId === dependent[0]!.id);
      check(r, 'an agent resolved the conflict and the merge was committed', Boolean(resolved), resolved?.payload);
      const leftovers = conflict.files.filter((f) => existsSync(join(path, f)) && /^(<{7}|>{7})( |$)/m.test(readFileSync(join(path, f), 'utf8')));
      check(r, 'no conflict marker is left in the conflicted files', leftovers.length === 0, leftovers);
      const resolution = db((d) => d.prepare(`
        SELECT a.attempt, a.state, a.outcome FROM phase_attempts a JOIN runs r ON r.id = a.run_id WHERE r.work_item_id = ? AND a.phase = 'merge_resolution' ORDER BY a.attempt
      `).all(dependent[0]!.id));
      r.notes.push(`merge-resolution attempts: ${JSON.stringify(resolution)}`);
    } else {
      r.notes.push('the dependency branches merged without conflicts this time');
    }
  }
  check(r, 'the epic closed when its subtasks were done', (await item(epic.id)).state === 'done');
  if (stuck) throw stuck;
}

function sentryPayload(count: number, frames: boolean): string {
  if (!frames) {
    return JSON.stringify({ action: 'unresolved', data: { issue: { id: '90210', shortId: 'STRINGS-1', title: "TypeError: Cannot read properties of undefined (reading 'normalize')", culprit: 'src/slugify.js in slugify', level: 'error', status: 'unresolved', count: String(count), userCount: 2, lastSeen: new Date().toISOString(), project: { slug: 'strings' } } } });
  }
  return JSON.stringify({
    action: 'triggered',
    data: {
      event: {
        issue_id: '90210',
        event_id: 'e1',
        title: "TypeError: Cannot read properties of undefined (reading 'normalize')",
        culprit: 'src/slugify.js in slugify',
        level: 'error',
        environment: 'production',
        release: 'strings@1.0.0',
        timestamp: Date.now() / 1000,
        user: { email: 'someone@example.com' },
        exception: { values: [{ type: 'TypeError', value: "Cannot read properties of undefined (reading 'normalize')", stacktrace: { frames: [
          { filename: 'node:internal/main', function: 'run', lineno: 1, in_app: false },
          { filename: 'src/slugify.js', function: 'slugify', lineno: 3, in_app: true, context_line: "  return text.normalize('NFD')" },
        ] } }] },
        project: { slug: 'strings' },
      },
      triggered_rule: 'New issue',
    },
  });
}

async function deliver(resource: string, body: string, requestId: string): Promise<{ status: number; body: any }> {
  const response = await fetch(`http://127.0.0.1:${port}/hooks/sentry/${projectId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Sentry-Hook-Resource': resource, 'Sentry-Hook-Signature': createHmac('sha256', SENTRY_SECRET).update(body).digest('hex'), 'Sentry-Hook-Timestamp': String(Math.floor(Date.now() / 1000)), 'Request-ID': requestId },
    body,
  });
  return { status: response.status, body: await response.json() };
}

async function s5(r: ScenarioResult): Promise<void> {
  if (!existsSync(join(REPO, 'src', 'slugify.js'))) {
    // Without S1 the code the Sentry stack trace points at is committed here, as a person would have.
    mkdirSync(join(REPO, 'src'), { recursive: true });
    writeFileSync(join(REPO, 'src', 'slugify.js'), "function slugify(text) {\n  return text.normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');\n}\n\nmodule.exports = { slugify };\n");
    git('add', 'src/slugify.js');
    git('-c', 'user.name=acceptance', '-c', 'user.email=acceptance@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Add slugify');
    r.notes.push('S1 did not run: src/slugify.js was committed by the script');
  }
  await api('POST', `/api/projects/${projectId}/sentry`, { organization: 'acme', project: 'strings', webhookSecret: SENTRY_SECRET, mode: 'auto_investigate' });
  const first = await deliver('event_alert', sentryPayload(1, true), `acc-${STAMP}-1`);
  check(r, 'a signed delivery creates a Bug', first.status === 202 && first.body.outcome === 'created', first);
  const replay = await deliver('event_alert', sentryPayload(1, true), `acc-${STAMP}-1`);
  check(r, 'a repeated Request-ID is ignored', replay.status === 200 && replay.body.duplicate === true, replay);
  const unsigned = await fetch(`http://127.0.0.1:${port}/hooks/sentry/${projectId}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Sentry-Hook-Signature': 'bad' }, body: '{}' });
  check(r, 'an unsigned delivery is refused', unsigned.status === 401, unsigned.status);
  const bugId = first.body.workItemId as string;
  const second = await deliver('issue', sentryPayload(7, false), `acc-${STAMP}-2`);
  check(r, 'a later delivery updates the same issue', second.status === 202 && second.body.outcome === 'updated', second);
  const bugs = (await api<Array<{ id: string; type: string; source: string }>>('GET', `/api/projects/${projectId}/work-items`)).filter((w) => w.source === 'sentry');
  check(r, 'exactly one Bug exists for the issue', bugs.length === 1 && bugs[0]!.id === bugId, bugs.length);
  const sentry = await api('GET', `/api/projects/${projectId}/sentry`);
  const issue = sentry.issues[0];
  check(r, 'event count follows the deliveries and personal data is not stored', issue?.eventCount === 7 && !JSON.stringify(issue).includes('someone@example.com'), { eventCount: issue?.eventCount });
  check(r, 'suspect commits point at the integrated slugify change', (issue?.suspectCommits ?? []).some((c: { file: string }) => c.file === 'src/slugify.js'), issue?.suspectCommits);
  await waitForState(bugId, ['waiting_approval'], 30 * 60_000);
  const pending = await api<Array<{ id: string; phase: string; runId: string }>>('GET', `/api/projects/${projectId}/approvals?state=pending`);
  check(r, 'auto-investigate stops for approval at the fix plan', pending.some((p) => p.phase === 'fix_plan'), pending.map((p) => p.phase));
  const run = await api('GET', `/api/work-items/${bugId}/run`);
  const phases = (run.attempts as Array<{ phase: string; state: string }>).map((a) => a.phase);
  check(r, 'diagnosis and fix plan ran, the fix did not', phases.includes('diagnosis') && phases.includes('fix_plan') && !phases.includes('fix'), phases);
  const docs = await api<Array<{ docType: string; workItemId: string | null }>>('GET', `/api/projects/${projectId}/knowledge`);
  check(r, 'the diagnosis is in the Knowledge Base', docs.some((d) => d.docType === 'bug' && d.workItemId === bugId));
  await api('POST', `/api/work-items/${bugId}/cancel`);
  r.notes.push('run cancelled after the fix-plan approval request, to save quota');
}

// ------------------------------------------------------------------ totals and release gate

function totals(): Record<string, unknown> {
  return db((d) => {
    const byProvider = d.prepare(`
      SELECT provider, role, state, count(*) AS n,
        round(avg((julianday(finished_at) - julianday(started_at)) * 86400), 1) AS avgSeconds
      FROM executions GROUP BY provider, role, state ORDER BY provider, role, state
    `).all();
    const tokens = d.prepare(`
      SELECT provider, count(*) AS runs, sum(usage IS NOT NULL) AS reported,
        sum(json_extract(usage, '$.inputTokens')) AS input, sum(json_extract(usage, '$.outputTokens')) AS output,
        sum(json_extract(usage, '$.cacheReadTokens')) AS cacheRead, round(sum(json_extract(usage, '$.costUsd')), 3) AS costUsd
      FROM executions GROUP BY provider
    `).all();
    const verdicts = d.prepare('SELECT provider, verdict, count(*) AS n FROM reviews GROUP BY provider, verdict ORDER BY provider, verdict').all();
    const revisions = d.prepare("SELECT phase, max(attempt) AS attempts FROM phase_attempts GROUP BY run_id, phase HAVING attempts > 1").all();
    const quota = d.prepare(`
      SELECT provider, window, source, count(*) AS observations, max(observed_at) AS lastObserved,
        (SELECT used_percent FROM provider_quota_observations q2 WHERE q2.provider = q.provider AND q2.window = q.window ORDER BY id DESC LIMIT 1) AS lastUsedPercent,
        (SELECT status FROM provider_quota_observations q2 WHERE q2.provider = q.provider AND q2.window = q.window ORDER BY id DESC LIMIT 1) AS lastStatus
      FROM provider_quota_observations q GROUP BY provider, window, source
    `).all();
    const errors = d.prepare("SELECT provider, error_class AS errorClass, count(*) AS n FROM executions WHERE state = 'failed' GROUP BY provider, error_class").all();
    const wall = d.prepare('SELECT min(started_at) AS first, max(finished_at) AS last, count(*) AS runs FROM executions').get();
    return { byProvider, tokens, verdicts, revisions, quota, errors, wall };
  });
}

function releaseGate(): Check[] {
  return db((d) => {
    const succeeded = d.prepare("SELECT provider, count(*) AS n FROM executions WHERE state = 'succeeded' GROUP BY provider").all() as Array<{ provider: string; n: number }>;
    const quotaProviders = (d.prepare('SELECT DISTINCT provider FROM provider_quota_observations').all() as Array<{ provider: string }>).map((q) => q.provider);
    const quotaWithoutSource = (d.prepare("SELECT count(*) AS n FROM provider_quota_observations WHERE source IS NULL OR source = ''").get() as { n: number }).n;
    const completeReviewed = d.prepare(`
      SELECT a.id, a.phase, (SELECT count(*) FROM reviews v WHERE v.attempt_id = a.id) AS reviews,
        (SELECT count(*) FROM reviews v WHERE v.attempt_id = a.id AND v.verdict IN ('rejected', 'invalid')) AS bad,
        (SELECT count(*) FROM reviews v, json_each(v.findings) f WHERE v.attempt_id = a.id
           AND json_extract(f.value, '$.severity') IN ('critical', 'major') AND trim(COALESCE(json_extract(f.value, '$.evidence'), '')) <> '') AS blocking
      FROM phase_attempts a WHERE a.state = 'complete' AND a.phase NOT IN ('testing', 'regression')
    `).all() as Array<{ id: string; phase: string; reviews: number; bad: number; blocking: number }>;
    const bypass = completeReviewed.filter((a) => a.reviews === 0 || a.bad > 0 || a.blocking > 0);
    const approvedByPerson = new Set((d.prepare("SELECT attempt_id FROM approvals WHERE state = 'approved'").all() as Array<{ attempt_id: string }>).map((a) => a.attempt_id));
    const silentBypass = bypass.filter((a) => !approvedByPerson.has(a.id));
    const dupes = d.prepare("SELECT step_key, count(*) AS n FROM executions WHERE state = 'succeeded' GROUP BY step_key HAVING n > 1").all();
    const doubleIntegrations = d.prepare("SELECT work_item_id, count(*) AS n FROM integrations WHERE state = 'completed' GROUP BY work_item_id HAVING n > 1").all();
    return [
      { name: 'proven provider behaviour: every CLI finished agent runs successfully', ok: ['claude-code', 'codex', 'antigravity'].every((p) => succeeded.some((s) => s.provider === p && s.n > 0)), detail: succeeded },
      { name: 'no false quota figures: only CLIs that report quota have values, each with its source', ok: quotaProviders.every((p) => p === 'claude-code') && quotaWithoutSource === 0, detail: { quotaProviders } },
      { name: 'no silent review bypass: every completed reviewed phase had reviews and no blocking verdicts, unless a person approved it', ok: silentBypass.length === 0, detail: { checked: completeReviewed.length, approvedByPerson: bypass.length - silentBypass.length, silentBypass } },
      { name: 'no duplicate destructive operations: no step succeeded twice, no work item integrated twice', ok: dupes.length === 0 && doubleIntegrations.length === 0, detail: { dupes, doubleIntegrations } },
    ];
  });
}

let extras: Record<string, unknown> = {};
function save(extra: Record<string, unknown> = {}): void {
  extras = { ...extras, ...extra };
  writeFileSync(join(BASE, 'results.json'), `${JSON.stringify({ startedAt: STAMP, scenarios: SCENARIOS, maxRuns: MAX_RUNS, results, ...extras }, null, 2)}\n`);
}

// ------------------------------------------------------------------ main

async function main(): Promise<void> {
  mkdirSync(BASE, { recursive: true });
  log(`acceptance run in ${BASE} (scenarios ${SCENARIOS.join(', ')}, at most ${MAX_RUNS} agent runs)`);
  makeRepo();
  port = await freePort();
  await startRuntime();
  for (const agent of TEAM) await api('POST', '/api/agents', { ...agent, fallbackModels: [] });
  const project = await api('POST', '/api/projects', { repoPath: REPO, name: 'strings', settings: { testCommand: ['node', '--test'], maxExecutionsPerRun: 10 } });
  projectId = project.id;
  const health = await api<Array<{ provider: string; installed: boolean; version?: string; auth: { state: string } }>>('GET', '/api/providers/health?refresh=1');
  log(`CLIs: ${health.map((h) => `${h.provider} ${h.version ?? '?'} (${h.auth.state})`).join(', ')}`);
  save({ health });

  await scenario('S1', 'Task template end to end, Knowledge Base, integration', s1);
  await scenario('S2', 'Approval gate', s2);
  await scenario('S3', 'Runtime crash during an agent run', s3);
  await scenario('S4', 'Epic with dependent subtasks', s4);
  await scenario('S5', 'Sentry issue to Bug, auto-investigate', s5);

  const gate = releaseGate();
  const sums = totals();
  const dashboard = await api('GET', '/api/dashboard').catch(() => null);
  save({ health, totals: sums, releaseGate: gate, dashboardQuota: dashboard?.quota ?? null });
  log('=== release gate');
  for (const g of gate) log(`${g.ok ? '✓' : '✗'} ${g.name}`);
  log(`=== ${results.filter((r) => r.ok).length}/${results.length} scenarios passed, ${executionCount()} agent runs; results: ${join(BASE, 'results.json')}`);
}

// Ctrl-C or SIGTERM: cancel open runs and stop the runtime instead of leaving them to spend quota.
let interrupted = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    if (interrupted) return;
    interrupted = true;
    log(`${sig}: cancelling open runs and stopping the runtime`);
    void cleanUp().finally(() => process.exit(130));
  });
}

async function cleanUp(): Promise<void> {
  if (runtime && projectId) {
    const open = await api<Array<{ id: string; state: string }>>('GET', `/api/projects/${projectId}/work-items`).catch(() => []);
    for (const w of open.filter((x) => ['running', 'validating', 'waiting_approval', 'paused'].includes(x.state))) {
      await api('POST', `/api/work-items/${w.id}/cancel`).catch(() => undefined);
    }
  }
  save();
  await stopRuntime();
}

try {
  await main();
} catch (error) {
  log(`aborted: ${error instanceof Error ? error.message : String(error)}`);
  save({ aborted: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
} finally {
  // Cancel anything still running so no quota is spent after the script ends.
  if (!interrupted) await cleanUp();
}
