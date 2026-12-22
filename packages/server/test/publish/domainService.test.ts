/**
 * The domain service (publish/service/domains.ts): the domain bindings of a Live target, the dns plans
 * that connect, point, redirect and disconnect them, what their runs leave on the binding (the engine's
 * settle hook), and the check loop that watches DNS and HTTPS until the domain works (M2-1, M2-2, M2-3,
 * M2-5, M2-11, M2-12, Review Focus 3).
 *
 * The host is FakeAdapter drafting domain steps whose checkpoints carry what the Vercel steps report
 * (`attached`, `ownership`, `wanted`, `redirects`, `applied`, `detached`). The zone lookup, the detection,
 * the DNS check and the HTTPS check are injected: no test asks DNS, RDAP or a web server. The clock is the
 * test's, and the check loop is driven by `checkDomains()`, one tick at a time.
 */
import { rmSync } from 'node:fs';
import { m } from '@orqestria/i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DomainError } from '../../src/errors.ts';
import type { PlanInput } from '../../src/publish/adapters/contract.ts';
import type { ProjectAnalysis } from '../../src/publish/analysis/types.ts';
import { defaultDnsDeps, defaultTlsDeps, type DnsCheck, type HttpsCheck, type HttpsOptions, type WantedRecord } from '../../src/publish/domains/checks.ts';
import { defaultDetectDeps, type DomainFacts } from '../../src/publish/domains/detect.ts';
import type { ZoneOf } from '../../src/publish/domains/names.ts';
import type { DomainBindingView, DomainChecks } from '../../src/publish/service/domains.ts';
import type {
  DeploymentPlan, DeploymentRun, DeploymentTarget, DnsSubject, DomainBinding, Json, PlanNotice, PlannedStep, StepEffect, StepRetry,
} from '../../src/publish/types.ts';
import type { Runtime } from '../../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../helpers.ts';
import { FakeAdapter, type ScriptEntry } from './fakeAdapter.ts';

const START = Date.parse('2026-10-22T10:00:00.000Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const APEX = 'pelda.hu';
const WWW = `www.${APEX}`;
const SHOP = `shop.${APEX}`;
/** What Vercel names for an apex and its www (rank 1), relative to the zone. */
const WANTED: WantedRecord[] = [{ type: 'A', name: '@', values: ['192.0.2.1'] }, { type: 'CNAME', name: 'www', values: ['abc.vercel-dns-017.com'] }];
const OWNERSHIP = { type: 'TXT', name: '_vercel', value: 'vc-domain-verify=pelda.hu,1a2b3c' } as const;

let dir: string;
/** The project's repository. */
let repo: string;
let rt: Runtime;
let projectId: string;
let fake: FakeAdapter;
let checks: FakeChecks;
let live: DeploymentTarget;
let clock: number;

// ------------------------------------------------------------ the injected checks

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A DNS error as node:dns gives one. */
function dnsError(code: string): Error {
  return Object.assign(new Error(`queryA ${code}`), { code });
}

/** The DNS check's answer for `wanted` in `state`: every record right, or none there. */
function dnsAnswer(wanted: WantedRecord[], state: DnsCheck['state']): DnsCheck {
  const right = state === 'ok' || state === 'propagating';
  return {
    state,
    records: wanted.map((record) => ({
      wanted: record,
      authoritative: right ? [...record.values] : state === 'wrong' ? ['198.51.100.7'] : [],
      public: [state === 'ok' ? [...record.values] : ['198.51.100.7'], state === 'ok' ? [...record.values] : []],
      ok: state === 'ok',
    })),
  };
}

function factsOf(host: string, zone: string, over: Partial<DomainFacts> = {}): DomainFacts {
  const kind = host === zone ? 'apex' : 'subdomain';
  return {
    host, zone, kind, nameservers: ['ns1.example-dns.net', 'ns2.example-dns.net'], dnsHost: { name: null, vercel: false },
    registrar: { name: 'Example Registrar', expiresAt: '2027-03-01T00:00:00.000Z', source: 'rdap' },
    web: kind === 'apex' ? { a: ['198.51.100.7'], aaaa: [], cname: null, www: { a: ['198.51.100.7'], cname: null } } : { a: [], aaaa: [], cname: null },
    email: { mx: ['mx1.example-mail.net'], spf: 'v=spf1 include:example-mail.net -all', dmarc: 'v=DMARC1; p=none' },
    ...over,
  };
}

/** The checks a binding is looked up and watched with, answered by the test. */
class FakeChecks implements DomainChecks {
  /** The zone of a name, an error the lookup throws, or null (no zone answers). Unknown names: from `facts`, else null. */
  zones = new Map<string, ZoneOf | null | Error>();
  /** What detection finds, or what it throws, by host. */
  facts = new Map<string, DomainFacts | Error | Promise<DomainFacts>>();
  /** The DNS check: `missing` unless the test says otherwise. */
  dnsBy: (input: { zone: string; wanted: WantedRecord[] }) => DnsCheck | Promise<DnsCheck> = (input) => dnsAnswer(input.wanted, 'missing');
  /** The HTTPS check: no certificate yet unless the test says otherwise. */
  httpsBy: (host: string) => HttpsCheck | Promise<HttpsCheck> = () => ({ state: 'pending', code: 'no_certificate' });
  readonly asked = {
    zoneOf: [] as string[], detect: [] as string[],
    dns: [] as Array<{ zone: string; wanted: WantedRecord[] }>,
    https: [] as Array<{ host: string; path: string; options: HttpsOptions }>,
  };

  known(host: string, zone: string, over: Partial<DomainFacts> = {}): void {
    this.facts.set(host, factsOf(host, zone, over));
  }

  async zoneOf(host: string): Promise<ZoneOf | null> {
    this.asked.zoneOf.push(host);
    const zone = this.zones.get(host);
    if (zone instanceof Error) throw zone;
    if (zone !== undefined) return zone;
    const facts = this.facts.get(host);
    return facts && !(facts instanceof Error) && !(facts instanceof Promise) ? { zone: facts.zone, kind: facts.kind } : null;
  }

  async detect(host: string): Promise<DomainFacts> {
    this.asked.detect.push(host);
    const facts = this.facts.get(host);
    if (facts instanceof Error) throw facts;
    if (facts === undefined) throw new Error(`no facts for ${host} in this test`);
    return structuredClone(await facts);
  }

  async dns(input: { zone: string; wanted: WantedRecord[] }): Promise<DnsCheck> {
    this.asked.dns.push(structuredClone(input));
    return this.dnsBy(input);
  }

  async https(host: string, path: string, options: HttpsOptions): Promise<HttpsCheck> {
    this.asked.https.push({ host, path, options: { ...options } });
    return this.httpsBy(host);
  }
}

// ------------------------------------------------------------ the host

/** The steps FakeAdapter drafts for a dns plan, as the Vercel adapter's (M2-3, M2-5): their inputs name the hosts. */
function domainSteps(subject: DnsSubject, binding: DomainBinding): PlannedStep[] {
  const hosts = binding.kind === 'apex' ? [binding.host, `www.${binding.host}`] : [binding.host];
  const mode = subject.wwwMode ?? binding.wwwMode;
  const [primary, other] = mode === 'to_www' ? [hosts[1]!, hosts[0]!] : [hosts[0]!, hosts[1] ?? ''];
  const redirects: Json = [{ host: primary, to: null }, { host: other, to: primary }];
  const step = (key: string, effect: StepEffect, retry: StepRetry, input: Json): PlannedStep => ({ key, kind: 'domain_dns', effect, retry, abortable: false, input });
  switch (subject.action) {
    case 'connect':
      return [
        step('fake.domain_add', 'remote', 'reconcile', { hosts }),
        ...(binding.kind === 'apex' ? [step('fake.domain_redirect', 'remote', 'safe', { redirects })] : []),
        step('fake.domain_records', 'none', 'safe', { hosts }),
      ];
    case 'records':
      return [step('fake.dns_apply', 'dns', 'reconcile', { changes: [] })];
    case 'redirect':
      return [step('fake.domain_redirect', 'remote', 'safe', { redirects })];
    case 'disconnect':
      return [step('fake.domain_detach', 'remote', 'reconcile', { hosts })];
  }
}

/** Blockers the host puts on a test's dns plans of an action (a records plan that cannot list the zone…). */
let dnsBlockers: Partial<Record<DnsSubject['action'], PlanNotice[]>> = {};

function domainAdapter(): FakeAdapter {
  const adapter = new FakeAdapter('vercel');
  const base = adapter.plan.bind(adapter);
  adapter.plan = async (input: PlanInput) => {
    const made = await base(input);
    if (input.kind !== 'dns') return made;
    return { ...made, steps: domainSteps(input.subject!, input.binding!), blockers: [...made.blockers, ...(dnsBlockers[input.subject!.action] ?? [])] };
  };
  return adapter;
}

/** A step that saves `output` in its checkpoint, as the Vercel domain steps do, and succeeds. */
const saved = (output: { [key: string]: Json }): ScriptEntry => (ctx) => {
  ctx.checkpoint(output);
  return { state: 'succeeded', output };
};

function aField<T>(value: T | null) {
  return { value, source: 'detected' as const, certainty: value === null ? 'unknown' as const : 'sure' as const, evidence: [] as string[] };
}

function anAnalysis(): ProjectAnalysis {
  return {
    commitSha: '', runtime: aField('static'), runtimeVersion: aField<string>(null), framework: aField('vite'),
    packageManager: aField('npm'), root: aField('.'), packages: [], build: aField(['npm', 'run', 'build']),
    start: aField<string[]>(null), port: aField<number>(null), outputDir: aField('dist'), needsServerProcess: aField(false),
    workers: aField<string[]>([]), cron: aField<string[]>([]), persistentFiles: aField<string[]>([]),
    database: aField<{ kind: 'postgres' | 'mysql' | 'sqlite' | 'other'; envNames: string[] }>(null), websockets: aField(false),
    envNames: [], healthPath: aField('/health'), existingConfig: [],
  };
}

function aTarget(environment: 'test' | 'live', over: Partial<DeploymentTarget> = {}): DeploymentTarget {
  const store = rt.publish.store;
  const analysis = store.saveAnalysis({ projectId, commitSha: 'a'.repeat(40), state: 'done', result: anAnalysis() as unknown as Json });
  return store.createTarget({
    projectId, environment, provider: 'vercel', state: 'ready', accountRef: { id: 'acct_1', name: 'Gábor', teamId: 'team_1', teamName: 'Acme' },
    remoteResourceId: 'prj_1', analysisId: analysis.id, configuration: { projectName: 'shop', healthPath: '/health' }, ...over,
  });
}

/**
 * The real resolvers, TLS and fetch the domain modules fall back on, each made to throw: a test that reached
 * one would have asked the internet. afterEach checks that none was called.
 */
function guardTheNetwork(): Array<{ mock: { calls: unknown[] } }> {
  const refuse = (): never => {
    throw new Error('a test reached real DNS, TLS or fetch');
  };
  return [
    vi.spyOn(defaultDnsDeps, 'resolver').mockImplementation(refuse),
    vi.spyOn(defaultDetectDeps, 'resolver').mockImplementation(refuse),
    vi.spyOn(defaultDetectDeps, 'fetch').mockImplementation(refuse),
    vi.spyOn(defaultTlsDeps, 'connect').mockImplementation(refuse),
    vi.spyOn(defaultTlsDeps, 'fetch').mockImplementation(refuse),
  ];
}

let network: Array<{ mock: { calls: unknown[] } }>;

beforeEach(async () => {
  network = guardTheNetwork();
  dnsBlockers = {};
  dir = scratchDir();
  clock = START;
  fake = domainAdapter();
  checks = new FakeChecks();
  checks.known(APEX, APEX);
  checks.known(SHOP, APEX);
  rt = makeRuntime(dir, {}, { publishAdapters: { vercel: fake }, publishDomainChecks: checks, publishNow: () => new Date(clock) });
  repo = await makeRepo(dir);
  projectId = (await rt.projects.register({ repoPath: repo }, 'person')).id;
  live = aTarget('live');
});

afterEach(async () => {
  rt.close();
  await rt.publish.idle();
  cleanup(dir);
  expect(network.map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0, 0, 0]);
  vi.restoreAllMocks();
});

