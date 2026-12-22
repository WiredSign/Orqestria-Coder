/**
 * A teammate's chat reply walks the agent's engines (engines.ts) as a workflow run does: a CLI out
 * of quota passes the reply to the next one. When every CLI is out, the reply waits for a quota to
 * come back, answers by itself once one is back, also after a restart, and never twice (spec goal 4,
 * "This covers chat too").
 */
import { DatabaseSync } from 'node:sqlite';
import type { ProviderId } from '@orqestria/providers';
import { afterEach, describe, expect, it } from 'vitest';
import type { Agent, AgentInput } from '../src/agents.ts';
import type { ChatTask } from '../src/chatTasks.ts';
import { migrate } from '../src/db.ts';
import type { Engine } from '../src/engines.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { migrations } from '../src/migrations.ts';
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

const CHAIN: Engine[] = [
  { provider: 'codex', model: 'astra', effort: 'high' },
  { provider: 'antigravity', model: 'argon', effort: 'high' },
];
const LEO: AgentInput = { name: 'Leo', role: 'Lead developer', provider: 'claude-code', preferredModel: 'opus', preferredEffort: 'high', fallbackEngines: CHAIN };

/** A probe that finds the CLIs in `missing` not installed, and those in `signedOut` installed but signed out. */
const probeWithout = (missing: ProviderId[], signedOut: ProviderId[] = []): ConstructorParameters<typeof ProviderHealthService>[0]['probeFn'] => async (adapter, cwd) => (
  missing.includes(adapter.id) ? { provider: adapter.id, installed: false, auth: { state: 'unknown', source: 'test' } }
    : signedOut.includes(adapter.id) ? { provider: adapter.id, installed: true, version: 'test', auth: { state: 'logged_out', source: 'test' } }
    : fakeProbe!(adapter, cwd)
);

/** A runtime as the server starts it: its chat takes over the waiting replies (recover), unless `recover: false` (a one-off command). */
function runtime(home: string | null, script: ScriptFn, options: { cooldownMs?: number; missing?: ProviderId[]; signedOut?: ProviderId[]; now?: () => number; recover?: boolean } = {}) {
  const backend = new ScriptedBackend({ script });
  const providers = new ProviderHealthService({ cwd: dir!, probeFn: probeWithout(options.missing ?? [], options.signedOut ?? []), listModelsFn: fakeListModels! });
  const rt = makeRuntime(dir!, home ? { home } : {}, { backend, providers, ...(options.cooldownMs ? { cooldownMs: options.cooldownMs } : {}), ...(options.now ? { now: options.now } : {}) });
  runtimes.push(rt);
  if (options.recover !== false) rt.chat.recover();
  return { rt, backend };
}

async function setup(script: ScriptFn, options: { now?: () => number; cooldownMs?: number; missing?: ProviderId[]; signedOut?: ProviderId[]; recover?: boolean } = {}) {
  dir = scratchDir();
  const { rt, backend } = runtime(null, script, options);
  // The probes as the server warms them at start: the engine gate reads the last result.
  await rt.providers.get();
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Demo' }, 'test');
  const leo = rt.agents.create(LEO, 'test');
  return { rt, backend, project, leo };
}

const calls = (backend: ScriptedBackend) => backend.calls.map((c) => [c.agent.provider, c.model]);
const answer: ScriptFn = (req) => ({ answer: `${req.agent.name} on ${req.agent.provider}` });
const outOfQuota = (first: number): ScriptFn => {
  let n = 0;
  return (req) => (++n <= first ? { ok: false, errorClass: 'quota_exhausted' } : answer(req));
};

async function until(condition: () => boolean, rt: Runtime): Promise<void> {
  for (let i = 0; i < 300 && !condition(); i++) {
    await rt.chat.idle();
    await new Promise((r) => setTimeout(r, 10));
  }
}

const assistants = (rt: Runtime, conversationId: string) => rt.chat.messages(conversationId).filter((m) => m.role === 'assistant');
/** The notices the runtime posted after the first `seen` events, by type. */
const noticesSince = (rt: Runtime, seen: number) => rt.events.readAfter({ after: 0, limit: 10_000 }).slice(seen).filter((e) => e.type === 'notice.posted').map((e) => (e.payload.notice as { type: string }).type);

