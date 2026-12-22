import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll } from 'vitest';
import { familiesOf, type listMcp } from '@orqestria/providers';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { CliRunner } from '../src/mcpInstall.ts';
import type { CliRunnerStream } from '../src/mcpTools.ts';
import { git } from '../src/git.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import { EnvironmentService } from '../src/environment/service.ts';
import { createRuntime, type Runtime } from '../src/runtime.ts';
import { fileKeySource } from '../src/secretCipher.ts';
import type { ReuseReport } from '../src/workflow/reuse.ts';

/**
 * Test folders live under <repo>/.scratch/tests, not in a temp dir: the runtime refuses temp
 * dirs for projects and worktrees, and the tests should exercise that rule as shipped.
 */
const SCRATCH = resolve(dirname(fileURLToPath(import.meta.url)), '../../../.scratch/tests');

/**
 * Every folder scratchDir() makes is removed when its test file ends, so a file that never calls
 * cleanup() does not leave its fixture behind. Each test file loads this module afresh, so the
 * hook belongs to that file and removes only that file's folders.
 */
const made: string[] = [];
// Scripts (scripts/replayBaseline.ts and others) import this module outside Vitest, where there is
// no test file to end and afterAll throws; there the caller owns its folders.
try {
  afterAll(() => { for (const dir of made.splice(0)) cleanup(dir); });
} catch { /* not inside a Vitest test file */ }

export function scratchDir(): string {
  const dir = join(SCRATCH, randomUUID());
  made.push(dir);
  mkdirSync(dir, { recursive: true });
  // Resolve a relocated fixture root before production sandbox location checks.
  return realpathSync(dir);
}

/**
 * Retries: on Windows a folder cannot be removed while a process still has a file in it open, and
 * a git process or a stopped CLI can take a moment to let go after the test has its answer.
 */
export function cleanup(dir: string): void {
  if (process.env.ORQESTRIA_KEEP_TEST_FIXTURES === '1') return;
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

export async function makeRepo(dir: string, name = 'repo'): Promise<string> {
  const repo = join(dir, name);
  mkdirSync(repo, { recursive: true });
  await git(repo, ['init', '-q', '-b', 'main']);
  writeFileSync(join(repo, 'README.md'), '# test repository\n');
  await git(repo, ['add', 'README.md']);
  await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']);
  return repo;
}

/**
 * Git as a person runs it in a terminal, without the config `git()` adds: the repository's hooks,
 * filters and other programs are live. Shows that a fixture's program would run.
 */
export function plainGit(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): { status: number | null; stdout: string } {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
  return { status: result.status, stdout: result.stdout };
}

export const fakeProbe: ConstructorParameters<typeof ProviderHealthService>[0]['probeFn'] = async (adapter) => ({
  provider: adapter.id,
  installed: true,
  version: 'test',
  auth: { state: 'logged_in', source: 'test' },
});

/** The Gemini ids `agy models` lists in agy 1.5.27, which the seeded Antigravity levels name; the adapter's own list is 1.3.6's. */
const AGY_1_5_27_GEMINI = ['gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-carbon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high', 'gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high'];

/**
 * Each CLI's known models as its model list, so no test runs `codex debug models` or `agy models`: a run
 * resolves its model ("latest" families, Antigravity's effort) from it. A test that needs another list
 * passes its own `listModelsFn`.
 */
export const fakeListModels: ConstructorParameters<typeof ProviderHealthService>[0]['listModelsFn'] = async (adapter) => {
  const models = [...adapter.knownModels, ...(adapter.id === 'antigravity' ? AGY_1_5_27_GEMINI : [])];
  return {
    provider: adapter.id,
    models,
    source: adapter.id === 'claude-code' ? 'fallback' : 'live',
    reason: 'synthetic catalog fixture; no real provider discovery',
    options: adapter.modelOptions(models),
    families: familiesOf(adapter.id, models),
  };
};

/**
 * What agy 1.4.4 does to its own config in a fixture home (`.gemini/config/mcp_config.json`) for a stdio
 * `mcp add <name> -- <command> <args…>` or an `mcp remove <name>`, for a fake runner that stands for agy.
 */
export function agyConfigAfter(home: string, args: readonly string[]): void {
  const path = join(home, '.gemini', 'config', 'mcp_config.json');
  let config: { mcpServers?: Record<string, unknown> } = {};
  try {
    config = JSON.parse(readFileSync(path, 'utf8')) as typeof config;
  } catch {
    // No config yet.
  }
  const servers = { ...config.mcpServers };
  const dash = args.indexOf('--');
  if (args[1] === 'add' && dash > 0) {
    const [command, ...rest] = args.slice(dash + 1);
    servers[args[dash - 1]!] = { args: rest, command, disabled: false, env: {} };
  }
  if (args[1] === 'remove') delete servers[args.at(-1)!];
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ ...config, mcpServers: servers }));
}

