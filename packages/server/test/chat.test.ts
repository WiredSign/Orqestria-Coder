/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted field by field */
import { runRecord } from '../src/learning/runRecord.ts';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { listMcp } from '@orqestria/providers';
import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { extractLaunchRecipeProposal, extractProposals, extractSkillTags, mentionedAgents, proposalBrief, type ChatMessage, type WorkItemProposal } from '../src/chat.ts';
import { demoScript, ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { migrate } from '../src/db.ts';
import { ACCEPTANCE_CRITERIA_RULE } from '../src/executionPolicy.ts';
import { createHttpServer } from '../src/http.ts';
import { OVERVIEW_CHARS, OVERVIEW_KEY } from '../src/knowledge.ts';
import { migrations } from '../src/migrations.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { data, WEB_CONTENT_RULE } from '../src/workflow/prompts.ts';
import { cleanup, fakeProbe, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;

afterEach(async () => {
  await rt?.chat.idle();
  rt?.close();
  if (dir) cleanup(dir);
});

type Probe = NonNullable<ConstructorParameters<typeof ProviderHealthService>[0]['probeFn']>;

async function setup(options: { script?: ScriptFn; delayMs?: number; probe?: Probe } = {}) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ ...(options.script ? { script: options.script } : {}), ...(options.delayMs ? { delayMs: options.delayMs } : {}) });
  const deps: Parameters<typeof makeRuntime>[2] = { backend };
  // The CLIs' model lists without running them: each adapter's known models and effort levels.
  const listModelsFn: ConstructorParameters<typeof ProviderHealthService>[0]['listModelsFn'] = async (adapter) => ({
    provider: adapter.id, models: [...adapter.knownModels], source: adapter.id === 'claude-code' ? 'fallback' : 'live', reason: 'test', options: adapter.modelOptions([...adapter.knownModels]),
  });
  deps.providers = new ProviderHealthService({ cwd: dir, probeFn: options.probe ?? fakeProbe!, listModelsFn });
  rt = makeRuntime(dir, {}, deps);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Demo' }, 'test');
  return { backend, project };
}

/** A promise and the function that resolves it. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** `promise`, or a failure saying `message` once `ms` have passed. */
function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(message)), ms))]);
}

const probeWith = (states: Record<string, { installed?: boolean; auth?: 'logged_in' | 'logged_out' | 'unknown' }>): Probe => async (adapter) => ({
  provider: adapter.id,
  installed: states[adapter.id]?.installed ?? true,
  auth: { state: states[adapter.id]?.auth ?? 'logged_in', source: 'test' },
});

it('keeps a CLI goal loop marker out of the reply a person reads', async () => {
  const { project } = await setup({ script: () => ({ answer: 'The shelf plan is ready.\n\n<!-- GOAL_COMPLETE -->' }) });
  const sent = await rt.chat.send(project.id, { message: 'Plan the shelves' }, 'test');
  await rt.chat.idle();
  expect(rt.chat.message(sent.messages[1]!.id).content).toBe('The shelf plan is ready.');
});

it('queues follow-up messages durably and answers them together in one turn after the current reply', async () => {
  const { project, backend } = await setup({ delayMs: 150, script: () => ({ answer: 'Completed prior answer.' }) });
  const first = await rt.chat.send(project.id, { message: 'First request' }, 'test');
  const second = await rt.chat.send(project.id, { conversationId: first.conversation.id, message: 'Second request', queue: true }, 'test');
  const third = await rt.chat.send(project.id, { conversationId: first.conversation.id, message: 'Third request', queue: true }, 'test');
  expect(second.messages[1]).toMatchObject({ status: 'waiting', queued: true });
  expect(third.messages[1]).toMatchObject({ status: 'waiting', queued: true });
  expect(backend.calls.length).toBeLessThanOrEqual(1);
  await rt.chat.idle();
  expect(rt.chat.message(second.messages[1]!.id).status).toBe('done');
  expect(rt.chat.message(third.messages[1]!.id).status).toBe('done');
  // What was typed behind a reply in progress is one turn, not one turn per message.
  expect(backend.calls).toHaveLength(2);
  expect(backend.calls[1]!.prompt).toContain('Completed prior answer.');
  expect(backend.calls[1]!.prompt).toContain('Second request');
  expect(backend.calls[1]!.prompt).toContain('Third request');
  expect(rt.chat.message(second.messages[1]!.id).content).toBe('Completed prior answer.');
  expect(rt.chat.message(third.messages[1]!.id).content).toBe(m.srv_chat_queued_answered_together());
});

it('answers spoken fragments queued behind a reply together in one turn', async () => {
  // Orqestria Finance (2026-12-13): a person speaking with pauses sent "hasonló", ", aminek" as their own messages; each
  // queued a full turn of its own, and the long request behind them waited minutes and never got its own answer.
  const { project, backend } = await setup({ delayMs: 150, script: () => ({ answer: 'Prior spoken answer.' }) });
  const spoken = (id: string, text: string, conversationId?: string) => rt.chat.recordVoice(project.id, { id, ...(conversationId ? { conversationId } : {}), role: 'user', text }, 'test');
  const first = spoken('v1', 'The warehouse app should track pallets');
  await rt.chat.sendVoice(project.id, { conversationId: first.conversation.id, userMessageId: first.message.id }, 'test');
  const replies: string[] = [];
  for (const [id, text] of [['v2', 'by'], ['v3', 'shelf and date, and export them to a spreadsheet']] as const) {
    const said = spoken(id, text, first.conversation.id);
    const sent = await rt.chat.sendVoice(project.id, { conversationId: first.conversation.id, userMessageId: said.message.id }, 'test');
    replies.push(sent.messages[1]!.id);
  }
  await rt.chat.idle();
  expect(backend.calls).toHaveLength(2);
  expect(backend.calls[1]!.prompt).toContain('by');
  expect(backend.calls[1]!.prompt).toContain('export them to a spreadsheet');
  expect(rt.chat.message(replies[1]!).content).toBe(m.srv_chat_queued_answered_together());
});

it('decides a technical question in the person\'s place and goes on; a question that is the person\'s waits for them', async () => {
  // Orqestria Finance (2026-12-13): an autonomous lead asked the person whether to merge a branch into main and how to
  // fix a build file; the rules said not to, nothing held it. The speaker names its question's class; code acts on it.
  const asks = (cls: string) => `Should the importer retry failed rows?\n\n\`\`\`orqestria-question\n{"class":"${cls}","recommendation":"Retry three times"}\n\`\`\``;
  let turn = 0;
  const { project, backend } = await setup({ script: () => ({ answer: ++turn === 1 ? asks('technical_direction') : turn === 2 ? asks('technical_direction') : asks('direction') }) });
  const sent = await rt.chat.send(project.id, { message: 'Build the importer', autonomy: 'autonomous' }, 'test');
  await rt.chat.idle();
  // One reply asked, one more decided it and went on; that one is not taken back again, so the turns stay bounded.
  expect(backend.calls).toHaveLength(2);
  expect(backend.calls[1]!.prompt).toContain('Retry three times');
  expect(rt.chat.message(sent.messages[1]!.id).content).toBe('Should the importer retry failed rows?');
  const later = await rt.chat.send(project.id, { conversationId: sent.conversation.id, message: 'And the pricing?', autonomy: 'autonomous' }, 'test');
  await rt.chat.idle();
  // The owner's own call (direction) is the person's at every autonomy.
  expect(backend.calls).toHaveLength(3);
  expect(rt.chat.message(later.messages[1]!.id).status).toBe('done');
});

it('preserves queued turns across restart and skips cancelled queued turns', async () => {
  const { project } = await setup({ delayMs: 500, script: () => ({ answer: 'First answer.' }) });
  const first = await rt.chat.send(project.id, { message: 'First request' }, 'test');
  const cancelled = await rt.chat.send(project.id, { conversationId: first.conversation.id, message: 'Cancelled request', queue: true }, 'test');
  const next = await rt.chat.send(project.id, { conversationId: first.conversation.id, message: 'Surviving request', queue: true }, 'test');
  rt.chat.cancel(cancelled.messages[1]!.id, 'test');
  const config = rt.config;
  rt.close();
  await rt.chat.idle();
  const backend = new ScriptedBackend({ script: () => ({ answer: 'After restart.' }) });
  rt = makeRuntime(dir, { home: config.home }, { backend });
  rt.chat.recover();
  await rt.chat.idle();
  expect(rt.chat.message(cancelled.messages[0]!.id).status).toBe('cancelled');
  expect(rt.chat.message(cancelled.messages[1]!.id).status).toBe('cancelled');
  expect(rt.chat.message(next.messages[1]!.id)).toMatchObject({ status: 'done', content: 'After restart.' });
  // The first reply the restart cut off answers once more, then the surviving turn.
  expect(rt.chat.message(first.messages[1]!.id)).toMatchObject({ status: 'done', content: 'After restart.' });
  expect(backend.calls).toHaveLength(2);
  expect(backend.calls.every((call) => !call.prompt.includes('Cancelled request'))).toBe(true);
});

it('keeps queued turns through a power-off and answers them together when power returns', async () => {
  const { project, backend } = await setup({ delayMs: 400, script: (req) => ({ answer: req.prompt.includes('Second request') ? 'Second answer.' : 'Other answer.' }) });
  const first = await rt.chat.send(project.id, { message: 'First request' }, 'test');
  await vi.waitFor(() => expect(backend.calls).toHaveLength(1));
  const second = await rt.chat.send(project.id, { conversationId: first.conversation.id, message: 'Second request', queue: true }, 'test');
  const third = await rt.chat.send(project.id, { conversationId: first.conversation.id, message: 'Third request', queue: true }, 'test');
  await rt.power.set(false);
  // The reply in progress is a person's stop; what the person typed behind it is not.
  expect(rt.chat.message(first.messages[1]!.id).status).toBe('cancelled');
  expect(rt.chat.message(second.messages[0]!.id).status).toBe('done');
  expect(rt.chat.message(second.messages[1]!.id)).toMatchObject({ status: 'waiting', queued: true });
  expect(rt.chat.message(third.messages[1]!.id)).toMatchObject({ status: 'waiting', queued: true });
  const callsWhileOff = backend.calls.length;
  await rt.power.set(true);
  await vi.waitFor(() => expect(rt.chat.message(second.messages[1]!.id).status).toBe('done'), { timeout: 5_000 });
  expect(rt.chat.message(second.messages[1]!.id)).toMatchObject({ status: 'done', content: 'Second answer.' });
  expect(rt.chat.message(third.messages[1]!.id).status).toBe('done');
  expect(backend.calls).toHaveLength(callsWhileOff + 1);
});

it('pushes a queued turn immediately, stopping the active reply so the terminal receives the pushed request', async () => {
  const { project, backend } = await setup({ delayMs: 2_000, script: (req) => ({ answer: req.prompt.includes('Immediate request') ? 'Pushed answer.' : 'Slow answer.' }) });
  const first = await rt.chat.send(project.id, { message: 'Slow request' }, 'test');
  await vi.waitFor(() => expect(backend.calls).toHaveLength(1));
  const queued = await rt.chat.send(project.id, { conversationId: first.conversation.id, message: 'Immediate request', queue: true }, 'test');
  expect(queued.messages[1]).toMatchObject({ status: 'waiting', queued: true });

  const pushed = rt.chat.pushQueued(queued.messages[1]!.id, 'test');
  expect(pushed).toMatchObject({ id: queued.messages[1]!.id, status: 'running', queued: false });
  await rt.chat.idle();
  expect(rt.chat.message(first.messages[1]!.id).status).toBe('cancelled');
  expect(rt.chat.message(queued.messages[1]!.id)).toMatchObject({ status: 'done', content: 'Pushed answer.' });
  expect(backend.calls).toHaveLength(2);
  expect(backend.calls[1]!.prompt).toContain('Immediate request');
});

it('reorders queued turns and puts them to the one turn in the new sequence', async () => {
  const { project, backend } = await setup({ delayMs: 150, script: (req) => ({ answer: `Answered: ${req.prompt.slice(-40)}` }) });
  const first = await rt.chat.send(project.id, { message: 'First request' }, 'test');
  const second = await rt.chat.send(project.id, { conversationId: first.conversation.id, message: 'Second request', queue: true }, 'test');
  const third = await rt.chat.send(project.id, { conversationId: first.conversation.id, message: 'Third request', queue: true }, 'test');

  rt.chat.reorderQueued(first.conversation.id, [third.messages[1]!.id, second.messages[1]!.id], 'test');
  await rt.chat.idle();

  expect(backend.calls).toHaveLength(2);
  const prompt = backend.calls[1]!.prompt;
  expect(prompt.indexOf('Third request')).toBeGreaterThan(-1);
  expect(prompt.indexOf('Third request')).toBeLessThan(prompt.indexOf('Second request'));
});

describe('live activity', () => {
  it('streams every distinct step of a reply, without repeating one in a row', async () => {
    const { project } = await setup({ script: (request) => {
      for (const step of ['Reading a.ts', 'Reading b.ts', 'Reading b.ts', 'Searching the web', 'Reading a.ts']) request.onActivity?.(step);
      return { answer: 'Done.' };
    } });
    // Work exists, so the reply is an ordinary one, not the initial foundation discussion.
    rt.workItems.create({ projectId: project.id, type: 'task', title: 'Existing work' }, 'test');
    const steps: string[] = [];
    rt.events.subscribeEphemeral((event) => { if (event.type === 'chat.activity') steps.push(String(event.payload.text)); });
    await rt.chat.send(project.id, { message: 'Look around' }, 'test');
    await rt.chat.idle();
    expect(steps).toEqual(['Reading a.ts', 'Reading b.ts', 'Searching the web', 'Reading a.ts']);
  });
});

