import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderAgentProposal } from '../app/hubAgentProposal';
import { OrqestriaClient, type AgentProposal, type ChatMessage, type ServerAgent, type SkillInfo } from '../src/client/api';

vi.mock('../app/avatarUpload', () => ({ prepareAvatar: async (file: Blob) => file }));

const tick = () => new Promise((r) => setTimeout(r, 0));

const proposal = (over: Partial<AgentProposal> = {}): AgentProposal => ({
  kind: 'agent', name: 'Dax', gender: 'm', role: 'Laravel developer and code reviewer', provider: 'codex', preferredModel: 'gpt-5.6-luna',
  persona: { expertise: 'Laravel, Pest', toneOfVoice: 'Terse', thinkingDna: 'Kent Beck: TDD in small steps', primaryObjective: 'Ship small, tested changes', mustDo: 'Write the failing test first', mustNotDo: 'Skip a rollback' },
  skills: [{ name: 'laravel-specialist', mode: 'mandatory' }, { name: 'Code-Review', mode: 'dynamic' }, { name: 'pest', mode: 'dynamic' }],
  mcp: [{ server: 'github', instruction: 'Read the issue first' }],
  agentId: null, dismissed: false, ...over,
});

const message = (agentProposal: AgentProposal): ChatMessage => ({
  id: 'm1', conversationId: 'c1', role: 'assistant', author: 'Cortex', agentId: null, content: 'I suggest Dax.', status: 'done', error: null,
  provider: 'claude-code', model: null, skillId: null, proposals: [], agentProposal, invitedBy: null, effort: null, createdAt: '', completedAt: '',
});

const skill = (id: string, name: string, usable = true) => ({ id, name, description: '', usable, status: 'available', trust: usable ? 'trusted' : 'untrusted', assignments: [] }) as unknown as SkillInfo;
const leo = { id: 'l1', name: 'Leo', role: 'Lead developer', avatarUrl: '/agents/leo.webp', provider: 'claude-code', persona: {}, preferredModel: null, fallbackModels: [], active: true } as ServerAgent;

function deps(over: Record<string, unknown> = {}) {
  const created = { ...leo, id: 'd1', name: 'Dax' };
  const client = {
    createAgentFromProposal: vi.fn(async () => ({ message: message(proposal({ agentId: 'd1' })), agent: created })),
    dismissAgentProposal: vi.fn(async () => message(proposal({ dismissed: true }))),
    providerModels: async (provider: string) => ({ provider, models: ['gpt-5.6-luna', 'gpt-5.5'], source: 'live', checkedAt: '' }),
    mcp: async () => ({ snapshots: {}, assignments: [] }),
    skills: async () => [],
    identityPreview: async () => ({ text: 'You are Dax' }),
    createAgent: vi.fn(),
    uploadAvatar: vi.fn(),
    ...over,
  };
  return {
    client: client as unknown as OrqestriaClient & typeof client,
    team: () => [leo],
    skills: () => [skill('s1', 'laravel-specialist'), skill('s2', 'code-review'), skill('s3', 'pest', false)],
    projectId: () => 'p1',
    onChange: vi.fn(),
    openAgent: vi.fn(),
    toast: vi.fn(),
  };
}

afterEach(() => document.querySelectorAll('dialog').forEach((d) => d.remove()));

