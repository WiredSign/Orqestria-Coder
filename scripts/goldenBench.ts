/**
 * The golden bench (docs/superpowers/specs/2026-11-24-single-loop-core-design.hu.md): every golden task (bench/golden)
 * runs as a Dynamic task in its own scratch home, once per repeat. A variant is a label for the code being measured
 * (a commit, a change): run the bench on each, with its own --variant, into the same folder, and the report compares them.
 * The hidden grader then checks the project's main; only it decides pass or fail, never the run's own status.
 * Developer tooling: its report is a measurement record for the analysis document, not product text.
 *
 * Every run is the product's own path: the runtime listens on its own port (the agents' MCP tools need it), chat
 * supervises and recovers as it does in the app, and a run is graded only once nothing moves any more.
 * Before any run, each task's grader must fail on the untouched fixture and pass on its reference solution.
 *
 * Usage: npm run bench -- [--variant <label>] [--repeat N] [--tasks g01,g05] [--max-usd N] [--estimate] [--scripted] [dir]
 * The default folder is ~/orqestria-bench/<time>, outside the source tree, so no agent finds the hidden graders nearby.
 * Real runs spend CLI quota: run --estimate first, and start them only with the owner's approval of that estimate.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { defaultHome, resolveConfig, type RuntimeConfig } from '../packages/server/src/config.ts';
import { familiesOf } from '@orqestria/providers';
import { ScriptedBackend } from '../packages/server/src/execution/backend.ts';
import { ProviderHealthService } from '../packages/server/src/providerHealth.ts';
import { loadOrCreateToken } from '../packages/server/src/auth.ts';
import { createHttpServer } from '../packages/server/src/http.ts';
import { createRuntime, type Runtime } from '../packages/server/src/runtime.ts';
import { gradeFixture, loadGoldenTasks, type GoldenTask } from './goldenTasks.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ACTOR = 'golden-bench';

export interface BenchRow {
  task: string;
  variant: string;
  repeat: number;
  /** timeout: the run passed its time limit; it counts as not passed, at the full limit. harness_error: the bench itself failed. */
  outcome: 'pass' | 'fail' | 'timeout' | 'harness_error';
  merged: boolean;
  wallMs: number;
  executions: number;
  tokens: number;
  costUsd: number | null;
  personQuestions: number;
  blockCodes: string[];
  runId: string | null;
  home: string;
  error?: string;
}

export interface BenchOptions {
  dir: string;
  goldenDir?: string;
  variants: string[];
  repeat: number;
  tasks?: string[];
  /** The run's runtime; the bench's tests pass a scripted one. Default: a real runtime on the scratch home. */
  runtime?: (config: BenchConfig, task: GoldenTask, variant: string) => Runtime;
  timeoutMs?: (task: GoldenTask) => number;
  /**
   * The owner's cost limit in USD. No run starts that could pass it: the reserve is the dearest run so far, at least
   * $25. It counts only what the CLIs report (the cost is partial), so it bounds the reported spend, not every cent.
   */
  maxUsd?: number;
  log?: (line: string) => void;
}

export type BenchConfig = Pick<RuntimeConfig, 'home' | 'worktreeRoot' | 'port' | 'supervisionIntervalMs'>;

/** Outside the source tree: an agent walking up from its worktree must not reach bench/golden's graders. */
export function defaultBenchDir(): string {
  return join(homedir(), 'orqestria-bench', new Date().toISOString().replace(/[:.]/g, '-'));
}

const goldenDir = (options: { goldenDir?: string }) => options.goldenDir ?? join(ROOT, 'bench', 'golden');
const selected = (options: { goldenDir?: string; tasks?: string[] }) => {
  const tasks = loadGoldenTasks(goldenDir(options));
  if (!options.tasks?.length) return tasks;
  const unknown = options.tasks.filter((id) => !tasks.some((task) => task.id === id));
  if (unknown.length) throw new Error(`unknown golden task: ${unknown.join(', ')}`);
  return tasks.filter((task) => options.tasks!.includes(task.id));
};