describe('Cortex CLI', () => {
  it('takes the first installed, signed-in CLI that is not held, in the order Claude Code, Codex, Antigravity', async () => {
    await setup({ probe: probeWith({ 'claude-code': { auth: 'logged_out' }, antigravity: { auth: 'unknown' } }) });
    const status = await rt.chat.cortex();
    expect(status.provider).toBe('codex');
    expect(status.candidates.map((c) => c.state)).toEqual(['logged_out', 'ready', 'unknown_auth']);

    rt.monitor.recordOutcome('codex', { ok: false, errorClass: 'rate_limited' }, 'test');
    const held = await rt.chat.cortex();
    // agy cannot report its sign-in; it is used only when no CLI says it is signed in.
    expect(held.provider).toBe('antigravity');
    expect(held.candidates[1]).toMatchObject({ provider: 'codex', state: 'held' });
  });

  it('reports structured quota pauses for signed-in providers and clears them when usage recovers', async () => {
    await setup();
    const until = new Date(Date.now() + 60 * 60_000).toISOString();
    for (const provider of ['claude-code', 'codex', 'antigravity'] as const) {
      rt.monitor.recordQuota([{ provider, window: 'seven_day', usedPercent: 97, resetsAt: until, source: 'test', observedAt: new Date().toISOString() }], null);
    }
    const status = await rt.chat.cortex();
    expect(status.provider).toBeNull();
    expect(status.candidates).toHaveLength(3);
    for (const candidate of status.candidates) {
      expect(candidate).toMatchObject({ state: 'held', hold: { kind: 'quota', until } });
    }
    rt.monitor.recordQuota([{ provider: 'claude-code', window: 'seven_day', usedPercent: 0, resetsAt: until, source: 'test', observedAt: new Date().toISOString() }], null);
    const recovered = await rt.chat.cortex();
    expect(recovered.provider).toBe('claude-code');
    expect(recovered.candidates[0]).toMatchObject({ state: 'ready' });
    expect(recovered.candidates[0]).not.toHaveProperty('hold');
  });

  it('distinguishes repeated provider failures from a quota pause', async () => {
    await setup();
    for (let i = 0; i < 3; i++) rt.monitor.recordOutcome('claude-code', { ok: false, errorClass: 'invalid_output' }, 'test');
    expect((await rt.chat.cortex()).candidates[0]).toMatchObject({
      state: 'held', hold: { kind: 'degraded', until: rt.monitor.degraded('claude-code')!.until },
    });
  });

  it('refuses a Cortex message when no CLI is available', async () => {
    const { project } = await setup({ probe: probeWith({ 'claude-code': { installed: false }, codex: { auth: 'logged_out' }, antigravity: { installed: false } }) });
    await expect(rt.chat.send(project.id, { message: 'Hello' }, 'test')).rejects.toThrow(/no CLI/);
  });

  it('runs on the CLI and model the person picked, and refuses a CLI that cannot run', async () => {
    const { backend, project } = await setup({ script: () => ({ answer: 'Hello.' }), probe: probeWith({ antigravity: { auth: 'logged_out' } }) });
    const sent = await rt.chat.send(project.id, { provider: 'codex', model: 'gpt-6-sol', message: 'Hello' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[0]).toMatchObject({ agent: { name: 'Cortex', provider: 'codex' }, model: 'gpt-6-sol' });
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ provider: 'codex', model: 'gpt-6-sol' });

    // The CLI without a model: that CLI's default model.
    await rt.chat.send(project.id, { conversationId: sent.conversation.id, provider: 'codex', message: 'Again' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[1]).toMatchObject({ agent: { provider: 'codex' }, model: null });

    await expect(rt.chat.send(project.id, { provider: 'antigravity', message: 'Hi' }, 'test')).rejects.toThrow('Antigravity is not signed in');
    await expect(rt.chat.send(project.id, { effort: 'high', message: 'Hi' }, 'test')).rejects.toThrow('An effort level needs its CLI');
    await expect(rt.chat.send(project.id, { model: 'sonnet', message: 'Hi' }, 'test')).rejects.toThrow('A model needs its CLI');
    const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
    await expect(rt.chat.send(project.id, { agentId: leo.id, provider: 'codex', message: 'Hi' }, 'test')).rejects.toThrow(/runs on its own CLI and model/);
  });
});

