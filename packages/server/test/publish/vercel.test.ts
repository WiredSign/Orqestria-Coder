/**
 * The Vercel adapter (design §8.2) against the fake CLI, which replays what spike S1 recorded
 * (fixtures/publish/vercel). The `hand-` files there are written by hand for what S1 did not record;
 * manifest.json says so for each. No test runs the real vercel binary or reaches the network: the
 * CLI is fixtures/publish/bin/fake-cli.mjs, and every HTTP check goes to a fetch of the test's own.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StepContext, StepOutcome } from '../../src/publish/adapters/contract.ts';
import { VercelAdapter, vercelProjectName } from '../../src/publish/adapters/vercel.ts';
import type { ProjectAnalysis } from '../../src/publish/analysis/types.ts';
import { PublishEngine, type PublishEngineDeps } from '../../src/publish/engine.ts';
import { RunLogs } from '../../src/publish/logs.ts';
import { PublishStore } from '../../src/publish/store.ts';
import { PublishTools } from '../../src/publish/tools.ts';
import type {
  DeploymentPlan,
  DeploymentStep,
  DeploymentTarget,
  Environment,
  Json,
  PlanKind,
  SourceRevision,
  StepKind,
} from '../../src/publish/types.ts';
import type { Runtime } from '../../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../helpers.ts';
import { adapterContract } from './adapterContract.ts';
import { FAKE_CLI, FakeCliKit, type FakeCall, type FakeResponse, type FakeRule, fixture } from './fakeCli.ts';

const AT = '2026-10-21T10:00:00.000Z';
const REVISION: SourceRevision = { sha: 'a'.repeat(40), subject: 'Ship it', date: AT, treeHash: 'b'.repeat(40) };

/** The names in the S1 recordings. */
const PROJECT = 'orqestria-spike';
const PRJ = 'prj_PVYjKiDHjbGljkPFBxCAuANrrjHL';
const TEAM = 'team_exampleExampleExample00';
const DPL = 'dpl_GPDEz9Mww2LbF1SwpUrESmG4P7qY';
const DPL_HOST = 'orqestria-spike-5embd3lbb-example-team.vercel.app';
const DPL_URL = `https://${DPL_HOST}`;
const PROD_HOST = 'orqestria-spike.vercel.app';
const PROD_URL = `https://${PROD_HOST}`;
const TEST_ALIAS = 'orqestria-spike-test-example-team.vercel.app';
/** The production deployments of the rollback recordings: the current one, the one before it, the first one. */
const CURRENT = 'dpl_BvRt6YC8EfN6FNdB8KDcGXcsLDJe';
const PREVIOUS = 'dpl_5XwpnAMM8NrurP6CTauYcrKRkXsS';
const FIRST = 'dpl_JA4hifFsFJsAn4H2MbrKSDfmWjGH';
const PREVIOUS_HOST = 'orqestria-spike-8n4hgg1ab-example-team.vercel.app';
const SECRET = 's3cr3t';

let dir: string;
let kit: FakeCliKit;
const runtimes: Runtime[] = [];

beforeEach(() => {
  dir = scratchDir();
  kit = new FakeCliKit(dir);
});

afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  cleanup(dir);
});

// ------------------------------------------------------------ the fake CLI's rules

const out = (stdout?: string, stderr?: string, exitCode = 0): FakeResponse => ({
  ...(stdout ? { stdout: fixture(stdout) } : {}), ...(stderr ? { stderr: fixture(stderr) } : {}), exitCode,
});
const rule = (argv: string[], stdout?: string, stderr?: string, exitCode = 0): FakeRule => ({ argv, ...out(stdout, stderr, exitCode) });
const sequence = (argv: string[], ...responses: FakeResponse[]): FakeRule => ({ argv, responses });

const VERSION = rule(['--version'], 'version-ok.stdout.txt', 'version-ok.stderr.txt');
const WHOAMI = rule(['whoami'], 'whoami-json-ok.stdout.txt');
/** The project exists and has a production deployment. */
const PROJECT_LIVE = rule(['project', 'list'], 'hand-project-list-json-with-production.stdout.txt', 'project-list-json-ok.stderr.txt');
/** The project exists and was never deployed (`latestProductionUrl: "--"`). */
const PROJECT_EMPTY = rule(['project', 'list'], 'project-list-json-ok.stdout.txt', 'project-list-json-ok.stderr.txt');
const api = (file: string): FakeRule => rule(['api', `/v9/projects/${PROJECT}`], file);
const API_PROTECTED = api('hand-api-project-unlinked.stdout.txt');
const ENV_RM = rule(['env', 'rm'], undefined, 'env-rm-ok.stderr.txt');
const ENV_LS = rule(['env', 'ls'], 'env-ls-json-ok.stdout.txt', 'env-ls-json-ok.stderr.txt');
const DEPLOY = rule(['deploy'], 'deploy-nowait-ok.stdout.txt', 'deploy-nowait-ok.stderr.txt');
const inspect = (what: string, ...responses: FakeResponse[]): FakeRule => sequence(['inspect', what, '--json'], ...responses);
const READY = out('inspect-ready-json.stdout.txt', 'inspect-ready-json.stderr.txt');
const BUILDING = out('inspect-building-json.stdout.txt', 'inspect-building-json.stderr.txt');
const ERRORED = out('inspect-errored-json.stdout.txt', 'inspect-errored-json.stderr.txt', 1);
const NOT_FOUND = out(undefined, 'inspect-not-found.stderr.txt', 1);
/** `inspect <host or alias>`: source-only (spikes doc, To measure in Task 22), so hand-written. */
const BY_HOST_PREVIEW = out('hand-inspect-by-host-preview-json.stdout.txt');
const PROD_NEW = out('hand-inspect-by-host-production-new-json.stdout.txt');
const PROD_CURRENT = out('hand-inspect-by-host-production-current-json.stdout.txt');
const PROD_ROLLED_BACK = out('hand-inspect-by-host-production-rolled-back-json.stdout.txt');

function envAdd(file: string): { rule: FakeRule; stdin: string } {
  const stdin = join(dir, 'env-add-stdin.txt');
  return { rule: { ...rule(['env', 'add'], undefined, file), stdinTo: stdin }, stdin };
}

/** The config folder PublishTools passes with `-Q`. */
const configDir = (): string => join(dir, 'cli', 'vercel');
const tail = (): string[] => ['--non-interactive', '-Q', configDir()];
/** A call's line as the calls file holds it, without the stdin the fake CLI saved for `stdinTo` rules. */
const withoutStdin = (call: FakeCall): string => JSON.stringify({ ...call, stdin: null });

function makeTools(): PublishTools {
  return new PublishTools({ toolsDir: join(dir, 'tools'), cliDir: join(dir, 'cli'), binaries: { vercel: FAKE_CLI }, env: kit.env() });
}

// ------------------------------------------------------------ the app the checks fetch

/** A fetch that answers for Vercel hosts with a page carrying `deploymentId`, and refuses anything else. */
function appServing(deploymentId: string, status = 200): { fetch: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const answer: typeof fetch = async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    urls.push(url);
    if (!new URL(url).hostname.endsWith('.vercel.app')) throw new Error(`the test must not reach ${url}`);
    const body = `<!doctype html><html><head><title>Shop</title></head><body><h1>Shop</h1>\n<script async data-deployment-id="${deploymentId}" src="https://vercel.live/_next-live/feedback/feedback.js"></script></body></html>`;
    return new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
  };
  return { fetch: answer, urls };
}

const noNetwork: typeof fetch = async (input) => {
  throw new Error(`the test must not reach ${String(input)}`);
};

// ------------------------------------------------------------ targets, analyses, contexts

function aField<T>(value: T | null, certainty: 'sure' | 'guess' | 'unknown' = value === null ? 'unknown' : 'sure') {
  return { value, source: 'detected' as const, certainty, evidence: [] as string[] };
}

function anAnalysis(over: Partial<ProjectAnalysis> = {}): ProjectAnalysis {
  return {
    commitSha: REVISION.sha, runtime: aField('static'), runtimeVersion: aField<string>(null), framework: aField<string>(null),
    packageManager: aField<'npm'>(null), root: aField('.'), packages: [], build: aField<string[]>(null), start: aField<string[]>(null),
    port: aField<number>(null), outputDir: aField('.'), needsServerProcess: aField(false), workers: aField<string[]>([]), cron: aField<string[]>([]),
    persistentFiles: aField<string[]>([]), database: aField<{ kind: 'postgres' | 'mysql' | 'sqlite' | 'other'; envNames: string[] }>(null),
    websockets: aField(false), envNames: [], healthPath: aField<string>(null), existingConfig: [],
    ...over,
  };
}

function aTarget(environment: Environment, over: Partial<DeploymentTarget> = {}): DeploymentTarget {
  return {
    id: 'target-1', projectId: 'project-1', environment, component: 'app', provider: 'vercel', state: 'ready',
    accountRef: { id: TEAM, name: 'example-team' }, remoteResourceId: PRJ, region: null, configuration: { projectName: PROJECT },
    secretRefs: {}, capabilitySnapshot: {}, wizard: { version: 1, answers: {}, history: [], current: null }, analysisId: null,
    createdAt: AT, updatedAt: AT,
    ...over,
  };
}

function aStep(key: string, kind: StepKind, input: Json, over: Partial<DeploymentStep> = {}): DeploymentStep {
  return {
    key, kind, effect: 'remote', retry: 'reconcile', abortable: false, input,
    runId: 'run-1', position: 5, state: 'running', attempt: 1, idempotencyKey: `run-1:${key}:1`, providerOperationId: null, operationAttempt: null,
    checkpoint: null, error: null, startedAt: AT, finishedAt: null,
    ...over,
  };
}

/** The preflight's row as a run of the recordings leaves it: the team and the project it found. */
const PREFLIGHT_DONE = aStep('vercel.preflight', 'preflight', { projectName: PROJECT }, {
  position: 0, state: 'succeeded', checkpoint: { orgId: TEAM, scope: 'example-team', projectId: PRJ },
});

interface Played {
  ctx: StepContext;
  recorded: Array<{ id: string; inspectsBefore: number }>;
  processes: number[];
  checkpoints: Json[];
  lines: string[];
}

/** A StepContext for one call of the adapter, outside the engine. */
function contextFor(step: DeploymentStep, options: { target?: DeploymentTarget; earlier?: DeploymentStep[]; secrets?: Record<string, string>; plan?: Partial<DeploymentPlan> } = {}): Played {
  const workDir = join(dir, 'work', 'run-1');
  mkdirSync(workDir, { recursive: true });
  const played: Played = { recorded: [], processes: [], checkpoints: [], lines: [], ctx: undefined as unknown as StepContext };
  const plan: DeploymentPlan = {
    steps: [], resourceDiff: [], dnsDiff: [], cost: [], quoteRefs: [], migrationPlan: null,
    rollbackPlan: { capability: 'code', previousReleaseId: null }, downtime: 'none', warnings: [], blockers: [],
    id: 'plan-1', targetId: 'target-1', kind: 'publish', sourceRevision: REVISION, artifactHash: REVISION.treeHash, planHash: 'hash',
    state: 'used', expiresAt: '2026-10-22T10:00:00.000Z', createdAt: AT,
    ...options.plan,
  };
  played.ctx = {
    runId: 'run-1', step, target: options.target ?? aTarget('live'), plan, workDir,
    log: (line) => played.lines.push(line),
    secret: (name) => {
      const value = options.secrets?.[name];
      if (value === undefined) throw new Error(`no secret ${name} in this test`);
      return value;
    },
    checkpoint: (data) => played.checkpoints.push(data),
    recordOperation: (id) => played.recorded.push({ id, inspectsBefore: kit.callsOf('inspect').length }),
    recordProcess: (pgid) => played.processes.push(pgid),
    signal: new AbortController().signal,
    source: async () => {
      const src = join(workDir, 'src');
      mkdirSync(src, { recursive: true });
      writeFileSync(join(src, 'index.html'), '<h1>Shop</h1>\n');
      return src;
    },
    earlier: (key) => options.earlier?.find((row) => row.key === key) ?? null,
  };
  return played;
}

const failure = (outcome: StepOutcome) => {
  expect(outcome.state).toBe('failed');
  return outcome as Extract<StepOutcome, { state: 'failed' }>;
};

// ------------------------------------------------------------ the engine around the adapter

interface World {
  rt: Runtime;
  store: PublishStore;
  engine: PublishEngine;
  adapter: VercelAdapter;
  target: DeploymentTarget;
  logs: RunLogs;
  home: string;
}

