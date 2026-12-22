import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError, OrqestriaClient } from '../src/client/api';
import type { DraftView, PlanApproval, PublishOverview, RunView } from '../app/publish/types';

interface Call { method: string; url: string; headers: Record<string, string>; body: unknown; rawBody: string | undefined }

const original = globalThis.fetch;
let calls: Call[];
let answer: { status?: number; body: unknown };

beforeEach(() => {
  calls = [];
  answer = { body: {} };
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const rawBody = init.body as string | undefined;
    calls.push({ method: init.method!, url, headers: init.headers as Record<string, string>, body: rawBody ? JSON.parse(rawBody) : undefined, rawBody });
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = original;
});

const client = () => new OrqestriaClient({ token: 'tok' });
const PLAN_HASH = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

describe('own-server setup API', () => {
  it('uses the authenticated target route and sends typed actions in the body', async () => {
    const c = client();
    await c.publishSshSetup('target/one');
    await c.publishSshAction('target/one', { action: 'trust', fingerprint: 'SHA256:checked' });
    expect(calls[0]).toMatchObject({ method: 'GET', url: '/api/publish/targets/target%2Fone/ssh', headers: { Authorization: 'Bearer tok' } });
    expect(calls[1]).toMatchObject({ method: 'POST', url: '/api/publish/targets/target%2Fone/ssh/actions', body: { action: 'trust', fingerprint: 'SHA256:checked' } });
  });
});
const RUN = { id: 'run-1', planId: 'plan-1', targetId: 't1', state: 'running', currentStep: null, previousReleaseId: null, releaseId: null,
  verification: null, leftBehind: [], startedAt: '2026-10-21T10:00:00.000Z', finishedAt: null };

describe('startPublishRun', () => {
  it('sends the same Idempotency-Key for the same plan, so a double click replays the first request', async () => {
    answer = { body: RUN };
    await client().startPublishRun('plan-1', PLAN_HASH);
    await client().startPublishRun('plan-1', PLAN_HASH);
    const [first, second] = calls;
    expect(first!.headers['Idempotency-Key']).toBe(`publish-run:plan-1:${PLAN_HASH.slice(0, 16)}`);
    expect(second!.headers['Idempotency-Key']).toBe(first!.headers['Idempotency-Key']);
    expect(first).toMatchObject({ method: 'POST', url: '/api/publish/plans/plan-1/runs', body: { planHash: PLAN_HASH } });
    // Same key and same body: the server's replay check sees one request twice.
    expect(second!.rawBody).toBe(first!.rawBody);
    expect(first!.headers).toMatchObject({ Authorization: 'Bearer tok', 'Content-Type': 'application/json' });
  });

  it('sends another key for another plan or another plan hash', async () => {
    await client().startPublishRun('plan-1', PLAN_HASH);
    await client().startPublishRun('plan-2', PLAN_HASH);
    await client().startPublishRun('plan-1', `${'f'.repeat(16)}${PLAN_HASH.slice(16)}`);
    const keys = calls.map((call) => call.headers['Idempotency-Key']);
    expect(new Set(keys).size).toBe(3);
  });

  it('fits the key the runtime accepts (8 to 128 of letters, digits, _ : . -)', async () => {
    await client().startPublishRun('0b8f8f58-5e0e-4b54-9a63-1b0c4d1f2a3b', PLAN_HASH);
    expect(calls[0]!.headers['Idempotency-Key']).toMatch(/^[\w:.-]{8,128}$/);
  });

  it('is the only call that sends an Idempotency-Key', async () => {
    const c = client();
    await c.publishOverview('p1');
    await c.createPublishPlan('t1', 'publish');
    await c.approvePublishPlan('plan-1', PLAN_HASH);
    await c.cancelPublishRun('run-1');
    await c.resumePublishRun('run-1');
    await c.decidePublishStep('run-1', 'upload', 'check_again');
    await c.createPublishRollbackPlan('run-1');
    await c.createPublishRule({ targetId: 't1', costLimit: { amount: 20, currency: 'EUR', period: 'month' } });
    await c.revokePublishRule('rule-1');
    await c.setPublishSecret('p1', 'live', 'app', 'API_KEY', 'sk-live-1');
    await c.publishValuesFromLocalEnv('p1', 'test', 'app');
    await c.renewPublishPlan('p1', 'live', 'app');
    expect(calls).toHaveLength(12);
    expect(calls.at(-1)).toMatchObject({ method: 'POST', url: '/api/projects/p1/publish/drafts/live/plan/renew?component=app', body: {} });
    expect(calls.filter((call) => 'Idempotency-Key' in call.headers)).toEqual([]);
  });
});

