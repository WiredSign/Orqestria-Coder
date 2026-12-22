import { afterEach, describe, expect, it, vi } from 'vitest';
import { GALLERY } from '../app/agentSuggest';
import { agentSkills, openAgentDraft, openAgentEditor, openNewAgent, renderTeamPage, setTeamProject } from '../app/team';
import { ApiError, type AgentInput, type OrqestriaClient, type ServerAgent, type SkillAssignment, type SkillInfo } from '../src/client/api';

// The browser crops and re-encodes an uploaded picture on a canvas; the test DOM has none.
vi.mock('../app/avatarUpload', () => ({ prepareAvatar: async (file: Blob) => file }));

const tick = () => new Promise((r) => setTimeout(r, 0));

const agent = (over: Partial<ServerAgent> = {}): ServerAgent => ({
  id: 'a1', name: 'Leo', role: 'Lead developer', avatarUrl: null, provider: 'claude-code',
  persona: { expertise: 'TypeScript, Node, testing' }, preferredModel: 'sonnet', fallbackModels: ['haiku'], active: true, ...over,
});

const ASTRA = { provider: 'codex', model: 'astra', effort: 'high' } as const;
const ARGON = { provider: 'antigravity', model: 'argon', effort: 'high' } as const;

const rule = (skillId: string, agentId: string, mode: SkillAssignment['mode']): SkillAssignment =>
  ({ id: `${skillId}-${agentId}`, skillId, agentId, phase: null, projectId: null, mode });

const skill = (name: string, assignments: SkillAssignment[], over: Partial<SkillInfo> = {}): SkillInfo => ({
  id: name, name, description: `${name} rules`, source: 'manual', origin: 'manual', originPath: null, projectId: null, version: null,
  contentHash: 'h', executable: [], trust: 'trusted', status: 'available', usable: true, reviewedBy: null, reviewedAt: null, updatedAt: '',
  assignments, ...over,
});

describe('agentSkills', () => {
  it('names the usable skills the agent has a rule for, mandatory first', () => {
    const skills = [
      skill('b-dynamic', [rule('b-dynamic', 'a1', 'dynamic')]),
      skill('z-mandatory', [rule('z-mandatory', 'a1', 'mandatory')]),
      skill('disabled', [rule('disabled', 'a1', 'disabled')]),
      skill('other-agent', [rule('other-agent', 'a2', 'mandatory')]),
      skill('untrusted', [rule('untrusted', 'a1', 'mandatory')], { usable: false }),
    ];
    expect(agentSkills(skills, 'a1').map((s) => s.name)).toEqual(['z-mandatory', 'b-dynamic']);
  });
});

describe('AI team page (ContentTrail agent cards)', () => {
  it('shows the role tag, description, a few skills and the online dot', async () => {
    const skills = ['api', 'docs', 'review', 'tests'].map((n) => skill(n, [rule(n, 'a1', 'dynamic')]));
    const root = document.createElement('div');
    await renderTeamPage(root, { team: async () => [agent({ persona: { primaryObjective: 'Ships small, tested changes', expertise: 'TS' } })], skills: async () => skills } as unknown as OrqestriaClient);
    const card = root.querySelector('.team-card')!;
    expect(card.classList.contains('is-inactive')).toBe(false);
    expect(card.querySelector('.team-card__online')).not.toBeNull();
    expect(card.querySelector('.team-card__role')!.textContent).toBe('Lead developer');
    expect(card.querySelector('.team-card__description')!.textContent).toBe('Ships small, tested changes');
    expect([...card.querySelectorAll('.team-card__skill')].map((li) => li.textContent)).toEqual(['api', 'docs', 'review', '+1']);
    expect(card.querySelector('.team-card__meta')!.textContent).toContain('4 skills');
    expect((card.querySelector('.team-card__switch') as HTMLInputElement).checked).toBe(true);
  });

  it('still lists the team when the skill catalog fails', async () => {
    const root = document.createElement('div');
    await renderTeamPage(root, { team: async () => [agent({ active: false })], skills: async () => { throw new Error('down'); } } as unknown as OrqestriaClient);
    const card = root.querySelector('.team-card')!;
    expect(card.classList.contains('is-inactive')).toBe(true);
    expect(card.querySelector('.team-card__description')!.textContent).toBe('TypeScript, Node, testing');
    expect(card.querySelector('.team-card__skills')).toBeNull();
  });

  it('saves the switch, and puts it back when the save fails', async () => {
    const updateAgent = vi.fn(async (_id: string, input: { active: boolean }) => agent({ active: input.active }));
    const root = document.createElement('div');
    await renderTeamPage(root, { team: async () => [agent()], skills: async () => [], updateAgent } as unknown as OrqestriaClient);
    const card = root.querySelector('.team-card')!;
    const toggle = card.querySelector('.team-card__switch') as HTMLInputElement;

    toggle.checked = false;
    toggle.dispatchEvent(new Event('change'));
    expect(card.classList.contains('is-inactive')).toBe(true);
    await tick();
    expect(updateAgent).toHaveBeenCalledWith('a1', { active: false });
    expect(toggle.disabled).toBe(false);

    updateAgent.mockRejectedValueOnce(new ApiError(500, 'internal', 'save failed', null));
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    await tick();
    expect(toggle.checked).toBe(false);
    expect(card.classList.contains('is-inactive')).toBe(true);
    expect(card.querySelector('.team-card__error')!.textContent).toBe('save failed');
  });
});