/** A scratch Orqestria home with a project, a Vercel target of `environment` and an engine that drives the adapter. */
async function world(environment: Environment, options: {
  home?: string; configuration?: { [key: string]: Json }; secrets?: Record<string, string>; fetch?: typeof fetch;
  crash?: PublishEngineDeps['crash']; remoteResourceId?: string | null; analysis?: ProjectAnalysis;
} = {}): Promise<World> {
  const home = options.home ?? dir;
  mkdirSync(home, { recursive: true });
  const rt = makeRuntime(home);
  runtimes.push(rt);
  const repo = await makeRepo(home);
  const projectId = (await rt.projects.register({ repoPath: repo }, 'person')).id;
  const store = new PublishStore(rt.db);
  const secretRefs = Object.fromEntries(Object.entries(options.secrets ?? {}).map(([name, value]) => [name, rt.secrets.put(value)]));
  const target = store.createTarget({
    projectId, environment, component: 'app', provider: 'vercel', state: 'ready', accountRef: { id: TEAM, name: 'example-team' },
    remoteResourceId: options.remoteResourceId === undefined ? PRJ : options.remoteResourceId, region: null,
    configuration: { projectName: PROJECT, ...options.configuration }, secretRefs,
  });
  const adapter = new VercelAdapter({ tools: makeTools(), fetch: options.fetch ?? noNetwork, pollMs: 1 });
  return { rt, store, target, adapter, home, ...engineOn(rt, store, adapter, home, options.crash, options.analysis) };
}

function engineOn(rt: Runtime, store: PublishStore, adapter: VercelAdapter, home: string, crash?: PublishEngineDeps['crash'], analysis = anAnalysis()) {
  const logs = new RunLogs({ dir: join(home, 'logs'), events: rt.events });
  const engine = new PublishEngine({
    db: rt.db, events: rt.events, store, adapters: { vercel: adapter }, secrets: rt.secrets, logs, workRoot: join(home, 'work'),
    analysisFor: () => analysis,
    projectRepo: (id) => {
      const project = rt.projects.get(id);
      return { repoPath: project.repoPath, defaultBranch: project.defaultBranch };
    },
    delaysMs: [1, 1, 1],
    pollMs: 1,
    ...(crash ? { crash } : {}),
  });
  return { engine, logs };
}

async function planOf(w: World, kind: PlanKind = 'publish'): Promise<DeploymentPlan> {
  return w.engine.createPlan(w.target.id, kind, 'person');
}

async function publish(w: World, kind: PlanKind = 'publish') {
  const plan = await planOf(w, kind);
  expect(plan.blockers).toEqual([]);
  w.engine.approve(plan.id, plan.planHash, 'person');
  const run = w.engine.start(plan.id, plan.planHash, 'person');
  return { plan, run, done: await w.engine.settled(run.id) };
}

const stepOf = (w: World, runId: string, key: string) => w.store.steps(runId).find((step) => step.key === key);
const runLog = (w: World, runId: string) => w.logs.open(runId, w.target.projectId).read(0).lines.join('\n');
const argvOf = (first: string) => kit.callsOf(first).map((call) => call.argv);

/** The rules of a whole Live publish of an existing project, with SPIKE_VAR set; the build is polled once. */
function liveRules(): { rules: FakeRule[]; stdin: string } {
  const add = envAdd('env-add-production-ok.stderr.txt');
  return {
    stdin: add.stdin,
    rules: [VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED, ENV_RM, add.rule, ENV_LS, DEPLOY, inspect(DPL, BUILDING, READY), inspect(PROD_HOST, PROD_NEW)],
  };
}

/** The rules of a whole Test publish: env, the bypass secret, a preview, the stable alias and a check through `vercel curl`. */
function testRules(): { rules: FakeRule[]; stdin: string } {
  const add = envAdd('env-add-preview-ok.stderr.txt');
  return {
    stdin: add.stdin,
    rules: [
      VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED, ENV_RM, add.rule, ENV_LS,
      sequence(['project', 'protection', '--json'], out('hand-project-protection-show-json-none.stdout.txt'), out('project-protection-show-json.stdout.txt')),
      rule(['project', 'protection', 'enable'], 'project-protection-enable-bypass-ok.stdout.txt'),
      DEPLOY, inspect(DPL, READY),
      rule(['alias', 'set'], undefined, 'alias-set-ok.stderr.txt'), inspect(TEST_ALIAS, BY_HOST_PREVIEW),
      rule(['curl', '/', '--deployment', DPL_URL, '-Q', configDir(), '--', '-s', '-o'], 'curl-status-code-ok.stdout.txt', 'curl-status-code-ok.stderr.txt'),
      rule(['curl', '/', '--deployment', DPL_URL, '-Q', configDir(), '--', '-s'], 'curl-protected-ok.stdout.txt'),
    ],
  };
}

// ------------------------------------------------------------ the shared contract

adapterContract('vercel', async () => {
  kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED]);
  return { adapter: new VercelAdapter({ tools: makeTools(), fetch: noNetwork }), target: aTarget('live'), analysis: anAnalysis(), revision: REVISION };
});

// ------------------------------------------------------------ project names

describe('vercelProjectName', () => {
  it('project names are slugged and made unique', async () => {
    const none = async () => false;
    expect(await vercelProjectName('Tavaszi Kampány', none)).toBe('tavaszi-kampany');
    const asked: string[] = [];
    const takenOnce = async (name: string) => {
      asked.push(name);
      return name === 'tavaszi-kampany';
    };
    expect(await vercelProjectName('Tavaszi Kampány', takenOnce)).toBe('tavaszi-kampany-2');
    expect(asked).toEqual(['tavaszi-kampany', 'tavaszi-kampany-2']);
    const twoTaken = async (name: string) => name === 'tavaszi-kampany' || name === 'tavaszi-kampany-2';
    expect(await vercelProjectName('Tavaszi Kampány', twoTaken)).toBe('tavaszi-kampany-3');
  });

  it('keeps only what Vercel accepts: lowercase letters, digits, dot, underscore and single hyphens, up to 100 characters', async () => {
    const none = async () => false;
    expect(await vercelProjectName('Árvíztűrő Tükörfúrógép', none)).toBe('arvizturo-tukorfurogep');
    expect(await vercelProjectName('Größe & Straße!', none)).toBe('grosse-strasse');
    expect(await vercelProjectName('  --My   Site---v2.0_beta  ', none)).toBe('my-site-v2.0_beta');
    expect(await vercelProjectName('日本語', none)).toBe('site');
    const long = await vercelProjectName('a'.repeat(120), async (name) => name === 'a'.repeat(100));
    expect(long).toBe(`${'a'.repeat(98)}-2`);
    for (const name of ['Tavaszi Kampány', 'a---b', '-x-', `${'é'.repeat(150)}`]) {
      const slug = await vercelProjectName(name, none);
      expect(slug).toMatch(/^[a-z0-9][a-z0-9._-]{0,99}$/);
      expect(slug).not.toContain('---');
    }
  });
});

// ------------------------------------------------------------ capabilities and plans