describe('a chat reply on the engine chain', () => {
  it('continues an automatic reply on its configured fallback when tier mappings become obsolete', async () => {
    const { rt, backend, project, leo } = await setup(answer);
    rt.agents.update(leo.id, { modelSelection: 'auto' }, 'test');
    rt.monitor.setPaused('claude-code', true, 'person');
    rt.workflows.setModelLevels({ codex: { light: 'unavailable-family', balanced: 'unavailable-family', strong: 'unavailable-family' },
      antigravity: { light: 'unavailable-family', balanced: 'unavailable-family', strong: 'unavailable-family' } }, 'test');
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Summarize the measurement requirements' }, 'test');
    await rt.chat.idle();
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'done', provider: 'codex' });
    expect(calls(backend)).toEqual([['codex', 'gpt-6-astra']]);
    expect(rt.monitor.isAvailable('claude-code')).toBe(false);
  });
  it('parks a queued reply if its provider becomes held before the slot is admitted', async () => {
    let stamp = Date.now(), release!: () => void, callsStarted = 0;
    const { rt, backend, project, leo } = await setup(async req => {
      if (++callsStarted === 1) {
        await new Promise<void>(resolve => { release = resolve; });
        return { ok: false, errorClass: 'quota_exhausted', processStarted: false };
      }
      return answer(req);
    }, { missing: ['codex', 'antigravity'], cooldownMs: 60_000, now: () => stamp });
    try {
      const first = await rt.chat.send(project.id, { agentId: leo.id, message: 'First independent request' }, 'test');
      await expect.poll(() => backend.calls.length).toBe(1);
      const second = await rt.chat.send(project.id, { agentId: leo.id, message: 'Second independent request' }, 'test');
      await expect.poll(() => rt.monitor.agentSlots().waiting).toBe(1);
      release();
      await Promise.race([rt.chat.idle(), new Promise((_, reject) => setTimeout(() => reject(new Error('Held chat remained hidden in the provider slot queue')), 1500))]);
      expect(backend.calls).toHaveLength(1);
      expect([first, second].map(sent => rt.chat.message(sent.messages[1]!.id).status)).toEqual(['waiting', 'waiting']);
      expect(rt.monitor.agentSlots()).toMatchObject({ running: 0, waiting: 0 });
      stamp += 60_001;
      rt.monitor.recordProbe([{ provider: 'claude-code', window: 'five_hour', usedPercent: 0, observedAt: new Date(stamp).toISOString(), source: 'synthetic recovery observation' }]);
      await until(() => [first, second].every(sent => rt.chat.message(sent.messages[1]!.id).status === 'done'), rt);
      expect(backend.calls).toHaveLength(3);
      expect([first, second].map(sent => assistants(rt, sent.conversation.id).length)).toEqual([1, 1]);
    } finally { release?.(); rt.chat.stop(); }
  });

  it('answers on the next CLI when the first is rate limited', async () => {
    const { rt, backend, project, leo } = await setup((req) => (req.agent.provider === 'claude-code' ? { ok: false, errorClass: 'rate_limited' } : answer(req)));
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'How do we test this?' }, 'test');
    await rt.chat.idle();

    expect(calls(backend)).toEqual([['claude-code', 'opus'], ['codex', 'gpt-6-astra']]);
    expect(backend.calls[1]).toMatchObject({ agent: { name: 'Leo', provider: 'codex' }, effort: 'high' });
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'done', provider: 'codex', model: 'gpt-6-astra', effort: 'high', content: 'Leo on codex', error: null });
  });

  it('answers on another CLI that can run when the agent has no fallback engine and its own CLI is signed out', async () => {
    const { rt, backend, project } = await setup(answer, { signedOut: ['claude-code'] });
    const solo = rt.agents.create({ ...LEO, name: 'Solo', fallbackEngines: [] }, 'test');
    const sent = await rt.chat.send(project.id, { agentId: solo.id, message: 'How do we test this?' }, 'test');
    await rt.chat.idle();

    expect(calls(backend)).toEqual([['codex', 'gpt-6-astra']]);
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ author: 'Solo', status: 'done', provider: 'codex', content: 'Solo on codex' });
  });

  it('lets a guest the person @-mentions answer on its next CLI too', async () => {
    const { rt, backend, project } = await setup((req) => (req.agent.provider === 'claude-code' && req.agent.name === 'Leo' ? { ok: false, errorClass: 'quota_exhausted' } : answer(req)));
    const sent = await rt.chat.send(project.id, { message: '@Leo what do you think?' }, 'test');
    await rt.chat.idle();

    expect(calls(backend)).toEqual([['claude-code', 'opus'], ['codex', 'gpt-6-astra']]);
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ author: 'Leo', invitedBy: 'person', status: 'done', provider: 'codex', model: 'gpt-6-astra' });
  });

  it('skips a consulted teammate whose CLIs are all out of quota instead of waiting for it', async () => {
    let stamp = Date.now();
    const { rt, project, backend } = await setup((req) => {
      if (req.agent.name === 'Cortex') return { answer: req.prompt.includes('You asked') ? 'Final.' : 'Mine first.\n\n```orqestria-consult\n[{"agent":"Leo","question":"How do we test it?"}]\n```' };
      return { ok: false, errorClass: 'quota_exhausted' };
    }, { cooldownMs: 60_000, now: () => stamp });
    const sent = await rt.chat.send(project.id, { message: 'Plan the release' }, 'test');
    await rt.chat.idle();
    const view = assistants(rt, sent.conversation.id).find((m) => m.round?.step === 'view')!;
    expect(view).toMatchObject({ author: 'Leo', status: 'failed', failure: { kind: 'quota_skipped' }, waitUntil: null });
    const final = assistants(rt, sent.conversation.id).find(m => m.round?.step === 'final')!;
    expect(final.status).toBe('waiting');
    expect(backend.calls.filter(call => call.prompt.includes('You asked'))).toHaveLength(0);
    expect(rt.monitor.agentSlots()).toMatchObject({ running: 0, waiting: 0 });
    stamp += 60_001;
    rt.monitor.recordProbe([{ provider: final.provider as ProviderId, window: 'five_hour', usedPercent: 0, observedAt: new Date(stamp).toISOString(), source: 'synthetic recovery observation' }]);
    await until(() => rt.chat.message(final.id).status === 'done', rt);
    expect(rt.chat.message(final.id)).toMatchObject({ status: 'done', content: 'Final.' });
    expect(backend.calls.filter(call => call.prompt.includes('You asked'))).toHaveLength(1);
    expect(assistants(rt, sent.conversation.id).filter(m => m.round?.step === 'final')).toHaveLength(1);
    expect(rt.chat.message(view.id).failure).toEqual({ kind: 'quota_skipped' });
  });

  it('does not describe a manually paused consultation as quota exhaustion', async () => {
    const { rt, project, leo } = await setup(req => ({ answer: req.prompt.includes('You asked') ? 'Final.'
      : 'Draft.\n\n```orqestria-consult\n[{"agent":"Leo","question":"Check the measurements"}]\n```' }));
    rt.agents.update(leo.id, { modelSelection: 'manual' }, 'test');
    rt.monitor.setPaused('claude-code', true, 'person');
    const sent = await rt.chat.send(project.id, { message: 'Plan the measurement check' }, 'test');
    await rt.chat.idle();
    const view = assistants(rt, sent.conversation.id).find(message => message.round?.step === 'view')!;
    expect(view.failure).toMatchObject({ kind: 'provider_skipped', providers: [{ provider: 'claude-code', paused: true }] });
    expect(assistants(rt, sent.conversation.id).find(message => message.round?.step === 'final')?.status).toBe('done');
  });

  it("keeps a round's final answer a final answer when it waited for a quota: 8 cards, no new round", async () => {
    const items = JSON.stringify(Array.from({ length: 7 }, (_, i) => ({ title: `Item ${i + 1}`, type: 'task', description: 'd', acceptance: ['a'] })));
    let held = 0;
    const { rt, project, leo } = await setup((req) => {
      if (req.agent.name === 'Orion') return { answer: 'Orion view.' };
      if (req.prompt.includes('You asked')) return ++held <= 3 ? { ok: false, errorClass: 'quota_exhausted' } : { answer: `Final.\n\n\`\`\`orqestria-work-items\n${items}\n\`\`\`\n\n\`\`\`orqestria-consult\n[{"agent":"Orion","question":"Again?"}]\n\`\`\`` };
      return { answer: 'Mine first.\n\n```orqestria-consult\n[{"agent":"Orion","question":"Your view?"}]\n```' };
    }, { cooldownMs: 400 });
    rt.agents.create({ name: 'Orion', role: 'Architect', provider: 'codex' }, 'test');
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Plan the release' }, 'test');
    await rt.chat.idle();
    const final = () => assistants(rt, sent.conversation.id).find((m) => m.round?.step === 'final')!;
    expect(final().status).toBe('waiting');
    await until(() => final().status === 'done', rt);
    const draft = assistants(rt, sent.conversation.id).find((m) => m.round?.step === 'draft')!;
    expect([final().round, final().proposals.length, final().content]).toEqual([{ step: 'final', of: draft.id }, 7, 'Final.']);
    expect(assistants(rt, sent.conversation.id).filter((m) => m.round?.step === 'draft')).toHaveLength(1);
  });

  it('waits when every CLI is out of quota, and answers in the same message once one is back', async () => {
    const { rt, backend, project, leo } = await setup(outOfQuota(3), { cooldownMs: 400 });
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Plan the release' }, 'test');
    await rt.chat.idle();

    const reply = sent.messages[1]!.id;
    const waiting = rt.chat.message(reply);
    expect(waiting).toMatchObject({ status: 'waiting', waitUntil: expect.any(String), error: null });
    expect(waiting.waitProviders.map((p) => p.provider)).toEqual(['claude-code', 'codex', 'antigravity']);
    // The earliest of the CLIs' reset times.
    expect(waiting.waitUntil).toBe(waiting.waitProviders.map((p) => p.until!).sort()[0]);
    expect(rt.events.readAfter({ after: 0, limit: 10_000 }).filter((e) => e.type === 'chat.message_waiting').map((e) => e.payload))
      .toEqual([{ conversationId: sent.conversation.id, messageId: reply, until: waiting.waitUntil }]);
    expect(backend.calls).toHaveLength(3);

    await until(() => rt.chat.message(reply).status === 'done', rt);
    expect(rt.chat.message(reply)).toMatchObject({ status: 'done', content: expect.stringMatching(/^Leo on /), waitUntil: null, waitProviders: [] });
    expect(assistants(rt, sent.conversation.id)).toHaveLength(1);
    expect(backend.calls).toHaveLength(4);
  });

  it('answers on a CLI whose hold ended while a later engine ran, instead of failing', async () => {
    let clock = Date.now();
    const { rt, backend, project, leo } = await setup(async (req) => {
      if (req.agent.provider !== 'codex') return answer(req);
      // Advance the monitor's clock inside the later engine, not during durable setup.
      // This proves the intended interleaving even when a disk commit takes over 150 ms.
      expect(rt.monitor.hold('claude-code')).not.toBeNull();
      clock += 300;
      expect(rt.monitor.hold('claude-code')).toBeNull();
      return { ok: false, errorClass: 'rate_limited' };
    }, { missing: ['antigravity'], cooldownMs: 150, now: () => clock });
    rt.monitor.recordOutcome('claude-code', { ok: false, errorClass: 'rate_limited' }, 'test');
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Plan the release' }, 'test');
    await rt.chat.idle();

    expect(calls(backend)).toEqual([['codex', 'gpt-6-astra'], ['claude-code', 'opus']]);
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'done', content: 'Leo on claude-code', failure: null });
    expect(rt.events.readAfter({ after: 0, limit: 10_000 }).filter((e) => e.type === 'notice.posted')).toEqual([]);
  });

  it('leaves a waiting reply waiting after a release until the server takes the chat over', async () => {
    // A runtime a one-off command builds (cli.ts): its scripted backend must never answer the replies.
    const { rt, backend, project, leo } = await setup(outOfQuota(3), { cooldownMs: 300, recover: false });
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Plan the release' }, 'test');
    await rt.chat.idle();
    const reply = sent.messages[1]!.id;
    expect(rt.chat.message(reply).status).toBe('waiting');

    // The first CLI comes back (the others' holds end with it, unannounced).
    await until(() => rt.events.readAfter({ after: 0, limit: 10_000 }).some((e) => e.type === 'provider.released'), rt);
    await new Promise((r) => setTimeout(r, 50));
    await rt.chat.idle();
    expect(rt.chat.message(reply).status).toBe('waiting');
    expect(backend.calls).toHaveLength(3);

    rt.chat.recover();
    await until(() => rt.chat.message(reply).status === 'done', rt);
    expect(rt.chat.message(reply)).toMatchObject({ status: 'done', content: 'Leo on claude-code' });
    expect(backend.calls).toHaveLength(4);
  });

  /** Leo's reply parks with every CLI held for a minute; then the runtime stops. */
  async function parkedThenStopped() {
    const { rt, project, leo } = await setup(outOfQuota(3), { cooldownMs: 60_000 });
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Plan the release' }, 'test');
    await rt.chat.idle();
    const reply = sent.messages[1]!.id;
    expect(rt.chat.message(reply).status).toBe('waiting');
    const firstBack = Date.parse(rt.chat.message(reply).waitUntil!);
    const home = rt.config.home;
    rt.close();
    runtimes.splice(runtimes.indexOf(rt), 1);
    return { home, reply, conversationId: sent.conversation.id, firstBack };
  }

  it('answers after a restart once the CLIs can run again, in the same message', async () => {
    const { home, reply, conversationId } = await parkedThenStopped();
    // The runtime starts again after the CLIs' quota came back: every CLI can run, and nothing is held.
    const { rt: again, backend } = runtime(home, answer, { now: () => Date.now() + 61_000, recover: false });
    const seen = again.events.readAfter({ after: 0, limit: 10_000 }).length;
    // The server starts again and takes the waiting replies over (main.ts).
    again.chat.recover();
    await until(() => again.chat.message(reply).status === 'done', again);

    expect(again.chat.message(reply)).toMatchObject({ status: 'done', content: 'Leo on claude-code', provider: 'claude-code', model: 'opus' });
    expect(assistants(again, conversationId)).toHaveLength(1);
    expect(calls(backend)).toEqual([['claude-code', 'opus']]);
    // The park was told before the restart: that the reply goes on is told once.
    expect(noticesSince(again, seen)).toEqual(['resumed']);
  });

  it('keeps waiting across a restart while the CLIs are held, and answers once the first is back', async () => {
    const { home, reply, conversationId, firstBack } = await parkedThenStopped();
    // The runtime starts again 400 ms before the first CLI is back: the holds are kept with the quota it observed.
    let clock = firstBack - 400;
    const { rt: again, backend } = runtime(home, answer, { now: () => clock, recover: false });
    const seen = again.events.readAfter({ after: 0, limit: 10_000 }).length;
    again.chat.recover();
    await new Promise((r) => setImmediate(r));
    expect(again.chat.message(reply).status).toBe('waiting');
    expect(backend.calls).toHaveLength(0);
    expect(noticesSince(again, seen)).toEqual([]);

    clock = firstBack + 1;
    await until(() => again.chat.message(reply).status === 'done', again);
    expect(again.chat.message(reply)).toMatchObject({ status: 'done', content: 'Leo on claude-code' });
    expect(assistants(again, conversationId)).toHaveLength(1);
    expect(calls(backend)).toEqual([['claude-code', 'opus']]);
    // Told once that it goes on, though the park was told by the runtime before.
    expect(noticesSince(again, seen)).toEqual(['resumed']);
  });

  it('tries a CLI that refused it once after a restart, and waits on for the held ones when it refuses again', async () => {
    // Antigravity refused the sign-in; Claude Code and Codex are out of quota for a minute.
    const { rt, project, leo } = await setup((req) => (req.agent.provider === 'antigravity' ? { ok: false, errorClass: 'auth' } : { ok: false, errorClass: 'quota_exhausted' }), { cooldownMs: 60_000 });
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Plan the release' }, 'test');
    await rt.chat.idle();
    const reply = sent.messages[1]!.id;
    expect(rt.chat.message(reply).waitProviders.map((p) => p.provider)).toEqual(['claude-code', 'codex']);
    const home = rt.config.home;
    rt.close();
    runtimes.splice(runtimes.indexOf(rt), 1);

    // After the restart nothing says Antigravity cannot run: it gets one try, refuses again, and the reply waits on.
    const { rt: again, backend } = runtime(home, (req) => (req.agent.provider === 'antigravity' ? { ok: false, errorClass: 'auth' } : answer(req)), { recover: false });
    again.chat.recover();
    await until(() => backend.calls.length > 0 && again.chat.message(reply).status === 'waiting', again);
    await again.chat.idle();
    expect(calls(backend).map(([provider]) => provider)).toEqual(['antigravity']);
    expect(again.chat.message(reply).waitProviders.map((p) => p.provider)).toEqual(['claude-code', 'codex']);
  });

  it('answers after a restart on a CLI of its chain that can run, while the ones it waited for are still held', async () => {
    // Antigravity was signed out when the reply started; Claude Code and Codex are out of quota for a minute.
    const { rt, project, leo } = await setup((req) => (req.agent.provider === 'antigravity' ? answer(req) : { ok: false, errorClass: 'quota_exhausted' }), { cooldownMs: 60_000, signedOut: ['antigravity'] });
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Plan the release' }, 'test');
    await rt.chat.idle();
    const reply = sent.messages[1]!.id;
    expect(rt.chat.message(reply).waitProviders.map((p) => p.provider)).toEqual(['claude-code', 'codex']);
    const home = rt.config.home;
    rt.close();
    runtimes.splice(runtimes.indexOf(rt), 1);

    // The runtime starts again with Antigravity signed in, before the holds end: the reply goes on there.
    const { rt: again, backend } = runtime(home, answer, { recover: false });
    again.chat.recover();
    await until(() => again.chat.message(reply).status === 'done', again);
    expect(again.chat.message(reply)).toMatchObject({ status: 'done', content: 'Leo on antigravity' });
    expect(calls(backend).map(([provider]) => provider)).toEqual(['antigravity']);
  });

  it('answers on a CLI of its chain that becomes ready again, without waiting for the held ones', async () => {
    // Antigravity's check fails when the reply starts; Claude Code and Codex are out of quota for days.
    const signedOut: ProviderId[] = ['antigravity'];
    const { rt, backend, project, leo } = await setup((req) => (req.agent.provider === 'antigravity' ? answer(req) : { ok: false, errorClass: 'quota_exhausted' }), { cooldownMs: 60_000, signedOut });
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Plan the release' }, 'test');
    await rt.chat.idle();
    const reply = sent.messages[1]!.id;
    expect(rt.chat.message(reply).waitProviders.map((p) => p.provider)).toEqual(['claude-code', 'codex']);

    // Its next check finds Antigravity ready: the reply runs there now.
    signedOut.length = 0;
    await rt.providers.get(true);
    await until(() => rt.chat.message(reply).status === 'done', rt);
    expect(rt.chat.message(reply)).toMatchObject({ status: 'done', content: 'Leo on antigravity' });
    expect(calls(backend).map(([provider]) => provider)).toEqual(['claude-code', 'codex', 'antigravity']);
  });

  it('refuses a new message while a reply waits, and stops a waiting reply', async () => {
    const { rt, project, leo } = await setup(outOfQuota(3), { cooldownMs: 60_000 });
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Plan the release' }, 'test');
    await rt.chat.idle();
    const reply = sent.messages[1]!.id;
    expect(rt.chat.message(reply).status).toBe('waiting');

    await expect(rt.chat.send(project.id, { conversationId: sent.conversation.id, message: 'Hello?' }, 'test')).rejects.toMatchObject({ code: 'conflict' });
    expect(rt.chat.cancel(reply, 'test')).toMatchObject({ status: 'cancelled', error: 'Stopped', waitUntil: null, waitProviders: [] });
    // Once stopped, the conversation takes the next message.
    await expect(rt.chat.send(project.id, { conversationId: sent.conversation.id, agentId: leo.id, message: 'Hello?' }, 'test')).resolves.toBeTruthy();
  });

  it('answers on the one CLI the machine has when the agent names none of it: a chain a person cut, a model a person fixed', async () => {
    const { rt, backend, project } = await setup(answer, { missing: ['claude-code'], signedOut: ['antigravity'] });
    const designer = rt.agents.create({ ...LEO, name: 'Iris', role: 'Brand designer', fallbackEngines: [CHAIN[1]!] }, 'test');
    const counsel = rt.agents.create({ ...LEO, name: 'Vera', role: 'Legal counsel', provider: 'antigravity', preferredModel: 'argon', modelSelection: 'manual', fallbackEngines: [] }, 'test');

    for (const agent of [designer, counsel]) {
      const sent = await rt.chat.send(project.id, { agentId: agent.id, message: 'What do you need from me?' }, 'test');
      await rt.chat.idle();
      expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ author: agent.name, status: 'done', provider: 'codex', content: `${agent.name} on codex` });
    }
    expect(new Set(backend.calls.map((c) => c.agent.provider))).toEqual(new Set(['codex']));
    // What the person set is kept for the day its CLI is set up.
    expect(rt.agents.get(counsel.id)).toMatchObject({ provider: 'antigravity', modelSelection: 'manual', preferredModel: 'argon' });
  });

  it('fails with the reason when none of the CLIs can run the agent', async () => {
    const { rt, backend, project, leo } = await setup(answer, { missing: ['claude-code', 'codex', 'antigravity'] });
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Hello' }, 'test');
    await rt.chat.idle();

    expect(backend.calls).toHaveLength(0);
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({
      status: 'failed',
      error: "None of Leo's CLIs can run now: Claude Code (not installed), Codex CLI (not installed), Antigravity (not installed).",
      // The page says it in its language: the agent's own CLI is not installed.
      failure: { kind: 'not_installed' },
      provider: 'claude-code',
    });
  });

  it('offers the sign-in of the CLI that refused it when no other CLI can run the agent', async () => {
    const { rt, backend, project, leo } = await setup(
      (req) => (req.agent.provider === 'codex' ? { ok: false, errorClass: 'auth', answer: 'Not logged in · Please run codex login' } : answer(req)),
      { missing: ['claude-code', 'antigravity'] },
    );
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Hello' }, 'test');
    await rt.chat.idle();

    expect(calls(backend)).toEqual([['codex', 'gpt-6-astra']]);
    // The CLI's own line about the sign-in is left out; the failure is the sign-in of Codex.
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'failed', content: '', failure: { kind: 'auth' }, provider: 'codex' });
  });

  it('offers the sign-in of a CLI the probe found signed out, ahead of the ones not installed', async () => {
    const { rt, backend, project, leo } = await setup(answer, { missing: ['claude-code', 'codex'], signedOut: ['antigravity'] });
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Hello' }, 'test');
    await rt.chat.idle();

    expect(backend.calls).toHaveLength(0);
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'failed', content: '', failure: { kind: 'auth' }, provider: 'antigravity' });
  });

  it('says the model is not available, not that no CLI is installed, when every CLI refused the model', async () => {
    const { rt, backend, project, leo } = await setup(() => ({ ok: false, errorClass: 'model_unsupported' }));
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Hello' }, 'test');
    await rt.chat.idle();

    expect(calls(backend)).toEqual([['claude-code', 'opus'], ['codex', 'gpt-6-astra'], ['antigravity', 'gemini-4-argon-high']]);
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'failed', failure: { kind: 'model_unsupported', model: 'opus' }, provider: 'claude-code', model: 'opus' });
    const notice = rt.events.readAfter({ after: 0, limit: 10_000 }).find((e) => e.type === 'notice.posted')!.payload.notice as { type: string; engines: unknown };
    expect(notice).toMatchObject({ type: 'no_engine', engines: [{ provider: 'claude-code', state: 'model_unsupported' }, { provider: 'codex', state: 'model_unsupported' }, { provider: 'antigravity', state: 'model_unsupported' }] });
  });
});