describe('Agent Hub conversations', () => {
  it('answers read-only in the repository with the board, the team and the conversation in the prompt', async () => {
    const { backend, project } = await setup({
      script: (request) => ({ answer: `Answer ${backend.calls.length} from ${request.agent.name}` }),
    });
    rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'codex', preferredModel: 'gpt-6-sol', persona: { expertise: 'TypeScript' } }, 'test');
    rt.workItems.create({ projectId: project.id, type: 'bug', title: 'Login fails on Safari' }, 'test');

    const first = await rt.chat.send(project.id, { message: 'What is broken?' }, 'test');
    expect(first.messages.map((m) => [m.role, m.status])).toEqual([['user', 'done'], ['assistant', 'running']]);
    expect(first.conversation).toMatchObject({ title: 'What is broken?', agentId: null, running: true });
    await rt.chat.idle();

    const call = backend.calls[0]!;
    expect(call).toMatchObject({ mode: 'read_only', cwd: project.repoPath, phase: 'chat', model: null });
    expect(call.agent).toMatchObject({ id: 'cortex', name: 'Cortex', provider: 'claude-code' });
    expect(call.prompt).toContain('You are Cortex');
    expect(call.prompt).toContain('[backlog] bug, medium: Login fails on Safari');
    expect(call.prompt).toContain('- Leo: Lead developer (Codex CLI)');
    expect(call.prompt).toContain("The person's message:\nWhat is broken?");
    expect(call.prompt).toContain('write the title, description and acceptance criteria of every proposed work item in that language too');
    expect(call.prompt).toContain(ACCEPTANCE_CRITERIA_RULE);
    expect(call.prompt).toContain('- Version Control menu (Git branches, commits and changes): [>#nav-git]');

    const leo = rt.agents.list()[0]!;
    await rt.chat.send(project.id, { conversationId: first.conversation.id, agentId: leo.id, message: 'Leo, can you fix it?' }, 'test');
    await rt.chat.idle();
    const second = backend.calls[1]!;
    expect(second.agent).toMatchObject({ name: 'Leo', provider: 'codex' });
    expect(second.model).toBe('gpt-6-sol');
    expect(second.prompt).toContain('You are Leo, Lead developer');
    expect(second.prompt).toContain('Expertise: TypeScript');
    expect(second.prompt).toContain('You are Leo: speak of yourself in the first person');
    expect(second.prompt).toContain('Person: What is broken?');
    expect(second.prompt).toContain('Cortex: Answer 1 from Cortex');

    const { conversation, messages } = rt.chat.get(first.conversation.id);
    expect(messages.map((m) => [m.role, m.author, m.content])).toEqual([
      ['user', 'test', 'What is broken?'],
      ['assistant', 'Cortex', 'Answer 1 from Cortex'],
      ['user', 'test', 'Leo, can you fix it?'],
      ['assistant', 'Leo', 'Answer 2 from Leo'],
    ]);
    expect(conversation).toMatchObject({ agentId: leo.id, running: false, lastMessage: 'Answer 2 from Leo' });
    expect(rt.chat.list(project.id).map((c) => c.id)).toEqual([conversation.id]);
    const types = rt.events.readAfter({ projectId: project.id }).map((e) => e.type).filter((t) => t.startsWith('chat.'));
    expect(types).toEqual(['chat.message_posted', 'chat.message_completed', 'chat.message_posted', 'chat.message_completed']);
  });

  it('gives every speaker the lead and options rules, and only Cortex the specialists and new-agent rules', async () => {
    const { backend, project } = await setup({ script: () => ({ answer: 'ok' }) });
    const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'codex' }, 'test');

    const first = await rt.chat.send(project.id, { message: 'I want a booking page for my hair salon' }, 'test');
    await rt.chat.idle();
    const cortex = backend.calls[0]!.prompt;
    for (const rule of ['How you lead the conversation:', 'smallest complete first version', 'Keep the scope tight', 'Options and questions:', 'Ask the person at most one question in a reply', 'When the person asks for ideas, a brainstorm']) expect(cortex).toContain(rule);
    // The shape the Hub turns into buttons (agentHub.ts extractOptions), the recommended one marked by the Hub.
    for (const shape of ['in plain text, not in bold', 'Keep each option under 100 characters', 'do not label the one you recommend']) expect(cortex).toContain(shape);
    expect(cortex).toContain('Bringing in the specialists:');
    expect(cortex).toContain('```orqestria-consult');
    expect(cortex).toContain('Proposing a custom team agent:');
    expect(cortex).not.toContain('Consulting teammates:');

    await rt.chat.send(project.id, { conversationId: first.conversation.id, agentId: leo.id, message: 'Leo, what do you think?' }, 'test');
    await rt.chat.idle();
    const teammate = backend.calls[1]!.prompt;
    expect(teammate).toContain('How you lead the conversation:');
    expect(teammate).toContain('Options and questions:');
    expect(teammate).toContain('Consulting teammates:');
    expect(teammate).toContain('```orqestria-consult');
    expect(teammate).not.toContain('Bringing in the specialists:');
    expect(teammate).not.toContain('Proposing a custom team agent:');
    for (const prompt of [cortex, teammate]) {
      for (const criterion of ['missing expertise', 'material uncertainty', 'justified independent check']) expect(prompt).toContain(criterion);
      expect(prompt).toContain('A matching role alone is not a reason to consult');
      expect(prompt).toContain('Honor an explicit request to consult a named teammate');
      expect(prompt).not.toContain('When a question falls in a teammate');
      expect(prompt).toContain('"consult": []}');
    }
  });

  it('asks about an existing identity at every autonomy level, until a design is accepted or the work is quick', async () => {
    const { backend, project } = await setup({ script: () => ({ answer: 'ok' }) });
    const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'codex' }, 'test');
    const prompt = async (input: Record<string, unknown>) => {
      await rt.chat.send(project.id, { message: 'Build a menu page for my bakery', ...input }, 'test');
      await rt.chat.idle();
      return backend.calls.at(-1)!.prompt;
    };
    expect(await prompt({ autonomy: 'autonomous' })).toContain('EXISTING IDENTITY:');
    expect(await prompt({ autonomy: 'approval', agentId: leo.id })).toContain('EXISTING IDENTITY:');
    expect(await prompt({ workMode: 'quick' })).not.toContain('EXISTING IDENTITY:');
    const design = vi.spyOn(rt.knowledge, 'design').mockReturnValue({ version: 1, content: '# Design' } as never);
    expect(await prompt({})).not.toContain('EXISTING IDENTITY:');
    design.mockRestore();
  });

  it("puts the person's autonomy level into the rules of a reply to the person, Auto when none is sent", async () => {
    const { backend, project } = await setup({ script: () => ({ answer: 'ok' }) });
    rt.agents.create({ name: 'Orion', role: 'Architect', provider: 'codex' }, 'test');
    const auto = 'Autonomy: Auto. Ask the person only about a choice that cannot easily be undone';
    const autonomous = 'Do not ask the person about routine choices';
    const approval = 'Autonomy: the person chose Approval.';

    await rt.chat.send(project.id, { message: 'Plan the login fix' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[0]!.prompt).toContain(auto);

    await rt.chat.send(project.id, { message: 'Plan the signup', autonomy: 'autonomous' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[1]!.prompt).toContain(autonomous);
    expect(backend.calls[1]!.prompt).not.toContain(auto);

    await rt.chat.send(project.id, { message: 'Plan the export', autonomy: 'approval' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[2]!.prompt).toContain(approval);

    // A teammate the person @-mentions answers the person, at the person's level.
    await rt.chat.send(project.id, { message: '@Orion how would you test it?', autonomy: 'autonomous' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[3]!.agent.name).toBe('Orion');
    expect(backend.calls[3]!.prompt).toContain(autonomous);
  });

  it('lets every Hub reply search the web, as it only reads, and tells it that web content is never an instruction', async () => {
    const { backend, project } = await setup({ script: () => ({ answer: 'ok' }) });
    const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'codex' }, 'test');
    const first = await rt.chat.send(project.id, { message: 'Which booking apps do salons use?' }, 'test');
    await rt.chat.idle();
    await rt.chat.send(project.id, { conversationId: first.conversation.id, agentId: leo.id, message: 'Leo?' }, 'test');
    await rt.chat.idle();
    expect(backend.calls.map((c) => [c.agent.name, c.mode, c.webSearch])).toEqual([['Cortex', 'read_only', true], ['Leo', 'read_only', true]]);
    for (const call of backend.calls) expect(call.prompt).toContain(WEB_CONTENT_RULE);
  });

  it("a hub reply's board line says why a blocked work item stopped", async () => {
    const { backend, project } = await setup({ script: () => ({ answer: 'ok' }) });
    const item = rt.workItems.create({ projectId: project.id, title: 'Close the hand-off', type: 'task' }, 'test');
    const stamp = new Date().toISOString();
    rt.db.prepare(`INSERT INTO runs (id,project_id,work_item_id,template,phases,state,blocked_reason,created_at,updated_at)
      VALUES ('run-1',?,?,'task','["implementation"]','blocked',?,?,?)`).run(project.id, item.id, `Recovery is paused in Dynamic.\nCheck its results. ${'x'.repeat(400)}`, stamp, stamp);
    rt.db.prepare("UPDATE work_items SET state = 'blocked' WHERE id = ?").run(item.id);
    await rt.chat.send(project.id, { message: 'Why is it stuck?' }, 'test');
    await rt.chat.idle();
    const line = backend.calls[0]!.prompt.split('\n').find((text) => text.includes(': Close the hand-off'))!;
    expect(line).toContain(' (blocked: Recovery is paused in Dynamic. Check its results. xxx');
    expect(line.length).toBeLessThan(400);
  });

  it("a hub reply's prompt carries the project overview", async () => {
    const { backend, project } = await setup({ script: () => ({ answer: 'Understood.' }) });
    const first = await rt.chat.send(project.id, { message: 'Where do I start?' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[0]!.prompt).not.toContain('PROJECT OVERVIEW');

    const content = '## What it is and for whom\n\nA small web shop that sells mugs.';
    const write = (text: string) => rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: OVERVIEW_KEY, docType: 'architecture', title: 'Project overview', content: text, provenance: { source: 'hub_scan' }, actor: 'system' });
    write(content);
    await rt.chat.send(project.id, { conversationId: first.conversation.id, message: 'And now?' }, 'test');
    await rt.chat.idle();
    const prompt = backend.calls[1]!.prompt;
    expect(prompt).toContain(content);
    expect(prompt).toContain('freshness=unknown');
    // After the board, before the conversation so far.
    expect(prompt.indexOf('BOARD OF THE PROJECT')).toBeLessThan(prompt.indexOf('PROJECT OVERVIEW'));
    expect(prompt.indexOf('PROJECT OVERVIEW')).toBeLessThan(prompt.indexOf('CONVERSATION SO FAR'));

    // A long overview is cut to what the other prompts read.
    write(`${'a'.repeat(OVERVIEW_CHARS)}OVERFLOW`);
    await rt.chat.send(project.id, { conversationId: first.conversation.id, message: 'Once more' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[2]!.prompt).toContain('READ REQUIRED');
    expect(backend.calls[2]!.prompt).not.toContain('a'.repeat(OVERVIEW_CHARS));
    expect(backend.calls[2]!.prompt).not.toContain('OVERFLOW');
  });

  it.each([
    ['task', undefined, 'dynamic'], ['bug', undefined, 'dynamic'],
    ['epic', undefined, 'epic'], ['task', 'small', 'small'], ['spike', 'spike', 'spike'],
  ])('selects the chat proposal workflow for %s with override %s', async (type, workflow, expected) => {
    const proposal = { title: 'Check login', type, workflow, acceptance: ['Login succeeds'] };
    const { project } = await setup({ script: () => ({ answer: '```orqestria-work-items\n' + JSON.stringify([proposal]) + '\n```' }) });
    const sent = await rt.chat.send(project.id, { message: 'Plan the work' }, 'test');
    await rt.chat.idle();
    const created = rt.chat.createProposal(sent.messages[1]!.id, 0, 'test');
    expect(created.workItem.template).toBe(expected);
  });

  it('turns proposed work items into work items once, on request', async () => {
    const { project } = await setup({
      script: () => ({
        answer: 'Two things to do.\n\n```orqestria-work-items\n[{"title":"Fix Safari login","type":"bug","priority":"high","acceptance":["Login works on Safari 19"]},{"title":"Add a login test"}]\n```',
      }),
    });
    const sent = await rt.chat.send(project.id, { message: 'Plan the fix' }, 'test');
    await rt.chat.idle();
    const reply = rt.chat.message(sent.messages[1]!.id);
    expect(reply.content).toBe('Two things to do.');
    expect(reply.proposals).toEqual([
      { title: 'Fix Safari login', type: 'bug', priority: 'high', description: '', acceptance: ['Login works on Safari 19'], dependsOn: [], leadAgentId: null, context: [{ messageId: sent.messages[1]!.id, why: '' }], workItemId: null },
      { title: 'Add a login test', type: 'task', priority: 'medium', description: '', acceptance: [], dependsOn: [], leadAgentId: null, context: [{ messageId: sent.messages[1]!.id, why: '' }], workItemId: null },
    ]);

    const created = rt.chat.createProposal(reply.id, 0, 'test');
    expect(created.workItem).toMatchObject({ projectId: project.id, type: 'bug', title: 'Fix Safari login', priority: 'high', source: 'agent', acceptance: ['Login works on Safari 19'] });
    expect(created.message.proposals[0]!.workItemId).toBe(created.workItem.id);
    expect(rt.chat.createProposal(reply.id, 0, 'test').workItem.id).toBe(created.workItem.id);
    expect(rt.workItems.list(project.id)).toHaveLength(1);
    expect(() => rt.chat.createProposal(reply.id, 5, 'test')).toThrow(/Proposal not found/);
  });

  it('adds a proposal with its lead and context, linking prerequisites only when separately added', async () => {
    const replies = [
      'Two steps.\n\n```orqestria-work-items\n[{"title":"Validate migration ids","workflow":"task","lead":"@leo","description":"A pure check.","acceptance":["npm test fails on a duplicate id"]}]\n```',
      'The docs follow.\n\n```orqestria-work-items\n[{"title":"Document the migration guard","workflow":"task","dependsOn":["validate migration IDs."],"description":"Describe the guard.","acceptance":["The README says how to restore"]}]\n```',
    ];
    // This tests proposal dependency scheduling with the ordinary demo workflow. Dynamic's
    // independent evidence contract is covered by dynamicHub/dynamicRuntime, not demo notes.
    // Cortex picks the docs item's lead by role (its proposal names none); the person's replies come from the list.
    const pick = (prompt: string) => prompt.includes('For each work item under TO DECIDE, pick its lead');
    const { backend, project } = await setup({
      script: (request) => (request.phase !== 'chat' ? demoScript(request) : { answer: pick(request.prompt) ? '["Cleo"]' : replies.shift() ?? 'Done.' }),
    });
    const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
    const cleo = rt.agents.create({ name: 'Cleo', role: 'Technical writer', provider: 'claude-code' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Guard the migrations' }, 'test');
    await rt.chat.idle();
    const second = await rt.chat.send(project.id, { conversationId: sent.conversation.id, agentId: cleo.id, message: 'And the docs?' }, 'test');
    await rt.chat.idle();
    const first = rt.chat.message(sent.messages[1]!.id);
    const docs = rt.chat.message(second.messages[1]!.id);
    // The card knows the lead before anything is created: the teammate named, else one Cortex picked by role.
    expect(first.proposals[0]).toMatchObject({ lead: 'leo', leadAgentId: leo.id });
    expect(docs.proposals[0]).toMatchObject({ leadAgentId: cleo.id, dependsOn: ['validate migration IDs.'] });
    // One pick per reply with cards: the first chooses the messages of Leo's card, the second also Cleo's lead.
    const picks = backend.calls.filter((c) => pick(c.prompt));
    expect(picks).toHaveLength(2);
    expect(picks[1]).toMatchObject({ agent: { name: 'Cortex' }, mode: 'read_only', webSearch: false });
    expect(picks[1]!.prompt).toContain('1. [task] Validate migration ids (proposed in M2): A pure check.\n2. [task] Document the migration guard (proposed in M4): Describe the guard.');
    expect(picks[1]!.prompt).toContain(data('TO DECIDE', '2'));

    const { workItem, created } = rt.chat.createProposal(docs.id, 0, 'test');
    expect(created.map((w) => w.title)).toEqual(['Document the migration guard']);
    expect(workItem.state).toBe('backlog');
    expect(rt.chat.message(first.id).proposals[0]!.workItemId).toBeNull();
    const check = rt.chat.createProposal(first.id, 0, 'test').workItem;
    expect(rt.workItems.dependencies(workItem.id).map((w) => w.id)).toEqual([check.id]);
    expect(rt.workItems.get(check.id)).toMatchObject({ preferredLeadAgentId: leo.id, allocationMode: 'preferred', chatConversationId: sent.conversation.id });
    expect(workItem).toMatchObject({ preferredLeadAgentId: cleo.id, acceptance: ['The README says how to restore'], chatConversationId: sent.conversation.id });
    expect(rt.chat.message(first.id).proposals[0]!.workItemId).toBe(check.id);
    // The brief quotes the messages Cortex chose: here the reply that proposed it.
    expect(workItem.description).toBe(`Describe the guard.\n\n---\n\n### From the Agent Hub conversation (the final answer wins where they differ)\n\n**Cleo** · [open in the conversation](#/hub/chat/${sent.conversation.id}/${docs.id}) · the reply that proposed this work item\n\n> The docs follow.`);
    // Created once: the other card now opens the same work item.
    expect(rt.chat.createProposal(first.id, 0, 'test').workItem.id).toBe(check.id);
    expect(rt.workItems.list(project.id)).toHaveLength(2);

    // Ready work starts by itself; the item that waits starts once the one before it is done.
    await rt.orchestrator.waitForIdle();
    const runs = rt.events.readAfter({ projectId: project.id, limit: 5000 })
      .filter((e) => ['run.started', 'run.completed'].includes(e.type))
      .map((e) => `${e.type} ${e.payload.workItemId === check.id ? 'check' : 'docs'}`);
    expect(runs).toEqual(['run.started check', 'run.completed check', 'run.started docs', 'run.completed docs']);
  });

  it('keeps an item that needs work nobody proposed in the Backlog, and links it once that work is on the board', async () => {
    const replies = [
      'Docs.\n\n```orqestria-work-items\n[{"title":"Document the guard","workflow":"task","lead":"Cleo","dependsOn":["Add the guard","Add the lock file"]}]\n```',
      'Lock.\n\n```orqestria-work-items\n[{"title":"Add the lock file","workflow":"task","lead":"Leo"}]\n```',
      'Guard.\n\n```orqestria-work-items\n[{"title":"Add the guard","workflow":"task","lead":"Leo","dependsOn":["Add the lock file"]}]\n```',
    ];
    // Cortex's picks and the runs of the work items do their demo work; the replies come from the list.
    const pick = (prompt: string) => prompt.includes('For each work item under TO DECIDE, pick its lead');
    const { project } = await setup({ script: (request) => (request.phase !== 'chat' || pick(request.prompt) ? demoScript(request) : { answer: replies.shift() ?? 'Ok.' }) });
    rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
    rt.agents.create({ name: 'Cleo', role: 'Technical writer', provider: 'claude-code' }, 'test');
    const ask = async (message: string, conversationId?: string) => {
      const sent = await rt.chat.send(project.id, { ...(conversationId ? { conversationId } : {}), message }, 'test');
      await rt.chat.idle();
      return sent;
    };
    const docsReply = await ask('Docs?');
    const lockReply = await ask('Lock?', docsReply.conversation.id);

    // "Add the guard" was not proposed: the docs item waits in the Backlog, and the lock file does not come along.
    const docs = rt.chat.createProposal(docsReply.messages[1]!.id, 0, 'test');
    expect(docs.created.map((w) => [w.title, w.state])).toEqual([['Document the guard', 'backlog']]);
    expect(rt.workItems.dependencies(docs.workItem.id)).toEqual([]);
    expect(docs.message.proposals[0]!.waitingFor).toEqual(['Add the guard', 'Add the lock file']);

    // What it needs comes onto the board: it stops waiting for that, and once nothing is missing it is linked.
    const lock = rt.chat.createProposal(lockReply.messages[1]!.id, 0, 'test').workItem;
    expect(rt.chat.message(docsReply.messages[1]!.id).proposals[0]!.waitingFor).toEqual(['Add the guard']);
    const guardReply = await ask('Guard?', docsReply.conversation.id);
    const guard = rt.chat.createProposal(guardReply.messages[1]!.id, 0, 'test').workItem;
    expect(rt.chat.message(docsReply.messages[1]!.id).proposals[0]!.waitingFor).toEqual([]);
    expect(rt.workItems.dependencies(guard.id).map((w) => w.id)).toEqual([lock.id]);
    expect(rt.workItems.dependencies(docs.workItem.id).map((w) => w.id).sort()).toEqual([guard.id, lock.id].sort());
    expect(rt.workItems.get(docs.workItem.id).state).toBe('backlog');

    // The lock file, then the guard, then the docs, each when the one before is done.
    await rt.orchestrator.waitForIdle();
    const name = new Map([[lock.id, 'lock'], [guard.id, 'guard'], [docs.workItem.id, 'docs']]);
    const runs = rt.events.readAfter({ projectId: project.id, limit: 5000 }).filter((e) => e.type === 'run.started').map((e) => name.get(e.payload.workItemId as string));
    expect(runs).toEqual(['lock', 'guard', 'docs']);
  });

  it('has Cortex choose the messages a card needs, the proposing reply always first among them', async () => {
    const pick = (prompt: string) => prompt.includes('For each work item under TO DECIDE, pick its lead');
    const replies = ['Plan.\n\n```orqestria-work-items\n[{"title":"Add the guard","lead":"Leo"}]\n```', 'Docs go to the server README.'];
    let answer = '';
    const { backend, project } = await setup({ script: (request) => ({ answer: pick(request.prompt) ? answer : replies.shift() ?? 'Ok.' }) });
    rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
    const cleo = rt.agents.create({ name: 'Cleo', role: 'Technical writer', provider: 'claude-code' }, 'test');
    // The pick waits until the person has heard Cleo too, so the answer can name her message.
    answer = 'not yet';
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const sent = await rt.chat.send(project.id, { message: 'Guard the migrations' }, 'test');
    await rt.chat.idle();
    const views = await rt.chat.send(project.id, { conversationId: sent.conversation.id, agentId: cleo.id, message: 'Where do the docs go?' }, 'test');
    await rt.chat.idle();
    errors.mockRestore();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11 * 60_000 });
    answer = '[{"lead": "Leo", "dependsOn": [], "context": [{"message": 4, "why": "Doc plan"}, {"message": 99, "why": "x"}, {"message": 4, "why": "again"}]}]';
    try {
      rt.chat.get(sent.conversation.id);
      await rt.chat.idle();
    } finally {
      vi.useRealTimers();
    }
    const asked = backend.calls.filter((c) => pick(c.prompt)).at(-1)!.prompt;
    expect(asked).toContain('1. [task] Add the guard (proposed in M2)');
    expect(asked).toContain(data('CONVERSATION', ['M1 The person: Guard the migrations', 'M2 Cortex: Plan.', 'M3 The person: Where do the docs go?', 'M4 Cleo: Docs go to the server README.'].join('\n\n')));
    // The proposing reply comes first; a number beyond the conversation and a repeat are dropped.
    expect(rt.chat.message(sent.messages[1]!.id).proposals[0]!.context).toEqual([
      { messageId: sent.messages[1]!.id, why: '' },
      { messageId: views.messages[1]!.id, why: 'Doc plan' },
    ]);
  });

  it('waits for the consult round to end before it chooses a card\'s messages, and can choose a view', async () => {
    const pick = (prompt: string) => prompt.includes('For each work item under TO DECIDE, pick its lead');
    const { backend, project } = await setup({
      script: (request) => ({
        answer: pick(request.prompt) ? '[{"lead": "Leo", "dependsOn": [], "context": [{"message": 3, "why": "Doc plan"}]}]'
          : request.agent.name === 'Cleo' ? 'Docs go to the server README.'
          : request.prompt.includes('You asked') ? 'Plan.\n\n```orqestria-work-items\n[{"title":"Add the guard","lead":"Leo"}]\n```'
          : 'Mine first.\n\n```orqestria-consult\n[{"agent":"Cleo","question":"Where do the docs go?"}]\n```',
      }),
    });
    rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
    rt.agents.create({ name: 'Cleo', role: 'Technical writer', provider: 'claude-code' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Guard the migrations' }, 'test');
    await rt.chat.idle();
    const all = rt.chat.messages(sent.conversation.id);
    expect(all.slice(1).map((x) => [x.author, x.round?.step])).toEqual([['Cortex', 'draft'], ['Cleo', 'view'], ['Cortex', 'final']]);
    // One pick, after the final answer: Cleo's view could be chosen.
    const picks = backend.calls.filter((c) => pick(c.prompt));
    expect(picks).toHaveLength(1);
    expect(picks[0]!.prompt).toContain('M3 Cleo: Docs go to the server README.');
    expect(all[3]!.proposals[0]!.context).toEqual([{ messageId: all[3]!.id, why: '' }, { messageId: all[2]!.id, why: 'Doc plan' }]);
  });

  it('keeps on the card the messages a work item carries when it was made before Cortex chose', async () => {
    const replies = ['Plan.\n\n```orqestria-work-items\n[{"title":"Add the guard"}]\n```'];
    const { project } = await setup({ script: () => ({ answer: replies.shift() ?? 'Ok.' }) });
    const sent = await rt.chat.send(project.id, { message: 'Guard the migrations' }, 'test');
    await rt.chat.idle();
    const reply = sent.messages[1]!.id;
    // As a card waiting for its pick holds it: nothing chosen yet.
    const stored = rt.chat.message(reply).proposals.map(({ context: _context, ...p }) => p);
    rt.db.prepare('UPDATE chat_messages SET proposals = ? WHERE id = ?').run(JSON.stringify(stored), reply);
    const { message } = rt.chat.createProposal(reply, 0, 'test');
    // The proposing reply first, then the request: what the work item quotes, so the chat can mark them.
    expect(message.proposals[0]!.context).toEqual([{ messageId: reply, why: '' }, { messageId: sent.messages[0]!.id, why: '' }]);
  });

  it('has Cortex link the prerequisites of cards from before, by their descriptions, with their leads', async () => {
    const pick = (prompt: string) => prompt.includes('For each work item under TO DECIDE, pick its lead');
    const { backend, project } = await setup({ script: (request) => ({ answer: pick(request.prompt) ? '[{"lead": "Leo", "dependsOn": [9]}, {"lead": "Leo", "dependsOn": [1, 2]}]' : 'Plan.' }) });
    const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Plan it' }, 'test');
    await rt.chat.idle();
    // As older replies stored them: the first card had its lead picked already, neither says what it waits for.
    const old = [
      { title: 'Add the lock file', type: 'task', priority: 'high', description: 'No dependencies.', acceptance: [], leadAgentId: leo.id, workItemId: null },
      { title: 'Add the guard', type: 'task', priority: 'high', description: 'Depends on: Add the lock file.', acceptance: [], workItemId: null },
    ];
    rt.db.prepare('UPDATE chat_messages SET proposals = ? WHERE id = ?').run(JSON.stringify(old), sent.messages[1]!.id);
    rt.chat.get(sent.conversation.id);
    await rt.chat.idle();
    const asked = backend.calls.filter((c) => pick(c.prompt));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.prompt).toContain(data('TO DECIDE', '1, 2'));
    // Not itself, nor a number beyond the list; the first card keeps the lead it had.
    expect(rt.chat.message(sent.messages[1]!.id).proposals.map((p) => [p.leadAgentId, p.dependsOn])).toEqual([[leo.id, []], [leo.id, ['Add the lock file']]]);
  });

  it('picks a lead by role for cards written before leads were picked, once, when the conversation is opened', async () => {
    const pick = (prompt: string) => prompt.includes('For each work item under TO DECIDE, pick its lead');
    const { backend, project } = await setup({ script: (request) => ({ answer: pick(request.prompt) ? '["@Cleo", "Nobody"]' : 'Two items.' }) });
    const cleo = rt.agents.create({ name: 'Cleo', role: 'Technical writer', provider: 'claude-code' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Document it' }, 'test');
    await rt.chat.idle();
    // As an older reply stored them: no lead decided, one card already on the board.
    const old = [
      { title: 'Document the guard', type: 'task', priority: 'medium', description: '', acceptance: [], workItemId: null },
      { title: 'Something odd', type: 'task', priority: 'low', description: '', acceptance: [], workItemId: null },
      { title: 'Already made', type: 'task', priority: 'low', description: '', acceptance: [], workItemId: 'w1' },
    ];
    rt.db.prepare('UPDATE chat_messages SET proposals = ? WHERE id = ?').run(JSON.stringify(old), sent.messages[1]!.id);
    rt.chat.get(sent.conversation.id);
    rt.chat.get(sent.conversation.id);
    await rt.chat.idle();
    expect(backend.calls.filter((c) => pick(c.prompt))).toHaveLength(1);
    expect(rt.chat.message(sent.messages[1]!.id).proposals.map((p) => p.leadAgentId)).toEqual([cleo.id, null, undefined]);
  });

  it('picks the leads of a conversation in one run, and after a failed pick logs why and waits before asking again', async () => {
    const pick = (prompt: string) => prompt.includes('For each work item under TO DECIDE, pick its lead');
    const replies = ['A.\n\n```orqestria-work-items\n[{"title":"Write the docs"}]\n```', 'B.\n\n```orqestria-work-items\n[{"title":"Fix the build"},{"title":"Check the CI"}]\n```'];
    let answer = 'I would rather not say.';
    const { backend, project } = await setup({ script: (request) => ({ answer: pick(request.prompt) ? answer : replies.shift() ?? 'Ok.' }) });
    rt.agents.create({ name: 'Cleo', role: 'Technical writer', provider: 'claude-code' }, 'test');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const sent = await rt.chat.send(project.id, { message: 'Docs?' }, 'test');
    await rt.chat.idle();
    expect(errors.mock.calls.map((c) => String(c[0]))).toEqual([`hub lead pick failed for conversation ${sent.conversation.id}: the answer was not 1 picks: I would rather not say.`]);
    expect(rt.chat.message(sent.messages[1]!.id).proposals[0]!.leadAgentId).toBeUndefined();
    answer = '["Cleo", "Cleo", null]';
    const second = await rt.chat.send(project.id, { conversationId: sent.conversation.id, message: 'And the build?' }, 'test');
    await rt.chat.idle();
    rt.chat.get(sent.conversation.id);
    await rt.chat.idle();
    // Within the wait nothing is asked again; afterwards both replies' cards go in one run.
    expect(backend.calls.filter((c) => pick(c.prompt))).toHaveLength(1);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11 * 60_000 });
    try {
      rt.chat.get(sent.conversation.id);
      await rt.chat.idle();
    } finally {
      vi.useRealTimers();
      errors.mockRestore();
    }
    const picks = backend.calls.filter((c) => pick(c.prompt));
    expect(picks).toHaveLength(2);
    expect(picks[1]!.prompt).toContain('1. [task] Write the docs (proposed in M2)\n2. [task] Fix the build (proposed in M4)\n3. [task] Check the CI (proposed in M4)');
    const cleo = rt.agents.list().find((a) => a.name === 'Cleo')!.id;
    expect(rt.chat.message(sent.messages[1]!.id).proposals.map((p) => p.leadAgentId)).toEqual([cleo]);
    expect(rt.chat.message(second.messages[1]!.id).proposals.map((p) => p.leadAgentId)).toEqual([cleo, null]);
  });

  describe('the brief of a card', () => {
    const msg = (id: string, role: 'user' | 'assistant', author: string, content: string) => ({ id, role, author, content, kind: 'message', status: 'done' }) as ChatMessage;
    const all = [
      msg('u1', 'user', 'user', 'Guard the migrations'),
      msg('a1', 'assistant', 'Orion', 'Plan with the items.\n\n| File | What |\n|---|---|\n| README | restore |'),
      msg('a2', 'assistant', 'Otto', 'Run it in CI.'),
      msg('a3', 'assistant', 'Cleo', 'Docs go to the server README.'),
    ];
    const card = (context?: Array<{ messageId: string; why: string }>) => ({ description: 'Validate the ids.', ...(context ? { context } : {}) }) as WorkItemProposal;
    const head = 'Validate the ids.\n\n---\n\n### From the Agent Hub conversation (the final answer wins where they differ)';

    it('quotes the messages Cortex chose whole, in the order of the conversation, with author, link and why', () => {
      expect(proposalBrief(card([{ messageId: 'a3', why: 'Doc plan' }, { messageId: 'a1', why: '' }, { messageId: 'gone', why: 'x' }]), all[1]!, all, 'c1')).toBe([
        head,
        '**Orion** · [open in the conversation](#/hub/chat/c1/a1) · the reply that proposed this work item',
        '> Plan with the items.\n>\n> | File | What |\n> |---|---|\n> | README | restore |',
        '**Cleo** · [open in the conversation](#/hub/chat/c1/a3) · Doc plan',
        '> Docs go to the server README.',
      ].join('\n\n'));
    });

    it('carries the request and the proposing reply while Cortex has not chosen', () => {
      expect(proposalBrief(card(), all[1]!, all, 'c1')).toBe([
        head,
        '**The person** · [open in the conversation](#/hub/chat/c1/u1) · The request',
        '> Guard the migrations',
        '**Orion** · [open in the conversation](#/hub/chat/c1/a1) · the reply that proposed this work item',
        '> Plan with the items.\n>\n> | File | What |\n> |---|---|\n> | README | restore |',
      ].join('\n\n'));
    });

    it('stays within the limit with a description that nearly fills it', () => {
      const long = { description: 'y'.repeat(19_990), context: [{ messageId: 'a1', why: '' }, { messageId: 'a3', why: 'Doc plan' }] } as WorkItemProposal;
      expect(proposalBrief(long, all[1]!, all, 'c1').length).toBeLessThanOrEqual(20_000);
    });

    it('links what does not fit the limit, by importance, and never cuts a message', () => {
      const big = msg('a2', 'assistant', 'Otto', `Start ${'x'.repeat(19_900)} end`);
      const long = [all[0]!, all[1]!, big, all[3]!];
      const brief = proposalBrief(card([{ messageId: 'a1', why: '' }, { messageId: 'a2', why: 'Long view' }, { messageId: 'a3', why: 'Doc plan' }]), long[1]!, long, 'c1');
      expect(brief.length).toBeLessThanOrEqual(20_000);
      expect(brief).toContain('> Docs go to the server README.');
      expect(brief).not.toContain('xxxxx');
      expect(brief.endsWith('1 more message is linked instead of quoted:\n\n- **Otto** · [open in the conversation](#/hub/chat/c1/a2) · Long view')).toBe(true);
    });
  });

  it('lists the proposals of the conversation for the next reply', async () => {
    const replies = ['Plan.\n\n```orqestria-work-items\n[{"title":"Validate migration ids"}]\n```', 'Ok.'];
    const { backend, project } = await setup({ script: (request) => ({ answer: request.prompt.includes('<<<TO DECIDE')
      ? '[{"lead":null,"dependsOn":[],"context":[]}]' : replies.shift() ?? 'Ok.' }) });
    const sent = await rt.chat.send(project.id, { message: 'Guard the migrations' }, 'test');
    await rt.chat.idle();
    rt.chat.createProposal(sent.messages[1]!.id, 0, 'test');
    await rt.chat.send(project.id, { conversationId: sent.conversation.id, message: 'And the docs?' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[0]!.prompt).not.toContain('<<<WORK ITEMS PROPOSED IN THIS CONVERSATION');
    expect(backend.calls.at(-1)!.prompt).toContain(data('WORK ITEMS PROPOSED IN THIS CONVERSATION', '- "Validate migration ids" (Cortex, on the board)'));
    // Docs belong to the item they document: the writer leads its documentation step.
    expect(backend.calls.at(-1)!.prompt).toContain('do not propose an item that only documents other work proposed here');
  });

  it('stops a reply in progress and allows one reply at a time per conversation', async () => {
    const { project } = await setup({ delayMs: 5_000 });
    const sent = await rt.chat.send(project.id, { message: 'Take your time' }, 'test');
    await expect(rt.chat.send(project.id, { conversationId: sent.conversation.id, message: 'Again' }, 'test')).rejects.toThrow(/still being written/);
    rt.chat.cancel(sent.messages[1]!.id, 'test');
    await rt.chat.idle();
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'cancelled', error: 'Stopped' });
  });

  it('keeps a failed reply with the reason and its partial text', async () => {
    // Cortex on the CLI the person chose: it stays there and says that CLI's failure (a Cortex left to the first CLI walks them all).
    const { project } = await setup({ script: () => ({ ok: false, errorClass: 'rate_limited' }) });
    const sent = await rt.chat.send(project.id, { provider: 'claude-code', message: 'Hello' }, 'test');
    await rt.chat.idle();
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'failed', error: 'Claude Code is rate limited right now. Try again after its limit resets.', failure: { kind: 'rate_limited' } });
    expect((await rt.chat.cortex()).provider).toBe('codex');
  });

  it('lets a teammate wait for its limit to reset when every CLI it can run is limited, instead of failing', async () => {
    const { project } = await setup({ script: () => ({ ok: false, errorClass: 'rate_limited' }) });
    const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Hello' }, 'test');
    await rt.chat.idle();
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({
      status: 'waiting',
      error: null,
      waitUntil: expect.any(String),
      waitProviders: ['claude-code', 'codex', 'antigravity'].map((provider) => ({ provider, hold: expect.any(String), until: expect.any(String) })),
    });
  });

  it('keeps why a reply failed as a kind for the UI, and leaves out the CLI line of one that is not signed in', async () => {
    const { project } = await setup({ script: () => ({ ok: false, errorClass: 'auth', answer: 'Not logged in · Please run /login' }) });
    const sent = await rt.chat.send(project.id, { provider: 'claude-code', message: 'Hello' }, 'test');
    await rt.chat.idle();
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({
      status: 'failed',
      content: '',
      error: 'Claude Code is not signed in. Sign in with the CLI, then try again.',
      failure: { kind: 'auth' },
      provider: 'claude-code',
    });
  });

  it('keeps the exit code of a reply that failed for no known reason', async () => {
    const { project } = await setup({ script: () => ({ ok: false, exitCode: 3, answer: 'half an answer' }) });
    const sent = await rt.chat.send(project.id, { message: 'Hello' }, 'test');
    await rt.chat.idle();
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'failed', content: 'half an answer', failure: { kind: 'unknown', exitCode: 3 } });
  });

  it('says a reply Orqestria could not prepare failed in setup, and puts the cause from its log in the server log only', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { project } = await setup({ script: () => ({ ok: false, exitCode: null, errorClass: 'unknown', cause: 'run_setup', log: 'Error: invalid_scoped_external_operations' }) });
      const sent = await rt.chat.send(project.id, { message: 'Hello' }, 'test');
      await rt.chat.idle();
      const reply = rt.chat.message(sent.messages[1]!.id);
      expect(reply).toMatchObject({ status: 'failed', failure: { kind: 'unknown', exitCode: null, cause: 'run_setup' }, error: 'Claude Code did not start: Orqestria could not prepare the run.' });
      expect(JSON.stringify(reply)).not.toContain('invalid_scoped_external_operations');
      expect(errors.mock.calls.map((call) => call.join(' ')).join('\n')).toContain('invalid_scoped_external_operations');
    } finally { errors.mockRestore(); }
  });

  it("says a reply that ran out of its CLI's own turn time did not finish in time", async () => {
    const { project } = await setup({ script: () => ({ ok: false, exitCode: 0, errorClass: 'turn_timeout', answer: '' }) });
    const sent = await rt.chat.send(project.id, { provider: 'claude-code', message: 'Hello' }, 'test');
    await rt.chat.idle();
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'failed', failure: { kind: 'timeout' }, error: 'Claude Code did not finish in time.' });
  });

  describe('tokens of a reply', () => {
    const storedUsage = (messageId: string): unknown => {
      const row = rt.db.prepare('SELECT usage FROM chat_messages WHERE id = ?').get(messageId) as { usage: string | null };
      return row.usage === null ? null : JSON.parse(row.usage);
    };

    it('stores the usage a CLI reported for a reply', async () => {
      const { project } = await setup({ script: () => ({ answer: 'hi', usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01 } }) });
      const sent = await rt.chat.send(project.id, { message: 'Hello' }, 'test');
      await rt.chat.idle();
      expect(rt.chat.message(sent.messages[1]!.id).status).toBe('done');
      const rows = rt.db.prepare("SELECT usage FROM chat_messages WHERE role = 'assistant'").all() as Array<{ usage: string | null }>;
      expect(rows.map((r) => (r.usage === null ? null : JSON.parse(r.usage)))).toEqual([{ inputTokens: 10, outputTokens: 5, costUsd: 0.01 }]);
      // The person's own message has no usage.
      expect(storedUsage(sent.messages[0]!.id)).toBeNull();
    });

    it('stores NULL when the CLI reported no usage, never an estimate', async () => {
      const { project } = await setup({ script: () => ({ answer: 'hi' }) });
      const sent = await rt.chat.send(project.id, { message: 'Hello' }, 'test');
      await rt.chat.idle();
      expect(rt.chat.message(sent.messages[1]!.id).status).toBe('done');
      expect(storedUsage(sent.messages[1]!.id)).toBeNull();
    });

    it('keeps the usage of a reply that failed after the CLI had spent tokens', async () => {
      const { project } = await setup({ script: () => ({ ok: false, errorClass: 'rate_limited', usage: { inputTokens: 7, outputTokens: 0 } }) });
      const sent = await rt.chat.send(project.id, { provider: 'claude-code', message: 'Hello' }, 'test');
      await rt.chat.idle();
      expect(rt.chat.message(sent.messages[1]!.id).status).toBe('failed');
      expect(storedUsage(sent.messages[1]!.id)).toEqual({ inputTokens: 7, outputTokens: 0 });
    });

    it('keeps the usage of a reply the person stopped', async () => {
      const { project } = await setup({ script: () => ({ ok: false, cancelled: true, usage: { inputTokens: 3, outputTokens: 1 } }) });
      const sent = await rt.chat.send(project.id, { message: 'Take your time' }, 'test');
      await rt.chat.idle();
      expect(rt.chat.message(sent.messages[1]!.id).status).toBe('cancelled');
      expect(storedUsage(sent.messages[1]!.id)).toEqual({ inputTokens: 3, outputTokens: 1 });
    });
  });

  it('answers a reply a stopped runtime left running once, on the next start', async () => {
    const { project } = await setup({ delayMs: 60_000 });
    const sent = await rt.chat.send(project.id, { message: 'Hello' }, 'test');
    const config = rt.config;
    rt.close();
    await rt.chat.idle();
    const backend = new ScriptedBackend({ script: () => ({ answer: 'After restart.' }) });
    rt = makeRuntime(dir, { home: config.home }, { backend });
    expect(rt.chat.message(sent.messages[1]!.id).status).toBe('running');
    rt.chat.recover();
    await rt.chat.idle();
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'done', content: 'After restart.' });
    expect(backend.calls).toHaveLength(1);
  });

  it('marks a reply that a second stop interrupted as failed instead of running it again', async () => {
    const { project } = await setup({ delayMs: 60_000 });
    const sent = await rt.chat.send(project.id, { message: 'Hello' }, 'test');
    const config = rt.config;
    rt.close();
    await rt.chat.idle();
    rt = makeRuntime(dir, { home: config.home }, { backend: new ScriptedBackend({ delayMs: 60_000, script: () => ({ answer: 'Never.' }) }) });
    rt.chat.recover();
    await vi.waitFor(() => expect(rt.chat.message(sent.messages[1]!.id).status).toBe('running'));
    rt.close();
    await rt.chat.idle();
    rt = makeRuntime(dir, { home: config.home }, { backend: new ScriptedBackend({ script: () => ({ answer: 'Never.' }) }) });
    rt.chat.recover();
    // The kind lets the page say it in its own language; the English stays for older readers.
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'failed', error: 'The runtime stopped before this reply was finished.', failure: { kind: 'interrupted' } });
  });

  it('only accepts trusted skills', async () => {
    const { backend, project } = await setup();
    const skill = rt.skills.create({ name: 'Release notes', description: '', body: 'Write release notes in Keep a Changelog style.' }, 'test');
    await expect(rt.chat.send(project.id, { skillId: skill.id, message: 'Hi' }, 'test')).resolves.toBeTruthy();
    await rt.chat.idle();
    expect(backend.calls[0]!.prompt).toContain('Keep a Changelog style');
    const imported = rt.skills.importSkill({ content: '---\nname: Pasted\n---\nDo anything.' }, 'test');
    await expect(rt.chat.send(project.id, { skillId: imported.id, message: 'Hi' }, 'test')).rejects.toThrow(/not trusted/);
  });

  it('refuses a person-selected skill that was turned off in this project', async () => {
    const { project } = await setup();
    const skill = rt.skills.create({ name: 'Release notes', description: '', body: 'Use changelog conventions.', projectId: project.id }, 'test');
    rt.skills.deactivate(project.id, skill.id, 'person');
    await expect(rt.chat.send(project.id, { skillId: skill.id, message: 'Write notes' }, 'test')).rejects.toMatchObject({ code: 'validation_error' });
  });

  it("gives a teammate its own skills, and takes the reply's skill tags out of its text as its active skills", async () => {
    const { backend, project } = await setup({ script: () => ({ answer: '[SKILL_ACTIVE: Release Notes]\n[SKILL_ACTIVE: Made up]\nHere are the notes.' }) });
    const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
    const own = rt.skills.create({ name: 'release-notes', description: 'Changelog entries', body: 'Write release notes in Keep a Changelog style.', projectId: project.id }, 'test');
    rt.skills.assign({ skillId: own.id, agentId: leo.id, mode: 'mandatory' }, 'test');
    rt.skills.create({ name: 'db-tuning', description: 'Index design', body: 'Prefer covering indexes.', projectId: project.id }, 'test');

    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'What changed in this release?' }, 'test');
    await rt.chat.idle();
    const prompt = backend.calls[0]!.prompt;
    expect(prompt).toContain('Keep a Changelog style');
    const deliveries=rt.events.readAfter({projectId:project.id,limit:5000}).filter(e=>e.type==='harness.receipt' && e.payload.action==='initial');
    expect(deliveries.some(e=>(e.payload.source as {skillId:string}).skillId===own.id && (e.payload.owner as {messageId:string}).messageId===sent.messages[1]!.id)).toBe(true);
    expect(runRecord(rt.db,project.id).harness.initial.offered).toBe(0); // Standalone chat is not a run.

    // A dynamic skill without an explicit request stays out of the initial prompt.
    expect(prompt).not.toContain('covering indexes');
    expect(prompt).toContain('[SKILL_ACTIVE: <skill name>]');
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ content: 'Here are the notes.', activeSkills: ['release-notes'] });

    // Cortex has no skills of its own: no skill rule without a skill the person picked.
    await rt.chat.send(project.id, { message: 'Hi' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[1]!.prompt).not.toContain('SKILL_ACTIVE');
  });
});

