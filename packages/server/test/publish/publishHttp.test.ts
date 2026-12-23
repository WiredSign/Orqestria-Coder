/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted field by field */
/**
 * Publish over the local API (publish/http.ts, publish/service.ts): the routes check the token, the
 * Origin and their parameters, the wizard runs one question at a time on the server, values never
 * come back, a run needs an Idempotency-Key, and a run a stopped process left is picked up at the
 * next start. Hosts are FakeAdapter and the fake `vercel` CLI: nothing reaches the network, and the
 * runtime's home is a scratch folder.
 */
import { cpSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { m } from '@orqestria/i18n';
import { groupAlive } from '@orqestria/providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadOrCreateToken } from '../../src/auth.ts';
import { DomainError } from '../../src/errors.ts';
import { ScriptedBackend } from '../../src/execution/backend.ts';
import { git } from '../../src/git.ts';
import { createHttpServer } from '../../src/http.ts';
import { checkAnswer } from '../../src/publish/service/drafts.ts';
import { PublishTools } from '../../src/publish/tools.ts';
import type { StepOutcome } from '../../src/publish/adapters/contract.ts';
import { defaultDnsDeps, defaultTlsDeps } from '../../src/publish/domains/checks.ts';
import { defaultDetectDeps, type DomainFacts } from '../../src/publish/domains/detect.ts';
import type { DomainChecks } from '../../src/publish/service/domains.ts';
import type { DeploymentTarget, Json } from '../../src/publish/types.ts';
import type { Question } from '../../src/publish/wizard.ts';
import type { Runtime } from '../../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../helpers.ts';
import { FakeAdapter, type ScriptEntry } from './fakeAdapter.ts';
import { FAKE_CLI, FakeCliKit, type FakeRule, fixture, liveFakeLogins, until } from './fakeCli.ts';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/publish/projects');
const VERSION_OK: FakeRule = { argv: ['--version'], stdout: fixture('version-ok.stdout.txt') };
const SIGNED_OUT: FakeRule = { argv: ['whoami'], stdout: fixture('whoami-json-loggedout.stdout.txt'), exitCode: 1 };
const LOGOUT: FakeRule = { argv: ['logout'], stderr: fixture('logout-ok.stderr.txt') };
const LOGIN_WAITING: FakeRule = { argv: ['login'], stderr: fixture('login-device-flow-pending.stderr.txt'), hang: true };
const LOCAL_STRIPE = 'sk_test_local_4f9c1e7a2b8d';
const SECRET = 'sk_live_given_9a8b7c6d5e4f';
const ok: StepOutcome = { state: 'succeeded' };
const released: StepOutcome = { state: 'succeeded', release: { providerReleaseId: 'dpl_1', url: 'https://shop.vercel.app' } };
const EXPLANATION = 'The build probably failed because a script is missing.';

/** The zones of the names the domain tests bind: no DNS, RDAP or web server is asked (the checks are injected). */
const ZONES: Record<string, { zone: string; kind: 'apex' | 'subdomain' }> = {
  'pelda.hu': { zone: 'pelda.hu', kind: 'apex' }, 'shop.pelda.hu': { zone: 'pelda.hu', kind: 'subdomain' },
};
function factsFor(host: string): DomainFacts {
  const found = ZONES[host];
  if (!found) throw new Error(`no zone for ${host} in this test`);
  return {
    host, zone: found.zone, kind: found.kind, nameservers: ['ns1.example-dns.net'], dnsHost: { name: null, vercel: false },
    registrar: { name: null, expiresAt: null, source: null }, web: { a: [], aaaa: [], cname: null, ...(found.kind === 'apex' ? { www: { a: [], cname: null } } : {}) },
    email: { mx: [], spf: null, dmarc: null },
  };
}
const domainChecks: DomainChecks = {
  zoneOf: async (host) => ZONES[host] ?? null,
  detect: async (host) => factsFor(host),
  dns: async (input) => ({ state: 'missing', records: input.wanted.map((wanted) => ({ wanted, authoritative: [], public: [[], []], ok: false })) }),
  https: async () => ({ state: 'pending', code: 'no_certificate' }),
};

/** The answers a person gives on the way through, by question. */
const ANSWERS: Record<string, unknown> = {
  'project.summary': true, 'hosting.has': 'no', 'hosting.recommend': 'vercel', 'connect.login': 'use_this',
  'connect.project': 'Shop', 'domain.choice': 'test_address', 'review.values': true,
};

let dir: string;
let kit: FakeCliKit;
let fake: FakeAdapter;
let rt: Runtime;
let server: Server;
let base: string;
let token: string;
let repo: string;
let projectId: string;
let closed: boolean;
/** While set, the analysis agent pass waits for it (the analysis is then still running). */
let analysisGate: Promise<void> | null;
/** The gates set so far, released when the runtime stops so no analysis is left waiting. */
const gates: Array<() => void> = [];
const prompts: string[] = [];
/** What the analysis's agent pass answers. */
let agentAnswer: string;
/** The analysis agent pass's prompt opens with this. */
const ANALYSIS_PROMPT = 'about to be published to a web host';

function backend(): ScriptedBackend {
  return new ScriptedBackend({
    script: async (request) => {
      prompts.push(request.prompt);
      if (request.prompt.includes('Reason code:')) return { answer: EXPLANATION };
      if (analysisGate) await analysisGate;
      return { answer: agentAnswer };
    },
  });
}

async function startRuntime(adapter: FakeAdapter): Promise<void> {
  const tools = new PublishTools({ toolsDir: join(dir, 'publish-tools'), cliDir: join(dir, 'publish-cli'), binaries: { vercel: FAKE_CLI }, env: kit.env() });
  rt = makeRuntime(dir, {}, { backend: backend(), publishTools: tools, publishAdapters: { vercel: adapter }, publishDomainChecks: domainChecks });
  closed = false;
  token = loadOrCreateToken(rt.config.tokenPath);
  server = createHttpServer(rt, { token, allowedOrigins: ['http://localhost:5178'] });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function stopRuntime(): Promise<void> {
  if (closed) return;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rt.close();
  closed = true;
  // The sign-ins' CLIs are gone before the test's folder is (Ruling 117).
  await rt.publish.logins.close();
  // An analysis still exporting finishes its folder before the test's folder goes.
  for (const release of gates.splice(0)) release();
  analysisGate = null;
  await rt.publish.idle();
}

async function commit(cwd: string, message: string): Promise<void> {
  await git(cwd, ['add', '-A']);
  await git(cwd, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
}

beforeEach(async () => {
  dir = scratchDir();
  kit = new FakeCliKit(dir, [VERSION_OK, SIGNED_OUT, LOGOUT, LOGIN_WAITING]);
  fake = new FakeAdapter('vercel');
  fake.script = { 'fake.preflight': [ok], 'fake.build': [ok], 'fake.release': [released], 'fake.verify': [ok] };
  analysisGate = null;
  prompts.length = 0;
  agentAnswer = 'Nothing to add.';
  await startRuntime(fake);

  // A static Vite site with one value of the person's and two Orqestria makes (D35).
  repo = await makeRepo(dir);
  cpSync(join(FIXTURES, 'static-vite'), repo, { recursive: true });
  writeFileSync(join(repo, '.env.example'), 'STRIPE_KEY=\nSESSION_SECRET=\nNEXTAUTH_SECRET=\n');
  writeFileSync(join(repo, '.gitignore'), '.env\n');
  await commit(repo, 'the site');
  writeFileSync(join(repo, '.env'), `STRIPE_KEY=${LOCAL_STRIPE}\nSESSION_SECRET=local-session-value\nOTHER=x\n`);
  projectId = (await rt.projects.register({ repoPath: repo }, 't')).id;
});

afterEach(async () => {
  await stopRuntime();
  expect(liveFakeLogins([dir])).toEqual([]);
  cleanup(dir);
});

const auth = (extra: Record<string, string> = {}) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extra });
const get = (path: string) => fetch(`${base}${path}`, { headers: auth() });
const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method, headers: auth(headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const post = (path: string, body?: unknown, headers: Record<string, string> = {}) => send('POST', path, body, headers);

const overviewPath = () => `/api/projects/${projectId}/publish`;
const draftPath = (env: string, suffix = '') => `/api/projects/${projectId}/publish/drafts/${env}${suffix}`;

async function draft(env = 'live'): Promise<any> {
  const res = await get(draftPath(env));
  expect(res.status, await res.clone().text()).toBe(200);
  return res.json();
}

/** The draft once its analysis is done. */
async function settledDraft(env = 'live'): Promise<any> {
  let view: any;
  await until(async () => {
    view = await draft(env);
    return view.question.id !== 'project.analyzing';
  }, 'the analysis', 20_000);
  return view;
}

/** Answers the question on screen, which must be `questionId`. */
async function reply(env: string, questionId: string, value: unknown): Promise<any> {
  const view = await settledDraft(env);
  expect(view.question.id).toBe(questionId);
  const res = await post(draftPath(env, '/answers'), { questionId, value, version: view.version });
  expect(res.status, await res.clone().text()).toBe(200);
  return res.json();
}

/** The answer to the question on screen, refused: its status and error. */
async function refused(env: string, questionId: string, value: unknown): Promise<{ status: number; error: any }> {
  const view = await settledDraft(env);
  const res = await post(draftPath(env, '/answers'), { questionId, value, version: view.version });
  return { status: res.status, error: ((await res.json()) as any).error };
}

/**
 * Goes through the wizard with the usual answers until `stop` is on screen. On the way past the
 * values screen the person gives STRIPE_KEY (a required value: without it the values screen stays
 * open, Ruling 94).
 */
async function walk(env: string, stop: string): Promise<any> {
  for (let step = 0; step < 20; step += 1) {
    const view = await settledDraft(env);
    if (view.question.id === stop) return view;
    const value = ANSWERS[view.question.id];
    if (value === undefined) throw new Error(`no answer for ${view.question.id} on the way to ${stop}`);
    if (view.question.id === 'review.values') {
      expect((await post(draftPath(env, '/secrets'), { name: 'STRIPE_KEY', value: SECRET })).status).toBe(200);
    }
    await reply(env, view.question.id, value);
  }
  throw new Error(`never reached ${stop}`);
}

/** The approval of the plan on screen, with the hash the screen showed (Ruling 74). */
async function approve(env = 'live'): Promise<any> {
  const view = await settledDraft(env);
  expect(view.question.id).toBe('review.plan');
  return reply(env, 'review.plan', { approve: true, planHash: view.question.params.planHash });
}

async function json(res: Response): Promise<any> {
  return res.json();
}

async function runState(runId: string): Promise<string> {
  return (await json(await get(`/api/publish/runs/${runId}`))).state;
}

async function untilRun(runId: string, state: string): Promise<void> {
  await until(async () => (await runState(runId)) === state, `run ${runId} to be ${state}`, 20_000);
}

async function overviewTarget(environment: string): Promise<any> {
  return (await json(await get(overviewPath()))).targets.find((target: any) => target.environment === environment);
}

function count(table: string): number {
  return (rt.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

function accountRefOf(environment: string): unknown {
  const row = rt.db.prepare("SELECT account_ref FROM deployment_targets WHERE project_id = ? AND environment = ? AND state != 'archived'")
    .get(projectId, environment) as { account_ref: string };
  return JSON.parse(row.account_ref);
}

function secretRefsOf(environment: string): Record<string, string> {
  const row = rt.db.prepare("SELECT secret_refs FROM deployment_targets WHERE project_id = ? AND environment = ? AND state != 'archived'")
    .get(projectId, environment) as { secret_refs: string };
  return JSON.parse(row.secret_refs) as Record<string, string>;
}

/** Holds the analysis's agent pass until `resolve`, so the analysis is still running meanwhile. */
function holdAnalysis(): { resolve: () => void } {
  let resolve!: () => void;
  analysisGate = new Promise<void>((done) => {
    resolve = done;
  });
  gates.push(resolve);
  return { resolve };
}

describe('the overview', () => {
  it('the overview of a project without setup is empty', async () => {
    const res = await get(overviewPath());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ projectId, targets: [], domains: [] });
  });

  it('keeps its folders under the data folder, owner-only', () => {
    for (const name of ['tools', 'cli', 'work', 'logs']) {
      expect(statSync(join(rt.config.home, 'publish', name)).mode & 0o777, name).toBe(0o700);
    }
  });

  it('a project that does not exist is not found', async () => {
    const res = await get('/api/projects/00000000-0000-4000-8000-000000000000/publish');

    expect(res.status).toBe(404);
  });
});

describe('access', () => {
  const answer = () => ({ questionId: 'project.summary', value: true, version: 1 });

  it('a request without the token is refused', async () => {
    const res = await fetch(`${base}${draftPath('live', '/answers')}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(answer()) });

    expect(res.status).toBe(401);
    expect((await json(await get(overviewPath()))).targets).toEqual([]);
  });

  it('a foreign Origin is refused', async () => {
    const res = await post(draftPath('live', '/answers'), answer(), { Origin: 'https://evil.example' });

    expect(res.status).toBe(403);
    expect((await json(await get(overviewPath()))).targets).toEqual([]);
  });
});

describe('route parameters', () => {
  it('are checked before anything runs', async () => {
    const run = '00000000-0000-4000-8000-000000000000';
    const calls: Array<[string, string]> = [
      ['GET', draftPath('staging')],
      ['GET', `${draftPath('live')}?component=Not_A_Slug`],
      ['GET', `${draftPath('live')}?component=${'a'.repeat(41)}`],
      ['POST', '/api/publish/tools/doctl/install'],
      ['GET', '/api/publish/runs/not.an.id'],
      ['GET', `/api/publish/plans/${'x'.repeat(65)}`],
      ['POST', `/api/publish/runs/${run}/steps/bad%20key/explain`],
      ['GET', '/api/projects/not.a.project/publish'],
    ];
    for (const [method, path] of calls) {
      const res = await send(method, path, method === 'POST' ? {} : undefined);
      expect(res.status, `${method} ${path}`).toBe(400);
      expect(((await res.json()) as any).error.code, `${method} ${path}`).toBe('validation_error');
    }
    expect((await json(await get(overviewPath()))).targets).toEqual([]);
  });

  it('an id that is well formed but unknown is not found', async () => {
    const unknown = '00000000-0000-4000-8000-000000000000';
    for (const path of [`/api/publish/runs/${unknown}`, `/api/publish/plans/${unknown}`, `/api/publish/logins/${unknown}`]) {
      const res = await get(path);
      expect(res.status, path).toBe(404);
    }
  });
});

describe('the wizard', { timeout: 30_000 }, () => {
  it('starts the analysis when it is opened, and moves on when it is done', async () => {
    const first = await draft();
    expect(first).toMatchObject({ environment: 'live', component: 'app', canGoBack: false, answer: null, runId: null });
    expect(['project.analyzing', 'project.summary']).toContain(first.question.id);

    const view = await settledDraft();
    expect(view.question).toMatchObject({ id: 'project.summary', phase: 'project', kind: 'info' });
    const target = await overviewTarget('live');
    expect(target).toMatchObject({ environment: 'live', component: 'app', state: 'needs_input', account: null, activeRun: null, lastRun: null, liveRelease: null, rules: [] });
    const events = (await json(await get(`/api/events?projectId=${projectId}`))) as any[];
    expect(events.filter((event) => event.type === 'publish.analysis_finished').map((event) => event.payload)).toEqual([
      { targetId: target.id, analysisId: expect.any(String), state: 'done' },
    ]);
  });

  it('refuses answers that do not fit the question', async () => {
    const invalid = { status: 400, error: expect.objectContaining({ code: 'validation_error', message: m.srv_publish_answer_invalid() }) };

    expect(await refused('live', 'project.summary', 'yes')).toEqual(invalid);
    await reply('live', 'project.summary', true);
    expect(await refused('live', 'hosting.has', 'maybe')).toEqual(invalid);
    expect(await refused('live', 'hosting.has', ['no'])).toEqual(invalid);
    await reply('live', 'hosting.has', 'no');
    // App Platform is listed, but not offered in this release.
    expect(await refused('live', 'hosting.recommend', 'do_app')).toEqual(invalid);
    await reply('live', 'hosting.recommend', 'vercel');
    expect(await refused('live', 'connect.login', 'someone_else')).toEqual(invalid);
    await reply('live', 'connect.login', 'use_this');
    for (const value of ['   ', 'x'.repeat(101), 5, null]) expect(await refused('live', 'connect.project', value), JSON.stringify(value)).toEqual(invalid);
    const named = await reply('live', 'connect.project', '  Shop  ');
    expect(named.question.id).toBe('domain.choice');
    // An existing domain is offered on Live (M2-1); a new one is not yet.
    expect(await refused('live', 'domain.choice', 'new_domain')).toEqual(invalid);
    await reply('live', 'domain.choice', 'test_address');
    expect(await refused('live', 'review.values', false)).toEqual(invalid);
    expect((await post(draftPath('live', '/secrets'), { name: 'STRIPE_KEY', value: SECRET })).status).toBe(200);
    await reply('live', 'review.values', true);
    expect(await refused('live', 'review.plan', 'yes')).toEqual(invalid);
    expect(await refused('live', 'review.plan', false)).toEqual(invalid);
    // The approval carries the hash of the plan on screen, and nothing else.
    expect(await refused('live', 'review.plan', true)).toEqual(invalid);
    expect(await refused('live', 'review.plan', { approve: true })).toEqual(invalid);
    expect(await refused('live', 'review.plan', { approve: true, planHash: 'not-a-hash' })).toEqual(invalid);
    expect(await refused('live', 'review.plan', { approve: true, planHash: 'a'.repeat(64), extra: 1 })).toEqual(invalid);

    // The text answer was stored trimmed.
    let view = await settledDraft();
    for (let back = 0; back < 3 && view.question.id !== 'connect.project'; back += 1) {
      view = await json(await post(draftPath('live', '/back'), { version: view.version }));
    }
    expect(view).toMatchObject({ question: { id: 'connect.project' }, answer: 'Shop' });
  });

  it('refuses an answer to another question than the one on screen, and a stale version', async () => {
    const view = await settledDraft();

    const other = await post(draftPath('live', '/answers'), { questionId: 'hosting.has', value: 'no', version: view.version });
    expect(other.status).toBe(409);
    expect(((await other.json()) as any).error).toMatchObject({ code: 'version_conflict', message: m.srv_publish_question_changed() });

    const stale = await post(draftPath('live', '/answers'), { questionId: 'project.summary', value: true, version: view.version + 5 });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as any).error).toMatchObject({ code: 'version_conflict', message: m.srv_publish_draft_changed() });
  });

  it('shows the kept answer on Back, and Back stops at the first question', async () => {
    await reply('live', 'project.summary', true);
    const after = await reply('live', 'hosting.has', 'no');
    expect(after).toMatchObject({ question: { id: 'hosting.recommend' }, answer: null, canGoBack: true });

    const back = await json(await post(draftPath('live', '/back'), { version: after.version }));
    expect(back).toMatchObject({ question: { id: 'hosting.has' }, answer: 'no', canGoBack: true });
    const first = await json(await post(draftPath('live', '/back'), { version: back.version }));
    expect(first).toMatchObject({ question: { id: 'project.summary' }, answer: true, canGoBack: false });

    const staleBack = await post(draftPath('live', '/back'), { version: after.version });
    expect(staleBack.status).toBe(409);
  });

  it('analyses the package the person chose again, with Back hidden while it runs', async () => {
    // A monorepo with two packages: the person picks one, and the analysis runs again for it.
    cpSync(join(FIXTURES, 'pnpm-monorepo'), repo, { recursive: true });
    await commit(repo, 'the monorepo');
    const view = await settledDraft();
    expect(view.question).toMatchObject({
      id: 'project.component', kind: 'pick', options: [{ value: 'apps/api', about: { code: 'server' } }, { value: 'apps/web', about: { code: 'web_app' } }],
    });

    const gate = holdAnalysis();
    const picked = await post(draftPath('live', '/answers'), { questionId: 'project.component', value: 'apps/web', version: view.version });
    expect(picked.status).toBe(200);
    const waiting = await draft();
    expect(waiting).toMatchObject({ question: { id: 'project.analyzing' }, canGoBack: false });
    expect((await overviewTarget('live')).state).toBe('analyzing');

    gate.resolve();
    analysisGate = null;
    const summary = await settledDraft();
    expect(summary).toMatchObject({ question: { id: 'project.summary' }, canGoBack: true });
    const target = rt.db.prepare("SELECT analysis_id FROM deployment_targets WHERE project_id = ? AND environment = 'live'").get(projectId) as { analysis_id: string };
    const analysis = await json(await get(`/api/projects/${projectId}/publish/analysis/${target.analysis_id}`));
    expect(analysis).toMatchObject({ state: 'done', result: { root: { value: 'apps/web', source: 'user' } } });
  });

  it('a monorepo analysis made before packages were told apart is made again, so the parts can be named', async () => {
    cpSync(join(FIXTURES, 'pnpm-monorepo'), repo, { recursive: true });
    await commit(repo, 'the monorepo');
    expect((await settledDraft()).question.id).toBe('project.component');
    // The analysis as an earlier Orqestria stored it.
    rt.db.prepare("UPDATE deployment_analyses SET result = json_remove(result, '$.packageKinds') WHERE project_id = ?").run(projectId);

    // Opening the wizard starts it again.
    await draft();
    await rt.publish.idle();
    const view = await settledDraft();

    expect(view.question.options).toEqual([{ value: 'apps/api', about: { code: 'server' } }, { value: 'apps/web', about: { code: 'web_app' } }]);
    expect(count('deployment_analyses')).toBe(1);
  });

  it('names the parts in the language the analysis was started in, and keeps the names once a part is chosen', async () => {
    cpSync(join(FIXTURES, 'pnpm-monorepo'), repo, { recursive: true });
    mkdirSync(join(repo, 'apps/web/public'), { recursive: true });
    writeFileSync(join(repo, 'apps/web/public/index.html'), '<title>Acme Shop</title>\n');
    await commit(repo, 'the monorepo');
    const names = { 'apps/api': 'A bolt rendeléseit tartja nyilván.', 'apps/web': 'Itt vásárolnak a vevőid.' };
    agentAnswer = JSON.stringify(names);
    const inHungarian = async (): Promise<any> => {
      const res = await fetch(`${base}${draftPath('live')}`, { headers: auth({ 'Accept-Language': 'hu' }) });
      expect(res.status).toBe(200);
      return res.json();
    };

    // The page that opens the wizard is in Hungarian: the analysis starts in its language.
    await inHungarian();
    await rt.publish.idle();
    const asked = prompts.filter((prompt) => prompt.includes('Parts, by folder'));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('in Hungarian');

    const hu = await inHungarian();
    expect(hu.question.options).toEqual([
      { value: 'apps/api', about: { code: 'server' }, summary: names['apps/api'] },
      { value: 'apps/web', about: { code: 'web_app' }, summary: names['apps/web'], title: 'Acme Shop' },
    ]);
    // In English the Hungarian sentences are not shown; the part's own name is.
    expect((await settledDraft()).question.options).toEqual([
      { value: 'apps/api', about: { code: 'server' } },
      { value: 'apps/web', about: { code: 'web_app' }, title: 'Acme Shop' },
    ]);

    // The person picks a part; the analysis of it runs no naming pass, and Back finds the parts named as before.
    const picked = await fetch(`${base}${draftPath('live', '/answers')}`, {
      method: 'POST', headers: auth({ 'Accept-Language': 'hu' }), body: JSON.stringify({ questionId: 'project.component', value: 'apps/web', version: hu.version }),
    });
    expect(picked.status).toBe(200);
    await rt.publish.idle();
    const summary = await settledDraft();
    expect(summary.question.id).toBe('project.summary');
    expect(prompts.filter((prompt) => prompt.includes('Parts, by folder'))).toHaveLength(1);
    const back = await fetch(`${base}${draftPath('live', '/back')}`, { method: 'POST', headers: auth({ 'Accept-Language': 'hu' }), body: JSON.stringify({ version: summary.version }) });
    const again = await back.json() as any;
    expect(again.question.id).toBe('project.component');
    expect(again.question.options).toEqual(hu.question.options);
  });

  it('a monorepo analysis stored before the parts were named is made again, so they get names', async () => {
    cpSync(join(FIXTURES, 'pnpm-monorepo'), repo, { recursive: true });
    mkdirSync(join(repo, 'apps/web/public'), { recursive: true });
    writeFileSync(join(repo, 'apps/web/public/index.html'), '<title>Acme Shop</title>\n');
    await commit(repo, 'the monorepo');
    agentAnswer = JSON.stringify({ 'apps/api': 'Keeps the orders of the shop.', 'apps/web': 'The shop where your customers buy.' });
    expect((await settledDraft()).question.id).toBe('project.component');
    // The analysis as Orqestria stored it before it named the parts.
    rt.db.prepare("UPDATE deployment_analyses SET result = json_remove(result, '$.partTitles', '$.partNames') WHERE project_id = ?").run(projectId);
    const namingRuns = () => prompts.filter((prompt) => prompt.includes('Parts, by folder')).length;
    expect(namingRuns()).toBe(1);

    // Opening the wizard makes it again, for the same commit.
    await draft();
    await rt.publish.idle();
    const view = await settledDraft();

    expect(view.question.options).toEqual([
      { value: 'apps/api', about: { code: 'server' }, summary: 'Keeps the orders of the shop.' },
      { value: 'apps/web', about: { code: 'web_app' }, summary: 'The shop where your customers buy.', title: 'Acme Shop' },
    ]);
    expect(namingRuns()).toBe(2);
    expect(count('deployment_analyses')).toBe(1);
  });

  it('does not make a monorepo analysis again when no part could be named', async () => {
    cpSync(join(FIXTURES, 'pnpm-monorepo'), repo, { recursive: true });
    await commit(repo, 'the monorepo');
    // The agent gives nothing usable, and no part names itself.
    agentAnswer = 'Nothing to add.';
    expect((await settledDraft()).question.id).toBe('project.component');
    await rt.publish.idle();

    for (let view = 0; view < 3; view += 1) {
      expect((await draft()).question.id).toBe('project.component');
      await rt.publish.idle();
    }

    expect(prompts.filter((prompt) => prompt.includes('Parts, by folder'))).toHaveLength(1);
    const stored = rt.db.prepare('SELECT result FROM deployment_analyses WHERE project_id = ?').get(projectId) as { result: string };
    expect(JSON.parse(stored.result)).toMatchObject({ partTitles: {} });
    expect(JSON.parse(stored.result)).not.toHaveProperty('partNames');
  });

  it('the Vercel project name comes suggested from the project\'s own name (Ruling 111)', async () => {
    rt.projects.update(projectId, { name: 'Orqestria M1 Check' }, 'test');

    const view = await walk('live', 'connect.project');

    expect(view.question).toMatchObject({ id: 'connect.project', kind: 'text', params: { suggested: 'orqestria-m1-check' } });
  });

  it('use_another starts a fresh sign-in', async () => {
    const login = await walk('live', 'connect.login');
    expect(login.question).toMatchObject({ kind: 'login', params: { state: 'done', account: 'Fake Account' }, options: [{ value: 'use_this' }, { value: 'use_another' }] });

    const view = await reply('live', 'connect.login', 'use_another');

    expect(view.question.id).toBe('connect.login');
    expect(view.loginId).toEqual(expect.any(String));
    await until(async () => (await json(await get(`/api/publish/logins/${view.loginId}`))).state === 'waiting', 'the device code');
    const session = await json(await get(`/api/publish/logins/${view.loginId}`));
    expect(session).toMatchObject({ tool: 'vercel', state: 'waiting', link: 'https://vercel.com/oauth/device?user_code=XXXX-XXXX', code: 'XXXX-XXXX', account: null, error: null });
    // The folder was signed out before the new sign-in started.
    expect(kit.callsOf('logout')).toHaveLength(1);
    expect(kit.callsOf('login')).toHaveLength(1);
    expect((await settledDraft()).question).toMatchObject({ id: 'connect.login', params: { state: 'waiting' } });
  });

  it('refuses an answer to the analysis screen', async () => {
    const gate = holdAnalysis();
    const view = await draft();
    expect(view).toMatchObject({ question: { id: 'project.analyzing' }, canGoBack: false });

    const res = await post(draftPath('live', '/answers'), { questionId: 'project.analyzing', value: true, version: view.version });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toBe(m.srv_publish_answer_invalid());
    gate.resolve();
    analysisGate = null;
    expect((await settledDraft()).question.id).toBe('project.summary');
  });
});

describe('drafts and plans that stay put', { timeout: 30_000 }, () => {
  it('reading a draft again changes nothing: one target, one analysis, the same values and plan', async () => {
    await Promise.all([draft(), draft(), draft()]);
    await settledDraft();
    expect(count('deployment_targets')).toBe(1);
    expect(count('deployment_analyses')).toBe(1);
    const events = (await json(await get(`/api/events?projectId=${projectId}`))) as any[];
    expect(events.filter((event) => event.type === 'publish.analysis_finished')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'publish.target_changed' && event.payload.change === 'created')).toHaveLength(1);

    const review = await walk('live', 'review.plan');
    const plans = count('deployment_plans');
    const refs = secretRefsOf('live');
    for (let read = 0; read < 3; read += 1) {
      const view = await draft();
      expect(view.question.params).toEqual(review.question.params);
      expect(view.version).toBe(review.version);
    }
    expect(count('deployment_plans')).toBe(plans);
    expect(secretRefsOf('live')).toEqual(refs);
    expect(count('deployment_targets')).toBe(1);
    expect(count('deployment_analyses')).toBe(1);
  });

  it('the team the person chose is kept with the account, for the adapter to pass as --scope', async () => {
    fake.connection = {
      ok: true, account: { id: 'acct_fake', name: 'Fake Account' },
      scopes: [{ id: 'team_a', name: 'Acme', slug: 'acme' }, { id: 'team_b', name: 'Beta', slug: 'beta' }],
    };
    const pick = await walk('live', 'connect.scope');
    expect(pick.question).toMatchObject({ kind: 'pick', options: [{ value: 'team_a', label: 'Acme' }, { value: 'team_b', label: 'Beta' }] });

    await reply('live', 'connect.scope', 'team_b');
    expect(accountRefOf('live')).toEqual({ id: 'team_b', name: 'Fake Account', scope: 'beta', teamName: 'Beta' });
    // The card names the team the person chose.
    expect((await overviewTarget('live')).account).toEqual({ name: 'Beta' });

    await walk('live', 'review.plan');
    const { runId } = await approve();
    await untilRun(runId, 'succeeded');
    expect(accountRefOf('live')).toEqual({ id: 'team_b', name: 'Fake Account', scope: 'beta', teamName: 'Beta' });
    expect(accountRefOf('test')).toEqual({ id: 'team_b', name: 'Fake Account', scope: 'beta', teamName: 'Beta' });
  });

  it('a set-up target plans a newer commit from that commit\'s analysis, and its new value blocks until it is given', async () => {
    await walk('live', 'review.plan');
    const { runId } = await approve();
    await untilRun(runId, 'succeeded');
    const targetId = (await overviewTarget('live')).id;
    const analysed: any[] = [];
    const draftPlan = fake.plan.bind(fake);
    fake.plan = async (input) => {
      analysed.push(input.analysis);
      return draftPlan(input);
    };
    fake.script = { 'fake.preflight': [ok], 'fake.build': [ok], 'fake.release': [released], 'fake.verify': [ok] };

    // The next commit asks for one more value of the person's and one Orqestria makes.
    writeFileSync(join(repo, '.env.example'), 'STRIPE_KEY=\nSESSION_SECRET=\nNEXTAUTH_SECRET=\nMAILGUN_KEY=\nCSRF_SECRET=\n');
    await commit(repo, 'mail');
    const head = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim();

    const plan = await json(await post(`/api/publish/targets/${targetId}/plans`, { kind: 'publish' }));

    expect(plan.sourceRevision.sha).toBe(head);
    expect(analysed.at(-1)).toMatchObject({ commitSha: head });
    expect(analysed.at(-1).envNames.map((env: any) => env.name)).toContain('MAILGUN_KEY');
    expect(plan.blockers).toEqual([{ code: 'missing_secret', params: { name: 'MAILGUN_KEY' } }]);
    expect(count('deployment_analyses')).toBe(2);
    const secrets = (await overviewTarget('live')).secrets;
    expect(secrets).toContainEqual({ name: 'MAILGUN_KEY', set: false });
    expect(secrets).toContainEqual({ name: 'CSRF_SECRET', set: true });
    expect(rt.secrets.get(secretRefsOf('live')['CSRF_SECRET'])).toMatch(/^[0-9a-f]{64}$/);

    expect((await post(draftPath('live', '/secrets'), { name: 'MAILGUN_KEY', value: 'mg-key-1' })).status).toBe(200);
    const next = await json(await post(`/api/publish/targets/${targetId}/plans`, { kind: 'publish' }));
    expect(next.blockers).toEqual([]);
    // The commit's analysis is kept and used again.
    expect(count('deployment_analyses')).toBe(2);
  });
});

describe('review round 1 (Rulings 73, 75, 76, 77)', { timeout: 30_000 }, () => {
  it('a rollback after a newer commit with a new required value is not blocked and changes nothing of the target', async () => {
    await walk('live', 'review.plan');
    const { runId } = await approve();
    await untilRun(runId, 'succeeded');
    const target = rt.db.prepare("SELECT analysis_id, secret_refs FROM deployment_targets WHERE project_id = ? AND environment = 'live'").get(projectId) as { analysis_id: string; secret_refs: string };
    const analysed: any[] = [];
    const draftPlan = fake.plan.bind(fake);
    fake.plan = async (input) => {
      analysed.push(input.analysis);
      return draftPlan(input);
    };
    writeFileSync(join(repo, '.env.example'), 'STRIPE_KEY=\nSESSION_SECRET=\nNEXTAUTH_SECRET=\nMAILGUN_KEY=\nCSRF_SECRET=\n');
    await commit(repo, 'mail');
    const promptsBefore = prompts.length;

    const rollback = await post(`/api/publish/runs/${runId}/rollback-plan`, {});

    expect(rollback.status, await rollback.clone().text()).toBe(200);
    const plan = await rollback.json() as any;
    expect(plan).toMatchObject({ kind: 'rollback', blockers: [] });
    const after = rt.db.prepare("SELECT analysis_id, secret_refs FROM deployment_targets WHERE project_id = ? AND environment = 'live'").get(projectId) as { analysis_id: string; secret_refs: string };
    expect(after).toEqual(target);
    expect(count('deployment_analyses')).toBe(1);
    expect(analysed.at(-1).envNames.map((env: any) => env.name)).not.toContain('MAILGUN_KEY');
    expect(prompts.length).toBe(promptsBefore);
  });

  it('a new sign-in is refused while a run publishes through the same CLI', async () => {
    let finishBuild: (() => void) | undefined;
    fake.script['fake.build'] = [() => new Promise<StepOutcome>((resolve) => {
      finishBuild = () => resolve(ok);
    })];
    const review = await walk('live', 'review.plan');
    const { planId, planHash } = review.question.params;
    expect((await post(`/api/publish/plans/${planId}/approve`, { planHash })).status).toBe(200);
    const run = await json(await post(`/api/publish/plans/${planId}/runs`, { planHash }, { 'Idempotency-Key': 'run-key-0075' }));
    await until(() => finishBuild !== undefined, 'the build step');

    const login = await post('/api/publish/logins', { tool: 'vercel' });
    expect(login.status).toBe(409);
    expect(((await login.json()) as any).error).toMatchObject({ code: 'conflict', message: m.srv_publish_run_active(), details: { reason: 'run_active' } });

    // Back to the sign-in question, where Use Another Account is refused as well, and nothing is stored.
    let view = await draft();
    while (view.question.id !== 'connect.login') view = await json(await post(draftPath('live', '/back'), { version: view.version }));
    const another = await post(draftPath('live', '/answers'), { questionId: 'connect.login', value: 'use_another', version: view.version });
    expect(another.status).toBe(409);
    expect(((await another.json()) as any).error.details).toEqual({ reason: 'run_active' });
    expect((await draft()).version).toBe(view.version);
    expect(kit.callsOf('logout')).toEqual([]);
    expect(kit.callsOf('login')).toEqual([]);

    finishBuild!();
    await untilRun(run.id, 'succeeded');
    expect((await post('/api/publish/logins', { tool: 'vercel' })).status).toBe(200);
  });

  it('planning a newer commit runs no agent pass and keeps the agent\'s earlier guess', async () => {
    agentAnswer = '{"runtimeVersion": "20"}';
    const first = await walk('live', 'review.plan');
    const analysisId = (rt.db.prepare("SELECT analysis_id FROM deployment_targets WHERE project_id = ? AND environment = 'live'").get(projectId) as { analysis_id: string }).analysis_id;
    const firstAnalysis = await json(await get(`/api/projects/${projectId}/publish/analysis/${analysisId}`));
    expect(firstAnalysis.result.runtimeVersion).toMatchObject({ value: '20', source: 'agent', certainty: 'guess' });
    expect(prompts.filter((prompt) => prompt.includes(ANALYSIS_PROMPT))).toHaveLength(1);
    writeFileSync(join(repo, 'README.md'), '# a newer commit\n');
    await commit(repo, 'newer');

    const plan = await json(await post(`/api/publish/targets/${first.targetId}/plans`, { kind: 'publish' }));

    expect(prompts.filter((prompt) => prompt.includes(ANALYSIS_PROMPT))).toHaveLength(1);
    const now = (rt.db.prepare("SELECT analysis_id FROM deployment_targets WHERE project_id = ? AND environment = 'live'").get(projectId) as { analysis_id: string }).analysis_id;
    expect(now).not.toBe(analysisId);
    const newer = await json(await get(`/api/projects/${projectId}/publish/analysis/${now}`));
    expect(newer).toMatchObject({ commitSha: plan.sourceRevision.sha, state: 'done' });
    expect(newer.result.runtimeVersion).toEqual(firstAnalysis.result.runtimeVersion);
  });

  it('values written while the wizard looks are kept when it makes its own', async () => {
    await walk('live', 'domain.choice');
    // Another request gives the target a value while the wizard waits for its context.
    const written: string[] = [];
    const capabilities = fake.capabilities.bind(fake);
    fake.capabilities = async (target) => {
      const name = `OTHER_${written.length}`;
      const current = rt.publish.store.target(target!.id)!;
      rt.publish.store.updateTarget(current.id, { secretRefs: { ...current.secretRefs, [name]: rt.secrets.put('meanwhile') } });
      written.push(name);
      return capabilities(target);
    };

    const view = await reply('live', 'domain.choice', 'test_address');
    fake.capabilities = capabilities;

    expect(view.question.id).toBe('review.values');
    const refs = secretRefsOf('live');
    for (const name of [...written, 'SESSION_SECRET', 'NEXTAUTH_SECRET']) expect(Object.keys(refs), name).toContain(name);
  });
});

describe('values', { timeout: 30_000 }, () => {
  it('a secret set through the API is never returned', async () => {
    await walk('live', 'review.values');

    const res = await post(draftPath('live', '/secrets'), { name: 'STRIPE_KEY', value: SECRET }, { 'Idempotency-Key': 'secret-key-0001' });
    const text = await res.text();

    expect(res.status, text).toBe(200);
    expect(JSON.parse(text)).toEqual({ set: ['STRIPE_KEY'] });
    const view = await draft();
    expect(view.secrets).toContainEqual({ name: 'STRIPE_KEY', set: true });
    expect(rt.secrets.get(secretRefsOf('live')['STRIPE_KEY'])).toBe(SECRET);
    for (const path of [draftPath('live'), overviewPath(), `/api/events?projectId=${projectId}`]) {
      expect(await (await get(path)).text(), path).not.toContain(SECRET);
    }
    // The route keeps no copy for idempotency.
    expect(rt.db.prepare("SELECT key FROM http_idempotency WHERE key = 'secret-key-0001'").all()).toEqual([]);
    expect(JSON.stringify(rt.db.prepare('SELECT * FROM http_idempotency').all())).not.toContain(SECRET);
  });

  it('refuses a value the project does not ask for, an empty value and a made value', async () => {
    await walk('live', 'review.values');

    for (const body of [{ name: 'NOT_ASKED', value: 'x' }, { name: 'SESSION_SECRET', value: 'mine' }]) {
      const res = await post(draftPath('live', '/secrets'), body);
      expect(res.status, body.name).toBe(400);
      expect(((await res.json()) as any).error.message).toBe(m.srv_publish_value_unknown({ name: body.name }));
    }
    for (const body of [{ name: 'STRIPE_KEY', value: '' }, { name: 'STRIPE_KEY', value: 'x'.repeat(10_001) }, { name: 'STRIPE KEY', value: 'x' }]) {
      const res = await post(draftPath('live', '/secrets'), body);
      expect(res.status).toBe(400);
    }
  });

  it('generated values are made when the values screen is reached, kept per environment and never returned', async () => {
    const values = await walk('live', 'review.values');
    expect(values.question.fields).toEqual([
      { name: 'STRIPE_KEY', class: 'person', required: true, set: false, sameAsTestAvailable: false },
      { name: 'SESSION_SECRET', class: 'generated', required: true, set: true, sameAsTestAvailable: false },
      { name: 'NEXTAUTH_SECRET', class: 'generated', required: true, set: true, sameAsTestAvailable: false },
    ]);
    const refs = secretRefsOf('live');
    const session = rt.secrets.get(refs['SESSION_SECRET'])!;
    const auth = rt.secrets.get(refs['NEXTAUTH_SECRET'])!;
    expect(session).toMatch(/^[0-9a-f]{64}$/);
    expect(Buffer.from(auth, 'base64')).toHaveLength(32);
    expect(Buffer.from(auth, 'base64').toString('base64')).toBe(auth);

    // Reaching the screen again makes nothing new.
    await draft();
    expect(secretRefsOf('live')).toEqual(refs);

    expect((await post(draftPath('live', '/secrets'), { name: 'STRIPE_KEY', value: SECRET })).status).toBe(200);
    const plan = await reply('live', 'review.values', true);
    const ran = await approve();
    await untilRun(ran.runId, 'succeeded');

    // The Test target Vercel brings with Live has values of its own.
    const testRefs = secretRefsOf('test');
    expect(Object.keys(testRefs).sort()).toEqual(['NEXTAUTH_SECRET', 'SESSION_SECRET']);
    expect(rt.secrets.get(testRefs['SESSION_SECRET'])).toMatch(/^[0-9a-f]{64}$/);
    expect(rt.secrets.get(testRefs['SESSION_SECRET'])).not.toBe(session);

    const texts = await Promise.all([
      draftPath('live'), draftPath('test'), overviewPath(), `/api/publish/plans/${plan.question.params.planId}`, `/api/publish/runs/${ran.runId}`,
      `/api/publish/runs/${ran.runId}/log?after=0`, `/api/events?projectId=${projectId}`,
    ].map(async (path) => (await get(path)).text()));
    for (const text of texts) {
      expect(text).not.toContain(session);
      expect(text).not.toContain(auth);
    }
  });

  it('local env values are refused for Live', async () => {
    await walk('live', 'review.values');

    const res = await post(draftPath('live', '/values/local-env'), {});

    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toMatchObject({ code: 'validation_error', message: m.srv_publish_local_env_test_only() });
    expect(secretRefsOf('live')['STRIPE_KEY']).toBeUndefined();
  });

  it('local env values for Test take only the person values the project asks for, and stay on the server', async () => {
    await settledDraft('test');

    const res = await post(draftPath('test', '/values/local-env'), {});
    const text = await res.text();

    expect(res.status, text).toBe(200);
    expect(JSON.parse(text)).toEqual({ set: ['STRIPE_KEY'] });
    expect(text).not.toContain(LOCAL_STRIPE);
    const refs = secretRefsOf('test');
    expect(Object.keys(refs)).toEqual(['STRIPE_KEY']);
    expect(rt.secrets.get(refs['STRIPE_KEY'])).toBe(LOCAL_STRIPE);
    expect(await (await get(draftPath('test'))).text()).not.toContain(LOCAL_STRIPE);
  });
});

describe('publishing from the wizard', { timeout: 30_000 }, () => {
  it('the approved plan runs, and Live on Vercel brings its Test target', async () => {
    const review = await walk('live', 'review.plan');
    expect(review.question).toMatchObject({ id: 'review.plan', kind: 'review', params: { planId: expect.any(String), planHash: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    // The plan on screen is the one made from these answers: looking again makes no new one.
    expect((await draft()).question.params).toEqual(review.question.params);

    const view = await approve();

    expect(view.runId).toEqual(expect.any(String));
    expect(view.phases.find((phase: any) => phase.state === 'current')).toEqual({ phase: 'publish', state: 'current' });
    await untilRun(view.runId, 'succeeded');
    const run = await json(await get(`/api/publish/runs/${view.runId}`));
    expect(run).toMatchObject({ planId: review.question.params.planId, state: 'succeeded' });
    expect(run.steps.map((step: any) => [step.key, step.state])).toEqual([
      ['fake.preflight', 'succeeded'], ['fake.build', 'succeeded'], ['fake.release', 'succeeded'], ['fake.verify', 'succeeded'],
    ]);

    const overview = await json(await get(overviewPath()));
    const live = overview.targets.find((target: any) => target.environment === 'live');
    const test = overview.targets.find((target: any) => target.environment === 'test');
    expect(live).toMatchObject({ provider: 'vercel', state: 'ready', account: { name: 'Fake Account' }, liveRelease: { url: 'https://shop.vercel.app' }, lastRun: { id: view.runId, state: 'succeeded' }, rollback: 'code' });
    expect(test).toMatchObject({ provider: 'vercel', state: 'ready', component: 'app', account: { name: 'Fake Account' }, liveRelease: null, lastRun: null });
    // The card's last publish: when, which commit (with its subject) and that a person approved it.
    const plan = await json(await get(`/api/publish/plans/${review.question.params.planId}`));
    expect(live.lastPublish).toEqual({ runId: view.runId, at: live.liveRelease.createdAt, sha: plan.sourceRevision.sha, subject: 'the site', approval: 'plan' });
    expect(test.lastPublish).toBeNull();
    // The settings dialog shows the region; Vercel picks its own (none), another host names one.
    expect(live.region).toBeNull();
    rt.db.prepare("UPDATE deployment_targets SET region = 'fra1' WHERE id = ?").run(live.id);
    expect((await overviewTarget('live')).region).toBe('fra1');
    const configuration = rt.db.prepare("SELECT environment, configuration, account_ref FROM deployment_targets WHERE project_id = ? ORDER BY environment").all(projectId) as Array<{ environment: string; configuration: string; account_ref: string }>;
    const [liveRow, testRow] = [configuration.find((row) => row.environment === 'live')!, configuration.find((row) => row.environment === 'test')!];
    expect(JSON.parse(testRow.configuration)).toMatchObject({ projectName: 'shop' });
    expect(JSON.parse(testRow.configuration).projectName).toBe(JSON.parse(liveRow.configuration).projectName);
    expect(JSON.parse(testRow.account_ref)).toEqual(JSON.parse(liveRow.account_ref));
  });

  it('an existing domain is asked and kept, and changes nothing in the publish: it is connected after it (M2-2, M2-3)', async () => {
    const planned: unknown[] = [];
    const plan = fake.plan.bind(fake);
    fake.plan = async (input) => {
      planned.push({ kind: input.kind, subject: (input as { subject?: unknown }).subject ?? null });
      return plan(input);
    };
    await walk('live', 'domain.choice');
    const asked = await reply('live', 'domain.choice', 'have_domain');
    expect(asked.question).toMatchObject({ id: 'domain.name', phase: 'domain', kind: 'text' });
    // What cannot be a domain of the person's is refused with its own words, and nothing is stored.
    expect(await refused('live', 'domain.name', 'localhost')).toEqual({
      status: 400, error: expect.objectContaining({ code: 'validation_error', message: m.srv_publish_domain_local_name(), details: { reason: 'domain_refused', refusal: 'local_name' } }),
    });
    await reply('live', 'domain.name', 'https://www.Pelda.HU/');
    const review = await walk('live', 'review.plan');

    // Back (past the values) shows the name as it was stored: normalized.
    const values = await json(await post(draftPath('live', '/back'), { version: review.version }));
    expect(values.question.id).toBe('review.values');
    const back = await json(await post(draftPath('live', '/back'), { version: values.version }));
    expect(back.question.id).toBe('domain.name');
    expect(back.answer).toBe('www.pelda.hu');
    await reply('live', 'domain.name', back.answer);
    const again = await walk('live', 'review.plan');

    // The plan is a publish plan, made as for the test address: no domain in it.
    const made = await json(await get(`/api/publish/plans/${again.question.params.planId}`));
    expect(made).toMatchObject({ kind: 'publish', dnsDiff: [] });
    expect(made.steps.map((step: any) => step.key)).toEqual(['fake.preflight', 'fake.build', 'fake.release', 'fake.verify']);
    expect(planned.length).toBeGreaterThan(0);
    expect(planned.every((call) => JSON.stringify(call) === JSON.stringify({ kind: 'publish', subject: null }))).toBe(true);
    // The card knows the name, so the page can offer to connect it once the app is online; no binding is made yet.
    const live = await overviewTarget('live');
    expect(live.domainName).toBe('www.pelda.hu');
    expect((await json(await get(overviewPath()))).domains).toEqual([]);
    fake.plan = plan;
  });

  it('the card names no domain for the test address, nor on Test', async () => {
    await walk('live', 'review.plan');
    expect((await overviewTarget('live')).domainName).toBeNull();
  });

  it('a required value without a value keeps the values screen open (Ruling 94), and a plan made anyway is blocked', async () => {
    await walk('live', 'review.values');
    const still = await reply('live', 'review.values', true);
    expect(still.question.id).toBe('review.values');
    const blocked = await json(await post(`/api/publish/targets/${still.targetId}/plans`, { kind: 'publish' }));
    expect(blocked.blockers).toEqual([{ code: 'missing_secret', params: { name: 'STRIPE_KEY' } }]);

    const refused = await post(`/api/publish/plans/${blocked.id}/approve`, { planHash: blocked.planHash });

    expect(refused.status).toBe(409);
    expect(((await refused.json()) as any).error.message).toBe(m.srv_publish_plan_blocked());
    expect(rt.db.prepare('SELECT id FROM deployment_runs').all()).toEqual([]);
  });

  it('two windows: only the plan a window showed is approved (Ruling 74)', async () => {
    // Window A shows plan P1.
    const a = await walk('live', 'review.plan');
    // A newer commit, and window B looks again: P2 replaces P1, and the draft's version goes up.
    writeFileSync(join(repo, 'README.md'), '# a newer commit\n');
    await commit(repo, 'newer');
    const b = await draft();
    expect(b.question.params.planId).not.toBe(a.question.params.planId);
    expect(b.version).toBe(a.version + 1);

    // A approves what it showed, with its version: refused, nothing is approved or started.
    const stale = await post(draftPath('live', '/answers'), { questionId: 'review.plan', value: { approve: true, planHash: a.question.params.planHash }, version: a.version });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as any).error).toMatchObject({ code: 'version_conflict', message: m.srv_publish_draft_changed() });
    // Even with the current version, the hash A showed is not P2's.
    const other = await post(draftPath('live', '/answers'), { questionId: 'review.plan', value: { approve: true, planHash: a.question.params.planHash }, version: b.version });
    expect(other.status).toBe(409);
    expect(((await other.json()) as any).error).toMatchObject({ code: 'conflict', message: m.srv_publish_plan_renewed(), details: { reason: 'plan_changed', planId: b.question.params.planId } });
    expect(rt.db.prepare('SELECT plan_id FROM deployment_approvals').all()).toEqual([]);
    expect(rt.db.prepare('SELECT id FROM deployment_runs').all()).toEqual([]);

    // The plan on screen now is approved by its own hash.
    const ran = await post(draftPath('live', '/answers'), { questionId: 'review.plan', value: { approve: true, planHash: b.question.params.planHash }, version: b.version });
    expect(ran.status).toBe(200);
    const { runId } = await ran.json() as any;
    expect((await json(await get(`/api/publish/runs/${runId}`))).planId).toBe(b.question.params.planId);
    await untilRun(runId, 'succeeded');
  });

  it('a newer commit on the plan screen is planned again', async () => {
    const before = await walk('live', 'review.plan');
    writeFileSync(join(repo, 'README.md'), '# a newer commit\n');
    await commit(repo, 'newer');
    const head = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim();

    const after = await draft();

    expect(after.question.params.planId).not.toBe(before.question.params.planId);
    expect((await json(await get(`/api/publish/plans/${after.question.params.planId}`))).sourceRevision.sha).toBe(head);
    expect(after.version).toBe(before.version + 1);
  });

  it('starting a run needs an Idempotency-Key, replays it, and refuses a second run while one is active', async () => {
    let finishBuild!: () => void;
    fake.script['fake.build'] = [() => new Promise((resolve) => {
      finishBuild = () => resolve(ok);
    })];
    const review = await walk('live', 'review.plan');
    const { planId, planHash } = review.question.params;
    expect((await post(`/api/publish/plans/${planId}/approve`, { planHash })).status).toBe(200);

    const missing = await post(`/api/publish/plans/${planId}/runs`, { planHash });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as any).error).toMatchObject({ code: 'validation_error', message: m.srv_publish_idempotency_key_required() });

    const first = await post(`/api/publish/plans/${planId}/runs`, { planHash }, { 'Idempotency-Key': 'run-key-0001' });
    const firstText = await first.text();
    expect(first.status, firstText).toBe(200);
    const run = JSON.parse(firstText);
    expect(run).toMatchObject({ planId, state: 'running' });
    const again = await post(`/api/publish/plans/${planId}/runs`, { planHash }, { 'Idempotency-Key': 'run-key-0001' });
    expect(again.status).toBe(200);
    expect(again.headers.get('idempotent-replay')).toBe('true');
    expect(await again.text()).toBe(firstText);

    const targetId = (await overviewTarget('live')).id;
    const second = await json(await post(`/api/publish/targets/${targetId}/plans`, { kind: 'publish' }));
    expect((await post(`/api/publish/plans/${second.id}/approve`, { planHash: second.planHash })).status).toBe(200);
    const busy = await post(`/api/publish/plans/${second.id}/runs`, { planHash: second.planHash }, { 'Idempotency-Key': 'run-key-0002' });
    expect(busy.status).toBe(409);
    expect(((await busy.json()) as any).error).toMatchObject({ code: 'conflict', message: m.srv_publish_run_active(), details: { reason: 'run_active' } });

    await until(() => typeof finishBuild === 'function', 'the build step');
    finishBuild();
    await untilRun(run.id, 'succeeded');
  });

  it('publish events reach the project stream', async () => {
    await walk('live', 'review.plan');
    const view = await approve();
    await untilRun(view.runId, 'succeeded');

    const events = (await json(await get(`/api/events?projectId=${projectId}`))) as any[];

    expect(events.every((event) => event.projectId === projectId)).toBe(true);
    expect(events.filter((event) => event.type === 'publish.run_state_changed' && event.payload.runId === view.runId).map((event) => event.payload.state))
      .toEqual(['running', 'succeeded']);
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining([
      'publish.target_changed', 'publish.analysis_finished', 'publish.plan_created', 'publish.plan_approved', 'publish.step_state_changed', 'publish.release_live',
    ]));
    // Every publish event carries its project, so the project stream (D27) has them all.
    const all = (await json(await get('/api/events'))) as any[];
    const publishEvents = all.filter((event) => event.type.startsWith('publish.'));
    expect(publishEvents.length).toBe(events.filter((event) => event.type.startsWith('publish.')).length);
    expect(publishEvents.every((event) => event.projectId === projectId)).toBe(true);
  });

  it('the run view, its log, cancel, resume and a rollback plan', async () => {
    fake.script['fake.build'] = [(ctx) => {
      ctx.log('building the site');
      return { state: 'waiting_user', reason: 'add_value' };
    }];
    await walk('live', 'review.plan');
    const { runId } = await approve();
    await until(async () => (await json(await get(`/api/publish/runs/${runId}`))).steps[1].state === 'waiting_user', 'the step to wait');

    const log = await json(await get(`/api/publish/runs/${runId}/log?after=0`));
    expect(log).toEqual({ lines: ['building the site'], next: 1 });
    expect(await json(await get(`/api/publish/runs/${runId}/log?after=1`))).toEqual({ lines: [], next: 1 });

    fake.script['fake.build'].push(ok);
    const resumed = await post(`/api/publish/runs/${runId}/resume`, {});
    expect(resumed.status, await resumed.clone().text()).toBe(200);
    await untilRun(runId, 'succeeded');
    const notWaiting = await post(`/api/publish/runs/${runId}/resume`, {});
    expect(notWaiting.status).toBe(409);
    expect((await post(`/api/publish/runs/${runId}/cancel`, {})).status).toBe(200);
    expect(await runState(runId)).toBe('succeeded');

    const rollback = await post(`/api/publish/runs/${runId}/rollback-plan`, {});
    expect(rollback.status, await rollback.clone().text()).toBe(200);
    expect(await rollback.json()).toMatchObject({ kind: 'rollback', state: 'awaiting_approval' });
  });

  it('explains a failed step in plain words', async () => {
    fake.script['fake.build'] = [(ctx) => {
      ctx.log('npm ERR! Missing script: "build"');
      return { state: 'failed', error: { reason: 'build_failed', logTail: 'npm ERR! Missing script: "build"' }, transient: false };
    }];
    await walk('live', 'review.plan');
    const { runId } = await approve();
    await untilRun(runId, 'failed');

    const explained = await post(`/api/publish/runs/${runId}/steps/fake.build/explain`, {});
    expect(explained.status).toBe(200);
    expect(await explained.json()).toEqual({ text: EXPLANATION });
    const prompt = prompts.find((text) => text.includes('Reason code:'))!;
    expect(prompt).toContain('Reason code: build_failed');
    expect(prompt).toContain('Missing script');

    expect(await json(await post(`/api/publish/runs/${runId}/steps/fake.preflight/explain`, {}))).toEqual({ text: null });
    expect((await post(`/api/publish/runs/${runId}/steps/fake.nothing/explain`, {})).status).toBe(404);
  });

  it('standing rules are made and revoked through the API', async () => {
    await settledDraft();
    const targetId = (await overviewTarget('live')).id;

    const made = await post('/api/publish/rules', { targetId, costLimit: { amount: 0, currency: 'USD', period: 'month' }, requireTestFirst: true });
    expect(made.status).toBe(201);
    const rule = await made.json() as any;
    expect(rule).toMatchObject({ targetId, projectId, environment: 'live', allowed: ['new_release'], requireTestFirst: true, revokedAt: null, createdBy: 'user' });
    expect((await overviewTarget('live')).rules).toEqual([rule]);

    const revoked = await send('DELETE', `/api/publish/rules/${rule.id}`);
    expect(revoked.status).toBe(200);
    expect(((await revoked.json()) as any).revokedAt).toEqual(expect.any(String));
    expect((await send('DELETE', '/api/publish/rules/00000000-0000-4000-8000-000000000000')).status).toBe(404);
    expect((await post('/api/publish/rules', { targetId, costLimit: { amount: -1, currency: 'USD', period: 'month' } })).status).toBe(400);
  });
});

describe('tools and sign-in', { timeout: 30_000 }, () => {
  it('lists the CLI and its version', async () => {
    const tools = await json(await get('/api/publish/tools'));

    expect(tools).toEqual({ vercel: { installed: true, version: '65.0.0', path: FAKE_CLI, meetsMinimum: true } });
  });

  it('a sign-in started through the API shows its code, and shutdown stops it', async () => {
    const started = await post('/api/publish/logins', { tool: 'vercel' });
    expect(started.status).toBe(200);
    const session = await started.json() as any;
    await until(async () => (await json(await get(`/api/publish/logins/${session.id}`))).state === 'waiting', 'the device code');
    const [call] = kit.callsOf('login');
    expect(groupAlive(call!.pid)).toBe(true);
    expect((await post('/api/publish/logins', { tool: 'doctl' })).status).toBe(400);

    await stopRuntime();

    await until(() => !groupAlive(call!.pid), 'the login CLI to stop');
  });

  it('Get a New Code stops the sign-in that waits and starts a new one, which the wizard follows (Ruling 110)', async () => {
    const pending = (code: string) => ({ stderrText: `Vercel CLI 65.0.0\n\n  Visit https://vercel.com/oauth/device?user_code=${code}\n\nWaiting for authentication...\n`, hang: true });
    kit.setRules([VERSION_OK, SIGNED_OUT, LOGOUT, { argv: ['login'], responses: [pending('AAAA-1111'), pending('BBBB-2222')] }]);
    await walk('live', 'connect.login');
    const first = await json(await post('/api/publish/logins', { tool: 'vercel' }));
    await until(async () => (await json(await get(`/api/publish/logins/${first.id}`))).state === 'waiting', 'the first code');
    const oldPid = kit.callsOf('login')[0]!.pid;

    const res = await post(`/api/publish/logins/${first.id}/restart`, {});

    expect(res.status, await res.clone().text()).toBe(200);
    const next = await res.json() as any;
    expect(next.id).not.toBe(first.id);
    expect(groupAlive(oldPid)).toBe(false);
    expect((await json(await get(`/api/publish/logins/${first.id}`))).state).toBe('expired');
    await until(async () => (await json(await get(`/api/publish/logins/${next.id}`))).state === 'waiting', 'the new code');
    expect(await json(await get(`/api/publish/logins/${next.id}`))).toMatchObject({ state: 'waiting', code: 'BBBB-2222' });
    // The wizard follows the new sign-in.
    expect(await draft()).toMatchObject({ loginId: next.id, question: { id: 'connect.login', params: { state: 'waiting' } } });
    expect((await post('/api/publish/logins/00000000-0000-4000-8000-000000000000/restart', {})).status).toBe(404);
  });
});

describe('recovery at startup', { timeout: 30_000 }, () => {
  it('recover runs at startup: a run the stopped process left goes on where it stopped', async () => {
    fake.script['fake.build'] = [() => new Promise<StepOutcome>(() => {})];
    await walk('live', 'review.plan');
    const { runId } = await approve();
    await until(async () => (await json(await get(`/api/publish/runs/${runId}`))).steps[1].state === 'running', 'the build step');
    await stopRuntime();

    // The next start, as main.ts does it: the runtime, then recover().
    const next = new FakeAdapter('vercel');
    next.script = { 'fake.build': [ok], 'fake.release': [released], 'fake.verify': [ok] };
    await startRuntime(next);
    expect(rt.publish.run(runId).state).toBe('running');

    expect(await rt.publish.recover()).toEqual({ resumed: 1, needsDecision: 0 });

    await untilRun(runId, 'succeeded');
    expect(next.applied).toEqual([{ key: 'fake.build', attempt: 2 }, { key: 'fake.release', attempt: 1 }, { key: 'fake.verify', attempt: 1 }]);
  });
});

describe('answer checks', () => {
  const question = (over: Partial<Question>): Question => ({ id: 'hosting.has', phase: 'hosting', kind: 'choice', dependsOn: [], ...over });
  const invalid = (q: Question, value: unknown): unknown => {
    try {
      checkAnswer(q, value);
    } catch (error) {
      return error;
    }
    return null;
  };

  it('takes only what the question offers', () => {
    const choice = question({ options: [{ value: 'yes' }, { value: 'no', disabled: { code: 'not_yet_available' } }] });
    expect(checkAnswer(choice, 'yes')).toBe('yes');
    for (const value of ['no', 'maybe', 1, null, ['yes'], { value: 'yes' }]) expect(invalid(choice, value), JSON.stringify(value)).toBeInstanceOf(DomainError);

    const text = question({ id: 'connect.project', phase: 'connect', kind: 'text' });
    expect(checkAnswer(text, ' Shop ')).toBe('Shop');
    expect(checkAnswer(text, 'x'.repeat(100))).toBe('x'.repeat(100));
    expect(invalid(text, 'x'.repeat(101))).toBeInstanceOf(DomainError);

    const pick = question({ id: 'project.component', phase: 'project', kind: 'pick', options: [{ value: 'apps/web' }] });
    expect(checkAnswer(pick, 'apps/web')).toBe('apps/web');
    expect(invalid(pick, 'apps/api')).toBeInstanceOf(DomainError);

    const plan = question({ id: 'review.plan', phase: 'review', kind: 'review' });
    expect(checkAnswer(plan, { approve: true, planHash: 'a'.repeat(64) })).toEqual({ approve: true, planHash: 'a'.repeat(64) });
    for (const value of [true, { approve: true }, { approve: false, planHash: 'a'.repeat(64) }, { approve: true, planHash: 'A'.repeat(64) }, { approve: true, planHash: 'a'.repeat(64), more: 1 }]) {
      expect(invalid(plan, value), JSON.stringify(value)).toBeInstanceOf(DomainError);
    }
    expect(checkAnswer(question({ id: 'project.summary', phase: 'project', kind: 'info' }), true)).toBe(true);
    expect(checkAnswer(question({ id: 'review.values', phase: 'review', kind: 'values' }), true)).toBe(true);
  });

  it('refuses answers to questions that take none', () => {
    const none: Question[] = [
      question({ id: 'project.analyzing', phase: 'project', kind: 'working' }),
      question({ id: 'hosting.unavailable', kind: 'info', params: { reasons: 'not_yet_available' } }),
      question({ id: 'connect.tool', phase: 'connect', kind: 'tool_install' }),
      question({ id: 'connect.login', phase: 'connect', kind: 'login', params: { state: 'waiting' } }),
      question({ id: 'review.values', phase: 'review', kind: 'secret' }),
    ];
    for (const q of none) {
      const error = invalid(q, true);
      expect(error, q.id).toBeInstanceOf(DomainError);
      expect((error as DomainError).message).toBe(m.srv_publish_answer_invalid());
    }
  });
});

// ------------------------------------------------------------------ the final review's fixes (Rulings 93–100)

/** A publish of the target through the API (plan, approve, start), with the fake releasing `release`; the run once it ends. */
async function publishThroughApi(targetId: string, release: ScriptEntry, kind: 'publish' | 'rollback' = 'publish', fromRun?: string): Promise<any> {
  fake.script = { 'fake.preflight': [ok], 'fake.build': [ok], 'fake.release': [release], 'fake.verify': [ok] };
  const plan = kind === 'rollback'
    ? await json(await post(`/api/publish/runs/${fromRun}/rollback-plan`, {}))
    : await json(await post(`/api/publish/targets/${targetId}/plans`, { kind }));
  expect(plan.blockers, JSON.stringify(plan.blockers)).toEqual([]);
  expect((await post(`/api/publish/plans/${plan.id}/approve`, { planHash: plan.planHash })).status).toBe(200);
  const run = await json(await post(`/api/publish/plans/${plan.id}/runs`, { planHash: plan.planHash }, { 'Idempotency-Key': `run-${plan.id}` }));
  await until(async () => !['running', 'verifying', 'cancel_requested'].includes(await runState(run.id)), `run ${run.id} to end`, 20_000);
  return { plan, run: await json(await get(`/api/publish/runs/${run.id}`)) };
}

const releaseOf = (n: number): StepOutcome => ({ state: 'succeeded', release: { providerReleaseId: `dpl_${n}`, url: 'https://shop.vercel.app' } });

describe('a rollback names the version it puts back (Ruling 93)', { timeout: 60_000 }, () => {
  /** The fake plans every rollback to the provider's release `to`. */
  function rollsBackTo(to: string): void {
    const draftPlan = fake.plan.bind(fake);
    fake.plan = async (input) => {
      const made = await draftPlan(input);
      return input.kind === 'rollback' ? { ...made, rollbackPlan: { capability: 'code', previousReleaseId: to } } : made;
    };
  }

  async function twoVersions(): Promise<{ targetId: string; a: string; second: any }> {
    await walk('live', 'review.plan');
    const { runId } = await approve();
    await untilRun(runId, 'succeeded');
    const targetId = (await overviewTarget('live')).id;
    const a = (await overviewTarget('live')).lastPublish.sha;
    writeFileSync(join(repo, 'README.md'), '# the second version\n');
    await commit(repo, 'the second version');
    const second = await publishThroughApi(targetId, releaseOf(2));
    expect(second.run.state).toBe('succeeded');
    return { targetId, a, second };
  }

  it('the plan, the run and the card name the release put back, never a commit that was not published', async () => {
    const { targetId, a, second } = await twoVersions();
    writeFileSync(join(repo, 'README.md'), '# a later commit\n');
    await commit(repo, 'a later commit, never published');
    const b = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim();
    rollsBackTo('dpl_1');

    const { plan, run } = await publishThroughApi(targetId, releaseOf(1), 'rollback', second.run.id);

    expect(plan.sourceRevision).toMatchObject({ sha: a, subject: 'the site' });
    expect(plan.sourceRevision.sha).not.toBe(b);
    expect(run.state).toBe('succeeded');
    const card = await overviewTarget('live');
    expect(card.liveRelease).toMatchObject({ revision: a, providerReleaseId: 'dpl_1', id: run.releaseId });
    expect(card.lastPublish).toMatchObject({ runId: run.id, sha: a, subject: 'the site' });
    expect(count('deployment_releases')).toBe(2);
  });

  it('with no commit after the version, the card changes to the release put back', async () => {
    const { targetId, a, second } = await twoVersions();
    expect((await overviewTarget('live')).lastPublish.sha).toBe(second.plan.sourceRevision.sha);
    rollsBackTo('dpl_1');

    const { run } = await publishThroughApi(targetId, releaseOf(1), 'rollback', second.run.id);

    expect(run.state).toBe('succeeded');
    expect((await overviewTarget('live')).lastPublish).toMatchObject({ runId: run.id, sha: a });
  });

  it('a release Orqestria did not make is an earlier version with no commit on the card', async () => {
    const { targetId, second } = await twoVersions();
    rollsBackTo('dpl_0');

    const { plan, run } = await publishThroughApi(targetId, releaseOf(0), 'rollback', second.run.id);

    expect(plan.sourceRevision.sha).toBe('');
    expect(run.state).toBe('succeeded');
    expect((await overviewTarget('live')).lastPublish).toMatchObject({ runId: run.id, sha: '', subject: null });
  });

  it('a stop asked during the rollback step does not cancel it (Ruling 101): the earlier version is back, and the card names it', async () => {
    const { targetId, a, second } = await twoVersions();
    rollsBackTo('dpl_1');
    const stopped: ScriptEntry = async (ctx) => {
      expect((await post(`/api/publish/runs/${ctx.runId}/cancel`)).status).toBe(200);
      return releaseOf(1);
    };

    const { run } = await publishThroughApi(targetId, stopped, 'rollback', second.run.id);

    expect(run.state).toBe('succeeded');
    expect(run.notices).toEqual([{ code: 'stop_too_late_rollback' }]);
    const card = await overviewTarget('live');
    expect(card.liveRelease).toMatchObject({ revision: a, providerReleaseId: 'dpl_1', id: run.releaseId });
    expect(card.lastPublish).toMatchObject({ runId: run.id, sha: a, subject: 'the site' });
  });
});

describe('every blocker leads to its fix (Ruling 94)', { timeout: 60_000 }, () => {
  async function liveSetUp(): Promise<string> {
    await walk('live', 'review.plan');
    const { runId } = await approve();
    await untilRun(runId, 'succeeded');
    return runId;
  }

  it('probe A: the Test target Live brings asks only for its values, the local .env gives them, and the next Test plan has no blocker', async () => {
    await liveSetUp();
    const test = await overviewTarget('test');
    const blocked = await json(await post(`/api/publish/targets/${test.id}/plans`, { kind: 'publish' }));
    expect(blocked.blockers).toEqual([{ code: 'missing_secret', params: { name: 'STRIPE_KEY' } }]);
    const generated = secretRefsOf('test');

    const view = await draft('test');

    expect(view).toMatchObject({ valuesOnly: true, canGoBack: false, question: { id: 'review.values', kind: 'values' } });
    expect(view.question.fields).toContainEqual(expect.objectContaining({ name: 'STRIPE_KEY', required: true, set: false }));
    expect(await json(await post(draftPath('test', '/values/local-env'), {}))).toEqual({ set: ['STRIPE_KEY'] });
    expect((await draft('test')).question.id).toBe('review.values');
    const next = await json(await post(`/api/publish/targets/${test.id}/plans`, { kind: 'publish' }));
    expect(next.blockers).toEqual([]);
    // The values Orqestria made stay as they are.
    const refs = secretRefsOf('test');
    for (const name of ['SESSION_SECRET', 'NEXTAUTH_SECRET']) expect(refs[name], name).toBe(generated[name]);
  });

  it('Add Value on a set-up Test opens at its values, also after a restart once Live signed in in the page (Ruling 113)', async () => {
    // Live signs in in the page: the poll finds the account, and the sign-in question takes no answer.
    kit.setRules([VERSION_OK, LOGOUT, LOGIN_WAITING, {
      argv: ['whoami'], responses: [{ stdout: fixture('whoami-json-loggedout.stdout.txt'), exitCode: 1 }, { stdout: fixture('whoami-json-ok.stdout.txt') }],
    }]);
    await walk('live', 'connect.login');
    const session = await json(await post('/api/publish/logins', { tool: 'vercel' }));
    await until(async () => (await json(await get(`/api/publish/logins/${session.id}`))).state === 'done', 'the page sign-in', 20_000);
    await liveSetUp();
    const live = rt.db.prepare("SELECT wizard FROM deployment_targets WHERE project_id = ? AND environment = 'live'").get(projectId) as { wizard: string };
    expect(Object.keys((JSON.parse(live.wizard) as { answers: Record<string, unknown> }).answers)).not.toContain('connect.login');
    // A restart forgets the page's sign-in: what is left is the CLI's folder, signed in to Live's account.
    await stopRuntime();
    await startRuntime(fake);

    const view = await draft('test');

    expect(view).toMatchObject({ valuesOnly: true, canGoBack: false, question: { id: 'review.values', kind: 'values' } });
  });

  it('a Live commit that adds a required value asks for it before the plan, then shows the plan again', async () => {
    await liveSetUp();
    const targetId = (await overviewTarget('live')).id;
    writeFileSync(join(repo, '.env.example'), 'STRIPE_KEY=\nSESSION_SECRET=\nNEXTAUTH_SECRET=\nMAILGUN_KEY=\n');
    await commit(repo, 'mail');
    expect((await json(await post(`/api/publish/targets/${targetId}/plans`, { kind: 'publish' }))).blockers).toEqual([{ code: 'missing_secret', params: { name: 'MAILGUN_KEY' } }]);

    const view = await draft('live');

    expect(view.question.id).toBe('review.values');
    expect(view.question.fields).toContainEqual(expect.objectContaining({ name: 'MAILGUN_KEY', required: true, set: false }));
    expect((await post(draftPath('live', '/secrets'), { name: 'MAILGUN_KEY', value: 'mg-key-1' })).status).toBe(200);
    // With the value given, the values question is done again: the plan, made again, waits for the approval.
    const plan = await draft('live');
    expect(plan).toMatchObject({ question: { id: 'review.plan' }, answer: null, runId: null });
    expect((await json(await get(`/api/publish/plans/${plan.question.params.planId}`))).blockers).toEqual([]);
  });

  it('opening the setup of a set-up target whose run ended shows the plan again, not the run that ended', async () => {
    const runId = await liveSetUp();

    const view = await draft('live');

    expect(view).toMatchObject({ question: { id: 'review.plan' }, answer: null, runId: null });
    expect(view.question.params.planId).toEqual(expect.any(String));
    const plan = await json(await get(`/api/publish/plans/${view.question.params.planId}`));
    expect(plan.state).toBe('awaiting_approval');
    expect(view.runId).not.toBe(runId);
  });

  it('Sign In Again: a signed-out folder brings the sign-in question back, and nothing else; the answers stay', async () => {
    await liveSetUp();
    const answered = Object.keys((rt.publish.store.targetFor(projectId, 'live', 'app'))!.wizard.answers);
    await stopRuntime();
    fake.connection = { ok: false, error: { reason: 'login_expired' } };
    await startRuntime(fake);

    const view = await draft('live');

    expect(view.question).toMatchObject({ id: 'connect.login', params: { state: 'none' } });
    const kept = Object.keys((rt.publish.store.targetFor(projectId, 'live', 'app'))!.wizard.answers);
    expect(kept).toEqual(answered.filter((id) => id !== 'review.plan'));
  });

  it('Sign In Again: a folder signed in to another account offers it, and Use This Account takes it for the target', async () => {
    await liveSetUp();
    await stopRuntime();
    fake.connection = { ok: false, account: { id: 'acct_other', name: 'Other Account' }, scopes: [], error: { reason: 'login_expired', params: { cause: 'other_account' } } };
    await startRuntime(fake);
    const view = await draft('live');
    expect(view.question).toMatchObject({ id: 'connect.login', params: { state: 'done', account: 'Other Account' } });
    fake.connection = { ok: true, account: { id: 'acct_other', name: 'Other Account' } };

    const next = await reply('live', 'connect.login', 'use_this');

    expect(accountRefOf('live')).toMatchObject({ id: 'acct_other', name: 'Other Account' });
    expect(next.question.id).toBe('review.plan');
  });
});

describe('standing rules take effect (Ruling 95)', { timeout: 60_000 }, () => {
  const rule = async (targetId: string): Promise<any> => json(await post('/api/publish/rules', { targetId, costLimit: { amount: 0, currency: 'EUR', period: 'month' } }));

  it('probe C: a plan a rule covers says so, starts without an approval, and its run and card say it was the rule', async () => {
    await walk('live', 'review.plan');
    const first = await approve();
    await untilRun(first.runId, 'succeeded');
    const targetId = (await overviewTarget('live')).id;
    const made = await rule(targetId);
    writeFileSync(join(repo, 'README.md'), '# the next version\n');
    await commit(repo, 'the next version');
    fake.script = { 'fake.preflight': [ok], 'fake.build': [ok], 'fake.release': [releaseOf(2)], 'fake.verify': [ok] };

    const plan = await json(await post(`/api/publish/targets/${targetId}/plans`, { kind: 'publish' }));
    expect(plan.coveredByRule).toBe(made.id);
    expect((await json(await get(`/api/publish/plans/${plan.id}`))).coveredByRule).toBe(made.id);

    // No approve call: the start is what the page sends. A double click sends it twice with the same key.
    const key = { 'Idempotency-Key': `publish-run:${plan.id}:${plan.planHash.slice(0, 16)}` };
    const [once, twice] = await Promise.all([1, 2].map(() => post(`/api/publish/plans/${plan.id}/runs`, { planHash: plan.planHash }, key)));
    expect(once!.status, await once!.clone().text()).toBe(200);
    expect(twice!.status).toBe(200);
    const run = await json(once!);
    expect((await json(twice!)).id).toBe(run.id);
    await untilRun(run.id, 'succeeded');

    expect(rt.db.prepare('SELECT scope, rule_id FROM deployment_approvals WHERE plan_id = ?').all(plan.id)).toEqual([{ scope: 'rule', rule_id: made.id }]);
    expect(rt.db.prepare('SELECT id FROM deployment_runs WHERE plan_id = ?').all(plan.id)).toHaveLength(1);
    expect((await json(await get(`/api/publish/runs/${run.id}`))).approval).toBe('rule');
    expect((await json(await get(`/api/publish/runs/${first.runId}`))).approval).toBe('plan');
    expect((await overviewTarget('live')).lastPublish).toMatchObject({ runId: run.id, approval: 'rule' });
  });

  it('a rule does not start a plan that warns of an existing Vercel project: the summary shows and the click is needed (Ruling 104)', async () => {
    await walk('live', 'review.plan');
    const first = await approve();
    await untilRun(first.runId, 'succeeded');
    const targetId = (await overviewTarget('live')).id;
    const made = await rule(targetId);
    writeFileSync(join(repo, 'README.md'), '# after a rename\n');
    await commit(repo, 'after a rename');
    const draftPlan = fake.plan.bind(fake);
    fake.plan = async (input) => ({ ...(await draftPlan(input)), warnings: [{ code: 'vercel_project_exists', params: { name: 'shop' } }] });

    const plan = await json(await post(`/api/publish/targets/${targetId}/plans`, { kind: 'publish' }));

    expect(plan.warnings).toEqual([{ code: 'vercel_project_exists', params: { name: 'shop' } }]);
    expect(plan.coveredByRule).toBeNull();
    const refused = await post(`/api/publish/plans/${plan.id}/runs`, { planHash: plan.planHash }, { 'Idempotency-Key': `run-${plan.id}` });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as any).error.details).toEqual({ reason: 'not_approved' });
    // With the click it runs; the rule is still there for a plan nobody needs to look at.
    expect((await post(`/api/publish/plans/${plan.id}/approve`, { planHash: plan.planHash })).status).toBe(200);
    expect((await post(`/api/publish/plans/${plan.id}/runs`, { planHash: plan.planHash }, { 'Idempotency-Key': `run-${plan.id}` })).status).toBe(200);
    expect(made.id).toEqual(expect.any(String));
  });

  it('a plan whose only warning is about changes that are not committed is still covered', async () => {
    await walk('live', 'review.plan');
    const first = await approve();
    await untilRun(first.runId, 'succeeded');
    const targetId = (await overviewTarget('live')).id;
    const made = await rule(targetId);
    writeFileSync(join(repo, 'notes.txt'), 'not committed\n');

    const plan = await json(await post(`/api/publish/targets/${targetId}/plans`, { kind: 'publish' }));

    expect(plan.warnings).toEqual([{ code: 'uncommitted_changes' }]);
    expect(plan.coveredByRule).toBe(made.id);
  });

  it('a first Live publish is never covered, and a plan without a rule neither', async () => {
    const view = await walk('live', 'review.plan');
    expect((await json(await get(`/api/publish/plans/${view.question.params.planId}`))).coveredByRule).toBeNull();
    await rule(view.targetId);

    const plan = await json(await post(`/api/publish/targets/${view.targetId}/plans`, { kind: 'publish' }));

    expect(plan.coveredByRule).toBeNull();
    const refused = await post(`/api/publish/plans/${plan.id}/runs`, { planHash: plan.planHash }, { 'Idempotency-Key': `run-${plan.id}` });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as any).error.details).toEqual({ reason: 'not_approved' });
  });
});