describe('agent proposal card in the Agent Hub', () => {
  it('shows the proposed agent like the editor header, with its persona and skills', () => {
    const card = renderAgentProposal(message(proposal()), deps());
    expect(card.querySelector('.hub-agent__name')!.textContent).toBe('Dax');
    expect(card.querySelector('.hub-agent__role')!.textContent).toBe('Laravel developer and code reviewer');
    expect(card.querySelector('.hub-agent__chip')!.textContent).toContain('Codex CLI · gpt-5.6-luna');
    expect(card.querySelector('.hub-agent__portrait img')!.getAttribute('src')).toBe('/agents/characters/dax.webp');
    expect(card.textContent).toContain('Laravel, Pest');
    expect(card.textContent).toContain('Write the failing test first');
    expect(card.textContent).toContain('Thinking DNA');
    expect(card.textContent).toContain('Kent Beck: TDD in small steps');
    const skills = [...card.querySelectorAll<HTMLButtonElement>('.hub-agent__skill')];
    expect(skills.map((s) => [s.textContent!.includes('laravel-specialist') || s.textContent!.includes('code-review') || s.textContent!.includes('pest'), s.getAttribute('aria-pressed'), s.disabled]))
      .toEqual([[true, 'true', false], [true, 'true', false], [true, 'false', true]]);
  });

  it('creates the agent with the skills left on, and passes the updated message on', async () => {
    const d = deps();
    const card = renderAgentProposal(message(proposal()), d);
    card.querySelectorAll<HTMLButtonElement>('.hub-agent__skill')[1]!.click();
    card.querySelector<HTMLButtonElement>('.hub-agent__create')!.click();
    await tick();
    expect(d.client.createAgentFromProposal).toHaveBeenCalledWith('m1', {
      agent: {
        name: 'Dax', role: 'Laravel developer and code reviewer', provider: 'codex', preferredModel: 'gpt-5.6-luna', avatarUrl: '/agents/characters/dax.webp', active: true,
        persona: { expertise: 'Laravel, Pest', toneOfVoice: 'Terse', thinkingDna: 'Kent Beck: TDD in small steps', primaryObjective: 'Ship small, tested changes', mustDo: 'Write the failing test first', mustNotDo: 'Skip a rollback' },
      },
      skills: [{ skillId: 's1', mode: 'mandatory' }],
      mcp: [{ serverName: 'github', instruction: 'Read the issue first' }],
    });
    expect(d.onChange).toHaveBeenCalledWith(expect.objectContaining({ id: 'm1' }), expect.objectContaining({ id: 'd1' }));
  });

  it('carries the effort level Cortex chose onto the chip and into the new agent', async () => {
    const d = deps();
    const card = renderAgentProposal(message(proposal({ preferredEffort: 'medium' })), d);
    expect(card.querySelector('.hub-agent__chip')!.textContent).toBe('Codex CLI · gpt-5.6-luna · Medium effort');
    card.querySelector<HTMLButtonElement>('.hub-agent__create')!.click();
    await tick();
    expect(d.client.createAgentFromProposal).toHaveBeenCalledWith('m1', expect.objectContaining({ agent: expect.objectContaining({ preferredModel: 'gpt-5.6-luna', preferredEffort: 'medium' }) }));
  });

  it('shows the MCP servers Cortex chose, which the person can leave out', async () => {
    const d = deps();
    const card = renderAgentProposal(message(proposal()), d);
    const chip = card.querySelector<HTMLButtonElement>('.hub-agent__mcp')!;
    expect(chip.textContent).toContain('github');
    expect(chip.title).toContain('Read the issue first');
    chip.click();
    card.querySelector<HTMLButtonElement>('.hub-agent__create')!.click();
    await tick();
    expect(d.client.createAgentFromProposal).toHaveBeenCalledWith('m1', expect.objectContaining({ mcp: [] }));
  });

  it('says why creating failed and lets the person try again', async () => {
    const d = deps({ createAgentFromProposal: vi.fn(async () => { throw new Error('Name taken'); }) });
    const card = renderAgentProposal(message(proposal()), d);
    const create = card.querySelector<HTMLButtonElement>('.hub-agent__create')!;
    create.click();
    await tick();
    expect(d.toast).toHaveBeenCalledWith('Name taken');
    expect(create.disabled).toBe(false);
  });

  it('dismisses the proposal', async () => {
    const d = deps();
    renderAgentProposal(message(proposal()), d).querySelector<HTMLButtonElement>('.hub-agent__dismiss')!.click();
    await tick();
    expect(d.client.dismissAgentProposal).toHaveBeenCalledWith('m1');
    expect(d.onChange).toHaveBeenCalledWith(expect.objectContaining({ agentProposal: expect.objectContaining({ dismissed: true }) }));
  });

  it('opens the editor filled in, and creates the edited agent through the proposal', async () => {
    const d = deps();
    renderAgentProposal(message(proposal()), d).querySelector<HTMLButtonElement>('.hub-agent__edit')!.click();
    const dialog = document.querySelector('dialog.agent-editor')!;
    const name = dialog.querySelector<HTMLInputElement>('input[name="name"]')!;
    expect(name.value).toBe('Dax');
    expect(dialog.querySelector<HTMLTextAreaElement>('textarea[name="mustDo"]')!.value).toBe('Write the failing test first');
    name.value = 'Daxter';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    await tick();
    expect(d.client.createAgentFromProposal).toHaveBeenCalledWith('m1', expect.objectContaining({
      agent: expect.objectContaining({ name: 'Daxter', provider: 'codex' }),
      skills: [{ skillId: 's1', mode: 'mandatory' }, { skillId: 's2', mode: 'dynamic' }],
      mcp: [{ serverName: 'github', instruction: 'Read the issue first' }],
    }));
    expect(d.client.createAgent).not.toHaveBeenCalled();
    expect(d.onChange).toHaveBeenCalled();
  });

  it('shows a created agent with a way to open it, and a dismissed one as a quiet line', () => {
    const d = deps();
    const created = renderAgentProposal(message(proposal({ agentId: 'd1' })), d);
    expect(created.querySelector('.hub-agent__create')).toBeNull();
    created.querySelector<HTMLButtonElement>('.hub-agent__open')!.click();
    expect(d.openAgent).toHaveBeenCalledWith('d1');
    const dismissed = renderAgentProposal(message(proposal({ dismissed: true })), d);
    expect(dismissed.classList.contains('is-dismissed')).toBe(true);
    expect(dismissed.querySelector('button')).toBeNull();
  });
});

