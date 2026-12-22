/**
 * The person hears once when an agent's work parks for a quota and once when it continues: in
 * Orqestria (a notice.posted event the app shows) and, on a Mac, in the Notification Center, in the
 * language of the page they last opened (spec goal 4). A failure to notify never stops a run.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import type { ProviderId } from '@orqestria/providers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentInput } from '../src/agents.ts';
import type { Engine } from '../src/engines.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { createHttpServer } from '../src/http.ts';
import type { MacNotifier } from '../src/macNotifier.ts';
import { NoticeService, type Notice, type NoticeSubject } from '../src/notices.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, fakeListModels, fakeProbe, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];

afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    await rt.chat.idle();
    rt.close();
  }
  if (dir) cleanup(dir);
  dir = undefined;
});

const tick = () => new Promise((r) => setTimeout(r, 0));

/** A test runtime (no CLI runs, no Mac notifier). */
function runtime(script: ScriptFn = () => ({ answer: 'ok' }), options: { cooldownMs?: number } = {}) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const providers = new ProviderHealthService({ cwd: dir, probeFn: fakeProbe!, listModelsFn: fakeListModels! });
  const rt = makeRuntime(dir, {}, { backend, providers, ...(options.cooldownMs ? { cooldownMs: options.cooldownMs } : {}) });
  runtimes.push(rt);
  return { rt, backend };
}

/** A Mac notifier that only records what it was asked to post. */
function fakeMac(route: 'applet' | 'osascript' | null = 'applet') {
  const posted: Array<{ title: string; subtitle?: string; body: string }> = [];
  const mac: MacNotifier = {
    post: async (n) => {
      posted.push(n);
      return route;
    },
    allow: async () => 'applet',
    openSettings: async () => undefined,
  };
  return { mac, posted };
}

/** A run of a registered project (events belong to one); set by service(). */
let RUN: Extract<NoticeSubject, { kind: 'run' }>;

/** A notice service over a test runtime's events and settings, with a project to tell about. */
async function service(mac: MacNotifier | null, now?: () => number) {
  const { rt } = runtime();
  const project = await rt.projects.register({ repoPath: await makeRepo(dir!) }, 'test');
  RUN = { kind: 'run', projectId: project.id, runId: 'r1', workItemId: 'w1', title: 'Add health check' };
  return { rt, notices: new NoticeService({ db: rt.db, events: rt.events, settings: rt.settings, mac, ...(now ? { now } : {}) }) };
}
const UNTIL = '2026-10-21T14:05:00.000Z';
const parked = (subject: NoticeSubject = RUN): Notice => ({
  type: 'parked', agent: 'Leo', subject,
  providers: [{ provider: 'claude-code', hold: 'quota exhausted (reported by the CLI)', until: '2026-10-21T18:00:00.000Z' }, { provider: 'codex', hold: 'rate limited (reported by the CLI)', until: UNTIL }],
});
const resumed = (subject: NoticeSubject = RUN): Notice => ({ type: 'resumed', agent: 'Leo', subject });
const posted = (rt: Runtime) => rt.events.readAfter({ after: 0, limit: 10_000 }).filter((e) => e.type === 'notice.posted').map((e) => (e.payload.notice as Notice));

