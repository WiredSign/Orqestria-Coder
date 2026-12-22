import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { m } from '@orqestria/i18n';
import { describe, expect, it } from 'vitest';
import { DomainError } from '../../src/errors.ts';
import type { Capabilities, ConnectionCheck } from '../../src/publish/adapters/contract.ts';
import { detectProduction } from '../../src/publish/analysis/detect.ts';
import type { EnvName, ProjectAnalysis } from '../../src/publish/analysis/types.ts';
import type { LoginSession } from '../../src/publish/login.ts';
import { checkAnswer } from '../../src/publish/service/drafts.ts';
import { emptyWizard } from '../../src/publish/store.ts';
import type { DeploymentPlan, Json, SourceRevision, WizardDraft } from '../../src/publish/types.ts';
import {
  answer,
  answerOf,
  back,
  canGoBack,
  chosenProvider,
  DEPENDS,
  nextQuestion,
  phases,
  type Question,
  type QuestionId,
  type WizardContext,
} from '../../src/publish/wizard.ts';
import { cleanup, scratchDir } from '../helpers.ts';

// ------------------------------------------------------------------ fixtures

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/publish/projects');
const REVISION: SourceRevision = { sha: 'a'.repeat(40), subject: 'Add the app', date: '2026-10-21T10:00:00Z', treeHash: 'b'.repeat(40) };
/** What the detector makes of a committed example project. Read-only: the folder is not changed. */
const projectAnalysis = (name: string): ProjectAnalysis => detectProduction(join(FIXTURES, name), REVISION);

const VERCEL: Capabilities = {
  runtimes: ['static', 'node'], features: { serverProcess: false, persistentDisk: false, workers: false, cron: false, websockets: false },
  rollback: 'code', environments: ['test', 'live'], dns: false, purchase: false,
};
const APP_PLATFORM: Capabilities = {
  runtimes: ['static', 'node', 'php', 'python'], features: { serverProcess: true, persistentDisk: false, workers: true, cron: true, websockets: true },
  rollback: 'code', environments: ['test', 'live'], dns: true, purchase: false,
};
const SSH_DOCKER: Capabilities = {
  runtimes: ['static', 'node', 'php', 'python', 'other'], features: { serverProcess: true, persistentDisk: true, workers: true, cron: true, websockets: true },
  rollback: 'code', environments: ['test', 'live'], dns: true, purchase: false,
};
const SFTP: Capabilities = { runtimes: ['static'], features: {}, rollback: 'files_limited', environments: ['test', 'live'], dns: false, purchase: false };

function aField<T>(value: T | null) {
  return { value, source: 'detected' as const, certainty: value === null ? 'unknown' as const : 'sure' as const, evidence: [] as string[] };
}

/** A static Vite site: the project the usual flow is written for. */
function anAnalysis(over: Partial<ProjectAnalysis> = {}): ProjectAnalysis {
  return {
    commitSha: 'a'.repeat(40), runtime: aField('static'), runtimeVersion: aField<string>(null), framework: aField('vite'),
    packageManager: aField('npm'), root: aField('.'), packages: [], build: aField(['npm', 'run', 'build']),
    start: aField<string[]>(null), port: aField<number>(null), outputDir: aField('dist'), needsServerProcess: aField(false),
    workers: aField<string[]>([]), cron: aField<string[]>([]), persistentFiles: aField<string[]>([]),
    database: aField<{ kind: 'postgres' | 'mysql' | 'sqlite' | 'other'; envNames: string[] }>(null), websockets: aField(false),
    envNames: [], healthPath: aField<string>(null), existingConfig: [],
    ...over,
  };
}

const env = (name: string, cls: EnvName['class'], required = true): EnvName => ({ name, required, class: cls });

/** The sign-in as the person completed it in the page: it has a link and a code. */
function aLogin(over: Partial<LoginSession> = {}): LoginSession {
  return {
    id: 'login_1', tool: 'vercel', state: 'done', link: 'https://vercel.com/oauth/device?user_code=ABCD-EFGH', code: 'ABCD-EFGH',
    account: { id: 'usr_1', name: 'Ada' }, error: null, expiresAt: '2026-10-21T10:10:00.000Z', ...over,
  };
}
/** A folder that was signed in already: done at once, no link, no code. */
const signedInAlready = (): LoginSession => aLogin({ link: null, code: null });

function aConnection(plan = 'pro', scopes: Array<{ id: string; name: string }> = [{ id: 'team_1', name: 'Acme' }]): ConnectionCheck {
  return { ok: true, account: { id: 'usr_1', name: 'Ada', plan }, scopes };
}

function aContext(over: Partial<WizardContext> = {}): WizardContext {
  return {
    environment: 'live', analysis: anAnalysis(), tool: { installed: false, meetsMinimum: false }, login: null, connection: null,
    liveAnswers: null, plan: null, secretsSet: new Set(), available: ['vercel'],
    capabilities: { vercel: VERCEL, do_app: APP_PLATFORM, ssh_docker: SSH_DOCKER, sftp: SFTP }, hasGitRemote: true,
    ...over,
  };
}

/** Everything the Connect phase needs is known: the CLI is there, the person is signed in, one team. */
const connected = (over: Partial<WizardContext> = {}): WizardContext =>
  aContext({ tool: { installed: true, meetsMinimum: true }, login: aLogin(), connection: aConnection(), ...over });

/** Saves the answers one after the other, the way the page does: each against the version the draft has now. */
function saved(draft: WizardDraft, ...given: Array<[QuestionId, Json]>): WizardDraft {
  return given.reduce((current, [id, value]) => answer(current, id, value, current.version), draft);
}

const idOf = (draft: WizardDraft, ctx: WizardContext): QuestionId => nextQuestion(draft, ctx).id;
const has = (draft: WizardDraft, id: QuestionId): boolean => Object.hasOwn(draft.answers, id);

/** Static site, no hosting yet, Vercel recommended and taken. */
const ON_VERCEL: Array<[QuestionId, Json]> = [['project.summary', true], ['hosting.has', 'no'], ['hosting.recommend', 'vercel']];

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

function refusal(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
}

// ------------------------------------------------------------------ the usual flow