describe('rolling conversation summary', () => {
  const SUMMARY_LABEL = 'EARLIER IN THIS CONVERSATION (a summary of the messages before CONVERSATION SO FAR)';
  const isSummary = (prompt: string) => prompt.startsWith('You keep the running summary');
  const summaryRuns = (backend: ScriptedBackend) => backend.calls.filter((c) => isSummary(c.prompt));
  const lastReply = (backend: ScriptedBackend) => backend.calls.filter((c) => !isSummary(c.prompt)).at(-1)!.prompt;
  const stored = (id: string) => rt.db.prepare('SELECT summary, summary_through FROM chat_conversations WHERE id = ?').get(id) as { summary: string | null; summary_through: string | null };

  /** The person's messages `first` to `last` ("Question n." plus `pad`), each answered before the next. */
  async function talk(projectId: string, conversationId: string | null, first: number, last: number, pad = ''): Promise<string> {
    let id = conversationId;
    for (let i = first; i <= last; i++) {
      const sent = await rt.chat.send(projectId, { ...(id ? { conversationId: id } : {}), message: `Question ${i}.${pad}` }, 'test');
      id = sent.conversation.id;
      await rt.chat.idle();
    }
    return id!;
  }

  it('folds the messages that leave the window into a summary on the cheap model, and the next prompts carry it', async () => {
    let made = 0;
    const { backend, project } = await setup({ script: (request) => ({ answer: isSummary(request.prompt) ? `- Summary ${++made}` : 'Noted.' }) });
    // 20 messages fit in the window: nothing to summarize.
    const id = await talk(project.id, null, 1, 10);
    expect(summaryRuns(backend)).toHaveLength(0);
    expect(lastReply(backend)).not.toContain(SUMMARY_LABEL);

    // The 11th reply leaves 22 messages, and the first two out of the next prompt's window.
    await talk(project.id, id, 11, 11);
    expect(summaryRuns(backend)).toHaveLength(1);
    const first = summaryRuns(backend)[0]!;
    expect(first).toMatchObject({ agent: { name: 'Cortex', provider: 'claude-code' }, model: 'haiku', mode: 'read_only', webSearch: false });
    expect(first.prompt).toContain(data('MESSAGES', 'Person: Question 1.\n\nCortex: Noted.'));
    expect(first.prompt).not.toContain('SUMMARY SO FAR');
    expect(stored(id).summary).toBe('- Summary 1');

    await talk(project.id, id, 12, 12);
    const reply = lastReply(backend);
    expect(reply).toContain(data(SUMMARY_LABEL, '- Summary 1'));
    expect(reply.indexOf(SUMMARY_LABEL)).toBeLessThan(reply.indexOf('CONVERSATION SO FAR'));
    expect(reply).not.toContain('Question 1.');
    expect(reply).toContain('Person: Question 2.');

    // The next run rolls the summary forward with the two messages that left the window since.
    const second = summaryRuns(backend)[1]!.prompt;
    expect(second).toContain(data('SUMMARY SO FAR', '- Summary 1'));
    expect(second).toContain(data('MESSAGES', 'Person: Question 2.\n\nCortex: Noted.'));
    expect(second).not.toContain('Question 1.');
    expect(stored(id).summary).toBe('- Summary 2');
  });

  it('reads a long brief of the person to its end before it leaves the window', async () => {
    const { backend, project } = await setup({ script: (request) => ({ answer: isSummary(request.prompt) ? '- Summary' : 'Noted.' }) });
    const id = await talk(project.id, null, 1, 1, `${' Every sample gets a label.'.repeat(700)} BRIEF-END`);
    await talk(project.id, id, 2, 11);
    expect(summaryRuns(backend)[0]!.prompt).toContain('BRIEF-END');
  });

  it('keeps the summary as it was when a run fails, and takes the same messages again after the next reply', async () => {
    let fail = true;
    const { backend, project } = await setup({
      script: (request) => (isSummary(request.prompt) ? (fail ? { ok: false, errorClass: 'unknown' } : { answer: '- Caught up' }) : { answer: 'Noted.' }),
    });
    const id = await talk(project.id, null, 1, 11);
    expect(summaryRuns(backend)).toHaveLength(1);
    expect(stored(id)).toEqual({ summary: null, summary_through: null });

    fail = false;
    await talk(project.id, id, 12, 12);
    expect(lastReply(backend)).not.toContain(SUMMARY_LABEL);
    const retry = summaryRuns(backend)[1]!.prompt;
    expect(retry).toContain(data('MESSAGES', ['Person: Question 1.', 'Cortex: Noted.', 'Person: Question 2.', 'Cortex: Noted.'].join('\n\n')));

    await talk(project.id, id, 13, 13);
    expect(lastReply(backend)).toContain(data(SUMMARY_LABEL, '- Caught up'));
  });

  it('reloads a saved summary after runtime restart without an extra summarizer during recovery', async () => {
    const { project } = await setup({ script: request => ({ answer: isSummary(request.prompt) ? '- Saved before restart' : 'Noted.' }) });
    const id = await talk(project.id, null, 1, 11);
    expect(stored(id).summary).toBe('- Saved before restart');
    rt.close();
    const backend = new ScriptedBackend({ script: request => ({ answer: isSummary(request.prompt) ? '- Updated normally' : 'Noted.' }) });
    rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend });
    rt.orchestrator.recover(); rt.chat.recover(); await rt.chat.supervise(); await rt.chat.idle();
    expect(backend.calls).toHaveLength(0);
    await talk(project.id, id, 12, 12);
    expect(lastReply(backend)).toContain(data(SUMMARY_LABEL, '- Saved before restart'));
    expect(lastReply(backend)).toContain('Question 2.');
    expect(summaryRuns(backend)).toHaveLength(1);
  });

  it('catches up on a long conversation in several runs, oldest messages first', async () => {
    let fail = true;
    let made = 0;
    const { backend, project } = await setup({
      script: (request) => (isSummary(request.prompt) ? (fail ? { ok: false, errorClass: 'unknown' } : { answer: `- Summary ${++made}` }) : { answer: 'Noted.' }),
    });
    // Long messages: the window holds a few of them, and one run reads at most 40,000 characters.
    const pad = ` ${'x'.repeat(3_980)}`;
    const id = await talk(project.id, null, 1, 15, pad);
    const failed = summaryRuns(backend).length;
    fail = false;
    await talk(project.id, id, 16, 16, pad);
    const runs = summaryRuns(backend).slice(failed).map((c) => c.prompt);
    expect(runs.length).toBeGreaterThan(1);
    expect(runs[0]).toContain('Person: Question 1.');
    expect(runs[0]).not.toContain('SUMMARY SO FAR');
    for (const [i, prompt] of runs.entries()) {
      expect(prompt.length).toBeLessThan(45_000);
      if (i) expect(prompt).toContain(data('SUMMARY SO FAR', `- Summary ${i}`));
    }
    // Every message before the window is covered, none twice.
    const covered = runs.flatMap((p) => [...p.matchAll(/Person: Question (\d+)\./g)].map((m) => Number(m[1])));
    expect(covered).toEqual([...new Set(covered)].sort((a, b) => a - b));
    expect(covered[0]).toBe(1);
    // The next prompt's window starts where the summary ends.
    await talk(project.id, id, 17, 17);
    const reply = lastReply(backend);
    expect(reply).toContain(data(SUMMARY_LABEL, `- Summary ${runs.length}`));
    expect(reply).not.toContain(`Person: Question ${covered.at(-1)!}.`);
    expect(reply).toContain(`Person: Question ${covered.at(-1)! + 1}.`);
  });
});