describe('NoticeService', () => {
  it('reports a failed check and manual pause without calling them exhausted quotas', async () => {
    const { notices } = await service(null);
    const text = notices.describe({ type: 'parked', agent: 'Leo', subject: RUN, providers: [
      { provider: 'codex', hold: null, until: null, checkFailed: true },
      { provider: 'claude-code', hold: null, until: null, paused: true },
    ] });
    expect(text.body).toContain(m.task_block_provider_check_waiting({ provider: 'Codex CLI' }));
    expect(text.body).toContain(m.task_block_provider_paused({ provider: 'Claude Code' }));
    expect(text.body).not.toContain('Out of quota');
  });
  it('delivers security and error-task notices to the Mac, deduplicating after service restart', async () => {
    const { mac, posted: mine } = fakeMac();
    const { rt, notices } = await service(mac);
    const security: Notice = { type: 'security', advisoryId: 'CVE-test', packageName: 'example', subject: { kind: 'security', projectId: RUN.projectId, findingId: 'f1', title: 'Portal' } };
    const error: Notice = { type: 'error_task', ticket: 'ERR-1', subject: { kind: 'error_task', projectId: RUN.projectId, workItemId: 'w1', title: 'Portal' } };
    notices.notify(security);
    notices.notify(error);
    const restarted = new NoticeService({ db: rt.db, events: rt.events, settings: rt.settings, mac });
    restarted.notify(security);
    restarted.notify(error);
    await tick();
    expect(posted(rt)).toHaveLength(2);
    expect(mine).toEqual([
      { title: 'Critical vulnerability detected', body: 'Portal: critical vulnerability in example (CVE-test). Review the security findings.' },
      { title: 'New task from an error log', body: 'Portal: a new task was created for ERR-1. Review the error ticket.' },
    ]);
  });

  it('tells that an agent waits in the browser', async () => {
    const { mac, posted: mine } = fakeMac();
    const { notices } = await service(mac);
    notices.notify({ type: 'needs_you', what: 'browser', agent: 'Leo', title: 'Type the 2FA code', subject: RUN });
    await tick();
    expect(mine).toEqual([{ title: 'Leo needs you', subtitle: 'Add health check', body: 'Waiting for you in the browser: Type the 2FA code' }]);
  });

  it('sends a park once per subject, also when the run blocks again while it waits', async () => {
    const { mac, posted: mine } = fakeMac();
    const { rt, notices } = await service(mac);

    notices.notify(parked());
    notices.notify(parked());
    await tick();

    expect(posted(rt).map((n) => n.type)).toEqual(['parked']);
    const event = rt.events.readAfter({ after: 0, limit: 10_000 }).find((e) => e.type === 'notice.posted')!;
    expect(event).toMatchObject({ projectId: RUN.projectId, actor: 'system', payload: { notice: parked() } });
    expect(mine).toHaveLength(1);
    // Which agent, which task, which CLIs and when it continues, in the person's local time.
    const time = new Intl.DateTimeFormat('en', { hour: '2-digit', minute: '2-digit', month: 'short', day: 'numeric' }).format(new Date(UNTIL));
    expect(mine[0]).toEqual({
      title: 'Leo is waiting',
      subtitle: 'Add health check',
      body: `Out of quota: Claude Code and Codex CLI. Leo continues at ${time}.`,
    });
  });

  it('sends nothing more for a park within 2 minutes after the subject continued', async () => {
    const { mac, posted: mine } = fakeMac();
    let clock = Date.parse('2026-10-21T12:00:00Z');
    const { rt, notices } = await service(mac, () => clock);

    notices.notify(parked());
    notices.notify(resumed());
    clock += 60_000;
    notices.notify(parked());
    await tick();
    expect(posted(rt).map((n) => n.type)).toEqual(['parked', 'resumed']);
    expect(mine.map((n) => n.title)).toEqual(['Leo is waiting', 'Leo continues']);
    expect(mine[1]).toEqual({ title: 'Leo continues', body: 'Add health check' });

    // That park was not told, so neither is its continue; a park long after it is a new one.
    notices.notify(resumed());
    clock += 3 * 60_000;
    notices.notify(parked());
    expect(posted(rt).map((n) => n.type)).toEqual(['parked', 'resumed', 'parked']);
  });

  it('tells a run whose CLI is held again and again once that it waits and once that it continues', async () => {
    let clock = Date.parse('2026-10-21T12:00:00Z');
    const { rt, notices } = await service(null, () => clock);

    notices.notify(parked());
    // Each release lets the run go on; it finds its CLI held again at once (the 10-minute cooldown).
    for (let cycle = 0; cycle < 5; cycle++) {
      clock += 10 * 60_000;
      notices.notify(resumed());
      clock += 1_000;
      notices.notify(parked());
    }
    expect(posted(rt).map((n) => n.type)).toEqual(['parked', 'resumed']);

    // More than 2 minutes after the last continue, a park is news again.
    clock += 10 * 60_000;
    notices.notify(resumed());
    clock += 3 * 60_000;
    notices.notify(parked());
    expect(posted(rt).map((n) => n.type)).toEqual(['parked', 'resumed', 'parked']);
  });

  it('tells once that a subject that waited before a restart continues, and not its park again', async () => {
    const { rt, notices } = await service(null);
    notices.parkedBefore(RUN);
    notices.notify(parked());
    notices.notify(resumed());
    notices.notify(resumed());
    expect(posted(rt).map((n) => n.type)).toEqual(['resumed']);

    // A subject this runtime knows keeps its own mark: its untold park stays untold.
    const other = { ...RUN, runId: 'r2' };
    notices.notify(resumed(other));
    notices.parkedBefore(other);
    notices.notify(resumed(other));
    expect(posted(rt).map((n) => n.type)).toEqual(['resumed']);
  });

  it('ends a wait quietly when a person resumes the run', async () => {
    let clock = Date.parse('2026-10-21T12:00:00Z');
    const { rt, notices } = await service(null, () => clock);

    notices.notify(parked());
    notices.waitEnded(RUN);
    // It parks again at once: the same wait.
    clock += 1_000;
    notices.notify(parked());
    expect(posted(rt).map((n) => n.type)).toEqual(['parked']);

    // A subject that was not waiting is left alone: its first park is told.
    const other = { ...RUN, runId: 'r2' };
    notices.waitEnded(other);
    notices.notify(parked(other));
    expect(posted(rt).map((n) => n.type)).toEqual(['parked', 'parked']);

    // Ended by a person, a park much later is a new wait.
    notices.waitEnded(RUN);
    clock += 3 * 60_000;
    notices.notify(parked());
    expect(posted(rt).map((n) => n.type)).toEqual(['parked', 'parked', 'parked']);
  });

  it('tells nothing of a continue it never told the park of', async () => {
    const { rt, notices } = await service(null);
    notices.notify(resumed());
    // After a restart the runtime resumes every waiting run; one that parks again at once stays quiet.
    notices.notify(parked());
    expect(posted(rt)).toEqual([]);
  });

  it('tells each subject apart, and says when no CLI can run an agent at all', async () => {
    const { mac, posted: mine } = fakeMac();
    const { rt, notices } = await service(mac);
    const chat: NoticeSubject = { kind: 'chat', projectId: RUN.projectId, conversationId: 'c1', messageId: 'm1' };

    notices.notify(parked());
    notices.notify(parked(chat));
    notices.notify({ type: 'no_engine', agent: 'Ada', subject: { ...RUN, runId: 'r2', title: 'Fix login' }, engines: [{ provider: 'claude-code', state: 'not_installed' }, { provider: 'codex', state: 'signed_out' }] });
    await tick();

    expect(posted(rt).map((n) => [n.type, n.subject.kind])).toEqual([['parked', 'run'], ['parked', 'chat'], ['no_engine', 'run']]);
    expect(mine[1]).toMatchObject({ title: 'Leo is waiting', subtitle: 'Agent Hub' });
    expect(mine[2]).toEqual({ title: 'Ada cannot run', subtitle: 'Fix login', body: 'None of its CLIs is installed or signed in: Claude Code and Codex CLI.' });
  });

  it('says that the CLIs refused the model, not that none is installed, when they did', async () => {
    const { mac, posted: mine } = fakeMac();
    const { notices } = await service(mac);
    notices.notify({ type: 'no_engine', agent: 'Ada', subject: { ...RUN, runId: 'r3' }, engines: [{ provider: 'claude-code', state: 'model_unsupported' }, { provider: 'codex', state: 'model_unsupported' }] });
    notices.notify({ type: 'no_engine', agent: 'Ada', subject: { ...RUN, runId: 'r4' }, engines: [{ provider: 'claude-code', state: 'model_unsupported' }, { provider: 'codex', state: 'not_installed' }, { provider: 'antigravity', state: 'auth' }] });
    await tick();
    expect(mine.map((n) => n.body)).toEqual([
      'The model it is set to is not available on: Claude Code and Codex CLI.',
      'The model it is set to is not available on: Claude Code. Not installed or signed in: Codex CLI and Antigravity.',
    ]);
  });

  it('says when it continues as soon as a CLI is back when no CLI reported a time', async () => {
    const { mac, posted: mine } = fakeMac();
    const { rt, notices } = await service(mac);
    notices.notify({ type: 'parked', agent: 'Leo', subject: RUN, providers: [{ provider: 'antigravity', hold: null, until: null }] });
    await tick();
    expect(mine[0]!.body).toBe('Out of quota: Antigravity. Leo continues as soon as one is back.');
  });

  it('tells a sign-in once a day per CLI, whichever project or subject it comes from', async () => {
    let now = Date.parse('2026-11-05T10:00:00.000Z');
    const { mac, posted: mine } = fakeMac();
    const { rt, notices } = await service(mac, () => now);
    const signIn = (provider: ProviderId, runId: string): Notice => ({ type: 'sign_in', agent: 'Leo', provider, ranOn: 'codex', subject: { ...RUN, runId } });
    notices.notify(signIn('claude-code', 'r1'));
    notices.notify(signIn('claude-code', 'r2'));
    notices.notify(signIn('antigravity', 'r3'));
    now += 25 * 60 * 60_000;
    notices.notify(signIn('claude-code', 'r4'));
    await tick();
    expect(posted(rt).map((notice) => notice.type === 'sign_in' ? [notice.provider, notice.subject.kind === 'run' ? notice.subject.runId : null] : null))
      .toEqual([['claude-code', 'r1'], ['antigravity', 'r3'], ['claude-code', 'r4']]);
    expect(mine[0]).toEqual({ title: 'Worth signing in to Claude Code', body: 'Leo ran on Codex CLI, because Claude Code is signed out. Nothing waits for you; once you sign in, the agents can use Claude Code again.' });
  });

  it('keeps the notice in Orqestria but posts nothing to the Mac while Mac notifications are off', async () => {
    const { mac, posted: mine } = fakeMac();
    const { rt, notices } = await service(mac);
    rt.settings.update({ 'notices.mac': false }, 'test');

    notices.notify(parked());
    await tick();
    expect(posted(rt).map((n) => n.type)).toEqual(['parked']);
    expect(mine).toEqual([]);
    expect(await notices.test()).toBe('off');
  });

  it('writes the Mac notice in the language the person last opened Orqestria in', async () => {
    const { mac, posted: mine } = fakeMac();
    const { rt, notices } = await service(mac);

    notices.rememberLocale('hu');
    notices.rememberLocale('hu');
    expect(rt.settings.get('notices.locale')).toBe('hu');
    // Only a change is stored.
    expect(rt.events.readAfter({ after: 0, limit: 10_000 }).filter((e) => e.type === 'settings.changed')).toHaveLength(1);

    notices.notify(parked());
    await tick();
    expect(mine[0]!.title).toBe(m.srv_core_notice_parked_title({ agent: 'Leo' }, { locale: 'hu' }));
    const time = new Intl.DateTimeFormat('hu', { hour: '2-digit', minute: '2-digit', month: 'short', day: 'numeric' }).format(new Date(UNTIL));
    expect(mine[0]!.body).toContain(time);
  });

  it('never fails the caller when the Mac refuses the notice', async () => {
    const { rt, notices } = await service({ post: async () => { throw new Error('osascript is gone'); }, allow: async () => 'osascript', openSettings: async () => undefined });
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    try {
      expect(() => notices.notify(parked())).not.toThrow();
      notices.notify(parked({ ...RUN, runId: 'r2' }));
      await tick();
    } finally {
      console.error = original;
    }
    expect(posted(rt)).toHaveLength(2);
    // Logged once, not once per notice.
    expect(errors).toHaveLength(1);
  });

  it('sends a test notice through the Mac notifier, or says why it cannot', async () => {
    const { rt, notices: none } = await service(null);
    expect(await none.test()).toBe('unsupported');
    expect(await none.allow()).toBe('unsupported');
    const { mac, posted: mine } = fakeMac('osascript');
    const notices = new NoticeService({ db: rt.db, events: rt.events, settings: rt.settings, mac });
    expect(await notices.test()).toBe('osascript');
    expect(mine).toEqual([{ title: 'Test notification', body: 'This is how Orqestria tells you when an agent waits for a quota and when it continues.' }]);
    expect(await notices.allow()).toBe('applet');

    // macOS could not be asked at all: the route says so in the person's language, as an error.
    const refused = new NoticeService({ db: rt.db, events: rt.events, settings: rt.settings, mac: { ...mac, allow: async () => null } });
    await expect(refused.allow()).rejects.toMatchObject({ code: 'internal_error', message: m.srv_core_notice_allow_failed() });
  });
});