// ------------------------------------------------------------ helpers

const store = () => rt.publish.store;
const bindingRow = (id: string): DomainBinding => store().binding(id)!;
const changes = () => rt.events.readAfter({ limit: 5000 }).filter((event) => event.type === 'domain.binding_changed');

async function refusalOf(promise: Promise<unknown>): Promise<{ code: string; message: string; details: unknown }> {
  try {
    await promise;
  } catch (error) {
    return error as { code: string; message: string; details: unknown };
  }
  throw new Error('expected a refusal');
}

/** A binding whose detection is done. */
async function bound(domain = APEX, target = live): Promise<DomainBindingView> {
  const view = await rt.publish.createBinding(target.id, domain, 'person');
  await rt.publish.idle();
  return rt.publish.binding(view.id);
}

/** Approves and runs `plan`, the steps answering `outcomes`, and waits until the binding has what it left. */
async function runPlan(plan: DeploymentPlan, outcomes: Record<string, ScriptEntry[]>): Promise<DeploymentRun> {
  for (const [key, entries] of Object.entries(outcomes)) (fake.script[key] ??= []).push(...entries);
  rt.publish.approve(plan.id, plan.planHash, 'person');
  const run = rt.publish.startRun(plan.id, plan.planHash, 'person');
  const done = await rt.publish.engine.settled(run.id);
  await rt.publish.idle();
  return done;
}

const CONNECTED: Record<string, ScriptEntry[]> = {
  'fake.domain_add': [saved({ attached: [APEX, WWW], ownership: null })],
  'fake.domain_redirect': [saved({ redirects: [{ host: APEX, to: null }, { host: WWW, to: APEX }] })],
  'fake.domain_records': [saved({ wanted: WANTED as unknown as Json, ownership: null })],
};

/** An apex binding connected by a run that succeeded. */
async function connected(outcomes = CONNECTED): Promise<DomainBindingView> {
  const binding = await bound();
  const plan = await rt.publish.bindingPlan(binding.id, 'connect', undefined, 'person');
  expect((await runPlan(plan, outcomes)).state).toBe('succeeded');
  return rt.publish.binding(binding.id);
}

/** Moves the clock to the binding's next check and runs one tick of the loop. */
async function nextCheck(id: string): Promise<void> {
  const next = bindingRow(id).nextCheckAt;
  if (next === null) throw new Error('nothing is due');
  clock = Math.max(clock, Date.parse(next));
  await rt.publish.checkDomains();
}

// ------------------------------------------------------------ making a binding