describe('team card engine', () => {
  const leo = agent({ id: 'l1', name: 'Leo', preferredModel: 'opus', preferredEffort: 'high', fallbackModels: [], fallbackEngines: [{ ...ASTRA }, { ...ARGON }] });
  const health = (over: Record<string, { installed: boolean; auth: 'logged_in' | 'logged_out' | 'unknown' | 'error' }> = {}) => async () =>
    ['claude-code', 'codex', 'antigravity'].map((provider) => ({ provider, installed: over[provider]?.installed ?? true, auth: { state: over[provider]?.auth ?? 'logged_in', source: 'test' } }));
  const card = async (client: Record<string, unknown>, who = leo) => {
    const root = document.createElement('div');
    await renderTeamPage(root, { team: async () => [who], skills: async () => [], ...client } as unknown as OrqestriaClient);
    // The probes come after the cards.
    await tick();
    const engine = root.querySelector('.team-card__engine') as HTMLElement;
    return {
      model: engine.querySelector('.team-card__model')!.textContent,
      // Each CLI's logo, in the order the agent tries them, with its state.
      logos: [...engine.querySelectorAll('.team-card__cli')].map((logo) => logo.className.replace('team-card__cli ', '')),
      spoken: engine.querySelector('.visually-hidden')!.textContent,
      controls: engine.querySelectorAll('button, details, summary, [tabindex]').length,
    };
  };

  it('shows the whole chain at a glance: the logos in order and the model, with nothing to open', async () => {
    const { model, logos, spoken, controls } = await card({ providerHealth: health() });
    expect(model).toBe('Opus (latest) · High effort');
    expect(logos).toEqual(['team-card__cli--claude-code', 'team-card__cli--codex is-fallback', 'team-card__cli--antigravity is-fallback']);
    expect(controls).toBe(0);
    // Screen readers hear the same as one sentence.
    expect(spoken).toBe('Runs on Claude Code · Opus (latest) · High effort. Falls back to: Codex CLI · GPT Astra (latest), Antigravity · Gemini Argon (latest).');
  });

  it('dims a fallback CLI that cannot run, and says why', async () => {
    const { logos, spoken } = await card({ providerHealth: health({ antigravity: { installed: false, auth: 'unknown' }, codex: { installed: true, auth: 'logged_out' } }) });
    expect(logos).toEqual(['team-card__cli--claude-code', 'team-card__cli--codex is-fallback is-down', 'team-card__cli--antigravity is-fallback is-down']);
    expect(spoken).toBe('Runs on Claude Code · Opus (latest) · High effort. Falls back to: Codex CLI · GPT Astra (latest) · signed out, Antigravity · Gemini Argon (latest) · not installed.');
  });

  it('marks a failed auth check unavailable without claiming the fallback is signed out', async () => {
    const { logos, spoken } = await card({ providerHealth: health({ codex: { installed: true, auth: 'error' } }) });
    expect(logos[1]).toBe('team-card__cli--codex is-fallback is-down');
    expect(spoken).toContain('sign-in check failed');
    expect(spoken).not.toContain('signed out');
  });

  it('when its own CLI cannot run, says so and highlights the CLI it runs on for now', async () => {
    const { model, logos, spoken } = await card({ providerHealth: health({ 'claude-code': { installed: false, auth: 'unknown' } }) });
    expect(model).toBe('Opus (latest) · High effort · not installed');
    expect(logos).toEqual(['team-card__cli--claude-code is-down', 'team-card__cli--codex is-fallback is-now', 'team-card__cli--antigravity is-fallback']);
    expect(spoken).toBe('Runs on Claude Code · Opus (latest) · High effort · not installed. Falls back to: Codex CLI · GPT Astra (latest), Antigravity · Gemini Argon (latest). For now it runs on Codex CLI.');
  });

  it('passes over a fallback that cannot run either', async () => {
    const { logos } = await card({ providerHealth: health({ 'claude-code': { installed: false, auth: 'unknown' }, codex: { installed: false, auth: 'unknown' } }) });
    expect(logos).toEqual(['team-card__cli--claude-code is-down', 'team-card__cli--codex is-fallback is-down', 'team-card__cli--antigravity is-fallback is-now']);
  });

  it('shows the chain without states when the health cannot be read', async () => {
    const { model, logos } = await card({ providerHealth: async () => { throw new Error('down'); } });
    expect(model).toBe('Opus (latest) · High effort');
    expect(logos).toEqual(['team-card__cli--claude-code', 'team-card__cli--codex is-fallback', 'team-card__cli--antigravity is-fallback']);
  });

  it('names same-CLI fallback models first when it says the chain', async () => {
    const { logos, spoken } = await card({ providerHealth: health() }, { ...leo, fallbackModels: ['sonnet'] });
    expect(logos).toHaveLength(3);
    expect(spoken).toBe('Runs on Claude Code · Opus (latest) · High effort. Falls back to: Claude Code · Sonnet (latest), Codex CLI · GPT Astra (latest), Antigravity · Gemini Argon (latest).');
  });

  it('shows one logo for an agent without fallbacks, such as one from an older runtime', async () => {
    const { logos, spoken } = await card({ providerHealth: health() }, agent({ fallbackModels: [] }));
    expect(logos).toEqual(['team-card__cli--claude-code']);
    expect(spoken).toBe('Runs on Claude Code · Sonnet (latest).');
  });
});