describe('the question flow', () => {
  it('suggests the Vercel project name from the Orqestria project name, as an answer the person can change (Ruling 111)', () => {
    const draft = saved(emptyWizard(), ...ON_VERCEL);

    expect(nextQuestion(draft, connected({ suggestedProjectName: 'orqestria-m1-check' }))).toMatchObject({
      id: 'connect.project', kind: 'text', params: { suggested: 'orqestria-m1-check' },
    });
    // Nothing to go by: nothing is suggested.
    expect(nextQuestion(draft, connected()).params).toBeUndefined();
    // The person's own answer is what the question is done with.
    expect(idOf(saved(draft, ['connect.project', 'my-shop']), connected({ suggestedProjectName: 'orqestria-m1-check' }))).toBe('domain.choice');
  });

  it('asks one question at a time in the usual order for a static project', () => {
    let draft = emptyWizard();

    // The analysis is still running.
    const analyzing = nextQuestion(draft, aContext({ analysis: null }));
    expect(analyzing).toMatchObject({ id: 'project.analyzing', phase: 'project', kind: 'working', dependsOn: [] });

    expect(nextQuestion(draft, aContext())).toMatchObject({ id: 'project.summary', phase: 'project', kind: 'info' });
    draft = saved(draft, ['project.summary', true]);

    expect(nextQuestion(draft, aContext())).toMatchObject({
      id: 'hosting.has', phase: 'hosting', kind: 'choice', options: [{ value: 'yes' }, { value: 'no' }],
    });
    draft = saved(draft, ['hosting.has', 'no']);

    expect(idOf(draft, aContext())).toBe('hosting.recommend');
    draft = saved(draft, ['hosting.recommend', 'vercel']);

    // The CLI is not installed yet.
    const install = nextQuestion(draft, aContext());
    expect(install).toMatchObject({ id: 'connect.tool', phase: 'connect', kind: 'tool_install', params: { tool: 'vercel', state: 'missing' } });

    // Installed: the sign-in is next.
    const toolReady = { installed: true, meetsMinimum: true };
    expect(nextQuestion(draft, aContext({ tool: toolReady }))).toMatchObject({
      id: 'connect.login', phase: 'connect', kind: 'login', params: { tool: 'vercel', state: 'none' },
    });

    // Signed in, one team: the team is not asked, the Vercel project is.
    const signedIn = aContext({ tool: toolReady, login: aLogin(), connection: aConnection() });
    expect(nextQuestion(draft, signedIn)).toMatchObject({ id: 'connect.project', phase: 'connect', kind: 'text' });
    draft = saved(draft, ['connect.project', 'shop']);

    expect(nextQuestion(draft, signedIn)).toMatchObject({ id: 'domain.choice', phase: 'domain', kind: 'choice' });
    draft = saved(draft, ['domain.choice', 'test_address']);

    // No env values to ask about: the values screen is skipped.
    expect(nextQuestion(draft, signedIn)).toMatchObject({ id: 'review.plan', phase: 'review', kind: 'review' });
  });

  it('marks an outdated CLI as outdated, not missing', () => {
    const draft = saved(emptyWizard(), ...ON_VERCEL);
    expect(nextQuestion(draft, aContext({ tool: { installed: true, meetsMinimum: false } })).params).toEqual({ tool: 'vercel', state: 'outdated' });
  });

  it('known values are not asked again', () => {
    const draft = saved(emptyWizard(), ...ON_VERCEL);
    // The tool is installed and the login is done: neither question comes.
    expect(idOf(draft, connected())).toBe('connect.project');
  });

  it('asks which team only when the account has several', () => {
    const draft = saved(emptyWizard(), ...ON_VERCEL);
    const teams = [{ id: 'team_1', name: 'Acme' }, { id: 'team_2', name: 'Beta' }];
    const question = nextQuestion(draft, connected({ connection: aConnection('pro', teams) }));
    expect(question).toMatchObject({
      id: 'connect.scope', phase: 'connect', kind: 'pick',
      options: [{ value: 'team_1', label: 'Acme' }, { value: 'team_2', label: 'Beta' }],
    });
    expect(idOf(saved(draft, ['connect.scope', 'team_2']), connected({ connection: aConnection('pro', teams) }))).toBe('connect.project');
  });

  it('shows the plan again once everything is answered, and its question carries the plan to approve', () => {
    const plan = { id: 'plan_1', planHash: 'abc123' } as DeploymentPlan;
    const ctx = connected({ plan });
    const draft = saved(emptyWizard(), ...ON_VERCEL, ['connect.project', 'shop'], ['domain.choice', 'test_address'], ['review.plan', true]);
    expect(nextQuestion(draft, ctx)).toMatchObject({ id: 'review.plan', params: { planId: 'plan_1', planHash: 'abc123' } });
    // Without a plan yet, the question has no params.
    expect(nextQuestion(draft, connected()).params).toBeUndefined();
  });

  it('is the same for the same inputs, and changes neither of them', () => {
    const draft = deepFreeze(saved(emptyWizard(), ...ON_VERCEL));
    const ctx = deepFreeze(connected({ analysis: anAnalysis({ envNames: [env('STRIPE_KEY', 'person')] }) }));
    expect(nextQuestion(draft, ctx)).toEqual(nextQuestion(draft, ctx));
    expect(() => back(draft, ctx)).not.toThrow();
    expect(() => answer(draft, 'hosting.has', 'yes', draft.version)).not.toThrow();
    // The question's own arrays are copies: changing them leaves the table alone.
    nextQuestion(draft, ctx).dependsOn.push('project.summary');
    expect(DEPENDS['connect.project']).toEqual(['connect.scope']);
  });

  it('tells the page what each question depends on', () => {
    const ctx = connected();
    expect(nextQuestion(emptyWizard(), aContext({ analysis: null })).dependsOn).toEqual([]);
    expect(nextQuestion(emptyWizard(), ctx).dependsOn).toEqual(DEPENDS['project.summary']);
    const afterSummary = saved(emptyWizard(), ['project.summary', true]);
    expect(nextQuestion(afterSummary, ctx).dependsOn).toEqual(['project.summary']);
    expect(nextQuestion(saved(afterSummary, ['hosting.has', 'no']), ctx).dependsOn).toEqual(['hosting.has']);
    expect(nextQuestion(saved(emptyWizard(), ...ON_VERCEL), ctx).dependsOn).toEqual(['connect.scope']);
    // The table only names questions it knows.
    for (const parents of Object.values(DEPENDS)) for (const parent of parents) expect(Object.keys(DEPENDS)).toContain(parent);
  });
});

// ------------------------------------------------------------------ hosting

describe('the summary question (Ruling 87)', () => {
  const guess = <T>(value: T) => ({ value, source: 'agent' as const, certainty: 'guess' as const, evidence: [] as string[] });

  it('carries the summary codes and the fields that are guesses or not known', () => {
    const analysis = anAnalysis({
      runtime: aField('node'), framework: aField('next'), needsServerProcess: aField(true), start: aField<string[]>(null),
      database: guess({ kind: 'postgres' as const, envNames: ['DATABASE_URL'] }), outputDir: guess('.next'),
    });

    const question = nextQuestion(emptyWizard(), aContext({ analysis }));

    expect(question).toMatchObject({ id: 'project.summary', kind: 'info' });
    expect(JSON.parse(String(question.params?.summary))).toEqual([
      { code: 'app_node', params: { framework: 'next' } },
      { code: 'needs_server_process' },
      { code: 'needs_database', params: { kind: 'postgres', certainty: 'guess' } },
      { code: 'not_found', params: { field: 'start' } },
    ]);
    expect(question.params?.unsure).toBe('start,outputDir,database');
  });

  it('a project Orqestria is sure about has no unsure fields', () => {
    // A static site has no start command and no database: known to be none (sure), not unknown.
    const none = <T>() => ({ value: null as T | null, source: 'detected' as const, certainty: 'sure' as const, evidence: [] as string[] });
    const question = nextQuestion(emptyWizard(), aContext({ analysis: anAnalysis({ start: none<string[]>(), database: none<{ kind: 'postgres'; envNames: string[] }>() }) }));

    expect(JSON.parse(String(question.params?.summary))).toEqual([{ code: 'app_static', params: { framework: 'vite' } }]);
    expect(question.params?.unsure).toBe('');
  });
});

describe('hosting', () => {
  it('offers Vercel and shows the other hosts as not available yet', () => {
    const draft = saved(emptyWizard(), ['project.summary', true], ['hosting.has', 'no']);
    const question = nextQuestion(draft, aContext());
    expect(question.options).toEqual([
      { value: 'vercel', recommended: { code: 'static_site' } },
      { value: 'do_app', disabled: { code: 'not_yet_available' } },
      { value: 'ssh_docker', disabled: { code: 'not_yet_available' } },
      { value: 'sftp', disabled: { code: 'not_yet_available' } },
    ]);
  });

  it('lets an incompatible code win over not_yet_available', () => {
    const draft = saved(emptyWizard(), ['project.summary', true], ['hosting.has', 'no']);
    // An Express server: Vercel can adapt it (a warning), and a file host cannot run it at all.
    const question = nextQuestion(draft, aContext({ analysis: projectAnalysis('express-server') }));
    expect(question.options).toEqual([
      { value: 'vercel' },
      { value: 'do_app', disabled: { code: 'not_yet_available' } },
      { value: 'ssh_docker', disabled: { code: 'not_yet_available' } },
      { value: 'sftp', disabled: { code: 'needs_server_process' } },
    ]);
    // Vercel is not the recommendation for a server, and nothing else may be recommended yet.
    expect(question.options?.some((option) => option.recommended)).toBe(false);
  });

  it('does not check an unknown provider and only offers installed App Platform support', () => {
    const draft = saved(emptyWizard(), ['project.summary', true], ['hosting.has', 'no']);
    const bare = nextQuestion(draft, aContext({ capabilities: {} }));
    expect(bare.options?.find((option) => option.value === 'vercel')).toEqual({ value: 'vercel', recommended: { code: 'static_site' } });
    const noRemote = nextQuestion(draft, aContext({ hasGitRemote: false, available: ['vercel', 'do_app'] }));
    expect(noRemote.options?.find((option) => option.value === 'do_app')).toEqual({ value: 'do_app' });
  });

  it('asks what kind of hosting, then which provider, when the person has hosting already', () => {
    let draft = saved(emptyWizard(), ['project.summary', true], ['hosting.has', 'yes']);
    expect(nextQuestion(draft, aContext())).toMatchObject({
      id: 'hosting.kind', phase: 'hosting', kind: 'choice',
      options: [
        { value: 'provider_account' },
        { value: 'own_server', disabled: { code: 'not_yet_available' } },
        { value: 'file_hosting', disabled: { code: 'not_yet_available' } },
      ],
    });
    draft = saved(draft, ['hosting.kind', 'provider_account']);
    expect(nextQuestion(draft, aContext())).toMatchObject({
      id: 'hosting.provider', phase: 'hosting', kind: 'choice',
      options: [{ value: 'vercel' }, { value: 'do_app', disabled: { code: 'not_yet_available' } }],
    });
    draft = saved(draft, ['hosting.provider', 'vercel']);
    expect(idOf(draft, aContext())).toBe('connect.tool');
  });

  it('needs no provider question for an own server or file hosting: the kind names the provider', () => {
    const own = saved(emptyWizard(), ['project.summary', true], ['hosting.has', 'yes'], ['hosting.kind', 'own_server']);
    // An own server now has a dedicated, server-verified setup screen.
    expect(idOf(own, aContext())).toBe('connect.ssh');
    const files = saved(emptyWizard(), ['project.summary', true], ['hosting.has', 'yes'], ['hosting.kind', 'file_hosting']);
    expect(idOf(files, aContext())).toBe('connect.files');
  });

  it('offers file hosting when its adapter is installed and skips separate domain setup after its verified address', () => {
    const draft = saved(emptyWizard(), ['project.summary', true], ['hosting.has', 'yes']);
    const ctx = aContext({ available: ['vercel', 'sftp'] });
    expect(nextQuestion(draft, ctx).options).toContainEqual({ value: 'file_hosting' });
    const selected = saved(draft, ['hosting.kind', 'file_hosting']);
    expect(nextQuestion(selected, ctx)).toMatchObject({ id: 'connect.files', kind: 'file_setup', params: { ready: 0 } });
    const ready = saved(selected, ['connect.files', true]);
    expect(idOf(ready, { ...ctx, fileReady: true })).not.toBe('domain.choice');
    expect(idOf(ready, { ...ctx, fileReady: false })).toBe('connect.files');
  });
});

