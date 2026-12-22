/**
 * Hub replies and the licence (licence keys design, "Where it is enforced"): without a valid key a
 * reply waits instead of starting an agent, and answers in the same message once a key is
 * activated. A quota release does not wake it, and a restart without a key keeps it waiting.
 */
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentInput } from '../src/agents.ts';
import { resumesByItself } from '../src/chatTasks.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { publicKeyOf, signJws, signKey, type TrustedKey } from '../src/licence/key.ts';
import type { StatusFetch } from '../src/licence/service.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const { privateKey } = generateKeyPairSync('ed25519');
const trusted: TrustedKey[] = [{ kid: 'test-1', publicKey: publicKeyOf(privateKey) }];
const nowS = Math.floor(Date.now() / 1000);
const validKey = signKey({ sn: '7K2M9QXP', name: 'Kiss Péter', src: 'friend', plan: 'full', iat: nowS, exp: nowS + 30 * 86_400 }, 'test-1', privateKey);
const LEO: AgentInput = { name: 'Leo', role: 'Lead developer', provider: 'claude-code', preferredModel: 'opus', preferredEffort: 'high' } as AgentInput;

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

/** The status file's answer, which a test can change to withdraw the key. */
const statusAnswer = { withdrawn: [] as string[] };
const licenceFetch: StatusFetch = async () => ({
  ok: true, status: 200, headers: { get: () => null },
  text: async () => JSON.stringify({ status: signJws({ iat: nowS, withdrawn: statusAnswer.withdrawn }, 'test-1', privateKey) }),
});
const answers: ScriptFn = (req) => ({ answer: `${req.agent.name} answers` });

/** A runtime as the server starts it (its chat takes the waiting replies over), asking for a licence. */
function runtime(home?: string, cooldownMs?: number, script: ScriptFn = answers) {
  statusAnswer.withdrawn = [];
  const backend = new ScriptedBackend({ script });
  const rt = makeRuntime(dir!, home ? { home } : {}, { backend, licence: { required: true, trusted }, licenceFetch, ...(cooldownMs ? { cooldownMs } : {}) });
  runtimes.push(rt);
  rt.chat.recover();
  return { rt, backend };
}

async function until(condition: () => boolean, rt: Runtime): Promise<void> {
  for (let i = 0; i < 300 && !condition(); i++) {
    await rt.chat.idle();
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function setup(cooldownMs?: number) {
  dir = scratchDir();
  const { rt, backend } = runtime(undefined, cooldownMs);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Demo' }, 'test');
  const leo = rt.agents.create(LEO, 'test');
  const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Plan the release' }, 'test');
  await rt.chat.idle();
  return { rt, backend, reply: sent.messages[1]!.id };
}

describe('Hub replies and the licence', () => {
  it('waits instead of running when there is no licence', async () => {
    const { rt, backend, reply } = await setup();
    expect(rt.chat.message(reply)).toMatchObject({ status: 'waiting', waitLicence: true, waitProviders: [], waitUntil: null });
    expect(backend.calls).toHaveLength(0);
  });

  it('answers the waiting reply in the same message once a key is activated', async () => {
    const { rt, backend, reply } = await setup();
    rt.licence.activate(validKey);
    await until(() => rt.chat.message(reply).status === 'done', rt);
    expect(rt.chat.message(reply)).toMatchObject({ status: 'done', content: 'Leo answers', waitLicence: false });
    expect(backend.calls).toHaveLength(1);
  });

  it('is not woken by a quota release', async () => {
    const { rt, backend, reply } = await setup(50);
    // A short hold on Claude Code, whose end the monitor tells every listener.
    rt.monitor.recordOutcome('claude-code', { ok: false, cancelled: false, errorClass: 'rate_limited' }, 'test');
    const released = () => rt.events.readAfter({ after: 0, limit: 10_000 }).some((e) => e.type === 'provider.released');
    await until(released, rt);
    expect(released()).toBe(true);
    await rt.chat.idle();
    expect(rt.chat.message(reply).status).toBe('waiting');
    expect(backend.calls).toHaveLength(0);
  });

  it('keeps waiting after a restart without a key, and answers once one is activated', async () => {
    const first = await setup();
    const home = first.rt.config.home;
    await first.rt.chat.idle();
    first.rt.close();
    runtimes.splice(runtimes.indexOf(first.rt), 1);
    const { rt, backend } = runtime(home);
    await rt.chat.idle();
    expect(rt.chat.message(first.reply).status).toBe('waiting');
    expect(backend.calls).toHaveLength(0);
    rt.licence.activate(validKey);
    await until(() => rt.chat.message(first.reply).status === 'done', rt);
    expect(rt.chat.message(first.reply).status).toBe('done');
  });

  it('waits for the key when it ends while the reply waits for a CLI slot', async () => {
    dir = scratchDir();
    let free!: () => void;
    const held = new Promise<void>((r) => { free = r; });
    let first = true;
    const { rt, backend } = runtime(undefined, undefined, async (req) => {
      if (first) {
        first = false;
        await held;
      }
      return { answer: `${req.agent.name} answers` };
    });
    rt.settings.update({ 'providers.maxConcurrent': 1 }, 'test');
    rt.licence.activate(validKey);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Demo' }, 'test');
    const leo = rt.agents.create(LEO, 'test');
    const replies = [
      (await rt.chat.send(project.id, { agentId: leo.id, message: 'First' }, 'test')).messages[1]!.id,
      (await rt.chat.send(project.id, { agentId: leo.id, message: 'Second' }, 'test')).messages[1]!.id,
    ];
    await new Promise((r) => setTimeout(r, 100));
    statusAnswer.withdrawn = ['7K2M9QXP'];
    await rt.licence.refreshStatus();
    free();
    await rt.chat.idle();
    // The reply that had the slot finishes; the one that waited for it waits for a key instead.
    const states = replies.map((id) => rt.chat.message(id)).map((msg) => `${msg.status}:${msg.waitLicence}`).sort();
    expect(states).toEqual(['done:false', 'waiting:true']);
    expect(backend.calls).toHaveLength(1);
    expect(rt.monitor.degraded('claude-code')).toBeFalsy();
  });

  it('answers once its CLI is back when the key came while every CLI was held', async () => {
    const { rt, backend, reply } = await setup(300);
    for (const provider of ['claude-code', 'codex', 'antigravity']) rt.monitor.recordOutcome(provider, { ok: false, cancelled: false, errorClass: 'rate_limited' }, 'test');
    rt.licence.activate(validKey);
    await rt.chat.idle();
    expect(rt.chat.message(reply).status).toBe('waiting');
    await until(() => rt.chat.message(reply).status === 'done', rt);
    expect(rt.chat.message(reply)).toMatchObject({ status: 'done', content: 'Leo answers' });
    expect(backend.calls).toHaveLength(1);
  });

  it('counts a licence block as one that lifts by itself, and a licence refusal as no CLI failure', async () => {
    expect(resumesByItself({ code: 'licence' }, 'Waiting for a licence key')).toBe(true);
    const { rt } = await setup();
    for (let i = 0; i < 10; i++) rt.monitor.recordOutcome('codex', { ok: false, cancelled: false, errorClass: 'licence' }, 'test');
    expect(rt.monitor.degraded('codex')).toBeFalsy();
  });
});