describe('setPublishSecret', () => {
  it('sends the value once, in the body, and the response carries no value', async () => {
    const value = 'fixture-only-publish-secret';
    answer = { body: { set: ['STRIPE_SECRET_KEY'] } };
    const result = await client().setPublishSecret('p1', 'live', 'app', 'STRIPE_SECRET_KEY', value);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'POST', url: '/api/projects/p1/publish/drafts/live/secrets?component=app', body: { name: 'STRIPE_SECRET_KEY', value },
    });
    // Once in the body; not in the URL and not in a header.
    expect(calls[0]!.rawBody!.split(value)).toHaveLength(2);
    expect(calls[0]!.url).not.toContain(value);
    expect(JSON.stringify(calls[0]!.headers)).not.toContain(value);
    expect(result).toEqual({ set: ['STRIPE_SECRET_KEY'] });
    expect(JSON.stringify(result)).not.toContain(value);
  });

  it('keeps nothing for a retry: no Idempotency-Key on the secret calls', async () => {
    await client().setPublishSecret('p1', 'test', 'app', 'DATABASE_URL', 'postgres://x');
    await client().publishValuesFromLocalEnv('p1', 'test', 'app');
    expect(calls.map((call) => 'Idempotency-Key' in call.headers)).toEqual([false, false]);
  });

  it('asks the server to read the local .env without sending any value', async () => {
    answer = { body: { set: ['A', 'B'] } };
    await expect(client().publishValuesFromLocalEnv('p1', 'test', 'app')).resolves.toEqual({ set: ['A', 'B'] });
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/api/projects/p1/publish/drafts/test/values/local-env?component=app', body: {} });
  });
});

describe('the wizard', () => {
  const draft = (version: number): DraftView => ({
    targetId: 't1', question: { id: 'hosting.has', phase: 'hosting', kind: 'choice', dependsOn: ['project.summary'], options: [{ value: 'yes' }, { value: 'no' }] },
    phases: [{ phase: 'project', state: 'done' }, { phase: 'hosting', state: 'current' }], canGoBack: true, version,
    environment: 'live', component: 'app', notices: [], answer: null, secrets: [], loginId: null, runId: null,
  });

  it('reads a draft of the project, environment and component', async () => {
    answer = { body: draft(3) };
    await expect(client().publishDraft('p1', 'live', 'app')).resolves.toEqual(draft(3));
    await client().publishDraft('p 2', 'test', 'web');
    expect(calls.map(({ method, url }) => ({ method, url }))).toEqual([
      { method: 'GET', url: '/api/projects/p1/publish/drafts/live?component=app' },
      { method: 'GET', url: '/api/projects/p%202/publish/drafts/test?component=web' },
    ]);
  });

  it('answerPublishQuestion sends the draft version', async () => {
    answer = { body: draft(4) };
    await expect(client().answerPublishQuestion('p1', 'live', 'app', 'hosting.has', 'yes', 3)).resolves.toEqual(draft(4));
    expect(calls[0]).toMatchObject({
      method: 'POST', url: '/api/projects/p1/publish/drafts/live/answers?component=app',
      body: { questionId: 'hosting.has', value: 'yes', version: 3 },
    });
  });

  it('answers an information or values screen with true', async () => {
    await client().answerPublishQuestion('p1', 'live', 'app', 'project.summary', true, 7);
    expect(calls[0]!.body).toEqual({ questionId: 'project.summary', value: true, version: 7 });
  });

  it('sends the plan approval as the object { approve: true, planHash }', async () => {
    const approval: PlanApproval = { approve: true, planHash: PLAN_HASH };
    answer = { body: draft(9) };
    await client().answerPublishQuestion('p1', 'live', 'app', 'review.plan', approval, 8);
    expect(calls[0]).toMatchObject({
      method: 'POST', url: '/api/projects/p1/publish/drafts/live/answers?component=app',
      body: { questionId: 'review.plan', value: { approve: true, planHash: PLAN_HASH }, version: 8 },
    });
    expect(Object.keys((calls[0]!.body as { value: object }).value).sort()).toEqual(['approve', 'planHash']);
  });

  it('goes back with the draft version', async () => {
    answer = { body: draft(5) };
    await expect(client().publishBack('p1', 'test', 'web', 4)).resolves.toEqual(draft(5));
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/api/projects/p1/publish/drafts/test/back?component=web', body: { version: 4 } });
  });

  it('surfaces a stale version as a version_conflict the wizard can reload from', async () => {
    answer = { status: 409, body: { error: { code: 'version_conflict', message: 'Changed in another window.' } } };
    const failure = await client().answerPublishQuestion('p1', 'live', 'app', 'hosting.has', 'yes', 1).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({ status: 409, code: 'version_conflict' });
  });
});