describe('capabilities and plans', () => {
  it('says what Vercel can run, and never claims a server process, a disk, workers, cron, sockets or purchase; it binds domains (M2)', async () => {
    const adapter = new VercelAdapter({ tools: makeTools() });
    const caps = await adapter.capabilities(aTarget('live'));
    expect(caps).toEqual({
      runtimes: ['static', 'node'],
      features: { serverProcess: false, persistentDisk: false, workers: false, cron: false, websockets: false },
      rollback: 'code', environments: ['test', 'live'], dns: true, purchase: false,
    });
    expect(await adapter.rollbackCapabilities(aTarget('live'))).toBe('code');
    // Test is a preview: no recorded command puts an older preview back, so nothing is claimed.
    expect(await adapter.rollbackCapabilities(aTarget('test'))).toBe('none');
  });

  it('a Live plan of an existing project: check, env values, upload, release, verify; usage-based cost, Pro when it is a business', async () => {
    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED]);
    const adapter = new VercelAdapter({ tools: makeTools() });
    const target = aTarget('live', { secretRefs: { SPIKE_VAR: 'file:x' }, configuration: { projectName: PROJECT, business: true } });

    const draft = await adapter.plan({ target, analysis: anAnalysis({ healthPath: aField('/health') }), revision: REVISION, kind: 'publish' });

    expect(draft.blockers).toEqual([]);
    expect(draft.steps.map((step) => [step.key, step.kind, step.effect, step.retry, step.abortable])).toEqual([
      ['vercel.preflight', 'preflight', 'none', 'safe', true],
      ['vercel.env', 'settings', 'remote', 'safe', false],
      ['vercel.upload', 'upload', 'remote', 'reconcile', false],
      ['vercel.release', 'release', 'remote', 'reconcile', false],
      ['vercel.verify', 'verify_app', 'none', 'safe', true],
    ]);
    expect(draft.steps[0]?.input).toEqual({ projectName: PROJECT, accountId: TEAM, project: 'existing', projectId: PRJ, environment: 'live' });
    expect(draft.steps[1]?.input).toEqual({ projectName: PROJECT, names: ['SPIKE_VAR'], environment: 'production' });
    expect(draft.steps[2]?.input).toEqual({ projectName: PROJECT, production: true });
    expect(draft.steps[4]?.input).toEqual({ projectName: PROJECT, method: 'fetch', healthPath: '/health' });
    expect(draft.cost).toEqual([{ kind: 'usage_based', item: 'vercel_usage' }, { kind: 'billed_elsewhere', item: 'vercel_pro' }]);
    expect(draft.rollbackPlan).toEqual({ capability: 'code', previousReleaseId: null });
    expect(draft.resourceDiff).toEqual([
      { action: 'change', item: 'vercel_env', name: 'SPIKE_VAR', paid: false },
      { action: 'create', item: 'vercel_deployment', name: PROJECT, paid: false },
    ]);
  });

  it('copies the analysis blockers and warnings into the plan', async () => {
    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED]);
    const adapter = new VercelAdapter({ tools: makeTools() });
    const analysis = anAnalysis({ workers: aField(['node worker.js']), packageManager: aField('npm') });

    const draft = await adapter.plan({ target: aTarget('live', { configuration: { projectName: PROJECT } }), analysis, revision: REVISION, kind: 'publish' });

    expect(draft.blockers).toContainEqual({ code: 'incompatible', params: { reason: 'needs_background_worker' } });
    expect(draft.warnings).toContainEqual({ code: 'health_path_missing' });
    expect(draft.warnings).toContainEqual({ code: 'no_lockfile' });
  });

  it('a missing project gets a create step, found by its exact name only', async () => {
    kit.setRules([VERSION, WHOAMI, rule(['project', 'list'], 'hand-project-list-json-substring.stdout.txt')]);
    const adapter = new VercelAdapter({ tools: makeTools() });

    const draft = await adapter.plan({ target: aTarget('live', { remoteResourceId: null }), analysis: anAnalysis(), revision: REVISION, kind: 'publish' });

    // `--filter` matched orqestria-spike-old; that is not the project.
    expect(draft.steps.map((step) => step.key)).toEqual(['vercel.preflight', 'vercel.project', 'vercel.upload', 'vercel.release', 'vercel.verify']);
    expect(draft.steps[0]?.input).toMatchObject({ project: 'create', projectId: null });
    expect(draft.resourceDiff).toContainEqual({ action: 'create', item: 'vercel_project', name: PROJECT, paid: false });
    expect(argvOf('project')).toEqual([['project', 'list', '--json', '--filter', PROJECT, ...tail()]]);
  });

  it('vercel_needs_live_first: a Test plan into a project with no production deployment is blocked', async () => {
    kit.setRules([VERSION, WHOAMI, PROJECT_EMPTY, API_PROTECTED]);
    const adapter = new VercelAdapter({ tools: makeTools() });

    const test = await adapter.plan({ target: aTarget('test'), analysis: anAnalysis(), revision: REVISION, kind: 'publish' });
    expect(test.blockers).toContainEqual({ code: 'vercel_needs_live_first' });

    // Live goes first: the same project is fine for it.
    const live = await adapter.plan({ target: aTarget('live'), analysis: anAnalysis(), revision: REVISION, kind: 'publish' });
    expect(live.blockers).toEqual([]);
  });

  it('a git-linked project warns that pushes also publish, and the plan never changes that link', async () => {
    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, api('hand-api-project-linked.stdout.txt')]);
    const adapter = new VercelAdapter({ tools: makeTools() });

    const draft = await adapter.plan({ target: aTarget('live'), analysis: anAnalysis(), revision: REVISION, kind: 'publish' });

    expect(draft.warnings).toContainEqual({ code: 'provider_deploys_on_push', params: { provider: 'Vercel', branch: 'main' } });
    expect(draft.blockers).toEqual([]);
    // Only reads: the project object by GET, and no step that touches git settings.
    expect(argvOf('api')).toEqual([['api', `/v9/projects/${PROJECT}`, '--raw', ...tail()]]);
    expect(draft.steps.map((step) => step.key)).toEqual(['vercel.preflight', 'vercel.upload', 'vercel.release', 'vercel.verify']);

    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED]);
    const unlinked = await adapter.plan({ target: aTarget('live'), analysis: anAnalysis(), revision: REVISION, kind: 'publish' });
    expect(unlinked.warnings.map((notice) => notice.code)).not.toContain('provider_deploys_on_push');
  });

  it('an unreadable git link gives a warning, not a blocker', async () => {
    // Ruling 60: the plan does not need the link to publish; the person is told it is not known.
    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, rule(['api', `/v9/projects/${PROJECT}`], undefined, 'hand-error-enotfound.stderr.txt', 1)]);
    const adapter = new VercelAdapter({ tools: makeTools() });

    const live = await adapter.plan({ target: aTarget('live'), analysis: anAnalysis(), revision: REVISION, kind: 'publish' });
    expect(live.blockers).toEqual([]);
    expect(live.warnings).toContainEqual({ code: 'provider_link_unknown' });
    expect(live.warnings.map((notice) => notice.code)).not.toContain('provider_deploys_on_push');
    expect(live.steps.map((step) => step.key)).toEqual(['vercel.preflight', 'vercel.upload', 'vercel.release', 'vercel.verify']);

    // Test, with the protection unknown too: counted as protected, so the bypass step (which checks first) is planned.
    const test = await adapter.plan({ target: aTarget('test'), analysis: anAnalysis(), revision: REVISION, kind: 'publish' });
    expect(test.blockers).toEqual([]);
    expect(test.warnings).toContainEqual({ code: 'provider_link_unknown' });
    expect(test.steps.map((step) => step.key)).toContain('vercel.bypass');
  });

  it('a protected Test gets the bypass settings step and a check through vercel curl; an existing secret needs no step', async () => {
    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED]);
    const adapter = new VercelAdapter({ tools: makeTools() });

    const first = await adapter.plan({ target: aTarget('test'), analysis: anAnalysis(), revision: REVISION, kind: 'publish' });
    expect(first.steps.map((step) => [step.key, step.kind, step.effect, step.retry])).toEqual([
      ['vercel.preflight', 'preflight', 'none', 'safe'],
      ['vercel.bypass', 'settings', 'remote', 'safe'],
      ['vercel.upload', 'upload', 'remote', 'reconcile'],
      ['vercel.release', 'release', 'remote', 'reconcile'],
      ['vercel.alias', 'release', 'remote', 'safe'],
      ['vercel.verify', 'verify_app', 'none', 'safe'],
    ]);
    expect(first.steps.find((step) => step.key === 'vercel.alias')?.input).toEqual({ projectName: PROJECT, alias: TEST_ALIAS });
    expect(first.steps.find((step) => step.key === 'vercel.verify')?.input).toEqual({ projectName: PROJECT, method: 'curl', healthPath: null });
    expect(first.resourceDiff).toContainEqual({ action: 'create', item: 'vercel_protection_bypass', name: PROJECT, paid: false });
    expect(first.rollbackPlan.capability).toBe('none');

    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, api('hand-api-project-bypass.stdout.txt')]);
    const later = await adapter.plan({ target: aTarget('test'), analysis: anAnalysis(), revision: REVISION, kind: 'publish' });
    expect(later.steps.map((step) => step.key)).not.toContain('vercel.bypass');
    expect(later.steps.find((step) => step.key === 'vercel.verify')?.input).toMatchObject({ method: 'curl' });

    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, api('hand-api-project-unprotected.stdout.txt')]);
    const open = await adapter.plan({ target: aTarget('test'), analysis: anAnalysis(), revision: REVISION, kind: 'publish' });
    expect(open.steps.map((step) => step.key)).not.toContain('vercel.bypass');
    expect(open.steps.find((step) => step.key === 'vercel.verify')?.input).toMatchObject({ method: 'fetch' });
  });

  it('without the bypass step a Test is checked through Vercel only, and the plan says so', async () => {
    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED]);
    const adapter = new VercelAdapter({ tools: makeTools() });
    const target = aTarget('test', { configuration: { projectName: PROJECT, automationBypass: false } });

    const draft = await adapter.plan({ target, analysis: anAnalysis(), revision: REVISION, kind: 'publish' });

    expect(draft.steps.map((step) => step.key)).not.toContain('vercel.bypass');
    expect(draft.steps.find((step) => step.key === 'vercel.verify')?.input).toMatchObject({ method: 'provider' });
    expect(draft.warnings).toContainEqual({ code: 'checked_through_provider' });
  });

  it('blocks a plan it cannot make safely: no project name, another account, a replaced project, a bad env name, a CLI that fails', async () => {
    const adapter = new VercelAdapter({ tools: makeTools() });
    const blockers = async (target: DeploymentTarget) => (await adapter.plan({ target, analysis: anAnalysis(), revision: REVISION, kind: 'publish' })).blockers;

    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED]);
    expect(await blockers(aTarget('live', { configuration: {} }))).toContainEqual({ code: 'vercel_project_name_missing' });
    expect(await blockers(aTarget('live', { configuration: { projectName: '--prod' } }))).toContainEqual({ code: 'vercel_project_name_invalid' });
    expect(await blockers(aTarget('live', { accountRef: { id: 'team_someoneElse', name: 'someone' } }))).toContainEqual({ code: 'vercel_other_account', params: { name: 'example-team' } });
    expect(await blockers(aTarget('live', { remoteResourceId: 'prj_another' }))).toContainEqual({ code: 'vercel_project_mismatch', params: { name: PROJECT } });
    expect(await blockers(aTarget('live', { secretRefs: { '--token': 'file:x' } }))).toContainEqual({ code: 'vercel_invalid_env_name', params: { name: '--token' } });

    kit.setRules([VERSION, rule(['whoami'], 'whoami-json-loggedout.stdout.txt', undefined, 1)]);
    expect(await blockers(aTarget('live'))).toContainEqual({ code: 'vercel_signed_out' });

    kit.setRules([VERSION, WHOAMI, rule(['project', 'list'], undefined, 'hand-error-enotfound.stderr.txt', 1)]);
    expect(await blockers(aTarget('live'))).toContainEqual({ code: 'provider_check_failed', params: { provider: 'vercel', reason: 'network' } });
  });

  it('validates the connection by whoami alone', async () => {
    kit.setRules([VERSION, WHOAMI]);
    const adapter = new VercelAdapter({ tools: makeTools() });
    expect(await adapter.validateConnection(aTarget('live'))).toEqual({
      ok: true, account: { id: TEAM, name: 'example-team', plan: 'hobby' }, scopes: [{ id: TEAM, name: "example-team's projects", slug: 'example-team' }],
    });
    expect(await adapter.validateConnection(aTarget('live', { accountRef: { id: 'team_other' } }))).toMatchObject({
      ok: false, error: { reason: 'login_expired', params: { cause: 'other_account' } },
    });

    kit.setRules([VERSION, rule(['whoami'], 'whoami-json-loggedout.stdout.txt', undefined, 1)]);
    expect(await adapter.validateConnection(aTarget('live'))).toEqual({ ok: false, error: { reason: 'login_expired' } });
    expect(kit.calls().map((call) => call.argv[0])).toEqual(['--version', 'whoami', 'whoami', 'whoami']);
  });
});

// ------------------------------------------------------------ whole runs