/** An empty MCP list, so no test starts a real CLI. A test that needs a list passes its own `mcpList`. */
export const fakeMcpList: typeof listMcp = async (adapter) => ({ provider: adapter.id, servers: [], skipped: 0, checkedAt: new Date().toISOString() });

/**
 * The CLI runner of a test runtime that was given none: it refuses every command (`mcp add`, `mcp remove`,
 * `codex mcp get`), so no test can reach a real CLI, `agy mcp add` into the person's Antigravity included.
 * A test that needs a command passes its own `mcpRun`.
 */
export const refusingMcpRun: CliRunner = async (binary, args) => {
  throw new Error(`a test runtime ran no ${binary} ${args.join(' ')}: pass mcpRun to makeRuntime`);
};

/** The same for the Claude Code run that lists a server's tools (`mcpRunStream`). */
export const refusingMcpRunStream: CliRunnerStream = async (binary) => {
  throw new Error(`a test runtime ran no ${binary}: pass mcpRunStream to makeRuntime`);
};

/** The files a fixture lead's worktree changed: uncommitted, untracked, and committed since main. */
function fixtureChanges(cwd: string): string[] {
  const out = (args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' }).stdout ?? '';
  const uncommitted = out(['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames']).split('\0').map((entry) => entry.slice(3));
  const committed = out(['log', '--no-renames', '--name-only', '--format=', 'main..HEAD']).split('\n');
  return [...new Set([...uncommitted, ...committed])].filter((path) => path && !path.startsWith('/') && !path.split('/').includes('..')).slice(0, 100);
}

/**
 * The lead's answer to the reuse check a run makes before planning or code in a repository with source
 * (REUSE DECISION REQUIRED): one more search when the first found nothing, with the terms of the fixture
 * sources (a dev server, a health check), then extend every candidate, or new when there is none.
 */
export function reuseFixtureAnswer(prompt: string): string {
  const report = JSON.parse(prompt.split('\n').find(line => line.startsWith('{"available"'))!) as ReuseReport;
  if (!report.candidates.length && report.queries.length === 1) return JSON.stringify({ queries: ['dev server http listen health check'] });
  return JSON.stringify({
    mode: report.candidates.length ? 'extend' : 'new',
    reason: 'Synthetic orchestration fixture; the requested change is added beside the fixture source.',
    candidates: report.candidates.map(candidate => ({ id: candidate.id, action: 'extend', reason: 'Keep the existing fixture source and add the change beside it.' })),
    ...(!report.complete ? { limitations: 'Only the bounded fixture source inventory was inspected.' } : {}),
  });
}

/** Which protocol answers a test runtime gives in place of its script; a test of one protocol opts out with 'script'. */
export interface FixtureProtocols {
  /**
   * 'classic' (default): tasks, bugs and subtasks start on their classic phase workflows, as every
   * orchestration fixture written before Dynamic became the type default expects. 'product': the
   * shipped defaults (Dynamic), for the tests about them (workflowStore, dynamicDefault).
   */
  defaultsProtocol?: 'classic' | 'product';
  roadmapProtocol?: 'script' | 'fixture';
  foundationProtocol?: 'script' | 'fixture';
  /** 'fixture': reuseFixtureAnswer answers the reuse check, and the backend never sees it. */
  reuseProtocol?: 'script' | 'fixture';
  /**
   * 'fixture', for a test about one lead's rounds: the Best-of-2 challenger that an escalated or stalled
   * code attempt runs beside its lead (workflow/speculativeTournament.ts, in a `_speculative-*` worktree)
   * sits out. It changes nothing, so the attempt's own lead wins, and the backend never sees it.
   * The default 'script' runs it like any lead (phase5MoonshotExecution.test.ts is about it).
   */
  arenaProtocol?: 'script' | 'fixture';
}

/** Generic orchestration fixtures explicitly declare their synthetic work as non-product work.
 * Roadmap behavior tests use makeRoadmapRuntime, which exercises the unadapted production protocol. */
export function makeRuntime(dir: string, overrides: Parameters<typeof createRuntime>[0] = {}, input: Parameters<typeof createRuntime>[1] & FixtureProtocols = {}): Runtime {
  const { defaultsProtocol = 'classic', roadmapProtocol = 'fixture', foundationProtocol = 'fixture', reuseProtocol = 'fixture', arenaProtocol = 'script', ...deps } = input;
  const backend = deps.backend ?? new ScriptedBackend();
  const fixtureBackend = roadmapProtocol === 'script' && foundationProtocol === 'script' && reuseProtocol === 'script' && arenaProtocol === 'script' ? backend : {
    name: backend.name,
    async run(request: Parameters<typeof backend.run>[0]) {
      // The fixture lead decides on reuse for the tests that are not about it (reuseRuntime.test.ts is).
      if (reuseProtocol === 'fixture' && request.role === 'lead' && request.mode === 'read_only' && request.prompt.includes('REUSE DECISION REQUIRED:')) {
        return { ok: true, processStarted: false, exitCode: 0, cancelled: false, timedOut: false, quota: [], log: '', durationMs: 0,
          answer: reuseFixtureAnswer(request.prompt), model: request.model ?? 'scripted' };
      }
      if (arenaProtocol === 'fixture' && /[\\/]_speculative-[^\\/]*$/.test(request.cwd)) {
        return { ok: true, processStarted: false, exitCode: 0, cancelled: false, timedOut: false, quota: [], log: '', durationMs: 0,
          answer: 'NO_CHANGES: the challenger sat out', model: request.model ?? 'scripted' };
      }
      let result = await backend.run(request);
      // Old generic chat fixtures explicitly choose the ordinary reply path. Protocol tests opt out.
      if (foundationProtocol === 'fixture' && result.ok && request.prompt.includes('FOUNDATION ROUTING REQUIRED:')
        && !result.answer?.includes('```orqestria-foundation')) {
        result = { ...result, answer: (result.answer ?? '') + '\n```orqestria-foundation\n{"review":false,"question":""}\n```' };
      }
      if (roadmapProtocol === 'script' || !result.ok || request.role !== 'lead' || request.mode !== 'workspace_write'
        || !request.prompt.includes('ROADMAP MAINTENANCE REQUIRED') || result.answer?.includes('```orqestria-roadmap-changes')) return result;
      const version = Number(/Observed plan version: (\d+)/.exec(request.prompt)?.[1]);
      return { ...result, answer: (result.answer ?? '') + '\n```orqestria-roadmap-changes\n' + JSON.stringify({
        requestId: 'orchestration-fixture', expectedVersion: version, changes: [],
        reason: 'Synthetic orchestration fixture; this test does not change a product capability.',
        exempt: fixtureChanges(request.cwd).map((path) => ({ path, reason: 'Synthetic orchestration fixture file.' })),
      }) + '\n```' };
    },
  };
  const rt = createRuntime(
    { home: join(dir, 'home'), worktreeRoot: join(dir, 'worktrees'), port: 0, ...overrides },
    // The shipped skills only where a test asks for them (builtinSkillDir).
    // mcpHome: the CLIs' config files of the fixture person, never the real ones.
    // mcpRun, mcpRunStream: no CLI command runs unless the test gives its own runner.
    // providers: every CLI installed and signed in, each listing its known models; no CLI runs.
    {
      providers: new ProviderHealthService({ cwd: dir, probeFn: fakeProbe!, listModelsFn: fakeListModels! }),
      builtinSkillDir: null,
      repositoryFetch: async () => { throw new Error('Offline fixture: provide repositoryFetch to inspect remote catalog data'); },
      mcpList: fakeMcpList,
      mcpRun: refusingMcpRun,
      mcpRunStream: refusingMcpRunStream,
      mcpHome: join(dir, 'mcp-home'),
      // No test opens System Settings or a file manager unless it passes its own.
      openSystemSettings: async () => undefined,
      openFolder: async () => undefined,
      // No installer runs unless the test passes its own runner.
      tools: { runner: async () => { throw new Error('Offline fixture: provide tools.runner to install programs'); } },
      // No test reads or changes the machine's development environment unless it passes its own.
      environment: new EnvironmentService(null),
      environments: null,
      // Encrypted secrets use a key file in the fixture home, never the person's Keychain.
      secretKeys: [fileKeySource(join(dir, 'home', 'secrets.key'))],
      // No project is got to know unless the test is about it (projectDiscovery.ts).
      discovery: false,
      ...deps,
      licenceDeviceDescription: deps.licenceDeviceDescription ?? (() => ({ name: 'Test computer' })),
      ...(Object.prototype.hasOwnProperty.call(deps, 'backend') && deps.backend === undefined ? { backend: undefined } : { backend: fixtureBackend }),
    },
  );
  if (roadmapProtocol === 'fixture') {
    const classifyFixture = (workItemId: string) => {
      const saved = rt.roadmapClassification.decision(workItemId);
      if (!saved || saved.classifiedBy === 'test:fixture') {
        const item = rt.workItems.get(workItemId);
        const links = rt.roadmap.links(item.projectId).filter(link => link.workItemId === item.id).map(link => link.itemId);
        rt.roadmapClassification.classifyWorkItem(item.id, links.length ? { kind: 'existing', itemIds: links }
          : { kind: 'not_product', reason: 'Synthetic orchestration fixture; product classification is exercised separately.' }, 'test:fixture');
      }
    };
    const start = rt.orchestrator.start.bind(rt.orchestrator);
    rt.orchestrator.start = async (workItemId, actor, options) => {
      classifyFixture(workItemId);
      return start(workItemId, actor, options);
    };
    const resume = rt.orchestrator.resume.bind(rt.orchestrator);
    rt.orchestrator.resume = (workItemId, actor, note, options) => {
      classifyFixture(workItemId);
      return resume(workItemId, actor, note, options);
    };
  }
  context7Off(rt);
  if (defaultsProtocol === 'classic') classicDefaults(rt);
  // Generic fixtures exercise orchestration and explicit integration separately. Completion tests start it explicitly.
  rt.standaloneCompletion.stop();
  return rt;
}

/**
 * A test runtime starts with the built-in Context7 off (it is on for the person), so the runs of the
 * tests that are not about it stay as they were, Claude's --safe-mode included. A test that is about
 * it switches it on (`rt.context7.update({ enabled: true }, …)`). The setting is written as a row of
 * its own, without an event, so no test sees one it did not cause; a data folder that already has the
 * setting (a runtime started again over it) keeps what it has.
 */
function context7Off(rt: Runtime): void {
  rt.db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('context7.enabled', 'false', ?) ON CONFLICT(key) DO NOTHING").run(new Date().toISOString());
}

/**
 * Gives tasks, bugs and subtasks their classic workflows back, as a choice of the fixture. Only the default_for
 * column changes, so the seeds stay untouched for the tests about them; a runtime started again over the same
 * folder moves them to Dynamic and this puts them back. A folder whose defaults are not the shipped ones (a test
 * changed them) keeps what it has.
 */
function classicDefaults(rt: Runtime): void {
  const holder = (key: string) => (rt.db.prepare('SELECT default_for FROM workflows WHERE key = ?').get(key) as { default_for: string } | undefined)?.default_for;
  if (holder('dynamic') !== '["task","subtask","bug"]') return;
  const set = rt.db.prepare('UPDATE workflows SET default_for = ? WHERE key = ?');
  set.run('[]', 'dynamic');
  set.run('["task"]', 'task');
  set.run('["subtask"]', 'small');
  set.run('["bug"]', 'bug');
}

/** Raw runtime for Roadmap security, classification, maintenance and proof tests: no Roadmap fixture answers. */
export function makeRoadmapRuntime(dir: string, overrides: Parameters<typeof createRuntime>[0] = {}, deps: Parameters<typeof createRuntime>[1] & Pick<FixtureProtocols, 'reuseProtocol'> = {}): Runtime {
  return makeRuntime(dir, overrides, { ...deps, roadmapProtocol: 'script' });
}

/**
 * One finished flawed review round of `phase` in the database: attempt 1 asks for a revision on a
 * finding the `caught` reviewers raised while the `missed` ones approved, attempt 2 is approved by
 * all of them with nothing open. With `rejected` the lead ruled the finding out instead, so the
 * round is not a flawed one. The project, the work item and the agents must exist.
 */
export function seedReviewRound(db: Runtime['db'], input: {
  projectId: string;
  workItemId: string;
  key: string;
  phase: string;
  at: string;
  caught: Array<{ agentId: string; provider: string }>;
  missed?: Array<{ agentId: string; provider: string }>;
  invalid?: Array<{ agentId: string; provider: string }>;
  rejected?: boolean;
}): void {
  const finding = { severity: 'major', kind: 'fix', location: `part-${input.key}:1`, evidence: `Defect ${input.key}`, fix: 'Correct it' };
  const run = `hist-run-${input.key}`;
  db.prepare("INSERT INTO runs (id, project_id, work_item_id, template, phases, state, created_at, updated_at) VALUES (?, ?, ?, 'task', ?, 'completed', ?, ?)")
    .run(run, input.projectId, input.workItemId, JSON.stringify([input.phase]), input.at, input.at);
  const attempt = (n: number, state: string, selection: object) => {
    const id = `hist-${input.key}-a${n}`;
    db.prepare('INSERT INTO phase_attempts (id, run_id, phase, attempt, state, selection, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, run, input.phase, n, state, JSON.stringify(selection), input.at, input.at);
    return id;
  };
  const review = (attemptId: string, seat: { agentId: string; provider: string }, verdict: string, findings: object[]) =>
    db.prepare("INSERT INTO reviews (id, attempt_id, reviewer_agent_id, provider, verdict, summary, findings, artifact_hash, created_at) VALUES (?, ?, ?, ?, ?, '', ?, 'h', ?)")
      .run(`${attemptId}-${seat.agentId}`, attemptId, seat.agentId, seat.provider, verdict, JSON.stringify(findings), input.at);
  const first = attempt(1, 'revision_requested', {});
  for (const seat of input.caught) review(first, seat, 'changes_requested', [finding]);
  for (const seat of input.missed ?? []) review(first, seat, 'approved', []);
  for (const seat of input.invalid ?? []) review(first, seat, 'invalid', []);
  const second = attempt(2, 'complete', input.rejected ? { rulings: [{ ...finding, ruled: 'reject', reason: 'Outside the brief' }] } : {});
  for (const seat of [...input.caught, ...(input.missed ?? [])]) review(second, seat, 'approved', []);
}

/**
 * A person's unsaved edit in a file the work item's merge changes, in the checkout at `checkout`: the merge must hold.
 * (Unsaved edits to other files do not hold a merge.) A file the task adds is written as an untracked file.
 */
export async function unsavedEditInMergedFile(rt: Runtime, checkout: string, workItemId: string, text = '# my unsaved work\n'): Promise<string> {
  const branch = rt.worktrees.forWorkItem(workItemId)!.branch;
  const target = (await git(checkout, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
  const file = (await git(checkout, ['diff', '--name-only', target, branch])).stdout.split('\n').filter(Boolean)[0]!;
  writeFileSync(join(checkout, file), text);
  return file;
}