describe('when no host can take the project (Ruling 68)', () => {
  const afterNo = () => saved(emptyWizard(), ['project.summary', true], ['hosting.has', 'no']);
  const afterYes = () => saved(emptyWizard(), ['project.summary', true], ['hosting.has', 'yes']);

  it('says so for a Laravel project, with the reasons, instead of a question nobody can answer', () => {
    const ctx = aContext({ analysis: projectAnalysis('laravel-app') });
    const question = nextQuestion(afterNo(), ctx);
    expect(question).toMatchObject({ id: 'hosting.unavailable', phase: 'hosting', kind: 'info', dependsOn: ['hosting.has'] });
    expect(question.options).toBeUndefined();
    // Vercel cannot run it; the others are not offered yet; SFTP cannot run it either. Each reason once.
    expect(question.params).toEqual({ reasons: 'needs_server_process,not_yet_available' });
  });

  it('says so on the "I have hosting" route too', () => {
    const question = nextQuestion(afterYes(), aContext({ analysis: projectAnalysis('laravel-app') }));
    expect(question).toMatchObject({ id: 'hosting.unavailable', phase: 'hosting', kind: 'info', params: { reasons: 'needs_server_process,not_yet_available' } });
  });

  it('says so for an Express server that also needs web sockets, and names what stops Vercel', () => {
    const sockets: ProjectAnalysis = { ...projectAnalysis('express-server'), websockets: aField(true) };
    const question = nextQuestion(afterNo(), aContext({ analysis: sockets }));
    expect(question).toMatchObject({ id: 'hosting.unavailable', kind: 'info' });
    // Vercel would only warn about the server; the web sockets are what stop it.
    expect(question.params).toEqual({ reasons: 'needs_websockets,not_yet_available,needs_server_process' });
  });

  it('does not stop an Express server that Vercel can host with a warning', () => {
    const question = nextQuestion(afterNo(), aContext({ analysis: projectAnalysis('express-server') }));
    expect(question.id).toBe('hosting.recommend');
    expect(question.options?.find((option) => option.value === 'vercel')).toEqual({ value: 'vercel' });
  });

  it('is not an answerable question: saving something for it does not move on', () => {
    const ctx = aContext({ analysis: projectAnalysis('laravel-app') });
    const draft = answer(afterNo(), 'hosting.unavailable', true, afterNo().version);
    expect(idOf(draft, ctx)).toBe('hosting.unavailable');
  });

  it('goes back to the hosting question, and the way forward is the same again', () => {
    const ctx = aContext({ analysis: projectAnalysis('laravel-app') });
    let draft = afterNo();
    expect(canGoBack(draft, ctx, 'hosting.unavailable')).toBe(true);
    draft = back(draft, ctx, 'hosting.unavailable');
    expect(nextQuestion(draft, ctx).id).toBe('hosting.has');
    // The other answer ends in the same place.
    draft = answer(draft, 'hosting.has', 'yes', draft.version);
    expect(idOf(draft, ctx)).toBe('hosting.unavailable');
    draft = back(draft, ctx, 'hosting.unavailable');
    expect(nextQuestion(draft, ctx).id).toBe('hosting.has');
  });

  it('leaves a host that was chosen already alone, and a provider question that still has a way on', () => {
    const ctx = aContext({ analysis: projectAnalysis('laravel-app') });
    const chosen = saved(afterNo(), ['hosting.recommend', 'ssh_docker']);
    expect(idOf(chosen, ctx)).toBe('connect.ssh');
    // A static site can use Vercel on either route.
    expect(idOf(afterYes(), aContext())).toBe('hosting.kind');
  });

  it('is not carried over from Live: a Test wizard that already knows its host is not stopped', () => {
    const ctx = aContext({
      environment: 'test', analysis: projectAnalysis('laravel-app'),
      liveAnswers: { 'project.summary': true, 'hosting.has': 'no', 'hosting.recommend': 'ssh_docker' },
    });
    expect(idOf(emptyWizard(), ctx)).toBe('connect.ssh');
  });
});

// ------------------------------------------------------------------ the business question (D37)

describe('the business question', () => {
  const hobby = (plan: string) => connected({ connection: aConnection(plan) });

  it('appears only on Hobby', () => {
    const draft = saved(emptyWizard(), ...ON_VERCEL);
    expect(nextQuestion(draft, hobby('hobby'))).toMatchObject({
      id: 'hosting.business', phase: 'hosting', kind: 'choice', options: [{ value: 'personal' }, { value: 'business' }],
    });
    // The comparison ignores case.
    expect(idOf(draft, hobby('Hobby'))).toBe('hosting.business');
    // Another plan, an account without a plan, and no connection yet: not asked.
    expect(idOf(draft, hobby('pro'))).toBe('connect.project');
    expect(idOf(draft, connected({ connection: { ok: true, account: { id: 'u', name: 'Ada' } } }))).toBe('connect.project');
    expect(idOf(draft, connected({ connection: null }))).toBe('connect.project');
  });

  it('is asked once, and the answer moves the flow on', () => {
    const draft = saved(emptyWizard(), ...ON_VERCEL);
    expect(idOf(saved(draft, ['hosting.business', 'business']), hobby('hobby'))).toBe('connect.project');
  });

  it('is not asked when the chosen provider is not Vercel', () => {
    const draft = saved(emptyWizard(), ['project.summary', true], ['hosting.has', 'yes'], ['hosting.kind', 'provider_account'], ['hosting.provider', 'do_app']);
    // App Platform uses its own account and resource setup.
    expect(idOf(draft, hobby('hobby'))).toBe('connect.do');
  });

  it('is cleared when the provider changes, and not when something after it does', () => {
    let draft = saved(emptyWizard(), ...ON_VERCEL, ['hosting.business', 'personal'], ['connect.project', 'shop']);
    expect(saved(draft, ['connect.project', 'other']).answers['hosting.business']).toBe('personal');
    draft = saved(draft, ['hosting.recommend', 'do_app']);
    expect(has(draft, 'hosting.business')).toBe(false);
  });
});

// ------------------------------------------------------------------ Back and changing answers