describe('another account owns other projects (Ruling 104, N3)', { timeout: 60_000 }, () => {
  const mismatch = { code: 'vercel_project_mismatch', params: { name: 'shop' } };

  /** Vercel's rule (adapters/vercel.ts): a target that holds a project id other than the project found under its name is blocked. */
  function projectOf(accountProject: string): void {
    const draftPlan = fake.plan.bind(fake);
    fake.plan = async (input) => {
      const made = await draftPlan(input);
      const held = input.target.remoteResourceId;
      return held !== null && held !== accountProject ? { ...made, blockers: [...made.blockers, mismatch] } : made;
    };
  }

  const confirming = (id: string): StepOutcome => ({ state: 'succeeded', remoteResourceId: id });

  async function publishAgain(targetId: string): Promise<any> {
    fake.script = { 'fake.preflight': [confirming('prj_new')], 'fake.build': [ok], 'fake.release': [released], 'fake.verify': [ok] };
    const plan = await json(await post(`/api/publish/targets/${targetId}/plans`, { kind: 'publish' }));
    expect(plan.blockers, JSON.stringify(plan.blockers)).toEqual([]);
    expect((await post(`/api/publish/plans/${plan.id}/approve`, { planHash: plan.planHash })).status).toBe(200);
    const run = await json(await post(`/api/publish/plans/${plan.id}/runs`, { planHash: plan.planHash }, { 'Idempotency-Key': `run-${plan.id}` }));
    await untilRun(run.id, 'succeeded');
    return run;
  }

  it('Use This Account on a folder signed in to another account lets go of the old account\'s project: the next two Live plans have no vercel_project_mismatch', async () => {
    fake.script['fake.preflight'] = [confirming('prj_old')];
    await walk('live', 'review.plan');
    await untilRun((await approve()).runId, 'succeeded');
    const live = rt.publish.store.targetFor(projectId, 'live', 'app')!;
    expect(live.remoteResourceId).toBe('prj_old');
    projectOf('prj_new');
    await stopRuntime();
    fake.connection = { ok: false, account: { id: 'acct_other', name: 'Other Account' }, scopes: [], error: { reason: 'login_expired', params: { cause: 'other_account' } } };
    await startRuntime(fake);
    expect((await draft('live')).question).toMatchObject({ id: 'connect.login', params: { state: 'done', account: 'Other Account' } });
    fake.connection = { ok: true, account: { id: 'acct_other', name: 'Other Account' } };

    await reply('live', 'connect.login', 'use_this');

    expect(accountRefOf('live')).toMatchObject({ id: 'acct_other' });
    expect(rt.publish.store.target(live.id)?.remoteResourceId).toBeNull();
    // The first publish into the other account creates the project there; the plan after it finds that project, not the old one.
    await publishAgain(live.id);
    expect(rt.publish.store.target(live.id)?.remoteResourceId).toBe('prj_new');
    await publishAgain(live.id);
  });

  it('the same account keeps its project id', async () => {
    fake.script['fake.preflight'] = [confirming('prj_old')];
    await walk('live', 'review.plan');
    await untilRun((await approve()).runId, 'succeeded');
    const live = rt.publish.store.targetFor(projectId, 'live', 'app')!;

    await draft('live');

    expect(rt.publish.store.target(live.id)?.remoteResourceId).toBe('prj_old');
  });
});