describe('a domain binding is made for a Live target that has published (M2-1)', () => {
  it('a Test target is refused, with the text that says Live only, and nothing is written', async () => {
    const test = aTarget('test');

    const error = await refusalOf(rt.publish.createBinding(test.id, APEX, 'person'));

    expect(error).toMatchObject({ code: 'validation_error', message: m.srv_publish_domain_live_only(), details: { reason: 'domain_live_only' } });
    expect(store().bindingsFor(test.id)).toEqual([]);
    expect(checks.asked.zoneOf).toEqual([]);
  });

  it('a Live target that never published (no provider project yet) is told to publish first', async () => {
    store().updateTarget(live.id, { remoteResourceId: null });

    const error = await refusalOf(rt.publish.createBinding(live.id, APEX, 'person'));

    expect(error).toMatchObject({ code: 'validation_error', message: m.srv_publish_domain_publish_first(), details: { reason: 'domain_publish_first' } });
    expect(store().bindingsFor(live.id)).toEqual([]);
  });

  it('a host bound already, to this or another target, is a conflict, however it is typed', async () => {
    await bound();
    const other = (await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 'person')).id;
    const otherLive = rt.publish.store.createTarget({ projectId: other, environment: 'live', provider: 'vercel', state: 'ready', remoteResourceId: 'prj_2' });

    for (const [target, typed] of [[otherLive, 'pelda.hu'], [live, 'https://www.Pelda.HU/'], [otherLive, 'pelda.hu.']] as const) {
      const error = await refusalOf(rt.publish.createBinding(target.id, typed, 'person'));
      expect(error).toMatchObject({ code: 'conflict', message: m.srv_publish_domain_host_bound({ domain: APEX }), details: { reason: 'domain_bound' } });
    }
    expect(store().bindingsFor(otherLive.id)).toEqual([]);
    expect(store().bindingsFor(live.id)).toHaveLength(1);
  });

  it('a name no zone answers for is refused at once as not found (Ruling 4): nobody waits on a domain that does not exist', async () => {
    const error = await refusalOf(rt.publish.createBinding(live.id, 'interdesigncorp.hu', 'person'));

    expect(error).toMatchObject({ code: 'validation_error', message: m.srv_publish_domain_not_found({ domain: 'interdesigncorp.hu' }), details: { reason: 'domain_not_found' } });
    expect(store().bindingsFor(live.id)).toEqual([]);
    expect(checks.asked.detect).toEqual([]);
  });

  it('what a person types that is no domain of theirs is refused, each with its own text (Review Focus 2)', async () => {
    const cases: Array<[string, string, string]> = [
      ['', m.srv_publish_domain_empty(), 'empty'],
      ['192.168.0.1', m.srv_publish_domain_ip_address(), 'ip_address'],
      ['localhost', m.srv_publish_domain_local_name(), 'local_name'],
      ['pelda.vercel.app', m.srv_publish_domain_provider_address(), 'provider_address'],
      ['pel da.hu', m.srv_publish_domain_invalid(), 'invalid'],
      [`${'a'.repeat(64)}.hu`, m.srv_publish_domain_too_long(), 'too_long'],
    ];
    for (const [typed, message, refusal] of cases) {
      expect(await refusalOf(rt.publish.createBinding(live.id, typed, 'person'))).toMatchObject({ code: 'validation_error', message, details: { reason: 'domain_refused', refusal } });
    }
    expect(store().bindingsFor(live.id)).toEqual([]);
    expect(checks.asked.zoneOf).toEqual([]);
  });

  it('comes back at once without facts; the detection runs off the request, and domain.binding_changed says when its facts are in', async () => {
    const gate = deferred<DomainFacts>();
    checks.facts.set(APEX, gate.promise);
    checks.zones.set(APEX, { zone: APEX, kind: 'apex' });

    const view = await rt.publish.createBinding(live.id, 'https://www.Pelda.HU/', 'person');

    // www.pelda.hu is the apex with its www (M2-5); typed with www, www is its address (m1, the plan's Task 2 Step 3).
    expect(view).toMatchObject({
      host: APEX, name: APEX, zone: APEX, kind: 'apex', hosts: [APEX, WWW], address: WWW, wwwMode: 'to_www', primary: true,
      attachState: 'not_attached', dnsState: 'unknown', tlsState: 'unknown', detection: 'pending', facts: null, records: [], ownership: null,
    });
    expect(store().binding(view.id)).toMatchObject({ projectId, targetId: live.id });
    expect(changes().map((event) => event.payload)).toEqual([{ bindingId: view.id, targetId: live.id, attachState: 'not_attached', dnsState: 'unknown', tlsState: 'unknown', couldNotCheck: false, https: [] }]);
    expect(changes()[0]?.projectId).toBe(projectId);

    gate.resolve(factsOf(APEX, APEX));
    await rt.publish.idle();

    expect(rt.publish.binding(view.id)).toMatchObject({ detection: 'done', facts: factsOf(APEX, APEX) });
    expect(changes()).toHaveLength(2);
    // The second binding of the target is not its primary; the first stays.
    const shop = await bound(SHOP);
    expect(shop).toMatchObject({ kind: 'subdomain', hosts: [SHOP], address: SHOP, wwwMode: 'none', primary: false });
  });

  it('a name the background detection cannot find any more is detached with the not-found reason, and says so', async () => {
    checks.zones.set(APEX, { zone: APEX, kind: 'apex' });
    checks.facts.set(APEX, new DomainError('validation_error', m.srv_publish_domain_not_found({ domain: APEX }), { reason: 'domain_not_found', host: APEX }));

    const view = await rt.publish.createBinding(live.id, APEX, 'person');
    await rt.publish.idle();

    const after = rt.publish.binding(view.id);
    expect(after).toMatchObject({ detection: 'not_found', primary: false, facts: null });
    expect(after.detachedAt).toEqual(expect.any(String));
    expect(changes()).toHaveLength(2);
    // Its host is free again.
    expect(store().bindingByHost(APEX)).toBeNull();
  });

  it('a typed www. whose zone cannot be asked is refused as could not check: which host it names depends on the zone', async () => {
    checks.zones.set(SHOP, dnsError('ESERVFAIL'));

    const error = await refusalOf(rt.publish.createBinding(live.id, `www.${SHOP}`, 'person'));

    expect(error).toMatchObject({ code: 'conflict', message: m.srv_publish_domain_could_not_check({ domain: `www.${SHOP}` }), details: { reason: 'domain_could_not_check' } });
    expect(store().bindingsFor(live.id)).toEqual([]);
  });

  it('a zone that cannot be asked (a lame delegation) is no "not found": the binding is made, could not check, and Check Again looks again (Ruling 4)', async () => {
    checks.zones.set(SHOP, dnsError('ESERVFAIL'));

    const view = await rt.publish.createBinding(live.id, SHOP, 'person');
    await rt.publish.idle();

    expect(view).toMatchObject({ host: SHOP, detection: 'could_not_check', facts: null });
    expect(checks.asked.detect).toEqual([]);
    // No plan before the facts are in.
    expect(await refusalOf(rt.publish.bindingPlan(view.id, 'connect', undefined, 'person')))
      .toMatchObject({ code: 'conflict', message: m.srv_publish_domain_could_not_check({ domain: SHOP }), details: { reason: 'domain_could_not_check' } });

    rt.publish.checkBinding(view.id, 'person');
    await rt.publish.idle();

    // Detection found the zone: the binding takes the zone and kind it found.
    expect(rt.publish.binding(view.id)).toMatchObject({ detection: 'done', zone: APEX, kind: 'subdomain', facts: factsOf(SHOP, APEX) });
  });
});

// ------------------------------------------------------------ what a run leaves on its binding

describe('what a dns run leaves on its binding (the settle hook)', () => {
  it('a connect that succeeded: attached, the records and the TXT from the records step, www as redirected, and the watch starts', async () => {
    const view = await connected({
      ...CONNECTED,
      'fake.domain_records': [saved({ wanted: WANTED as unknown as Json, ownership: OWNERSHIP })],
    });

    expect(view).toMatchObject({ attachState: 'attached', wwwMode: 'to_apex', ownership: OWNERSHIP });
    // The TXT first, then the records Vercel named.
    expect(view.records).toEqual([{ type: 'TXT', name: '_vercel', values: [OWNERSHIP.value] }, ...WANTED]);
    const row = bindingRow(view.id);
    expect(row.wanted).toEqual(WANTED);
    expect(row.watchingSince).toBe(new Date(START).toISOString());
    expect(row.nextCheckAt).toBe(new Date(START).toISOString());
    expect(changes().at(-1)?.payload).toEqual({ bindingId: view.id, targetId: live.id, attachState: 'attached', dnsState: 'unknown', tlsState: 'unknown', couldNotCheck: false, https: [] });
    // The plan was made from the target's own analysis: no analysis of the tip was started for it.
    expect(rt.db.prepare('SELECT COUNT(*) AS n FROM deployment_analyses').get()).toEqual({ n: 1 });
  });

  it('a connect that attached nothing but got a TXT to prove ownership stays not attached and shows the TXT as the first record', async () => {
    const view = await connected({
      'fake.domain_add': [saved({ attached: [], ownership: OWNERSHIP })],
      'fake.domain_redirect': [saved({ redirects: [{ host: APEX, to: null }, { host: WWW, to: APEX }] })],
      'fake.domain_records': [saved({ wanted: [], ownership: OWNERSHIP })],
    });

    expect(view).toMatchObject({ attachState: 'not_attached', ownership: OWNERSHIP, records: [{ type: 'TXT', name: '_vercel', values: [OWNERSHIP.value] }] });
    // The TXT is what is watched.
    expect(bindingRow(view.id).nextCheckAt).toBe(new Date(START).toISOString());
    await rt.publish.checkDomains();
    expect(checks.asked.dns.at(-1)).toEqual({ zone: APEX, wanted: [{ type: 'TXT', name: '_vercel', values: [OWNERSHIP.value] }] });
  });

  it('an attach step that succeeded with no checkpoint is asked about again (the inspect path), never read as attached (Task 7 caveat B)', async () => {
    const binding = await bound();
    const plan = await rt.publish.bindingPlan(binding.id, 'connect', undefined, 'person');
    let key = '';
    /** Succeeds with no checkpoint, as a reconcile step the provider confirmed without a collect; the provider then answers `answer`. */
    const confirmed = (answer: 'succeeded' | 'failed'): ScriptEntry => (ctx) => {
      key = ctx.step.idempotencyKey!;
      fake.operations[key] = answer;
      return { state: 'succeeded' };
    };
    await runPlan(plan, { ...CONNECTED, 'fake.domain_add': [confirmed('failed')] });

    expect(fake.inspected).toEqual([{ key: 'fake.domain_add', by: key }]);
    expect(rt.publish.binding(binding.id).attachState).toBe('not_attached');

    // Asked again with the hosts listed now: attached.
    const again = await rt.publish.bindingPlan(binding.id, 'connect', undefined, 'person');
    await runPlan(again, { ...CONNECTED, 'fake.domain_add': [confirmed('succeeded')] });

    expect(rt.publish.binding(binding.id).attachState).toBe('attached');
    expect(bindingRow(binding.id).wanted).toEqual(WANTED);
  });

  it('a connect another account refused is failed; one that failed for another reason leaves the binding as it was', async () => {
    const binding = await bound();
    const refused = await rt.publish.bindingPlan(binding.id, 'connect', undefined, 'person');
    const refusedRun = await runPlan(refused, { 'fake.domain_add': [{ state: 'failed', error: { reason: 'domain_in_other_account' }, transient: false }] });
    expect(rt.publish.binding(binding.id)).toMatchObject({
      attachState: 'failed', lastRunId: refusedRun.id, lastChange: { action: 'connect', outcome: 'failed', reason: 'domain_in_other_account' },
    });

    const signedOut = await rt.publish.bindingPlan(binding.id, 'connect', undefined, 'person');
    store().updateBinding(binding.id, { attachState: 'not_attached' });
    await runPlan(signedOut, { 'fake.domain_add': [{ state: 'failed', error: { reason: 'login_expired' }, transient: false }] });
    expect(rt.publish.binding(binding.id).attachState).toBe('not_attached');
  });

  it("a domain run is not the target's publish run: the card's runs leave it out, domainRun and the binding name it, the run view says its kind (Ruling 13)", async () => {
    const binding = await bound();
    const plan = await rt.publish.bindingPlan(binding.id, 'connect', undefined, 'person');
    let finish!: () => void;
    fake.script['fake.domain_add'] = [(ctx) => new Promise((resolve) => {
      finish = () => {
        ctx.checkpoint({ attached: [], ownership: null });
        resolve({ state: 'failed', error: { reason: 'domain_in_other_account' }, transient: false });
      };
    })];
    rt.publish.approve(plan.id, plan.planHash, 'person');
    const run = rt.publish.startRun(plan.id, plan.planHash, 'person');
    await new Promise((resolve) => setTimeout(resolve, 20));

    const running = (await rt.publish.overview(projectId)).targets.find((target) => target.id === live.id)!;
    expect(running).toMatchObject({ activeRun: null, lastRun: null, domainRun: { id: run.id, state: 'running', bindingId: binding.id, action: 'connect' } });
    expect(rt.publish.binding(binding.id)).toMatchObject({ activeRunId: run.id, lastRunId: null, lastChange: null });
    expect(rt.publish.run(run.id)).toMatchObject({ kind: 'dns', subject: { bindingId: binding.id, action: 'connect' } });

    finish();
    await rt.publish.engine.settled(run.id);
    await rt.publish.idle();

    // A failed domain run does not make the card's last run a failed publish.
    const after = (await rt.publish.overview(projectId)).targets.find((target) => target.id === live.id)!;
    expect(after).toMatchObject({ activeRun: null, lastRun: null, domainRun: { id: run.id, state: 'failed', bindingId: binding.id, action: 'connect' } });
    expect(rt.publish.binding(binding.id)).toMatchObject({ activeRunId: null, lastRunId: run.id });
  });

  it('a failed records run leaves an attached domain attached, its checks going on, and says what failed (Important 1)', async () => {
    const view = await connected();
    const records = await rt.publish.bindingPlan(view.id, 'records', undefined, 'person');

    const run = await runPlan(records, { 'fake.dns_apply': [{ state: 'failed', error: { reason: 'domain_in_other_account' }, transient: false }] });

    expect(run.state).toBe('failed');
    expect(rt.publish.binding(view.id)).toMatchObject({
      attachState: 'attached', lastRunId: run.id, activeRunId: null, lastChange: { action: 'records', outcome: 'failed', reason: 'domain_in_other_account' },
    });
    checks.dnsBy = (input) => dnsAnswer(input.wanted, 'ok');
    checks.httpsBy = () => ({ state: 'ok', status: 200 });
    await rt.publish.checkDomains();
    expect(checks.asked.https.map((asked) => asked.host)).toEqual([APEX, WWW]);
    expect(rt.publish.binding(view.id)).toMatchObject({ dnsState: 'ok', tlsState: 'ok' });
  });

  it('a records run that succeeded starts the watch again; a disconnect that succeeded detaches, clears primary and stops it', async () => {
    const view = await connected();
    clock += 3 * HOUR;
    const records = await rt.publish.bindingPlan(view.id, 'records', undefined, 'person');
    await runPlan(records, { 'fake.dns_apply': [saved({ applied: [] })] });
    expect(bindingRow(view.id)).toMatchObject({ watchingSince: new Date(clock).toISOString(), nextCheckAt: new Date(clock).toISOString() });

    const disconnect = await rt.publish.bindingPlan(view.id, 'disconnect', undefined, 'person');
    await runPlan(disconnect, { 'fake.domain_detach': [saved({ detached: [WWW, APEX] })] });

    const after = rt.publish.binding(view.id);
    expect(after).toMatchObject({ primary: false, attachState: 'not_attached', detachedAt: new Date(clock).toISOString() });
    expect(bindingRow(view.id).nextCheckAt).toBeNull();
    expect(store().bindingByHost(APEX)).toBeNull();
    // A detached binding is history: no plan, no Check Again.
    expect(await refusalOf(rt.publish.bindingPlan(view.id, 'connect', undefined, 'person'))).toMatchObject({ code: 'conflict', message: m.srv_publish_domain_detached({ domain: APEX }) });
  });
});