describe('Back and answers', () => {
  it('keeps the answer when the person goes back', () => {
    let draft = saved(emptyWizard(), ['project.summary', true], ['hosting.has', 'no']);
    expect(idOf(draft, aContext())).toBe('hosting.recommend');
    draft = back(draft, aContext());
    expect(draft.answers['hosting.has']).toBe('no');
    expect(nextQuestion(draft, aContext()).id).toBe('hosting.has');
  });

  it('goes back one answered question at a time, and stops at the first', () => {
    const ctx = aContext();
    let draft = saved(emptyWizard(), ['project.summary', true], ['hosting.has', 'no']);
    expect(canGoBack(draft, ctx)).toBe(true);
    draft = back(draft, ctx);
    expect(draft.current).toBe('hosting.has');
    expect(canGoBack(draft, ctx)).toBe(true);
    draft = back(draft, ctx);
    expect(draft.current).toBe('project.summary');
    expect(nextQuestion(draft, ctx).id).toBe('project.summary');
    // Nothing before the first answered question.
    expect(canGoBack(draft, ctx)).toBe(false);
    expect(back(draft, ctx)).toBe(draft);
    expect(canGoBack(emptyWizard(), ctx)).toBe(false);
    expect(back(emptyWizard(), ctx)).toEqual(emptyWizard());
  });

  it('goes back from the question on screen, also when that question is an answered one', () => {
    // Approved: the plan is on screen and is the last answer. Back goes to the domain, not to the plan again.
    const approved = saved(emptyWizard(), ...ON_VERCEL, ['connect.project', 'shop'], ['domain.choice', 'test_address'], ['review.plan', true]);
    const ctx = aContext();
    expect(back(approved, ctx).current).toBe('review.plan');
    expect(canGoBack(approved, ctx, 'review.plan')).toBe(true);
    expect(back(approved, ctx, 'review.plan').current).toBe('domain.choice');

    // "Use another account" is stored and the login question stays: Back leaves it for the question before.
    const another = saved(emptyWizard(), ...ON_VERCEL, ['connect.login', 'use_another']);
    expect(back(another, ctx, 'connect.login').current).toBe('hosting.recommend');

    // An open question (not in the history) goes back to the last answer, as without it.
    const open = saved(emptyWizard(), ...ON_VERCEL);
    expect(back(open, ctx, 'connect.project')).toEqual(back(open, ctx));
    // The first question has nothing before it.
    expect(canGoBack(saved(emptyWizard(), ['project.summary', true]), ctx, 'project.summary')).toBe(false);
  });

  it('goes back past a values screen that has nothing left to show, all the way to the start', () => {
    const analysis = anAnalysis({ envNames: [env('STRIPE_KEY', 'person')] });
    // The value is set now: review.values is in the history, but it no longer applies.
    const ctx = connected({ analysis, secretsSet: new Set(['STRIPE_KEY']) });
    let draft = saved(emptyWizard(), ...ON_VERCEL, ['connect.project', 'shop'], ['domain.choice', 'test_address'], ['review.values', true]);
    let shown = nextQuestion(draft, ctx).id;
    expect(shown).toBe('review.plan');

    const walked: QuestionId[] = [];
    for (let step = 0; step < 10 && canGoBack(draft, ctx, shown); step += 1) {
      draft = back(draft, ctx, shown);
      shown = nextQuestion(draft, ctx).id;
      walked.push(shown);
    }
    expect(walked).toEqual(['domain.choice', 'connect.project', 'hosting.recommend', 'hosting.has', 'project.summary']);
    expect(canGoBack(draft, ctx, shown)).toBe(false);
  });

  it('skips the business question once the account is not on Hobby any more', () => {
    const draft = saved(emptyWizard(), ...ON_VERCEL, ['hosting.business', 'personal'], ['connect.project', 'shop']);
    const pro = connected();
    expect(idOf(draft, pro)).toBe('domain.choice');
    const toProject = back(draft, pro);
    expect(toProject.current).toBe('connect.project');
    expect(back(toProject, pro).current).toBe('hosting.recommend');
    // On Hobby it is a screen of the flow, and Back stops at it.
    expect(back(toProject, connected({ connection: aConnection('hobby') })).current).toBe('hosting.business');
  });

  it('skips the team question once the list shrank to one team', () => {
    const draft = saved(emptyWizard(), ...ON_VERCEL, ['connect.scope', 'team_2'], ['connect.project', 'shop']);
    const oneTeam = connected();
    const toProject = back(draft, oneTeam);
    expect(toProject.current).toBe('connect.project');
    expect(back(toProject, oneTeam).current).toBe('hosting.recommend');
    const teams = connected({ connection: aConnection('pro', [{ id: 'team_1', name: 'Acme' }, { id: 'team_2', name: 'Beta' }]) });
    expect(back(toProject, teams).current).toBe('connect.scope');
  });

  it('cannot go back when no earlier answered question applies', () => {
    // A Test wizard takes the host from Live and has answered only the business question itself.
    const live = { 'project.summary': true, 'hosting.has': 'no', 'hosting.recommend': 'vercel' } satisfies Record<string, Json>;
    const stored = { version: 4, answers: { 'hosting.business': 'personal' }, history: ['hosting.business'], current: null } satisfies WizardDraft;
    const pro = connected({ environment: 'test', liveAnswers: live });
    expect(canGoBack(stored, pro)).toBe(false);
    expect(back(stored, pro)).toBe(stored);
    // Where the question applies (the account is on Hobby), it is there to go back to.
    expect(canGoBack(stored, { ...pro, connection: aConnection('hobby') })).toBe(true);
  });

  it('drops a stored plan approval when any other question is answered, even with the same answer (Ruling 69)', () => {
    const approved = saved(emptyWizard(), ...ON_VERCEL, ['connect.project', 'shop'], ['domain.choice', 'test_address'], ['review.plan', true]);
    const again = answer(approved, 'domain.choice', 'test_address', approved.version);
    expect(has(again, 'review.plan')).toBe(false);
    expect(again.history).toEqual(['project.summary', 'hosting.has', 'hosting.recommend', 'connect.project', 'domain.choice']);
    expect(idOf(again, connected())).toBe('review.plan');
    // Answering the plan itself keeps everything and records the approval.
    const reapproved = answer(again, 'review.plan', true, again.version);
    expect(reapproved.answers['review.plan']).toBe(true);
    expect(answer(reapproved, 'review.plan', true, reapproved.version).history.filter((id) => id === 'review.plan')).toHaveLength(1);
  });

  it('skips what the context answered: a done login is not a screen to go back to', () => {
    const draft = saved(emptyWizard(), ...ON_VERCEL);
    expect(idOf(draft, connected())).toBe('connect.project');
    expect(back(draft, connected()).current).toBe('hosting.recommend');
  });

  it('bumps the version on every change and leaves the draft it was given alone', () => {
    const start = deepFreeze(emptyWizard());
    const first = answer(start, 'project.summary', true, start.version);
    expect(first.version).toBe(start.version + 1);
    expect(start).toEqual({ version: 1, answers: {}, history: [], current: null });
    expect(back(first, aContext()).version).toBe(first.version + 1);
    expect(first.history).toEqual(['project.summary']);
  });

  it('moves forward again after a re-answer with the same value, keeping everything after it', () => {
    const full = saved(emptyWizard(), ...ON_VERCEL, ['connect.project', 'shop'], ['domain.choice', 'test_address']);
    const revisiting = back(back(back(full, connected()), connected()), connected());
    expect(revisiting.current).toBe('hosting.recommend');
    const again = answer(revisiting, 'hosting.recommend', 'vercel', revisiting.version);
    expect(again.current).toBeNull();
    expect(again.answers).toEqual(full.answers);
    expect(again.history).toEqual(full.history);
    expect(idOf(again, connected())).toBe('review.plan');
  });

  it('changing an answer clears only its dependents', () => {
    const analysis = anAnalysis({ envNames: [env('STRIPE_KEY', 'person')] });
    const ctx = connected({ analysis });
    let draft = saved(emptyWizard(), ...ON_VERCEL, ['connect.project', 'shop'], ['domain.choice', 'test_address'], ['review.values', true], ['review.plan', true]);
    expect(Object.keys(draft.answers)).toHaveLength(7);

    // Changing the hosting question clears the recommendation, the whole Connect phase, the domain and the Review.
    const changed = answer(draft, 'hosting.has', 'yes', draft.version);
    expect(changed.answers).toEqual({ 'project.summary': true, 'hosting.has': 'yes' });
    expect(changed.history).toEqual(['project.summary', 'hosting.has']);
    expect(changed.current).toBeNull();
    expect(idOf(changed, ctx)).toBe('hosting.kind');

    // Changing the domain clears only the plan approval: the Vercel project and the values stay.
    draft = answer(draft, 'domain.choice', 'have_domain', draft.version);
    expect(draft.answers).toEqual({
      'project.summary': true, 'hosting.has': 'no', 'hosting.recommend': 'vercel', 'connect.project': 'shop', 'domain.choice': 'have_domain', 'review.values': true,
    });
    // The answers keep their places; only the plan approval is gone.
    expect(draft.history).toEqual(['project.summary', 'hosting.has', 'hosting.recommend', 'connect.project', 'domain.choice', 'review.values']);
  });

  it('clears through a question that has no answer of its own', () => {
    // connect.tool is answered by the machine, never stored; changing the provider still reaches what hangs off it.
    const draft = saved(emptyWizard(), ...ON_VERCEL, ['connect.project', 'shop'], ['domain.choice', 'test_address']);
    expect(answer(draft, 'hosting.recommend', 'do_app', draft.version).answers).toEqual({
      'project.summary': true, 'hosting.has': 'no', 'hosting.recommend': 'do_app',
    });
  });

  it('keeps the same answer saved again, and keeps what comes after the first answer to a question', () => {
    const draft = saved(emptyWizard(), ...ON_VERCEL, ['connect.project', 'shop']);
    expect(answer(draft, 'hosting.recommend', 'vercel', draft.version).answers).toEqual(draft.answers);
    // A restart lost the sign-in, the folder is signed in already, and the person confirms the account:
    // the first answer to connect.login does not wipe the project they chose before.
    expect(answer(draft, 'connect.login', 'use_this', draft.version).answers['connect.project']).toBe('shop');
    // Changing a confirmed account does.
    const confirmed = saved(draft, ['connect.login', 'use_this']);
    expect(has(answer(confirmed, 'connect.login', 'use_another', confirmed.version), 'connect.project')).toBe(false);
  });

  it('refuses an answer to a draft that changed in another window (Review Focus 5)', () => {
    const draft = saved(emptyWizard(), ['project.summary', true]);
    for (const stale of [draft.version - 1, draft.version + 1]) {
      const error = refusal(() => answer(draft, 'hosting.has', 'no', stale));
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe('version_conflict');
      expect((error as DomainError).message).toBe(m.srv_publish_draft_changed());
    }
    // The draft the refusal came from is untouched.
    expect(draft.answers).toEqual({ 'project.summary': true });
  });

  it('shows the analysis step before anything else, even after Back', () => {
    const ctx = aContext({ analysis: null });
    const draft = back(saved(emptyWizard(), ['project.summary', true], ['hosting.has', 'no']), ctx);
    expect(idOf(draft, ctx)).toBe('project.analyzing');
  });

  it('ignores a Back target that no longer applies', () => {
    const draft = { version: 5, answers: { 'project.summary': true }, history: ['project.summary', 'hosting.business'], current: 'hosting.business' } satisfies WizardDraft;
    // Nothing asks the business question for this account: the flow shows what is next.
    expect(idOf(draft, aContext())).toBe('hosting.has');
    expect(idOf({ ...draft, current: 'not.a.question' }, aContext())).toBe('hosting.has');
  });
});