describe('go-live notices', () => {
  it('a golive notice is told every time and names the project', async () => {
    const { mac, posted: mine } = fakeMac();
    const { rt, notices } = await service(mac);
    const subject: NoticeSubject = { kind: 'publish', projectId: RUN.projectId, title: 'Shop', runId: 'run-1' };
    const notice: Notice = { type: 'golive', what: 'published', title: 'Shop', url: 'https://shop.vercel.app', subject };
    notices.notify(notice);
    notices.notify(notice);
    notices.notify({ type: 'golive', what: 'waiting', title: 'Shop', url: null, subject: { ...subject, runId: null } });
    notices.notify({ type: 'golive', what: 'failed', title: 'Shop', url: null, subject });
    await tick();
    expect(posted(rt).map((n) => n.type === 'golive' && n.what)).toEqual(['published', 'published', 'waiting', 'failed']);
    expect(mine).toEqual([
      { title: m.srv_core_notice_golive_published_title(), body: m.srv_core_notice_golive_published_body({ project: 'Shop', url: 'https://shop.vercel.app' }) },
      { title: m.srv_core_notice_golive_published_title(), body: m.srv_core_notice_golive_published_body({ project: 'Shop', url: 'https://shop.vercel.app' }) },
      { title: m.srv_core_notice_golive_waiting_title(), body: m.srv_core_notice_golive_waiting_body({ project: 'Shop' }) },
      { title: m.srv_core_notice_golive_failed_title(), body: m.srv_core_notice_golive_failed_body({ project: 'Shop' }) },
    ]);
  });
});