describe('Try Again on a plan blocker makes a fresh plan (Ruling 103)', { timeout: 60_000 }, () => {
  const NETWORK = { code: 'provider_check_failed', params: { provider: 'vercel', reason: 'network' } };

  /** From now on the fake plans with `blockers`, until the returned function lets the provider answer. */
  function providerDown(blockers: Array<{ code: string; params?: Record<string, string> }>): () => void {
    const draftPlan = fake.plan.bind(fake);
    let down = true;
    fake.plan = async (input) => {
      const made = await draftPlan(input);
      return down ? { ...made, blockers: [...made.blockers, ...blockers] } : made;
    };
    return () => {
      down = false;
    };
  }

  it('a provider_check_failed blocker, then the provider answers: reading the draft keeps the plan, Try Again shows a plan without the blocker', async () => {
    const answers = providerDown([NETWORK]);
    const blocked = await walk('live', 'review.plan');
    const planId = blocked.question.params.planId;
    expect((await json(await get(`/api/publish/plans/${planId}`))).blockers).toEqual([NETWORK]);
    answers();

    // The plan is kept while nothing changed: the provider is not asked again by a plain read.
    expect((await draft('live')).question.params.planId).toBe(planId);

    const renewed = await json(await post(draftPath('live', '/plan/renew'), {}));

    expect(renewed.question.id).toBe('review.plan');
    expect(renewed.question.params.planId).not.toBe(planId);
    expect((await json(await get(`/api/publish/plans/${renewed.question.params.planId}`))).blockers).toEqual([]);
    expect((await json(await get(`/api/publish/plans/${planId}`))).state).toBe('superseded');
    // The new plan is the one kept from now on.
    expect((await draft('live')).question.params.planId).toBe(renewed.question.params.planId);
  });

  it('a name blocker (Edit Setup…) asks the provider again too, so a name freed since is not held against the person', async () => {
    const answers = providerDown([{ code: 'vercel_project_mismatch', params: { name: 'shop' } }]);
    const blocked = await walk('live', 'review.plan');
    answers();

    const renewed = await json(await post(draftPath('live', '/plan/renew'), {}));

    expect(renewed.question.params.planId).not.toBe(blocked.question.params.planId);
    expect((await json(await get(`/api/publish/plans/${renewed.question.params.planId}`))).blockers).toEqual([]);
  });

  it('asks nothing of a draft that is not on its plan screen, and starts no plan', async () => {
    const first = await settledDraft('live');
    expect(first.question.id).toBe('project.summary');
    const plans = count('deployment_plans');

    const view = await json(await post(draftPath('live', '/plan/renew'), {}));

    expect(view.question.id).toBe('project.summary');
    expect(count('deployment_plans')).toBe(plans);
  });
});

