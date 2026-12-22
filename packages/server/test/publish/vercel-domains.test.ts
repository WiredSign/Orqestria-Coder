/**
 * The Vercel adapter's domain steps (M2, Task 7) against the fake CLI: connect a domain to the Vercel
 * project, read the records Vercel names, set them in Vercel DNS, redirect www, and disconnect.
 *
 * The project domain list, the redirect PATCH, the DELETE, `domains verify` of the apex, of www and of a real
 * subdomain (before its CNAME and configured), and the Vercel DNS zone with `dns add`/`dns rm` are S5's recordings
 * (M2 Task 1; their names mapped to S1's, manifest.json says how); the other `domains-*` fixtures are S1's. What
 * could not be measured stays written by hand (manifest.json says `"source": "hand"`): the TXT Vercel asks of a
 * domain another account has. So is every
 * inline `stdoutText`. A test that uses one says so in its name ("hand fixtures", "hand, inline"); every test
 * that plans uses M1's hand-written project list too (PLANNING).
 *
 * After every test, every argv the fake CLI saw in it, the calls before a `replay()` included, is checked
 * against the only command shapes the domain steps may run (`allowedCall`; Review Focus 4 and 5, M2-9,
 * M2-10, Ruling 8). Anything else fails the test: `domains buy`, `transfer-in`, `rm`, `remove`, `move`, the
 * `domain` alias, `project rm`, `link`, `--force`, a nameserver change, the account's own domain API, and
 * `--dangerously-skip-permissions` on anything but the DELETE of a project domain.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StepContext, StepOutcome } from '../../src/publish/adapters/contract.ts';
import { VercelAdapter } from '../../src/publish/adapters/vercel.ts';
import type { ProjectAnalysis } from '../../src/publish/analysis/types.ts';
import type { WantedRecord } from '../../src/publish/domains/checks.ts';
import type { DomainFacts } from '../../src/publish/domains/detect.ts';
import { planRecords, type ZoneRecord } from '../../src/publish/domains/plan.ts';
import { PublishEngine } from '../../src/publish/engine.ts';
import { RunLogs } from '../../src/publish/logs.ts';
import { PublishStore } from '../../src/publish/store.ts';
import { PublishTools } from '../../src/publish/tools.ts';
import type {
  DeploymentPlan,
  DeploymentStep,
  DeploymentTarget,
  DnsAction,
  DomainBinding,
  Environment,
  Json,
  PlanDraft,
  SourceRevision,
} from '../../src/publish/types.ts';
import type { Runtime } from '../../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../helpers.ts';
import { FAKE_CLI, FakeCliKit, type FakeCall, type FakeResponse, type FakeRule, fixture } from './fakeCli.ts';

const AT = '2026-10-22T10:00:00.000Z';
const REVISION: SourceRevision = { sha: 'a'.repeat(40), subject: 'Ship it', date: AT, treeHash: 'b'.repeat(40) };

/** The names in the S1 recordings. */
const PROJECT = 'orqestria-spike';
const PRJ = 'prj_PVYjKiDHjbGljkPFBxCAuANrrjHL';
const TEAM = 'team_exampleExampleExample00';
/** The apex S1 attached (domains-add-ok, domains-verify-invalid-configuration) and its www. */
const APEX = 'orqestria-spike-s1-7q3x.com';
const WWW = `www.${APEX}`;
/** A subdomain of the same zone. */
const SHOP = `shop.${APEX}`;
/** The name another account has (domains-add-not-authorized, domains-verify-other-scope): a subdomain of example.com. */
const CLAIMED = 'orqestria-spike-s1.example.com';
/** Rank 1 of domains-verify-invalid-configuration: the values are Vercel's, never written into the code. */
const A_VALUES = ['216.198.79.1', '64.29.17.1'];
const CNAME = 'e521449f1297f88b.vercel-dns-017.com.';
const WANTED: WantedRecord[] = [{ type: 'A', name: '@', values: A_VALUES }, { type: 'CNAME', name: 'www', values: [CNAME] }];
/** Rank 2 of the same answers: the address and the CNAME of years of Vercel docs, also set correctly (m2). */
const RANK_2_A = ['76.76.21.21'];
const RANK_2_CNAME = 'cname.vercel-dns.com.';
/** WANTED as the records step reports it: rank 1 to set, Vercel's other ranks the check also takes as right. */
const WANTED_RANKED: WantedRecord[] = [{ ...WANTED[0]!, accepted: [RANK_2_A] }, { ...WANTED[1]!, accepted: [[RANK_2_CNAME]] }];
const OWNERSHIP = { type: 'TXT', name: '_vercel', value: `vc-domain-verify=${CLAIMED},7f3c9a1e2b4d6f80a1c3` } as const;

const DOMAINS_PATH = `/v9/projects/${PRJ}/domains`;

let dir: string;
let kit: FakeCliKit;
/** The calls a `replay()` took out of the fake CLI's log in this test: the scan reads them with the rest. */
let replayed: FakeCall[];
const runtimes: Runtime[] = [];

beforeEach(() => {
  dir = scratchDir();
  kit = new FakeCliKit(dir);
  replayed = [];
});

afterEach(() => {
  try {
    expect(everyCall().filter((call) => !allowedCall(call.argv, configDir())).map((call) => call.argv.join(' '))).toEqual([]);
  } finally {
    for (const rt of runtimes.splice(0)) rt.close();
    cleanup(dir);
  }
});

/** Every call of the test so far, the ones before a `replay()` included. */
const everyCall = (): FakeCall[] => [...replayed, ...kit.calls()];

const PROJECT_NAME = /^[a-z0-9][a-z0-9._-]*$/;
const HOST_NAME = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const PROJECT_DOMAINS = /^\/v9\/projects\/prj_[A-Za-z0-9]+\/domains$/;
const PROJECT_DOMAIN = /^\/v9\/projects\/prj_[A-Za-z0-9]+\/domains\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
/**
 * The only commands a domain test may run, each whole, as the steps build them (and the read-only `domains
 * inspect` and `domains ls`), before PublishTools' own `--non-interactive -Q <config folder>`.
 */