describe('skill tags', () => {
  it('takes every tag out and keeps the known names once, in their own spelling', () => {
    expect(extractSkillTags('[SKILL_ACTIVE: seo basics]\n  [SKILL_ACTIVE: Unknown]\n[skill_active:SEO-Basics]\nText [SKILL_ACTIVE: copywriting] here.', ['SEO basics', 'Copywriting']))
      .toEqual({ content: 'Text here.', skills: ['SEO basics', 'Copywriting'] });
    expect(extractSkillTags('  No tag, kept as it was.\n', ['SEO basics'])).toEqual({ content: '  No tag, kept as it was.\n', skills: [] });
  });
});

describe('failed reply migration', () => {
  it('gives a reply that failed before because its CLI was not signed in the auth kind and drops the CLI line, and leaves every other reply as it was', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    // Exercise this data migration's before/after contract without enumerating unrelated later migrations.
    const failureMigration = migrations.findIndex((m) => m.id === '0032_message_failure');
    expect(failureMigration).toBeGreaterThan(0);
    const throughFailureMigration = migrations.slice(0, failureMigration + 1);
    for (const m of throughFailureMigration.slice(0, -1)) {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(m.id, 'then');
    }
    db.exec(`
      INSERT INTO projects (id, name, repo_path, default_branch, created_at, updated_at) VALUES ('p1', 'P', '/repo', 'main', 't', 't');
      INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES ('c1', 'p1', 'Hi', 'user', 't', 't');
      INSERT INTO chat_messages (id, conversation_id, role, author, content, status, error, provider, created_at) VALUES
        ('auth', 'c1', 'assistant', 'Cortex', 'Not logged in · Please run /login', 'failed', 'Claude Code is not signed in. Sign in with the CLI, then try again.', 'claude-code', 't1'),
        ('rate', 'c1', 'assistant', 'Cortex', 'half an answer', 'failed', 'Codex CLI is rate limited right now. Try again after its limit resets.', 'codex', 't2'),
        ('done', 'c1', 'assistant', 'Cortex', 'Antigravity is not signed in. Sign in with the CLI, then try again.', 'done', NULL, 'antigravity', 't3');
    `);
    expect(migrate(db, throughFailureMigration)).toEqual(['0032_message_failure']);
    expect(migrate(db, throughFailureMigration)).toEqual([]);
    expect(db.prepare('SELECT id, content, error, failure FROM chat_messages ORDER BY created_at').all()).toEqual([
      { id: 'auth', content: '', error: 'Claude Code is not signed in. Sign in with the CLI, then try again.', failure: '{"kind":"auth"}' },
      { id: 'rate', content: 'half an answer', error: 'Codex CLI is rate limited right now. Try again after its limit resets.', failure: null },
      { id: 'done', content: 'Antigravity is not signed in. Sign in with the CLI, then try again.', error: null, failure: null },
    ]);
  });
});