// ------------------------------------------------------------ the check loop

describe('the check loop (M2-11, Review Focus 3)', () => {
  it('every minute for 30 minutes, then every 15 minutes; after 48 hours it stops with the states as last seen, never failed', async () => {
    const view = await connected();
    checks.dnsBy = (input) => dnsAnswer(input.wanted, 'propagating');
    const at: number[] = [];

    while (bindingRow(view.id).nextCheckAt !== null) {
      await nextCheck(view.id);
      at.push(clock - START);
      if (at.length > 400) throw new Error('the watch never stopped');
    }

    const gaps = at.slice(1).map((time, index) => time - at[index]!);
    expect(at[0]).toBe(0);
    expect(gaps.slice(0, 30)).toEqual(Array(30).fill(MINUTE));
    expect(new Set(gaps.slice(30))).toEqual(new Set([15 * MINUTE]));
    expect(at.at(-1)).toBe(48 * HOUR);
    // Set correctly, still spreading: never "failed" on time alone.
    expect(rt.publish.binding(view.id)).toMatchObject({ dnsState: 'propagating', tlsState: 'unknown', attachState: 'attached' });
    expect(bindingRow(view.id).nextCheckAt).toBeNull();
    // HTTPS is only asked once DNS is ok.
    expect(checks.asked.https).toEqual([]);

    // Nothing is due any more.
    const asked = checks.asked.dns.length;
    clock += HOUR;
    await rt.publish.checkDomains();
    expect(checks.asked.dns).toHaveLength(asked);

    // Check Again starts it over.
    rt.publish.checkBinding(view.id, 'person');
    expect(bindingRow(view.id)).toMatchObject({ watchingSince: new Date(clock).toISOString(), nextCheckAt: new Date(clock).toISOString() });
    await rt.publish.checkDomains();
    expect(checks.asked.dns).toHaveLength(asked + 1);
    expect(bindingRow(view.id).nextCheckAt).toBe(new Date(clock + MINUTE).toISOString());
  });

  it('a check that is not due yet does not run', async () => {
    const view = await connected();
    await rt.publish.checkDomains();
    const asked = checks.asked.dns.length;

    clock += 30_000;
    await rt.publish.checkDomains();

    expect(checks.asked.dns).toHaveLength(asked);
    expect(bindingRow(view.id).nextCheckAt).toBe(new Date(START + MINUTE).toISOString());
  });

  it('an event goes out only when a state changes, not for every check', async () => {
    const view = await connected();
    const before = changes().length;

    for (let n = 0; n < 3; n += 1) await nextCheck(view.id);
    expect(changes()).toHaveLength(before + 1);
    expect(changes().at(-1)?.payload).toMatchObject({ bindingId: view.id, dnsState: 'missing' });

    checks.dnsBy = (input) => dnsAnswer(input.wanted, 'wrong');
    await nextCheck(view.id);
    await nextCheck(view.id);
    expect(changes()).toHaveLength(before + 2);
    expect(changes().at(-1)?.payload).toMatchObject({ dnsState: 'wrong' });
    // What the zone's own servers answered is kept per record.
    expect(rt.publish.binding(view.id).check.records.map((record) => [record.wanted.name, record.authoritative, record.ok])).toEqual([['@', ['198.51.100.7'], false], ['www', ['198.51.100.7'], false]]);
  });

  it('HTTPS is checked once DNS is ok, on every host of the binding, with dnsOk: a certificate for another name stays pending for 60 minutes, then fails', async () => {
    const view = await connected();
    checks.dnsBy = (input) => dnsAnswer(input.wanted, 'ok');
    checks.httpsBy = () => ({ state: 'failed', code: 'name_mismatch' });

    await nextCheck(view.id);

    expect(checks.asked.https).toEqual([
      { host: APEX, path: '/health', options: { dnsOk: true } },
      { host: WWW, path: '/health', options: { dnsOk: true } },
    ]);
    expect(rt.publish.binding(view.id)).toMatchObject({ dnsState: 'ok', tlsState: 'pending' });

    while (clock - START < 60 * MINUTE) await nextCheck(view.id);
    expect(rt.publish.binding(view.id).tlsState).toBe('pending');
    await nextCheck(view.id);
    expect(rt.publish.binding(view.id)).toMatchObject({ tlsState: 'failed' });
    expect(rt.publish.binding(view.id).check.https).toEqual([{ host: APEX, state: 'failed', code: 'name_mismatch' }, { host: WWW, state: 'failed', code: 'name_mismatch' }]);
    // Failed is not the end of the watch: it may still come right.
    expect(bindingRow(view.id).nextCheckAt).not.toBeNull();

    checks.httpsBy = (host) => ({ state: 'ok', status: host === WWW ? 308 : 200 });
    await nextCheck(view.id);
    expect(rt.publish.binding(view.id)).toMatchObject({ dnsState: 'ok', tlsState: 'ok' });
    // It works: the watch is done, and it is looked at again once a day (m8).
    expect(bindingRow(view.id).nextCheckAt).toBe(new Date(clock + 24 * HOUR).toISOString());
  });

  it('no certificate 60 minutes after DNS turned ok is a failure with its code; before that it is pending', async () => {
    const view = await connected();
    checks.dnsBy = (input) => dnsAnswer(input.wanted, 'ok');

    await nextCheck(view.id);
    expect(rt.publish.binding(view.id).tlsState).toBe('pending');
    while (clock - START < 61 * MINUTE) await nextCheck(view.id);

    expect(rt.publish.binding(view.id)).toMatchObject({ tlsState: 'failed' });
    expect(rt.publish.binding(view.id).check.https[0]).toEqual({ host: APEX, state: 'failed', code: 'no_certificate' });
  });

  it('Check Again gives a certificate its 60 minutes again (the person may have fixed what kept it)', async () => {
    const view = await connected();
    checks.dnsBy = (input) => dnsAnswer(input.wanted, 'ok');
    await nextCheck(view.id);
    while (clock - START < 61 * MINUTE) await nextCheck(view.id);
    expect(rt.publish.binding(view.id).tlsState).toBe('failed');

    clock += MINUTE;
    rt.publish.checkBinding(view.id, 'person');
    await rt.publish.checkDomains();

    expect(rt.publish.binding(view.id)).toMatchObject({ dnsState: 'ok', tlsState: 'pending' });
    expect(rt.publish.binding(view.id).check.https[0]).toEqual({ host: APEX, state: 'pending', code: 'no_certificate' });
  });

  it('a check that cannot ask DNS keeps the states as they were and the cadence, and says it could not check', async () => {
    const view = await connected();
    checks.dnsBy = (input) => dnsAnswer(input.wanted, 'propagating');
    await nextCheck(view.id);
    checks.dnsBy = () => {
      throw dnsError('ETIMEOUT');
    };

    const before = changes().length;
    await nextCheck(view.id);

    expect(rt.publish.binding(view.id)).toMatchObject({ dnsState: 'propagating', check: { couldNotCheck: true } });
    expect(bindingRow(view.id).nextCheckAt).toBe(new Date(START + 2 * MINUTE).toISOString());
    // The page hears that the check could not run, once.
    expect(changes()).toHaveLength(before + 1);
    expect(changes().at(-1)?.payload).toMatchObject({ dnsState: 'propagating', couldNotCheck: true });
    await nextCheck(view.id);
    expect(changes()).toHaveLength(before + 1);
  });

  it('a host whose HTTPS changed while the whole stayed pending is told too', async () => {
    const view = await connected();
    checks.dnsBy = (input) => dnsAnswer(input.wanted, 'ok');
    checks.httpsBy = (host) => (host === APEX ? { state: 'ok', status: 200 } : { state: 'pending', code: 'not_reachable' });
    await nextCheck(view.id);
    expect(changes().at(-1)?.payload).toEqual({
      bindingId: view.id, targetId: live.id, attachState: 'attached', dnsState: 'ok', tlsState: 'pending', couldNotCheck: false,
      https: [{ host: APEX, state: 'ok' }, { host: WWW, state: 'pending' }],
    });
    const before = changes().length;

    checks.httpsBy = (host) => (host === WWW ? { state: 'ok', status: 308 } : { state: 'pending', code: 'not_reachable' });
    await nextCheck(view.id);

    expect(rt.publish.binding(view.id).tlsState).toBe('pending');
    expect(changes()).toHaveLength(before + 1);
    expect(changes().at(-1)?.payload).toMatchObject({ https: [{ host: APEX, state: 'pending' }, { host: WWW, state: 'ok' }] });
  });

  it('what changed while a check ran is not written over by its answer', async () => {
    const view = await connected();
    const gate = deferred<DnsCheck>();
    checks.dnsBy = () => gate.promise;

    const tick = rt.publish.checkDomains();
    await new Promise((resolve) => setTimeout(resolve, 20));
    clock += 5 * MINUTE;
    rt.publish.checkBinding(view.id, 'person');
    gate.resolve(dnsAnswer(WANTED, 'wrong'));
    await tick;

    // The answer was about the watch before Check Again: Check Again's start stands, and nothing of the answer was kept.
    expect(bindingRow(view.id)).toMatchObject({ watchingSince: new Date(clock).toISOString(), nextCheckAt: new Date(clock).toISOString(), lastCheckedAt: null, dnsState: 'unknown' });
  });

  it('checks at most two bindings at a time, each under its own domain lock', async () => {
    const ids: string[] = [];
    for (const host of [APEX, SHOP, 'blog.pelda.hu']) {
      if (host !== APEX && host !== SHOP) checks.known(host, APEX);
      const view = await bound(host);
      store().updateBinding(view.id, { attachState: 'attached', wanted: WANTED, watchingSince: new Date(START).toISOString(), nextCheckAt: new Date(START).toISOString() });
      ids.push(view.id);
    }
    const gates: Array<() => void> = [];
    checks.dnsBy = (input) => new Promise((resolve) => gates.push(() => resolve(dnsAnswer(input.wanted, 'missing'))));

    const tick = rt.publish.checkDomains();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(checks.asked.dns).toHaveLength(2);
    gates.shift()!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(checks.asked.dns).toHaveLength(3);
    for (const release of gates.splice(0)) release();
    await tick;
    expect(ids.map((id) => bindingRow(id).dnsState)).toEqual(['missing', 'missing', 'missing']);
  });

  it('a binding is not checked while its detection still runs: both take the same domain lock', async () => {
    const gate = deferred<DomainFacts>();
    checks.facts.set(APEX, gate.promise);
    checks.zones.set(APEX, { zone: APEX, kind: 'apex' });
    const view = await rt.publish.createBinding(live.id, APEX, 'person');
    store().updateBinding(view.id, { attachState: 'attached', wanted: WANTED, watchingSince: new Date(START).toISOString(), nextCheckAt: new Date(START).toISOString() });

    const tick = rt.publish.checkDomains();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(checks.asked.dns).toEqual([]);

    gate.resolve(factsOf(APEX, APEX));
    await tick;
    expect(checks.asked.dns).toHaveLength(1);
  });

  it('a detection the last process did not finish runs again when the loop starts', async () => {
    const left = store().insertBinding({ projectId, targetId: live.id, host: APEX, zone: APEX, kind: 'apex', wwwMode: 'to_apex', primary: true, lastCheck: { detection: 'pending' } });
    const gaveUp = store().insertBinding({ projectId, targetId: live.id, host: SHOP, zone: APEX, kind: 'subdomain', lastCheck: { detection: 'could_not_check' } });

    rt.publish.watchDomains();
    await rt.publish.idle();

    expect(checks.asked.detect).toEqual([APEX]);
    expect(rt.publish.binding(left.id)).toMatchObject({ detection: 'done', facts: factsOf(APEX, APEX) });
    // One that could not be checked waits for Check Again.
    expect(rt.publish.binding(gaveUp.id)).toMatchObject({ detection: 'could_not_check', facts: null });
  });

  it('the loop starts with the server and stops when the runtime closes: nothing is checked after', async () => {
    const view = await connected();
    rt.publish.watchDomains();
    await rt.publish.idle();
    expect(checks.asked.dns).toHaveLength(1);
    expect(bindingRow(view.id).lastCheckedAt).toBe(new Date(START).toISOString());

    rt.publish.close();
    clock += HOUR;
    await rt.publish.checkDomains();
    expect(checks.asked.dns).toHaveLength(1);
  });
});