describe('publishing through the engine', () => {
  it('Test publishes a preview and Live publishes production', async () => {
    const test = testRules();
    kit.setRules(test.rules);
    const t = await world('test', { home: join(dir, 'test-home'), secrets: { SPIKE_VAR: SECRET } });
    const testRun = await publish(t);

    expect(testRun.done.state).toBe('succeeded');
    const testDeploys = argvOf('deploy');
    expect(testDeploys).toEqual([['deploy', '--project', PROJECT, '--no-wait', '--meta', `orqestriaStep=${testRun.run.id}:vercel.upload:1`, ...tail()]]);
    expect(argvOf('env').filter((argv) => argv[1] !== 'ls').map((argv) => argv.slice(0, 5))).toEqual([
      ['env', 'rm', 'SPIKE_VAR', '--environment', 'preview'],
      ['env', 'add', 'SPIKE_VAR', '--environment', 'preview'],
    ]);
    // The preview gets the stable Test address, and the address is checked to point at it.
    expect(argvOf('alias')).toEqual([['alias', 'set', DPL_URL, TEST_ALIAS, ...tail()]]);
    // The release carries the stable Test address, which Open goes to (Ruling 99, M3); one release, not two.
    expect(t.store.liveRelease(t.target.id)).toMatchObject({ providerReleaseId: DPL, url: `https://${TEST_ALIAS}`, state: 'live' });
    expect(t.store.releases(t.target.id)).toHaveLength(1);
    expect(stepOf(t, testRun.run.id, 'vercel.alias')?.checkpoint).toEqual({ alias: `https://${TEST_ALIAS}` });

    // Live, in its own home, from the same recordings.
    writeFileSync(kit.callsFile, '');
    const live = liveRules();
    kit.setRules(live.rules);
    const app = appServing(DPL);
    const l = await world('live', { home: join(dir, 'live-home'), secrets: { SPIKE_VAR: SECRET }, fetch: app.fetch });
    const liveRun = await publish(l);

    expect(liveRun.done.state).toBe('succeeded');
    expect(argvOf('deploy')).toEqual([['deploy', '--project', PROJECT, '--no-wait', '--meta', `orqestriaStep=${liveRun.run.id}:vercel.upload:1`, '--prod', ...tail()]]);
    expect(argvOf('env').filter((argv) => argv[1] !== 'ls').map((argv) => argv.slice(0, 5))).toEqual([
      ['env', 'rm', 'SPIKE_VAR', '--environment', 'production'],
      ['env', 'add', 'SPIKE_VAR', '--environment', 'production'],
    ]);
    expect(argvOf('alias')).toEqual([]);
    // Live is the production address, checked by fetching it.
    expect(l.store.liveRelease(l.target.id)).toMatchObject({ providerReleaseId: DPL, url: PROD_URL, state: 'live' });
    expect(app.urls).toEqual([`${PROD_URL}/`]);
    expect(stepOf(l, liveRun.run.id, 'vercel.verify')?.checkpoint).toMatchObject({ verifiedBy: 'app', ok: true });
    // Ruling 65: every step that started the CLI recorded its process group, for recovery to stop.
    expect(l.store.processes(liveRun.run.id).map((entry) => entry.key)).toEqual(['vercel.preflight', 'vercel.env', 'vercel.upload', 'vercel.release']);
  });

  it('a Live release waits until production shows the deployment, then is released', async () => {
    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED, DEPLOY, inspect(DPL, READY), inspect(PROD_HOST, PROD_CURRENT, PROD_NEW)]);
    const w = await world('live', { fetch: appServing(DPL).fetch });

    const { run, done } = await publish(w);

    expect(done.state).toBe('succeeded');
    const releaseStates = w.rt.events.readAfter({ limit: 5000 })
      .filter((event) => event.type === 'publish.step_state_changed' && (event.payload as { key?: string }).key === 'vercel.release')
      .map((event) => (event.payload as { state: string }).state);
    // Ready, but production still served the deployment before: it waited, then took the release.
    expect(releaseStates).toEqual(['running', 'waiting_provider', 'succeeded']);
    expect(w.store.liveRelease(w.target.id)).toMatchObject({ providerReleaseId: DPL, url: PROD_URL });
    expect(stepOf(w, run.id, 'vercel.release')?.checkpoint).toEqual({ deploymentId: DPL, url: PROD_URL, deploymentUrl: DPL_URL });
  });

  it('a Live release whose production never moves fails with production_not_moved', async () => {
    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED, DEPLOY, inspect(DPL, READY), inspect(PROD_HOST, PROD_CURRENT)]);
    const w = await world('live', { fetch: appServing(DPL).fetch });

    const { run, done } = await publish(w);

    expect(done.state).toBe('failed');
    expect(stepOf(w, run.id, 'vercel.release')).toMatchObject({
      state: 'failed', error: { reason: 'provider_unavailable', params: { cause: 'production_not_moved' }, transient: false },
    });
    expect(w.store.liveRelease(w.target.id)).toBeNull();
    expect(stepOf(w, run.id, 'vercel.verify')?.state).toBe('pending');
  });

  it.each([
    ['a 403', rule(['deploy'], undefined, 'hand-deploy-nowait-403.stderr.txt', 1)],
    ['garbled JSON', rule(['deploy'], 'hand-deploy-nowait-garbled.stdout.txt', 'deploy-nowait-ok.stderr.txt')],
  ] as const)('%s after the Inspect line ends with the deployment collected, not with the run failed', async (_case, deploy) => {
    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED, deploy, inspect(DPL, READY), inspect(PROD_HOST, PROD_NEW)]);
    const w = await world('live', { fetch: appServing(DPL).fetch });

    const { run, done } = await publish(w);

    // Ruling 62: Vercel had the deployment, so the failure was transient and the recorded id was followed.
    expect(done.state).toBe('succeeded');
    expect(kit.callsOf('deploy')).toHaveLength(1);
    expect(stepOf(w, run.id, 'vercel.upload')).toMatchObject({ state: 'succeeded', attempt: 1, providerOperationId: DPL, error: null });
    expect(w.store.liveRelease(w.target.id)).toMatchObject({ providerReleaseId: DPL });
  });

  it('an env value goes on stdin, never in argv', async () => {
    const live = liveRules();
    kit.setRules(live.rules);
    const w = await world('live', { secrets: { SPIKE_VAR: SECRET }, fetch: appServing(DPL).fetch });

    const { run, done } = await publish(w);

    expect(done.state).toBe('succeeded');
    expect(readFileSync(live.stdin, 'utf8')).toBe(SECRET);
    const adds = kit.callsOf('env').filter((call) => call.argv[1] === 'add');
    expect(adds.map((call) => call.argv)).toEqual([['env', 'add', 'SPIKE_VAR', '--environment', 'production', ...tail()]]);
    // The fake CLI saves the stdin of a `stdinTo` rule into its call line; apart from that, no line holds the value.
    for (const call of kit.calls()) expect(withoutStdin(call)).not.toContain(SECRET);
    expect(kit.calls().filter((call) => call.stdin?.includes(SECRET)).map((call) => call.argv.slice(0, 2))).toEqual([['env', 'add']]);
    // `env rm` names the one environment; without it the CLI removes the value from every environment.
    expect(argvOf('env').find((argv) => argv[1] === 'rm')).toEqual(['env', 'rm', 'SPIKE_VAR', '--environment', 'production', '--yes', ...tail()]);
    expect(runLog(w, run.id)).not.toContain(SECRET);
    expect(JSON.stringify(w.rt.events.readAfter({ limit: 5000 }))).not.toContain(SECRET);
    expect(JSON.stringify(w.store.steps(run.id))).not.toContain(SECRET);
  });

  it('never runs vercel link, deploy --verify or --create-if-missing, and writes the link file only in its own folder', async () => {
    const add = envAdd('env-add-production-ok.stderr.txt');
    kit.setRules([
      VERSION, WHOAMI,
      // The plan, the preflight and the project step find nothing; after the create, the project is there.
      sequence(['project', 'list'], ...['empty', 'empty', 'empty'].map(() => out('hand-project-list-json-empty.stdout.txt')),
        out('hand-project-list-json-with-production.stdout.txt')),
      rule(['project', 'create'], undefined, 'project-add-new-ok.stderr.txt'),
      ENV_RM, add.rule, ENV_LS, DEPLOY, inspect(DPL, READY), inspect(PROD_HOST, PROD_NEW),
    ]);
    // The exported commit as the upload left it (the run removes it once it settles, Ruling 99 M4).
    let exported: { files: string[]; link: boolean } | null = null;
    const home = join(dir, 'link-home');
    const w = await world('live', {
      home, remoteResourceId: null, secrets: { SPIKE_VAR: SECRET }, fetch: appServing(DPL).fetch,
      crash: (point, key) => {
        if (point !== 'after_apply' || key !== 'vercel.upload') return;
        const [runId] = readdirSync(join(home, 'work'));
        exported = { files: readdirSync(join(home, 'work', runId!, 'src')), link: existsSync(join(home, 'work', runId!, 'src', '.vercel')) };
      },
    });

    const { plan, run, done } = await publish(w);

    expect(plan.steps.map((step) => step.key)).toContain('vercel.project');
    expect(done.state).toBe('succeeded');
    // Looked up first, created only when missing, read back after; the release reads the production address.
    expect(argvOf('project').map((argv) => argv.slice(0, 3))).toEqual([
      ['project', 'list', '--json'], ['project', 'list', '--json'], ['project', 'list', '--json'], ['project', 'create', PROJECT],
      ['project', 'list', '--json'], ['project', 'list', '--json'],
    ]);
    expect(stepOf(w, run.id, 'vercel.project')).toMatchObject({ state: 'succeeded', providerOperationId: PRJ, checkpoint: { projectId: PRJ } });
    const everything = kit.calls().map((call) => call.argv);
    expect(everything.filter((argv) => argv[0] === 'link')).toEqual([]);
    expect(everything.filter((argv) => argv.includes('--verify') || argv.includes('--create-if-missing'))).toEqual([]);
    // The link file sits in the run's own folder; the exported commit gets none.
    const work = join(w.home, 'work', run.id);
    expect(JSON.parse(readFileSync(join(work, 'vercel-link', '.vercel', 'project.json'), 'utf8'))).toEqual({ projectId: PRJ, orgId: TEAM, projectName: PROJECT });
    expect(exported).toEqual({ files: ['README.md'], link: false });
    expect(existsSync(join(work, 'src'))).toBe(false);
  });

  it('waits for a project it just created to show in the list, and creates it only once (Task 22: the list lags behind)', async () => {
    kit.setRules([
      VERSION, WHOAMI,
      // The plan, the preflight and the project step find nothing; the list shows the new project only on the third read-back.
      sequence(['project', 'list'], ...['plan', 'preflight', 'step', 'after create', 'again'].map(() => out('hand-project-list-json-empty.stdout.txt')),
        out('hand-project-list-json-with-production.stdout.txt')),
      rule(['project', 'create'], undefined, 'project-add-new-ok.stderr.txt'),
      API_PROTECTED, DEPLOY, inspect(DPL, READY), inspect(PROD_HOST, PROD_NEW),
    ]);
    const w = await world('live', { remoteResourceId: null, fetch: appServing(DPL).fetch });

    const { run, done } = await publish(w);

    expect(done.state).toBe('succeeded');
    expect(argvOf('project').filter((argv) => argv[1] === 'create')).toHaveLength(1);
    expect(stepOf(w, run.id, 'vercel.project')).toMatchObject({ state: 'succeeded', providerOperationId: PRJ });
  });

  it('the deployment id is recorded before inspect runs', async () => {
    kit.setRules([
      VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED,
      // The connection drops after Vercel took the deployment: the Inspect line came, the JSON did not.
      rule(['deploy'], undefined, 'hand-deploy-nowait-connreset.stderr.txt', 1),
      inspect(DPL, READY), inspect(PROD_HOST, PROD_NEW),
    ]);
    let crashes = 0;
    const a = await world('live', {
      fetch: appServing(DPL).fetch,
      crash: (point, key) => {
        if (point === 'after_apply' && key === 'vercel.upload' && ++crashes === 1) throw new Error('power cut');
      },
    });
    const plan = await planOf(a);
    a.engine.approve(plan.id, plan.planHash, 'person');
    const run = a.engine.start(plan.id, plan.planHash, 'person');
    await expect(a.engine.settled(run.id)).rejects.toThrow('power cut');

    // Saved the moment the id was read, before anything asked Vercel about it.
    expect(stepOf(a, run.id, 'vercel.upload')).toMatchObject({
      state: 'failed', attempt: 1, providerOperationId: DPL, operationAttempt: 1, checkpoint: { deploymentId: DPL, attempt: 1 },
      error: { reason: 'network', transient: true },
    });
    expect(kit.callsOf('inspect')).toEqual([]);

    // A restart: a new runtime on the same home, with a new adapter.
    a.rt.close();
    runtimes.splice(runtimes.indexOf(a.rt), 1);
    const rt = makeRuntime(a.home);
    runtimes.push(rt);
    const store = new PublishStore(rt.db);
    const adapter = new VercelAdapter({ tools: makeTools(), fetch: appServing(DPL).fetch, pollMs: 1 });
    const b = engineOn(rt, store, adapter, a.home);

    expect(await b.engine.recover()).toEqual({ resumed: 1, needsDecision: 0 });
    const done = await b.engine.settled(run.id);

    expect(done.state).toBe('succeeded');
    expect(kit.callsOf('deploy')).toHaveLength(1);
    expect(argvOf('inspect')[0]).toEqual(['inspect', DPL, '--json', ...tail()]);
    expect(store.steps(run.id).find((step) => step.key === 'vercel.upload')).toMatchObject({ state: 'succeeded', attempt: 1 });
    expect(store.liveRelease(a.target.id)).toMatchObject({ providerReleaseId: DPL, url: PROD_URL });
  });

  it('a failed build ends failed with build_failed and a redacted log tail', async () => {
    const add = envAdd('env-add-production-ok.stderr.txt');
    kit.setRules([
      VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED, ENV_RM, add.rule, ENV_LS, DEPLOY, inspect(DPL, BUILDING, ERRORED),
      rule(['inspect', DPL, '--logs'], undefined, 'hand-inspect-logs-echoes-value.stderr.txt', 1),
    ]);
    const value = 's3cr3t-build-value';
    const w = await world('live', { secrets: { SPIKE_VAR: value } });

    const { run, done } = await publish(w);

    expect(done.state).toBe('failed');
    const release = stepOf(w, run.id, 'vercel.release');
    expect(release).toMatchObject({ state: 'failed', providerOperationId: DPL, error: { reason: 'build_failed', transient: false } });
    expect(release?.error?.logTail).toContain('STATIC_BUILD_NO_OUT_DIR');
    expect(release?.error?.logTail).not.toContain(value);
    expect(runLog(w, run.id)).toContain('STATIC_BUILD_NO_OUT_DIR');
    expect(runLog(w, run.id)).not.toContain(value);
    expect(stepOf(w, run.id, 'vercel.verify')?.state).toBe('pending');
    expect(w.store.liveRelease(w.target.id)).toBeNull();
  });

  it('every CLI call goes to the team the person chose (--scope, before a --)', async () => {
    const SCOPE = 'example-team';
    const test = testRules();
    // The curl rules of testRules() with the global option where the CLI takes it: before the `--` of curl's own flags.
    const scopedCurl = [
      rule(['curl', '/', '--deployment', DPL_URL, '--scope', SCOPE, '-Q', configDir(), '--', '-s', '-o'], 'curl-status-code-ok.stdout.txt', 'curl-status-code-ok.stderr.txt'),
      rule(['curl', '/', '--deployment', DPL_URL, '--scope', SCOPE, '-Q', configDir(), '--', '-s'], 'curl-protected-ok.stdout.txt'),
    ];
    kit.setRules([...test.rules.filter((entry) => entry.argv[0] !== 'curl'), ...scopedCurl]);
    const w = await world('test', { secrets: { SPIKE_VAR: SECRET } });
    w.store.updateTarget(w.target.id, { accountRef: { id: TEAM, name: 'example-team', scope: SCOPE } });

    const { done } = await publish(w);
    expect(await w.adapter.validateConnection(w.store.target(w.target.id)!)).toMatchObject({ ok: true });

    expect(done.state).toBe('succeeded');
    const calls = kit.calls().filter((call) => call.tool === undefined && call.argv[0] !== '--version');
    expect(new Set(calls.map((call) => call.argv[0]))).toEqual(new Set(['whoami', 'project', 'api', 'env', 'deploy', 'inspect', 'alias', 'curl']));
    for (const { argv } of calls) {
      const at = argv.indexOf('--scope');
      expect(at, argv.join(' ')).toBeGreaterThan(0);
      expect(argv[at + 1], argv.join(' ')).toBe(SCOPE);
      const split = argv.indexOf('--');
      if (split !== -1) expect(at, argv.join(' ')).toBeLessThan(split);
    }
  });

  it('a stored team that is not a valid slug is refused before any call, never dropped', async () => {
    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED]);
    const adapter = new VercelAdapter({ tools: makeTools(), fetch: noNetwork });
    for (const scope of ['--token=x', '', 'a b', 7]) {
      const target = aTarget('live', { accountRef: { id: TEAM, name: 'example-team', scope } });
      await expect(adapter.validateConnection(target), JSON.stringify(scope)).rejects.toMatchObject({ code: 'validation_error', message: m.srv_publish_scope_invalid() });
      await expect(adapter.plan({ target, analysis: anAnalysis(), revision: REVISION, kind: 'publish' })).rejects.toMatchObject({ code: 'validation_error' });
      await expect(adapter.inspectOperation(target, aStep('vercel.upload', 'upload', { projectName: PROJECT }))).rejects.toMatchObject({ code: 'validation_error' });
    }
    expect(kit.calls().filter((call) => call.tool === undefined)).toEqual([]);
  });

  it('no --scope when the person chose no team', async () => {
    const test = testRules();
    kit.setRules(test.rules);
    const w = await world('test', { secrets: { SPIKE_VAR: SECRET } });

    const { done } = await publish(w);
    await w.adapter.validateConnection(w.target);

    expect(done.state).toBe('succeeded');
    expect(kit.calls().filter((call) => call.argv.includes('--scope'))).toEqual([]);
  });

  it('a Test check without the bypass step goes through Vercel only', async () => {
    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED, DEPLOY, inspect(DPL, READY), rule(['alias', 'set'], undefined, 'alias-set-ok.stderr.txt'), inspect(TEST_ALIAS, BY_HOST_PREVIEW)]);
    const w = await world('test', { configuration: { automationBypass: false } });

    const { run, done } = await publish(w);

    // D29: a Test checked only through Vercel is never `succeeded` (the engine's rule on `verifiedBy: 'provider'`).
    expect(done.state).toBe('partially_succeeded');
    expect(stepOf(w, run.id, 'vercel.verify')?.checkpoint).toEqual({ verifiedBy: 'provider', ok: true, checks: [{ code: 'checked_through_provider', ok: true }] });
    expect(kit.callsOf('curl')).toEqual([]);
    expect(argvOf('project').filter((argv) => argv[1] === 'protection')).toEqual([]);
  });

  it('a protected Test is checked through vercel curl after the approved bypass step', async () => {
    const test = testRules();
    kit.setRules(test.rules);
    const w = await world('test');

    const { run, done } = await publish(w);

    expect(done.state).toBe('succeeded');
    expect(argvOf('project').filter((argv) => argv[1] === 'protection')).toEqual([
      ['project', 'protection', '--json', ...tail()],
      ['project', 'protection', 'enable', PROJECT, '--protection-bypass', '--json', ...tail()],
      ['project', 'protection', '--json', ...tail()],
    ]);
    // No --non-interactive for curl (it would reach curl), and -Q before the `--` of the curl flags.
    expect(argvOf('curl')).toEqual([
      ['curl', '/', '--deployment', DPL_URL, '-Q', configDir(), '--', '-s', '-o', '/dev/null', '-w', '%{http_code}'],
      ['curl', '/', '--deployment', DPL_URL, '-Q', configDir(), '--', '-s'],
    ]);
    const verify = stepOf(w, run.id, 'vercel.verify');
    expect(verify?.checkpoint).toMatchObject({ verifiedBy: 'app', ok: true });
    expect((verify?.checkpoint as { checks: Array<{ code: string }> }).checks.map((check) => check.code)).toContain('version_matches');
    // The bypass step runs before anything is uploaded, and the secret it made is never printed in the run log.
    const keys = w.store.steps(run.id).map((step) => step.key);
    expect(keys.indexOf('vercel.bypass')).toBeLessThan(keys.indexOf('vercel.upload'));
    expect(runLog(w, run.id)).not.toContain('example-bypass-secret');
  });

  it('rollback promotes the previous production deployment', async () => {
    kit.setRules([
      VERSION, WHOAMI, PROJECT_LIVE,
      // The plan, the step's look before the command, the read-back after it (not there yet), then a poll.
      inspect(PROD_HOST, PROD_CURRENT, PROD_CURRENT, PROD_CURRENT, PROD_ROLLED_BACK),
      rule(['list', PROJECT, '--json'], 'hand-list-json-production.stdout.txt'),
      inspect(PREVIOUS_HOST, PROD_ROLLED_BACK),
      rule(['rollback'], undefined, 'rollback-ok.stderr.txt'),
    ]);
    const app = appServing(PREVIOUS);
    const w = await world('live', { fetch: app.fetch });

    const { plan, run, done } = await publish(w, 'rollback');

    expect(plan.rollbackPlan).toEqual({ capability: 'code', previousReleaseId: PREVIOUS });
    expect(plan.steps.map((step) => [step.key, step.kind, step.retry])).toEqual([
      ['vercel.preflight', 'preflight', 'safe'], ['vercel.rollback', 'release', 'reconcile'], ['vercel.verify', 'verify_app', 'safe'],
    ]);
    expect(done.state).toBe('succeeded');
    expect(argvOf('rollback')).toEqual([['rollback', PREVIOUS, '--yes', ...tail()]]);
    expect(stepOf(w, run.id, 'vercel.rollback')).toMatchObject({ providerOperationId: PREVIOUS, operationAttempt: 1 });
    expect(w.store.liveRelease(w.target.id)).toMatchObject({ providerReleaseId: PREVIOUS, url: PROD_URL });
    expect(app.urls).toEqual([`${PROD_URL}/`]);
    expect(argvOf('promote')).toEqual([]);
  });

  it('after a crash the rollback command is not sent again', async () => {
    kit.setRules([
      VERSION, WHOAMI, PROJECT_LIVE,
      inspect(PROD_HOST, PROD_CURRENT, PROD_CURRENT, PROD_CURRENT, PROD_ROLLED_BACK),
      rule(['list', PROJECT, '--json'], 'hand-list-json-production.stdout.txt'),
      inspect(PREVIOUS_HOST, PROD_ROLLED_BACK),
      rule(['rollback'], undefined, 'rollback-ok.stderr.txt'),
    ]);
    let crashes = 0;
    const a = await world('live', {
      fetch: appServing(PREVIOUS).fetch,
      crash: (point, key) => {
        if (point === 'after_apply' && key === 'vercel.rollback' && ++crashes === 1) throw new Error('power cut');
      },
    });
    const plan = await planOf(a, 'rollback');
    a.engine.approve(plan.id, plan.planHash, 'person');
    const run = a.engine.start(plan.id, plan.planHash, 'person');
    await expect(a.engine.settled(run.id)).rejects.toThrow('power cut');
    // The command went out and production did not show it yet: the step waits, and says it sent it.
    expect(stepOf(a, run.id, 'vercel.rollback')).toMatchObject({ state: 'waiting_provider', checkpoint: { deploymentId: PREVIOUS, commandSent: true } });

    a.rt.close();
    runtimes.splice(runtimes.indexOf(a.rt), 1);
    const rt = makeRuntime(a.home);
    runtimes.push(rt);
    const store = new PublishStore(rt.db);
    const b = engineOn(rt, store, new VercelAdapter({ tools: makeTools(), fetch: appServing(PREVIOUS).fetch, pollMs: 1 }), a.home);

    expect(await b.engine.recover()).toEqual({ resumed: 1, needsDecision: 0 });
    expect((await b.engine.settled(run.id)).state).toBe('succeeded');
    expect(argvOf('rollback')).toEqual([['rollback', PREVIOUS, '--yes', ...tail()]]);
    expect(store.liveRelease(a.target.id)).toMatchObject({ providerReleaseId: PREVIOUS, url: PROD_URL });
  });
});