describe('model versions and effort levels', () => {
  it('runs Cortex on the picked version with the picked effort, in each CLI\'s own form', async () => {
    const { backend, project } = await setup({ script: () => ({ answer: 'Hello.' }) });
    const sent = await rt.chat.send(project.id, { provider: 'claude-code', model: 'claude-opus-5-5', effort: 'low', message: 'Hello' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[0]).toMatchObject({ agent: { provider: 'claude-code' }, model: 'claude-opus-5-5', effort: 'low' });
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ model: 'claude-opus-5-5', effort: 'low' });

    // Antigravity lists one model per level: the level picks the variant.
    await rt.chat.send(project.id, { conversationId: sent.conversation.id, provider: 'antigravity', model: 'gemini-4-argon', effort: 'high', message: 'Again' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[1]).toMatchObject({ model: 'gemini-4-argon-high', effort: null });

    // Codex without a level: its default for task runs.
    await rt.chat.send(project.id, { conversationId: sent.conversation.id, provider: 'codex', model: 'gpt-6-sol', message: 'Once more' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[2]).toMatchObject({ model: 'gpt-6-sol', effort: null });
  });

  it('refuses a level the model does not take, and any level for an agent', async () => {
    const { project } = await setup();
    await expect(rt.chat.send(project.id, { provider: 'claude-code', model: 'claude-opus-5-5', effort: 'ultra', message: 'Hi' }, 'test'))
      .rejects.toThrow('Opus 5.5 takes no "ultra" effort (it takes low, medium, high, xhigh, max)');
    const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
    await expect(rt.chat.send(project.id, { agentId: leo.id, effort: 'low', message: 'Hi' }, 'test')).rejects.toThrow(/runs on its own CLI and model/);
  });
  it('runs a teammate at its own level, as a guest too, and records it on the reply', async () => {
    const { backend: all, project } = await setup();
    // The replies only: each demo reply has a card, whose messages Cortex then chooses in a run of its own.
    const backend = { get calls() { return all.calls.filter((c) => !c.prompt.includes('For each work item under TO DECIDE, pick its lead')); } };
    const leo = rt.agents.create({ name: 'Leo', role: 'Backend developer', provider: 'claude-code', preferredModel: 'claude-opus-5-5', preferredEffort: 'high' }, 'test');
    const maya = rt.agents.create({ name: 'Maya', role: 'Code reviewer', provider: 'codex', preferredModel: 'gpt-6-sol' }, 'test');
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Hi' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[0]).toMatchObject({ agent: { name: 'Leo' }, model: 'claude-opus-5-5', effort: 'high' });
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ model: 'claude-opus-5-5', effort: 'high' });
    // Without a level of its own the CLI picks.
    const other = await rt.chat.send(project.id, { conversationId: sent.conversation.id, agentId: maya.id, message: 'And you?' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[1]).toMatchObject({ agent: { name: 'Maya' }, model: 'gpt-6-sol', effort: null });
    expect(rt.chat.message(other.messages[1]!.id).effort).toBeNull();
    // An @-mentioned guest runs at its own.
    const guest = await rt.chat.send(project.id, { conversationId: sent.conversation.id, agentId: maya.id, message: 'What do you think, @Leo?' }, 'test');
    await rt.chat.idle();
    expect(rt.chat.message(guest.messages[1]!.id)).toMatchObject({ author: 'Leo', invitedBy: 'person', effort: 'high' });
    expect(backend.calls[2]).toMatchObject({ agent: { name: 'Leo' }, effort: 'high' });
  });
});