function assertScratch(dir: string): void {
  const target = resolve(dir);
  for (const home of new Set([resolve(defaultHome()), resolve(resolveConfig().home)])) {
    if (target === home || target.startsWith(home + sep)) throw new Error(`the bench never runs in the Orqestria home (${home})`);
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=golden-bench', '-c', 'user.email=bench@localhost', ...args], { cwd, stdio: 'pipe' }).toString();
const TIMEOUT = Symbol('timeout');
/** `work`, or TIMEOUT when `ms` passes first; the timer is cleared either way. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<typeof TIMEOUT>((done) => { timer = setTimeout(() => done(TIMEOUT), Math.max(0, ms)); });
  try { return await Promise.race([work, limit]); } finally { clearTimeout(timer); }
}
class BenchTimeout extends Error {}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => done(port)); });
  });
}

/** A fresh copy of the fixture as its own Git repository on main. */
function fixtureRepo(task: GoldenTask, dir: string): string {
  mkdirSync(dir, { recursive: true });
  cpSync(task.fixture, dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', `Golden task ${task.id}`);
  return dir;
}

/** The false-green guard: every grader fails untouched and passes on its reference solution, or no run starts. */
async function preflight(tasks: GoldenTask[], dir: string): Promise<void> {
  const refused: string[] = [];
  for (const task of tasks) {
    const base = join(dir, 'preflight', task.id);
    if ((await gradeFixture(task, fixtureRepo(task, join(base, 'untouched')))).pass) { refused.push(`${task.id}: the grader passes on the untouched fixture`); continue; }
    const patch = join(dirname(task.grade), 'solution.patch');
    if (!existsSync(patch)) { refused.push(`${task.id}: no reference solution`); continue; }
    const solved = fixtureRepo(task, join(base, 'solution'));
    git(solved, 'apply', '--whitespace=nowarn', patch);
    const graded = await gradeFixture(task, solved);
    if (!graded.pass) refused.push(`${task.id}: the grader fails on the reference solution (${graded.output.trim().split('\n').at(-1) ?? ''})`);
  }
  if (refused.length) throw new Error(`refused before any run: ${refused.join('; ')}`);
}

/**
 * Waits until the run has settled as it would in the app: the orchestrator idle, chat's supervision and recovery done,
 * and the run completed, or stopped where only a person moves it on, or nothing changing for five checks in a row.
 */
async function settle(rt: Runtime, workItemId: string, deadline: number): Promise<void> {
  const step = async <T>(work: Promise<T>) => { if (await within(work, deadline - Date.now()) === TIMEOUT) throw new BenchTimeout(); };
  let last = '';
  let unchanged = 0;
  for (;;) {
    await step(rt.orchestrator.waitForIdle());
    await step(rt.chat.supervise());
    await step(rt.chat.idle());
    await step(rt.orchestrator.waitForIdle());
    const run = rt.orchestrator.latestRun(workItemId)!;
    const task = rt.chat.tasks.forWorkItem(workItemId);
    const state = JSON.stringify([run.id, run.state, run.executionCount, task?.status ?? null, task?.question?.kind ?? null]);
    const waitsForPerson = ['blocked', 'paused'].includes(run.state) && (!task || ['awaiting_unblock', 'done', 'failed', 'cancelled'].includes(task.status));
    const settled = ['completed', 'cancelled'].includes(run.state) || waitsForPerson;
    unchanged = state === last ? unchanged + 1 : 0;
    if ((settled && unchanged >= 1) || unchanged >= 5) return;
    last = state;
    await step(new Promise((done) => setTimeout(done, 1_000)));
  }
}

/** What the run cost and asked, read from its own home's database. */
function metrics(rt: Runtime, projectId: string) {
  const one = (sql: string) => (rt.db.prepare(sql).get(projectId) ?? {}) as Record<string, number | null>;
  const spend = one(`SELECT count(*) n, sum(coalesce(json_extract(usage, '$.inputTokens'), 0) + coalesce(json_extract(usage, '$.outputTokens'), 0)) tokens,
    sum(json_extract(usage, '$.costUsd')) usd FROM executions WHERE project_id = ?`);
  const owner = one(`SELECT count(*) n FROM phase_attempts a JOIN runs r ON r.id = a.run_id
    WHERE r.project_id = ? AND json_type(a.selection, '$.dynamicOwnerQuestion') = 'object'`);
  const blocks = rt.db.prepare(`SELECT payload FROM events WHERE project_id = ? AND type = 'run.blocked' ORDER BY rowid`).all(projectId) as Array<{ payload: string }>;
  const blockCodes = blocks.map((row) => {
    const payload = JSON.parse(row.payload) as { detail?: { code?: string } };
    return payload.detail?.code ?? 'text';
  });
  return { executions: Number(spend.n ?? 0), tokens: Number(spend.tokens ?? 0), costUsd: spend.usd === null || spend.usd === undefined ? null : Number(spend.usd), ownerQuestions: Number(owner.n ?? 0), blockCodes };
}

async function runOne(task: GoldenTask, variant: string, repeat: number, options: BenchOptions): Promise<BenchRow> {
  const id = `${task.id}-${variant}-${repeat}`;
  const home = join(resolve(options.dir), 'homes', id);
  const repo = join(resolve(options.dir), 'repos', id);
  const started = Date.now();
  const row: BenchRow = { task: task.id, variant, repeat, outcome: 'harness_error', merged: false, wallMs: 0, executions: 0, tokens: 0, costUsd: null, personQuestions: 0, blockCodes: [], runId: null, home };
  let rt: Runtime | undefined;
  let server: Server | undefined;
  let workItemId: string | undefined;
  const limit = options.timeoutMs?.(task) ?? task.timeoutMin * 60_000;
  try {
    fixtureRepo(task, repo);
    const port = await freePort();
    // Supervision is driven by settle(), tick by tick, rather than by a timer.
    const config: BenchConfig = { home, worktreeRoot: join(resolve(options.dir), 'worktrees', id), port, supervisionIntervalMs: 0 };
    rt = options.runtime ? options.runtime(config, task, variant) : createRuntime(config);
    const runtime = rt;
    // The runtime listens as the app's does: the agents' MCP tools (ask_expert, results, Dynamic config) need its port.
    server = createHttpServer(runtime, { token: loadOrCreateToken(runtime.config.tokenPath) });
    await new Promise<void>((done, fail) => { server!.once('error', fail); server!.listen(port, '127.0.0.1', () => done()); });
    runtime.expert.recover();
    runtime.chat.recover();
    const project = await runtime.projects.register({ repoPath: repo, name: `Golden ${id}`, ...(task.testCommand ? { settings: { testCommand: task.testCommand } } : {}) }, ACTOR);
    const lead = runtime.agents.create({ name: 'Lead', role: 'Developer', provider: 'claude-code', preferredModel: null, fallbackModels: [] }, ACTOR);
    runtime.agents.create({ name: 'Reviewer', role: 'Code reviewer', provider: 'codex', preferredModel: null, fallbackModels: [] }, ACTOR);
    const item = runtime.workItems.create({ projectId: project.id, type: 'task', template: 'dynamic', title: task.title, description: task.description,
      acceptance: task.acceptance, preferredLeadAgentId: lead.id }, ACTOR);
    workItemId = item.id;
    const run = await runtime.orchestrator.start(item.id, ACTOR);
    row.runId = run.id;
    await settle(runtime, item.id, started + limit);
    const integrated = () => Boolean(runtime.db.prepare("SELECT 1 FROM integrations WHERE work_item_id = ? AND state = 'completed'").get(item.id));
    // The task may have merged itself; otherwise a done item is merged here, as a person would at the end.
    if (!integrated() && runtime.workItems.get(item.id).state === 'done') await runtime.integration.integrate(item.id, ACTOR).catch(() => undefined);
    row.merged = integrated();
    row.runId = runtime.orchestrator.latestRun(item.id)?.id ?? row.runId;
    const measured = metrics(runtime, project.id);
    row.executions = measured.executions; row.tokens = measured.tokens; row.costUsd = measured.costUsd; row.blockCodes = measured.blockCodes;
    // A person is asked by every owner question, and by a run that ends blocked: only a person moves it on.
    row.personQuestions = measured.ownerQuestions + (runtime.orchestrator.latestRun(item.id)?.state === 'blocked' ? 1 : 0);
    // The grader sees exactly what is on main, in a clone of its own.
    const graded = join(resolve(options.dir), 'graded', id);
    execFileSync('git', ['clone', '-q', '--branch', 'main', repo, graded], { stdio: 'pipe' });
    const grade = await gradeFixture(task, graded);
    row.outcome = grade.pass ? 'pass' : 'fail';
    if (!grade.pass) row.error = grade.output.slice(-2000);
  } catch (error) {
    const timedOut = error instanceof BenchTimeout;
    row.outcome = timedOut ? 'timeout' : 'harness_error';
    row.error = timedOut ? `the run passed its time limit of ${Math.round(limit / 1000)} s` : error instanceof Error ? error.message : String(error);
    if (rt && workItemId) {
      try { rt.orchestrator.pause(workItemId, ACTOR); } catch { /* nothing left to pause */ }
      // The stopped CLIs end first; closing under them would leave the orchestrator writing to a closed database.
      await within(Promise.all([rt.orchestrator.waitForIdle(), rt.chat.idle()]), 30_000).catch(() => undefined);
    }
  } finally {
    row.wallMs = row.outcome === 'timeout' ? limit : Date.now() - started;
    if (server) await new Promise<void>((done) => { server!.close(() => done()); server!.closeAllConnections(); });
    if (rt) { try { rt.close(); } catch { /* already closed */ } }
  }
  return row;
}

/** Every selected task × variant × repeat, one fresh home each; rows are appended to results.jsonl as they finish. */
export async function runBench(options: BenchOptions): Promise<BenchRow[]> {
  assertScratch(options.dir);
  const tasks = selected(options);
  mkdirSync(options.dir, { recursive: true });
  await preflight(tasks, options.dir);
  const rows: BenchRow[] = [];
  const planned = tasks.length * options.variants.length * options.repeat;
  let limitNote: string | undefined;
  runs: for (const task of tasks) {
    for (const variant of options.variants) {
      for (let repeat = 1; repeat <= options.repeat; repeat++) {
        if (options.maxUsd !== undefined) {
          const costs = rows.map((row) => row.costUsd ?? 0);
          const spent = costs.reduce((sum, cost) => sum + cost, 0);
          if (spent + Math.max(25, ...costs) > options.maxUsd) {
            const left = planned - rows.length;
            limitNote = `Stopped at the cost limit of $${options.maxUsd}: $${spent.toFixed(2)} reported, ${left} ${left === 1 ? 'run' : 'runs'} not started.`;
            options.log?.(limitNote);
            break runs;
          }
        }
        const row = await runOne(task, variant, repeat, options);
        rows.push(row);
        appendFileSync(join(options.dir, 'results.jsonl'), JSON.stringify(row) + '\n');
        options.log?.(`${row.task} ${row.variant} #${row.repeat}: ${row.outcome}${row.error && row.outcome === 'harness_error' ? ` (${row.error})` : ''}`);
      }
    }
  }
  writeFileSync(join(options.dir, 'report.md'), renderReport(rows) + (limitNote ? `\n${limitNote}\n` : ''));
  return rows;
}

export function readRows(dir: string): BenchRow[] {
  const file = join(dir, 'results.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as BenchRow) : [];
}

const median = (values: number[]): number | null => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};
const show = (value: number | null, digits = 0) => (value === null ? '–' : value.toFixed(digits));

/** A task's outcome in a variant: pass by majority of its counted runs, else its most frequent failure (timeout or fail); harness_error when none counted. */
function majority(rows: BenchRow[]): BenchRow['outcome'] {
  const counted = rows.filter((row) => row.outcome !== 'harness_error');
  if (!counted.length) return 'harness_error';
  if (counted.filter((row) => row.outcome === 'pass').length * 2 > counted.length) return 'pass';
  return counted.filter((row) => row.outcome === 'timeout').length * 2 > counted.length ? 'timeout' : 'fail';
}

export function renderReport(rows: BenchRow[]): string {
  const variants = [...new Set(rows.map((row) => row.variant))];
  const tasks = [...new Set(rows.map((row) => row.task))];
  const lines = ['# Golden bench report', '', `${rows.length} runs, ${tasks.length} tasks, variants: ${variants.join(', ')}.`, '', '## Totals', '',
    '| variant | runs | pass | fail | timeout | harness_error | merged | median wall min | median executions | median cost USD (partial) | person questions |',
    '|---|---|---|---|---|---|---|---|---|---|---|'];
  for (const variant of variants) {
    const own = rows.filter((row) => row.variant === variant);
    const graded = own.filter((row) => row.outcome !== 'harness_error');
    const count = (outcome: BenchRow['outcome']) => own.filter((row) => row.outcome === outcome).length;
    lines.push(`| ${variant} | ${own.length} | ${count('pass')} | ${count('fail')} | ${count('timeout')} | ${count('harness_error')} | ${own.filter((row) => row.merged).length} | ${show(median(graded.map((row) => row.wallMs / 60_000)), 1)} | ${show(median(graded.map((row) => row.executions)))} | ${show(median(graded.flatMap((row) => (row.costUsd === null ? [] : [row.costUsd]))), 2)} | ${own.reduce((sum, row) => sum + row.personQuestions, 0)} |`);
  }
  lines.push('', 'Medians leave out harness errors; a timeout counts at its full time limit. The cost is partial: it sums only what the CLIs report (one that reports no cost adds nothing), and tokens leave out cached ones.');
  lines.push('', '## Per task', '', `| task | ${variants.map((variant) => `${variant} (pass/runs)`).join(' | ')} | block codes |`, `|---|${variants.map(() => '---|').join('')}---|`);
  for (const task of tasks) {
    const own = rows.filter((row) => row.task === task);
    const cells = variants.map((variant) => {
      const mine = own.filter((row) => row.variant === variant);
      return `${mine.filter((row) => row.outcome === 'pass').length}/${mine.length}${mine.some((row) => row.outcome === 'harness_error') ? ' (harness error)' : ''}`;
    });
    lines.push(`| ${task} | ${cells.join(' | ')} | ${[...new Set(own.flatMap((row) => row.blockCodes))].join(', ') || '–'} |`);
  }
  lines.push('', '## Flips', '');
  const flips = tasks.flatMap((task) => {
    const outcomes = variants.map((variant) => [variant, majority(rows.filter((row) => row.task === task && row.variant === variant))] as const);
    const graded = outcomes.filter(([, outcome]) => outcome !== 'harness_error');
    // A flip is passing in one variant and not in another; fail against timeout is no flip.
    return graded.length >= 2 && new Set(graded.map(([, outcome]) => outcome === 'pass')).size > 1
      ? [`- ${task}: ${outcomes.map(([variant, outcome]) => `${variant}: ${outcome}`).join(', ')}`] : [];
  });
  lines.push(...(flips.length ? flips : ['None.']), '');
  return lines.join('\n');
}

export interface BenchEstimate {
  runs: number;
  /** Lowest and highest cost of the recent Dynamic runs in the person's home; null without priced runs. */
  perRunUsd: { low: number; high: number; samples: number } | null;
  totalUsd: { low: number; high: number } | null;
}

/** How many runs the bench would start and what they may cost, from the last 20 priced Dynamic runs (read-only). Starts nothing. */
export function estimateBench(options: Omit<BenchOptions, 'runtime'> & { dbPath?: string }): BenchEstimate {
  const runs = selected(options).length * options.variants.length * options.repeat;
  const dbPath = options.dbPath ?? resolveConfig().dbPath;
  if (!existsSync(dbPath)) return { runs, perRunUsd: null, totalUsd: null };
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const costs = (db.prepare(`SELECT sum(json_extract(e.usage, '$.costUsd')) usd FROM runs r JOIN executions e ON e.run_id = r.id
      WHERE r.phases LIKE '%"dynamic"%' GROUP BY r.id HAVING usd IS NOT NULL ORDER BY max(r.created_at) DESC LIMIT 20`).all() as Array<{ usd: number }>).map((row) => Number(row.usd));
    if (!costs.length) return { runs, perRunUsd: null, totalUsd: null };
    const low = Math.min(...costs), high = Math.max(...costs);
    return { runs, perRunUsd: { low, high, samples: costs.length }, totalUsd: { low: low * runs, high: high * runs } };
  } finally { db.close(); }
}

/** The scripted team of `--scripted`: it changes nothing and approves, so every grader must fail; it proves the harness end to end. */
function scriptedRuntime(config: BenchConfig): Runtime {
  const backend = new ScriptedBackend({ script: (req) => (req.role === 'reviewer'
    ? { answer: JSON.stringify({ verdict: 'approved', summary: 'Scripted bench review', findings: [], verified: [] }) }
    : { answer: 'Scripted bench run: no change made.' }) });
  // No CLI runs at all: every CLI counts as signed in with its known models, and the MCP home is the run's own,
  // so a scripted run never spends quota or touches the person's CLI configuration.
  const providers = new ProviderHealthService({ cwd: config.home,
    probeFn: async (adapter) => ({ provider: adapter.id, installed: true, version: 'scripted', auth: { state: 'logged_in', source: 'scripted bench' } }),
    listModelsFn: async (adapter) => ({ provider: adapter.id, models: [...adapter.knownModels], source: 'fallback', reason: 'scripted bench',
      options: adapter.modelOptions([...adapter.knownModels]), families: familiesOf(adapter.id, adapter.knownModels) }) });
  mkdirSync(config.home, { recursive: true });
  return createRuntime(config, { backend, providers, mcpHome: join(config.home, 'mcp-home'), builtinSkillDir: null });
}

async function main(argv: string[]): Promise<void> {
  const value = (flag: string) => { const at = argv.indexOf(flag); return at >= 0 ? argv[at + 1] : undefined; };
  const variant = value('--variant') ?? 'current';
  if (!/^[\w.-]{1,40}$/.test(variant)) throw new Error('--variant is a short label: letters, digits, dot, dash, underscore');
  const repeat = Number(value('--repeat') ?? 2);
  if (!Number.isSafeInteger(repeat) || repeat < 1) throw new Error('--repeat is a positive whole number');
  const flagged = new Set(['--variant', '--repeat', '--tasks', '--max-usd']);
  const positional = argv.filter((arg, i) => !arg.startsWith('--') && !flagged.has(argv[i - 1] ?? ''));
  const dir = resolve(positional[0] ?? defaultBenchDir());
  const options: BenchOptions = {
    dir, variants: [variant], repeat,
    ...(value('--tasks') ? { tasks: value('--tasks')!.split(',').map((id) => id.trim()).filter(Boolean) } : {}),
    ...(argv.includes('--scripted') ? { runtime: scriptedRuntime } : {}),
    ...(value('--max-usd') ? { maxUsd: Number(value('--max-usd')) } : {}),
    log: (line) => console.log(line),
  };
  if (options.maxUsd !== undefined && !(Number.isFinite(options.maxUsd) && options.maxUsd > 0)) throw new Error('--max-usd is a positive amount');
  if (argv.includes('--estimate')) {
    const estimate = estimateBench(options);
    console.log(`${estimate.runs} runs.`);
    console.log(estimate.perRunUsd
      ? `Cost per run, from the last ${estimate.perRunUsd.samples} priced Dynamic runs: $${estimate.perRunUsd.low.toFixed(2)}–$${estimate.perRunUsd.high.toFixed(2)}; all runs: $${estimate.totalUsd!.low.toFixed(2)}–$${estimate.totalUsd!.high.toFixed(2)}.`
      : 'No priced Dynamic run in the Orqestria home: the cost is unknown.');
    return;
  }
  await runBench(options);
  console.log(`report: ${relative(process.cwd(), join(dir, 'report.md'))}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(() => process.exit(0), (error: unknown) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
}