describe('an Agent Hub task step on the engine chain', () => {
  const fence = (name: string, value: unknown) => `\n\`\`\`${name}\n${JSON.stringify(value)}\n\`\`\``;
  const SPEC = { title: 'Health', description: 'GET /health', acceptance: ['200'], lead: { agent: 'Leo' }, reviewers: [], subtasks: [], askBeforeStart: true, askBeforeMerge: false, reason: '' };

  /** Cortex gives a task and asks Orion for his view; Orion has no engine but Claude Code (the other CLIs are missing), whose quota runs out on his first view. */
  async function viewWaits(cooldownMs: number) {
    let views = 0, clockOffset = 0;
    const now = () => Date.now() + clockOffset;
    const script: ScriptFn = (req) => {
      if (req.prompt.includes('Now write the specification')) return { answer: `The plan.${fence('orqestria-task-spec', SPEC)}` };
      if (req.prompt.includes('asks for your view before writing its specification')) return ++views === 1 ? { ok: false, errorClass: 'quota_exhausted' } : { answer: 'Split it in two.' };
      return { answer: `A health endpoint.${fence('orqestria-task', { title: 'Health', summary: 'GET /health', consult: ['Orion'] })}` };
    };
    dir = scratchDir();
    const { rt, backend } = runtime(null, script, { cooldownMs, now, missing: ['codex', 'antigravity'] });
    await rt.providers.get();
    const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Demo' }, 'test');
    rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
    const orion: Agent = rt.agents.create({ name: 'Orion', role: 'Software architect and planner', provider: 'claude-code' }, 'test');
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint' }, 'test');
    await until(() => rt.chat.messages(sent.conversation.id).some((m) => m.agentId === orion.id && m.status === 'waiting'), rt);
    const [task] = rt.chat.tasks.list(sent.conversation.id) as [ChatTask];
    const view = rt.chat.messages(sent.conversation.id).find((m) => m.agentId === orion.id)!;
    return { rt, backend, conversationId: sent.conversation.id, task, view, orion, recoverQuota: () => {
      clockOffset += cooldownMs + 1;
      rt.monitor.recordProbe([{ provider: 'claude-code', window: 'five_hour', usedPercent: 0, observedAt: new Date(now()).toISOString(), source: 'synthetic recovery observation' }]);
    } };
  }

  it('lets a planning view wait for a quota, then the task goes on', async () => {
    const { rt, conversationId, task, view, orion } = await viewWaits(400);
    expect(view).toMatchObject({ status: 'waiting', taskId: task.id, invitedBy: 'Cortex' });
    expect(rt.chat.tasks.get(task.id).status).toBe('consulting');

    await until(() => rt.chat.tasks.get(task.id).status !== 'consulting', rt);
    expect(rt.chat.message(view.id)).toMatchObject({ status: 'done', content: 'Split it in two.', taskId: task.id });
    expect(rt.chat.messages(conversationId).filter((m) => m.agentId === orion.id)).toHaveLength(1);
    await until(() => rt.chat.tasks.get(task.id).status === 'awaiting_start', rt);
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_start');
  });

  it('goes on without a waiting planning view the person stops', async () => {
    const { rt, backend, conversationId, task, view, recoverQuota } = await viewWaits(60_000);
    expect(rt.chat.cancel(view.id, 'test')).toMatchObject({ status: 'cancelled' });

    await rt.chat.idle();
    const spec = rt.chat.messages(conversationId).find(m => m.status === 'waiting')!;
    expect(spec).toMatchObject({ author: 'Cortex', taskId: task.id, provider: 'claude-code' });
    expect(backend.calls.filter(call => call.prompt.includes('Now write the specification'))).toHaveLength(0);
    expect(rt.monitor.agentSlots()).toMatchObject({ running: 0, waiting: 0 });
    recoverQuota();
    await until(() => rt.chat.tasks.get(task.id).status === 'awaiting_start', rt);
    expect(rt.chat.message(view.id).status).toBe('cancelled');
    expect(backend.calls.filter(call => call.prompt.includes('asks for your view before writing its specification'))).toHaveLength(1);
    expect(backend.calls.filter(call => call.prompt.includes('Now write the specification'))).toHaveLength(1);
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_start');
    expect(rt.chat.messages(conversationId).filter((m) => m.kind === 'note').map((m) => m.note)).toContainEqual({ kind: 'opinion_skipped', agent: 'Orion', reason: 'stopped' });
  });

  it('lets the specification Cortex writes wait for its CLI, then the task goes on', async () => {
    let specs = 0;
    const script: ScriptFn = (req) => {
      if (req.prompt.includes('Now write the specification')) return ++specs === 1 ? { ok: false, errorClass: 'rate_limited' } : { answer: `The plan.${fence('orqestria-task-spec', SPEC)}` };
      return { answer: `A health endpoint.${fence('orqestria-task', { title: 'Health', summary: 'GET /health', consult: [] })}` };
    };
    dir = scratchDir();
    // Claude Code is the only CLI here: with nowhere else to go, the specification waits for it.
    const { rt, backend } = runtime(null, script, { cooldownMs: 400, missing: ['codex', 'antigravity'] });
    await rt.providers.get();
    const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Demo' }, 'test');
    rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint' }, 'test');
    await until(() => rt.chat.messages(sent.conversation.id).some((m) => m.status === 'waiting'), rt);

    const [task] = rt.chat.tasks.list(sent.conversation.id) as [ChatTask];
    const spec = rt.chat.messages(sent.conversation.id).find((m) => m.status === 'waiting')!;
    expect(spec).toMatchObject({ author: 'Cortex', taskId: task.id, provider: 'claude-code', waitProviders: [{ provider: 'claude-code' }] });
    expect(rt.chat.tasks.get(task.id).status).toBe('specifying');

    await until(() => rt.chat.tasks.get(task.id).status === 'awaiting_start', rt);
    expect(rt.chat.message(spec.id)).toMatchObject({ status: 'done', content: 'The plan.' });
    // With no other CLI, Cortex waits for its own: the specification is written again on Claude Code.
    expect(backend.calls.filter((c) => c.prompt.includes('Now write the specification')).map((c) => c.agent.provider)).toEqual(['claude-code', 'claude-code']);
  });
});