// ------------------------------------------------------------ Make Primary

describe('Make Primary (M2-5)', () => {
  it('of a connected apex binding, asked for www, plans the redirect the other way round; its run turns www into the address', async () => {
    const view = await connected();

    const { binding, plan } = await rt.publish.makePrimary(view.id, 'www', 'person');

    expect(binding.primary).toBe(true);
    expect(plan).toMatchObject({ kind: 'dns', state: 'awaiting_approval' });
    expect(plan!.steps.map((step) => [step.key, (step.input as { redirects: Json }).redirects])).toEqual([
      ['fake.domain_redirect', [{ host: WWW, to: null }, { host: APEX, to: WWW }]],
    ]);
    // Nothing changes before the run.
    expect(rt.publish.binding(view.id).wwwMode).toBe('to_apex');

    // Asked again (a double click, a second window): the same plan, not a new one that would replace it.
    const again = await rt.publish.makePrimary(view.id, 'www', 'person');
    expect(again.plan?.id).toBe(plan!.id);
    expect(store().plan(plan!.id)?.state).toBe('awaiting_approval');

    await runPlan(plan!, { 'fake.domain_redirect': [saved({ redirects: [{ host: WWW, to: null }, { host: APEX, to: WWW }] })] });
    expect(rt.publish.binding(view.id)).toMatchObject({ wwwMode: 'to_www', address: WWW });
    // Now as asked: nothing to plan.
    expect((await rt.publish.makePrimary(view.id, 'www', 'person')).plan).toBeNull();
  });

  it('of a second binding of the target moves primary to it, without a provider call', async () => {
    const apex = await connected();
    const shop = await bound(SHOP);
    const applied = fake.applied.length;
    const before = changes().length;

    const { binding, plan } = await rt.publish.makePrimary(shop.id, undefined, 'person');

    expect(plan).toBeNull();
    expect(binding.primary).toBe(true);
    expect(rt.publish.binding(apex.id).primary).toBe(false);
    expect(fake.applied).toHaveLength(applied);
    expect(store().plansFor(live.id, ['awaiting_approval'])).toEqual([]);
    expect(changes()).toHaveLength(before + 2);
    // Twice is once.
    await rt.publish.makePrimary(shop.id, undefined, 'person');
    expect(changes()).toHaveLength(before + 2);
    // A subdomain has no www to make primary.
    expect(await refusalOf(rt.publish.makePrimary(shop.id, 'www', 'person'))).toMatchObject({ code: 'validation_error', message: m.srv_publish_domain_redirect_apex_only() });
  });

  it('of an apex binding that is not connected yet turns its www round at once: there is nothing at the provider to change', async () => {
    const view = await bound();

    const { binding, plan } = await rt.publish.makePrimary(view.id, 'www', 'person');

    expect(plan).toBeNull();
    expect(binding).toMatchObject({ wwwMode: 'to_www', address: WWW });
    expect(fake.applied).toEqual([]);
    // A second click asks for the same: www stays the address.
    expect((await rt.publish.makePrimary(view.id, 'www', 'person')).binding).toMatchObject({ wwwMode: 'to_www' });
    expect((await rt.publish.makePrimary(view.id, 'apex', 'person')).binding).toMatchObject({ wwwMode: 'to_apex', address: APEX });
  });
});