// ------------------------------------------------------------ single steps

describe('steps', () => {
  it('the collect path starts nothing: an upload with its deployment id is only looked up', async () => {
    kit.setRules([VERSION, inspect(DPL, READY), DEPLOY]);
    const adapter = new VercelAdapter({ tools: makeTools() });
    const upload = aStep('vercel.upload', 'upload', { projectName: PROJECT, production: true }, { providerOperationId: DPL, operationAttempt: 1 });
    const played = contextFor(upload);

    const outcome = await adapter.applyStep(played.ctx);

    expect(outcome).toEqual({ state: 'succeeded', output: { deploymentId: DPL, url: DPL_URL } });
    expect(kit.callsOf('deploy')).toEqual([]);
    expect(played.recorded).toEqual([]);
    expect(played.checkpoints).toEqual([{ deploymentId: DPL, url: DPL_URL, attempt: 1 }]);
  });

  it('the collect path of a release looks the deployment up and returns the release', async () => {
    kit.setRules([VERSION, inspect(DPL, READY)]);
    const adapter = new VercelAdapter({ tools: makeTools() });
    const release = aStep('vercel.release', 'release', { projectName: PROJECT, production: false }, { providerOperationId: DPL, operationAttempt: 1 });
    const played = contextFor(release, { target: aTarget('test') });

    const outcome = await adapter.applyStep(played.ctx);

    expect(outcome).toEqual({ state: 'succeeded', release: { providerReleaseId: DPL, url: DPL_URL }, output: { deploymentId: DPL, url: DPL_URL } });
    expect(played.recorded).toEqual([]);
    expect(argvOf('inspect')).toEqual([['inspect', DPL, '--json', ...tail()]]);
  });

  it('the release step records the deployment id of the upload at its start, before inspect runs', async () => {
    kit.setRules([VERSION, inspect(DPL, BUILDING)]);
    const adapter = new VercelAdapter({ tools: makeTools(), pollMs: 5000 });
    const upload = aStep('vercel.upload', 'upload', { projectName: PROJECT, production: false }, {
      position: 1, state: 'succeeded', providerOperationId: DPL, operationAttempt: 1, checkpoint: { deploymentId: DPL, url: DPL_URL, attempt: 1 },
    });
    const played = contextFor(aStep('vercel.release', 'release', { projectName: PROJECT, production: false }), { earlier: [upload] });

    const outcome = await adapter.applyStep(played.ctx);

    expect(played.recorded).toEqual([{ id: DPL, inspectsBefore: 0 }]);
    expect(outcome).toEqual({ state: 'waiting_provider', pollAfterMs: 5000 });
  });

  it('a release finds the upload by its idempotency key when the upload was confirmed without an id', async () => {
    kit.setRules([
      VERSION, rule(['list', PROJECT, '--json', '--limit', '20', '--meta'], 'hand-list-json-by-meta.stdout.txt'),
      inspect(DPL_HOST, BY_HOST_PREVIEW), inspect(DPL, READY),
    ]);
    const adapter = new VercelAdapter({ tools: makeTools() });
    const upload = aStep('vercel.upload', 'upload', { projectName: PROJECT, production: false }, { position: 1, state: 'succeeded' });
    const played = contextFor(aStep('vercel.release', 'release', { projectName: PROJECT, production: false }), { earlier: [upload], target: aTarget('test') });

    const outcome = await adapter.applyStep(played.ctx);

    expect(argvOf('list')).toEqual([['list', PROJECT, '--json', '--limit', '20', '--meta', 'orqestriaStep=run-1:vercel.upload:1', ...tail()]]);
    expect(played.recorded.map((entry) => entry.id)).toEqual([DPL]);
    expect(outcome).toMatchObject({ state: 'succeeded', release: { providerReleaseId: DPL, url: DPL_URL } });
  });

  it('an upload whose build fails at once ends build_failed with the build log tail', async () => {
    kit.setRules([VERSION, rule(['deploy'], 'deploy-build-failed.stdout.txt', 'deploy-build-failed.stderr.txt', 1)]);
    const adapter = new VercelAdapter({ tools: makeTools() });
    const played = contextFor(aStep('vercel.upload', 'upload', { projectName: PROJECT, production: false }));

    const outcome = failure(await adapter.applyStep(played.ctx));

    expect(outcome.transient).toBe(false);
    expect(outcome.error.reason).toBe('build_failed');
    expect(outcome.error.logTail).toContain('failing on purpose');
    expect(played.recorded.map((entry) => entry.id)).toEqual(['dpl_671CBsJRk5Gm8dTzfAhan6jHcix9']);
    expect(played.lines).toContain('failing on purpose');
  });

  it.each([
    ['not signed in', 'deploy-loggedout.stderr.txt', 'login_expired', false],
    ['an expired token', 'hand-error-token-expired.stderr.txt', 'login_expired', false],
    ['403', 'hand-error-403.stderr.txt', 'permission_denied', false],
    ['ENOTFOUND', 'hand-error-enotfound.stderr.txt', 'network', true],
    ['ECONNRESET', 'hand-deploy-nowait-connreset.stderr.txt', 'network', true],
    ['429', 'hand-error-429.stderr.txt', 'rate_limited', true],
  ] as const)('maps %s to %s', async (_case, stderr, reason, transient) => {
    kit.setRules([VERSION, rule(['deploy'], undefined, stderr, 1)]);
    const adapter = new VercelAdapter({ tools: makeTools() });

    const outcome = failure(await adapter.applyStep(contextFor(aStep('vercel.upload', 'upload', { projectName: PROJECT, production: false })).ctx));

    expect(outcome.error.reason).toBe(reason);
    expect(outcome.transient).toBe(transient);
  });

  it('an env value that is not there yet is added after a removal that found nothing', async () => {
    const add = envAdd('env-add-preview-ok.stderr.txt');
    kit.setRules([VERSION, rule(['env', 'rm'], 'env-rm-missing.stdout.txt', 'env-rm-missing.stderr.txt', 1), add.rule, ENV_LS]);
    const adapter = new VercelAdapter({ tools: makeTools() });
    const played = contextFor(aStep('vercel.env', 'settings', { projectName: PROJECT, names: ['SPIKE_VAR'], environment: 'preview' }), {
      earlier: [PREFLIGHT_DONE], secrets: { SPIKE_VAR: SECRET },
    });

    expect(await adapter.applyStep(played.ctx)).toEqual({ state: 'succeeded', output: { names: ['SPIKE_VAR'] } });
    expect(readFileSync(add.stdin, 'utf8')).toBe(SECRET);
    // Ruling 65: rm, add and ls each recorded the process group of its CLI child.
    expect(played.processes).toEqual(kit.calls().filter((call) => call.argv[0] === 'env').map((call) => call.pid));
    expect(JSON.parse(readFileSync(join(dir, 'work', 'run-1', 'vercel-link', '.vercel', 'project.json'), 'utf8'))).toEqual({ projectId: PRJ, orgId: TEAM, projectName: PROJECT });
  });

  it('an env value the read-back does not show fails the step: exit 0 is not proof', async () => {
    const add = envAdd('env-add-preview-ok.stderr.txt');
    kit.setRules([VERSION, ENV_RM, add.rule, ENV_LS]);
    const adapter = new VercelAdapter({ tools: makeTools() });
    const played = contextFor(aStep('vercel.env', 'settings', { projectName: PROJECT, names: ['OTHER_VAR'], environment: 'preview' }), {
      earlier: [PREFLIGHT_DONE], secrets: { OTHER_VAR: SECRET },
    });

    const outcome = failure(await adapter.applyStep(played.ctx));

    expect(outcome.error).toMatchObject({ reason: 'unknown', params: { cause: 'env_not_saved', name: 'OTHER_VAR' } });
  });

  it('the bypass step creates no second secret when the project has one already', async () => {
    kit.setRules([VERSION, rule(['project', 'protection', '--json'], 'project-protection-show-json.stdout.txt'), rule(['project', 'protection', 'enable'], 'project-protection-enable-bypass-ok.stdout.txt')]);
    const adapter = new VercelAdapter({ tools: makeTools() });
    const played = contextFor(aStep('vercel.bypass', 'settings', { projectName: PROJECT }), { earlier: [PREFLIGHT_DONE], target: aTarget('test') });

    expect(await adapter.applyStep(played.ctx)).toEqual({ state: 'succeeded' });
    expect(argvOf('project')).toEqual([['project', 'protection', '--json', ...tail()]]);
    // Its output names the secret as a key: none of it reaches the log.
    expect(played.lines.join('\n')).not.toContain('example-bypass-secret');
  });

  it('a redirect to vercel.com on the Live check means deployment protection', async () => {
    const protectedFetch: typeof fetch = async () => new Response(null, { status: 302, headers: { location: 'https://vercel.com/sso-api?url=https%3A%2F%2Forqestria-spike.vercel.app' } });
    const adapter = new VercelAdapter({ tools: makeTools(), fetch: protectedFetch });
    const release = aStep('vercel.release', 'release', { projectName: PROJECT, production: true }, {
      position: 3, state: 'succeeded', checkpoint: { deploymentId: DPL, url: PROD_URL, deploymentUrl: DPL_URL },
    });
    const played = contextFor(aStep('vercel.verify', 'verify_app', { projectName: PROJECT, method: 'fetch', healthPath: null }), { earlier: [release] });

    const outcome = failure(await adapter.applyStep(played.ctx));

    expect(outcome.error).toEqual({ reason: 'permission_denied', params: { cause: 'deployment_protection' } });
    expect(outcome.transient).toBe(false);
    expect(played.checkpoints[0]).toMatchObject({ verifiedBy: 'app', ok: false });
  });

  it('a Live page with another deployment id fails', async () => {
    const adapter = new VercelAdapter({ tools: makeTools(), fetch: appServing(CURRENT).fetch });
    const release = aStep('vercel.release', 'release', { projectName: PROJECT, production: true }, {
      position: 3, state: 'succeeded', checkpoint: { deploymentId: DPL, url: PROD_URL, deploymentUrl: DPL_URL },
    });

    const outcome = failure(await adapter.applyStep(contextFor(aStep('vercel.verify', 'verify_app', { projectName: PROJECT, method: 'fetch', healthPath: null }), { earlier: [release] }).ctx));

    // A version check that ran and found another id: the edge may still serve the one before, so it is tried again.
    expect(outcome.error).toMatchObject({ reason: 'version_mismatch', params: { expected: DPL, found: CURRENT } });
    expect(outcome.transient).toBe(true);
  });

  it('a Live page without the version marker passes with version_unchecked', async () => {
    // Ruling 59: S1 saw the marker on previews only; a production page may not carry it at all.
    const plain: typeof fetch = async () => new Response('<!doctype html><html><head><title>Shop</title></head><body><h1>Shop</h1></body></html>', { status: 200 });
    const adapter = new VercelAdapter({ tools: makeTools(), fetch: plain });
    const release = aStep('vercel.release', 'release', { projectName: PROJECT, production: true }, {
      position: 3, state: 'succeeded', checkpoint: { deploymentId: DPL, url: PROD_URL, deploymentUrl: DPL_URL },
    });
    const verify = aStep('vercel.verify', 'verify_app', { projectName: PROJECT, method: 'fetch', healthPath: null });

    const live = contextFor(verify, { earlier: [release] });
    const outcome = await adapter.applyStep(live.ctx);

    expect(outcome.state).toBe('succeeded');
    const checks = (live.checkpoints[0] as { checks: Array<{ code: string; ok: boolean }> }).checks;
    expect(checks).toContainEqual({ code: 'version_unchecked', ok: true });
    expect(checks.map((check) => check.code)).not.toContain('version_matches');
    expect(checks.filter((check) => !check.ok)).toEqual([]);

    // Test stays as it was: a preview carries the marker, so a page without it fails.
    const test = contextFor(verify, { earlier: [release], target: aTarget('test') });
    expect(failure(await adapter.applyStep(test.ctx)).error).toMatchObject({ reason: 'version_mismatch', params: { expected: DPL } });
  });

  it('a rollback looks first: production already there needs no command, and a command once sent is never sent again', async () => {
    const adapter = new VercelAdapter({ tools: makeTools(), pollMs: 5000 });
    const rollbackPlan = { kind: 'rollback' as const, rollbackPlan: { capability: 'code' as const, previousReleaseId: PREVIOUS } };
    const step = (over: Partial<DeploymentStep> = {}) => aStep('vercel.rollback', 'release', { projectName: PROJECT, productionUrl: PROD_URL }, over);

    kit.setRules([VERSION, inspect(PROD_HOST, PROD_ROLLED_BACK), rule(['rollback'], undefined, 'rollback-ok.stderr.txt')]);
    expect(await adapter.rollback(contextFor(step(), { earlier: [PREFLIGHT_DONE], plan: rollbackPlan }).ctx)).toMatchObject({
      state: 'succeeded', release: { providerReleaseId: PREVIOUS, url: PROD_URL },
    });

    kit.setRules([VERSION, inspect(PROD_HOST, PROD_CURRENT), rule(['rollback'], undefined, 'rollback-ok.stderr.txt')]);
    const sent = step({ attempt: 2, checkpoint: { deploymentId: PREVIOUS, commandSent: true, sentAt: new Date().toISOString() } });
    expect(await adapter.rollback(contextFor(sent, { earlier: [PREFLIGHT_DONE], plan: rollbackPlan }).ctx)).toEqual({ state: 'waiting_provider', pollAfterMs: 5000 });

    expect(argvOf('rollback')).toEqual([]);
  });

  it('a rollback further back than Hobby allows (402) is permission_denied for the Hobby plan', async () => {
    kit.setRules([VERSION, inspect(PROD_HOST, PROD_CURRENT), rule(['rollback'], undefined, 'rollback-too-far-hobby.stderr.txt', 1)]);
    const adapter = new VercelAdapter({ tools: makeTools() });
    const step = aStep('vercel.rollback', 'release', { projectName: PROJECT, productionUrl: PROD_URL });
    const played = contextFor(step, { earlier: [PREFLIGHT_DONE], plan: { kind: 'rollback', rollbackPlan: { capability: 'code', previousReleaseId: FIRST } } });

    const outcome = failure(await adapter.rollback(played.ctx));

    expect(argvOf('rollback')).toEqual([['rollback', FIRST, '--yes', ...tail()]]);
    expect(outcome.error).toMatchObject({ reason: 'permission_denied', params: { plan: 'hobby' } });
    expect(outcome.error.logTail).toContain('(402)');
    expect(outcome.transient).toBe(false);
  });
});