describe('the Test target reads what it shares with Live when it is planned (Ruling 99, M7)', { timeout: 60_000 }, () => {
  function configurationOf(environment: string): any {
    return JSON.parse((rt.db.prepare("SELECT configuration FROM deployment_targets WHERE project_id = ? AND environment = ? AND state != 'archived'").get(projectId, environment) as { configuration: string }).configuration);
  }

  it('a Vercel project renamed in Live is the project the next Test plan publishes to, and its old project id is let go', async () => {
    await walk('live', 'review.plan');
    const { runId } = await approve();
    await untilRun(runId, 'succeeded');
    const live = rt.publish.store.targetFor(projectId, 'live', 'app')!;
    const test = rt.publish.store.targetFor(projectId, 'test', 'app')!;
    expect(configurationOf('test').projectName).toBe('shop');
    // A run confirmed the old project (M5).
    rt.publish.store.updateTarget(live.id, { remoteResourceId: 'prj_old' });
    rt.publish.store.updateTarget(test.id, { remoteResourceId: 'prj_old' });

    // Rename in Live's setup: back to the project name, a new one, and on to the plan.
    let view = await draft('live');
    while (view.question.id !== 'connect.project') view = await json(await post(draftPath('live', '/back'), { version: view.version }));
    await reply('live', 'connect.project', 'Shop Two');
    await walk('live', 'review.plan');
    expect(configurationOf('live').projectName).toBe('shop-two');
    expect(rt.publish.store.target(live.id)?.remoteResourceId).toBeNull();

    expect((await post(draftPath('test', '/values/local-env'), {})).status).toBe(200);
    const planned: DeploymentTarget[] = [];
    const draftPlan = fake.plan.bind(fake);
    fake.plan = async (input) => {
      planned.push(input.target);
      return draftPlan(input);
    };
    const plan = await json(await post(`/api/publish/targets/${test.id}/plans`, { kind: 'publish' }));

    expect(plan.blockers).toEqual([]);
    expect(planned.at(-1)).toMatchObject({ id: test.id, configuration: { projectName: 'shop-two' }, remoteResourceId: null });
    expect(configurationOf('test')).toMatchObject({ projectName: 'shop-two', followsLive: true });
    expect(accountRefOf('test')).toEqual(accountRefOf('live'));
  });
});