// ------------------------------------------------------------ the view

describe('the binding as the page gets it (DomainBindingView)', () => {
  it('has the fields Task 9 and 10 read, and the guide lines planned from the records detection saw', async () => {
    const view = await connected();
    checks.dnsBy = (input) => dnsAnswer(input.wanted, 'propagating');
    await rt.publish.checkDomains();

    const shown = rt.publish.binding(view.id);

    expect(Object.keys(shown).sort()).toEqual([
      'activeRunId', 'address', 'apexMail', 'attachState', 'automatic', 'check', 'createdAt', 'detachedAt', 'detection', 'dnsState', 'facts', 'host', 'hosts', 'id', 'kind',
      'lastChange', 'lastRunId', 'mailOnApex', 'name', 'ownership', 'ownershipInPlace', 'primary', 'projectId', 'records', 'refused', 'changes', 'targetId', 'tlsState', 'updatedAt', 'wwwMode', 'zone',
    ].sort());
    expect(Object.keys(shown.check).sort()).toEqual(['checkedAt', 'couldNotCheck', 'https', 'nextAt', 'records', 'throughNetwork', 'watchOver', 'watchingSince']);
    expect(shown.check).toMatchObject({ checkedAt: new Date(START).toISOString(), nextAt: new Date(START + MINUTE).toISOString(), couldNotCheck: false });
    expect(shown.check.records.map((record) => record.wanted)).toEqual(WANTED);
    // Not on Vercel DNS: the guide (M2-4). Its lines replace the old A and set the www CNAME.
    expect(shown.automatic).toBe(false);
    expect(shown.changes.map((change) => [change.action, change.type, change.name, change.value, change.current])).toEqual([
      ['replace', 'A', '@', '192.0.2.1', ['198.51.100.7']],
      ['replace', 'CNAME', 'www', 'abc.vercel-dns-017.com', ['198.51.100.7']],
    ]);
    expect(shown.refused).toBeNull();
    expect(JSON.stringify(shown)).not.toMatch(/secret|token/i);
  });

  it('shows a Unicode name, and the overview lists the active bindings of the project', async () => {
    const idn = 'xn--rvztr-wqa0gx3bwi.hu';
    checks.known(idn, idn);
    const view = await bound('árvíztűrő.hu');
    expect(view).toMatchObject({ host: idn, name: 'árvíztűrő.hu' });

    const overview = await rt.publish.overview(projectId);

    expect(overview.domains.map((binding) => binding.id)).toEqual([view.id]);
  });
});

// ------------------------------------------------------------ fix round 1 of Tasks 9 and 10

describe('connecting carries the address, and never moves the primary (Ruling 16)', () => {
  const OTHER = 'masik.hu';
  const OTHER_WWW = `www.${OTHER}`;

  it('a second domain connected with www as its address keeps the first one the primary; the plan and the run name the mode', async () => {
    const first = await connected();
    checks.known(OTHER, OTHER);
    const second = await bound(OTHER);
    expect(second.primary).toBe(false);

    const plan = await rt.publish.bindingPlan(second.id, 'connect', 'to_www', 'person');
    const redirect = plan.steps.find((step) => step.key === 'fake.domain_redirect')!;
    expect(redirect.input).toMatchObject({ redirects: [{ host: OTHER_WWW, to: null }, { host: OTHER, to: OTHER_WWW }] });
    const run = await runPlan(plan, {
      'fake.domain_add': [saved({ attached: [OTHER, OTHER_WWW], ownership: null })],
      'fake.domain_redirect': [saved({ redirects: [{ host: OTHER_WWW, to: null }, { host: OTHER, to: OTHER_WWW }] })],
      'fake.domain_records': [saved({ wanted: WANTED as unknown as Json, ownership: null })],
    });

    expect(run.state).toBe('succeeded');
    expect(rt.publish.binding(second.id)).toMatchObject({ primary: false, wwwMode: 'to_www', address: OTHER_WWW, attachState: 'attached' });
    expect(rt.publish.binding(first.id)).toMatchObject({ primary: true, wwwMode: 'to_apex' });
    // The run view names the mode the plan asked for, so Try Again asks it again.
    expect(rt.publish.run(run.id).subject).toEqual({ bindingId: second.id, action: 'connect', wwwMode: 'to_www' });
  });

  it('the mode is for an apex connect or redirect only', async () => {
    const shop = await bound(SHOP);
    expect(await refusalOf(rt.publish.bindingPlan(shop.id, 'connect', 'to_www', 'person'))).toMatchObject({ code: 'validation_error', message: m.srv_publish_domain_redirect_apex_only() });
    const apex = await connected();
    expect(await refusalOf(rt.publish.bindingPlan(apex.id, 'records', 'to_www', 'person'))).toMatchObject({ code: 'validation_error', message: m.srv_publish_invalid_parameter({ name: 'wwwMode' }) });
    // A redirect's run names its mode too; a records run names none.
    const redirect = await rt.publish.bindingPlan(apex.id, 'redirect', 'to_www', 'person');
    const run = await runPlan(redirect, { 'fake.domain_redirect': [saved({ redirects: [{ host: WWW, to: null }, { host: APEX, to: WWW }] })] });
    expect(rt.publish.run(run.id).subject).toEqual({ bindingId: apex.id, action: 'redirect', wwwMode: 'to_www' });
  });
});

describe('each record checked is said as the server judged it (Important 3)', () => {
  it('an old A beside the new one is wrong, naming the old value; a TXT that is not there is missing; right at the zone’s servers is propagating', async () => {
    const view = await connected({
      ...CONNECTED,
      'fake.domain_records': [saved({ wanted: WANTED as unknown as Json, ownership: OWNERSHIP as unknown as Json })],
    });
    checks.dnsBy = (input) => ({
      state: 'wrong',
      records: input.wanted.map((wanted) => wanted.type === 'TXT'
        ? { wanted, authoritative: ['vc-domain-verify=other.hu,9z'], public: [[], []], ok: false }
        : wanted.type === 'A'
          ? { wanted, authoritative: ['198.51.100.7', '192.0.2.1'], public: [['198.51.100.7'], ['198.51.100.7']], ok: false }
          : { wanted, authoritative: ['abc.vercel-dns-017.com'], public: [[], []], ok: false }),
    });
    await nextCheck(view.id);

    const records = rt.publish.binding(view.id).check.records;
    expect(records.map((record) => [record.wanted.type, record.state, record.unwanted])).toEqual([
      ['TXT', 'missing', []],
      ['A', 'wrong', ['198.51.100.7']],
      ['CNAME', 'propagating', []],
    ]);
  });
});

describe('what a failed domain change says keeps its details (Minor 4)', () => {
  it('lastChange carries the failed step’s params', async () => {
    const view = await connected();
    const records = await rt.publish.bindingPlan(view.id, 'records', undefined, 'person');
    await runPlan(records, { 'fake.dns_apply': [{ state: 'failed', error: { reason: 'plan_changed', params: { cause: 'zone_changed', name: 'www' } }, transient: false }] });
    expect(rt.publish.binding(view.id).lastChange).toEqual({ action: 'records', outcome: 'failed', reason: 'plan_changed', params: { cause: 'zone_changed', name: 'www' } });
  });
});

// ------------------------------------------------------------ the final review

