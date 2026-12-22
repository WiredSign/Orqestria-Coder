import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { ScriptedBackend, type ExecutionResult, type ScriptFn } from '../src/execution/backend.ts';
import { PublishAgentAuthority, type PublishAuthorityLease, type PublishRunScope } from '../src/publish/agentAuthority.ts';
import type { Runtime } from '../src/runtime.ts';
import { withMcp } from '../src/workflow/prompts.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const active: Array<{ rt: Runtime; dir: string }> = [];
afterEach(async () => {
  for (const { rt, dir } of active.splice(0)) { await rt.chat.idle(); await rt.orchestrator.waitForIdle(); rt.close(); cleanup(dir); }
  vi.restoreAllMocks();
});

interface Access {
  agent: Agent;
  scope: PublishRunScope;
  lease: PublishAuthorityLease | null;
  release: ReturnType<typeof vi.fn>;
}
function brokerFixture(rt: Runtime, forceScoped = false) {
  const authority = new PublishAgentAuthority(rt.db);
  const accesses: Access[] = [];
  const grant = (projectId: string, agent: Agent, scope?: PublishRunScope) => {
    const lease = scope ? authority.bind(agent, projectId, scope) : null;
    const release = vi.fn(() => lease?.release());
    if (scope) accesses.push({ agent, scope, lease, release });
    return {
      servers: [{ name: 'orqestria_publish', instruction: 'Use the typed publishing broker.', builtin: true as const, tools: ['get_publish_targets', 'request_publish_operation'] }],
      run: { ...(forceScoped || lease?.context.externalOperations ? { scopedExternalOperations: true as const } : {}) },
      release,
    };
  };
  vi.spyOn(rt.mcp, 'forRun').mockImplementation(async (projectId, agent, _cwd, scope) => grant(projectId, agent, scope));
  vi.spyOn(rt.mcp, 'builtinsOn').mockReturnValue(true);
  vi.spyOn(rt.mcp, 'forCortex').mockImplementation(async (projectId, _provider, _cwd, context) => grant(projectId, context!.agent, context!.scope));
  return accesses;
}

async function fixture(script: ScriptFn = () => ({ answer: 'Ready.' }), options: { fallback?: boolean; forceScoped?: boolean; unknownStart?: boolean } = {}) {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  if (options.unknownStart) {
    const run = backend.run.bind(backend);
    vi.spyOn(backend, 'run').mockImplementation(async (request) => { const result = await run(request); delete result.processStarted; return result; });
  }
  const rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend, cooldownMs: 60_000 });
  active.push({ rt, dir });
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Publishing authority' }, 'test');
  const owner = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code',
    ...(options.fallback ? { fallbackEngines: [{ provider: 'codex' as const, model: null, effort: null }] } : {}) }, 'test');
  const accesses = brokerFixture(rt, options.forceScoped);
  return { rt, dir, project, owner, backend, accesses };
}