describe('team-fit card: a teammate who is off in the project', () => {
  const vera = { ...leo, id: 'v1', name: 'Vera', role: 'Vue developer, frontend developer, reviewer', avatarUrl: '/agents/vera.webp', active: false } as ServerAgent;
  const activation = (over: Partial<AgentProposal> = {}) => proposal({ name: 'Vera', role: 'Vue developer, frontend developer, reviewer', gender: null, persona: {}, skills: [], mcp: [], activate: { agentId: 'v1', framework: 'Vue' }, ...over });

  it('shows the teammate and the uncovered framework, and turns it on in the project', async () => {
    const turnedOn = { ...vera, active: true };
    const d = deps({ activateAgentFromProposal: vi.fn(async () => ({ message: message(activation({ agentId: 'v1' })), agent: turnedOn })) });
    const card = renderAgentProposal(message(activation()), { ...d, team: () => [leo, vera] });
    expect(card.querySelector('.hub-agent__name')!.textContent).toBe('Vera');
    expect(card.querySelector('.hub-agent__portrait img')!.getAttribute('src')).toBe('/agents/vera.webp');
    expect(card.textContent).toContain('No active agent in this project covers Vue.');
    expect(card.querySelector('.hub-agent__edit')).toBeNull();
    expect(card.querySelector('.hub-agent__skill')).toBeNull();
    card.querySelector<HTMLButtonElement>('.hub-agent__create')!.click();
    await tick();
    expect(d.client.activateAgentFromProposal).toHaveBeenCalledWith('m1');
    expect(d.client.createAgentFromProposal).not.toHaveBeenCalled();
    expect(d.onChange).toHaveBeenCalledWith(expect.objectContaining({ id: 'm1' }), turnedOn);
  });

  it('shows a turned-on teammate with a way to open it, and dismisses like any proposal', async () => {
    const d = deps();
    const done = renderAgentProposal(message(activation({ agentId: 'v1' })), { ...d, team: () => [leo, vera] });
    expect(done.textContent).toContain('On in this project.');
    done.querySelector<HTMLButtonElement>('.hub-agent__open')!.click();
    expect(d.openAgent).toHaveBeenCalledWith('v1');
    renderAgentProposal(message(activation()), d).querySelector<HTMLButtonElement>('.hub-agent__dismiss')!.click();
    await tick();
    expect(d.client.dismissAgentProposal).toHaveBeenCalledWith('m1');
  });
});

it('displays exact structured update values rather than the current agent and applies its stored card', async () => {
  const before = { agent: { name: 'Leo', role: 'Database reviewer', provider: 'codex', preferredModel: null, preferredEffort: null, roleKinds: ['reviewer'], persona: { expertise: 'SQL' } }, skills: [], mcp: [] };
  const after = { ...before, agent: { ...before.agent, name: 'Data Steward', role: 'Database reliability', persona: { expertise: 'Integrity' } } };
  const p = proposal({ ...after.agent, structured: after, approvalHash: 'h'.repeat(64), skills: [], mcp: [], update: { agentId: leo.id, expectedHash: 'h', before, after, patch: { name: 'Data Steward', role: 'Database reliability', persona: after.agent.persona }, modelSelection: { before: 'auto', after: 'manual' } } } as any);
  const applyAgentProposal = vi.fn(async () => ({ message: message({ ...p, agentId: leo.id }), agent: { ...leo, name: 'Data Steward' } }));
  const d = deps({ applyAgentProposal });
  const card = renderAgentProposal(message(p), d);
  expect(card.querySelector('.hub-agent__name')!.textContent).toBe('Data Steward');
  expect(card.textContent).toContain('Update agent');
  expect(card.textContent).toContain('Automatic (recommended) → Specific model');
  expect(card.textContent).toContain('Database reviewer');
  expect(card.textContent).toContain('Database reliability');
  expect(card.textContent).toContain('Integrity');
  card.querySelector<HTMLButtonElement>('.hub-agent__create')!.click();
  await vi.waitFor(() => expect(applyAgentProposal).toHaveBeenCalledWith('m1', 'h'.repeat(64)));
  expect(d.client.createAgentFromProposal).not.toHaveBeenCalled();
  const done = renderAgentProposal(message({ ...p, agentId: leo.id }), d);
  expect(done.querySelector('.hub-agent__name')!.textContent).toBe('Data Steward');
  expect(done.textContent).toContain('Agent updated');
  expect(done.textContent).not.toContain('Agent created');
});

