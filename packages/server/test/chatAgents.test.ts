import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_FENCE, extractAgentProposal } from '../src/chat.ts';
import type { listMcp, McpServerInfo, ProviderId } from '@orqestria/providers';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, fakeListModels, fakeProbe, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;

afterEach(async () => {
  await rt?.chat.idle();
  rt?.close();
  if (dir) cleanup(dir);
});

async function setup(script?: ScriptFn, mcpServers: Partial<Record<ProviderId, McpServerInfo[]>> = {}) {
  dir = scratchDir();
  const backend = new ScriptedBackend(script ? { script } : {});
  const mcpList: typeof listMcp = async (adapter) => ({ provider: adapter.id, servers: mcpServers[adapter.id] ?? [], skipped: 0, checkedAt: new Date().toISOString() });
  rt = makeRuntime(dir, {}, { backend, mcpList, providers: new ProviderHealthService({ cwd: dir, probeFn: fakeProbe!, listModelsFn: fakeListModels! }) });
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Demo' }, 'test');
  return { backend, project };
}

const DAX = {
  name: 'Dax',
  gender: 'm',
  role: 'Laravel developer and code reviewer',
  provider: 'codex',
  preferredModel: 'gpt-5.6-luna',
  preferredEffort: 'medium',
  persona: { expertise: 'Laravel, Pest', toneOfVoice: 'Terse', thinkingDna: 'Kent Beck: TDD in small steps', mustDo: 'Write the failing test first', unknown: 'dropped' },
  skills: [{ name: 'laravel-specialist', mode: 'mandatory' }, 'code-review', { name: 'pest', mode: 'sometimes' }],
  mcp: [{ server: 'github', instruction: 'Read issues and pull requests for context' }, { server: 'no-instruction' }, 'bare'],
};
const GITHUB: McpServerInfo = { name: 'github', kind: 'own', transport: 'stdio', host: null, status: 'on' };
const OFF: McpServerInfo = { name: 'sleepy', kind: 'own', transport: 'stdio', host: null, status: 'off' };
const reply = (agent: unknown, extra = '') => `I suggest Dax.${extra}\n\n\`\`\`${AGENT_FENCE}\n${JSON.stringify(agent)}\n\`\`\``;

describe('extractAgentProposal', () => {
  it('splits the proposed agent off the reply and keeps only what an agent can have', () => {
    const { content, agent } = extractAgentProposal(reply(DAX));
    expect(content).toBe('I suggest Dax.');
    expect(agent).toEqual({
      kind: 'agent',
      name: 'Dax',
      gender: 'm',
      role: 'Laravel developer and code reviewer',
      roleKinds: [],
      provider: 'codex',
      preferredModel: 'gpt-5.6-luna',
      preferredEffort: 'medium',
      persona: { expertise: 'Laravel, Pest', toneOfVoice: 'Terse', thinkingDna: 'Kent Beck: TDD in small steps', mustDo: 'Write the failing test first' },
      skills: [{ name: 'laravel-specialist', mode: 'mandatory' }, { name: 'code-review', mode: 'dynamic' }, { name: 'pest', mode: 'dynamic' }],
      mcp: [{ server: 'github', instruction: 'Read issues and pull requests for context' }],
      agentId: null,
      dismissed: false,
    });
  });

  it('keeps the role kinds Cortex gives, from the known kinds only', () => {
    expect(extractAgentProposal(reply({ ...DAX, roleKinds: ['developer', 'reviewer', 'wizard', 7] })).agent?.roleKinds).toEqual(['developer', 'reviewer']);
    expect(extractAgentProposal(reply(DAX)).agent?.roleKinds).toEqual([]);
  });

  it('falls back to Claude Code and no gender or model when those are missing or unknown', () => {
    const { agent } = extractAgentProposal(reply({ name: 'Ivy', role: 'Planner', provider: 'gpt', gender: 'x' }));
    expect(agent).toMatchObject({ provider: 'claude-code', gender: null, preferredModel: null, preferredEffort: null, persona: {}, skills: [], mcp: [] });
  });

  it('keeps an effort level only where the CLI takes one apart from the model', () => {
    expect(extractAgentProposal(reply({ ...DAX, preferredEffort: '--max' })).agent?.preferredEffort).toBeNull();
    // Antigravity carries the level in the model name.
    expect(extractAgentProposal(reply({ ...DAX, provider: 'antigravity', preferredModel: 'gemini-4-argon-high', preferredEffort: 'high' })).agent)
      .toMatchObject({ provider: 'antigravity', preferredModel: 'gemini-4-argon-high', preferredEffort: null });
  });

  it('leaves a block without a name or role, or that is not JSON, in the text', () => {
    const noRole = reply({ name: 'Ivy' });
    expect(extractAgentProposal(noRole)).toEqual({ content: noRole.trim(), agent: null });
    const broken = `Hm.\n\n\`\`\`${AGENT_FENCE}\n{name: Ivy\n\`\`\``;
    expect(extractAgentProposal(broken)).toEqual({ content: broken.trim(), agent: null });
  });
});