describe('the notices.locale setting', () => {
  it('takes only a language Orqestria speaks', () => {
    const { rt } = runtime();
    expect(rt.settings.get('notices.locale')).toBe('en');
    expect(rt.settings.get('notices.mac')).toBe(true);
    expect(() => rt.settings.update({ 'notices.locale': 'fr' }, 'test')).toThrow(/notices\.locale/);
    rt.settings.update({ 'notices.locale': 'de' }, 'test');
    expect(rt.settings.get('notices.locale')).toBe('de');
  });
});

describe('notice routes', () => {
  async function serve(rt: Runtime) {
    const server = createHttpServer(rt, { token: 'tok' });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json', ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { server, call };
  }

  it('answers the test, allow and settings routes, and remembers the language of the page that follows the events', async () => {
    const { rt } = runtime();
    const { server, call } = await serve(rt);
    try {
      expect(await (await call('POST', '/api/notices/test', {})).json()).toEqual({ route: 'unsupported' });
      expect(await (await call('POST', '/api/notices/allow', {})).json()).toEqual({ route: 'unsupported' });
      expect(await (await call('POST', '/api/notices/open-settings', {})).json()).toEqual({});
      // The language is Orqestria's own setting, never a person's patch.
      expect((await call('PATCH', '/api/settings', { 'notices.locale': 'hu' })).status).toBe(400);
      expect((await call('PATCH', '/api/settings', { 'notices.mac': false })).status).toBe(200);
      expect(rt.settings.get('notices.mac')).toBe(false);

      const stream = await call('GET', '/api/events/stream', undefined, { 'Accept-Language': 'de-AT,de;q=0.9' });
      expect(stream.status).toBe(200);
      expect(rt.settings.get('notices.locale')).toBe('de');
      await stream.body?.cancel();
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

// ---------------------------------------------------------------- from the runs and the replies

const CHAIN: Engine[] = [
  { provider: 'codex', model: 'astra', effort: 'high' },
  { provider: 'antigravity', model: 'argon', effort: 'high' },
];
const LEO: AgentInput = { name: 'Leo', role: 'Lead developer', provider: 'claude-code', preferredModel: 'opus', preferredEffort: 'high', fallbackEngines: CHAIN };

const writer: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] }) };
  if (req.mode === 'workspace_write') {
    writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase} by ${req.agent.name}\n`);
    return { answer: 'changed files' };
  }
  return { answer: `# ${req.phase}\n\nContent.` };
};