it('shows proposed null model and effort as defaults, including after apply, without using current values in the header', () => {
  const before = { agent: { name: 'Leo', role: 'Reviewer', provider: 'codex', preferredModel: 'old-model', preferredEffort: 'high', roleKinds: ['reviewer'], persona: {} }, skills: [], mcp: [] };
  const after = { ...before, agent: { ...before.agent, preferredModel: null, preferredEffort: null } };
  const p = proposal({ ...after.agent, structured: after, approvalHash: 'h'.repeat(64), skills: [], mcp: [], update: { agentId: leo.id, expectedHash: 'h', before, after, patch: { preferredModel: null, preferredEffort: null } } } as any);
  const d = { ...deps(), team: () => [{ ...leo, preferredModel: 'old-model', preferredEffort: 'high' }] };
  for (const agentId of [null, leo.id]) {
    const card = renderAgentProposal(message({ ...p, agentId }), d);
    expect(card.querySelector('.hub-agent__chip')!.textContent).toContain('CLI default model');
    expect(card.querySelector('.hub-agent__chip')!.textContent).not.toContain('old-model');
    expect(card.querySelector('.hub-agent__chip')!.textContent).not.toContain('High');
    expect(card.textContent).toContain('old-model → CLI default model');
  }
});

it.each(['create', 'update'] as const)('acknowledges the displayed %s card even when the same reply receives a replacement', async operation => {
  const selection = { agent: { name: 'Card A', role: 'Database reviewer', provider: 'codex', preferredModel: null, preferredEffort: null, roleKinds: ['reviewer'], persona: {} }, skills: [], mcp: [] };
  const a = proposal({ ...selection.agent, structured: selection, skills: [], mcp: [], approvalHash: 'a'.repeat(64), ...(operation === 'update' ? { update: { agentId: leo.id, expectedHash: 'state', before: selection, after: selection, patch: { name: 'Card A' } } } : {}) } as any);
  const b = { ...a, name: 'Card B', approvalHash: 'b'.repeat(64), structured: { ...selection, agent: { ...selection.agent, name: 'Card B' } } } as AgentProposal;
  const applyAgentProposal = vi.fn(async (_id: string, hash: string) => {
    if (hash !== (b as any).approvalHash) throw new Error('Proposal changed');
    return { message: message({ ...b, agentId: leo.id }), agent: leo };
  });
  const d = deps({ applyAgentProposal });
  const visible = message(a), cardA = renderAgentProposal(visible, d);
  (a as any).approvalHash = 'b'.repeat(64); // In-place data refresh must not alter the already displayed approval.
  visible.agentProposal = b;
  const cardB = renderAgentProposal(visible, d);
  cardA.querySelector<HTMLButtonElement>('.hub-agent__create')!.click(); await tick();
  expect(applyAgentProposal).toHaveBeenLastCalledWith('m1', 'a'.repeat(64));
  expect(d.onChange).not.toHaveBeenCalled();
  expect(d.toast).toHaveBeenCalledWith('Proposal changed');
  cardB.querySelector<HTMLButtonElement>('.hub-agent__create')!.click(); await tick();
  expect(applyAgentProposal).toHaveBeenLastCalledWith('m1', 'b'.repeat(64));
  expect(d.onChange).toHaveBeenCalledOnce();
});


it('sends the displayed acknowledgement in the owner apply HTTP request', async () => {
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ message: {}, agent: {} }), { status: 200 }));
  try {
    await new OrqestriaClient({ baseUrl: 'http://localhost:1234', token: 'owner-token' }).applyAgentProposal('reply/id', 'a'.repeat(64));
    expect(request).toHaveBeenCalledWith('http://localhost:1234/api/chat-messages/reply%2Fid/agent/apply', expect.objectContaining({ method: 'POST', body: JSON.stringify({ approvalHash: 'a'.repeat(64) }) }));
  } finally { request.mockRestore(); }
});