describe('an analysis that cannot start (Ruling 99, M1)', { timeout: 60_000 }, () => {
  it('a refused start is kept as a failed analysis with its reason, is never started again by itself, and Try Again starts it', async () => {
    await git(repo, ['branch', '-m', 'main', 'renamed']);

    let view: any;
    await until(async () => {
      view = await draft();
      return view.notices.some((notice: any) => notice.code === 'analysis_failed');
    }, 'the refusal to show', 10_000);

    expect(view.question.id).toBe('project.analyzing');
    expect(view.notices).toContainEqual({ code: 'analysis_failed', params: { reason: 'no_commit' } });
    expect(rt.db.prepare('SELECT commit_sha, state, result FROM deployment_analyses').all()).toEqual([{ commit_sha: '', state: 'failed', result: JSON.stringify({ reason: 'no_commit' }) }]);
    // Looking again starts nothing: Try Again is the person's.
    for (let n = 0; n < 3; n += 1) await draft();
    await rt.publish.idle();
    expect(count('deployment_analyses')).toBe(1);

    // Try Again while the branch is still gone: refused, and said.
    const refused = await post(`/api/projects/${projectId}/publish/analysis`, {});
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as any).error.details).toEqual({ reason: 'no_commit' });

    await git(repo, ['branch', '-m', 'renamed', 'main']);
    expect((await post(`/api/projects/${projectId}/publish/analysis`, {})).status).toBe(200);
    const after = await settledDraft();
    expect(after.question.id).toBe('project.summary');
    expect(after.notices.map((notice: any) => notice.code)).not.toContain('analysis_failed');
  });
});

