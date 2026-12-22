import { describe, expect, it, vi } from 'vitest';
import { LiveVoiceChat } from '../src/liveVoiceChat.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

describe('voice messages in the project chat', () => {
  it.each([
    { provider: 'codex' as const, modelSelection: 'manual' as const, preferredModel: 'gpt-6-astra', expected: 'gpt-6-astra' },
    { provider: 'codex' as const, modelSelection: 'auto' as const, preferredModel: null, expected: 'gpt-6-sol' },
    { provider: 'codex' as const, modelSelection: null, preferredModel: 'sol', expected: 'gpt-6-sol' },
    { provider: 'claude-code' as const, modelSelection: 'strong' as const, preferredModel: null, expected: 'gpt-6-astra' },
  ])('uses the configured $modelSelection model policy for $provider in voice', async ({ expected, ...config }) => {
    const dir = scratchDir();
    const backend = new ScriptedBackend({ script: () => ({ answer: 'Inspection complete.' }) });
    const rt = makeRuntime(dir, {}, { backend });
    try {
      const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'owner');
      const agent = rt.agents.create({ name: 'Reviewer', role: 'Database reviewer', ...config }, 'owner');
      const saved = rt.chat.recordVoice(project.id, { id: crypto.randomUUID(), role: 'user', text: 'Inspect the schema.', agentId: agent.id }, 'owner');
      const sent = await rt.chat.sendVoice(project.id, { conversationId: saved.conversation.id, userMessageId: saved.message.id, agentId: agent.id }, 'owner');
      await rt.chat.idle();
      expect(backend.calls).toHaveLength(1);
      expect(backend.calls[0]).toMatchObject({ model: expected, agent: { provider: 'codex' }, mode: 'read_only' });
      expect(rt.chat.messages(sent.conversation.id).find(message => message.id === sent.messages[1]!.id)?.modelSelection?.reason)
        .toBe(config.modelSelection === 'manual' ? 'manual_model' : config.modelSelection === 'auto' ? 'development_task' : config.modelSelection ? 'manual_tier' : undefined);
      expect(rt.agents.get(agent.id)).toMatchObject(config);
    } finally { await rt.chat.idle(); rt.close(); }
  });

  it('reports an unavailable explicit voice model without silently changing it', async () => {
    const dir = scratchDir();
    const backend = new ScriptedBackend();
    const rt = makeRuntime(dir, {}, { backend });
    try {
      const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'owner');
      const agent = rt.agents.create({ name: 'Reviewer', role: 'Test engineer', provider: 'codex', modelSelection: 'manual', preferredModel: 'unavailable-model' }, 'owner');
      const bridge = new LiveVoiceChat(rt, { projectId: project.id, agentId: agent.id, actor: 'owner' });
      bridge.record(crypto.randomUUID(), 'user', 'Inspect the test results.');
      await vi.waitFor(() => expect(rt.chat.messages(bridge.conversationId!).some(message => message.status === 'failed')).toBe(true));
      await rt.chat.idle();
      expect(backend.calls).toHaveLength(0);
      const feedback = JSON.parse(bridge.poll()[0]!);
      expect(feedback[0]).toMatchObject({ status: 'failed', provider: 'codex', failure: { kind: 'model_unsupported', model: 'unavailable-model' } });
      bridge.close();
    } finally { await rt.chat.idle(); rt.close(); }
  });

  it('persists both speakers and executes a recorded user request once on Codex without changing the agent', async () => {
    const dir = scratchDir();
    const backend = new ScriptedBackend({ script: () => ({ answer: 'The repository has a README.' }) });
    const rt = makeRuntime(dir, {}, { backend });
    try {
      const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Voice project' }, 'owner');
      const agent = rt.agents.create({ name: 'Mira', role: 'Developer', provider: 'claude-code' }, 'owner');
      const mcp = vi.spyOn(rt.mcp, 'forRun');
      const input = { agentId: agent.id, role: 'user' as const, text: 'Read the README and explain this repository.', id: crypto.randomUUID() };
      const stored = rt.chat.recordVoice(project.id, input, 'owner');
      const first = await rt.chat.sendVoice(project.id, { conversationId: stored.conversation.id, userMessageId: stored.message.id, agentId: agent.id, autonomy: 'approval' }, 'owner');
      await rt.chat.idle();
      const replay = await rt.chat.sendVoice(project.id, { conversationId: stored.conversation.id, userMessageId: stored.message.id, agentId: agent.id, autonomy: 'approval' }, 'owner');
      expect(replay.messages.at(-1)?.id).toBe(first.messages.at(-1)?.id);
      expect(backend.calls.length).toBeGreaterThan(0);
      expect(backend.calls[0]!.agent.provider).toBe('codex');
      expect(rt.agents.get(agent.id).provider).toBe('claude-code');
      expect(mcp).toHaveBeenCalledWith(project.id, expect.objectContaining({ id: agent.id, provider: 'codex' }), project.repoPath, expect.objectContaining({ mode: 'read_only', publish: expect.objectContaining({ userMessageId: stored.message.id }), dynamicConfigChat: expect.objectContaining({ humanUserMessageId: stored.message.id, autonomy: 'approval' }) }));
      rt.chat.recordVoice(project.id, { ...input, id: crypto.randomUUID(), conversationId: stored.conversation.id, role: 'assistant', text: 'The repository contains the project README.' }, 'owner');
      const messages = rt.chat.messages(stored.conversation.id);
      expect(messages.filter(m => m.role === 'user')).toHaveLength(1);
      expect(messages.at(-1)?.content).toBe('The repository contains the project README.');
      const other = await rt.projects.register({ repoPath: await makeRepo(dir, 'other'), name: 'Other' }, 'owner');
      expect(() => rt.chat.recordVoice(other.id, { ...input, conversationId: stored.conversation.id }, 'owner')).toThrow();
    } finally { await rt.chat.idle(); rt.close(); }
  });
  it('falls back to the speaker’s fallback models and engines when Codex cannot run, and waits only when every engine is held', async () => {
    const dir = scratchDir();
    let allHeld = false;
    const backend = new ScriptedBackend({
      script: (req) => {
        if (allHeld) return { ok: false, errorClass: 'quota_exhausted' };
        if (req.agent.provider === 'codex') return { ok: false, errorClass: 'quota_exhausted' };
        return { answer: `Handled on ${req.agent.provider}.` };
      },
    });
    const rt = makeRuntime(dir, {}, { backend, cooldownMs: 300 });
    try {
      const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'owner');
      const agent = rt.agents.create({ name: 'Mira', role: 'Developer', provider: 'claude-code' }, 'owner');
      const saved = rt.chat.recordVoice(project.id, { id: crypto.randomUUID(), role: 'user', text: 'Read README.', agentId: agent.id }, 'owner');
      const sent = await rt.chat.sendVoice(project.id, { conversationId: saved.conversation.id, userMessageId: saved.message.id, agentId: agent.id }, 'owner');
      await rt.chat.idle();
      expect(backend.calls.map(call => call.agent.provider)).toEqual(['codex', 'claude-code']);
      expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'done', provider: 'claude-code', content: 'Handled on claude-code.' });

      allHeld = true;
      const bridge = new LiveVoiceChat(rt, { projectId: project.id, conversationId: saved.conversation.id, agentId: agent.id, actor: 'owner' });
      bridge.record(crypto.randomUUID(), 'user', 'Update the roadmap.');
      await vi.waitFor(() => expect(rt.chat.messages(saved.conversation.id).at(-1)?.status).toBe('waiting'));
      const waitingFeedback = JSON.parse(bridge.poll()[0]!);
      expect(waitingFeedback[0]).toMatchObject({ status: 'waiting' });
      expect(bridge.poll()).toEqual([]);

      bridge.record(crypto.randomUUID(), 'user', 'Start doing it now.');
      await vi.waitFor(() => expect(rt.chat.messages(saved.conversation.id).filter(m => m.role === 'user')).toHaveLength(3));
      bridge.close();

      rt.chat.recover();
      allHeld = false;
      await vi.waitFor(() => expect(rt.chat.messages(saved.conversation.id).filter(m => m.role === 'assistant' && m.status === 'done').length).toBeGreaterThanOrEqual(3), { timeout: 3000 });
      await rt.chat.idle();
      const assistantTexts = rt.chat.messages(saved.conversation.id).filter(m => m.role === 'assistant').map(m => m.content);
      expect(assistantTexts.filter(text => text === 'Handled on claude-code.')).toHaveLength(3);
    } finally { await rt.chat.idle(); rt.close(); }
  });
  it('queues requests, returns execution feedback once, and preserves unfinished speech without executing it', async () => {
    const dir = scratchDir();
    const backend = new ScriptedBackend({ script: () => ({ answer: 'Repository checked.' }) });
    const rt = makeRuntime(dir, {}, { backend });
    try {
      const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'owner');
      const bridge = new LiveVoiceChat(rt, { projectId: project.id, agentId: null, actor: 'owner' });
      bridge.record(crypto.randomUUID(), 'user', 'Read the README.');
      await vi.waitFor(() => expect(backend.calls.length).toBeGreaterThan(0)); await rt.chat.idle();
      expect(bridge.poll().join('')).toContain('Repository checked.');
      expect(bridge.poll()).toEqual([]);
      bridge.record(crypto.randomUUID(), 'assistant', 'Repository checked.');
      bridge.record(crypto.randomUUID(), 'user', 'And then change', false);
      bridge.close();
      expect(backend.calls).toHaveLength(1);
      expect(backend.calls[0]!.model).not.toBeNull();
      const restored = new LiveVoiceChat(rt, { projectId: project.id, conversationId: bridge.conversationId, agentId: null, actor: 'owner' });
      expect(restored.history.at(-1)?.text).toBe('And then change');
      expect(restored.poll()).toEqual([]);
      restored.close();
    } finally { await rt.chat.idle(); rt.close(); }
  });

  it('keeps MCP status authority alive for an in-flight voice turn when a follow-up question arrives and correlates feedback with its user request', async () => {
    const dir = scratchDir();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    let firstStarted!: () => void;
    const startedPromise = new Promise<void>(resolve => { firstStarted = resolve; });
    let firstWorkStatus: unknown = null;
    let firstOverviewRead: unknown = null;
    const backend = new ScriptedBackend({
      script: async (req) => {
        if (!req.prompt.includes('Is the query still running without errors?')) {
          firstStarted();
          await firstGate;
          const workToken = req.mcp?.env?.ORQESTRIA_WORK_RUN_TOKEN ?? '';
          const appToken = req.mcp?.env?.ORQESTRIA_APPLICATION_RUN_TOKEN ?? '';
          firstWorkStatus = await rt.workStatusAgent.handle(workToken, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_work_status', arguments: {} } });
          firstOverviewRead = await rt.applicationAgent.handle(appToken, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_provider_status', arguments: {} } });
          return { answer: 'Status summary complete.' };
        }
        return { answer: 'Still collecting status.' };
      },
    });
    const rt = makeRuntime(dir, {}, { backend });
    rt.workStatusAgent.listening(4318);
    rt.applicationAgent.listening(4319);
    try {
      const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'owner');
      const agent = rt.agents.create({ name: 'Orion', role: 'Lead developer', provider: 'antigravity' }, 'owner');
      const bridge = new LiveVoiceChat(rt, { projectId: project.id, agentId: agent.id, actor: 'owner' });
      const firstUserId = crypto.randomUUID();
      const secondUserId = crypto.randomUUID();
      bridge.record(firstUserId, 'user', 'Summarize our progress.');
      await startedPromise;
      bridge.record(secondUserId, 'user', 'Is the query still running without errors?');
      await vi.waitFor(() => expect(rt.chat.messages(bridge.conversationId!).filter(m => m.role === 'user')).toHaveLength(2));
      releaseFirst();
      await rt.chat.idle();
      expect(firstWorkStatus).toMatchObject({ result: { structuredContent: { workItems: [] } } });
      expect(firstOverviewRead).toMatchObject({ result: { structuredContent: { providers: expect.any(Array) } } });
      const batches = bridge.poll().map(item => JSON.parse(item)).flat();
      expect(batches).toEqual(expect.arrayContaining([
        expect.objectContaining({ status: 'done', content: 'Status summary complete.', userMessageId: firstUserId, request: 'Summarize our progress.' }),
        expect.objectContaining({ status: 'done', content: 'Still collecting status.', userMessageId: secondUserId, request: 'Is the query still running without errors?' }),
      ]));
      bridge.close();
    } finally { await rt.chat.idle(); rt.close(); }
  });

});