// ------------------------------------------------------------------ sign-in (Rulings 53, Review Focus 3)

describe('the sign-in question', () => {
  const afterHosting = () => saved(emptyWizard(), ...ON_VERCEL);
  const installed = { installed: true, meetsMinimum: true };

  it('comes back to the login question when the code expires, with the earlier answers intact (Review Focus 3)', () => {
    const complete = saved(emptyWizard(), ...ON_VERCEL, ['connect.project', 'shop'], ['domain.choice', 'test_address']);
    const before = structuredClone(complete);
    const expired = aContext({ tool: installed, login: aLogin({ state: 'expired', link: 'https://vercel.com/oauth/device?user_code=ABCD-EFGH', account: null }) });

    const question = nextQuestion(complete, expired);
    expect(question).toMatchObject({ id: 'connect.login', phase: 'connect', kind: 'login', params: { tool: 'vercel', state: 'expired' } });
    expect(question.options).toBeUndefined();
    expect(complete).toEqual(before);

    // Starting again and finishing the sign-in goes straight on to what was left.
    expect(idOf(complete, connected({ login: aLogin() }))).toBe('review.plan');
    expect(complete.answers).toEqual(before.answers);
  });

  it('shows the login question while it starts, waits or fails', () => {
    for (const state of ['starting', 'waiting', 'failed'] as const) {
      const question = nextQuestion(afterHosting(), aContext({ tool: installed, login: aLogin({ state, account: null }) }));
      expect(question).toMatchObject({ id: 'connect.login', kind: 'login', params: { tool: 'vercel', state } });
      expect(question.options).toBeUndefined();
    }
  });

  it('lets the person confirm a folder that was signed in already', () => {
    const ctx = connected({ login: signedInAlready() });
    const question = nextQuestion(afterHosting(), ctx);
    expect(question).toMatchObject({
      id: 'connect.login', phase: 'connect', kind: 'login', params: { tool: 'vercel', state: 'done', account: 'Ada' },
      options: [{ value: 'use_this' }, { value: 'use_another' }],
    });

    // This one: on to the next question.
    expect(idOf(saved(afterHosting(), ['connect.login', 'use_this']), ctx)).toBe('connect.project');
  });

  it('keeps asking after "use another" until a new sign-in is done, which needs no confirmation', () => {
    const another = saved(afterHosting(), ['connect.login', 'use_another']);
    expect(idOf(another, connected({ login: signedInAlready() }))).toBe('connect.login');
    expect(idOf(another, aContext({ tool: installed, login: aLogin({ state: 'waiting', account: null }) }))).toBe('connect.login');
    // The fresh sign-in the person approved in the browser has a link: nothing to confirm.
    expect(idOf(another, connected({ login: aLogin() }))).toBe('connect.project');
  });
});

// ------------------------------------------------------------------ monorepo (Rulings 41, 43)

describe('the package question', () => {
  const kinds = (): ProjectAnalysis['packageKinds'] => ({ 'apps/api': 'server', 'apps/web': 'web_app' });
  const monorepo = () => anAnalysis({ root: aField<string>(null), packages: ['apps/api', 'apps/web'], packageKinds: kinds() });
  const chosen = (root: string) => anAnalysis({ root: aField(root), packages: ['apps/api', 'apps/web'], packageKinds: kinds() });
  /** Orqestria's own folder, as the person saw it: two parts the web can serve among six. */
  const ORQESTRIA: Pick<ProjectAnalysis, 'packages' | 'packageKinds'> = {
    packages: ['packages/e2e', 'packages/i18n', 'packages/mac', 'packages/providers', 'packages/server', 'packages/ui'],
    packageKinds: {
      'packages/e2e': 'tests', 'packages/i18n': 'library', 'packages/mac': 'desktop', 'packages/providers': 'library', 'packages/server': 'server', 'packages/ui': 'website',
    },
  };

  it('comes right after the analysis, before the summary, with the packages as options that say what each is', () => {
    const question = nextQuestion(emptyWizard(), aContext({ analysis: monorepo() }));
    expect(question).toMatchObject({ id: 'project.component', phase: 'project', kind: 'pick' });
    expect(question.options).toEqual([{ value: 'apps/api', about: { code: 'server' } }, { value: 'apps/web', about: { code: 'web_app' } }]);
    // Nothing was left out.
    expect(question.params).toBeUndefined();
  });

  it('offers only the parts the web can serve, and says what kinds it left out', () => {
    const question = nextQuestion(emptyWizard(), aContext({ analysis: anAnalysis({ root: aField<string>(null), ...ORQESTRIA }) }));

    expect(question.options).toEqual([{ value: 'packages/server', about: { code: 'server' } }, { value: 'packages/ui', about: { code: 'website' } }]);
    expect(question.params).toEqual({ leftOut: 'desktop,tests,library' });
    expect(checkAnswer(question, 'packages/ui')).toBe('packages/ui');
    for (const folder of ['packages/mac', 'packages/e2e', 'packages/i18n']) expect(() => checkAnswer(question, folder), folder).toThrow(DomainError);
  });

  it('comes back when the part chosen cannot be published, with nothing preselected', () => {
    // Chosen when every folder was offered; the analysis of it says it is a desktop app.
    const draft = saved(emptyWizard(), ['project.component', 'packages/mac']);
    const ctx = aContext({ analysis: anAnalysis({ root: { value: 'packages/mac', source: 'user', certainty: 'sure', evidence: [] }, ...ORQESTRIA }) });

    expect(nextQuestion(draft, ctx)).toMatchObject({ id: 'project.component', options: [{ value: 'packages/server' }, { value: 'packages/ui' }] });
  });

  it('offers nothing, and says what it found, when no part can be published', () => {
    const draft = saved(emptyWizard(), ['project.component', 'packages/mac']);
    const analysis = anAnalysis({
      root: { value: 'packages/mac', source: 'user', certainty: 'sure', evidence: [] },
      packages: ['packages/e2e', 'packages/mac'], packageKinds: { 'packages/e2e': 'tests', 'packages/mac': 'desktop' },
    });
    const ctx = aContext({ analysis });

    const question = nextQuestion(draft, ctx);
    expect(question).toMatchObject({ id: 'project.component', options: [], params: { leftOut: 'desktop,tests' } });
    expect(() => checkAnswer(question, 'packages/mac')).toThrow(DomainError);
    // The way out is Save and Continue Later: there is no question before this one.
    expect(canGoBack(draft, ctx, 'project.component')).toBe(false);
  });

  it('says what each part does: the agent\'s sentence in the language it was written in, and the name the part gives itself', () => {
    const analysis = anAnalysis({
      ...monorepo(),
      partNames: { locale: 'hu', source: 'agent', byPackage: { 'apps/api': 'A bolt rendeléseit tartja nyilván.', 'apps/web': 'Itt vásárolnak a vevőid.' } },
      partTitles: { 'apps/web': 'Acme Shop' },
    });

    expect(nextQuestion(emptyWizard(), aContext({ analysis, locale: 'hu' })).options).toEqual([
      { value: 'apps/api', about: { code: 'server' }, summary: 'A bolt rendeléseit tartja nyilván.' },
      { value: 'apps/web', about: { code: 'web_app' }, summary: 'Itt vásárolnak a vevőid.', title: 'Acme Shop' },
    ]);
    // Read in another language, the sentence is not shown; the name is the part's own and needs no translating.
    for (const ctx of [aContext({ analysis, locale: 'en' }), aContext({ analysis, locale: 'de' }), aContext({ analysis })]) {
      expect(nextQuestion(emptyWizard(), ctx).options).toEqual([
        { value: 'apps/api', about: { code: 'server' } },
        { value: 'apps/web', about: { code: 'web_app' }, title: 'Acme Shop' },
      ]);
    }
  });

  it('names a part by the <title> of its start page, as the detector read it', () => {
    const dir = scratchDir();
    try {
      cpSync(join(FIXTURES, 'pnpm-monorepo'), dir, { recursive: true });
      mkdirSync(join(dir, 'apps/web/public'));
      writeFileSync(join(dir, 'apps/web/public/index.html'), '<html><head><title>Acme Shop</title></head></html>\n');

      const question = nextQuestion(emptyWizard(), aContext({ analysis: detectProduction(dir, REVISION) }));

      expect(question.options).toEqual([{ value: 'apps/api', about: { code: 'server' } }, { value: 'apps/web', about: { code: 'web_app' }, title: 'Acme Shop' }]);
    } finally {
      cleanup(dir);
    }
  });

  it('offers every folder of an analysis made before packages were told apart, as before', () => {
    const question = nextQuestion(emptyWizard(), aContext({ analysis: anAnalysis({ root: aField<string>(null), packages: ['apps/api', 'apps/web'] }) }));

    expect(question.options).toEqual([{ value: 'apps/api' }, { value: 'apps/web' }]);
    expect(question.params).toBeUndefined();
  });

  it('is not asked for one package, none, or a root that is known', () => {
    for (const analysis of [anAnalysis({ root: aField<string>(null), packages: ['apps/web'] }), anAnalysis(), chosen('apps/web')]) {
      expect(idOf(emptyWizard(), aContext({ analysis }))).toBe('project.summary');
    }
  });

  it('shows the analysis again while it is for another root, then goes on', () => {
    const draft = saved(emptyWizard(), ['project.component', 'apps/web']);
    // The service has not run the analysis for the chosen package yet.
    expect(idOf(draft, aContext({ analysis: monorepo() }))).toBe('project.analyzing');
    expect(idOf(draft, aContext({ analysis: null }))).toBe('project.analyzing');
    expect(idOf(draft, aContext({ analysis: chosen('apps/api') }))).toBe('project.analyzing');
    // Done: the summary of the chosen package.
    expect(idOf(draft, aContext({ analysis: chosen('apps/web') }))).toBe('project.summary');
  });

  it('can be gone back to, and changing the package clears the summary and what follows', () => {
    const ctx = aContext({ analysis: chosen('apps/web') });
    let draft = saved(emptyWizard(), ['project.component', 'apps/web'], ...ON_VERCEL);
    const revisit = back(back(back(back(draft, ctx), ctx), ctx), ctx);
    expect(nextQuestion(revisit, ctx)).toMatchObject({ id: 'project.component', options: [{ value: 'apps/api' }, { value: 'apps/web' }] });

    draft = answer(revisit, 'project.component', 'apps/api', revisit.version);
    expect(draft.answers).toEqual({ 'project.component': 'apps/api' });
    // The analysis is for apps/web: it runs again.
    expect(idOf(draft, ctx)).toBe('project.analyzing');
  });
});