describe('a Vercel DNS zone this account cannot change gets the guide (I2, Ruling 20a)', () => {
  const ON_VERCEL = { nameservers: ['ns1.vercel-dns.com', 'ns2.vercel-dns.com'], dnsHost: { name: 'Vercel', vercel: true } };

  it('a records plan blocked because the zone cannot be listed, or by a record Vercel made, turns the binding to the guide', async () => {
    const blockers: PlanNotice[] = [{ code: 'vercel_dns_zone_unlisted', params: { zone: APEX } }, { code: 'vercel_dns_system_record', params: { name: '@' } }];
    for (const blocker of blockers) {
      checks.known(APEX, APEX, ON_VERCEL);
      const view = await connected();
      expect(view.automatic).toBe(true);
      dnsBlockers = { records: [blocker] };
      const before = changes().length;

      const plan = await rt.publish.bindingPlan(view.id, 'records', undefined, 'person');

      expect(plan.blockers).toEqual([blocker]);
      const after = rt.publish.binding(view.id);
      // The guide shows each record, to set where the zone is managed.
      expect(after.automatic).toBe(false);
      expect(after.changes.map((change) => [change.action, change.type, change.name])).toEqual([['replace', 'A', '@'], ['replace', 'CNAME', 'www']]);
      expect(changes()).toHaveLength(before + 1);
      // Disconnected, so the next round binds the domain again.
      const disconnect = await rt.publish.bindingPlan(view.id, 'disconnect', undefined, 'person');
      dnsBlockers = {};
      await runPlan(disconnect, { 'fake.domain_detach': [saved({ detached: [WWW, APEX] })] });
    }
  });

  it('Check Again clears the mark, so one odd answer does not make a zone manual for good; a zone that really cannot be listed is marked again by the next records plan (Ruling 25)', async () => {
    checks.known(APEX, APEX, ON_VERCEL);
    const view = await connected();
    dnsBlockers = { records: [{ code: 'vercel_dns_zone_unlisted', params: { zone: APEX } }] };
    await rt.publish.bindingPlan(view.id, 'records', undefined, 'person');
    expect(rt.publish.binding(view.id).automatic).toBe(false);
    const before = changes().length;

    rt.publish.checkBinding(view.id, 'person');
    await rt.publish.idle();

    expect(rt.publish.binding(view.id).automatic).toBe(true);
    // The page is told: what it shows of the domain changed.
    expect(changes().length).toBeGreaterThan(before);
    // Asked again, the zone still cannot be listed: it is manual again.
    await rt.publish.bindingPlan(view.id, 'records', undefined, 'person');
    expect(rt.publish.binding(view.id).automatic).toBe(false);
  });

  it('Check Again on a binding with nothing marked changes nothing about it', async () => {
    checks.known(APEX, APEX, ON_VERCEL);
    const view = await connected();
    expect(view.automatic).toBe(true);

    rt.publish.checkBinding(view.id, 'person');
    await rt.publish.idle();

    expect(rt.publish.binding(view.id).automatic).toBe(true);
  });

  it('a records plan that could not ask Vercel for a passing reason leaves the binding on its records plan', async () => {
    checks.known(APEX, APEX, ON_VERCEL);
    const view = await connected();
    dnsBlockers = { records: [{ code: 'provider_check_failed', params: { provider: 'vercel', reason: 'network' } }] };

    await rt.publish.bindingPlan(view.id, 'records', undefined, 'person');

    expect(rt.publish.binding(view.id).automatic).toBe(true);
  });
});

describe('mail delivered to the apex keeps the apex as it is (I3, Ruling 20b, acceptance 9)', () => {
  /** A cPanel-style zone: `pelda.hu MX 0 pelda.hu`; mail follows the apex's A record. */
  const CPANEL_EMAIL: DomainFacts['email'] = { mx: [APEX], spf: 'v=spf1 +a +mx ~all', dmarc: null, mxToApex: [APEX] };

  it('connected with the apex as its address: the guide has no apex step and stops on the mail', async () => {
    checks.known(APEX, APEX, { email: CPANEL_EMAIL });

    const view = await connected();

    expect(view).toMatchObject({ mailOnApex: true, wwwMode: 'to_apex', refused: { type: 'A', name: '@', reason: 'mail_on_apex' }, changes: [] });
  });

  it('with www as the address the apex is left as it is: only www is set, checked, and asked over HTTPS', async () => {
    checks.known(APEX, APEX, { email: CPANEL_EMAIL });
    const binding = await bound();
    const plan = await rt.publish.bindingPlan(binding.id, 'connect', 'to_www', 'person');
    await runPlan(plan, { ...CONNECTED, 'fake.domain_redirect': [saved({ redirects: [{ host: WWW, to: null }, { host: APEX, to: WWW }] })] });

    const view = rt.publish.binding(binding.id);
    expect(view).toMatchObject({ mailOnApex: true, wwwMode: 'to_www', address: WWW, refused: null });
    expect(view.records).toEqual([WANTED[1]]);
    expect(view.changes.map((change) => [change.action, change.type, change.name])).toEqual([['replace', 'CNAME', 'www']]);

    checks.dnsBy = (input) => dnsAnswer(input.wanted, 'ok');
    checks.httpsBy = () => ({ state: 'ok', status: 200 });
    await rt.publish.checkDomains();
    expect(checks.asked.dns.at(-1)?.wanted).toEqual([WANTED[1]]);
    expect(checks.asked.https.map((asked) => asked.host)).toEqual([WWW]);
    expect(rt.publish.binding(binding.id)).toMatchObject({ dnsState: 'ok', tlsState: 'ok' });
  });

  it('says whether the apex stays with the current host (R24): only with www as the address, and only for mail that goes through the apex', async () => {
    checks.known(APEX, APEX, { email: CPANEL_EMAIL });
    const binding = await bound();
    expect(binding.apexMail).toBeNull();
    await runPlan(await rt.publish.bindingPlan(binding.id, 'connect', undefined, 'person'), CONNECTED);
    // The apex is the address: the guide stops, and nothing is "kept" by any plan.
    expect(rt.publish.binding(binding.id)).toMatchObject({ mailOnApex: true, wwwMode: 'to_apex', apexMail: null });
    await runPlan(await rt.publish.bindingPlan(binding.id, 'redirect', 'to_www', 'person'), { 'fake.domain_redirect': [saved({ redirects: [{ host: WWW, to: null }, { host: APEX, to: WWW }] })] });
    expect(rt.publish.binding(binding.id)).toMatchObject({ mailOnApex: true, wwwMode: 'to_www', apexMail: 'kept' });
  });

  it('mail delivered to the www host stops the guide too, whichever address: nothing is set at a name the mail goes through (Ruling 25)', async () => {
    checks.known(APEX, APEX, { email: { mx: [WWW], spf: null, dmarc: null, mxToApex: [], mxVia: { www: [WWW] } } });

    const view = await connected();

    expect(view).toMatchObject({ mailOnApex: false, apexMail: null, changes: [], refused: { type: 'CNAME', name: 'www', reason: 'mail_on_apex', host: WWW } });
    expect(view.refused).not.toHaveProperty('alias');
  });

  it('mail delivered to a CNAME of the apex names that alias in the refusal', async () => {
    checks.known(APEX, APEX, { email: { mx: [`mail.${APEX}`], spf: null, dmarc: null, mxToApex: [`mail.${APEX}`] } });

    const view = await connected();

    expect(view).toMatchObject({ mailOnApex: true, refused: { type: 'A', name: '@', reason: 'mail_on_apex', alias: `mail.${APEX}` } });
  });

  it('an apex that already answers with Vercel’s value cannot keep the email working: it says the mail already goes to Vercel (Ruling 25)', async () => {
    checks.known(APEX, APEX, { email: CPANEL_EMAIL, web: { a: ['192.0.2.1'], aaaa: [], cname: null, www: { a: [], cname: null } } });
    const binding = await bound();
    await runPlan(await rt.publish.bindingPlan(binding.id, 'connect', 'to_www', 'person'), { ...CONNECTED, 'fake.domain_redirect': [saved({ redirects: [{ host: WWW, to: null }, { host: APEX, to: WWW }] })] });

    expect(rt.publish.binding(binding.id)).toMatchObject({ mailOnApex: true, wwwMode: 'to_www', apexMail: 'at_vercel' });
    // The same mail on an apex that is somewhere else keeps its words.
    checks.known(APEX, APEX, { email: CPANEL_EMAIL });
    rt.publish.checkBinding(binding.id, 'person');
    await rt.publish.idle();
    expect(rt.publish.binding(binding.id).apexMail).toBe('kept');
  });

  it('a normal MX, to a mail host, changes nothing', async () => {
    const view = await connected();

    expect(view).toMatchObject({ mailOnApex: false, apexMail: null, refused: null });
    expect(view.changes.map((change) => change.name)).toEqual(['@', 'www']);
  });
});