describe('overview and analysis', () => {
  it('reads the overview of a project', async () => {
    const overview: PublishOverview = { projectId: 'p1', targets: [] };
    answer = { body: overview };
    await expect(client().publishOverview('p1')).resolves.toEqual(overview);
    expect(calls[0]).toMatchObject({ method: 'GET', url: '/api/projects/p1/publish' });
  });

  it('starts the analysis of the default branch, or of a named commit, and reads it again', async () => {
    const record = { id: 'an1', projectId: 'p1', commitSha: 'abc1234', state: 'running', result: null, createdAt: '', updatedAt: '' };
    answer = { body: record };
    await expect(client().startPublishAnalysis('p1')).resolves.toEqual(record);
    await client().startPublishAnalysis('p1', 'abc1234');
    await client().publishAnalysis('p1', 'an1');
    expect(calls.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      { method: 'POST', url: '/api/projects/p1/publish/analysis', body: {} },
      { method: 'POST', url: '/api/projects/p1/publish/analysis', body: { revision: 'abc1234' } },
      { method: 'GET', url: '/api/projects/p1/publish/analysis/an1', body: undefined },
    ]);
  });
});

describe('tools and sign-in', () => {
  it('lists the tools, installs one and follows the install', async () => {
    answer = { body: { vercel: { installed: false, version: null, path: null, meetsMinimum: false } } };
    await expect(client().publishTools()).resolves.toEqual({ vercel: { installed: false, version: null, path: null, meetsMinimum: false } });
    await client().installPublishTool('vercel');
    await client().publishInstallJob('job 1');
    expect(calls.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      { method: 'GET', url: '/api/publish/tools', body: undefined },
      { method: 'POST', url: '/api/publish/tools/vercel/install', body: {} },
      { method: 'GET', url: '/api/publish/installs/job%201', body: undefined },
    ]);
  });

  it('starts a sign-in and follows it', async () => {
    answer = { body: { id: 'l1', tool: 'vercel', state: 'starting', link: null, code: null, account: null, error: null, expiresAt: '2026-10-21T10:10:00.000Z' } };
    await expect(client().startPublishLogin('vercel')).resolves.toMatchObject({ id: 'l1', state: 'starting' });
    await client().publishLogin('l1');
    await client().restartPublishLogin('l 1');
    expect(calls.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      { method: 'POST', url: '/api/publish/logins', body: { tool: 'vercel' } },
      { method: 'GET', url: '/api/publish/logins/l1', body: undefined },
      { method: 'POST', url: '/api/publish/logins/l%201/restart', body: {} },
    ]);
  });
});

describe('targets and plans', () => {
  it('validates a target and makes plans', async () => {
    answer = { body: { ok: true, account: { id: 'u1', name: 'Anna' } } };
    await expect(client().validatePublishTarget('t1')).resolves.toEqual({ ok: true, account: { id: 'u1', name: 'Anna' } });
    await client().createPublishPlan('t1', 'publish');
    await client().createPublishPlan('t1', 'rollback', 'abc1234');
    expect(calls.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      { method: 'POST', url: '/api/publish/targets/t1/validate', body: {} },
      { method: 'POST', url: '/api/publish/targets/t1/plans', body: { kind: 'publish' } },
      { method: 'POST', url: '/api/publish/targets/t1/plans', body: { kind: 'rollback', revision: 'abc1234' } },
    ]);
  });

  it('reads a plan and approves it by its hash', async () => {
    await client().publishPlan('plan-1');
    await client().approvePublishPlan('plan-1', PLAN_HASH);
    expect(calls.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      { method: 'GET', url: '/api/publish/plans/plan-1', body: undefined },
      { method: 'POST', url: '/api/publish/plans/plan-1/approve', body: { planHash: PLAN_HASH } },
    ]);
  });
});