// ------------------------------------------------------------ asking Vercel about an operation

describe('inspectOperation', () => {
  const ask = async (step: DeploymentStep, rules: FakeRule[]) => {
    kit.setRules([VERSION, ...rules]);
    return new VercelAdapter({ tools: makeTools() }).inspectOperation(aTarget('live'), step);
  };
  const upload = (over: Partial<DeploymentStep> = {}) => aStep('vercel.upload', 'upload', { projectName: PROJECT, production: false }, over);
  const release = (over: Partial<DeploymentStep> = {}) => aStep('vercel.release', 'release', { projectName: PROJECT, production: false }, over);
  const byKey = (file: string) => rule(['list', PROJECT, '--json', '--limit', '20', '--meta', 'orqestriaStep=run-1:vercel.upload:1'], file);

  it('an upload by its deployment id: there is one, there is none, Vercel cannot be asked', async () => {
    expect(await ask(upload({ providerOperationId: DPL, operationAttempt: 1 }), [inspect(DPL, BUILDING)])).toBe('succeeded');
    expect(await ask(upload({ providerOperationId: DPL, operationAttempt: 1 }), [inspect(DPL, NOT_FOUND)])).toBe('failed');
    expect(await ask(upload({ providerOperationId: DPL, operationAttempt: 1 }), [inspect(DPL, out(undefined, 'hand-error-enotfound.stderr.txt', 1))])).toBe('unknown');
  });

  it('an upload by its idempotency key, through the deployment meta', async () => {
    expect(await ask(upload(), [byKey('hand-list-json-by-meta.stdout.txt')])).toBe('succeeded');
    expect(await ask(upload(), [byKey('hand-list-json-by-meta-empty.stdout.txt')])).toBe('failed');
    // A deployment whose meta is not the key does not count, whatever the CLI's filter did.
    expect(await ask(upload({ idempotencyKey: 'run-2:vercel.upload:1' }), [rule(['list'], 'hand-list-json-by-meta.stdout.txt')])).toBe('failed');
  });

  it('a release by its deployment: building is running, a build that ended is collected', async () => {
    expect(await ask(release({ providerOperationId: DPL, operationAttempt: 1 }), [inspect(DPL, BUILDING)])).toBe('running');
    expect(await ask(release({ providerOperationId: DPL, operationAttempt: 1 }), [inspect(DPL, READY)])).toBe('succeeded');
    // Ended in an error: the collect call reports it as build_failed with the build log (the engine would say only `unknown`).
    expect(await ask(release({ providerOperationId: DPL, operationAttempt: 1 }), [inspect(DPL, ERRORED)])).toBe('succeeded');
    expect(await ask(release({ providerOperationId: DPL, operationAttempt: 1 }), [inspect(DPL, NOT_FOUND)])).toBe('failed');
    // Before it records the id a release has started nothing at Vercel.
    expect(await ask(release(), [])).toBe('failed');
  });

  it('a Live release is running until production shows its deployment', async () => {
    const live = (checkpoint: Json = null) => release({ providerOperationId: DPL, operationAttempt: 1, input: { projectName: PROJECT, production: true }, checkpoint });
    const waiting = (ago: number) => ({ deploymentId: DPL, productionSince: new Date(Date.now() - ago).toISOString() });
    expect(await ask(live(waiting(0)), [inspect(DPL, READY), PROJECT_LIVE, inspect(PROD_HOST, PROD_CURRENT)])).toBe('running');
    expect(await ask(live(waiting(0)), [inspect(DPL, READY), PROJECT_LIVE, inspect(PROD_HOST, PROD_NEW)])).toBe('succeeded');
    // Past its limit, or with no wait on record, the collect call looks itself (and fails production_not_moved).
    expect(await ask(live(waiting(10 * 60_000)), [inspect(DPL, READY), PROJECT_LIVE, inspect(PROD_HOST, PROD_CURRENT)])).toBe('succeeded');
    expect(await ask(live(), [inspect(DPL, READY), PROJECT_LIVE, inspect(PROD_HOST, PROD_CURRENT)])).toBe('succeeded');
  });

  it('a rollback that was sent is waited for, never sent again, and left to the person after its limit', async () => {
    const rollback = (checkpoint: Json) => aStep('vercel.rollback', 'release', { projectName: PROJECT, productionUrl: PROD_URL }, { providerOperationId: PREVIOUS, operationAttempt: 1, checkpoint });
    const sent = (ago: number) => ({ deploymentId: PREVIOUS, commandSent: true, sentAt: new Date(Date.now() - ago).toISOString() });
    expect(await ask(rollback(sent(0)), [inspect(PROD_HOST, PROD_CURRENT)])).toBe('running');
    expect(await ask(rollback(sent(10 * 60_000)), [inspect(PROD_HOST, PROD_CURRENT)])).toBe('unknown');
    expect(await ask(rollback(sent(0)), [inspect(PROD_HOST, PROD_ROLLED_BACK)])).toBe('succeeded');
    // Not sent yet: a new attempt is safe (and looks first).
    expect(await ask(rollback(null), [inspect(PROD_HOST, PROD_CURRENT)])).toBe('failed');
  });

  it('a project by its name, a rollback by where production points, anything else is unknown', async () => {
    const project = aStep('vercel.project', 'prepare_resources', { projectName: PROJECT });
    expect(await ask(project, [PROJECT_LIVE])).toBe('succeeded');
    expect(await ask(project, [rule(['project', 'list'], 'hand-project-list-json-empty.stdout.txt')])).toBe('failed');
    const rollback = aStep('vercel.rollback', 'release', { projectName: PROJECT, productionUrl: PROD_URL }, { providerOperationId: PREVIOUS, operationAttempt: 1 });
    expect(await ask(rollback, [inspect(PROD_HOST, PROD_ROLLED_BACK)])).toBe('succeeded');
    expect(await ask(rollback, [inspect(PROD_HOST, PROD_CURRENT)])).toBe('failed');
    expect(await ask(aStep('vercel.verify', 'verify_app', { projectName: PROJECT }), [])).toBe('unknown');
  });
});