// ------------------------------------------------------------------ domain

describe('the domain question', () => {
  it('offers the test address and, on a Vercel Live draft, an existing domain; a new domain is not offered yet (M2-1)', () => {
    const draft = saved(emptyWizard(), ...ON_VERCEL, ['connect.project', 'shop']);
    expect(nextQuestion(draft, connected()).options).toEqual([
      { value: 'test_address' },
      { value: 'have_domain' },
      { value: 'new_domain', disabled: { code: 'not_yet_available' } },
    ]);
  });
});

// ------------------------------------------------------------------ env values (D35)

describe('the values question', () => {
  const analysis = anAnalysis({
    envNames: [
      env('STRIPE_SECRET_KEY', 'person'), env('MAILGUN_API_KEY', 'person', false), env('SENTRY_DSN', 'person'),
      env('APP_KEY', 'generated'), env('DATABASE_URL', 'derived'), env('NODE_ENV', 'platform', false),
    ],
  });
  const draft = () => saved(emptyWizard(), ...ON_VERCEL, ['connect.project', 'shop'], ['domain.choice', 'test_address']);

  it('lists the person values that have no value, and the generated ones as set', () => {
    const question = nextQuestion(draft(), connected({ analysis, secretsSet: new Set(['SENTRY_DSN']) }));
    expect(question).toMatchObject({ id: 'review.values', phase: 'review', kind: 'values' });
    // Derived and platform names are not listed; a person value that is set is not listed.
    expect(question.fields).toEqual([
      { name: 'STRIPE_SECRET_KEY', class: 'person', required: true, set: false, sameAsTestAvailable: false },
      { name: 'MAILGUN_API_KEY', class: 'person', required: false, set: false, sameAsTestAvailable: false },
      { name: 'APP_KEY', class: 'generated', required: true, set: true, sameAsTestAvailable: false },
    ]);
  });

  it('offers "same as Test" on Live for the values Test has, and nowhere else', () => {
    const testHas = new Set(['STRIPE_SECRET_KEY', 'APP_KEY', 'DATABASE_URL']);
    const sentry = new Set(['SENTRY_DSN']);
    const live = nextQuestion(draft(), connected({ analysis, environment: 'live', secretsSet: sentry, testSecretsSet: testHas }));
    expect(live.fields?.map((field) => [field.name, field.sameAsTestAvailable])).toEqual([
      ['STRIPE_SECRET_KEY', true], ['MAILGUN_API_KEY', false], ['APP_KEY', false],
    ]);
    const test = nextQuestion(draft(), connected({ analysis, environment: 'test', secretsSet: sentry, testSecretsSet: testHas }));
    expect(test.fields?.every((field) => !field.sameAsTestAvailable)).toBe(true);
    const noTestTarget = nextQuestion(draft(), connected({ analysis, environment: 'live', secretsSet: sentry }));
    expect(noTestTarget.fields?.every((field) => !field.sameAsTestAvailable)).toBe(true);
  });

  it('is skipped when there is nothing to show', () => {
    const quiet = anAnalysis({ envNames: [env('DATABASE_URL', 'derived'), env('NODE_ENV', 'platform', false)] });
    expect(idOf(draft(), connected({ analysis: quiet }))).toBe('review.plan');
    // Every person value has its value, and nothing is generated.
    const allSet = anAnalysis({ envNames: [env('STRIPE_SECRET_KEY', 'person'), env('DATABASE_URL', 'derived')] });
    expect(idOf(draft(), connected({ analysis: allSet, secretsSet: new Set(['STRIPE_SECRET_KEY']) }))).toBe('review.plan');
  });

  it('shows a generated name to the person, so what will be created is not a surprise', () => {
    const generatedOnly = anAnalysis({ envNames: [env('APP_KEY', 'generated')] });
    const question = nextQuestion(draft(), connected({ analysis: generatedOnly }));
    expect(question.id).toBe('review.values');
    expect(question.fields).toEqual([{ name: 'APP_KEY', class: 'generated', required: true, set: true, sameAsTestAvailable: false }]);
  });

  it('goes on to the plan once the person has seen it and every required value has one', () => {
    const answered = saved(draft(), ['review.values', true]);
    expect(idOf(answered, connected({ analysis, secretsSet: new Set(['STRIPE_SECRET_KEY', 'SENTRY_DSN']) }))).toBe('review.plan');
  });
});