describe('a domain another account has keeps its words once the ownership TXT is set (I4, Ruling 20c)', () => {
  const OTHER_ACCOUNT: Record<string, ScriptEntry[]> = {
    'fake.domain_add': [saved({ attached: [], ownership: OWNERSHIP })],
    'fake.domain_redirect': [saved({ redirects: [{ host: APEX, to: null }, { host: WWW, to: APEX }] })],
    'fake.domain_records': [saved({ wanted: [], ownership: OWNERSHIP })],
  };

  it('the TXT in place is a state of its own (connect again), and the watch goes on; the second connect starts the checks afresh', async () => {
    const view = await connected(OTHER_ACCOUNT);
    expect(view).toMatchObject({ attachState: 'not_attached', ownershipInPlace: false });
    checks.dnsBy = (input) => dnsAnswer(input.wanted, 'ok');

    await nextCheck(view.id);

    expect(rt.publish.binding(view.id)).toMatchObject({ attachState: 'not_attached', dnsState: 'ok', ownershipInPlace: true, check: { watchOver: false } });
    // Not done: the watch does not stop at the TXT.
    expect(bindingRow(view.id).nextCheckAt).not.toBeNull();

    // Connected again from the right account: attached, with the records Vercel names now.
    const again = await rt.publish.bindingPlan(view.id, 'connect', undefined, 'person');
    await runPlan(again, CONNECTED);

    // The probe of the review: DNS "ok" and the TXT's check must not carry over to the new records.
    const after = rt.publish.binding(view.id);
    expect(after).toMatchObject({ attachState: 'attached', ownership: null, dnsState: 'unknown', tlsState: 'unknown', ownershipInPlace: false });
    expect(after.records).toEqual(WANTED);
    expect(after.check.records).toEqual([]);
    expect(after.check.https).toEqual([]);
  });

  it('says the watch is over only once 48 hours have passed, not when there is nothing to check', async () => {
    // A connect whose records step said nothing leaves nothing to check: no watch, and no "two days".
    const binding = await bound();
    const plan = await rt.publish.bindingPlan(binding.id, 'connect', undefined, 'person');
    await runPlan(plan, { ...CONNECTED, 'fake.domain_records': [{ state: 'failed', error: { reason: 'unknown' }, transient: false }] });
    expect(rt.publish.binding(binding.id)).toMatchObject({ attachState: 'attached', check: { nextAt: null, watchOver: false } });

    const view = rt.publish.binding(binding.id);
    store().updateBinding(view.id, { wanted: WANTED, watchingSince: new Date(clock).toISOString(), nextCheckAt: new Date(clock).toISOString() });
    checks.dnsBy = (input) => dnsAnswer(input.wanted, 'missing');
    await nextCheck(view.id);
    expect(rt.publish.binding(view.id).check.watchOver).toBe(false);
    while (bindingRow(view.id).nextCheckAt !== null) await nextCheck(view.id);
    expect(rt.publish.binding(view.id).check).toMatchObject({ nextAt: null, watchOver: true });
  });
});

describe('the address follows what was typed (m1)', () => {
  it('pelda.hu is the address of a binding typed without www, www.pelda.hu of one typed with it; a subdomain has none', async () => {
    expect((await bound(APEX)).wwwMode).toBe('to_apex');
    rt.publish.store.updateBinding(store().bindingByHost(APEX)!.id, { detachedAt: new Date(clock).toISOString(), primary: false });
    expect(await bound('www.pelda.hu')).toMatchObject({ wwwMode: 'to_www', address: WWW });
    expect(await bound(SHOP)).toMatchObject({ wwwMode: 'none', address: SHOP });
  });
});

describe('the other value sets Vercel ranks reach the check (m2)', () => {
  it('a connect keeps them on the binding for the check, and the guide still asks rank 1', async () => {
    const ranked: WantedRecord[] = [{ ...WANTED[0]!, accepted: [['76.76.21.21']] }, { ...WANTED[1]!, accepted: [['cname.vercel-dns.com']] }];
    const view = await connected({ ...CONNECTED, 'fake.domain_records': [saved({ wanted: ranked as unknown as Json, ownership: null })] });

    expect(bindingRow(view.id).wanted).toEqual(ranked);
    expect(view.changes.map((change) => change.value)).toEqual(['192.0.2.1', 'abc.vercel-dns-017.com']);
    await rt.publish.checkDomains();
    expect(checks.asked.dns.at(-1)?.wanted).toEqual(ranked);
  });
});

describe('a domain plan publishes nothing, so it needs no git (m3)', () => {
  it('Disconnect, and a connect, are planned from the target’s analysed commit when the repository has moved', async () => {
    const view = await connected();
    rmSync(repo, { recursive: true, force: true });

    const connect = await rt.publish.bindingPlan(view.id, 'connect', undefined, 'person');
    expect(connect).toMatchObject({ kind: 'dns', blockers: [], sourceRevision: { sha: 'a'.repeat(40) } });
    // A new plan of the binding replaces the one still waiting (Ruling 10): Disconnect last, and it runs.
    const disconnect = await rt.publish.bindingPlan(view.id, 'disconnect', undefined, 'person');
    expect(disconnect).toMatchObject({ kind: 'dns', blockers: [], sourceRevision: { sha: 'a'.repeat(40) } });
    const run = await runPlan(disconnect, { 'fake.domain_detach': [saved({ detached: [WWW, APEX] })] });
    expect(run.state).toBe('succeeded');
  });
});

describe('the watch after it worked, and a lookup that fails later (m4, m8)', () => {
  it('a working domain is checked again once a day; a break it finds starts the watch over (m8)', async () => {
    const view = await connected();
    checks.dnsBy = (input) => dnsAnswer(input.wanted, 'ok');
    checks.httpsBy = () => ({ state: 'ok', status: 200 });
    await nextCheck(view.id);
    expect(rt.publish.binding(view.id)).toMatchObject({ dnsState: 'ok', tlsState: 'ok', check: { watchOver: false } });
    const worked = clock;
    expect(bindingRow(view.id).nextCheckAt).toBe(new Date(worked + 24 * HOUR).toISOString());

    // Still working a day later: the next look is a day after that.
    await nextCheck(view.id);
    expect(clock).toBe(worked + 24 * HOUR);
    expect(bindingRow(view.id).nextCheckAt).toBe(new Date(clock + 24 * HOUR).toISOString());

    // A record changed at the DNS host: it shows, and the watch starts over at its fast pace.
    checks.dnsBy = (input) => dnsAnswer(input.wanted, 'wrong');
    await nextCheck(view.id);
    expect(rt.publish.binding(view.id)).toMatchObject({ dnsState: 'wrong' });
    expect(bindingRow(view.id)).toMatchObject({ watchingSince: new Date(clock).toISOString(), nextCheckAt: new Date(clock + MINUTE).toISOString() });
  });

  it('Check Again lets go of a name it cannot find only before its facts are in; later it could not check (m4)', async () => {
    const view = await connected({
      'fake.domain_add': [saved({ attached: [], ownership: OWNERSHIP })],
      'fake.domain_redirect': [saved({ redirects: [{ host: APEX, to: null }, { host: WWW, to: APEX }] })],
      'fake.domain_records': [saved({ wanted: [], ownership: OWNERSHIP })],
    });
    expect(view).toMatchObject({ attachState: 'not_attached', ownership: OWNERSHIP });
    // A registrar's hiccup: NXDOMAIN for a moment while the ownership TXT is awaited.
    checks.facts.set(APEX, new DomainError('validation_error', m.srv_publish_domain_not_found({ domain: APEX }), { reason: 'domain_not_found', host: APEX }));

    rt.publish.checkBinding(view.id, 'person');
    await rt.publish.idle();

    const after = rt.publish.binding(view.id);
    expect(after.detachedAt).toBeNull();
    expect(after).toMatchObject({ detection: 'could_not_check', ownership: OWNERSHIP, check: { couldNotCheck: true } });
    expect(after.facts).not.toBeNull();
  });
});

describe('a check through the network’s own resolver says so (m5)', () => {
  it('its states count, the page is told it was checked through the network, and the next check that reaches the servers clears it', async () => {
    const view = await connected();
    checks.dnsBy = (input) => ({ ...dnsAnswer(input.wanted, 'missing'), through: 'system' });
    const before = changes().length;

    await nextCheck(view.id);

    expect(rt.publish.binding(view.id)).toMatchObject({ dnsState: 'missing', check: { couldNotCheck: false, throughNetwork: true } });
    expect(changes().length).toBeGreaterThan(before);
    checks.dnsBy = (input) => dnsAnswer(input.wanted, 'missing');
    await nextCheck(view.id);
    expect(rt.publish.binding(view.id).check.throughNetwork).toBe(false);
  });

  it('records the detection read through the network’s resolver are said to be, and a detection that reaches the zone’s servers clears it; the facts do not keep the mark', async () => {
    checks.known(APEX, APEX, { through: 'system' });

    const view = await bound();

    expect(view).toMatchObject({ detection: 'done', check: { throughNetwork: true } });
    expect(view.facts).not.toBeNull();
    expect(view.facts).not.toHaveProperty('through');

    checks.known(APEX, APEX);
    rt.publish.checkBinding(view.id, 'person');
    await rt.publish.idle();
    expect(rt.publish.binding(view.id).check.throughNetwork).toBe(false);
  });
});