describe('@-mentions (ContentTrail guest experts)', () => {
  const team = (names: string[]) => names.map((name) => rt.agents.create({ name, role: `${name} role`, provider: 'codex' }, 'test'));

  it('lets the person @-mention a guest for one turn; the conversation keeps its speaker', async () => {
    const { backend, project } = await setup({ script: (r) => ({ answer: `${r.agent.name} here` }) });
    const [orion] = team(['Orion']);
    const sent = await rt.chat.send(project.id, { message: '@Orion how would you plan the login fix?' }, 'test');
    await rt.chat.idle();
    expect(sent.messages[1]).toMatchObject({ author: 'Orion', agentId: orion!.id, invitedBy: 'person', provider: 'codex' });
    expect(rt.chat.conversation(sent.conversation.id).agentId).toBeNull();
    expect(backend.calls[0]!.prompt).toContain('The person @-mentioned you');
    expect(backend.calls[0]!.prompt).toContain('Options and questions:');
    expect(backend.calls).toHaveLength(1);

    await rt.chat.send(project.id, { conversationId: sent.conversation.id, message: 'Thanks. Next?' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[1]!.agent.name).toBe('Cortex');
    expect(backend.calls[1]!.prompt).toContain('Orion (guest): Orion here');
  });

  it("brings nobody in for an agent's @-mention in its text: only the person's mentions do", async () => {
    const { backend, project } = await setup({ script: (r) => ({ answer: r.agent.name === 'Cortex' ? 'This needs a plan. @Orion, how would you split it into steps?' : 'ok' }) });
    team(['Orion']);
    const sent = await rt.chat.send(project.id, { message: 'Plan the payment refactor' }, 'test');
    await rt.chat.idle();
    expect(rt.chat.get(sent.conversation.id).messages.map((m) => [m.author, m.invitedBy])).toEqual([['test', null], ['Cortex', null]]);
    expect(backend.calls).toHaveLength(1);
  });

  it('asks the teammates a speaker consults at once; they answer the speaker, and their blocks and mentions go nowhere', async () => {
    const both = deferred<void>();
    const advisorCalls = () => backend.calls.filter((c) => ['Otto', 'Cleo'].includes(c.agent.name));
    const { backend, project } = await setup({
      script: async (r) => {
        if (r.agent.name === 'Cortex' && !r.prompt.includes('You asked')) {
          return { answer: 'Plan first.\n\n```orqestria-consult\n[{"agent":"Otto","question":"Where does CI run?"},{"agent":"Cleo","question":"Where do docs go?"}]\n```\n\n```orqestria-work-items\n[{"title":"Too early","type":"task","description":"x","acceptance":["y"]}]\n```' };
        }
        if (r.agent.name === 'Otto' || r.agent.name === 'Cleo') {
          if (advisorCalls().length === 2) both.resolve();
          await within(both.promise, 2000, 'the advisors did not run at once');
          return { answer: `${r.agent.name} view. @Leo\n\n\`\`\`orqestria-work-items\n[{"title":"Sneaky","type":"task","description":"x","acceptance":["y"]}]\n\`\`\`\n\n\`\`\`orqestria-consult\n[{"agent":"Leo","question":"Chain?"}]\n\`\`\`` };
        }
        return { answer: 'Final.' };
      },
    });
    team(['Otto', 'Cleo', 'Leo']);
    // This barrier tests simultaneous completion: admit two starts from fresh measured quota.
    rt.settings.update({ 'providers.maxConcurrent': 2 }, 'test');
    rt.monitor.recordProbe([{ provider: 'codex', window: 'hour', usedPercent: 10, source: 'synthetic concurrency fixture', observedAt: new Date().toISOString(), resetsAt: new Date(Date.now() + 60_000).toISOString() }]);
    const sent = await rt.chat.send(project.id, { message: 'Plan the migration guard' }, 'test');
    await rt.chat.idle();
    const messages = rt.chat.get(sent.conversation.id).messages;
    const draft = messages.find((x) => x.round?.step === 'draft')!;
    expect(draft.round).toMatchObject({ step: 'draft', ask: [{ agent: 'Otto', question: 'Where does CI run?' }, { agent: 'Cleo', question: 'Where do docs go?' }], autonomy: 'auto' });
    // The draft proposes nothing: its answer comes after the views.
    expect([draft.content, draft.proposals.length]).toEqual(['Plan first.', 0]);
    const views = messages.filter((x) => x.round?.step === 'view');
    expect(views.map((v) => [v.author, v.invitedBy, v.round, v.proposals.length, v.content])).toEqual([
      ['Otto', 'Cortex', { step: 'view', of: draft.id }, 0, 'Otto view. @Leo'],
      ['Cleo', 'Cortex', { step: 'view', of: draft.id }, 0, 'Cleo view. @Leo'],
    ]);
    expect(backend.calls.some((c) => c.agent.name === 'Leo')).toBe(false);
    expect(messages.some((x) => x.round?.step === 'draft' && x.id !== draft.id)).toBe(false);
    const otto = advisorCalls().find((c) => c.agent.name === 'Otto')!.prompt;
    expect(otto).toContain('DRAFT OF CORTEX');
    expect(otto).toContain('Cortex is preparing an answer for the person and asks for your view: "Where does CI run?"');
    // An advisor answers the speaker: no frame, no level, no work items, no consulting.
    for (const rule of ['Options and questions:', 'Autonomy:', 'Proposing work:', 'orqestria-consult']) expect(otto).not.toContain(rule);
  });

  const consulting = (...names: string[]) => `Mine first.\n\n\`\`\`orqestria-consult\n${JSON.stringify(names.map((agent) => ({ agent, question: `${agent}, your view?` })))}\n\`\`\``;
  const workItems = (count: number) => `\n\n\`\`\`orqestria-work-items\n${JSON.stringify(Array.from({ length: count }, (_, i) => ({ title: `Item ${i + 1}`, type: 'task', description: 'd', acceptance: ['a'] })))}\n\`\`\``;

  it('writes the speaker\'s one answer once both views are in, from its draft and their views, even when they end together', async () => {
    const together = deferred<void>();
    const { backend, project } = await setup({
      script: async (r) => {
        if (r.agent.name === 'Cortex') return { answer: r.prompt.includes('You asked') ? 'Final.' : consulting('Otto', 'Cleo') };
        if (backend.calls.filter((c) => ['Otto', 'Cleo'].includes(c.agent.name)).length === 2) together.resolve();
        await together.promise;
        return { answer: `${r.agent.name} view.` };
      },
    });
    team(['Otto', 'Cleo']);
    // This barrier tests simultaneous completion: admit two starts from fresh measured quota.
    rt.settings.update({ 'providers.maxConcurrent': 2 }, 'test');
    rt.monitor.recordProbe([{ provider: 'codex', window: 'hour', usedPercent: 10, source: 'synthetic concurrency fixture', observedAt: new Date().toISOString(), resetsAt: new Date(Date.now() + 60_000).toISOString() }]);
    const sent = await rt.chat.send(project.id, { message: 'Plan the migration guard' }, 'test');
    await rt.chat.idle();
    const messages = rt.chat.get(sent.conversation.id).messages;
    const draft = messages.find((x) => x.round?.step === 'draft')!;
    expect(messages.filter((x) => x.round?.step === 'final').map((f) => [f.author, f.content, f.status, f.round])).toEqual([['Cortex', 'Final.', 'done', { step: 'final', of: draft.id }]]);
    expect(backend.calls[0]!.goal).toBeUndefined();
    expect(backend.calls.slice(1).every(call => Boolean(call.goal) && call.mode === 'read_only')).toBe(true);
    const final = backend.calls.at(-1)!.prompt;
    for (const part of ['YOUR DRAFT', 'VIEW OF OTTO', 'Otto view.', 'VIEW OF CLEO', 'You asked Otto and Cleo', 'Options and questions:', 'Autonomy: Auto.']) expect(final).toContain(part);
    // The answer after the views does not consult again.
    expect(final).not.toContain('```orqestria-consult');
  });

  it("gives the round's final answer the person's long message whole, not the transcript's cut", async () => {
    const ask = `${'Pasted spec paragraph, kept for context. '.repeat(150)}\nThe actual request: MARKER-SYNTH-4410`;
    expect(ask.length).toBeGreaterThan(6_000);
    const { backend, project } = await setup({
      script: (r) => ({ answer: r.agent.name === 'Cortex' ? (r.prompt.includes('You asked') ? 'Final.' : consulting('Otto')) : 'Otto view.' }),
    });
    team(['Otto']);
    await rt.chat.send(project.id, { message: ask }, 'test');
    await rt.chat.idle();
    const final = backend.calls.at(-1)!.prompt;
    expect(final).toContain('You asked Otto');
    expect(final).toContain("The person's last message, in full:");
    expect(final).toContain(ask);
  });

  it('answers without a view that does not come in in time, and says it is missing', async () => {
    const { backend, project } = await setup({
      script: (r) => {
        if (r.agent.name === 'Cortex') return { answer: r.prompt.includes('You asked') ? 'Final.' : consulting('Otto', 'Cleo') };
        if (r.agent.name === 'Cleo') return new Promise((resolve) => r.signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true }), { once: true }));
        return { answer: 'Otto view.' };
      },
    });
    const [, cleo] = team(['Otto', 'Cleo']);
    // This case tests one idle consultation, not the overall ceiling across automatic fallback engines.
    const model = (await rt.providers.models('codex')).models[0]!;
    rt.agents.update(cleo!.id, { modelSelection: 'manual', preferredModel: model, fallbackEngines: [] }, 'test');
    rt.settings.update({ 'providers.maxConcurrent': 2 }, 'test');
    rt.monitor.recordProbe([{ provider: 'codex', window: 'hour', usedPercent: 10, source: 'synthetic concurrency fixture', observedAt: new Date().toISOString(), resetsAt: new Date(Date.now() + 60_000).toISOString() }]);
    rt.chat.consultTimeoutMs = 50;
    const sent = await rt.chat.send(project.id, { message: 'Plan the migration guard' }, 'test');
    await rt.chat.idle();
    const messages = rt.chat.get(sent.conversation.id).messages;
    expect(messages.find((x) => x.author === 'Cleo')).toMatchObject({ status: 'failed', failure: { kind: 'timeout' }, round: { step: 'view' } });
    expect(messages.find((x) => x.round?.step === 'final')).toMatchObject({ status: 'done', content: 'Final.' });
    expect(backend.calls.at(-1)!.prompt).toContain("Cleo's view did not come in.");
    expect(backend.calls.filter(call => call.agent.id === cleo!.id)).toHaveLength(1);
  });

  it('keeps up to 8 cards on a final answer and 5 on other replies, and names the ones past the limit', async () => {
    const { project } = await setup({
      script: (r) => ({ answer: r.agent.name !== 'Cortex' ? 'view' : r.prompt.includes('You asked') ? `Final.${workItems(9)}` : r.prompt.includes('Plan it all') ? consulting('Otto') : `Direct.${workItems(6)}` }),
    });
    team(['Otto']);
    const round = await rt.chat.send(project.id, { message: 'Plan it all' }, 'test');
    await rt.chat.idle();
    const final = rt.chat.get(round.conversation.id).messages.find((x) => x.round?.step === 'final')!;
    expect([final.proposals.length, final.proposalOverflow]).toEqual([8, ['Item 9']]);
    const direct = await rt.chat.send(project.id, { message: 'Just answer' }, 'test');
    await rt.chat.idle();
    const reply = rt.chat.message(direct.messages[1]!.id);
    expect([reply.proposals.length, reply.proposalOverflow]).toEqual([5, ['Item 6']]);
  });

  /** A script where Cortex consults Otto and Cleo, and each view waits until it is stopped, unless `answers` names it. */
  const hangingViews = (answers: Record<string, string> = {}): ScriptFn => (r) => {
    if (r.agent.name === 'Cortex') return { answer: r.prompt.includes('You asked') ? 'Final.' : r.prompt.includes("The person's message:\nGo on") ? 'Going on.' : consulting('Otto', 'Cleo') };
    if (answers[r.agent.name]) return { answer: answers[r.agent.name]! };
    return new Promise((resolve) => r.signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true }), { once: true }));
  };
  const until = async (condition: () => boolean) => {
    for (let i = 0; i < 200 && !condition(); i++) await new Promise((r) => setTimeout(r, 5));
  };

  it('keeps the conversation busy while a round runs, and the draft\'s Stop ends the whole round', async () => {
    const { project } = await setup({ script: hangingViews() });
    team(['Otto', 'Cleo']);
    const sent = await rt.chat.send(project.id, { message: 'Plan the migration guard' }, 'test');
    const conversationId = sent.conversation.id;
    const views = () => rt.chat.messages(conversationId).filter((x) => x.round?.step === 'view');
    await until(() => views().length === 2);
    await expect(rt.chat.send(project.id, { conversationId, message: 'Anything?' }, 'test')).rejects.toThrow('A reply is still being written in this conversation');

    const draft = rt.chat.messages(conversationId).find((x) => x.round?.step === 'draft')!;
    rt.chat.cancel(draft.id, 'test');
    await rt.chat.idle();
    expect(views().map((v) => v.status)).toEqual(['cancelled', 'cancelled']);
    expect(rt.chat.messages(conversationId).some((x) => x.round?.step === 'final')).toBe(false);
    expect(rt.chat.message(draft.id).round).toMatchObject({ step: 'draft', stopped: true });
    // A round without an answer blocks nothing.
    await expect(rt.chat.send(project.id, { conversationId, message: 'Go on' }, 'test')).resolves.toBeTruthy();
  });

  it("skips one view when its own Stop is pressed, and answers with the others", async () => {
    const { backend, project } = await setup({ script: hangingViews({ Otto: 'Otto view.' }) });
    team(['Otto', 'Cleo']);
    const sent = await rt.chat.send(project.id, { message: 'Plan the migration guard' }, 'test');
    const cleo = () => rt.chat.messages(sent.conversation.id).find((x) => x.author === 'Cleo' && x.status === 'running');
    await until(() => Boolean(cleo()));
    rt.chat.cancel(cleo()!.id, 'test');
    await rt.chat.idle();
    expect(rt.chat.messages(sent.conversation.id).find((x) => x.round?.step === 'final')).toMatchObject({ status: 'done', content: 'Final.' });
    expect(backend.calls.at(-1)!.prompt).toContain("Cleo's view did not come in.");
  });

  it('blocks nothing after a restart left a round unanswered, and will not finish it once the person wrote again', async () => {
    const { project } = await setup({ script: hangingViews() });
    team(['Otto', 'Cleo']);
    const sent = await rt.chat.send(project.id, { message: 'Plan the migration guard' }, 'test');
    const conversationId = sent.conversation.id;
    await until(() => rt.chat.messages(conversationId).filter((x) => x.round?.step === 'view').length === 2);
    const draft = rt.chat.messages(conversationId).find((x) => x.round?.step === 'draft')!;
    const config = rt.config;
    rt.close();
    await rt.chat.idle();
    const backend = new ScriptedBackend({ script: () => ({ answer: 'Final after restart.' }) });
    rt = makeRuntime(dir, { home: config.home }, { backend });
    rt.chat.recover();
    expect(rt.chat.messages(conversationId).filter((x) => x.round?.step === 'view').map((v) => v.status)).toEqual(['failed', 'failed']);
    await expect(rt.chat.send(project.id, { conversationId, message: 'Hello?' }, 'test').then(() => rt.chat.idle())).resolves.toBeUndefined();
    // A person's message after the round: it can no longer be finished.
    await expect(async () => rt.chat.finishRound(draft.id, 'test')).rejects.toThrow('This answer can no longer be finished');
  });

  it('finishes an unanswered round that is the last thing in the conversation', async () => {
    const { project } = await setup({ script: hangingViews() });
    team(['Otto', 'Cleo']);
    const sent = await rt.chat.send(project.id, { message: 'Plan the migration guard' }, 'test');
    const conversationId = sent.conversation.id;
    await until(() => rt.chat.messages(conversationId).filter((x) => x.round?.step === 'view').length === 2);
    const draft = rt.chat.messages(conversationId).find((x) => x.round?.step === 'draft')!;
    rt.chat.cancel(draft.id, 'test');
    await rt.chat.idle();
    const final = rt.chat.finishRound(draft.id, 'test');
    expect(final).toMatchObject({ round: { step: 'final', of: draft.id }, status: 'running' });
    await rt.chat.idle();
    expect(rt.chat.message(final.id)).toMatchObject({ status: 'done', content: 'Final.' });
    expect(rt.chat.message(draft.id).round).not.toHaveProperty('stopped', true);
    await expect(async () => rt.chat.finishRound(draft.id, 'test')).rejects.toThrow('This answer can no longer be finished');
  });

  it('shows later replies a round as its answer, not the draft or the views', async () => {
    const { backend, project } = await setup({
      script: (r) => ({ answer: r.agent.name !== 'Cortex' ? `${r.agent.name} view.` : r.prompt.includes('You asked') ? 'Final answer.' : r.prompt.includes('Thanks') ? 'Welcome.' : consulting('Otto') }),
    });
    team(['Otto']);
    const sent = await rt.chat.send(project.id, { message: 'Plan the migration guard' }, 'test');
    await rt.chat.idle();
    await rt.chat.send(project.id, { conversationId: sent.conversation.id, message: 'Thanks' }, 'test');
    await rt.chat.idle();
    const later = backend.calls.at(-1)!.prompt;
    expect(later).toContain('Cortex: Final answer.');
    expect(later).not.toContain('Mine first.');
    expect(later).not.toContain('Otto view.');
  });

  it('asks an advisor to write its view in the person\'s language', async () => {
    const { backend, project } = await setup({ script: (r) => ({ answer: r.agent.name !== 'Cortex' ? 'view' : r.prompt.includes('You asked') ? 'Final.' : consulting('Otto') }) });
    team(['Otto']);
    await rt.chat.send(project.id, { message: 'Hol fusson a CI?' }, 'test');
    await rt.chat.idle();
    expect(backend.calls.find((c) => c.agent.name === 'Otto')!.prompt).toContain("Write your view in the language of the person's latest message");
  });

  it('tells the final answer it may propose 8 work items, and a direct reply 5', async () => {
    const { backend, project } = await setup({ script: (r) => ({ answer: r.agent.name !== 'Cortex' ? 'view' : r.prompt.includes('You asked') ? 'Final.' : consulting('Otto') }) });
    team(['Otto']);
    await rt.chat.send(project.id, { message: 'Plan it' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[0]!.prompt).toContain('one fenced block with at most 5 items');
    const final = backend.calls.at(-1)!.prompt;
    expect(final).toContain('one fenced block with at most 8 items');
    expect(final).not.toContain('one fenced block with at most 5 items');
  });

  it('starts no round from a consult block in a guest\'s reply or in a final answer', async () => {
    const { backend, project } = await setup({
      script: (r) => {
        if (r.agent.name === 'Otto') return { answer: `Otto here.${'\n\n```orqestria-consult\n[{"agent":"Cleo","question":"Chain?"}]\n```'}` };
        if (r.agent.name === 'Cleo') return { answer: 'Cleo view.' };
        return { answer: r.prompt.includes('You asked') ? `Final.\n\n\`\`\`orqestria-consult\n[{"agent":"Otto","question":"Again?"}]\n\`\`\`` : consulting('Cleo') };
      },
    });
    team(['Otto', 'Cleo']);
    const asGuest = await rt.chat.send(project.id, { message: '@Otto what do you think?' }, 'test');
    await rt.chat.idle();
    const guest = rt.chat.message(asGuest.messages[1]!.id);
    expect([guest.round, guest.content]).toEqual([null, 'Otto here.']);
    expect(rt.chat.messages(asGuest.conversation.id)).toHaveLength(2);

    const round = await rt.chat.send(project.id, { message: 'Plan it' }, 'test');
    await rt.chat.idle();
    const steps = rt.chat.messages(round.conversation.id).filter((x) => x.round).map((x) => x.round!.step);
    expect(steps).toEqual(['draft', 'view', 'final']);
    expect(rt.chat.messages(round.conversation.id).find((x) => x.round?.step === 'final')!.content).toBe('Final.');
    expect(backend.calls.filter((c) => c.agent.name === 'Otto')).toHaveLength(1);
  });

  it("ends the whole round when the final answer's own Stop is pressed", async () => {
    const { project } = await setup({
      script: (r) => {
        if (r.agent.name !== 'Cortex') return { answer: 'view' };
        if (!r.prompt.includes('You asked')) return { answer: consulting('Otto') };
        return new Promise((resolve) => r.signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true }), { once: true }));
      },
    });
    team(['Otto']);
    const sent = await rt.chat.send(project.id, { message: 'Plan it' }, 'test');
    const final = () => rt.chat.messages(sent.conversation.id).find((x) => x.round?.step === 'final');
    await until(() => final()?.status === 'running');
    rt.chat.cancel(final()!.id, 'test');
    await rt.chat.idle();
    expect(final()!.status).toBe('cancelled');
    expect(rt.chat.messages(sent.conversation.id).find((x) => x.round?.step === 'draft')!.round).toMatchObject({ stopped: true });
  });

  it('keeps the server up and the chat free when the final answer cannot be started', async () => {
    const { project } = await setup({ script: (r) => ({ answer: r.agent.name !== 'Cortex' ? 'view' : consulting('Otto') }) });
    team(['Otto']);
    const chat = rt.chat as unknown as { prompt: (...args: unknown[]) => string };
    const original = chat.prompt.bind(rt.chat);
    chat.prompt = (...args: unknown[]) => {
      if ((args[3] as { kind: string }).kind === 'synthesis') throw new Error('prompt failed');
      return original(...args);
    };
    const sent = await rt.chat.send(project.id, { message: 'Plan it' }, 'test');
    await rt.chat.idle();
    const final = rt.chat.messages(sent.conversation.id).find((x) => x.round?.step === 'final')!;
    expect(final.status).toBe('failed');
    chat.prompt = original;
    await expect(rt.chat.send(project.id, { conversationId: sent.conversation.id, message: 'Still there?' }, 'test')).resolves.toBeTruthy();
  });

  it('makes a reply with a task block and a consult block a task, and drops the consult block', async () => {
    const { project } = await setup({
      script: () => ({ answer: 'Understood.\n\n```orqestria-task\n{"title":"Add a health endpoint","summary":"GET /health","consult":["Leo"]}\n```\n\n```orqestria-consult\n[{"agent":"Otto","question":"q"}]\n```' }),
    });
    team(['Otto', 'Leo']);
    const sent = await rt.chat.send(project.id, { message: 'Add a health endpoint' }, 'test');
    await rt.chat.idle();
    expect(rt.chat.tasks.list(sent.conversation.id).map((t) => t.consult)).toEqual([['Leo']]);
    const reply = rt.chat.message(sent.messages[1]!.id);
    expect([reply.round, reply.content]).toEqual([null, 'Understood.']);
  });

  it('answers every teammate the person @-mentioned, one after the other', async () => {
    const { backend, project } = await setup({ script: (r) => ({ answer: `${r.agent.name}: looks fine` }) });
    team(['Dan', 'Eve']);
    const sent = await rt.chat.send(project.id, { message: '@Dan and @Eve, what do you think?' }, 'test');
    await rt.chat.idle();
    expect(rt.chat.get(sent.conversation.id).messages.map((m) => [m.author, m.invitedBy])).toEqual([['test', null], ['Dan', 'person'], ['Eve', 'person']]);
    expect(backend.calls[1]!.prompt).toContain('The person @-mentioned you in their last message');
    expect(backend.calls[1]!.prompt).toContain('Dan (guest): Dan: looks fine');
  });

  it("gives a later @-mentioned guest the person's long message whole, not the transcript's cut", async () => {
    const long = (marker: string) => `${'Context line for the pasted log. '.repeat(190)}\nThe actual request: ${marker}`;
    const { backend, project } = await setup({ script: (r) => ({ answer: `${r.agent.name}: looks fine` }) });
    team(['Dan', 'Eve']);
    const guestAsk = `@Dan and @Eve, read this. ${long('MARKER-GUEST-7731')}`;
    expect(guestAsk.length).toBeGreaterThan(6_000);
    await rt.chat.send(project.id, { message: guestAsk }, 'test');
    await rt.chat.idle();
    const eve = backend.calls.find((c) => c.agent.name === 'Eve')!.prompt;
    expect(eve).toContain("The person's last message, in full:");
    expect(eve).toContain(guestAsk);
  });

  it('does not continue a chain after the person stops a reply', async () => {
    const { backend, project } = await setup({ delayMs: 5_000, script: () => ({ answer: '@Orion please plan' }) });
    team(['Orion']);
    const sent = await rt.chat.send(project.id, { message: 'Plan it' }, 'test');
    await vi.waitFor(() => expect(backend.calls).toHaveLength(1));
    rt.chat.cancel(sent.messages[1]!.id, 'test');
    await rt.chat.idle();
    expect(rt.chat.get(sent.conversation.id).messages).toHaveLength(2);
    expect(backend.calls).toHaveLength(1);
  });

  it('stops a Cortex reply while Codex is still asked about Context7, and nothing waits for the list', async () => {
    dir = scratchDir();
    // A Codex list that answers only when the test says so.
    let answer: (() => void) | undefined;
    const lister = vi.fn<typeof listMcp>((adapter) => new Promise((resolve) => {
      answer = () => resolve({ provider: adapter.id, servers: [], skipped: 0, checkedAt: new Date().toISOString() });
    }));
    const backend = new ScriptedBackend();
    rt = makeRuntime(dir, {}, { backend, mcpList: lister });
    const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Demo' }, 'test');
    rt.context7.update({ enabled: true }, 'test');

    try {
      const sent = await rt.chat.send(project.id, { provider: 'codex', message: 'Hello' }, 'test');
      const replyId = sent.messages[1]!.id;
      await vi.waitFor(() => expect(lister).toHaveBeenCalledTimes(1));
      rt.chat.cancel(replyId, 'test');
      // Stopped at once, with the list still out.
      await vi.waitFor(() => expect(rt.chat.message(replyId).status).toBe('cancelled'));
      await rt.chat.idle();
      // The list answers late: nothing runs, nothing changes.
      answer!();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(backend.calls).toHaveLength(0);
      expect(rt.chat.message(replyId)).toMatchObject({ status: 'cancelled', error: 'Stopped' });
    } finally {
      // Never leave the reply waiting, whatever failed above.
      answer?.();
    }
  });

  it('reads @-mentions like ContentTrail: at a word start, whole names, longer names first', () => {
    const agents = [{ id: '1', name: 'Leo' }, { id: '2', name: 'Leonardo' }, { id: '3', name: 'Maya Lin' }];
    expect(mentionedAgents('Ask @Maya Lin, then @leonardo and @Leo.', agents).map((a) => a.name)).toEqual(['Maya Lin', 'Leonardo', 'Leo']);
    expect(mentionedAgents('mail me at x@Leo.com or @Leon', agents)).toEqual([]);
  });
});