async function until(condition: () => boolean, rt: Runtime): Promise<void> {
  for (let i = 0; i < 300 && !condition(); i++) {
    await rt.chat.idle();
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('notices from runs and replies', () => {
  it('tells once that a run parks, and once that it continues after a release', async () => {
    let n = 0;
    const { rt } = runtime(async (req) => (++n <= 3 ? { ok: false, errorClass: 'rate_limited' } : writer(req)), { cooldownMs: 400 });
    // The server takes the runs over (main.ts): from then on a release resumes the runs waiting for it.
    rt.orchestrator.recover();
    await rt.providers.get();
    const project = await rt.projects.register({ repoPath: await makeRepo(dir!) }, 'test');
    rt.agents.create(LEO, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');

    expect(posted(rt)).toEqual([{
      type: 'parked', agent: 'Leo', subject: { kind: 'run', projectId: project.id, runId: run.id, workItemId: item.id, title: 'Add health check' },
      providers: (run.blockedDetail as { providers: unknown[] }).providers,
    }]);

    // Every CLI comes back one after the other; the run goes on with the first.
    await new Promise((r) => setTimeout(r, 700));
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.state).not.toBe('blocked');
    expect(posted(rt).map((notice) => [notice.type, 'agent' in notice ? notice.agent : null])).toEqual([['parked', 'Leo'], ['resumed', 'Leo']]);
  });

  it('ends the wait quietly when a person resumes a waiting run', async () => {
    let n = 0;
    const { rt } = runtime(async (req) => (++n <= 3 ? { ok: false, errorClass: 'rate_limited' } : writer(req)));
    await rt.providers.get();
    const project = await rt.projects.register({ repoPath: await makeRepo(dir!) }, 'test');
    rt.agents.create(LEO, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['ok'] }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    const ended = vi.spyOn(rt.notices, 'waitEnded');
    const notify = vi.spyOn(rt.notices, 'notify');

    rt.orchestrator.resume(item.id, 'user');
    await rt.orchestrator.waitForIdle();

    expect(ended).toHaveBeenCalledWith({ kind: 'run', projectId: project.id, runId: run.id, workItemId: item.id, title: 'Add health check' });
    expect(notify.mock.calls.map(([notice]) => notice.type)).not.toContain('resumed');
    // Its CLIs are still held: it waits again, and the person is not told twice.
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('blocked');
    expect(posted(rt).map((notice) => notice.type)).toEqual(['parked']);
  });

  it('names the agent that would lead when every CLI is already held as the run starts', async () => {
    const { rt, backend } = runtime(writer);
    await rt.providers.get();
    const project = await rt.projects.register({ repoPath: await makeRepo(dir!) }, 'test');
    rt.agents.create(LEO, 'test');
    const now = Date.now();
    rt.monitor.recordQuota((['claude-code', 'codex', 'antigravity'] as const).map((provider) => ({
      provider, window: 'five_hour', usedPercent: 100, status: 'rate_limited', resetsAt: new Date(now + 3_600_000).toISOString(), source: 'test', observedAt: new Date(now).toISOString(),
    })), null);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['ok'] }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(backend.calls).toEqual([]);
    expect(rt.orchestrator.latestRun(item.id)!.blockedDetail).toMatchObject({ code: 'waiting_providers', agent: 'Leo' });
    expect(posted(rt).map((notice) => [notice.type, 'agent' in notice ? notice.agent : null])).toEqual([['parked', 'Leo']]);
  });

  it('tells once a day that a signed-out CLI is worth signing in to, while the agent runs on another', async () => {
    dir = scratchDir();
    const providers = new ProviderHealthService({
      cwd: dir,
      probeFn: async (adapter, cwd) => (adapter.id === 'claude-code' ? { provider: adapter.id, installed: true, version: 'test', auth: { state: 'logged_out', source: 'test' } } : fakeProbe!(adapter, cwd)),
      listModelsFn: fakeListModels!,
    });
    const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: writer }), providers });
    runtimes.push(rt);
    await rt.providers.get();
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    rt.agents.create(LEO, 'test');
    for (const title of ['Add health check', 'Add a status page']) {
      const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title, acceptance: ['ok'] }, 'u');
      await rt.orchestrator.start(item.id, 'u');
      await rt.orchestrator.waitForIdle();
      expect(rt.orchestrator.latestRun(item.id)!.state).not.toBe('blocked');
    }
    const signIns = posted(rt).filter((notice) => notice.type === 'sign_in');
    expect(signIns).toEqual([expect.objectContaining({ type: 'sign_in', agent: 'Leo', provider: 'claude-code' })]);
  });

  it('tells that no CLI can run an agent whose CLIs are all missing', async () => {
    dir = scratchDir();
    const missing: ProviderId[] = ['claude-code', 'codex', 'antigravity'];
    const providers = new ProviderHealthService({
      cwd: dir,
      probeFn: async (adapter, cwd) => (missing.includes(adapter.id) ? { provider: adapter.id, installed: false, auth: { state: 'unknown', source: 'test' } } : fakeProbe!(adapter, cwd)),
      listModelsFn: fakeListModels!,
    });
    const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: writer }), providers });
    runtimes.push(rt);
    await rt.providers.get();
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    rt.agents.create(LEO, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['ok'] }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(rt.orchestrator.latestRun(item.id)!.blockedDetail).toMatchObject({ code: 'no_engine' });
    expect(posted(rt)).toEqual([expect.objectContaining({ type: 'no_engine', agent: 'Leo', engines: expect.arrayContaining([{ provider: 'claude-code', state: 'not_installed' }]) })]);
  });

  it('tells once that a chat reply waits, and once that it answers', async () => {
    let n = 0;
    const { rt } = runtime((req) => (++n <= 3 ? { ok: false, errorClass: 'quota_exhausted' } : { answer: `${req.agent.name} here` }), { cooldownMs: 400 });
    rt.chat.recover();
    await rt.providers.get();
    const project = await rt.projects.register({ repoPath: await makeRepo(dir!), name: 'Demo' }, 'test');
    const leo = rt.agents.create(LEO, 'test');
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Plan the release' }, 'test');
    await rt.chat.idle();
    const reply = sent.messages[1]!.id;
    expect(rt.chat.message(reply).status).toBe('waiting');
    const subject = { kind: 'chat', projectId: project.id, conversationId: sent.conversation.id, messageId: reply };
    expect(posted(rt)).toEqual([{ type: 'parked', agent: 'Leo', subject, providers: rt.chat.message(reply).waitProviders }]);

    await until(() => rt.chat.message(reply).status === 'done', rt);
    expect(posted(rt).map((notice) => [notice.type, notice.subject])).toEqual([['parked', subject], ['resumed', subject]]);
  });

  it('resumes a waiting reply when its agent is moved to an available engine without unpausing the old one', async () => {
    const { rt, backend } = runtime(() => ({ answer: 'The measurement plan is ready.' }));
    rt.chat.recover();
    await rt.providers.get();
    const project = await rt.projects.register({ repoPath: await makeRepo(dir!), name: 'Measurements' }, 'test');
    const leo = rt.agents.create({ ...LEO, modelSelection: 'manual' }, 'test');
    rt.monitor.setPaused('claude-code', true, 'person');
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Summarize the measurement requirements' }, 'test');
    await rt.chat.idle();
    const reply = sent.messages[1]!.id;
    expect(rt.chat.message(reply)).toMatchObject({ status: 'waiting', waitProviders: [{ provider: 'claude-code', paused: true }] });
    rt.agents.update(leo.id, { provider: 'codex', preferredModel: null, preferredEffort: null, fallbackModels: [] }, 'person');
    await until(() => rt.chat.message(reply).status === 'done', rt);
    expect(rt.chat.message(reply)).toMatchObject({ status: 'done', provider: 'codex' });
    expect(backend.calls.every(call => call.agent.provider === 'codex')).toBe(true);
    expect(rt.monitor.isAvailable('claude-code')).toBe(false);
  });

  it('tells that no CLI can run a teammate in the chat', async () => {
    const { rt } = runtime((req) => ({ ok: false, errorClass: req.agent.provider === 'claude-code' ? 'auth' : 'model_unsupported' }));
    rt.chat.recover();
    await rt.providers.get();
    const project = await rt.projects.register({ repoPath: await makeRepo(dir!), name: 'Demo' }, 'test');
    const leo = rt.agents.create(LEO, 'test');
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Plan the release' }, 'test');
    await rt.chat.idle();
    expect(rt.chat.message(sent.messages[1]!.id).status).toBe('failed');
    expect(posted(rt)).toEqual([expect.objectContaining({ type: 'no_engine', agent: 'Leo', subject: expect.objectContaining({ kind: 'chat', messageId: sent.messages[1]!.id }) })]);
  });

  it('leaves a waiting reply alone when a CLI it does not wait for comes back', async () => {
    // Claude Code cannot take the model, the other two are out of quota for a while: the reply waits for those two.
    const { rt, backend } = runtime((req) => ({ ok: false, errorClass: req.agent.provider === 'claude-code' ? 'model_unsupported' : 'quota_exhausted' }));
    rt.chat.recover();
    await rt.providers.get();
    const project = await rt.projects.register({ repoPath: await makeRepo(dir!), name: 'Demo' }, 'test');
    const leo = rt.agents.create(LEO, 'test');
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Plan the release' }, 'test');
    await rt.chat.idle();
    const reply = sent.messages[1]!.id;
    expect(rt.chat.message(reply).waitProviders.map((p) => p.provider)).toEqual(['codex', 'antigravity']);
    const runs = backend.calls.length;

    // Claude Code is held for a moment and comes back.
    const now = Date.now();
    rt.monitor.recordQuota([{ provider: 'claude-code', window: 'five_hour', usedPercent: 100, status: 'rate_limited', resetsAt: new Date(now + 200).toISOString(), source: 'test', observedAt: new Date(now).toISOString() }], null);
    await until(() => rt.events.readAfter({ after: 0, limit: 10_000 }).some((e) => e.type === 'provider.released' && e.payload.provider === 'claude-code'), rt);
    await rt.chat.idle();

    expect(rt.chat.message(reply).status).toBe('waiting');
    expect(backend.calls).toHaveLength(runs);
    expect(rt.events.readAfter({ after: 0, limit: 10_000 }).filter((e) => e.type === 'chat.message_resumed')).toEqual([]);
    expect(posted(rt).map((notice) => notice.type)).toEqual(['parked']);
  });
});