// ------------------------------------------------------------ a read that fails after production changed (Ruling 96)

describe('a failed read after a production change is never a final "failed" (Ruling 96)', () => {
  const FORBIDDEN_READ = out(undefined, 'hand-error-403.stderr.txt', 1);
  const GARBLED_READ: FakeResponse = { stdoutText: 'Vercel CLI 65.0.0\n{"not": "a deployment"', exitCode: 0 };

  it.each([
    ['a 403', FORBIDDEN_READ],
    ['garbled output', GARBLED_READ],
  ] as const)('%s from the production read-back after deploy --prod waits for a decision; Check Again collects it', async (_case, broken) => {
    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED, DEPLOY, inspect(DPL, READY), inspect(PROD_HOST, broken)]);
    const w = await world('live', { fetch: appServing(DPL).fetch });

    const { run, done } = await publish(w);

    expect(done.state).toBe('needs_decision');
    expect(stepOf(w, run.id, 'vercel.release')).toMatchObject({ state: 'outcome_unknown', providerOperationId: DPL, error: null });
    expect(w.store.liveRelease(w.target.id)).toBeNull();
    expect(kit.callsOf('deploy')).toHaveLength(1);

    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED, DEPLOY, inspect(DPL, READY), inspect(PROD_HOST, PROD_NEW)]);
    await w.engine.decide(run.id, 'vercel.release', 'check_again', 'person');
    const settled = await w.engine.settled(run.id);

    expect(settled.state).toBe('succeeded');
    expect(w.store.liveRelease(w.target.id)).toMatchObject({ providerReleaseId: DPL, url: PROD_URL });
    expect(kit.callsOf('deploy')).toHaveLength(1);
  });

  it('a read-back that fails once and then answers is collected without a decision', async () => {
    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED, DEPLOY, inspect(DPL, READY), inspect(PROD_HOST, FORBIDDEN_READ, PROD_NEW)]);
    const w = await world('live', { fetch: appServing(DPL).fetch });

    const { done } = await publish(w);

    expect(done.state).toBe('succeeded');
    expect(w.store.liveRelease(w.target.id)).toMatchObject({ providerReleaseId: DPL });
  });

  it.each([
    ['a 403', FORBIDDEN_READ],
    ['garbled output', GARBLED_READ],
  ] as const)('%s from the read-back after rollback --yes waits for a decision, and the rollback is never sent twice', async (_case, broken) => {
    kit.setRules([
      VERSION, WHOAMI, PROJECT_LIVE,
      // The plan and the step's look before the command; the read-back after it fails.
      inspect(PROD_HOST, PROD_CURRENT, PROD_CURRENT, broken),
      rule(['list', PROJECT, '--json'], 'hand-list-json-production.stdout.txt'),
      inspect(PREVIOUS_HOST, PROD_ROLLED_BACK),
      rule(['rollback'], undefined, 'rollback-ok.stderr.txt'),
    ]);
    const w = await world('live', { fetch: appServing(PREVIOUS).fetch });

    const { run, done } = await publish(w, 'rollback');

    expect(done.state).toBe('needs_decision');
    expect(stepOf(w, run.id, 'vercel.rollback')).toMatchObject({ state: 'outcome_unknown', checkpoint: { deploymentId: PREVIOUS, commandSent: true } });
    expect(argvOf('rollback')).toHaveLength(1);

    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, inspect(PROD_HOST, PROD_ROLLED_BACK), rule(['rollback'], undefined, 'rollback-ok.stderr.txt')]);
    await w.engine.decide(run.id, 'vercel.rollback', 'check_again', 'person');

    expect((await w.engine.settled(run.id)).state).toBe('succeeded');
    expect(argvOf('rollback')).toEqual([['rollback', PREVIOUS, '--yes', ...tail()]]);
    expect(w.store.liveRelease(w.target.id)).toMatchObject({ providerReleaseId: PREVIOUS });
  });

  it('a read that fails before the rollback was ever sent still fails: nothing changed', async () => {
    kit.setRules([VERSION, inspect(PROD_HOST, FORBIDDEN_READ), rule(['rollback'], undefined, 'rollback-ok.stderr.txt')]);
    const adapter = new VercelAdapter({ tools: makeTools() });
    const step = aStep('vercel.rollback', 'release', { projectName: PROJECT, productionUrl: PROD_URL });
    const played = contextFor(step, { earlier: [PREFLIGHT_DONE], plan: { kind: 'rollback', rollbackPlan: { capability: 'code', previousReleaseId: PREVIOUS } } });

    const outcome = failure(await adapter.rollback(played.ctx));

    expect(outcome).toMatchObject({ error: { reason: 'permission_denied' }, transient: false });
    expect(argvOf('rollback')).toEqual([]);
  });
});

// ------------------------------------------------------------ reusing an existing project, said out loud (Ruling 97)

describe('a Vercel project that already exists (Ruling 97)', () => {
  const planFor = async (target: DeploymentTarget, rules: FakeRule[] = [VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED]) => {
    kit.setRules(rules);
    return new VercelAdapter({ tools: makeTools() }).plan({ target, analysis: anAnalysis(), revision: REVISION, kind: 'publish' });
  };

  it('a Live plan into an existing project this target never published to warns that its Live address is replaced', async () => {
    const draft = await planFor(aTarget('live', { remoteResourceId: null }));

    expect(draft.blockers).toEqual([]);
    expect(draft.warnings).toContainEqual({ code: 'vercel_project_exists', params: { name: PROJECT } });
  });

  it('no warning for a project this target has published to, a project it creates, or a Test preview', async () => {
    expect((await planFor(aTarget('live', { remoteResourceId: PRJ }))).warnings.map((notice) => notice.code)).not.toContain('vercel_project_exists');
    const created = await planFor(aTarget('live', { remoteResourceId: null }), [VERSION, WHOAMI, rule(['project', 'list'], 'hand-project-list-json-substring.stdout.txt')]);
    expect(created.warnings.map((notice) => notice.code)).not.toContain('vercel_project_exists');
    expect((await planFor(aTarget('test', { remoteResourceId: null }))).warnings.map((notice) => notice.code)).not.toContain('vercel_project_exists');
  });
});

// ------------------------------------------------------------ Stop Safely and a Live upload (Ruling 98)

describe('Stop Safely does not split a Live upload from its release (Ruling 98)', () => {
  /** A world whose engine is asked to stop the moment the step `key` is about to run. */
  async function stoppedAt(key: string, environment: Environment, options: Parameters<typeof world>[1] = {}): Promise<{ w: World; runId: () => string }> {
    let w: World | undefined;
    let runId = '';
    w = await world(environment, {
      ...options,
      crash: (point, stepKey) => {
        if (point === 'before_apply' && stepKey === key) w!.engine.cancel(runId, 'person');
      },
    });
    const start = w.engine.start.bind(w.engine);
    w.engine.start = (...args) => {
      const run = start(...args);
      runId = run.id;
      return run;
    };
    return { w, runId: () => runId };
  }
  const stoppedAtUpload = (environment: Environment, options: Parameters<typeof world>[1] = {}) => stoppedAt('vercel.upload', environment, options);

  it('the Live plan marks its upload as one unit with the release; the Test plan does not', async () => {
    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED]);
    const adapter = new VercelAdapter({ tools: makeTools() });
    const live = await adapter.plan({ target: aTarget('live'), analysis: anAnalysis(), revision: REVISION, kind: 'publish' });
    const test = await adapter.plan({ target: aTarget('test'), analysis: anAnalysis(), revision: REVISION, kind: 'publish' });

    expect(live.steps.filter((step) => step.continueOnCancel).map((step) => step.key)).toEqual(['vercel.upload']);
    expect(test.steps.filter((step) => step.continueOnCancel)).toEqual([]);
  });

  it('a stop during the Live upload ends with the release recorded, the run succeeded, and a notice that the stop came too late', async () => {
    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED, DEPLOY, inspect(DPL, READY), inspect(PROD_HOST, PROD_NEW)]);
    const { w } = await stoppedAtUpload('live', { fetch: appServing(DPL).fetch });

    const { run, done } = await publish(w);

    expect(done.state).toBe('succeeded');
    expect(done.notices).toEqual([{ code: 'stop_too_late' }]);
    expect(w.store.liveRelease(w.target.id)).toMatchObject({ providerReleaseId: DPL, runId: run.id });
    expect(kit.callsOf('deploy')).toHaveLength(1);
  });

  it('a stop during the Test upload still cancels before the release', async () => {
    const test = testRules();
    kit.setRules(test.rules);
    const { w } = await stoppedAtUpload('test', { secrets: { SPIKE_VAR: SECRET } });

    const { run, done } = await publish(w);

    expect(done.state).toBe('cancelled');
    expect(done.notices).toEqual([]);
    expect(stepOf(w, run.id, 'vercel.release')?.state).toBe('pending');
    expect(w.store.liveRelease(w.target.id)).toBeNull();
  });

  // Ruling 101: once production changed, a stop never ends "Cancelled".

  it('a stop during the Live upload whose release cannot be read back (a 403) waits for a decision; Check Again ends it succeeded with the notice', async () => {
    const forbidden = out(undefined, 'hand-error-403.stderr.txt', 1);
    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED, DEPLOY, inspect(DPL, READY), inspect(PROD_HOST, forbidden)]);
    const { w } = await stoppedAtUpload('live', { fetch: appServing(DPL).fetch });

    const { run, done } = await publish(w);

    expect(done.state).toBe('needs_decision');
    expect(done.notices).toEqual([]);
    expect(stepOf(w, run.id, 'vercel.release')).toMatchObject({ state: 'outcome_unknown', providerOperationId: DPL });
    expect(kit.callsOf('deploy')).toHaveLength(1);

    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED, DEPLOY, inspect(DPL, READY), inspect(PROD_HOST, PROD_NEW)]);
    await w.engine.decide(run.id, 'vercel.release', 'check_again', 'person');
    const settled = await w.engine.settled(run.id);

    expect(settled.state).toBe('succeeded');
    expect(settled.notices).toEqual([{ code: 'stop_too_late' }]);
    expect(w.store.liveRelease(w.target.id)).toMatchObject({ providerReleaseId: DPL, runId: run.id });
    expect(kit.callsOf('deploy')).toHaveLength(1);
  });

  it('a stop during the rollback step goes on after it: the earlier version is back, the check runs, and the run is not "cancelled"', async () => {
    kit.setRules([
      VERSION, WHOAMI, PROJECT_LIVE,
      inspect(PROD_HOST, PROD_CURRENT, PROD_CURRENT, PROD_ROLLED_BACK),
      rule(['list', PROJECT, '--json'], 'hand-list-json-production.stdout.txt'),
      inspect(PREVIOUS_HOST, PROD_ROLLED_BACK),
      rule(['rollback'], undefined, 'rollback-ok.stderr.txt'),
    ]);
    const { w } = await stoppedAt('vercel.rollback', 'live', { fetch: appServing(PREVIOUS).fetch });

    const { run, done } = await publish(w, 'rollback');

    expect(done.state).toBe('succeeded');
    expect(done.notices).toEqual([{ code: 'stop_too_late_rollback' }]);
    expect(w.store.steps(run.id).map((step) => [step.key, step.state])).toEqual([
      ['vercel.preflight', 'succeeded'], ['vercel.rollback', 'succeeded'], ['vercel.verify', 'succeeded'],
    ]);
    expect(w.store.liveRelease(w.target.id)).toMatchObject({ providerReleaseId: PREVIOUS });
    expect(w.store.latestRunWithRelease(w.store.liveRelease(w.target.id)!.id)?.id).toBe(run.id);
    expect(argvOf('rollback')).toHaveLength(1);
  });
});