describe('every blocker leads to its fix (Ruling 94)', () => {
  const analysis = anAnalysis({ envNames: [env('STRIPE_KEY', 'person'), env('MAILGUN_KEY', 'person', false), env('APP_KEY', 'generated')] });
  const seen = () => saved(emptyWizard(), ...ON_VERCEL, ['connect.project', 'shop'], ['domain.choice', 'test_address'], ['review.values', true]);
  const approved = () => saved(seen(), ['review.plan', { approve: true, planHash: 'c'.repeat(64) }]);
  const stripe = new Set(['STRIPE_KEY']);
  const signedOut: ConnectionCheck = { ok: false, error: { reason: 'login_expired' } };
  const otherAccount: ConnectionCheck = { ok: false, account: { id: 'usr_2', name: 'Bob' }, scopes: [], error: { reason: 'login_expired', params: { cause: 'other_account' } } };

  it('the values question stays open while a required value of the person has none; an optional one may stay empty', () => {
    expect(idOf(seen(), connected({ analysis }))).toBe('review.values');
    expect(idOf(seen(), connected({ analysis, secretsSet: stripe }))).toBe('review.plan');
  });

  it('a set-up target asks for a required value a newer commit added, before its plan', () => {
    expect(idOf(approved(), connected({ analysis, secretsSet: stripe }))).toBe('review.plan');
    const newer = anAnalysis({ envNames: [...analysis.envNames, env('NEW_KEY', 'person')] });
    const question = nextQuestion(approved(), connected({ analysis: newer, secretsSet: stripe }));
    expect(question.id).toBe('review.values');
    expect(question.fields?.find((field) => field.name === 'NEW_KEY')).toMatchObject({ required: true, set: false });
  });

  it('a sign-in the host calls signed out or another account is asked again, with every answer kept', () => {
    for (const connection of [signedOut, otherAccount]) {
      const draft = approved();
      for (const login of [aLogin(), signedInAlready()]) {
        expect(idOf(draft, connected({ analysis, secretsSet: stripe, login, connection })), JSON.stringify(connection)).toBe('connect.login');
      }
      expect(draft.answers).toEqual(approved().answers);
    }
    // A host that cannot be reached is no sign-in problem: the sign-in stays done.
    const unreachable: ConnectionCheck = { ok: false, error: { reason: 'network' } };
    expect(idOf(approved(), connected({ analysis, secretsSet: stripe, connection: unreachable }))).toBe('review.plan');
  });

  it('a target set up without a wizard of its own asks only what its values need, then its values', () => {
    const liveAnswers: Record<string, Json> = { 'project.summary': true, 'hosting.has': 'no', 'hosting.recommend': 'vercel', 'connect.login': 'use_this', 'connect.project': 'shop' };
    const ctx = connected({ environment: 'test', liveAnswers, analysis, valuesOnly: true });

    expect(nextQuestion(emptyWizard(), ctx)).toMatchObject({ id: 'review.values', fields: [
      { name: 'STRIPE_KEY', required: true, set: false }, { name: 'MAILGUN_KEY', required: false, set: false }, { name: 'APP_KEY', set: true },
    ] });
    // Nothing missing: still the values, never the domain or the plan.
    expect(idOf(emptyWizard(), { ...ctx, secretsSet: new Set(['STRIPE_KEY', 'MAILGUN_KEY']) })).toBe('review.values');
    // Signed out: the sign-in first; the CLI before it; the analysis before anything.
    expect(idOf(emptyWizard(), { ...ctx, login: null, connection: signedOut })).toBe('connect.login');
    expect(idOf(emptyWizard(), { ...ctx, tool: { installed: false, meetsMinimum: false } })).toBe('connect.tool');
    expect(idOf(emptyWizard(), { ...ctx, analysis: null })).toBe('project.analyzing');
    expect(canGoBack(emptyWizard(), ctx)).toBe(false);
  });

  it('a set-up Test opens at its values when the CLI is signed in to Live\'s account, with nothing to confirm (Ruling 113)', () => {
    // Live signed in in the page, which leaves no answer to the sign-in; after a restart the sign-in is the folder's own.
    const liveAnswers: Record<string, Json> = { 'project.summary': true, 'hosting.has': 'no', 'hosting.recommend': 'vercel', 'connect.project': 'shop' };
    const ctx = connected({ environment: 'test', liveAnswers, analysis, valuesOnly: true, login: signedInAlready() });

    expect(idOf(emptyWizard(), ctx)).toBe('review.values');
    // Signed out, or signed in to another account: the sign-in still comes first.
    expect(idOf(emptyWizard(), { ...ctx, connection: signedOut })).toBe('connect.login');
    expect(idOf(emptyWizard(), { ...ctx, connection: otherAccount })).toBe('connect.login');
    // A wizard of its own still has the person confirm a folder that was signed in already (Ruling 53).
    expect(idOf(emptyWizard(), { ...ctx, valuesOnly: false })).toBe('connect.login');
  });
});

// ------------------------------------------------------------------ Test after Live (D29)

describe('a Test wizard after Live', () => {
  const liveAnswers: Record<string, Json> = {
    'project.summary': true, 'hosting.has': 'no', 'hosting.recommend': 'vercel', 'hosting.business': 'personal',
    'connect.login': 'use_this', 'connect.project': 'shop',
    'domain.choice': 'test_address', 'review.values': true, 'review.plan': true,
  };

  it('skips what Live answered and asks what differs', () => {
    const ctx = connected({ environment: 'test', liveAnswers, connection: aConnection('hobby') });
    // The project, the hosting, the sign-in and the Vercel project are carried over; the draft is empty.
    const draft = emptyWizard();
    expect(nextQuestion(draft, ctx)).toMatchObject({ id: 'domain.choice', phase: 'domain' });

    // The domain, the values and the plan belong to one environment: they are asked again.
    const withDomain = saved(draft, ['domain.choice', 'test_address']);
    expect(idOf(withDomain, ctx)).toBe('review.plan');
    const withValues = connected({ environment: 'test', liveAnswers, analysis: anAnalysis({ envNames: [env('STRIPE_KEY', 'person')] }) });
    expect(idOf(withDomain, withValues)).toBe('review.values');
  });

  it('asks the questions Live did not answer, in the usual order', () => {
    const partial = { 'project.summary': true, 'hosting.has': 'no', 'hosting.recommend': 'vercel' } satisfies Record<string, Json>;
    expect(idOf(emptyWizard(), aContext({ environment: 'test', liveAnswers: partial }))).toBe('connect.tool');
    expect(idOf(emptyWizard(), connected({ environment: 'test', liveAnswers: partial }))).toBe('connect.project');
    // Without Live's answers, the same wizard starts at the top.
    expect(idOf(emptyWizard(), connected({ environment: 'test' }))).toBe('project.summary');
  });

  it("knows Live's provider, and still checks the project analysis", () => {
    const partial = { 'project.summary': true, 'hosting.has': 'no', 'hosting.recommend': 'vercel' } satisfies Record<string, Json>;
    // The analysis has to exist in any case.
    expect(idOf(emptyWizard(), aContext({ environment: 'test', liveAnswers: partial, analysis: null }))).toBe('project.analyzing');
    // The business question is Live's answer too.
    const hobby = connected({ environment: 'test', liveAnswers: { ...partial, 'hosting.business': 'personal' }, connection: aConnection('hobby') });
    expect(idOf(emptyWizard(), hobby)).toBe('connect.project');
    expect(idOf(emptyWizard(), { ...hobby, liveAnswers: partial })).toBe('hosting.business');
  });

  it("does not carry the sign-in: it is a fact of now, and Live's confirmation of the account still counts", () => {
    const signedIn = { ...liveAnswers };
    // The code expired meanwhile: Live answered connect.login, and the Test wizard still asks to sign in.
    const expired = connected({ environment: 'test', liveAnswers: signedIn, login: aLogin({ state: 'expired', account: null }) });
    expect(nextQuestion(emptyWizard(), expired)).toMatchObject({ id: 'connect.login', params: { state: 'expired' } });
    // The CLI went missing: that is asked too.
    expect(idOf(emptyWizard(), connected({ environment: 'test', liveAnswers: signedIn, tool: { installed: false, meetsMinimum: false } }))).toBe('connect.tool');
    // A folder that is signed in already needs no second confirmation of the account Live confirmed.
    expect(idOf(emptyWizard(), connected({ environment: 'test', liveAnswers: signedIn, login: signedInAlready() }))).toBe('domain.choice');
    // Without Live's confirmation it does.
    const unconfirmed = { ...liveAnswers };
    delete unconfirmed['connect.login'];
    expect(idOf(emptyWizard(), connected({ environment: 'test', liveAnswers: unconfirmed, login: signedInAlready() }))).toBe('connect.login');
  });

  it("prefers the Test draft's own answer to Live's", () => {
    const own = saved(emptyWizard(), ['hosting.recommend', 'do_app']);
    const ctx = connected({ environment: 'test', liveAnswers: { 'project.summary': true, 'hosting.has': 'no', 'hosting.recommend': 'vercel' } });
    // Test gets its own DigitalOcean account/resource confirmation.
    expect(idOf(own, ctx)).toBe('connect.do');
  });
});

// ------------------------------------------------------------------ phases

describe('what the answers decided, for the service', () => {
  it('reads an answer from the draft, else the one Live carries over to Test, never one Live keeps for itself', () => {
    const live = saved(emptyWizard(), ...ON_VERCEL, ['connect.project', 'Shop'], ['domain.choice', 'test_address'], ['connect.login', 'use_this']);
    const test = saved(emptyWizard(), ['connect.project', 'Shop Test']);

    expect(answerOf(test, live.answers, 'connect.project')).toBe('Shop Test');
    expect(answerOf(test, live.answers, 'hosting.recommend')).toBe('vercel');
    // Per environment (domain) or a present-tense fact (sign-in): not carried.
    expect(answerOf(test, live.answers, 'domain.choice')).toBeUndefined();
    expect(answerOf(test, live.answers, 'connect.login')).toBeUndefined();
    expect(answerOf(test, null, 'hosting.recommend')).toBeUndefined();
    expect(answerOf(live, null, 'domain.choice')).toBe('test_address');
  });

  it('names the host the answers lead to, or null while they do not say', () => {
    expect(chosenProvider(emptyWizard(), null)).toBeNull();
    expect(chosenProvider(saved(emptyWizard(), ...ON_VERCEL), null)).toBe('vercel');
    expect(chosenProvider(saved(emptyWizard(), ['project.summary', true], ['hosting.has', 'yes'], ['hosting.kind', 'own_server']), null)).toBe('ssh_docker');
    expect(chosenProvider(saved(emptyWizard(), ['project.summary', true], ['hosting.has', 'yes'], ['hosting.kind', 'provider_account']), null)).toBeNull();
    // A Test wizard follows Live's hosting decision.
    expect(chosenProvider(emptyWizard(), saved(emptyWizard(), ...ON_VERCEL).answers)).toBe('vercel');
  });
});