describe('domains over the API (M2, Task 8)', { timeout: 30_000 }, () => {
  // The real resolvers, TLS and fetch the domain modules fall back on throw here: no test asks the internet.
  let network: Array<{ mock: { calls: unknown[] } }>;
  beforeEach(() => {
    const refuse = (): never => {
      throw new Error('a test reached real DNS, TLS or fetch');
    };
    network = [
      vi.spyOn(defaultDnsDeps, 'resolver').mockImplementation(refuse), vi.spyOn(defaultDetectDeps, 'resolver').mockImplementation(refuse),
      vi.spyOn(defaultDetectDeps, 'fetch').mockImplementation(refuse), vi.spyOn(defaultTlsDeps, 'connect').mockImplementation(refuse),
      vi.spyOn(defaultTlsDeps, 'fetch').mockImplementation(refuse),
    ];
  });
  // This describe's after-hook runs before the file's: the runtime is stopped here first, so what ran in the
  // background until then is counted, and the guard stays in place while anything still runs.
  afterEach(async () => {
    await stopRuntime();
    await rt.publish.idle();
    expect(network.map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0, 0, 0]);
    vi.restoreAllMocks();
  });

  /** A Live target that published (its provider project is known), with its analysis, set up without the wizard. */
  function liveTarget(): DeploymentTarget {
    const analysis = rt.publish.store.saveAnalysis({
      projectId, commitSha: 'a'.repeat(40), state: 'done',
      result: { envNames: [], healthPath: { value: '/', source: 'detected', certainty: 'sure', evidence: [] } } as unknown as Json,
    });
    return rt.publish.store.createTarget({ projectId, environment: 'live', provider: 'vercel', state: 'ready', remoteResourceId: 'prj_1', analysisId: analysis.id });
  }

  const created = async (body: unknown, headers: Record<string, string> = {}) => post('/api/domain-bindings', body, headers);

  it('POST /api/domain-bindings answers at once without facts; the detection fills them in, and the overview lists the binding', async () => {
    const target = liveTarget();
    const test = rt.publish.store.createTarget({ projectId, environment: 'test', provider: 'vercel', state: 'ready', remoteResourceId: 'prj_1' });

    const res = await created({ targetId: target.id, domain: 'https://www.Pelda.HU/' }, { 'Idempotency-Key': 'domain-key-0001' });
    const text = await res.text();
    expect(res.status, text).toBe(201);
    const view = JSON.parse(text);
    expect(view).toMatchObject({ targetId: target.id, projectId, host: 'pelda.hu', kind: 'apex', primary: true, attachState: 'not_attached', facts: null });

    // A retried click gets the same answer, and no second binding.
    const again = await created({ targetId: target.id, domain: 'https://www.Pelda.HU/' }, { 'Idempotency-Key': 'domain-key-0001' });
    expect(again.headers.get('idempotent-replay')).toBe('true');
    expect(await again.text()).toBe(text);
    expect(count('domain_bindings')).toBe(1);

    await until(async () => (await json(await get(`/api/domain-bindings/${view.id}`))).detection === 'done', 'the detection');
    expect((await json(await get(`/api/domain-bindings/${view.id}`))).facts).toEqual(factsFor('pelda.hu'));
    const overview = await json(await get(overviewPath()));
    expect(overview.domains.map((binding: any) => binding.id)).toEqual([view.id]);
    const events = (await json(await get(`/api/events?projectId=${projectId}`))) as any[];
    expect(events.filter((event) => event.type === 'domain.binding_changed').map((event) => event.payload))
      .toContainEqual({ bindingId: view.id, targetId: target.id, attachState: 'not_attached', dnsState: 'unknown', tlsState: 'unknown', couldNotCheck: false, https: [] });

    // Refusals: a body with more than it takes, a Test target, a host bound already, a name nobody has.
    expect((await created({ targetId: target.id, domain: 'shop.pelda.hu', extra: 1 })).status).toBe(400);
    const testOnly = await created({ targetId: test.id, domain: 'shop.pelda.hu' });
    expect(testOnly.status).toBe(400);
    expect(((await testOnly.json()) as any).error).toMatchObject({ code: 'validation_error', message: m.srv_publish_domain_live_only() });
    const taken = await created({ targetId: target.id, domain: 'pelda.hu' });
    expect(taken.status).toBe(409);
    const nowhere = await created({ targetId: target.id, domain: 'nincs-ilyen.hu' });
    expect(((await nowhere.json()) as any).error).toMatchObject({ code: 'validation_error', message: m.srv_publish_domain_not_found({ domain: 'nincs-ilyen.hu' }) });
    expect((await get('/api/domain-bindings/no-such-binding')).status).toBe(404);
  });

  it('plans, Check Again and Make Primary', async () => {
    const target = liveTarget();
    const view = await json(await created({ targetId: target.id, domain: 'pelda.hu' }));
    await rt.publish.idle();

    const res = await post(`/api/domain-bindings/${view.id}/plans`, { action: 'connect' });
    const plan = await json(res);
    expect(res.status, JSON.stringify(plan)).toBe(200);
    expect(plan).toMatchObject({ kind: 'dns', targetId: target.id, state: 'awaiting_approval', coveredByRule: null });
    expect(plan.steps.every((step: any) => step.input.bindingId === view.id && step.input.action === 'connect')).toBe(true);
    // Approved and started through the plan routes, as any plan.
    expect((await post(`/api/publish/plans/${plan.id}/approve`, { planHash: plan.planHash })).status).toBe(200);

    // The address an apex connect ends with may come with it (Ruling 16); other actions take no mode.
    expect((await post(`/api/domain-bindings/${view.id}/plans`, { action: 'connect', wwwMode: 'to_www' })).status).toBe(200);
    expect((await post(`/api/domain-bindings/${view.id}/plans`, { action: 'disconnect', wwwMode: 'to_www' })).status).toBe(400);
    expect((await post(`/api/domain-bindings/${view.id}/plans`, { action: 'buy' })).status).toBe(400);
    expect((await post(`/api/domain-bindings/${view.id}/plans`, { action: 'redirect', wwwMode: 'to_www' })).status).toBe(200);

    const checked = await post(`/api/domain-bindings/${view.id}/verify`, {});
    expect(checked.status).toBe(200);
    expect(await json(checked)).toMatchObject({ id: view.id });
    expect((await post(`/api/domain-bindings/${view.id}/verify`, { now: true })).status).toBe(400);

    // The body names what the person wants, so a second click changes nothing more. Not connected yet: www is
    // turned round at once, with no plan.
    for (let n = 0; n < 2; n += 1) {
      const primary = await post(`/api/domain-bindings/${view.id}/primary`, { primary: 'www' });
      expect(primary.status).toBe(200);
      expect(await json(primary)).toMatchObject({ binding: { id: view.id, primary: true, wwwMode: 'to_www' }, plan: null });
    }
    expect(await json(await post(`/api/domain-bindings/${view.id}/primary`, {}))).toMatchObject({ binding: { wwwMode: 'to_www' }, plan: null });
    expect((await post(`/api/domain-bindings/${view.id}/primary`, { primary: 'shop' })).status).toBe(400);
  });

  it("a domain run is never the wizard's or the card's publish run, says its kind in the run view, and blocks a publish with its own words (Ruling 13)", async () => {
    // A Live publish that went through.
    fake.script['fake.preflight'] = [{ state: 'succeeded', remoteResourceId: 'prj_fake' }];
    await walk('live', 'review.plan');
    const published = await approve();
    await untilRun(published.runId, 'succeeded');
    const liveId = (await overviewTarget('live')).id;

    // A connect of pelda.hu runs, held in its first step.
    const binding = await json(await created({ targetId: liveId, domain: 'pelda.hu' }));
    await rt.publish.idle();
    const plan = await json(await post(`/api/domain-bindings/${binding.id}/plans`, { action: 'connect' }));
    expect((await post(`/api/publish/plans/${plan.id}/approve`, { planHash: plan.planHash })).status).toBe(200);
    let finish!: () => void;
    // The fake drafts its usual steps for a domain plan too; they change nothing here.
    fake.script = {
      'fake.preflight': [() => new Promise((resolve) => {
        finish = () => resolve(ok);
      })],
      'fake.build': [ok], 'fake.release': [ok], 'fake.verify': [ok],
    };
    const domainRun = await json(await post(`/api/publish/plans/${plan.id}/runs`, { planHash: plan.planHash }, { 'Idempotency-Key': 'domain-run-0001' }));
    await until(() => typeof finish === 'function', 'the domain step');

    // The run view says what the run is about, so the page can title it and Try Again can make the right plan.
    expect(await json(await get(`/api/publish/runs/${domainRun.id}`))).toMatchObject({ kind: 'dns', subject: { bindingId: binding.id, action: 'connect' } });
    expect(await json(await get(`/api/publish/runs/${published.runId}`))).toMatchObject({ kind: 'publish', subject: null });
    // The card: the publish is the last run, the domain run is its own.
    expect(await overviewTarget('live')).toMatchObject({
      activeRun: null, lastRun: { id: published.runId, state: 'succeeded' }, domainRun: { id: domainRun.id, state: 'running', bindingId: binding.id, action: 'connect' },
    });
    expect(await json(await get(`/api/domain-bindings/${binding.id}`))).toMatchObject({ activeRunId: domainRun.id });
    // The wizard shows the plan again (no publish holds the target), never the domain run.
    const view = await draft('live');
    expect(view.runId).not.toBe(domainRun.id);
    expect(view.question.id).toBe('review.plan');
    // A publish now waits for the domain change, and says so.
    const refused = await post(draftPath('live', '/answers'), { questionId: 'review.plan', value: { approve: true, planHash: view.question.params.planHash }, version: view.version });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as any).error).toMatchObject({ code: 'conflict', message: m.srv_publish_domain_change_running(), details: { reason: 'run_active', kind: 'dns' } });

    finish();
    await untilRun(domainRun.id, 'succeeded');
    expect((await overviewTarget('live')).lastRun).toMatchObject({ id: published.runId });
  });

  it('the plan screen of the publish wizard shows the publish plan, never a domain plan made meanwhile (Ruling 12)', async () => {
    let finishRelease!: () => void;
    fake.script['fake.preflight'] = [{ state: 'succeeded', remoteResourceId: 'prj_fake' }];
    fake.script['fake.release'] = [() => new Promise((resolve) => {
      finishRelease = () => resolve(released);
    })];
    const review = await walk('live', 'review.plan');
    const view = await approve();
    await until(() => typeof finishRelease === 'function', 'the release step');
    const liveId = (await overviewTarget('live')).id;

    const binding = await rt.publish.createBinding(liveId, 'pelda.hu', 'person');
    await rt.publish.idle();
    const dnsPlan = await rt.publish.bindingPlan(binding.id, 'connect', undefined, 'person');

    expect((await draft()).question.params.planId).toBe(review.question.params.planId);
    expect(dnsPlan.id).not.toBe(review.question.params.planId);
    finishRelease();
    await untilRun(view.runId, 'succeeded');
  });
});