// ------------------------------------------------------------ the project id, once a run confirms it (Ruling 99, M5)

describe('the Vercel project id of a target (Ruling 99, M5)', () => {
  const REPLACED: FakeRule = {
    argv: ['project', 'list'],
    stdoutText: JSON.stringify({ projects: [{ name: PROJECT, id: 'prj_someoneElsesNewProject', latestProductionUrl: PROD_URL }], pagination: { count: 1, next: null } }),
  };

  it('is stored once the preflight confirms the project, and a project replaced since blocks the next plan', async () => {
    kit.setRules([VERSION, WHOAMI, PROJECT_LIVE, API_PROTECTED, DEPLOY, inspect(DPL, READY), inspect(PROD_HOST, PROD_NEW)]);
    const w = await world('live', { remoteResourceId: null, fetch: appServing(DPL).fetch });

    const { done } = await publish(w);

    expect(done.state).toBe('succeeded');
    expect(w.store.target(w.target.id)?.remoteResourceId).toBe(PRJ);
    expect(w.rt.events.readAfter({ limit: 5000 }).filter((event) => event.type === 'publish.target_changed').map((event) => event.payload))
      .toContainEqual({ targetId: w.target.id, change: 'resource' });

    kit.setRules([VERSION, WHOAMI, REPLACED, API_PROTECTED]);
    const next = await planOf(w);
    expect(next.blockers).toEqual([{ code: 'vercel_project_mismatch', params: { name: PROJECT } }]);
  });

  it('is stored by the step that creates the project', async () => {
    // The plan, the preflight and the step's own look find nothing; after the create, the project is there.
    const empty = out('hand-project-list-json-empty.stdout.txt');
    const created = sequence(['project', 'list'], empty, empty, empty, out('hand-project-list-json-with-production.stdout.txt'));
    kit.setRules([VERSION, WHOAMI, created, rule(['project', 'create'], undefined, 'project-add-new-ok.stderr.txt'), API_PROTECTED, DEPLOY, inspect(DPL, READY), inspect(PROD_HOST, PROD_NEW)]);
    const w = await world('live', { remoteResourceId: null, fetch: appServing(DPL).fetch });

    const { plan, done } = await publish(w);

    expect(plan.steps.map((step) => step.key)).toContain('vercel.project');
    expect(done.state).toBe('succeeded');
    expect(w.store.target(w.target.id)?.remoteResourceId).toBe(PRJ);
  });
});

// ------------------------------------------------------------ taking a site offline

describe('taking a site offline', () => {
  const BY_ID = ['api', `/v9/projects/${PRJ}`];
  const HERE = out('hand-api-project-unlinked.stdout.txt');
  const GONE: FakeResponse = { stderrText: 'Error: Project not found (404)\n', exitCode: 1 };
  const REMOVE = rule(['project', 'rm'], undefined, 'project-delete-ok.stderr.txt');
  const INPUT = { projectName: PROJECT, accountId: TEAM, project: 'existing', projectId: PRJ, url: PROD_URL };
  const down = (over: Partial<DeploymentStep> = {}) => aStep('vercel.take_down', 'settings', INPUT, { effect: 'destructive', ...over });
  const adapterOf = (fetch: typeof globalThis.fetch = noNetwork) => new VercelAdapter({ tools: makeTools(), fetch, pollMs: 1 });
  const release = { id: 'rel-1', targetId: 'target-1', runId: 'run-1', revision: REVISION.sha, providerReleaseId: DPL, url: PROD_URL, state: 'live' as const, createdAt: AT };
  const planOfKind = (target = aTarget('live')) => adapterOf().plan({ target, analysis: anAnalysis(), revision: REVISION, kind: 'take_down', release });

  it('names the project it deletes, by the stored id, and costs nothing', async () => {
    kit.setRules([VERSION, WHOAMI, sequence(BY_ID, HERE)]);
    const draft = await planOfKind();
    expect(draft.blockers).toEqual([]);
    expect(draft.cost).toEqual([]);
    expect(draft.resourceDiff).toEqual([{ action: 'remove', item: 'vercel_project', name: PROJECT, paid: false }]);
    expect(draft.steps.map(({ key, effect, retry }) => [key, effect, retry])).toEqual([['vercel.preflight', 'none', 'safe'], ['vercel.take_down', 'destructive', 'reconcile']]);
    expect(draft.steps[1]!.input).toEqual(INPUT);
  });

  it('plans nothing for another account', async () => {
    kit.setRules([VERSION, WHOAMI, sequence(BY_ID, HERE)]);
    const draft = await planOfKind(aTarget('live', { accountRef: { id: 'team_other', name: 'Other' } }));
    expect(draft).toMatchObject({ steps: [], blockers: [{ code: 'vercel_other_account' }] });
  });

  it('deletes the project and waits until its address stops answering', async () => {
    kit.setRules([VERSION, WHOAMI, sequence(BY_ID, HERE, GONE), REMOVE]);
    const answers = [200, 404];
    const played = contextFor(down());
    expect(await adapterOf(async () => new Response('', { status: answers.shift() ?? 404 })).applyStep(played.ctx)).toMatchObject({ state: 'succeeded' });
    expect(kit.callsOf('project').map((call) => call.argv)).toEqual([['project', 'rm', PROJECT, '--yes', ...tail()]]);
    expect(answers).toEqual([]);
    expect(played.checkpoints.at(-1)).toEqual({ addressAnswers: false });
  });

  it('says so when the address keeps answering, without failing what is done', async () => {
    kit.setRules([VERSION, WHOAMI, sequence(BY_ID, HERE, GONE), REMOVE]);
    const played = contextFor(down());
    expect(await adapterOf(async () => new Response('cached')).applyStep(played.ctx)).toMatchObject({ state: 'succeeded' });
    expect(played.checkpoints.at(-1)).toEqual({ addressAnswers: true });
  });

  it('from the publish that made the project to a site that is down and can be published again', async () => {
    const empty = out('hand-project-list-json-empty.stdout.txt');
    const created = sequence(['project', 'list'], empty, empty, empty, out('hand-project-list-json-with-production.stdout.txt'));
    kit.setRules([VERSION, WHOAMI, created, rule(['project', 'create'], undefined, 'project-add-new-ok.stderr.txt'), API_PROTECTED, DEPLOY, inspect(DPL, READY), inspect(PROD_HOST, PROD_NEW),
      // The plan and the take-down's step find the project by its id; after the delete it is gone.
      sequence(BY_ID, HERE, HERE, GONE), REMOVE]);
    let down = false;
    const up = appServing(DPL).fetch;
    const w = await world('live', { remoteResourceId: null, fetch: (async (...args: Parameters<typeof fetch>) => (down ? new Response('', { status: 404 }) : up(...args))) as typeof fetch });
    expect((await publish(w)).done.state).toBe('succeeded');

    down = true;
    const { plan, done } = await publish(w, 'take_down');
    expect(plan.warnings).toEqual([{ code: 'take_down_permanent' }]);
    expect(done).toMatchObject({ state: 'succeeded', notices: [] });
    expect(argvOf('project').filter((argv) => argv[1] === 'rm')).toHaveLength(1);
    expect(w.store.liveRelease(w.target.id)).toBeNull();
    expect(w.store.target(w.target.id)?.remoteResourceId).toBeNull();

    kit.setRules([VERSION, WHOAMI, rule(['project', 'list'], 'hand-project-list-json-empty.stdout.txt'), API_PROTECTED]);
    const again = await planOf(w);
    expect(again.blockers).toEqual([]);
    expect(again.steps.map((step) => step.key)).toContain('vercel.project');
  });

  it('never deletes a project whose name or account is not the planned one', async () => {
    kit.setRules([VERSION, WHOAMI, sequence(BY_ID, { stdoutText: JSON.stringify({ id: PRJ, name: 'renamed' }) }), REMOVE]);
    expect(failure(await adapterOf().applyStep(contextFor(down()).ctx)).error.reason).toBe('plan_changed');
    expect(failure(await adapterOf().applyStep(contextFor(aStep('vercel.take_down', 'settings', { ...INPUT, accountId: 'team_other' })).ctx)).error.reason).toBe('login_expired');
    expect(kit.callsOf('project')).toEqual([]);
  });

  it('a take-down whose answer was lost is done once the project is gone', async () => {
    kit.setRules([VERSION, WHOAMI, sequence(BY_ID, GONE), REMOVE]);
    const lost = down({ providerOperationId: PRJ });
    const adapter = adapterOf(async () => new Response('', { status: 404 }));
    expect(await adapter.inspectOperation(aTarget('live'), lost)).toBe('succeeded');
    expect(await adapter.applyStep(contextFor(lost).ctx)).toMatchObject({ state: 'succeeded' });
    expect(kit.callsOf('project')).toEqual([]);
  });

  it('tells a deleted project, a deleted version and an unclear answer apart', async () => {
    const found = (rules: FakeRule[], target = aTarget('live')) => {
      kit.setRules([VERSION, WHOAMI, ...rules]);
      return adapterOf().presence(target, release);
    };
    expect(await found([sequence(BY_ID, GONE)])).toBe('gone');
    expect(await found([sequence(BY_ID, HERE), inspect(DPL, READY)])).toBe('present');
    expect(await found([sequence(BY_ID, HERE), inspect(DPL, NOT_FOUND), inspect(PROD_HOST, NOT_FOUND)])).toBe('version_gone');
    expect(await found([sequence(BY_ID, HERE), inspect(DPL, NOT_FOUND), inspect(PROD_HOST, PROD_NEW)])).toBe('present');
    expect(await found([sequence(BY_ID, { stderrText: 'Error: Forbidden (403)\n', exitCode: 1 })])).toBe('unknown');
    expect(await found([sequence(BY_ID, GONE)], aTarget('live', { accountRef: { id: 'team_other', name: 'Other' } }))).toBe('unknown');
  });
});