const SHAPES: ReadonlyArray<ReadonlyArray<string | RegExp>> = [
  ['whoami', '--json'],
  ['project', 'list', '--json', '--filter', PROJECT_NAME],
  ['api', PROJECT_DOMAINS, '--raw'],
  ['api', PROJECT_DOMAIN, '-X', 'PATCH', '-f', /^redirect=[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/, '-F', 'redirectStatusCode=308', '--raw'],
  ['api', PROJECT_DOMAIN, '-X', 'PATCH', '-F', 'redirect=null', '-F', 'redirectStatusCode=null', '--raw'],
  // Ruling 8: the flag that skips the CLI's DELETE confirmation, on this one call only.
  ['api', PROJECT_DOMAIN, '-X', 'DELETE', '--dangerously-skip-permissions', '--raw'],
  ['domains', 'add', HOST_NAME, PROJECT_NAME],
  ['domains', 'verify', HOST_NAME, '--project', PROJECT_NAME, '--json'],
  ['domains', 'inspect', HOST_NAME],
  ['domains', 'inspect', HOST_NAME, '--json'],
  ['domains', 'ls', '--json'],
  ['dns', 'ls', HOST_NAME, '--json', '--limit', '100'],
  ['dns', 'ls', HOST_NAME, '--json', '--limit', '100', '--next', /^\d+$/],
  ['dns', 'add', HOST_NAME, /^(?:@|[a-z0-9_](?:[a-z0-9_.-]*[a-z0-9])?)$/, /^(?:A|AAAA|CNAME|TXT)$/, /^[^-\s]\S*$/],
  ['dns', 'rm', /^rec_[A-Za-z0-9]+$/, '--yes'],
];

/** Whether `argv` (as the fake CLI saw it) is one of SHAPES, or PublishTools' version probe. */
function allowedCall(argv: readonly string[], config: string): boolean {
  if (argv[0] === '--version') return argv.length === 3 && argv[1] === '-Q' && argv[2] === config;
  const tools = ['--non-interactive', '-Q', config];
  if (argv.length <= tools.length || !tools.every((arg, i) => argv[argv.length - tools.length + i] === arg)) return false;
  const call = argv.slice(0, -tools.length);
  return SHAPES.some((shape) => shape.length === call.length && shape.every((part, i) => (typeof part === 'string' ? call[i] === part : part.test(call[i] ?? ''))));
}

// ------------------------------------------------------------ the fake CLI's rules

const out = (stdout?: string, stderr?: string, exitCode = 0): FakeResponse => ({
  ...(stdout ? { stdout: fixture(stdout) } : {}), ...(stderr ? { stderr: fixture(stderr) } : {}), exitCode,
});
const rule = (argv: string[], stdout?: string, stderr?: string, exitCode = 0): FakeRule => ({ argv, ...out(stdout, stderr, exitCode) });
const sequence = (argv: string[], ...responses: FakeResponse[]): FakeRule => ({ argv, responses });
/** Hand-written output, inline. */
const inline = (argv: string[], stdoutText: string, exitCode = 0): FakeRule => ({ argv, stdoutText, exitCode });

const VERSION = rule(['--version'], 'version-ok.stdout.txt', 'version-ok.stderr.txt');
const WHOAMI = rule(['whoami'], 'whoami-json-ok.stdout.txt');
const PROJECT_LIVE = rule(['project', 'list'], 'hand-project-list-json-with-production.stdout.txt', 'project-list-json-ok.stderr.txt');
/** What planning asks: who is signed in, and the project by its name (M1's hand-written project list: every test that plans says "hand fixtures"). */
const PLANNING = [WHOAMI, PROJECT_LIVE];

/** GET /v9/projects/<id>/domains, one listing per call (the last repeats). */
const domainsList = (...files: string[]): FakeRule => sequence(['api', DOMAINS_PATH], ...files.map((file) => out(file)));
const LIST_EMPTY = 'api-project-domains-list-empty.stdout.txt';
const LIST_ATTACHED = 'api-project-domains-list-attached.stdout.txt';
const LIST_REDIRECTED = 'api-project-domains-list.stdout.txt';
const LIST_UNVERIFIED = 'hand-api-project-domains-list-unverified.stdout.txt';
const DOMAINS_ADD_OK = rule(['domains', 'add'], 'domains-add-ok.stdout.txt', 'domains-add-ok.stderr.txt');
const zoneList = (...files: string[]): FakeRule => sequence(['dns', 'ls', APEX], ...files.map((file) => out(file)));
const ZONE_BEFORE = 'dns-ls.stdout.txt';
const ZONE_AFTER = 'dns-ls-after.stdout.txt';
const DNS_ADD = rule(['dns', 'add'], undefined, 'dns-add-ok.stderr.txt');
const DNS_RM = rule(['dns', 'rm'], undefined, 'dns-rm-ok.stderr.txt');

/**
 * Starts a new set of rules with an empty call log, so `responses` count from the first call again. Each new
 * PublishTools asks `--version` once before its first call.
 */
function replay(rules: FakeRule[]): void {
  replayed.push(...kit.calls());
  writeFileSync(kit.callsFile, '');
  kit.setRules([VERSION, ...rules]);
}

const configDir = (): string => join(dir, 'cli', 'vercel');
const tail = (): string[] => ['--non-interactive', '-Q', configDir()];
const argvOf = (first: string): string[][] => kit.callsOf(first).map((call) => call.argv);
/** The calls of the steps themselves, without PublishTools' `--version` probe. */
const cliCalls = (): FakeCall[] => kit.calls().filter((call) => call.argv[0] !== '--version');
const withoutTail = (call: FakeCall): string[] => call.argv.slice(0, call.argv.indexOf('--non-interactive'));

function makeTools(): PublishTools {
  return new PublishTools({ toolsDir: join(dir, 'tools'), cliDir: join(dir, 'cli'), binaries: { vercel: FAKE_CLI }, env: kit.env() });
}

function makeAdapter(): VercelAdapter {
  return new VercelAdapter({ tools: makeTools(), pollMs: 1 });
}

// ------------------------------------------------------------ targets, bindings, contexts

function aField<T>(value: T | null) {
  return { value, source: 'detected' as const, certainty: value === null ? 'unknown' as const : 'sure' as const, evidence: [] as string[] };
}

function anAnalysis(): ProjectAnalysis {
  return {
    commitSha: REVISION.sha, runtime: aField('static'), runtimeVersion: aField<string>(null), framework: aField<string>(null),
    packageManager: aField<'npm'>(null), root: aField('.'), packages: [], build: aField<string[]>(null), start: aField<string[]>(null),
    port: aField<number>(null), outputDir: aField('.'), needsServerProcess: aField(false), workers: aField<string[]>([]), cron: aField<string[]>([]),
    persistentFiles: aField<string[]>([]), database: aField<{ kind: 'postgres' | 'mysql' | 'sqlite' | 'other'; envNames: string[] }>(null),
    websockets: aField(false), envNames: [], healthPath: aField<string>(null), existingConfig: [],
  };
}

function aTarget(environment: Environment = 'live', over: Partial<DeploymentTarget> = {}): DeploymentTarget {
  return {
    id: 'target-1', projectId: 'project-1', environment, component: 'app', provider: 'vercel', state: 'ready',
    accountRef: { id: TEAM, name: 'example-team' }, remoteResourceId: PRJ, region: null, configuration: { projectName: PROJECT },
    secretRefs: {}, capabilitySnapshot: {}, wizard: { version: 1, answers: {}, history: [], current: null }, analysisId: null,
    createdAt: AT, updatedAt: AT,
    ...over,
  };
}

/** What detection found for `host`: Vercel's nameservers when `vercel`, an old A at the host, Google Workspace mail. */
function factsOf(host: string, zone: string, vercel: boolean): DomainFacts {
  const kind = host === zone ? 'apex' : 'subdomain';
  return {
    host, zone, kind,
    nameservers: vercel ? ['ns1.vercel-dns.com', 'ns2.vercel-dns.com'] : ['ns1.example-registrar.net', 'ns2.example-registrar.net'],
    dnsHost: vercel ? { name: 'Vercel', vercel: true } : { name: null, vercel: false },
    registrar: { name: null, expiresAt: null, source: null },
    web: { a: ['192.0.2.10'], aaaa: [], cname: null, ...(kind === 'apex' ? { www: { a: [], cname: null } } : {}) },
    email: { mx: ['aspmx.l.google.com', 'alt1.aspmx.l.google.com'], spf: 'v=spf1 include:_spf.google.com ~all', dmarc: `v=DMARC1; p=quarantine; rua=mailto:dmarc@${zone}` },
  };
}

function aBinding(over: Partial<DomainBinding> = {}): DomainBinding {
  return {
    id: 'binding-1', projectId: 'project-1', targetId: 'target-1', host: APEX, zone: APEX, kind: 'apex', wwwMode: 'to_apex', primary: true,
    facts: null, wanted: [], ownership: null, attachState: 'not_attached', dnsState: 'unknown', tlsState: 'unknown', lastCheck: null,
    lastCheckedAt: null, nextCheckAt: null, watchingSince: null, detachedAt: null, createdAt: AT, updatedAt: AT,
    ...over,
  };
}

const SUBDOMAIN = (over: Partial<DomainBinding> = {}): DomainBinding => aBinding({ host: SHOP, kind: 'subdomain', wwwMode: 'none', ...over });
const CLAIMED_BINDING = (): DomainBinding => aBinding({ host: CLAIMED, zone: 'example.com', kind: 'subdomain', wwwMode: 'none' });
const ON_VERCEL_DNS = (over: Partial<DomainBinding> = {}): DomainBinding =>
  aBinding({ facts: factsOf(APEX, APEX, true), wanted: WANTED, attachState: 'attached', ...over });

/** The adapter's dns plan of `binding` for `action`, with the CLI answering `rules` (signed in, the project found). */
async function draftOf(action: DnsAction, binding: DomainBinding, rules: FakeRule[] = PLANNING, target = aTarget()): Promise<PlanDraft> {
  replay(rules);
  return makeAdapter().plan({ target, analysis: anAnalysis(), revision: REVISION, kind: 'dns', subject: { bindingId: binding.id, action }, binding });
}

interface Played {
  ctx: StepContext;
  recorded: string[];
  checkpoints: Json[];
}

/** The planned step `key` of `draft` as a running row of a run, for one call of the adapter outside the engine. */
function rowOf(draft: PlanDraft, key: string, over: Partial<DeploymentStep> = {}): DeploymentStep {
  const position = draft.steps.findIndex((step) => step.key === key);
  const planned = draft.steps[position];
  if (!planned) throw new Error(`the plan has no step ${key}: ${draft.steps.map((step) => step.key).join(', ')}`);
  return {
    ...planned, runId: 'run-1', position, state: 'running', attempt: 1, idempotencyKey: `run-1:${key}:1`, providerOperationId: null,
    operationAttempt: null, checkpoint: null, error: null, startedAt: AT, finishedAt: null,
    ...over,
  };
}

function contextFor(step: DeploymentStep, options: { target?: DeploymentTarget; earlier?: DeploymentStep[] } = {}): Played {
  const workDir = join(dir, 'work', 'run-1');
  mkdirSync(workDir, { recursive: true });
  const played: Played = { recorded: [], checkpoints: [], ctx: undefined as unknown as StepContext };
  const plan = { kind: 'dns', id: 'plan-1' } as DeploymentPlan;
  played.ctx = {
    runId: 'run-1', step, target: options.target ?? aTarget(), plan, workDir,
    log: () => {},
    secret: (name) => {
      throw new Error(`no secret ${name} in this test`);
    },
    checkpoint: (data) => played.checkpoints.push(data),
    recordOperation: (id) => played.recorded.push(id),
    recordProcess: () => {},
    signal: new AbortController().signal,
    source: async () => {
      throw new Error('a domain step never reads the source');
    },
    earlier: (key) => options.earlier?.find((row) => row.key === key) ?? null,
  };
  return played;
}

const failure = (outcome: StepOutcome) => {
  expect(outcome.state).toBe('failed');
  return outcome as Extract<StepOutcome, { state: 'failed' }>;
};

/** The zone as `dns ls --json` lists it in a fixture, as the planner takes it: `@` for the apex, Vercel's own records marked. */
function zoneOf(file: string): Array<ZoneRecord & { id: string }> {
  const data = JSON.parse(readFileSync(fixture(file), 'utf8')) as { records: Array<{ records: Array<{ id: string; name: string; type: string; value: string; ttl: number; creator: string }> }> };
  return data.records.flatMap((entry) => entry.records).map(({ id, name, type, value, ttl, creator }) => ({ id, name: name === '' ? '@' : name, type, value, ttl, system: creator === 'system' }));
}

/** A zone fixture with `edit` applied, as inline hand-written output. */
function editedZone(edit: (records: Array<Record<string, unknown>>) => Array<Record<string, unknown>>): string {
  const data = JSON.parse(readFileSync(fixture(ZONE_BEFORE), 'utf8')) as { records: Array<{ records: Array<Record<string, unknown>> }> };
  const [first] = data.records;
  first!.records = edit(first!.records);
  return `${JSON.stringify(data, null, 2)}\n`;
}

// ------------------------------------------------------------ capabilities

describe('capabilities', () => {
  it('Vercel can bind a domain, and still never buys one', async () => {
    const caps = await makeAdapter().capabilities(aTarget());
    expect(caps.dns).toBe(true);
    expect(caps.purchase).toBe(false);
  });
});

// ------------------------------------------------------------ the argv guard of these tests

describe('the argv guard of every test here (Review Focus 4 and 5, Ruling 8)', () => {
  it('lets through only the shapes the domain steps run, and the skip-the-confirmation flag only on a project domain DELETE', () => {
    const config = configDir();
    const run = (...argv: string[]): string[] => [...argv, '--non-interactive', '-Q', config];
    for (const argv of [
      ['--version', '-Q', config],
      run('whoami', '--json'),
      run('project', 'list', '--json', '--filter', PROJECT),
      run('api', DOMAINS_PATH, '--raw'),
      run('api', `${DOMAINS_PATH}/${WWW}`, '-X', 'PATCH', '-f', `redirect=${APEX}`, '-F', 'redirectStatusCode=308', '--raw'),
      run('api', `${DOMAINS_PATH}/${WWW}`, '-X', 'PATCH', '-F', 'redirect=null', '-F', 'redirectStatusCode=null', '--raw'),
      run('api', `${DOMAINS_PATH}/${WWW}`, '-X', 'DELETE', '--dangerously-skip-permissions', '--raw'),
      run('domains', 'add', APEX, PROJECT),
      run('domains', 'verify', WWW, '--project', PROJECT, '--json'),
      run('dns', 'ls', APEX, '--json', '--limit', '100', '--next', '1792400000001'),
      run('dns', 'add', APEX, '@', 'A', '216.198.79.1'),
      run('dns', 'add', APEX, '_vercel', 'TXT', `vc-domain-verify=${APEX},abc`),
      run('dns', 'rm', 'rec_oldApexA00000000000001', '--yes'),
    ]) expect(allowedCall(argv, config), argv.join(' ')).toBe(true);

    for (const argv of [
      // Ruling 8: the flag anywhere but on the DELETE of a project domain.
      run('api', `${DOMAINS_PATH}/${WWW}`, '-X', 'PATCH', '--dangerously-skip-permissions', '-f', `redirect=${APEX}`, '-F', 'redirectStatusCode=308', '--raw'),
      run('api', DOMAINS_PATH, '--raw', '--dangerously-skip-permissions'),
      run('api', `/v6/domains/${APEX}`, '-X', 'DELETE', '--dangerously-skip-permissions', '--raw'),
      run('dns', 'rm', 'rec_oldApexA00000000000001', '--yes', '--dangerously-skip-permissions'),
      run('project', 'rm', PROJECT, '--dangerously-skip-permissions'),
      // M2-9, M2-10: the account's domains, nameservers, buying, moving, linking.
      run('domains', 'rm', APEX), run('domains', 'remove', APEX, '--yes'), run('domain', 'rm', APEX), run('domains', 'move', APEX, 'other-team'),
      run('domains', 'buy', APEX), run('domains', 'transfer-in', APEX), run('domains', 'add', APEX, PROJECT, '--force'),
      run('api', `/v4/domains/${APEX}`, '-X', 'PATCH', '-F', 'nameservers=ns1.example.net', '--raw'),
      run('project', 'rm', PROJECT), run('project', 'remove', PROJECT, '--yes'), run('link', '--yes'),
      // No email record is ever written, and no record removed without its id and --yes.
      run('dns', 'add', APEX, '@', 'MX', 'mail.example.net'), run('dns', 'rm', 'rec_oldApexA00000000000001'),
      // Only through PublishTools.
      ['whoami', '--json'],
    ]) expect(allowedCall(argv, config), argv.join(' ')).toBe(false);
  });

  it('sees every call of the test, the ones a replay() took out of the log included (hand fixtures)', async () => {
    await draftOf('connect', aBinding());
    replay([WHOAMI]);

    expect(everyCall().map((call) => call.argv.slice(0, 2))).toEqual([['--version', '-Q'], ['whoami', '--json'], ['project', 'list']]);
  });
});

// ------------------------------------------------------------ connect

describe('connect', () => {
  it('an apex: attach the apex and its www, redirect www to the apex, then read the records; the plan names both hosts (hand fixtures)', async () => {
    const draft = await draftOf('connect', aBinding());

    expect(draft.blockers).toEqual([]);
    expect(draft.steps.map((step) => [step.key, step.kind, step.effect, step.retry])).toEqual([
      ['vercel.domain_add', 'domain_dns', 'remote', 'reconcile'],
      ['vercel.domain_redirect', 'domain_dns', 'remote', 'safe'],
      ['vercel.domain_records', 'domain_dns', 'none', 'safe'],
    ]);
    const base = { projectName: PROJECT, accountId: TEAM, projectId: PRJ, zone: APEX };
    expect(draft.steps.map((step) => step.input)).toEqual([
      { ...base, hosts: [APEX, WWW] },
      { ...base, redirects: [{ host: APEX, to: null }, { host: WWW, to: APEX }] },
      { ...base, hosts: [APEX, WWW] },
    ]);
    expect(draft.resourceDiff).toEqual([
      { action: 'create', item: 'vercel_domain', name: APEX, paid: false },
      { action: 'create', item: 'vercel_domain', name: WWW, paid: false },
      { action: 'change', item: 'vercel_domain_redirect', name: WWW, paid: false },
    ]);
    expect(draft).toMatchObject({ dnsDiff: [], cost: [], downtime: 'none', warnings: [] });
    // Planning changes nothing and asks nothing about the domain yet.
    expect(new Set(cliCalls().map((call) => call.argv[0]))).toEqual(new Set(['whoami', 'project']));
  });

  it('a subdomain is attached alone, without www and without a redirect (hand fixtures)', async () => {
    const draft = await draftOf('connect', SUBDOMAIN());

    expect(draft.steps.map((step) => step.key)).toEqual(['vercel.domain_add', 'vercel.domain_records']);
    expect(draft.steps[0]?.input).toMatchObject({ hosts: [SHOP], zone: APEX });
    expect(draft.resourceDiff).toEqual([{ action: 'create', item: 'vercel_domain', name: SHOP, paid: false }]);
  });

  it('the whole connect through the engine: attached, redirected and read back, outputs in each step (hand fixtures)', async () => {
    mkdirSync(dir, { recursive: true });
    const rt = makeRuntime(dir);
    runtimes.push(rt);
    const projectId = (await rt.projects.register({ repoPath: await makeRepo(dir) }, 'person')).id;
    const store = new PublishStore(rt.db);
    const target = store.createTarget({
      projectId, environment: 'live', component: 'app', provider: 'vercel', state: 'ready', accountRef: { id: TEAM, name: 'example-team' },
      remoteResourceId: PRJ, configuration: { projectName: PROJECT },
    });
    const binding = store.insertBinding({ projectId, targetId: target.id, host: APEX, zone: APEX, kind: 'apex', wwwMode: 'to_apex', primary: true });
    const engine = new PublishEngine({
      db: rt.db, events: rt.events, store, adapters: { vercel: makeAdapter() }, secrets: rt.secrets,
      logs: new RunLogs({ dir: join(dir, 'logs'), events: rt.events }), workRoot: join(dir, 'work'),
      analysisFor: () => anAnalysis(),
      projectRepo: (id) => ({ repoPath: rt.projects.get(id).repoPath, defaultBranch: rt.projects.get(id).defaultBranch }),
      delaysMs: [1, 1, 1], pollMs: 1,
    });
    replay([
      ...PLANNING,
      // domain_add reads the list before and after; the redirect step reads it before and after.
      domainsList(LIST_EMPTY, LIST_ATTACHED, LIST_ATTACHED, LIST_REDIRECTED),
      DOMAINS_ADD_OK,
      rule(['api', `${DOMAINS_PATH}/${WWW}`, '-X', 'PATCH'], 'api-project-domain-patch.stdout.txt'),
      rule(['domains', 'verify', APEX], 'domains-verify-invalid-configuration.stdout.txt', 'domains-verify-invalid-configuration.stderr.txt', 1),
      rule(['domains', 'verify', WWW], 'domains-verify-www.stdout.txt', undefined, 1),
    ]);

    const plan = await engine.createPlan(target.id, 'dns', 'person', undefined, { bindingId: binding.id, action: 'connect' });
    expect(plan.blockers).toEqual([]);
    // The subject in every step's input: the plan hash binds it.
    for (const step of plan.steps) expect(step.input).toMatchObject({ bindingId: binding.id, host: APEX, action: 'connect' });
    engine.approve(plan.id, plan.planHash, 'person');
    const run = engine.start(plan.id, plan.planHash, 'person');
    const done = await engine.settled(run.id);

    expect(done.state).toBe('succeeded');
    const checkpoint = (key: string) => store.steps(run.id).find((step) => step.key === key)?.checkpoint;
    // The engine keeps no step output: each domain step keeps its output in its checkpoint, for the domain service.
    expect(checkpoint('vercel.domain_add')).toEqual({ attached: [APEX, WWW], ownership: null });
    expect(checkpoint('vercel.domain_redirect')).toEqual({ redirects: [{ host: APEX, to: null }, { host: WWW, to: APEX }] });
    expect(checkpoint('vercel.domain_records')).toEqual({ wanted: WANTED_RANKED, ownership: null });
    expect(kit.callsOf('domains').map(withoutTail)).toEqual([
      ['domains', 'add', APEX, PROJECT],
      ['domains', 'add', WWW, PROJECT],
      ['domains', 'verify', APEX, '--project', PROJECT, '--json'],
      ['domains', 'verify', WWW, '--project', PROJECT, '--json'],
    ]);
    // The apex has no redirect to clear: only www is changed, to a 308 to the apex (M2-5).
    expect(argvOf('api').filter((argv) => argv.includes('PATCH'))).toEqual([
      ['api', `${DOMAINS_PATH}/${WWW}`, '-X', 'PATCH', '-f', `redirect=${APEX}`, '-F', 'redirectStatusCode=308', '--raw', ...tail()],
    ]);
    // `vercel api` runs where the hand-written link names the target's project and the account's team (Ruling 25).
    const link = join(dir, 'work', run.id, 'vercel-link', '.vercel', 'project.json');
    expect(JSON.parse(readFileSync(link, 'utf8'))).toEqual({ projectId: PRJ, orgId: TEAM, projectName: PROJECT });
  });

  it('connect again when the domain is attached already (a retry, a second window): no second domains add (hand fixtures)', async () => {
    const draft = await draftOf('connect', aBinding());
    replay([WHOAMI, domainsList(LIST_REDIRECTED)]);
    const played = contextFor(rowOf(draft, 'vercel.domain_add'));

    const outcome = await makeAdapter().applyStep(played.ctx);

    expect(outcome).toEqual({ state: 'succeeded', output: { attached: [APEX, WWW], ownership: null } });
    expect(kit.callsOf('domains')).toEqual([]);
    expect(played.recorded).toEqual([]);
  });

  it('an attempt that recorded its operation only collects: it lists, and adds nothing (hand fixtures)', async () => {
    const draft = await draftOf('connect', aBinding());
    replay([WHOAMI, domainsList(LIST_ATTACHED), DOMAINS_ADD_OK]);
    const played = contextFor(rowOf(draft, 'vercel.domain_add', { providerOperationId: `${APEX},${WWW}`, operationAttempt: 1 }));

    const outcome = await makeAdapter().applyStep(played.ctx);

    expect(outcome).toMatchObject({ state: 'succeeded', output: { attached: [APEX, WWW] } });
    expect(kit.callsOf('domains')).toEqual([]);
  });

  it('records the operation once Vercel took the first host, so what follows is followed up, never repeated blindly (hand fixtures)', async () => {
    const draft = await draftOf('connect', aBinding());
    replay([WHOAMI, domainsList(LIST_EMPTY, LIST_ATTACHED), DOMAINS_ADD_OK]);
    const played = contextFor(rowOf(draft, 'vercel.domain_add'));

    expect((await makeAdapter().applyStep(played.ctx)).state).toBe('succeeded');
    expect(played.recorded).toEqual([`${APEX},${WWW}`]);
  });
});

// ------------------------------------------------------------ a domain another account has

describe('a domain another Vercel account has (Review Focus 4)', () => {
  it('domains add says domain_not_owned and verify scope_not_accessible: failed domain_in_other_account, and next[] is never run (hand fixtures)', async () => {
    const draft = await draftOf('connect', CLAIMED_BINDING());
    replay([
      WHOAMI, domainsList(LIST_EMPTY),
      rule(['domains', 'add'], 'domains-add-not-authorized.stdout.txt', 'domains-add-not-authorized.stderr.txt', 1),
      rule(['domains', 'verify'], 'domains-verify-other-scope.stdout.txt', 'domains-verify-other-scope.stderr.txt', 1),
    ]);

    const played = contextFor(rowOf(draft, 'vercel.domain_add'));
    const outcome = failure(await makeAdapter().applyStep(played.ctx));

    expect(played.recorded).toEqual([]);
    expect(outcome.error.reason).toBe('domain_in_other_account');
    // Vercel took nothing: no operation, and the refusal stands (it is not retried).
    expect(outcome.transient).toBe(false);
    // The recordings' next[] lists `domains buy`, `transfer-in` and `teams ls`: none of them ran.
    expect(kit.callsOf('domains').map(withoutTail)).toEqual([
      ['domains', 'add', CLAIMED, PROJECT],
      ['domains', 'verify', CLAIMED, '--project', PROJECT, '--json'],
    ]);
    expect(cliCalls().map((call) => call.argv[0])).toEqual(['whoami', 'api', 'domains', 'domains']);
  });

  it('with the TXT Vercel offers, the step succeeds with the ownership record to set, and nothing attached yet (hand fixture)', async () => {
    const draft = await draftOf('connect', CLAIMED_BINDING());
    replay([
      WHOAMI, domainsList(LIST_EMPTY),
      rule(['domains', 'add'], 'domains-add-not-authorized.stdout.txt', 'domains-add-not-authorized.stderr.txt', 1),
      rule(['domains', 'verify'], 'hand-domains-verify-ownership.stdout.txt', undefined, 1),
    ]);
    const played = contextFor(rowOf(draft, 'vercel.domain_add'));

    const outcome = await makeAdapter().applyStep(played.ctx);

    // The name is relative to the zone (example.com), as the binding keeps it.
    expect(outcome).toEqual({ state: 'succeeded', output: { attached: [], ownership: OWNERSHIP } });
    expect(played.checkpoints.at(-1)).toEqual({ attached: [], ownership: OWNERSHIP });
  });

  it('an attach Vercel takes but cannot verify yet gives its TXT from the project domain list (hand fixtures)', async () => {
    const draft = await draftOf('connect', CLAIMED_BINDING());
    replay([WHOAMI, domainsList(LIST_EMPTY, LIST_UNVERIFIED), DOMAINS_ADD_OK]);

    const outcome = await makeAdapter().applyStep(contextFor(rowOf(draft, 'vercel.domain_add')).ctx);

    expect(outcome).toEqual({ state: 'succeeded', output: { attached: [CLAIMED], ownership: OWNERSHIP } });
  });

  it('an apex another account has keeps the TXT the apex was offered when the www refusal offers none (hand, inline)', async () => {
    const draft = await draftOf('connect', aBinding());
    const offered = readFileSync(fixture('hand-domains-verify-ownership.stdout.txt'), 'utf8').replaceAll(`_vercel.example.com`, `_vercel.${APEX}`).replaceAll(`"${CLAIMED}"`, `"${APEX}"`);
    const none = readFileSync(fixture('domains-verify-other-scope.stdout.txt'), 'utf8').replaceAll(`"${CLAIMED}"`, `"${WWW}"`);
    replay([
      WHOAMI, domainsList(LIST_EMPTY),
      rule(['domains', 'add'], 'domains-add-not-authorized.stdout.txt', 'domains-add-not-authorized.stderr.txt', 1),
      inline(['domains', 'verify', APEX], offered, 1),
      inline(['domains', 'verify', WWW], none, 1),
    ]);
    const played = contextFor(rowOf(draft, 'vercel.domain_add'));

    const outcome = await makeAdapter().applyStep(played.ctx);

    const ownership = { type: 'TXT', name: '_vercel', value: OWNERSHIP.value };
    expect(outcome).toEqual({ state: 'succeeded', output: { attached: [], ownership } });
    expect(kit.callsOf('domains').map(withoutTail).map((argv) => argv.slice(0, 3))).toEqual([
      ['domains', 'add', APEX], ['domains', 'verify', APEX], ['domains', 'add', WWW], ['domains', 'verify', WWW],
    ]);
    expect(played.recorded).toEqual([]);
  });

  it('a refusal of the www once the apex is attached is transient: the engine asks how far it got (hand fixtures, Ruling 62 class)', async () => {
    const draft = await draftOf('connect', aBinding());
    replay([
      WHOAMI, domainsList(LIST_EMPTY),
      rule(['domains', 'add', APEX], 'domains-add-ok.stdout.txt', 'domains-add-ok.stderr.txt'),
      rule(['domains', 'add', WWW], 'domains-add-not-authorized.stdout.txt', 'domains-add-not-authorized.stderr.txt', 1),
      rule(['domains', 'verify', WWW], 'domains-verify-other-scope.stdout.txt', 'domains-verify-other-scope.stderr.txt', 1),
    ]);
    const played = contextFor(rowOf(draft, 'vercel.domain_add'));

    const outcome = failure(await makeAdapter().applyStep(played.ctx));

    expect([outcome.error.reason, outcome.transient]).toEqual(['domain_in_other_account', true]);
    expect(played.recorded).toEqual([`${APEX},${WWW}`]);
  });

  it('the records step of such a domain gives the ownership TXT and no records yet; without a TXT it fails (hand fixture)', async () => {
    const draft = await draftOf('connect', CLAIMED_BINDING());
    replay([WHOAMI, rule(['domains', 'verify'], 'hand-domains-verify-ownership.stdout.txt', undefined, 1)]);
    const row = rowOf(draft, 'vercel.domain_records');

    expect(await makeAdapter().applyStep(contextFor(row).ctx)).toEqual({ state: 'succeeded', output: { wanted: [], ownership: OWNERSHIP } });

    replay([WHOAMI, rule(['domains', 'verify'], 'domains-verify-other-scope.stdout.txt', 'domains-verify-other-scope.stderr.txt', 1)]);
    expect(failure(await makeAdapter().applyStep(contextFor(row).ctx)).error.reason).toBe('domain_in_other_account');
  });
});

// ------------------------------------------------------------ the records Vercel names

describe('the records Vercel names (rank 1, never hard-coded)', () => {
  it('a subdomain gets the CNAME of rank 1 at its label, before its CNAME is set and once Vercel calls it configured (recorded, S5)', async () => {
    const host = 'orqestria-check.orqestria.com';
    const draft = await draftOf('connect', SUBDOMAIN({ host, zone: 'orqestria.com' }));
    const row = rowOf(draft, 'vercel.domain_records');
    for (const answer of [out('domains-verify-subdomain-misconfigured.stdout.txt', undefined, 1), out('domains-verify-subdomain-ok.stdout.txt')]) {
      replay([WHOAMI, { argv: ['domains', 'verify', host], ...answer }]);

      expect(await makeAdapter().applyStep(contextFor(row).ctx)).toEqual({
        state: 'succeeded', output: { wanted: [{ type: 'CNAME', name: 'orqestria-check', values: [CNAME], accepted: [[RANK_2_CNAME]] }], ownership: null },
      });
    }
  });

  it('an apex gets the A values of rank 1, its www the CNAME of rank 1 (S1 and S5 recordings)', async () => {
    const draft = await draftOf('connect', aBinding());
    const row = rowOf(draft, 'vercel.domain_records');
    for (const apexAnswer of [out('domains-verify-invalid-configuration.stdout.txt', undefined, 1), out('domains-verify-apex-json.stdout.txt', undefined, 1)]) {
      replay([WHOAMI, { argv: ['domains', 'verify', APEX], ...apexAnswer }, rule(['domains', 'verify', WWW], 'domains-verify-www.stdout.txt', undefined, 1)]);
      const played = contextFor(row);

      expect(await makeAdapter().applyStep(played.ctx)).toEqual({ state: 'succeeded', output: { wanted: WANTED_RANKED, ownership: null } });
      expect(played.checkpoints.at(-1)).toEqual({ wanted: WANTED_RANKED, ownership: null });
    }
  });

  it('a subdomain gets the CNAME, named relative to the zone; an answer about another name gives nothing (hand, inline)', async () => {
    const draft = await draftOf('connect', SUBDOMAIN());
    const row = rowOf(draft, 'vercel.domain_records');
    const www = readFileSync(fixture('domains-verify-www.stdout.txt'), 'utf8');
    replay([WHOAMI, inline(['domains', 'verify', SHOP], www.replaceAll(`"${WWW}"`, `"${SHOP}"`), 1)]);

    const outcome = await makeAdapter().applyStep(contextFor(row).ctx);

    expect(outcome).toEqual({ state: 'succeeded', output: { wanted: [{ type: 'CNAME', name: 'shop', values: [CNAME], accepted: [[RANK_2_CNAME]] }], ownership: null } });

    // The www's answer for the shop host: not taken, whatever it recommends.
    replay([WHOAMI, inline(['domains', 'verify', SHOP], www, 1)]);
    expect(failure(await makeAdapter().applyStep(contextFor(row).ctx)).error.params).toMatchObject({ cause: 'invalid_configuration' });
  });
});

// ------------------------------------------------------------ typed reasons

describe('the CLI error JSON as typed reasons', () => {
  it.each([
    ['project_required_for_subdomain (the answer recorded)', out('domains-add-subdomain-needs-project.stdout.txt', 'domains-add-subdomain-needs-project.stderr.txt', 1), 'subdomain_needs_project', false],
    ['invalid_domain (hand, inline)', { stdoutText: '{"status":"error","reason":"invalid_domain","message":"Invalid domain name"}\n', exitCode: 1 }, 'invalid_domain', false],
    ['a server error (hand, inline)', { stdoutText: '{"status":"error","reason":"domain_add_failed","message":"Internal Server Error (500)"}\n', exitCode: 1 }, 'provider_unavailable', true],
    ['signed out (the answer recorded)', out(undefined, 'deploy-loggedout.stderr.txt', 1), 'login_expired', false],
  ] as const)('domains add: %s (hand fixtures: the project domain list)', async (_name, answer, reason, transient) => {
    const draft = await draftOf('connect', SUBDOMAIN());
    replay([WHOAMI, domainsList(LIST_EMPTY), { argv: ['domains', 'add'], ...answer }]);

    const outcome = failure(await makeAdapter().applyStep(contextFor(rowOf(draft, 'vercel.domain_add')).ctx));

    expect([outcome.error.reason, outcome.transient]).toEqual([reason, transient]);
  });

  it('domains verify: an API error is provider_unavailable, a timeout too, an invalid name invalid_domain (hand, inline)', async () => {
    const draft = await draftOf('connect', SUBDOMAIN());
    const row = rowOf(draft, 'vercel.domain_records');
    for (const [reason, expected] of [['api_error', 'provider_unavailable'], ['timeout', 'provider_unavailable'], ['invalid_domain', 'invalid_domain']] as const) {
      replay([WHOAMI, inline(['domains', 'verify'], `{"status":"error","reason":"${reason}","message":"x","next":[]}\n`, 1)]);
      expect(failure(await makeAdapter().applyStep(contextFor(row).ctx)).error.reason).toBe(expected);
    }
  });

  it('a step whose account is no longer the one signed in is refused before it asks anything (hand fixtures)', async () => {
    const draft = await draftOf('connect', aBinding());
    replay([rule(['whoami'], 'whoami-json-loggedout.stdout.txt', undefined, 1), domainsList(LIST_EMPTY), DOMAINS_ADD_OK]);

    const outcome = failure(await makeAdapter().applyStep(contextFor(rowOf(draft, 'vercel.domain_add')).ctx));

    expect(outcome.error.reason).toBe('login_expired');
    expect(cliCalls().map((call) => call.argv[0])).toEqual(['whoami']);
  });
});

// ------------------------------------------------------------ records on Vercel DNS

describe('records on Vercel DNS (M2-4, Review Focus 1)', () => {
  it('a binding on Vercel DNS gets the apply step, and the dnsDiff is planRecords of the zone as listed (recorded zone)', async () => {
    const binding = ON_VERCEL_DNS();

    const draft = await draftOf('records', binding, [...PLANNING, zoneList(ZONE_BEFORE)]);

    expect(draft.blockers).toEqual([]);
    expect(draft.steps.map((step) => [step.key, step.kind, step.effect, step.retry])).toEqual([['vercel.dns_apply', 'domain_dns', 'dns', 'reconcile']]);
    expect(draft.dnsDiff).toEqual(planRecords({ facts: binding.facts!, wanted: WANTED, existing: zoneOf(ZONE_BEFORE) }));
    // Only the web records at the bound names: the old A is replaced (with its TTL), the second A and the www CNAME
    // added. Vercel's own ALIAS at the apex and at * stays as it is: the person's A answers instead (S5).
    expect(draft.dnsDiff).toEqual([
      { action: 'replace', type: 'A', name: '@', value: '216.198.79.1', ttl: 60, current: ['192.0.2.10'] },
      { action: 'add', type: 'A', name: '@', value: '64.29.17.1', ttl: 60, current: [] },
      { action: 'add', type: 'CNAME', name: 'www', value: CNAME, ttl: 3600, current: [] },
    ]);
    expect(draft.steps[0]?.input).toEqual({ projectName: PROJECT, accountId: TEAM, projectId: PRJ, zone: APEX, changes: draft.dnsDiff });
    expect(argvOf('dns')).toEqual([['dns', 'ls', APEX, '--json', '--limit', '100', ...tail()]]);
  });

  it('the ownership TXT Vercel asked for is planned beside the records, at _vercel (hand fixtures)', async () => {
    const draft = await draftOf('records', ON_VERCEL_DNS({ ownership: { type: 'TXT', name: '_vercel', value: `vc-domain-verify=${APEX},abc` } }), [...PLANNING, zoneList(ZONE_BEFORE)]);

    expect(draft.dnsDiff).toContainEqual({ action: 'add', type: 'TXT', name: '_vercel', value: `vc-domain-verify=${APEX},abc`, ttl: 3600, current: [] });
  });

  it('a binding on another DNS host gets no apply step: the guide shows the records instead (hand fixtures)', async () => {
    for (const facts of [factsOf(APEX, APEX, false), null]) {
      const draft = await draftOf('records', ON_VERCEL_DNS({ facts }));

      expect(draft.steps).toEqual([]);
      expect(draft.blockers).toEqual([{ code: 'domain_not_on_vercel_dns' }]);
      expect(argvOf('dns')).toEqual([]);
    }
  });

  it('records Vercel has not named yet block the plan (hand fixtures)', async () => {
    const draft = await draftOf('records', ON_VERCEL_DNS({ wanted: [] }));

    expect(draft.blockers).toEqual([{ code: 'domain_records_unknown' }]);
  });

  it('a wanted record at an email name is refused by the planner, and the plan is blocked (hand fixtures)', async () => {
    const wanted: WantedRecord[] = [...WANTED, { type: 'TXT', name: '_dmarc', values: ['v=DMARC1; p=none'] }];

    const draft = await draftOf('records', ON_VERCEL_DNS({ wanted }), [...PLANNING, zoneList(ZONE_BEFORE)]);

    expect(draft.steps).toEqual([]);
    expect(draft.blockers).toEqual([{ code: 'dns_protected_record', params: { type: 'TXT', name: '_dmarc' } }]);
  });

  it('a zone this account cannot list (another account or team, or an answer that is no zone list) blocks the plan as unlisted: the guide is the way on (I2, hand, inline)', async () => {
    const refused = JSON.stringify({ status: 'error', reason: 'scope_not_accessible', message: 'You do not have access to this domain.' });
    for (const [stdout, exitCode] of [[refused, 1], [JSON.stringify({ records: [] }), 0], ['not a list', 0]] as const) {
      const draft = await draftOf('records', ON_VERCEL_DNS(), [...PLANNING, inline(['dns', 'ls', APEX], stdout, exitCode)]);

      expect(draft.steps).toEqual([]);
      expect(draft.blockers).toEqual([{ code: 'vercel_dns_zone_unlisted', params: { zone: APEX } }]);
    }
  });

  it('a zone that could not be read for a passing reason (the network) stays a check to make again (I2, hand, inline)', async () => {
    const draft = await draftOf('records', ON_VERCEL_DNS(), [...PLANNING, { argv: ['dns', 'ls', APEX], stderrText: 'Error: getaddrinfo ENOTFOUND api.vercel.com', exitCode: 1 }]);

    expect(draft.blockers).toEqual([{ code: 'provider_check_failed', params: { provider: 'vercel', reason: 'network' } }]);
  });

  it('mail delivered to the apex blocks a records plan that would move the apex; with www the address the apex is left out (I3, hand, inline)', async () => {
    const cpanel = editedZone((records) => [
      ...records.filter((record) => record['type'] !== 'MX'),
      { id: 'rec_apexMx0000000000000001', name: '', type: 'MX', value: APEX, mxPriority: 0, creator: 'user_example', ttl: 3600 },
    ]);
    const blocked = await draftOf('records', ON_VERCEL_DNS(), [...PLANNING, inline(['dns', 'ls', APEX], cpanel)]);
    expect(blocked.steps).toEqual([]);
    expect(blocked.blockers).toEqual([{ code: 'mail_on_apex', params: { domain: APEX } }]);

    const facts = { ...factsOf(APEX, APEX, true), email: { mx: [APEX], spf: null, dmarc: null, mxToApex: [APEX] } };
    const wwwOnly = await draftOf('records', ON_VERCEL_DNS({ facts, wwwMode: 'to_www' }), [...PLANNING, inline(['dns', 'ls', APEX], cpanel)]);
    expect(wwwOnly.blockers).toEqual([]);
    expect(wwwOnly.dnsDiff).toEqual([{ action: 'add', type: 'CNAME', name: 'www', value: CNAME, ttl: 3600, current: [] }]);
  });

  it('mail delivered to a CNAME of the apex blocks the plan with the alias named, so the host is asked to give it an address of its own (Ruling 25, hand, inline)', async () => {
    const viaAlias = editedZone((records) => [
      ...records.filter((record) => record['type'] !== 'MX'),
      { id: 'rec_apexMx0000000000000001', name: '', type: 'MX', value: `mail.${APEX}`, mxPriority: 10, creator: 'user_example', ttl: 3600 },
      { id: 'rec_mailCname00000000001', name: 'mail', type: 'CNAME', value: `${APEX}.`, creator: 'user_example', ttl: 3600 },
    ]);

    const blocked = await draftOf('records', ON_VERCEL_DNS(), [...PLANNING, inline(['dns', 'ls', APEX], viaAlias)]);

    expect(blocked.steps).toEqual([]);
    expect(blocked.blockers).toEqual([{ code: 'mail_on_apex', params: { domain: APEX, alias: `mail.${APEX}` } }]);
  });

  it('mail delivered to the www host blocks the plan with that host named, whichever address was asked for (Ruling 25, hand, inline)', async () => {
    const toWww = editedZone((records) => [
      ...records.filter((record) => record['type'] !== 'MX'),
      { id: 'rec_apexMx0000000000000001', name: '', type: 'MX', value: WWW, mxPriority: 10, creator: 'user_example', ttl: 3600 },
    ]);

    const blocked = await draftOf('records', ON_VERCEL_DNS(), [...PLANNING, inline(['dns', 'ls', APEX], toWww)]);
    expect(blocked.steps).toEqual([]);
    expect(blocked.blockers).toEqual([{ code: 'mail_on_apex', params: { domain: APEX, host: WWW } }]);

    // The apex left out because www is the address does not let www through.
    const facts = { ...factsOf(APEX, APEX, true), email: { mx: [APEX], spf: null, dmarc: null, mxToApex: [APEX] } };
    const wwwAddress = await draftOf('records', ON_VERCEL_DNS({ facts, wwwMode: 'to_www' }), [...PLANNING, inline(['dns', 'ls', APEX], toWww)]);
    expect(wwwAddress.blockers).toEqual([{ code: 'mail_on_apex', params: { domain: APEX, host: WWW } }]);
  });

  it('the apply step stops before any change when the zone sends mail to the www host since the plan (Ruling 25, hand, inline)', async () => {
    const draft = await draftOf('records', ON_VERCEL_DNS(), [...PLANNING, zoneList(ZONE_BEFORE)]);
    const toWww = editedZone((records) => [...records, { id: 'rec_apexMx0000000000000001', name: '', type: 'MX', value: WWW, mxPriority: 0, creator: 'user_example', ttl: 3600 }]);
    replay([WHOAMI, inline(['dns', 'ls', APEX], toWww), DNS_ADD, DNS_RM]);

    const outcome = await makeAdapter().applyStep(contextFor(rowOf(draft, 'vercel.dns_apply')).ctx);

    expect(outcome).toMatchObject({ state: 'failed', error: { reason: 'unknown', params: { cause: 'mail_on_apex', domain: APEX, host: WWW } }, transient: false });
    expect(argvOf('dns').filter((argv) => argv[1] === 'add' || argv[1] === 'rm')).toEqual([]);
  });

  it('the apply step stops before any change when the zone sends mail to the apex since the plan (I3, hand, inline)', async () => {
    const draft = await draftOf('records', ON_VERCEL_DNS(), [...PLANNING, zoneList(ZONE_BEFORE)]);
    const cpanel = editedZone((records) => [...records, { id: 'rec_apexMx0000000000000001', name: '', type: 'MX', value: APEX, mxPriority: 0, creator: 'user_example', ttl: 3600 }]);
    replay([WHOAMI, inline(['dns', 'ls', APEX], cpanel), DNS_ADD, DNS_RM]);
    const played = contextFor(rowOf(draft, 'vercel.dns_apply'));

    const outcome = await makeAdapter().applyStep(played.ctx);

    expect(outcome).toMatchObject({ state: 'failed', error: { reason: 'unknown', params: { cause: 'mail_on_apex', domain: APEX } }, transient: false });
    expect(argvOf('dns').filter((argv) => argv[1] === 'add' || argv[1] === 'rm')).toEqual([]);
  });

  it('any other record Vercel made at a bound name is never replaced: the plan is blocked (hand, inline)', async () => {
    const zone = editedZone((records) => [
      ...records.filter((record) => record['type'] !== 'A'),
      { id: 'rec_systemA0000000000001', name: '', type: 'A', value: '76.76.21.21', creator: 'system', ttl: 60 },
    ]);

    const draft = await draftOf('records', ON_VERCEL_DNS(), [...PLANNING, inline(['dns', 'ls', APEX], zone)]);

    expect(draft.steps).toEqual([]);
    expect(draft.blockers).toEqual([{ code: 'vercel_dns_system_record', params: { name: '@' } }]);
  });

  it('a zone with nothing but what Vercel made (the ALIAS at the apex and at *, CAA) gets the records added beside it, and none of it is touched (recorded zone, S5)', async () => {
    // Every Vercel DNS zone holds these; they used to block every apex records plan as a "system record".
    const fresh = sequence(['dns', 'ls', APEX], out('dns-ls-new-zone.stdout.txt'));
    const draft = await draftOf('records', ON_VERCEL_DNS(), [...PLANNING, fresh]);

    expect(draft.blockers).toEqual([]);
    expect(draft.dnsDiff).toEqual([
      { action: 'add', type: 'A', name: '@', value: '216.198.79.1', ttl: 3600, current: [] },
      { action: 'add', type: 'A', name: '@', value: '64.29.17.1', ttl: 3600, current: [] },
      { action: 'add', type: 'CNAME', name: 'www', value: CNAME, ttl: 3600, current: [] },
    ]);
    replay([WHOAMI, fresh, DNS_ADD, DNS_RM]);
    await makeAdapter().applyStep(contextFor(rowOf(draft, 'vercel.dns_apply')).ctx);
    expect(argvOf('dns').filter((argv) => argv[1] === 'rm')).toEqual([]);
    expect(argvOf('dns').filter((argv) => argv[1] === 'add').map((argv) => argv.slice(0, argv.indexOf('--non-interactive')))).toEqual([
      ['dns', 'add', APEX, '@', 'A', '216.198.79.1'],
      ['dns', 'add', APEX, '@', 'A', '64.29.17.1'],
      ['dns', 'add', APEX, 'www', 'CNAME', CNAME],
    ]);
  });

  it('the apply step lists the zone, changes only the planned records, and lists it again; before and after differ only in the planned lines (recorded zone)', async () => {
    const draft = await draftOf('records', ON_VERCEL_DNS(), [...PLANNING, zoneList(ZONE_BEFORE)]);
    replay([WHOAMI, zoneList(ZONE_BEFORE, ZONE_AFTER), DNS_ADD, DNS_RM]);
    const played = contextFor(rowOf(draft, 'vercel.dns_apply'));

    const outcome = await makeAdapter().applyStep(played.ctx);

    // The ids and values as Vercel listed them after the same changes, made by hand in this order (S5).
    const applied = [
      { id: 'rec_a1f8ac7c7fbbe8b09f4c9c10', type: 'A', name: '@', value: '216.198.79.1' },
      { id: 'rec_23389d6d0853cb3d75cd0002', type: 'A', name: '@', value: '64.29.17.1' },
      { id: 'rec_350b74c9a23f4f22d437de6a', type: 'CNAME', name: 'www', value: CNAME },
    ];
    expect(outcome).toEqual({ state: 'succeeded', output: { applied } });
    expect(played.checkpoints.at(-1)).toEqual({ applied });
    expect(played.recorded).toEqual([APEX]);
    // At the apex the new A values go in before the old one goes, so the name is never empty; a CNAME is added where nothing was.
    expect(cliCalls().map(withoutTail)).toEqual([
      ['whoami', '--json'],
      ['dns', 'ls', APEX, '--json', '--limit', '100'],
      ['dns', 'add', APEX, '@', 'A', '216.198.79.1'],
      ['dns', 'add', APEX, '@', 'A', '64.29.17.1'],
      ['dns', 'rm', 'rec_5538d2fae564ded78b571633', '--yes'],
      ['dns', 'add', APEX, 'www', 'CNAME', CNAME],
      ['dns', 'ls', APEX, '--json', '--limit', '100'],
    ]);

    // Review Focus 1: the zone before and after differs in exactly the planned lines; MX, SPF, DKIM, DMARC and the blog CNAME stay.
    const line = (record: ZoneRecord): string => `${record.type} ${record.name} ${record.value.replace(/\.$/, '')}`;
    const before = new Set(zoneOf(ZONE_BEFORE).map(line));
    const after = new Set(zoneOf(ZONE_AFTER).map(line));
    expect([...before].filter((entry) => !after.has(entry))).toEqual(['A @ 192.0.2.10']);
    expect([...after].filter((entry) => !before.has(entry)).sort()).toEqual(['A @ 216.198.79.1', 'A @ 64.29.17.1', `CNAME www ${CNAME.replace(/\.$/, '')}`]);
    const kept = zoneOf(ZONE_BEFORE).filter((record) => record.type === 'MX' || record.type === 'TXT' || record.name === 'blog');
    expect(kept.map(line).every((entry) => after.has(entry))).toBe(true);
    expect(kept.map((record) => record.type).sort()).toEqual(['CNAME', 'MX', 'MX', 'TXT', 'TXT', 'TXT']);
    // The only record removed is the one the replace line names.
    expect(argvOf('dns').filter((argv) => argv[1] === 'rm').map((argv) => argv[2])).toEqual(['rec_5538d2fae564ded78b571633']);
  });

  it('a record that is gone by the time it is removed counts as removed: Vercel says api_error, "Record <id> not found." (recorded, the id inline)', async () => {
    const draft = await draftOf('records', ON_VERCEL_DNS(), [...PLANNING, zoneList(ZONE_BEFORE)]);
    // The recording removed another record twice; its answer, about the record this plan removes.
    const recorded = readFileSync(fixture('dns-rm-not-found.stdout.txt'), 'utf8');
    const about = (id: string): string => recorded.replace(/rec_[A-Za-z0-9]+/, id);
    replay([WHOAMI, zoneList(ZONE_BEFORE, ZONE_AFTER), DNS_ADD, inline(['dns', 'rm'], about('rec_5538d2fae564ded78b571633'), 1)]);

    const outcome = await makeAdapter().applyStep(contextFor(rowOf(draft, 'vercel.dns_apply')).ctx);

    expect(outcome).toMatchObject({ state: 'succeeded' });
    expect(argvOf('dns').map((argv) => argv[1])).toEqual(['ls', 'add', 'add', 'rm', 'add', 'ls']);

    // The same reason about another record, or with another message, is a failure like any other.
    for (const answer of [about('rec_somethingElse0000000001'), JSON.stringify({ status: 'error', reason: 'api_error', message: 'Internal error.' })]) {
      replay([WHOAMI, zoneList(ZONE_BEFORE, ZONE_AFTER), DNS_ADD, inline(['dns', 'rm'], answer, 1)]);
      expect((await makeAdapter().applyStep(contextFor(rowOf(draft, 'vercel.dns_apply')).ctx)).state).toBe('failed');
    }
  });

  it('a retry that finds the zone as planned changes nothing and collects (hand fixtures)', async () => {
    const draft = await draftOf('records', ON_VERCEL_DNS(), [...PLANNING, zoneList(ZONE_BEFORE)]);
    replay([WHOAMI, zoneList(ZONE_AFTER), DNS_ADD, DNS_RM]);
    const played = contextFor(rowOf(draft, 'vercel.dns_apply', { attempt: 2, idempotencyKey: 'run-1:vercel.dns_apply:2' }));

    expect(await makeAdapter().applyStep(played.ctx)).toMatchObject({ state: 'succeeded', output: { applied: expect.any(Array) } });
    expect(argvOf('dns').map((argv) => argv[1])).toEqual(['ls', 'ls']);
    expect(played.recorded).toEqual([]);
  });

  it('a CNAME that replaces an old A goes in once the A is gone: the two cannot share a name (hand, inline)', async () => {
    const shop = (over: Partial<DomainBinding> = {}) => SUBDOMAIN({ facts: factsOf(SHOP, APEX, true), wanted: [{ type: 'CNAME', name: 'shop', values: [CNAME] }], ...over });
    const oldA = { id: 'rec_oldShopA0000000000001', name: 'shop', type: 'A', value: '192.0.2.20', creator: 'user_example', ttl: 300 };
    const newCname = { id: 'rec_newShopCname00000001', name: 'shop', type: 'CNAME', value: CNAME.replace(/\.$/, ''), creator: 'user_example', ttl: 60 };
    const before = editedZone((records) => [...records, oldA]);
    const after = editedZone((records) => [...records, newCname]);
    const draft = await draftOf('records', shop(), [...PLANNING, inline(['dns', 'ls', APEX], before)]);
    expect(draft.dnsDiff).toEqual([{ action: 'replace', type: 'CNAME', name: 'shop', value: CNAME, ttl: 300, current: ['192.0.2.20'] }]);
    replay([WHOAMI, sequence(['dns', 'ls', APEX], { stdoutText: before }, { stdoutText: after }), DNS_ADD, DNS_RM]);

    const outcome = await makeAdapter().applyStep(contextFor(rowOf(draft, 'vercel.dns_apply')).ctx);

    expect(outcome).toEqual({ state: 'succeeded', output: { applied: [{ id: newCname.id, type: 'CNAME', name: 'shop', value: newCname.value }] } });
    expect(argvOf('dns').map((argv) => argv.slice(0, argv.indexOf('--non-interactive')))).toEqual([
      ['dns', 'ls', APEX, '--json', '--limit', '100'],
      ['dns', 'rm', oldA.id, '--yes'],
      ['dns', 'add', APEX, 'shop', 'CNAME', CNAME],
      ['dns', 'ls', APEX, '--json', '--limit', '100'],
    ]);
  });

  it('a zone of more than one page is read page by page before anything is planned (hand, inline)', async () => {
    const full = JSON.parse(readFileSync(fixture(ZONE_BEFORE), 'utf8')) as { records: Array<{ domainName: string; records: unknown[] }> };
    const all = full.records[0]!.records;
    const page = (records: unknown[], next: number | null): string => `${JSON.stringify({ records: [{ domainName: APEX, records }], pagination: { count: records.length, next, prev: null } })}\n`;

    const draft = await draftOf('records', ON_VERCEL_DNS(), [
      ...PLANNING,
      inline(['dns', 'ls', APEX], page(all.slice(0, 3), 1792400000001)),
      inline(['dns', 'ls', APEX, '--json', '--limit', '100', '--next', '1792400000001'], page(all.slice(3), null)),
    ]);

    expect(draft.dnsDiff).toEqual(planRecords({ facts: factsOf(APEX, APEX, true), wanted: WANTED, existing: zoneOf(ZONE_BEFORE) }));
    expect(argvOf('dns').map((argv) => argv.slice(4, 8))).toEqual([['--limit', '100', '--non-interactive', '-Q'], ['--limit', '100', '--next', '1792400000001']]);
  });

  it('an attempt that recorded its operation only collects: it lists the zone, and adds or removes nothing (hand fixtures)', async () => {
    const draft = await draftOf('records', ON_VERCEL_DNS(), [...PLANNING, zoneList(ZONE_BEFORE)]);
    const owned = rowOf(draft, 'vercel.dns_apply', { providerOperationId: APEX, operationAttempt: 1 });
    replay([WHOAMI, zoneList(ZONE_AFTER), DNS_ADD, DNS_RM]);

    expect(await makeAdapter().applyStep(contextFor(owned).ctx)).toMatchObject({ state: 'succeeded', output: { applied: expect.any(Array) } });
    expect(argvOf('dns').map((argv) => argv[1])).toEqual(['ls']);

    // The zone is not as planned yet: the collect says so, and still changes nothing.
    replay([WHOAMI, zoneList(ZONE_BEFORE), DNS_ADD, DNS_RM]);
    const outcome = failure(await makeAdapter().applyStep(contextFor(owned).ctx));
    expect([outcome.error.params?.['cause'], outcome.transient]).toEqual(['records_not_applied', true]);
    expect(argvOf('dns').map((argv) => argv[1])).toEqual(['ls']);
  });

  it('a record of any type that appeared after the plan where a CNAME goes stops the apply: the CNAME would hide it (hand, inline)', async () => {
    const draft = await draftOf('records', SUBDOMAIN({ facts: factsOf(SHOP, APEX, true), wanted: [{ type: 'CNAME', name: 'shop', values: [CNAME] }] }), [...PLANNING, zoneList(ZONE_BEFORE)]);
    expect(draft.dnsDiff).toEqual([{ action: 'add', type: 'CNAME', name: 'shop', value: CNAME, ttl: 3600, current: [] }]);
    for (const type of ['TXT', 'MX']) {
      const later = editedZone((records) => [...records, { id: 'rec_laterRecord000000001', name: 'shop', type, value: type === 'MX' ? 'mx.example.net' : 'google-site-verification=abc', creator: 'user_example', ttl: 300 }]);
      replay([WHOAMI, inline(['dns', 'ls', APEX], later), DNS_ADD, DNS_RM]);

      const outcome = failure(await makeAdapter().applyStep(contextFor(rowOf(draft, 'vercel.dns_apply')).ctx));

      expect(outcome.error).toMatchObject({ reason: 'plan_changed', params: { cause: 'zone_changed', name: 'shop' } });
      expect(argvOf('dns').map((argv) => argv[1])).toEqual(['ls']);
    }
  });

  it('a web record at a bound name the plan did not see stops the apply before any change (hand, inline)', async () => {
    const draft = await draftOf('records', ON_VERCEL_DNS(), [...PLANNING, zoneList(ZONE_BEFORE)]);
    const moved = editedZone((records) => [...records, { id: 'rec_someoneElse0000000001', name: 'www', type: 'A', value: '198.51.100.7', creator: 'user_example', ttl: 60 }]);
    replay([WHOAMI, inline(['dns', 'ls', APEX], moved), DNS_ADD, DNS_RM]);

    const outcome = failure(await makeAdapter().applyStep(contextFor(rowOf(draft, 'vercel.dns_apply')).ctx));

    expect(outcome.error).toMatchObject({ reason: 'plan_changed', params: { cause: 'zone_changed' } });
    expect(argvOf('dns').map((argv) => argv[1])).toEqual(['ls']);
  });
});

// ------------------------------------------------------------ redirect (Make Primary)

describe('redirect (Make Primary, M2-5)', () => {
  it('to www: www stops redirecting first, then the apex redirects to www (hand fixtures)', async () => {
    const draft = await draftOf('redirect', aBinding({ wwwMode: 'to_www', attachState: 'attached' }));
    expect(draft.steps.map((step) => [step.key, step.effect, step.retry])).toEqual([['vercel.domain_redirect', 'remote', 'safe']]);
    expect(draft.steps[0]?.input).toMatchObject({ redirects: [{ host: WWW, to: null }, { host: APEX, to: WWW }] });
    expect(draft.resourceDiff).toEqual([{ action: 'change', item: 'vercel_domain_redirect', name: APEX, paid: false }]);
    const swapped = JSON.parse(readFileSync(fixture(LIST_REDIRECTED), 'utf8')) as { domains: Array<Record<string, unknown>> };
    for (const domain of swapped.domains) {
      if (domain['name'] === WWW) Object.assign(domain, { redirect: null, redirectStatusCode: null });
      if (domain['name'] === APEX) Object.assign(domain, { redirect: WWW, redirectStatusCode: 308 });
    }
    replay([
      WHOAMI, sequence(['api', DOMAINS_PATH], out(LIST_REDIRECTED), { stdoutText: `${JSON.stringify(swapped)}\n` }),
      rule(['api', `${DOMAINS_PATH}/${WWW}`, '-X', 'PATCH'], 'api-project-domain-patch.stdout.txt'),
      rule(['api', `${DOMAINS_PATH}/${APEX}`, '-X', 'PATCH'], 'api-project-domain-patch.stdout.txt'),
    ]);

    const outcome = await makeAdapter().applyStep(contextFor(rowOf(draft, 'vercel.domain_redirect')).ctx);

    expect(outcome).toEqual({ state: 'succeeded', output: { redirects: [{ host: WWW, to: null }, { host: APEX, to: WWW }] } });
    expect(argvOf('api').filter((argv) => argv.includes('PATCH'))).toEqual([
      ['api', `${DOMAINS_PATH}/${WWW}`, '-X', 'PATCH', '-F', 'redirect=null', '-F', 'redirectStatusCode=null', '--raw', ...tail()],
      ['api', `${DOMAINS_PATH}/${APEX}`, '-X', 'PATCH', '-f', `redirect=${WWW}`, '-F', 'redirectStatusCode=308', '--raw', ...tail()],
    ]);
  });

  it('Make Primary asks for the other way round in the subject: the plan turns the redirect while the binding still says how it is now (hand fixtures)', async () => {
    const binding = aBinding({ wwwMode: 'to_apex', attachState: 'attached' });
    replay(PLANNING);

    const draft = await makeAdapter().plan({ target: aTarget(), analysis: anAnalysis(), revision: REVISION, kind: 'dns', subject: { bindingId: binding.id, action: 'redirect', wwwMode: 'to_www' }, binding });

    expect(draft.blockers).toEqual([]);
    expect(draft.steps[0]?.input).toMatchObject({ redirects: [{ host: WWW, to: null }, { host: APEX, to: WWW }] });
    expect(draft.resourceDiff).toEqual([{ action: 'change', item: 'vercel_domain_redirect', name: APEX, paid: false }]);
    // A disconnect takes the binding as it is: the redirecting host (www, as it is now) goes first.
    const detach = await draftOf('disconnect', binding);
    expect(detach.steps[0]?.input).toMatchObject({ hosts: [WWW, APEX] });
  });

  it('a redirect Vercel did not save is a failure a new attempt may fix (hand fixtures)', async () => {
    const draft = await draftOf('connect', aBinding());
    replay([WHOAMI, domainsList(LIST_ATTACHED), rule(['api', `${DOMAINS_PATH}/${WWW}`, '-X', 'PATCH'], 'api-project-domain-patch.stdout.txt')]);

    const outcome = failure(await makeAdapter().applyStep(contextFor(rowOf(draft, 'vercel.domain_redirect')).ctx));

    expect([outcome.error.params?.['cause'], outcome.transient]).toEqual(['redirect_not_saved', true]);
  });

  it('a subdomain has no www to redirect (hand fixtures)', async () => {
    const draft = await draftOf('redirect', SUBDOMAIN());

    expect(draft.steps).toEqual([]);
    expect(draft.blockers).toEqual([{ code: 'domain_redirect_apex_only' }]);
  });
});

describe('an apex kept for its mail never lists its redirect as taking effect (R24)', () => {
  /** A cPanel-style zone: `pelda.hu MX 0 pelda.hu`, so mail follows the apex's address. */
  const CPANEL = { ...factsOf(APEX, APEX, false), email: { mx: [APEX], spf: null, dmarc: null, mxToApex: [APEX] } };

  it('connect with www as the address: the apex stays with the host, so its redirect is listed as waiting for the apex to point here (hand fixtures)', async () => {
    const binding = aBinding({ facts: CPANEL });
    replay(PLANNING);

    const draft = await makeAdapter().plan({ target: aTarget(), analysis: anAnalysis(), revision: REVISION, kind: 'dns', subject: { bindingId: binding.id, action: 'connect', wwwMode: 'to_www' }, binding });

    expect(draft.blockers).toEqual([]);
    // The step still sets the redirect up at Vercel; only the line about it changes.
    expect(draft.steps[1]?.input).toMatchObject({ redirects: [{ host: WWW, to: null }, { host: APEX, to: WWW }] });
    expect(draft.resourceDiff).toEqual([
      { action: 'create', item: 'vercel_domain', name: APEX, paid: false },
      { action: 'create', item: 'vercel_domain', name: WWW, paid: false },
      { action: 'change', item: 'vercel_domain_redirect_waiting', name: APEX, paid: false },
    ]);
  });

  it('the redirect plan of a connected domain says the same, and a domain whose mail is elsewhere keeps the plain line (hand fixtures)', async () => {
    const kept = await draftOf('redirect', aBinding({ facts: CPANEL, wwwMode: 'to_www', attachState: 'attached' }));
    expect(kept.resourceDiff).toEqual([{ action: 'change', item: 'vercel_domain_redirect_waiting', name: APEX, paid: false }]);

    const elsewhere = await draftOf('redirect', aBinding({ facts: factsOf(APEX, APEX, false), wwwMode: 'to_www', attachState: 'attached' }));
    expect(elsewhere.resourceDiff).toEqual([{ action: 'change', item: 'vercel_domain_redirect', name: APEX, paid: false }]);

    // With the apex as the address the line is about www, whose own record is not kept.
    const apexAddress = await draftOf('redirect', aBinding({ facts: CPANEL, wwwMode: 'to_apex', attachState: 'attached' }));
    expect(apexAddress.resourceDiff).toEqual([{ action: 'change', item: 'vercel_domain_redirect', name: WWW, paid: false }]);
  });
});

// ------------------------------------------------------------ disconnect

describe('disconnect (Review Focus 5, M2-9)', () => {
  it('removes the redirecting www, then the apex, from the project through vercel api DELETE only; never domains rm (hand fixtures)', async () => {
    const draft = await draftOf('disconnect', aBinding({ attachState: 'attached' }));
    expect(draft.steps.map((step) => [step.key, step.kind, step.effect, step.retry])).toEqual([['vercel.domain_detach', 'domain_dns', 'remote', 'reconcile']]);
    expect(draft.steps[0]?.input).toMatchObject({ hosts: [WWW, APEX] });
    expect(draft.resourceDiff).toEqual([
      { action: 'remove', item: 'vercel_domain', name: WWW, paid: false },
      { action: 'remove', item: 'vercel_domain', name: APEX, paid: false },
    ]);
    replay([
      WHOAMI, domainsList(LIST_REDIRECTED, LIST_EMPTY),
      rule(['api', `${DOMAINS_PATH}/${WWW}`], 'api-project-domain-delete.stdout.txt'),
      rule(['api', `${DOMAINS_PATH}/${APEX}`], 'api-project-domain-delete.stdout.txt'),
    ]);
    const played = contextFor(rowOf(draft, 'vercel.domain_detach'));

    const outcome = await makeAdapter().applyStep(played.ctx);

    expect(outcome).toEqual({ state: 'succeeded', output: { detached: [WWW, APEX] } });
    expect(played.recorded).toEqual([`${WWW},${APEX}`]);
    // The CLI refuses a DELETE without a terminal unless it is told not to ask (its source, 65.0.0).
    expect(argvOf('api').filter((argv) => argv.includes('DELETE'))).toEqual([
      ['api', `${DOMAINS_PATH}/${WWW}`, '-X', 'DELETE', '--dangerously-skip-permissions', '--raw', ...tail()],
      ['api', `${DOMAINS_PATH}/${APEX}`, '-X', 'DELETE', '--dangerously-skip-permissions', '--raw', ...tail()],
    ]);
    expect(kit.callsOf('domains')).toEqual([]);
    expect(kit.callsOf('dns')).toEqual([]);
  });

  it('a subdomain detaches alone; www redirecting the other way goes first too (hand fixtures)', async () => {
    expect((await draftOf('disconnect', SUBDOMAIN())).steps[0]?.input).toMatchObject({ hosts: [SHOP] });
    expect((await draftOf('disconnect', aBinding({ wwwMode: 'to_www' }))).steps[0]?.input).toMatchObject({ hosts: [APEX, WWW] });
  });

  it('a host already gone from the project counts as detached (hand fixtures)', async () => {
    const draft = await draftOf('disconnect', aBinding());
    replay([
      WHOAMI, domainsList(LIST_REDIRECTED, LIST_EMPTY),
      rule(['api', `${DOMAINS_PATH}/${WWW}`], undefined, 'api-project-domain-delete-not-found.stderr.txt', 1),
      rule(['api', `${DOMAINS_PATH}/${APEX}`], 'api-project-domain-delete.stdout.txt'),
    ]);

    expect(await makeAdapter().applyStep(contextFor(rowOf(draft, 'vercel.domain_detach')).ctx)).toEqual({ state: 'succeeded', output: { detached: [WWW, APEX] } });
  });

  it('an attempt that recorded its operation only collects: it lists, and deletes nothing (hand fixtures)', async () => {
    const draft = await draftOf('disconnect', aBinding());
    const owned = rowOf(draft, 'vercel.domain_detach', { providerOperationId: `${WWW},${APEX}`, operationAttempt: 1 });
    const deletes = [
      rule(['api', `${DOMAINS_PATH}/${WWW}`], 'api-project-domain-delete.stdout.txt'),
      rule(['api', `${DOMAINS_PATH}/${APEX}`], 'api-project-domain-delete.stdout.txt'),
    ];
    replay([WHOAMI, domainsList(LIST_EMPTY), ...deletes]);

    expect(await makeAdapter().applyStep(contextFor(owned).ctx)).toEqual({ state: 'succeeded', output: { detached: [WWW, APEX] } });
    expect(argvOf('api').filter((argv) => argv.includes('DELETE'))).toEqual([]);

    replay([WHOAMI, domainsList(LIST_REDIRECTED), ...deletes]);
    expect(failure(await makeAdapter().applyStep(contextFor(owned).ctx)).error.params).toMatchObject({ cause: 'domain_still_attached' });
    expect(argvOf('api').filter((argv) => argv.includes('DELETE'))).toEqual([]);
  });

  it('a host still on the project after the calls is a failure a new attempt may fix (hand fixtures)', async () => {
    const draft = await draftOf('disconnect', aBinding());
    replay([
      WHOAMI, domainsList(LIST_REDIRECTED),
      rule(['api', `${DOMAINS_PATH}/${WWW}`], 'api-project-domain-delete.stdout.txt'),
      rule(['api', `${DOMAINS_PATH}/${APEX}`], 'api-project-domain-delete.stdout.txt'),
    ]);

    const outcome = failure(await makeAdapter().applyStep(contextFor(rowOf(draft, 'vercel.domain_detach')).ctx));

    expect([outcome.error.params?.['cause'], outcome.transient]).toEqual(['domain_still_attached', true]);
  });
});

// ------------------------------------------------------------ inspectOperation

describe('how a domain step is going (inspectOperation, reconcile)', () => {
  it('attach and detach ask the project domain list; the apply asks the zone; a CLI that cannot answer is unknown (hand fixtures)', async () => {
    const connect = await draftOf('connect', aBinding());
    const disconnect = await draftOf('disconnect', aBinding());
    const records = await draftOf('records', ON_VERCEL_DNS(), [...PLANNING, zoneList(ZONE_BEFORE)]);
    const ask = (draft: PlanDraft, key: string, rules: FakeRule[]) => {
      replay(rules);
      return makeAdapter().inspectOperation(aTarget(), rowOf(draft, key, { providerOperationId: 'x', operationAttempt: 1 }));
    };

    expect(await ask(connect, 'vercel.domain_add', [domainsList(LIST_ATTACHED)])).toBe('succeeded');
    expect(await ask(connect, 'vercel.domain_add', [domainsList(LIST_EMPTY)])).toBe('failed');
    expect(await ask(disconnect, 'vercel.domain_detach', [domainsList(LIST_EMPTY)])).toBe('succeeded');
    expect(await ask(disconnect, 'vercel.domain_detach', [domainsList(LIST_ATTACHED)])).toBe('failed');
    expect(await ask(records, 'vercel.dns_apply', [zoneList(ZONE_AFTER)])).toBe('succeeded');
    expect(await ask(records, 'vercel.dns_apply', [zoneList(ZONE_BEFORE)])).toBe('failed');
    expect(await ask(connect, 'vercel.domain_add', [rule(['api'], undefined, 'hand-error-403.stderr.txt', 1)])).toBe('unknown');
  });
});

// ------------------------------------------------------------ what blocks a dns plan

describe('what blocks a dns plan', () => {
  it('Test, a target that never published, a disconnected binding, a project that is not the target\'s, a lost sign-in (hand fixtures)', async () => {
    expect((await draftOf('connect', aBinding(), PLANNING, aTarget('test'))).blockers).toEqual([{ code: 'domain_live_only' }]);
    expect((await draftOf('connect', aBinding(), PLANNING, aTarget('live', { remoteResourceId: null }))).blockers).toEqual([{ code: 'domain_publish_first' }]);
    expect((await draftOf('connect', aBinding({ detachedAt: AT }))).blockers).toEqual([{ code: 'domain_detached' }]);
    expect((await draftOf('connect', aBinding(), PLANNING, aTarget('live', { remoteResourceId: 'prj_other' }))).blockers)
      .toEqual([{ code: 'vercel_project_mismatch', params: { name: PROJECT } }]);
    expect((await draftOf('connect', aBinding(), [rule(['whoami'], 'whoami-json-loggedout.stdout.txt', undefined, 1)])).blockers)
      .toEqual([{ code: 'vercel_signed_out' }]);
    for (const draft of [await draftOf('connect', aBinding(), PLANNING, aTarget('test'))]) expect(draft.steps).toEqual([]);
  });

  it('a dns plan without its binding is blocked, never guessed (hand fixtures)', async () => {
    replay(PLANNING);
    const draft = await makeAdapter().plan({ target: aTarget(), analysis: anAnalysis(), revision: REVISION, kind: 'dns' });

    expect(draft.blockers).toEqual([{ code: 'domain_binding_missing' }]);
    expect(draft.steps).toEqual([]);
  });

  it('the link folder is written only inside the run folder (hand fixtures)', async () => {
    const draft = await draftOf('connect', aBinding());
    replay([WHOAMI, domainsList(LIST_REDIRECTED)]);
    await makeAdapter().applyStep(contextFor(rowOf(draft, 'vercel.domain_add')).ctx);

    expect(existsSync(join(dir, 'work', 'run-1', 'vercel-link', '.vercel', 'project.json'))).toBe(true);
  });
});