describe('an existing domain (M2-1, M2-3)', () => {
  const NOT_YET = { code: 'not_yet_available' };
  /** A Vercel Live draft at the domain question. */
  const atDomain = () => saved(emptyWizard(), ...ON_VERCEL, ['connect.project', 'shop']);
  const DOMAIN_NAME: Question = { id: 'domain.name', phase: 'domain', kind: 'text', dependsOn: ['domain.choice'] };

  it('offers an existing domain on a Vercel Live draft, and not on Test, where it is not available yet', () => {
    expect(nextQuestion(atDomain(), connected()).options).toEqual([
      { value: 'test_address' }, { value: 'have_domain' }, { value: 'new_domain', disabled: NOT_YET },
    ]);
    expect(nextQuestion(atDomain(), connected({ environment: 'test' })).options).toEqual([
      { value: 'test_address' }, { value: 'have_domain', disabled: NOT_YET }, { value: 'new_domain', disabled: NOT_YET },
    ]);
    const own = saved(emptyWizard(), ['project.summary', true], ['hosting.has', 'yes'], ['hosting.kind', 'own_server'], ['connect.ssh', true]);
    expect(nextQuestion(own, aContext({ sshReady: true })).options).toEqual([
      { value: 'have_domain' }, { value: 'new_domain', disabled: NOT_YET },
    ]);
    expect(nextQuestion(own, aContext({ sshReady: true, environment: 'test' })).options).toEqual([
      { value: 'test_address' }, { value: 'have_domain', disabled: NOT_YET }, { value: 'new_domain', disabled: NOT_YET },
    ]);
  });

  it('asks the name in domain.name, only after an existing domain was chosen, in the Domain phase', () => {
    const chosen = saved(atDomain(), ['domain.choice', 'have_domain']);
    expect(nextQuestion(chosen, connected())).toMatchObject({ id: 'domain.name', phase: 'domain', kind: 'text', dependsOn: ['domain.choice'] });
    expect(phases(chosen, nextQuestion(chosen, connected())).map((entry) => entry.state)).toEqual(['done', 'done', 'done', 'current', 'todo', 'todo']);
    // Named: on to the plan; the name is kept with the other answers.
    const named = saved(chosen, ['domain.name', 'pelda.hu']);
    expect(idOf(named, connected())).toBe('review.plan');
    expect(named.answers['domain.name']).toBe('pelda.hu');
    // The test address asks no name.
    expect(idOf(saved(atDomain(), ['domain.choice', 'test_address']), connected())).toBe('review.plan');
    // Back from the plan lands on the name, with it kept.
    expect(back(named, connected(), 'review.plan').current).toBe('domain.name');
  });

  it('another domain choice lets the name go; the name itself is no answer the rest rests on', () => {
    const named = saved(atDomain(), ['domain.choice', 'have_domain'], ['domain.name', 'pelda.hu']);
    expect(DEPENDS['domain.name']).toEqual(['domain.choice']);
    const changed = answer(named, 'domain.choice', 'test_address', named.version);
    expect(has(changed, 'domain.name')).toBe(false);
    expect(changed.answers['connect.project']).toBe('shop');
    // Another name keeps every other answer.
    const renamed = answer(named, 'domain.name', 'shop.pelda.hu', named.version);
    expect(renamed.answers).toEqual({ ...named.answers, 'domain.name': 'shop.pelda.hu' });
  });

  it('a Test wizard never carries Live’s domain over', () => {
    const live = saved(atDomain(), ['domain.choice', 'have_domain'], ['domain.name', 'pelda.hu']);
    const test = nextQuestion(emptyWizard(), connected({ environment: 'test', liveAnswers: live.answers }));
    expect(test.id).toBe('domain.choice');
  });

  it('stores the name normalized, the way the domain service reads it (Review Focus 2)', () => {
    expect(checkAnswer(DOMAIN_NAME, 'https://www.Pelda.HU/')).toBe('www.pelda.hu');
    expect(checkAnswer(DOMAIN_NAME, '  pelda.hu.  ')).toBe('pelda.hu');
    expect(checkAnswer(DOMAIN_NAME, 'https://shop.pelda.hu/kosar?x=1')).toBe('shop.pelda.hu');
    expect(checkAnswer(DOMAIN_NAME, 'árvíztűrő.hu')).toBe('xn--rvztr-wqa0gx3bwi.hu');
    // A pasted address longer than the other text answers is still a domain.
    expect(checkAnswer(DOMAIN_NAME, `https://pelda.hu/${'a'.repeat(300)}`)).toBe('pelda.hu');
  });

  it('refuses what cannot be a domain of the person with its own text (the Task 2 codes)', () => {
    const cases: Array<[unknown, string, string]> = [
      ['   ', 'empty', m.srv_publish_domain_empty()],
      ['not a domain', 'invalid', m.srv_publish_domain_invalid()],
      ['192.168.0.1', 'ip_address', m.srv_publish_domain_ip_address()],
      ['localhost', 'local_name', m.srv_publish_domain_local_name()],
      ['pelda.vercel.app', 'provider_address', m.srv_publish_domain_provider_address()],
      [`${'a'.repeat(64)}.hu`, 'too_long', m.srv_publish_domain_too_long()],
    ];
    for (const [input, code, text] of cases) {
      const error = refusal(() => checkAnswer(DOMAIN_NAME, input));
      expect(error, String(input)).toBeInstanceOf(DomainError);
      expect((error as DomainError).code, String(input)).toBe('validation_error');
      expect((error as DomainError).message, String(input)).toBe(text);
      expect((error as DomainError).details, String(input)).toEqual({ reason: 'domain_refused', refusal: code });
    }
    // Not a text at all: the plain refusal of an answer.
    expect((refusal(() => checkAnswer(DOMAIN_NAME, 5)) as DomainError).message).toBe(m.srv_publish_answer_invalid());
  });
});

describe('the phase indicator', () => {
  const states = (question: ReturnType<typeof nextQuestion>, draft = emptyWizard()) => phases(draft, question).map((entry) => entry.state);
  const order = ['project', 'hosting', 'connect', 'domain', 'review', 'publish'];

  it('marks done, current and todo', () => {
    const analyzing = nextQuestion(emptyWizard(), aContext({ analysis: null }));
    expect(phases(emptyWizard(), analyzing)).toEqual([
      { phase: 'project', state: 'current' }, { phase: 'hosting', state: 'todo' }, { phase: 'connect', state: 'todo' },
      { phase: 'domain', state: 'todo' }, { phase: 'review', state: 'todo' }, { phase: 'publish', state: 'todo' },
    ]);

    const hosting = nextQuestion(saved(emptyWizard(), ['project.summary', true]), aContext());
    expect(states(hosting)).toEqual(['done', 'current', 'todo', 'todo', 'todo', 'todo']);

    const connect = nextQuestion(saved(emptyWizard(), ...ON_VERCEL), aContext());
    expect(states(connect)).toEqual(['done', 'done', 'current', 'todo', 'todo', 'todo']);

    const domain = nextQuestion(saved(emptyWizard(), ...ON_VERCEL, ['connect.project', 'shop']), connected());
    expect(states(domain)).toEqual(['done', 'done', 'done', 'current', 'todo', 'todo']);
    expect(phases(emptyWizard(), domain).map((entry) => entry.phase)).toEqual(order);
  });

  it('puts the person in the Publish phase once the plan is approved', () => {
    const waiting = saved(emptyWizard(), ...ON_VERCEL, ['connect.project', 'shop'], ['domain.choice', 'test_address']);
    expect(states(nextQuestion(waiting, connected()), waiting)).toEqual(['done', 'done', 'done', 'done', 'current', 'todo']);
    const approved = saved(waiting, ['review.plan', true]);
    const question = nextQuestion(approved, connected());
    expect(question.id).toBe('review.plan');
    expect(states(question, approved)).toEqual(['done', 'done', 'done', 'done', 'done', 'current']);
  });
});


describe('DigitalOcean account setup flow', () => {
  it('requires ready setup, then uses provider HTTPS without another domain question', () => {
    const draft = saved(emptyWizard(), ['project.summary', true], ['hosting.has', 'no'], ['hosting.recommend', 'do_app']);
    const ctx = aContext({ available: ['do_app'], hasGitRemote: false });
    expect(nextQuestion(draft, ctx)).toMatchObject({ id: 'connect.do', kind: 'do_setup', params: { ready: 0 } });
    expect(() => checkAnswer(nextQuestion(draft, ctx), true)).toThrow();
    const ready = { ...ctx, doReady: true };
    expect(checkAnswer(nextQuestion(draft, ready), true)).toBe(true);
    expect(nextQuestion(saved(draft, ['connect.do', true]), ready).id).toBe('review.plan');
    expect(nextQuestion(saved(draft, ['connect.do', true]), ctx).id).toBe('connect.do');
  });
});