describe('the chat_waiting migration', () => {
  it('keeps every message as it was, in its order, and lets a reply wait', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    for (const m of migrations.slice(0, migrations.findIndex((m) => m.id === '0034_chat_waiting'))) {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(m.id, 'then');
    }
    db.exec(`
      INSERT INTO projects (id, name, repo_path, default_branch, created_at, updated_at) VALUES ('p1', 'P', '/repo', 'main', 't', 't');
      INSERT INTO agents (id, name, role, persona, provider, fallback_models, active, created_at, updated_at) VALUES ('a1', 'Leo', 'Dev', '{}', 'codex', '[]', 1, 't', 't');
      INSERT INTO chat_conversations (id, project_id, agent_id, title, created_by, created_at, updated_at) VALUES ('c1', 'p1', NULL, 'Hi', 'u', 't', 't');
      INSERT INTO chat_messages (rowid, id, conversation_id, role, author, agent_id, content, status, error, provider, model, skill_id, proposals, created_at, completed_at, invited_by, effort, kind, task_id, note, usage, failure)
        VALUES (2, 'm3', 'c1', 'assistant', 'Leo', 'a1', 'Answer', 'failed', 'Codex CLI failed.', 'codex', 'gpt-6-sol', NULL, '[]', 't2', 't3', 'person', 'high', 'message', NULL, NULL, '{"inputTokens":3}', '{"kind":"unknown","exitCode":1}'),
               (3, 'm1', 'c1', 'user', 'u', NULL, 'Hello', 'done', NULL, NULL, NULL, 's1', '[]', 't1', 't1', NULL, NULL, 'message', NULL, NULL, NULL, NULL),
               (4, 'm2', 'c1', 'assistant', 'Orqestria', NULL, '✓ done', 'done', NULL, NULL, NULL, NULL, '[]', 't2', 't2', NULL, NULL, 'note', 'task1', '{"kind":"done","title":"T"}', NULL, NULL);
      -- Explicit noncontiguous rowids expose a migration copy that numbers existing rows again.
    `);
    const before = db.prepare('SELECT rowid, * FROM chat_messages ORDER BY rowid').all();

    const applied = migrate(db);
    expect(applied[0]).toBe('0034_chat_waiting');
    expect(applied).toEqual(migrations.slice(migrations.findIndex(migration => migration.id === '0034_chat_waiting')).map(migration => migration.id));
    expect(migrate(db)).toEqual([]);
    const after = db.prepare('SELECT rowid, * FROM chat_messages ORDER BY rowid').all() as Array<Record<string, unknown>>;
    expect(after.map(({ wait_until, wait_providers, wait_job, active_skills, round, proposal_overflow, session_id, ...kept }) => kept)).toEqual(before);
    expect(after.every((row) => row.wait_until === null && row.wait_providers === null && row.wait_job === null)).toBe(true);
    expect(after.map((row) => [row.id, row.rowid])).toEqual([['m3', 2], ['m1', 3], ['m2', 4]]);
    // The failure column of 0032_message_failure stays where 0032 put it, with what it held.
    const columns = (db.prepare('PRAGMA table_info(chat_messages)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(columns.slice(columns.indexOf('usage'))).toEqual(['usage', 'failure', 'wait_until', 'wait_providers', 'wait_job', 'active_skills', 'round', 'proposal_overflow', 'session_id']);
    expect(after.find((row) => row.id === 'm3')).toMatchObject({ failure: '{"kind":"unknown","exitCode":1}' });
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'chat_messages_conversation'").get())
      .toEqual({ sql: 'CREATE INDEX chat_messages_conversation ON chat_messages(conversation_id, created_at)' });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    db.prepare("UPDATE chat_messages SET status = 'waiting', wait_until = 'u', wait_providers = '[]', wait_job = '{}' WHERE id = 'm3'").run();
    expect(() => db.prepare("UPDATE chat_messages SET status = 'paused' WHERE id = 'm3'").run()).toThrow(/CHECK/);
    expect(() => db.prepare("UPDATE chat_messages SET kind = 'other' WHERE id = 'm3'").run()).toThrow(/CHECK/);
    // Delete only this test's dedicated lifecycle probe; all migrated messages remain intact.
    db.exec(`INSERT INTO chat_conversations (id, project_id, agent_id, title, created_by, created_at, updated_at)
      VALUES ('cascade-probe', 'p1', NULL, 'Probe', 'u', 't', 't');
      INSERT INTO chat_messages (id, conversation_id, role, author, content, status, proposals, created_at, kind)
      VALUES ('cascade-child', 'cascade-probe', 'user', 'u', 'probe', 'done', '[]', 't', 'message');`);
    const preserved = db.prepare('SELECT rowid, * FROM chat_messages WHERE conversation_id = ? ORDER BY rowid').all('c1');
    db.prepare('DELETE FROM chat_conversations WHERE id = ?').run('cascade-probe');
    expect(db.prepare('SELECT id FROM chat_messages WHERE id = ?').get('cascade-child')).toBeUndefined();
    expect(db.prepare('SELECT rowid, * FROM chat_messages ORDER BY rowid').all()).toEqual(preserved);
    db.close();
  });

  it('records the new ids without running them again on a scratch database that ran them under their former ids', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    for (const m of migrations) {
      // Before the merge with main this branch ran them as 0031 and 0032, ahead of main's 0031 and 0032.
      const id = m.id === '0033_agent_engines' ? '0031_agent_engines' : m.id === '0034_chat_waiting' ? '0032_chat_waiting' : m.id;
      // The old branch had no Hub tables; their later alteration must run after main creates them.
      if (m.id === '0031_hub_suggestions' || m.id === '0032_message_failure' || m.id === '0050_hub_suggestion_failures' || m.id === '0065_hub_suggestion_provider_error' || m.id === '0097_hub_idea_kind') continue;
      // The former 0032_chat_waiting had no failure column to keep yet.
      db.exec(m.id === '0034_chat_waiting' ? m.sql.replaceAll(', failure', '').replace(/\n\s*failure TEXT,/, '') : m.sql);
      db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(id, 'then');
    }

    expect(migrate(db)).toEqual(['0031_hub_suggestions', '0032_message_failure', '0050_hub_suggestion_failures', '0065_hub_suggestion_provider_error', '0097_hub_idea_kind']);
    const recorded = (db.prepare('SELECT id FROM schema_migrations ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id);
    expect(recorded).toEqual([...migrations.map((m) => m.id), '0031_agent_engines', '0032_chat_waiting'].sort());
    const columns = (db.prepare('PRAGMA table_info(chat_messages)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(columns).toEqual(expect.arrayContaining(['failure', 'wait_until', 'wait_providers', 'wait_job']));
    const hubColumns = (db.prepare('PRAGMA table_info(hub_suggestion_pools)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(hubColumns).toContain('error');
  });

  describe('Cortex on a CLI whose own default model this account cannot use', () => {
    // The CLI's config names a model the account has no access to (a desktop app wrote it): the CLI refuses before any work.
    const refusesDefault: ScriptFn = (req) => (req.model === null ? { ok: false, errorClass: 'model_unsupported', model: 'gpt-6.2-astra', processStarted: false } : { answer: `Cortex on ${req.model}` });

    it('answers once more on the newest model of the default family the CLI lists', async () => {
      const { rt, backend, project } = await setup(refusesDefault);
      const sent = await rt.chat.send(project.id, { message: 'Where does the project stand?', provider: 'codex' }, 'test');
      await until(() => assistants(rt, sent.conversation.id).every((m) => m.status !== 'running'), rt);
      expect(calls(backend)).toEqual([['codex', null], ['codex', 'gpt-6-astra']]);
      expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'done', content: 'Cortex on gpt-6-astra', provider: 'codex', model: 'gpt-6-astra' });
    });

    it('keeps a model the person chose for Cortex: it fails visibly, with no second run', async () => {
      const { rt, backend, project } = await setup((req) => ({ ok: false, errorClass: 'model_unsupported', model: req.model ?? undefined }));
      const sent = await rt.chat.send(project.id, { message: 'Where does the project stand?', provider: 'codex', model: 'gpt-6-sol' }, 'test');
      await until(() => assistants(rt, sent.conversation.id).every((m) => m.status !== 'running'), rt);
      expect(calls(backend)).toEqual([['codex', 'gpt-6-sol']]);
      expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'failed', failure: { kind: 'model_unsupported' } });
    });
  });

  describe('Cortex left to the first usable CLI', () => {
    it('moves on to the next CLI when its own runs out of quota, as a teammate does', async () => {
      const { rt, backend, project } = await setup((req) => (req.agent.provider === 'claude-code' ? { ok: false, errorClass: 'quota_exhausted', processStarted: false } : { answer: `Cortex on ${req.agent.provider}` }));
      const sent = await rt.chat.send(project.id, { message: 'Where does the project stand?' }, 'test');
      await until(() => assistants(rt, sent.conversation.id).every((m) => m.status !== 'running'), rt);
      expect(backend.calls.map((c) => c.agent.provider)).toEqual(['claude-code', 'codex']);
      expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'done', content: 'Cortex on codex', provider: 'codex' });
    });

    it('keeps a CLI the person chose for Cortex: no other CLI runs the reply', async () => {
      const { rt, backend, project } = await setup(() => ({ ok: false, errorClass: 'quota_exhausted', processStarted: false }));
      const sent = await rt.chat.send(project.id, { message: 'Where does the project stand?', provider: 'codex' }, 'test');
      await until(() => assistants(rt, sent.conversation.id).every((m) => m.status !== 'running'), rt);
      expect(backend.calls.map((c) => c.agent.provider)).toEqual(['codex']);
      expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ provider: 'codex' });
    });
  });
});