describe('agent editor (profile header, tabs, side preview)', () => {
  const cleo = agent({ id: 'c1', name: 'Cleo', role: 'Technical writer and documentation', avatarUrl: '/agents/cleo.webp', provider: 'codex', preferredModel: 'gpt-5.6-luna', fallbackModels: [] });
  const editorClient = (over: Record<string, unknown> = {}) => ({
    team: async () => [cleo, agent({ id: 'l1', name: 'Leo', avatarUrl: '/agents/leo.webp' })],
    skills: async () => [],
    providerModels: async (provider: AgentInput['provider']) => ({ provider, models: provider === 'codex' ? ['gpt-5.6-luna', 'gpt-5.5'] : ['sonnet', 'haiku'], source: 'live', checkedAt: '' }),
    identityPreview: async () => ({ text: 'You are Cleo' }),
    updateAgent: vi.fn(async (_id: string, input: AgentInput) => agent(input)),
    createAgent: vi.fn(async (input: AgentInput) => agent(input)),
    uploadAvatar: vi.fn(async () => ({ url: '/avatars/abc.webp' })),
    assignSkill: vi.fn(async () => ({})),
    mcp: vi.fn(async () => ({ snapshots: {}, assignments: [] })),
    refreshMcp: vi.fn(),
    assignMcp: vi.fn(async () => ({})),
    updateMcpAssignment: vi.fn(async () => ({})),
    removeMcpAssignment: vi.fn(async () => ({ removed: true })),
    ...over,
  }) as unknown as OrqestriaClient & Record<'updateAgent' | 'createAgent' | 'uploadAvatar' | 'assignSkill' | 'mcp' | 'assignMcp' | 'updateMcpAssignment' | 'removeMcpAssignment', ReturnType<typeof vi.fn>>;
  const editor = () => document.querySelector('dialog.agent-editor') as HTMLDialogElement;
  const q = <T extends Element = HTMLElement>(selector: string) => editor().querySelector(selector) as T;
  const tab = (label: string) => [...editor().querySelectorAll<HTMLButtonElement>('.cai-tab')].find((t) => t.textContent!.includes(label))!;
  const type = (input: HTMLInputElement, value: string) => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const submit = async () => {
    q<HTMLFormElement>('form').dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
  };

  afterEach(() => document.querySelectorAll('dialog').forEach((d) => d.remove()));

  it('cancels deletion without changing the agent', async () => {
    const deleteAgent = vi.fn();
    await openAgentEditor(document.createElement('div'), editorClient({ deleteAgent }), 'c1');
    q<HTMLButtonElement>('.agent-editor__delete').click();
    (document.querySelector('.dc-btn-cancel') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(deleteAgent).not.toHaveBeenCalled();
    expect(editor()).not.toBeNull();
    expect(document.querySelector('.delete-confirm-overlay')).toBeNull();
  });

  it('requires confirmation before deleting and keeps errors in the modal', async () => {
    const deleteAgent = vi.fn().mockRejectedValueOnce(new Error('Cannot delete')).mockResolvedValue({ removed: true });
    await openAgentEditor(document.createElement('div'), editorClient({ deleteAgent }), 'c1');
    const trash = q<HTMLButtonElement>('.agent-editor__delete');
    expect(trash).not.toBeNull();
    trash.click();
    expect(deleteAgent).not.toHaveBeenCalled();
    const modal = document.querySelector('dialog.delete-confirm-overlay')!;
    expect(modal.textContent).toContain('Cleo');
    (modal.querySelector('.dc-btn-delete') as HTMLButtonElement).click();
    await tick();
    expect(modal.querySelector('[role="alert"]')!.textContent).toBe('Cannot delete');
    expect(editor()).not.toBeNull();
    (modal.querySelector('.dc-btn-delete') as HTMLButtonElement).click();
    await tick();
    expect(deleteAgent).toHaveBeenLastCalledWith('c1');
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(editor()).toBeNull();
  });

  it('defaults new agents to automatic selection and keeps existing agents on their saved configuration', async () => {
    const client = editorClient();
    await openNewAgent(document.createElement('div'), client);
    expect(q<HTMLSelectElement>('select[aria-label="Model selection"]').value).toBe('auto');
    q<HTMLInputElement>('input[name="role"]').value = 'Developer';
    await submit();
    expect(client.createAgent).toHaveBeenCalledWith(expect.objectContaining({ modelSelection: 'auto' }));
    await openAgentEditor(document.createElement('div'), client, 'c1');
    expect(q<HTMLSelectElement>('select[aria-label="Model selection"]').value).toBe('');
    await submit();
    expect(client.updateAgent).toHaveBeenCalledWith('c1', expect.objectContaining({ modelSelection: null, preferredModel: 'gpt-5.6-luna' }));
  });

  it("shows the agent's portrait, name, role and engine in the header, and follows the typing", async () => {
    await openAgentEditor(document.createElement('div'), editorClient(), 'c1');
    expect(q('.agent-editor__portrait img').getAttribute('src')).toBe('/agents/cleo.webp');
    expect(q('.agent-editor__name').textContent).toBe('Cleo');
    expect(q('.agent-editor__role').textContent).toBe('Technical writer and documentation');
    expect(q('.agent-editor__chip').textContent).toContain('Codex CLI · gpt-5.6-luna');

    type(q<HTMLInputElement>('input[name="name"]'), 'Cleo B');
    type(q<HTMLInputElement>('input[name="role"]'), 'Docs lead');
    expect(q('.agent-editor__name').textContent).toBe('Cleo B');
    expect(q('.agent-editor__role').textContent).toBe('Docs lead');
    expect(q('.agent-preview-card__name').textContent).toBe('Cleo B');
  });

  it('greys the header when Active is switched off, and saves it', async () => {
    const client = editorClient();
    await openAgentEditor(document.createElement('div'), client, 'c1');
    const active = q<HTMLInputElement>('.agent-editor__switch');
    active.checked = false;
    active.dispatchEvent(new Event('change', { bubbles: true }));
    expect(editor().classList.contains('is-inactive')).toBe(true);
    await submit();
    expect(client.updateAgent).toHaveBeenCalledWith('c1', expect.objectContaining({ active: false, name: 'Cleo', provider: 'codex', avatarUrl: '/agents/cleo.webp' }));
  });

  it('picks the CLI from tiles and keeps the preferred model and fallback fields', async () => {
    const client = editorClient();
    await openAgentEditor(document.createElement('div'), client, 'c1');
    const tiles = [...editor().querySelectorAll<HTMLButtonElement>('.agent-cli__tile')];
    expect(tiles.map((t) => t.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false']);
    expect(tiles.map((t) => t.querySelector('.agent-cli__logo svg path')?.getAttribute('d'))).toEqual([
      expect.stringMatching(/^m4\.7144 /),
      expect.stringMatching(/^M8\.086\.457/),
      expect.stringMatching(/^M21\.751 /),
    ]);
    expect(editor().textContent).toContain('Preferred model');
    expect(editor().textContent).toContain('Fallback models');
    tiles[0]!.click();
    expect(tiles.map((t) => t.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
    expect(q('.agent-editor__chip').textContent).toContain('Claude Code');
    await submit();
    expect(client.updateAgent).toHaveBeenCalledWith('c1', expect.objectContaining({ provider: 'claude-code' }));
  });

  it("sets the agent's effort beside its preferred model, shows it, and keeps it for an Antigravity family", async () => {
    const opus = agent({ id: 'l1', name: 'Leo', avatarUrl: '/agents/leo.webp', preferredModel: 'claude-opus-5-5', fallbackModels: [], preferredEffort: null });
    const client = editorClient({
      team: async () => [cleo, opus],
      providerModels: async (provider: AgentInput['provider']) => (provider === 'claude-code'
        ? { provider, models: ['claude-opus-5-5', 'claude-haiku-4-5'], options: [{ id: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: null }, { id: 'claude-haiku-4-5', label: 'Haiku 4.5', efforts: ['low', 'medium'], defaultEffort: null }], source: 'live', checkedAt: '' }
        : provider === 'antigravity'
          ? { provider, models: ['gemini-4-argon-low', 'gemini-4-argon-high'], options: [{ id: 'gemini-4-argon', label: 'Gemini 4 Argon', efforts: ['low', 'high'], defaultEffort: 'low' }], families: ['argon'], source: 'live', checkedAt: '' }
          : { provider, models: ['gpt-5.6-luna'], source: 'live', checkedAt: '' }),
    });
    await openAgentEditor(document.createElement('div'), client, 'l1');
    await tick();
    const effort = q<HTMLSelectElement>('select[aria-label="Effort"]');
    expect([...effort.options].map((o) => o.value)).toEqual(['', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(effort.value).toBe('');
    effort.value = 'high';
    effort.dispatchEvent(new Event('change', { bubbles: true }));
    expect(q('.agent-editor__chip').textContent).toBe('Claude Code · claude-opus-5-5 · High effort');
    await submit();
    expect(client.updateAgent).toHaveBeenCalledWith('l1', expect.objectContaining({ provider: 'claude-code', preferredModel: 'claude-opus-5-5', preferredEffort: 'high' }));

    await openAgentEditor(document.createElement('div'), client, 'l1');
    await tick();
    const tiles = [...editor().querySelectorAll<HTMLButtonElement>('.agent-cli__tile')];
    tiles[2]!.click();
    // Antigravity's latest default family replaces the Claude model, and offers its own levels.
    expect(q('.model-effort').hidden).toBe(false);
    await submit();
    expect(client.updateAgent).toHaveBeenLastCalledWith('l1', expect.objectContaining({ provider: 'antigravity', preferredModel: 'argon', preferredEffort: null }));

    await openAgentEditor(document.createElement('div'), client, 'l1');
    await tick();
    [...editor().querySelectorAll<HTMLButtonElement>('.agent-cli__tile')][2]!.click();
    const preferred = q<HTMLSelectElement>('select[aria-label="Preferred model"]');
    preferred.value = 'argon';
    preferred.dispatchEvent(new Event('change', { bubbles: true }));
    expect(q('.model-effort').hidden).toBe(false);
    const level = q<HTMLSelectElement>('select[aria-label="Effort"]');
    level.value = 'high';
    level.dispatchEvent(new Event('change', { bubbles: true }));
    expect(q('.agent-editor__chip').textContent).toBe('Antigravity · Gemini Argon (latest) · High effort');
    await submit();
    expect(client.updateAgent).toHaveBeenLastCalledWith('l1', expect.objectContaining({ provider: 'antigravity', preferredModel: 'argon', preferredEffort: 'high' }));
  });

  it('shows an agent\'s own effort on its team card', async () => {
    const root = document.createElement('div');
    await renderTeamPage(root, { team: async () => [agent({ preferredModel: 'claude-opus-5-5', preferredEffort: 'high' })], skills: async () => [] } as unknown as OrqestriaClient);
    expect(root.querySelector('.team-card__meta')!.textContent).toContain('Claude Code · claude-opus-5-5 · High effort');
  });

  // The kinds of work are a field of their own: the role's words stay as the person wrote them.
  it('picks the kinds of work the phase assignment reads, apart from the role text', async () => {
    const client = editorClient({ team: async () => [{ ...cleo, roleKinds: null, effectiveRoleKinds: ['writer', 'analyst'] }] });
    await openAgentEditor(document.createElement('div'), client, 'c1');
    const kind = (label: string) => [...editor().querySelectorAll<HTMLButtonElement>('.agent-role')].find((b) => b.textContent === label)!;
    expect(kind('Writer').getAttribute('aria-pressed')).toBe('true');
    expect(kind('Reviewer').getAttribute('aria-pressed')).toBe('false');
    kind('Reviewer').click();
    kind('Writer').click();
    expect(kind('Reviewer').getAttribute('aria-pressed')).toBe('true');
    expect(q<HTMLInputElement>('input[name="role"]').value).toBe('Technical writer and documentation');
    await submit();
    expect(client.updateAgent).toHaveBeenLastCalledWith('c1', expect.objectContaining({ roleKinds: ['analyst', 'reviewer'] }));
  });

  it('leaves the kinds alone when the person did not touch them, so a shipped role keeps its own', async () => {
    const client = editorClient({ team: async () => [{ ...cleo, roleKinds: null, effectiveRoleKinds: ['writer'] }] });
    await openAgentEditor(document.createElement('div'), client, 'c1');
    await submit();
    expect(client.updateAgent.mock.lastCall![1]).not.toHaveProperty('roleKinds');
  });

  it('starts a new agent with a free name and a portrait nobody wears, and suggests another on request', async () => {
    const client = editorClient();
    await openNewAgent(document.createElement('div'), client);
    const name = q<HTMLInputElement>('input[name="name"]');
    const first = { name: name.value, src: q('.agent-editor__portrait img').getAttribute('src') };
    expect(first.name).not.toBe('');
    expect(['cleo', 'leo']).not.toContain(first.name.toLowerCase());
    expect(GALLERY.map((p) => p.url)).toContain(first.src);
    expect(['/agents/cleo.webp', '/agents/leo.webp']).not.toContain(first.src);

    const seen = new Set([`${first.name}|${first.src}`]);
    for (let i = 0; i < 6; i++) {
      q<HTMLButtonElement>('.agent-editor__shuffle').click();
      seen.add(`${name.value}|${q('.agent-editor__portrait img').getAttribute('src')}`);
    }
    expect(seen.size).toBeGreaterThan(1);
    expect(q('.agent-editor__name').textContent).toBe(name.value);
  });

  it('chooses a built-in portrait in the Avatar tab, filtered by women and men', async () => {
    await openAgentEditor(document.createElement('div'), editorClient(), 'c1');
    tab('Avatar').click();
    expect(q('.agent-editor__body').classList.contains('is-wide')).toBe(true);
    const visible = () => [...editor().querySelectorAll<HTMLButtonElement>('.portrait-option')].filter((o) => !o.hidden);
    const all = visible().length;
    [...editor().querySelectorAll<HTMLButtonElement>('.agent-filter button')].find((b) => b.textContent === 'Women')!.click();
    expect(visible().length).toBeLessThan(all);
    expect(visible().every((o) => !o.querySelector('img') || GALLERY.find((p) => p.url === o.querySelector('img')!.getAttribute('src'))?.gender === 'w')).toBe(true);
    // Leo wears his portrait, so Cleo is not offered it; her own stays, chosen.
    expect(editor().querySelector('.portrait-option img[src="/agents/leo.webp"]')).toBeNull();
    expect(editor().querySelector('.portrait-option img[src="/agents/cleo.webp"]')!.closest('button')!.getAttribute('aria-checked')).toBe('true');
    expect(editor().querySelectorAll('.portrait-option').length).toBe(GALLERY.length + 1 - 1);
    const zoe = editor().querySelector<HTMLButtonElement>('.portrait-option img[src="/agents/zoe.webp"]')!.closest('button')!;
    zoe.click();
    expect(q('.agent-editor__portrait img').getAttribute('src')).toBe('/agents/zoe.webp');
    tab('General').click();
    expect(q('.agent-editor__body').classList.contains('is-wide')).toBe(false);
  });

  it('uploads a picture of its own and uses the URL the runtime returns', async () => {
    const client = editorClient();
    await openAgentEditor(document.createElement('div'), client, 'c1');
    const input = q<HTMLInputElement>('.agent-upload input[type="file"]');
    const file = new File(['picture'], 'me.png', { type: 'image/png' });
    Object.defineProperty(input, 'files', { value: [file] });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    await tick();
    expect(client.uploadAvatar).toHaveBeenCalledWith(file);
    expect(q('.agent-editor__portrait img').getAttribute('src')).toBe('/avatars/abc.webp');
    await submit();
    expect(client.updateAgent).toHaveBeenCalledWith('c1', expect.objectContaining({ avatarUrl: '/avatars/abc.webp' }));
  });

  it("says why an upload failed and keeps the portrait it had", async () => {
    const client = editorClient({ uploadAvatar: vi.fn(async () => { throw new ApiError(400, 'validation_error', 'Not a picture', null); }) });
    await openAgentEditor(document.createElement('div'), client, 'c1');
    const input = q<HTMLInputElement>('.agent-upload input[type="file"]');
    Object.defineProperty(input, 'files', { value: [new File(['x'], 'x.gif', { type: 'image/gif' })] });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    await tick();
    expect(q('.agent-avatar .cai-error').textContent).toBe('Not a picture');
    expect(q('.agent-editor__portrait img').getAttribute('src')).toBe('/agents/cleo.webp');
  });

  it('suggests a different name and portrait each time Another one is clicked', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      await openNewAgent(document.createElement('div'), editorClient());
      const read = () => `${q<HTMLInputElement>('input[name="name"]').value}|${q('.agent-editor__portrait img').getAttribute('src')}`;
      const before = read();
      q<HTMLButtonElement>('.agent-editor__shuffle').click();
      const after = read();
      expect(after.split('|')[0]).not.toBe(before.split('|')[0]);
      expect(after.split('|')[1]).not.toBe(before.split('|')[1]);
    } finally {
      random.mockRestore();
    }
  });

  it('opens one editor when New agent is clicked twice while the team loads', async () => {
    const client = editorClient();
    await Promise.all([openNewAgent(document.createElement('div'), client), openNewAgent(document.createElement('div'), client)]);
    expect(document.querySelectorAll('dialog.agent-editor').length).toBe(1);
  });

  it("opens a proposal pre-filled and hands what the person saves to the proposal, not to a plain create", async () => {
    const client = editorClient();
    const create = vi.fn(async () => undefined);
    const draft: AgentInput = { name: 'Dax', role: 'Laravel developer', provider: 'codex', preferredModel: 'gpt-5.5', avatarUrl: '/agents/characters/dax.webp', persona: { expertise: 'Laravel' } };
    openAgentDraft(client, draft, [cleo], create);
    expect(q<HTMLInputElement>('input[name="name"]').value).toBe('Dax');
    expect(q<HTMLInputElement>('input[name="role"]').value).toBe('Laravel developer');
    expect(q('.agent-editor__portrait img').getAttribute('src')).toBe('/agents/characters/dax.webp');
    expect([...editor().querySelectorAll('.agent-cli__tile')].map((t) => t.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false']);
    expect(q<HTMLTextAreaElement>('textarea[name="expertise"]').value).toBe('Laravel');
    expect(editor().querySelector('.agent-editor__shuffle')).toBeNull();
    type(q<HTMLInputElement>('input[name="name"]'), 'Daxter');
    await submit();
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Daxter', role: 'Laravel developer', provider: 'codex', avatarUrl: '/agents/characters/dax.webp', persona: { expertise: 'Laravel' } }),
      { skills: [], mcp: [] },
    );
    expect(client.createAgent).not.toHaveBeenCalled();
    expect(document.querySelector('dialog.agent-editor')).toBeNull();
  });

  it('saves the live voice preference independently from writing tone', async () => {
    const client = editorClient();
    await openAgentEditor(document.createElement('div'), client, 'c1');
    tab('Personality').click();
    const voice = q<HTMLSelectElement>('select[name="liveVoice"]');
    expect(voice).not.toBeNull();
    voice.value = 'cove';
    await submit();
    expect(client.updateAgent).toHaveBeenCalledWith('c1', expect.objectContaining({ persona: expect.objectContaining({ liveVoice: 'cove' }) }));
  });
  it('restores a saved voice and clears it when automatic is selected', async () => {
    const client = editorClient({ team: async () => [{ ...cleo, persona: { liveVoice: 'juniper' } }] });
    await openAgentEditor(document.createElement('div'), client, 'c1');
    tab('Personality').click();
    const voice = q<HTMLSelectElement>('select[name="liveVoice"]');
    expect(voice.value).toBe('juniper');
    voice.value = '';
    await submit();
    expect(client.updateAgent.mock.calls[0]![1].persona).not.toHaveProperty('liveVoice');
  });
  it('asks how the agent thinks next to a one-line tone, and saves both', async () => {
    const client = editorClient();
    await openAgentEditor(document.createElement('div'), client, 'c1');
    tab('Personality').click();
    const tone = q<HTMLInputElement>('[name="toneOfVoice"]');
    const dna = q<HTMLTextAreaElement>('textarea[name="thinkingDna"]');
    expect(tone.tagName).toBe('INPUT');
    expect(editor().textContent).toContain('Thinking DNA');
    tone.value = 'Plain and short';
    dna.value = 'Diataxis: one kind of doc per page';
    await submit();
    expect(client.updateAgent).toHaveBeenCalledWith('c1', expect.objectContaining({ persona: expect.objectContaining({ toneOfVoice: 'Plain and short', thinkingDna: 'Diataxis: one kind of doc per page' }) }));
  });

  const usable = (id: string, name: string) => ({ id, name, description: '', usable: true, status: 'available', trust: 'trusted', assignments: [] });
  const server = (name: string, status = 'on') => ({ name, kind: 'own', transport: 'stdio', host: null, status, inProject: 'all' });
  const snapshot = (provider: string, servers: unknown[]) => ({ provider, cli: 'ok', checkedAt: '2026-10-19T00:00:00Z', servers, error: null });

  it('gives a new agent skills before it exists, and assigns them once it is created', async () => {
    const client = editorClient({ skills: async () => [usable('s1', 'release-notes'), usable('s2', 'code-review')], createAgent: vi.fn(async (input: AgentInput) => agent({ ...input, id: 'n1' })) });
    await openNewAgent(document.createElement('div'), client);
    tab('Skills').click();
    await tick();
    const pick = q<HTMLSelectElement>('.agent-skills__add select[name="skill"]');
    pick.value = 's2';
    q<HTMLSelectElement>('.agent-skills__add select[name="mode"]').value = 'mandatory';
    q<HTMLButtonElement>('.agent-skills__add button').click();
    expect([...editor().querySelectorAll('.agent-skills__row')].map((r) => r.textContent)).toEqual([expect.stringContaining('code-review')]);
    q<HTMLInputElement>('input[name="role"]').value = 'Reviewer';
    await submit();
    await tick();
    expect(client.createAgent).toHaveBeenCalled();
    expect(client.assignSkill).toHaveBeenCalledWith('s2', { agentId: 'n1', mode: 'mandatory' });
  });

  it("lists the project's MCP servers of the agent's CLI, and assigns the ticked ones with what they are for", async () => {
    setTeamProject(() => 'p1');
    const client = editorClient({ mcp: vi.fn(async () => ({ snapshots: { codex: snapshot('codex', [server('github'), server('sleepy', 'off')]), 'claude-code': snapshot('claude-code', []) }, assignments: [] })) });
    await openAgentEditor(document.createElement('div'), client, 'c1');
    tab('MCP').click();
    await tick();
    const row = (name: string) => [...editor().querySelectorAll<HTMLElement>('.agent-mcp__row')].find((r) => r.textContent!.includes(name))!;
    expect(row('sleepy').querySelector<HTMLInputElement>('input[type="checkbox"]')!.disabled).toBe(true);
    const tick1 = row('github').querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    tick1.checked = true;
    tick1.dispatchEvent(new Event('change', { bubbles: true }));
    await submit();
    expect(client.updateAgent).not.toHaveBeenCalled();
    expect(q('.agent-editor__foot .cai-error').textContent).toContain('github');

    const instruction = row('github').querySelector<HTMLTextAreaElement>('textarea')!;
    instruction.value = 'Read the issue and its pull request first';
    instruction.dispatchEvent(new Event('input', { bubbles: true }));
    await submit();
    await tick();
    expect(client.assignMcp).toHaveBeenCalledWith('p1', { provider: 'codex', serverName: 'github', agentId: 'c1', instruction: 'Read the issue and its pull request first' });
    setTeamProject(() => null);
  });

  it('changes and removes the servers an agent has when it is saved', async () => {
    setTeamProject(() => 'p1');
    const assignments = [
      { id: 'as1', projectId: 'p1', provider: 'codex', serverName: 'github', agentId: 'c1', instruction: 'old' },
      { id: 'as2', projectId: 'p1', provider: 'codex', serverName: 'sentry', agentId: 'c1', instruction: 'errors' },
    ];
    const client = editorClient({ mcp: vi.fn(async () => ({ snapshots: { codex: snapshot('codex', [server('github'), server('sentry')]) }, assignments })) });
    await openAgentEditor(document.createElement('div'), client, 'c1');
    tab('MCP').click();
    await tick();
    const rows = [...editor().querySelectorAll<HTMLElement>('.agent-mcp__row')];
    const github = rows.find((r) => r.textContent!.includes('github'))!;
    expect(github.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(true);
    github.querySelector<HTMLTextAreaElement>('textarea')!.value = 'new';
    github.querySelector<HTMLTextAreaElement>('textarea')!.dispatchEvent(new Event('input', { bubbles: true }));
    const sentry = rows.find((r) => r.textContent!.includes('sentry'))!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    sentry.checked = false;
    sentry.dispatchEvent(new Event('change', { bubbles: true }));
    await submit();
    await tick();
    expect(client.updateMcpAssignment).toHaveBeenCalledWith('p1', 'as1', 'new');
    expect(client.removeMcpAssignment).toHaveBeenCalledWith('p1', 'as2');
    expect(client.assignMcp).not.toHaveBeenCalled();
    setTeamProject(() => null);
  });

  it('says MCP servers are given per project when none is open', async () => {
    setTeamProject(() => null);
    await openAgentEditor(document.createElement('div'), editorClient(), 'c1');
    tab('MCP').click();
    await tick();
    expect(q('.agent-mcp').textContent).toContain('project');
  });

  const chainRows = () => [...editor().querySelectorAll<HTMLElement>('.engine-chain__row')];
  const rowCli = (li: HTMLElement) => li.querySelector<HTMLSelectElement>('select[aria-label="CLI"]')!.selectedOptions[0]!.textContent;

  it('fills a new agent\'s fallback CLIs with the runtime\'s defaults, and saves what is shown', async () => {
    const client = editorClient();
    await openNewAgent(document.createElement('div'), client);
    expect(chainRows().map(rowCli)).toEqual(['Codex CLI', 'Antigravity']);
    expect(chainRows().map((li) => li.querySelector<HTMLSelectElement>('select[aria-label="Model"]')!.selectedOptions[0]!.textContent)).toEqual(['GPT Astra (latest)', 'Gemini Argon (latest)']);
    await submit();
    expect(client.createAgent).toHaveBeenCalledWith(expect.objectContaining({ provider: 'claude-code', fallbackEngines: [ASTRA, ARGON] }));
  });

  it('saves a new agent\'s chain after the person removed a row', async () => {
    const client = editorClient();
    await openNewAgent(document.createElement('div'), client);
    q<HTMLButtonElement>('button[aria-label="Remove Antigravity"]').click();
    await submit();
    expect(client.createAgent).toHaveBeenCalledWith(expect.objectContaining({ fallbackEngines: [ASTRA] }));
  });

  it('shows an agent\'s own fallback CLIs and saves a changed chain', async () => {
    const leo = agent({ id: 'l1', name: 'Leo', avatarUrl: '/agents/leo.webp', fallbackModels: [], fallbackEngines: [{ ...ARGON }, { ...ASTRA }] });
    const client = editorClient({ team: async () => [cleo, leo] });
    await openAgentEditor(document.createElement('div'), client, 'l1');
    expect(chainRows().map(rowCli)).toEqual(['Antigravity', 'Codex CLI']);
    q<HTMLButtonElement>('button[aria-label="Move Codex CLI earlier"]').click();
    await submit();
    expect(client.updateAgent).toHaveBeenCalledWith('l1', expect.objectContaining({ fallbackEngines: [ASTRA, ARGON] }));
  });

  it('shows no fallback CLIs for an agent from an older runtime, and adds one on request', async () => {
    const client = editorClient();
    await openAgentEditor(document.createElement('div'), client, 'c1');
    expect(chainRows()).toHaveLength(0);
    q<HTMLButtonElement>('button.engine-chain__add').click();
    expect(chainRows().map(rowCli)).toEqual(['Claude Code']);
    await submit();
    expect(client.updateAgent).toHaveBeenCalledWith('c1', expect.objectContaining({ fallbackEngines: [{ provider: 'claude-code', model: 'opus', effort: 'high' }] }));
  });

  it('adds no fallback CLI on the agent\'s own CLI, also after the CLI changes', async () => {
    await openNewAgent(document.createElement('div'), editorClient());
    const add = q<HTMLButtonElement>('button.engine-chain__add');
    expect(add.disabled).toBe(true);
    q<HTMLButtonElement>('button[aria-label="Remove Antigravity"]').click();
    [...editor().querySelectorAll<HTMLButtonElement>('.agent-cli__tile')][2]!.click();
    // Antigravity is the agent's CLI now: only Claude Code is left to add.
    add.click();
    expect(chainRows().map(rowCli)).toEqual(['Codex CLI', 'Claude Code']);
  });

  const tile = (index: number) => [...editor().querySelectorAll<HTMLButtonElement>('.agent-cli__tile')][index]!;

  it('gives a new agent the new CLI\'s default fallbacks when its CLI tile changes before the chain is touched', async () => {
    const client = editorClient();
    await openNewAgent(document.createElement('div'), client);
    tile(1).click();
    expect(chainRows().map(rowCli)).toEqual(['Claude Code', 'Antigravity']);
    await submit();
    expect(client.createAgent).toHaveBeenCalledWith(expect.objectContaining({ provider: 'codex', fallbackEngines: [{ provider: 'claude-code', model: 'opus', effort: 'high' }, ARGON] }));
  });

  it('does the same for an existing agent whose chain is still its CLI\'s default', async () => {
    const leo = agent({ id: 'l1', name: 'Leo', avatarUrl: '/agents/leo.webp', fallbackModels: [], fallbackEngines: [{ ...ASTRA }, { ...ARGON }] });
    const client = editorClient({ team: async () => [cleo, leo] });
    await openAgentEditor(document.createElement('div'), client, 'l1');
    tile(1).click();
    await submit();
    expect(client.updateAgent).toHaveBeenCalledWith('l1', expect.objectContaining({ provider: 'codex', fallbackEngines: [{ provider: 'claude-code', model: 'opus', effort: 'high' }, ARGON] }));
  });

  it('keeps a chain the person edited when the CLI tile changes', async () => {
    const client = editorClient();
    await openNewAgent(document.createElement('div'), client);
    q<HTMLButtonElement>('button[aria-label="Remove Antigravity"]').click();
    tile(1).click();
    expect(chainRows().map(rowCli)).toEqual(['Codex CLI']);
    await submit();
    expect(client.createAgent).toHaveBeenCalledWith(expect.objectContaining({ provider: 'codex', fallbackEngines: [ASTRA] }));
  });

  it('fills a proposed agent\'s fallback CLIs too, and hands them to the proposal', async () => {
    const client = editorClient();
    const create = vi.fn(async () => undefined);
    openAgentDraft(client, { name: 'Dax', role: 'Laravel developer', provider: 'codex', preferredModel: 'astra', persona: {} }, [cleo], create);
    expect(chainRows().map(rowCli)).toEqual(['Claude Code', 'Antigravity']);
    await submit();
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ fallbackEngines: [{ provider: 'claude-code', model: 'opus', effort: 'high' }, ARGON] }), expect.anything());
  });

  it('shows a family as its label in the header, and the Antigravity effort', async () => {
    const dax = agent({ id: 'd1', name: 'Dax', provider: 'antigravity', preferredModel: 'argon', preferredEffort: 'high', fallbackModels: [] });
    await openAgentEditor(document.createElement('div'), editorClient({ team: async () => [dax] }), 'd1');
    expect(q('.agent-editor__chip').textContent).toBe('Antigravity · Gemini Argon (latest) · High effort');
  });

  it('opens the Avatar tab from the camera on the portrait', async () => {
    await openAgentEditor(document.createElement('div'), editorClient(), 'c1');
    q<HTMLButtonElement>('.agent-editor__portrait').click();
    expect(tab('Avatar').getAttribute('aria-selected')).toBe('true');
  });
});