describe('agent proposals in the Agent Hub', () => {
  it('keeps a proposed agent on the Cortex reply, next to its work item proposals', async () => {
    const { project } = await setup(() => ({ answer: `${reply(DAX)}\n\n\`\`\`orqestria-work-items\n[{"title":"Onboard Dax"}]\n\`\`\`` }));
    const sent = await rt.chat.send(project.id, { message: 'We need a Laravel developer' }, 'test');
    await rt.chat.idle();
    const message = rt.chat.message(sent.messages[1]!.id);
    expect(message.content).toBe('I suggest Dax.');
    expect(message.proposals.map((p) => p.title)).toEqual(['Onboard Dax']);
    expect(message.agentProposal).toMatchObject({ name: 'Dax', provider: 'codex', agentId: null, dismissed: false });

    // Creating the work item keeps the proposed agent.
    rt.chat.createProposal(message.id, 0, 'test');
    expect(rt.chat.message(message.id).agentProposal).toMatchObject({ name: 'Dax' });
    expect(() => rt.chat.createProposal(message.id, 1, 'test')).toThrow(/Proposal not found/);
  });

  it("leaves an agent block in a team agent's reply as text: only Cortex proposes agents", async () => {
    const { project } = await setup(() => ({ answer: reply(DAX) }));
    const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Who should we hire?' }, 'test');
    await rt.chat.idle();
    const message = rt.chat.message(sent.messages[1]!.id);
    expect(message.agentProposal).toBeNull();
    expect(message.content).toContain(AGENT_FENCE);
  });

  it('creates the agent with the chosen skills once, and records it on the proposal', async () => {
    const { project } = await setup(() => ({ answer: reply({ ...DAX, roleKinds: ['developer', 'reviewer'] }) }));
    const laravel = rt.skills.create({ name: 'laravel-specialist', description: 'Laravel', body: 'Use Eloquent.' }, 'test');
    const review = rt.skills.create({ name: 'code-review', description: 'Review', body: 'Read the diff.' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'We need a Laravel developer' }, 'test');
    await rt.chat.idle();
    const messageId = sent.messages[1]!.id;
    const input = {
      agent: { name: 'Dax', role: 'Laravel developer and code reviewer', provider: 'codex' as const, avatarUrl: '/agents/characters/dax.webp', persona: { expertise: 'Laravel' } },
      skills: [{ skillId: laravel.id, mode: 'mandatory' as const }, { skillId: review.id, mode: 'dynamic' as const }],
    };

    // The card sends no kinds of its own: the agent takes the ones Cortex gave it.
    const created = rt.chat.createAgentFromProposal(messageId, input, 'test');
    expect(created.agent).toMatchObject({ name: 'Dax', provider: 'codex', avatarUrl: '/agents/characters/dax.webp', roleKinds: ['developer', 'reviewer'] });
    expect(created.message.agentProposal!.agentId).toBe(created.agent.id);
    expect(rt.skills.assignments({ agentId: created.agent.id }).map((a) => [a.skillId, a.mode])).toEqual([[laravel.id, 'mandatory'], [review.id, 'dynamic']]);
    expect(rt.events.readAfter({ projectId: project.id }).map((e) => e.type)).toContain('chat.agent_proposal_created');

    // A second click gives the same agent back.
    expect(rt.chat.createAgentFromProposal(messageId, input, 'test').agent.id).toBe(created.agent.id);
    expect(rt.agents.list().filter((a) => a.name === 'Dax')).toHaveLength(1);
  });

  it('brings the agent a proposal made into its own project only', async () => {
    const { project } = await setup(() => ({ answer: reply(DAX) }));
    const other = await rt.projects.register({ repoPath: await makeRepo(dir, 'other'), name: 'Other' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'We need a Laravel developer' }, 'test');
    await rt.chat.idle();
    const { agent } = rt.chat.createAgentFromProposal(sent.messages[1]!.id, { agent: { name: 'Dax', role: 'Laravel developer', provider: 'codex' }, skills: [] }, 'test');
    expect(rt.agents.listForProject(project.id).map((a) => a.id)).toContain(agent.id);
    expect(rt.agents.listForProject(other.id).map((a) => a.id)).not.toContain(agent.id);
  });

  it('creates nothing when a skill cannot be assigned', async () => {
    const { project } = await setup(() => ({ answer: reply(DAX) }));
    const sent = await rt.chat.send(project.id, { message: 'We need a Laravel developer' }, 'test');
    await rt.chat.idle();
    const input = { agent: { name: 'Dax', role: 'Laravel developer', provider: 'codex' as const }, skills: [{ skillId: 'no-such-skill', mode: 'dynamic' as const }] };
    expect(() => rt.chat.createAgentFromProposal(sent.messages[1]!.id, input, 'test')).toThrow();
    expect(rt.agents.list().some((a) => a.name === 'Dax')).toBe(false);
    expect(rt.chat.message(sent.messages[1]!.id).agentProposal!.agentId).toBeNull();
  });

  it('dismisses a proposal, and refuses one a message does not have', async () => {
    const { project } = await setup(() => ({ answer: reply(DAX) }));
    const sent = await rt.chat.send(project.id, { message: 'We need a Laravel developer' }, 'test');
    await rt.chat.idle();
    expect(rt.chat.dismissAgentProposal(sent.messages[1]!.id, 'test').agentProposal!.dismissed).toBe(true);
    expect(() => rt.chat.dismissAgentProposal(sent.messages[0]!.id, 'test')).toThrow(/agent proposal/i);
  });

  it('tells Cortex how to propose an agent, which names are taken and which skills there are', async () => {
    const { backend, project } = await setup();
    rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
    rt.skills.create({ name: 'laravel-specialist', description: 'Laravel', body: 'Use Eloquent.' }, 'test');
    await rt.chat.send(project.id, { message: 'Hello' }, 'test');
    await rt.chat.idle();
    const prompt = backend.calls[0]!.prompt;
    expect(prompt).toContain(`\`\`\`${AGENT_FENCE}`);
    expect(prompt).toMatch(/Names already taken: .*Leo/);
    expect(prompt).toContain('laravel-specialist');
    expect(prompt).toContain('"thinkingDna"');
  });

  it('gives a team agent in the hub its thinking DNA with the rest of its persona', async () => {
    const { backend, project } = await setup();
    const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code', persona: { thinkingDna: 'YAGNI; small commits' } }, 'test');
    await rt.chat.send(project.id, { agentId: leo.id, message: 'Hello' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[0]!.prompt).toContain('YAGNI; small commits');
  });
});

describe('MCP servers for a proposed agent', () => {
  it('tells Cortex which MCP servers each CLI can give in this project', async () => {
    const { backend, project } = await setup(undefined, { codex: [GITHUB, OFF] });
    await rt.mcp.refresh(project.id, 'codex', 'test');
    await rt.chat.send(project.id, { message: 'Hello' }, 'test');
    await rt.chat.idle();
    const prompt = backend.calls[0]!.prompt;
    expect(prompt).toContain('"mcp"');
    expect(prompt).toMatch(/codex: github/);
    expect(prompt).not.toContain('sleepy');
  });

  it('assigns the chosen MCP servers in this project with the agent, all or nothing', async () => {
    const { project } = await setup(() => ({ answer: reply(DAX) }), { codex: [GITHUB] });
    await rt.mcp.refresh(project.id, 'codex', 'test');
    const sent = await rt.chat.send(project.id, { message: 'We need a Laravel developer' }, 'test');
    await rt.chat.idle();
    const messageId = sent.messages[1]!.id;
    const agent = { name: 'Dax', role: 'Laravel developer', provider: 'codex' as const };

    expect(() => rt.chat.createAgentFromProposal(messageId, { agent, skills: [], mcp: [{ serverName: 'unknown', instruction: 'x' }] }, 'test')).toThrow();
    expect(rt.agents.list().some((a) => a.name === 'Dax')).toBe(false);

    const created = rt.chat.createAgentFromProposal(messageId, { agent, skills: [], mcp: [{ serverName: 'github', instruction: 'Read issues' }] }, 'test');
    expect(rt.mcp.assignments(project.id)).toEqual([expect.objectContaining({ provider: 'codex', serverName: 'github', agentId: created.agent.id, instruction: 'Read issues' })]);
  });
});

describe('agent proposal endpoints', () => {
  it('creates the proposed agent over HTTP, validates the body, and dismisses', async () => {
    const { createHttpServer } = await import('../src/http.ts');
    const { loadOrCreateToken } = await import('../src/auth.ts');
    const { project } = await setup(() => ({ answer: reply(DAX) }));
    const skill = rt.skills.create({ name: 'code-review', description: 'Review', body: 'Read the diff.' }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'We need a Laravel developer' }, 'test');
    await rt.chat.idle();
    const token = loadOrCreateToken(rt.config.tokenPath);
    const server = createHttpServer(rt, { token });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    try {
      const rosterBeforeInvalidRequests = rt.agents.list();
      const messageId = sent.messages[1]!.id;
      expect((await post(`/api/chat-messages/${messageId}/agent`, { agent: { name: 'Dax' }, skills: [] })).status).toBe(400);
      const preview = await post('/api/agents/identity-preview', { name: 'Dax', role: 'Dev', persona: { thinkingDna: 'YAGNI' } });
      expect((await preview.json() as { text: string }).text).toContain('YAGNI');
      expect((await post(`/api/chat-messages/${messageId}/agent`, { agent: { name: 'Dax', role: 'Dev', provider: 'codex' }, skills: [], extra: 1 })).status).toBe(400);
      expect((await post(`/api/chat-messages/${messageId}/agent`, { agent: { name: 'Dax', role: 'Dev', provider: 'codex' }, skills: [], mcp: [{ serverName: 'github' }] })).status).toBe(400);
      // The level is checked against the CLI and model like any agent's.
      const ultra = await post(`/api/chat-messages/${messageId}/agent`, { agent: { name: 'Dax', role: 'Dev', provider: 'claude-code', preferredModel: 'claude-opus-5-5', preferredEffort: 'ultra' }, skills: [] });
      expect(ultra.status).toBe(400);
      expect(rt.agents.list()).toEqual(rosterBeforeInvalidRequests);
      const res = await post(`/api/chat-messages/${messageId}/agent`, { agent: { name: 'Dax', role: 'Laravel developer', provider: 'codex' }, skills: [{ skillId: skill.id, mode: 'dynamic' }], mcp: [] });
      expect(res.status).toBe(201);
      const body = await res.json() as { agent: { id: string; name: string; fallbackEngines: unknown[] }; message: { agentProposal: { agentId: string } } };
      expect(body.agent.name).toBe('Dax');
      // The proposal names no engines: the other two CLIs take over, Claude Code first.
      expect(body.agent.fallbackEngines).toEqual([{ provider: 'claude-code', model: 'opus', effort: 'high' }, { provider: 'antigravity', model: 'argon', effort: 'high' }]);
      expect(body.message.agentProposal.agentId).toBe(body.agent.id);

      const other = await rt.chat.send(project.id, { conversationId: sent.conversation.id, message: 'Another one' }, 'test');
      await rt.chat.idle();
      // An explicit empty list stays empty.
      const third = await rt.chat.send(project.id, { conversationId: sent.conversation.id, message: 'And one more' }, 'test');
      await rt.chat.idle();
      const solo = await post(`/api/chat-messages/${third.messages[1]!.id}/agent`, { agent: { name: 'Eve', role: 'Dev', provider: 'codex', fallbackEngines: [] }, skills: [] });
      expect(solo.status).toBe(201);
      expect((await solo.json() as { agent: { fallbackEngines: unknown[] } }).agent.fallbackEngines).toEqual([]);
      const dismissed = await post(`/api/chat-messages/${other.messages[1]!.id}/agent/dismiss`, {});
      expect(dismissed.status).toBe(200);
      expect((await dismissed.json() as { agentProposal: { dismissed: boolean } }).agentProposal.dismissed).toBe(true);
      expect((await post(`/api/chat-messages/${other.messages[0]!.id}/agent/dismiss`, {})).status).toBe(404);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('turns on over HTTP the teammate a team-fit card proposed, and only for such a card', async () => {
    const { createHttpServer } = await import('../src/http.ts');
    const { loadOrCreateToken } = await import('../src/auth.ts');
    let calls = 0;
    const { project } = await setup(() => ({ answer: calls++ === 0 ? `Vue has no active expert here.\n\n\`\`\`${AGENT_FENCE}\n{"activate": "vera", "framework": "Vue"}\n\`\`\`` : reply(DAX) }));
    const vera = rt.agents.create({ name: 'Vera', role: 'Vue developer, frontend developer, reviewer', provider: 'codex' }, 'test');
    rt.agents.deactivateInProject(project.id, vera.id, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Which starter kit fits a booking app?' }, 'test');
    await rt.chat.idle();
    const other = await rt.chat.send(project.id, { conversationId: sent.conversation.id, message: 'We need a Laravel developer' }, 'test');
    await rt.chat.idle();
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ content: 'Vue has no active expert here.', agentProposal: { name: 'Vera', activate: { agentId: vera.id, framework: 'Vue' }, agentId: null } });
    const token = loadOrCreateToken(rt.config.tokenPath);
    const server = createHttpServer(rt, { token });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
    const post = (path: string) => fetch(`${base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' });
    try {
      expect((await post(`/api/chat-messages/${sent.messages[0]!.id}/agent/activate`)).status).toBe(404);
      expect((await post(`/api/chat-messages/${other.messages[1]!.id}/agent/activate`)).status).toBe(404);
      const res = await post(`/api/chat-messages/${sent.messages[1]!.id}/agent/activate`);
      expect(res.status).toBe(200);
      const body = await res.json() as { agent: { id: string }; message: { agentProposal: { agentId: string } } };
      expect(body.agent.id).toBe(vera.id);
      expect(body.message.agentProposal.agentId).toBe(vera.id);
      expect(rt.agents.listForProject(project.id).map((agent) => agent.id)).toContain(vera.id);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