describe('publishing authority of chat replies', () => {
  it.each(['teammate', 'Cortex', 'direct mention'] as const)('binds the exact human source for %s and keeps local files read-only', async (kind) => {
    const live: Array<{ valid: boolean; external: boolean; mode: string }> = [];
    const f = await fixture((request) => {
      const access = f.accesses.at(-1)!;
      live.push({ valid: access.lease?.valid() ?? false, external: access.lease?.context.externalOperations ?? false, mode: request.mode });
      return { answer: 'Ready.' };
    });
    const mentioned = f.rt.agents.create({ name: 'Otto', role: 'DevOps engineer', provider: 'codex' }, 'test');
    const sent = await f.rt.chat.send(f.project.id, {
      ...(kind === 'Cortex' ? {} : { agentId: f.owner.id }),
      message: kind === 'direct mention' ? '@Otto publish the approved site' : 'Publish the approved site',
    }, 'person');
    await f.rt.chat.idle();
    expect(live).toEqual([{ valid: true, external: true, mode: 'read_only' }]);
    expect(f.accesses[0]!.scope.publish).toMatchObject({ kind: 'chat', conversationId: sent.conversation.id, messageId: sent.messages[1]!.id, userMessageId: sent.messages[0]!.id });
    if (kind === 'direct mention') expect(f.accesses[0]!.agent.id).toBe(mentioned.id);
    expect(f.backend.calls[0]!.mcp?.scopedExternalOperations).toBe(true);
    expect(f.backend.calls[0]!.cwd).toBe(f.project.repoPath);
    expect(f.backend.calls[0]!.prompt).not.toContain('do not try to change anything');
    expect(f.accesses[0]!.release).toHaveBeenCalledOnce();
    expect(f.accesses[0]!.lease!.valid()).toBe(false);
  });

  it('does not pass human authority to consulted experts or the automatic final answer', async () => {
    const permissions: boolean[] = [];
    const f = await fixture((request) => {
      permissions.push(f.accesses.at(-1)?.lease?.context.externalOperations ?? false);
      if (request.agent.name === 'Leo' && !request.prompt.includes('You asked')) return { answer: 'Check the plan.\n```orqestria-consult\n[{"agent":"Otto","question":"Check the host"}]\n```' };
      return { answer: 'Reviewed.' };
    });
    f.rt.agents.create({ name: 'Otto', role: 'DevOps engineer', provider: 'codex' }, 'test');
    const sent = await f.rt.chat.send(f.project.id, { agentId: f.owner.id, message: 'Check the publishing plan' }, 'person');
    await f.rt.chat.idle();
    expect(permissions).toEqual([true, false, false]);
    expect(f.rt.chat.messages(sent.conversation.id).filter((message) => message.round).map((message) => message.round!.step)).toEqual(['draft', 'view', 'final']);
    for (const access of f.accesses.slice(1)) {
      expect(access.scope.publish).toMatchObject({ kind: 'chat' });
      expect(access.scope.publish).not.toHaveProperty('userMessageId');
    }
    expect(f.backend.calls.every((request) => request.mode === 'read_only')).toBe(true);
  });

  it('does not pass the direct reply authority to an automatically brought-in next guest', async () => {
    const f = await fixture();
    f.rt.agents.create({ name: 'Otto', role: 'DevOps engineer', provider: 'codex' }, 'test');
    f.rt.agents.create({ name: 'Cleo', role: 'Technical writer', provider: 'antigravity' }, 'test');
    await f.rt.chat.send(f.project.id, { agentId: f.owner.id, message: '@Otto @Cleo check the publish setup' }, 'person');
    await f.rt.chat.idle();
    expect(f.accesses.map((access) => [access.agent.name, access.lease?.context.externalOperations])).toEqual([['Otto', true], ['Cleo', false]]);
  });

  it('preserves a direct human source across a provider wait and restart', async () => {
    const f = await fixture(() => ({ ok: false, errorClass: 'rate_limited', processStarted: false }));
    const sent = await f.rt.chat.send(f.project.id, { agentId: f.owner.id, message: 'Publish the approved site' }, 'person');
    await f.rt.chat.idle();
    const id = sent.messages[1]!.id;
    expect(f.rt.chat.message(id).status).toBe('waiting');
    const row = f.rt.db.prepare('SELECT wait_job FROM chat_messages WHERE id = ?').get(id) as { wait_job: string };
    expect(JSON.parse(row.wait_job).humanUserMessageId).toBe(sent.messages[0]!.id);
    f.rt.close(); active.splice(active.findIndex((entry) => entry.rt === f.rt), 1);
    const backend = new ScriptedBackend({ script: () => ({ answer: 'Resumed.' }) });
    const again = makeRuntime(f.dir, { supervisionIntervalMs: 0 }, { backend, now: () => Date.now() + 61_000 });
    active.push({ rt: again, dir: f.dir });
    const resumed = brokerFixture(again);
    again.chat.recover();
    await again.chat.idle();
    expect(again.chat.message(id).status).toBe('done');
    expect(resumed[0]!.scope.publish).toMatchObject({ kind: 'chat', messageId: id, userMessageId: sent.messages[0]!.id });
    expect(resumed[0]!.lease?.context.externalOperations).toBe(true);
  });

  it.each([true, undefined] as const)('does not repeat a scoped operation when process start is %s, and retains the provider outcome', async (processStarted) => {
    const f = await fixture(() => ({ ok: false, errorClass: 'rate_limited', processStarted }), { fallback: true, forceScoped: true, unknownStart: processStarted === undefined });
    const sent = await f.rt.chat.send(f.project.id, { agentId: f.owner.id, message: 'Publish once' }, 'person');
    await f.rt.chat.idle();
    expect(f.backend.calls).toHaveLength(1);
    expect(f.rt.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'failed', failure: { kind: 'unknown' } });
    expect(f.rt.monitor.hold('claude-code')).not.toBeNull();
    expect(f.accesses[0]!.release).toHaveBeenCalledOnce();
  });

  it.each(['claude-code', 'antigravity'] as const)('asks %s once more after a denied tool when the trace proves nothing was reached outside', async (provider) => {
    let runs = 0;
    const f = await fixture(() => ++runs === 1
      ? { ok: false, errorClass: 'permission_denied', processStarted: true, reachedOutside: false }
      : { answer: 'Backups inspected.' }, { forceScoped: true });
    const agent = f.rt.agents.create({ name: 'Inspector', role: 'Database reviewer', provider }, 'test');
    const sent = await f.rt.chat.send(f.project.id, { agentId: agent.id, message: 'Check the database backups' }, 'person');
    await f.rt.chat.idle();
    expect(f.backend.calls).toHaveLength(2);
    expect(f.backend.calls[1]!.prompt).toContain('Your previous attempt ended because it tried an action that needs approval');
    expect(f.rt.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'done' });
  });

  it.each([true, undefined] as const)('does not repeat a denied scoped reply when reachedOutside is %s', async (reachedOutside) => {
    const f = await fixture(() => ({ ok: false, errorClass: 'permission_denied', processStarted: true, reachedOutside }), { forceScoped: true });
    const sent = await f.rt.chat.send(f.project.id, { agentId: f.owner.id, message: 'Publish once' }, 'person');
    await f.rt.chat.idle();
    expect(f.backend.calls).toHaveLength(1);
    expect(f.rt.chat.message(sent.messages[1]!.id).status).toBe('failed');
  });

  it('tells the retry which call was denied and which shell commands this run takes', async () => {
    let runs = 0;
    const f = await fixture(() => ++runs === 1
      ? { ok: false, errorClass: 'permission_denied', processStarted: true, reachedOutside: false, failedCall: 'npm run dev' }
      : { answer: 'Plan written.' });
    const agent = f.rt.agents.create({ name: 'Planner', role: 'Architect', provider: 'antigravity' }, 'test');
    await f.rt.chat.send(f.project.id, { agentId: agent.id, message: 'Plan how to open the project' }, 'person');
    await f.rt.chat.idle();
    expect(f.backend.calls).toHaveLength(2);
    expect(f.backend.calls[1]!.prompt).toContain('The denied call was: npm run dev');
    expect(f.backend.calls[1]!.prompt).toContain('git log, git diff');
  });

  it('tells an Antigravity reply up front which shell commands a read-only run may use', async () => {
    const f = await fixture();
    const agent = f.rt.agents.create({ name: 'Inspector', role: 'Database reviewer', provider: 'antigravity' }, 'test');
    await f.rt.chat.send(f.project.id, { agentId: agent.id, message: 'Check the database backups' }, 'person');
    await f.rt.chat.idle();
    await f.rt.chat.send(f.project.id, { agentId: f.owner.id, message: 'Check the database backups' }, 'person');
    await f.rt.chat.idle();
    expect(f.backend.calls[0]!.prompt).toContain('a denied call ends it');
    expect(f.backend.calls[1]!.prompt).not.toContain('a denied call ends it');
  });

  it('allows a proven pre-spawn fallback and releases its previous capability before preparing the next', async () => {
    const f = await fixture((request) => request.agent.provider === 'claude-code'
      ? { ok: false, errorClass: 'model_unsupported', processStarted: false } : { answer: 'Published.' }, { fallback: true, forceScoped: true });
    const original = vi.mocked(f.rt.mcp.forRun).getMockImplementation()!;
    vi.spyOn(f.rt.mcp, 'forRun').mockImplementation(async (...args) => {
      if (f.accesses.length) expect(f.accesses.at(-1)!.release).toHaveBeenCalledOnce();
      return original(...args);
    });
    const sent = await f.rt.chat.send(f.project.id, { agentId: f.owner.id, message: 'Publish once' }, 'person');
    await f.rt.chat.idle();
    expect(f.backend.calls.map((request) => request.agent.provider)).toEqual(['claude-code', 'codex']);
    expect(f.rt.chat.message(sent.messages[1]!.id).status).toBe('done');
    expect(f.accesses.every((access) => access.release.mock.calls.length === 1)).toBe(true);
  });

  it.each(['model_unsupported', 'quota_exhausted'] as const)('preserves a proven %s rejection before work and safely continues on a configured engine', async (errorClass) => {
    const f = await fixture((request) => request.agent.provider === 'codex'
      ? { ok: false, errorClass, processStarted: true, rejectedBeforeWork: true }
      : { answer: 'Repository inspected.' }, { forceScoped: true });
    const agent = f.rt.agents.create({ name: 'Inspector', role: 'Database reviewer', provider: 'codex',
      fallbackEngines: [{ provider: 'claude-code', model: 'opus', effort: null }] }, 'test');
    const sent = await f.rt.chat.send(f.project.id, { agentId: agent.id, message: 'Inspect the schema' }, 'person');
    await f.rt.chat.idle();
    expect(f.backend.calls.map(request => request.agent.provider)).toEqual(['codex', 'claude-code']);
    expect(f.rt.chat.message(sent.messages[1]!.id).status).toBe('done');
    expect(f.accesses.every(access => access.release.mock.calls.length === 1)).toBe(true);
  });

  it('keeps the rejected CLI default model in a manual reply and its voice feedback', async () => {
    const f = await fixture(() => ({ ok: false, errorClass: 'model_unsupported', model: 'gpt-6.1-sol',
      processStarted: true, rejectedBeforeWork: true }), { forceScoped: true });
    const agent = f.rt.agents.create({ name: 'Inspector', role: 'Test engineer', provider: 'codex', modelSelection: 'manual', preferredModel: null }, 'test');
    const sent = await f.rt.chat.send(f.project.id, { agentId: agent.id, message: 'Inspect the test results' }, 'person');
    await f.rt.chat.idle();
    expect(f.backend.calls).toHaveLength(1);
    expect(f.rt.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'failed', failure: { kind: 'model_unsupported', model: 'gpt-6.1-sol' } });
    await f.rt.chat.send(f.project.id, { agentId: agent.id, conversationId: sent.conversation.id, message: 'What stopped that inspection?' }, 'person');
    await f.rt.chat.idle();
    expect(f.backend.calls[1]!.prompt).toContain('"failure":{"kind":"model_unsupported","model":"gpt-6.1-sol"}');
  });

  it('revokes a running capability when stopped', async () => {
    let began!: () => void;
    const started = new Promise<void>((resolve) => { began = resolve; });
    const f = await fixture((request) => {
      began();
      return new Promise<Partial<ExecutionResult>>((resolve) => request.signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true }), { once: true }));
    });
    const sent = await f.rt.chat.send(f.project.id, { agentId: f.owner.id, message: 'Publish the site' }, 'person');
    await started;
    const wasValid = f.accesses[0]!.lease?.valid();
    f.rt.chat.cancel(sent.messages[1]!.id, 'person');
    const remainsValid = f.accesses[0]!.lease?.valid();
    await f.rt.chat.idle();
    expect(wasValid).toBe(true);
    expect(remainsValid).toBe(false);
    expect(f.accesses[0]!.release).toHaveBeenCalledOnce();
  });

  it('ends cancelled discovery immediately and releases a team capability that arrives late', async () => {
    const f = await fixture();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let finish!: (value: Awaited<ReturnType<typeof f.rt.mcp.forRun>>) => void;
    const pending = new Promise<Awaited<ReturnType<typeof f.rt.mcp.forRun>>>((resolve) => { finish = resolve; });
    vi.spyOn(f.rt.mcp, 'forRun').mockImplementation(async () => { entered(); return pending; });
    const sent = await f.rt.chat.send(f.project.id, { agentId: f.owner.id, message: 'Check the site' }, 'person');
    await started;
    f.rt.chat.cancel(sent.messages[1]!.id, 'person');
    const early = await Promise.race([f.rt.chat.idle().then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 75))]);
    const release = vi.fn();
    finish({ servers: [], release });
    await f.rt.chat.idle();
    await Promise.resolve();
    expect(early).toBe(true);
    expect(release).toHaveBeenCalledOnce();
    expect(f.backend.calls).toHaveLength(0);
  });

  it('explains scoped external operations without claiming the whole run is in Claude plan mode', () => {
    const servers = [{ name: 'orqestria_publish', instruction: 'Use typed operations.', builtin: true as const, tools: ['request_publish_operation'] }];
    const prompt = withMcp('P', servers, 'claude-code', 'read_only', { scopedExternalOperations: true });
    expect(prompt).toContain('Local files and shell remain read-only');
    expect(prompt).toContain('approval');
    expect(prompt).not.toContain('Claude Code lets through only');
    expect(withMcp('P', servers, 'claude-code', 'read_only')).toContain('Claude Code lets through only');
  });

  it('binds real task leads and read-only reviewers to the current run, attempt and task fingerprint', async () => {
    const f = await fixture((request) => {
      if (request.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] }) };
      if (request.mode === 'workspace_write') writeFileSync(join(request.cwd, `${request.phase}.txt`), 'Synthetic task evidence.');
      return { answer: `Evidence for ${request.phase}` };
    });
    f.rt.agents.create({ name: 'Maya', role: 'Code reviewer', provider: 'codex' }, 'test');
    f.rt.agents.create({ name: 'Nora', role: 'QA engineer', provider: 'antigravity' }, 'test');
    const item = f.rt.workItems.create({ projectId: f.project.id, type: 'subtask', title: 'Write synthetic evidence' }, 'person');
    await f.rt.orchestrator.start(item.id, 'person');
    await f.rt.orchestrator.waitForIdle();
    const run = f.rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('completed');
    expect(f.accesses.length).toBeGreaterThan(1);
    for (const access of f.accesses) {
      expect(access.scope.publish).toMatchObject({ kind: 'task', runId: run.id, ...access.scope.roadmap });
      expect(access.lease).not.toBeNull();
      if (access.scope.roadmap!.role === 'reviewer') expect(access.lease!.context).toMatchObject({ mode: 'read_only', externalOperations: false });
      expect(access.release).toHaveBeenCalledOnce();
    }
  });
});