describe('runs', () => {
  it('reads a run with its steps and its log from a line on', async () => {
    const run: RunView = { ...RUN, state: 'running', steps: [] };
    answer = { body: run };
    await expect(client().publishRun('run-1')).resolves.toEqual(run);
    answer = { body: { lines: ['a', 'b'], next: 2 } };
    await expect(client().publishRunLog('run-1')).resolves.toEqual({ lines: ['a', 'b'], next: 2 });
    await client().publishRunLog('run-1', 2);
    expect(calls.map(({ method, url }) => ({ method, url }))).toEqual([
      { method: 'GET', url: '/api/publish/runs/run-1' },
      { method: 'GET', url: '/api/publish/runs/run-1/log?after=0' },
      { method: 'GET', url: '/api/publish/runs/run-1/log?after=2' },
    ]);
  });

  it('cancels, resumes and decides', async () => {
    await client().cancelPublishRun('run-1');
    await client().resumePublishRun('run-1');
    await client().decidePublishStep('run-1', 'verify_app', 'treat_failed');
    await client().decidePublishStep('run-1', 'step/with space', 'continue');
    expect(calls.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      { method: 'POST', url: '/api/publish/runs/run-1/cancel', body: {} },
      { method: 'POST', url: '/api/publish/runs/run-1/resume', body: {} },
      { method: 'POST', url: '/api/publish/runs/run-1/steps/verify_app/decision', body: { action: 'treat_failed' } },
      { method: 'POST', url: '/api/publish/runs/run-1/steps/step%2Fwith%20space/decision', body: { action: 'continue' } },
    ]);
  });

  it('asks for a rollback plan and for the reading of a failed step', async () => {
    answer = { body: { text: null } };
    await expect(client().explainPublishFailure('run-1', 'build')).resolves.toEqual({ text: null });
    await client().createPublishRollbackPlan('run-1');
    expect(calls.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      { method: 'POST', url: '/api/publish/runs/run-1/steps/build/explain', body: {} },
      { method: 'POST', url: '/api/publish/runs/run-1/rollback-plan', body: {} },
    ]);
  });
});

describe('standing rules', () => {
  it('creates a rule with its cost limit and revokes it', async () => {
    const costLimit = { amount: 25, currency: 'EUR', period: 'month' as const };
    await client().createPublishRule({ targetId: 't1', costLimit, requireTestFirst: true, expiresAt: null });
    await client().createPublishRule({ targetId: 't1', costLimit });
    await client().revokePublishRule('rule-1');
    expect(calls.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      { method: 'POST', url: '/api/publish/rules', body: { targetId: 't1', costLimit, requireTestFirst: true, expiresAt: null } },
      { method: 'POST', url: '/api/publish/rules', body: { targetId: 't1', costLimit } },
      { method: 'DELETE', url: '/api/publish/rules/rule-1', body: undefined },
    ]);
  });
});

describe('every call', () => {
  it('goes through the shared request: token, actor, language and no Content-Type without a body', async () => {
    await client().publishOverview('p1');
    await client().startPublishRun('plan-1', PLAN_HASH);
    expect(calls[0]!.headers).toMatchObject({ Authorization: 'Bearer tok', 'X-Orqestria-Actor': 'user' });
    expect(calls[0]!.headers['Content-Type']).toBeUndefined();
    expect(calls[1]!.headers).toMatchObject({ Authorization: 'Bearer tok', 'X-Orqestria-Actor': 'user', 'Content-Type': 'application/json' });
    expect(calls[1]!.headers['Accept-Language']).toBeTruthy();
  });
});

describe('domains (M2)', () => {
  it('adds a domain as typed, reads it, plans for it, checks it again and makes it primary', async () => {
    const c = client();
    await c.createDomainBinding('t1', 'https://www.Pelda.HU/');
    await c.domainBinding('bind 1');
    await c.createDomainPlan('bind-1', 'connect');
    await c.createDomainPlan('bind-1', 'redirect', 'to_www');
    await c.checkDomainBinding('bind-1');
    await c.makeDomainPrimary('bind-1');
    await c.makeDomainPrimary('bind-1', 'www');
    expect(calls.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      { method: 'POST', url: '/api/domain-bindings', body: { targetId: 't1', domain: 'https://www.Pelda.HU/' } },
      { method: 'GET', url: '/api/domain-bindings/bind%201', body: undefined },
      { method: 'POST', url: '/api/domain-bindings/bind-1/plans', body: { action: 'connect' } },
      { method: 'POST', url: '/api/domain-bindings/bind-1/plans', body: { action: 'redirect', wwwMode: 'to_www' } },
      { method: 'POST', url: '/api/domain-bindings/bind-1/verify', body: {} },
      { method: 'POST', url: '/api/domain-bindings/bind-1/primary', body: {} },
      { method: 'POST', url: '/api/domain-bindings/bind-1/primary', body: { primary: 'www' } },
    ]);
    // A domain plan is started like any plan: only the start carries a key.
    expect(calls.every((call) => call.headers['Idempotency-Key'] === undefined)).toBe(true);
  });
});