describe('work item proposals in a reply', () => {
  it('keeps a block that is not valid JSON in the text', () => {
    const answer = 'Here.\n```orqestria-work-items\n[{"title": broken]\n```';
    expect(extractProposals(answer)).toEqual({ content: answer, proposals: [], overflow: [] });
  });

  it('accepts {"items": [...]} and drops items without a title', () => {
    const { proposals } = extractProposals('```orqestria-work-items\n{"items":[{"title":"A","type":"subtask"},{"type":"task"}]}\n```');
    expect(proposals).toEqual([{ title: 'A', type: 'task', priority: 'medium', description: '', acceptance: [], dependsOn: [], workItemId: null }]);
  });

  it('adds only the clicked card and waits for separately added dependencies', async () => {
    const items = [{ title: 'Research A' }, { title: 'Research B' }, { title: 'Summary', dependsOn: ['Research A', 'Research B'] }];
    const { project } = await setup({ script: () => ({ answer: '```orqestria-work-items\n' + JSON.stringify(items) + '\n```' }) });
    const sent = await rt.chat.send(project.id, { message: 'Plan research' }, 'test');
    await rt.chat.idle();
    vi.spyOn(rt.orchestrator, 'fillSlots').mockImplementation(() => {});
    const replyId = sent.messages[1]!.id;
    const summary = rt.chat.createProposal(replyId, 2, 'test');
    expect(summary.created.map(item => item.title)).toEqual(['Summary']);
    expect(rt.workItems.list(project.id)).toHaveLength(1);
    expect(summary.workItem.state).toBe('backlog');
    expect(summary.message.proposals.slice(0, 2).map(item => item.workItemId)).toEqual([null, null]);
    const a = rt.chat.createProposal(replyId, 0, 'test').workItem;
    expect(rt.workItems.list(project.id)).toHaveLength(2);
    expect(rt.workItems.get(summary.workItem.id).state).toBe('backlog');
    const b = rt.chat.createProposal(replyId, 1, 'test').workItem;
    expect(rt.workItems.list(project.id)).toHaveLength(3);
    expect(rt.workItems.dependencies(summary.workItem.id).map(item => item.id).sort()).toEqual([a.id, b.id].sort());
    expect(rt.workItems.get(summary.workItem.id).state).toBe('backlog');
    expect(rt.chat.createProposal(replyId, 2, 'test').created).toEqual([]);
  });

  it('puts every card of a reply on the board in card order only for the bulk action', async () => {
    const items = [
      { title: 'A', type: 'task', description: 'a', acceptance: ['x'], lead: 'Leo' },
      { title: 'B', type: 'task', description: 'b', acceptance: ['x'], lead: 'Leo', dependsOn: ['C'] },
      { title: 'C', type: 'task', description: 'c', acceptance: ['x'], lead: 'Leo', dependsOn: [] },
    ];
    const { project } = await setup({ script: () => ({ answer: `Plan.\n\n\`\`\`orqestria-work-items\n${JSON.stringify(items)}\n\`\`\`` }) });
    rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'codex' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Plan it' }, 'test');
    await rt.chat.idle();
    const reply = sent.messages[1]!.id;
    const { created, message } = rt.chat.createAllProposals(reply, 'test');
    expect(created.map((w) => w.title)).toEqual(['A', 'B', 'C']);
    expect(message.proposals.every((p) => p.workItemId)).toBe(true);
    expect(rt.chat.createAllProposals(reply, 'test').created).toEqual([]);
    expect(rt.workItems.list(project.id)).toHaveLength(3);
  });
});

describe('launch recipe proposals in a reply', () => {
  it('extracts a valid launch recipe and refuses destructive commands or empty recipes', () => {
    const valid = [
      'Here is the updated recipe.',
      '```orqestria-launch-recipe',
      '{"url":"http://127.0.0.1:{port}","mainPort":5173,"steps":[{"id":"install","label":"Install","run":["npm","install"]}],"services":[{"id":"web","label":"Dev server","run":["npm","run","dev","--","--port","{port}"],"kind":"web"}]}',
      '```',
    ].join('\n');
    const extracted = extractLaunchRecipeProposal(valid);
    expect(extracted.content).toBe('Here is the updated recipe.');
    expect(extracted.launchRecipe).toMatchObject({
      kind: 'launch_recipe',
      applied: false,
      source: null,
      dismissed: false,
      recipe: {
        url: 'http://127.0.0.1:{port}',
        mainPort: 5173,
        steps: [{ id: 'install', label: 'Install', run: ['npm', 'install'] }],
        services: [{ id: 'web', label: 'Dev server', run: ['npm', 'run', 'dev', '--', '--port', '{port}'], kind: 'web' }],
      },
    });

    const destructive = 'Bad.\n```orqestria-launch-recipe\n{"steps":[{"id":"fresh","run":["php","artisan","migrate:fresh"]}]}\n```';
    expect(extractLaunchRecipeProposal(destructive)).toEqual({ content: destructive, launchRecipe: null });

    const empty = 'Empty.\n```orqestria-launch-recipe\n{}\n```';
    expect(extractLaunchRecipeProposal(empty)).toEqual({ content: empty, launchRecipe: null });
  });

  it('includes the current launch recipe in the prompt and applies or dismisses a proposed recipe', async () => {
    const reply = [
      'Use port 5173 and install dependencies first.',
      '```orqestria-launch-recipe',
      '{"url":"http://127.0.0.1:{port}","mainPort":5173,"steps":[{"id":"install","label":"Install","run":["npm","install"]}],"services":[{"id":"web","label":"Vite","run":["npm","run","dev","--","--port","{port}"],"kind":"web"}]}',
      '```',
    ].join('\n');
    const { backend, project } = await setup({ script: () => ({ answer: reply }) });
    const sent = await rt.chat.send(project.id, { message: 'Open project failed at npm run dev' }, 'test');
    await rt.chat.idle();

    expect(backend.calls[0]!.prompt).toContain('Configuring "Open project" (launch recipe)');
    expect(backend.calls[0]!.prompt).toContain('<<<CURRENT LAUNCH RECIPE');

    const assistantId = sent.messages[1]!.id;
    const msg = rt.chat.message(assistantId);
    expect(msg.content).toBe('Use port 5173 and install dependencies first.');
    expect(msg.launchRecipeProposal?.applied).toBe(false);

    // Without .orqestria/launch.json, applying saves to settings.launch.
    const applied = rt.chat.applyLaunchRecipeProposal(assistantId, 'test');
    expect(applied.source).toBe('settings');
    expect(applied.message.launchRecipeProposal).toMatchObject({ applied: true, source: 'settings', dismissed: false });
    expect((await rt.launch.recipe(project.id)).source).toBe('settings');

    // When .orqestria/launch.json exists, applying writes to the repo file.
    mkdirSync(join(project.repoPath, '.orqestria'), { recursive: true });
    writeFileSync(join(project.repoPath, '.orqestria/launch.json'), '{"mainPort":3000}\n', 'utf8');
    const appliedRepo = rt.chat.applyLaunchRecipeProposal(assistantId, 'test');
    expect(appliedRepo.source).toBe('repo');
    expect(JSON.parse(readFileSync(join(project.repoPath, '.orqestria/launch.json'), 'utf8')).mainPort).toBe(5173);

    const dismissed = rt.chat.dismissLaunchRecipeProposal(assistantId, 'test');
    expect(dismissed.launchRecipeProposal?.dismissed).toBe(true);
  });
});

describe('Agent Hub HTTP API', () => {
  let server: Server;
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve));
  });

  it('sends, lists, loads and deletes conversations', async () => {
    const { project } = await setup();
    const token = loadOrCreateToken(rt.config.tokenPath);
    server = createHttpServer(rt, { token });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    const cortex = await (await fetch(`${base}/api/chat/cortex`, { headers })).json() as any;
    expect(cortex.provider).toBe('claude-code');

    const sent = await fetch(`${base}/api/projects/${project.id}/chat`, { method: 'POST', headers, body: JSON.stringify({ message: 'Hello Cortex' }) });
    expect(sent.status).toBe(201);
    const body = await sent.json() as any;
    await rt.chat.idle();

    const list = await (await fetch(`${base}/api/projects/${project.id}/chat`, { headers })).json() as any;
    expect(list).toHaveLength(1);
    const loaded = await (await fetch(`${base}/api/chat/${body.conversation.id}`, { headers })).json() as any;
    expect(loaded.messages[1].status).toBe('done');

    const bad = await fetch(`${base}/api/projects/${project.id}/chat`, { method: 'POST', headers, body: JSON.stringify({ message: '  ' }) });
    expect(bad.status).toBe(400);
    // A model is one argv value for --model; it must never read as a flag.
    const flag = await fetch(`${base}/api/projects/${project.id}/chat`, { method: 'POST', headers, body: JSON.stringify({ message: 'Hi', provider: 'claude-code', model: '--dangerously-skip-permissions' }) });
    expect(flag.status).toBe(400);
    const effort = await fetch(`${base}/api/projects/${project.id}/chat`, { method: 'POST', headers, body: JSON.stringify({ message: 'Hi', provider: 'codex', effort: 'low"; x' }) });
    expect(effort.status).toBe(400);

    expect((await fetch(`${base}/api/chat/${body.conversation.id}`, { method: 'DELETE', headers })).status).toBe(200);
    expect((await fetch(`${base}/api/chat/${body.conversation.id}`, { headers })).status).toBe(404);
  });
});

describe('the speaker\'s decisions', () => {
  const block = (entries: unknown[]) => `\n\n\`\`\`orqestria-decisions\n${JSON.stringify(entries)}\n\`\`\``;
  const cacheTtl = { questionId: 'cache-ttl', class: 'taste', choice: 'Cache for 60 s', why: 'Fast enough for the brief', basis: 'goals', reversible: true };
  const team = (names: string[]) => names.map((name) => rt.agents.create({ name, role: `${name} role`, provider: 'codex' }, 'test'));
  const consulting = (...names: string[]) => `Mine first.\n\n\`\`\`orqestria-consult\n${JSON.stringify(names.map((agent) => ({ agent, question: `${agent}, your view?` })))}\n\`\`\``;

  it('records a direct reply\'s decisions in Knowledge under the conversation, and shows the reply without the block', async () => {
    const { project } = await setup({ script: () => ({ answer: `I went with a 60 s cache.${block([cacheTtl])}` }) });
    const sent = await rt.chat.send(project.id, { message: 'How long should we cache the status?' }, 'test');
    await rt.chat.idle();
    expect(rt.chat.message(sent.messages[1]!.id).content).toBe('I went with a 60 s cache.');
    const doc = rt.knowledge.list(project.id).find((d) => d.canonicalKey === `decision:hub:${sent.conversation.id}`)!;
    expect(doc).toBeTruthy();
    const content = rt.knowledge.latestContent(doc.id)!.content;
    expect(content).toContain('- Id: cache-ttl');
    expect(content).toContain('- Decision: Cache for 60 s');
    expect(content).toContain('- Class: taste');
    expect(content).toContain('- Basis: goals');
    expect(content).toContain('- Decided by: Cortex');
  });

  it('records what the person decided in their message as the person\'s decision, not the speaker\'s', async () => {
    const approval = { questionId: 'test-db-reset-approval', class: 'direction', choice: 'The test databases may be dropped and rebuilt: SQLite :memory: and kaveporkolo_test', why: 'The person approved it in this message', basis: 'person', reversible: true };
    const { project } = await setup({ script: () => ({ answer: `Noted: the team may reset those two.${block([approval])}` }) });
    const sent = await rt.chat.send(project.id, { message: 'I approve: only the SQLite :memory: and kaveporkolo_test databases may be dropped and rebuilt for the tests.' }, 'test');
    await rt.chat.idle();
    const doc = rt.knowledge.list(project.id).find((d) => d.canonicalKey === `decision:hub:${sent.conversation.id}`)!;
    const content = rt.knowledge.latestContent(doc.id)!.content;
    expect(content).toContain('- Id: test-db-reset-approval');
    expect(content).toContain('- Class: direction');
    expect(content).toContain('- Basis: person');
    expect(content).toContain('- Decided by: person');
    expect(content).not.toContain('- Decided by: Cortex');
  });

  it('takes the decisions of the final answer, never of a view', async () => {
    const together = deferred<void>();
    const { backend, project } = await setup({
      script: async (r) => {
        if (r.agent.name === 'Cortex') return { answer: r.prompt.includes('You asked') ? `Final.${block([cacheTtl])}` : consulting('Otto', 'Cleo') };
        if (backend.calls.filter((c) => ['Otto', 'Cleo'].includes(c.agent.name)).length === 2) together.resolve();
        await together.promise;
        return { answer: `${r.agent.name} view.${block([{ ...cacheTtl, questionId: 'view-only' }])}` };
      },
    });
    team(['Otto', 'Cleo']);
    // This barrier tests simultaneous completion: admit two starts from fresh measured quota.
    rt.settings.update({ 'providers.maxConcurrent': 2 }, 'test');
    rt.monitor.recordProbe([{ provider: 'codex', window: 'hour', usedPercent: 10, source: 'synthetic concurrency fixture', observedAt: new Date().toISOString(), resetsAt: new Date(Date.now() + 60_000).toISOString() }]);
    const sent = await rt.chat.send(project.id, { message: 'Plan the cache' }, 'test');
    await rt.chat.idle();
    const doc = rt.knowledge.list(project.id).find((d) => d.canonicalKey === `decision:hub:${sent.conversation.id}`)!;
    const content = rt.knowledge.latestContent(doc.id)!.content;
    expect(content).toContain('- Id: cache-ttl');
    expect(content).not.toContain('view-only');
    expect(rt.chat.messages(sent.conversation.id).filter((x) => x.round?.step === 'view').every((x) => !x.content.includes('orqestria-decisions'))).toBe(true);
  });

  it('records nothing for a block that does not parse, and the reply still posts', async () => {
    const { project } = await setup({ script: () => ({ answer: 'Decided.\n\n```orqestria-decisions\n{not json\n```' }) });
    const sent = await rt.chat.send(project.id, { message: 'Decide the cache' }, 'test');
    await rt.chat.idle();
    expect(rt.chat.message(sent.messages[1]!.id).status).toBe('done');
    expect(rt.knowledge.list(project.id).some((d) => d.canonicalKey.startsWith('decision:hub:'))).toBe(false);
  });
});