describe('taking a site offline through the API', { timeout: 60_000 }, () => {
  async function publishedLive(): Promise<{ live: string }> {
    await walk('live', 'review.plan');
    await untilRun((await approve()).runId, 'succeeded');
    const live = (await overviewTarget('live')).id;
    await publishThroughApi(live, { ...releaseOf(2), remoteResourceId: 'prj_1' } as StepOutcome);
    return { live };
  }

  const step = (key: string, effect: 'none' | 'destructive') => ({ key, kind: effect === 'none' ? 'preflight' as const : 'settings' as const, effect, retry: effect === 'none' ? 'safe' as const : 'reconcile' as const, abortable: effect === 'none', input: {} });

  it('needs the approval, then the page has no live site and offers a new publish', async () => {
    const { live } = await publishedLive();
    fake.takesDown = true;
    fake.planSteps = [step('fake.preflight', 'none'), step('fake.take_down', 'destructive')];
    fake.script = { 'fake.preflight': [ok], 'fake.take_down': [ok] };
    expect(await overviewTarget('live')).toMatchObject({ takeDownRefusal: null, offline: null });
    const plan = await json(await post(`/api/publish/targets/${live}/plans`, { kind: 'take_down' }));
    expect(plan).toMatchObject({ kind: 'take_down', blockers: [], coveredByRule: null });
    expect((await post(`/api/publish/plans/${plan.id}/runs`, { planHash: plan.planHash }, { 'Idempotency-Key': 'too-early' })).status).toBeGreaterThanOrEqual(400);
    expect((await post(`/api/publish/plans/${plan.id}/approve`, { planHash: plan.planHash })).status).toBe(200);
    const run = await json(await post(`/api/publish/plans/${plan.id}/runs`, { planHash: plan.planHash }, { 'Idempotency-Key': 'take-down' }));
    await until(async () => (await runState(run.id)) === 'succeeded', 'the take-down', 20_000);
    expect(await overviewTarget('live')).toMatchObject({ liveRelease: null, activeRun: null, offline: { reason: 'taken_down' } });
  });

  it('a site deleted at the provider is found when the page asks', async () => {
    const { live } = await publishedLive();
    fake.found = 'gone';
    expect(await json(await post(`/api/publish/targets/${live}/presence`, {}))).toMatchObject({ offline: { reason: 'gone' } });
    expect(await overviewTarget('live')).toMatchObject({ liveRelease: null, offline: { reason: 'gone' } });
  });
});
