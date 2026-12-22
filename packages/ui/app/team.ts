/**
 * Global AI team page and agent editor — ported from ContentTrail resources/views/agents/_form.blade.php
 * (tabs General / Personality / Goals / Rules, preset portrait picker, a suggested name and portrait
 * for a new agent), plus the provider and model policy ContentTrail lacked (CONTENTTRAIL-AUDIT.md
 * item 6). The editor is a profile: the portrait, name, role and engine stay in its header while
 * the person types, and the agent's team card and what it is told sit beside the fields.
 */
import { m } from '@orqestria/i18n';
import { ApiError, ROLE_KINDS, type AgentInput, type Engine, type OrqestriaClient, type ProviderHealth, type ProviderModels, type RoleKind, type ServerAgent, type SkillAssignment, type SkillInfo } from '../src/client/api';
import { h, icon } from '../src/dom';
import { confirmAction } from '../src/render/confirmDialog';
import { renderAvatar } from '../src/render/card';
import { specialistDescription, specialistRole } from '../src/specialistLabels';
import { createMcpPicker, createSkillPicker, type McpChoice, type SkillChoice } from './agentExtras';
import { GALLERY, suggestAgent, type Gender, type Portrait } from './agentSuggest';
import { prepareAvatar } from './avatarUpload';
import { createEngineChain, defaultFallbackEngines } from './enginePicker';
import { cliMark } from './mcpClis';
import { createModelPicker, effortLabel, modelSelectionLabel, modelText, PROVIDER_LABEL } from './modelPicker';
import { PHASE_LABELS } from './skills';

type Provider = AgentInput['provider'];

const PROVIDERS: Provider[] = ['claude-code', 'codex', 'antigravity'];
/** Who makes each CLI's models, under its tile; company names are never translated. */
const PROVIDER_MAKER: Record<Provider, string> = { 'claude-code': 'Anthropic', codex: 'OpenAI', antigravity: 'Google' }; // i18n-ignore: company names
/** Each kind of work as the person reads it; the runtime ranks a phase's lead and the reviewers by these, never by the role's words. */
const ROLE_KIND_LABEL: Record<RoleKind, () => string> = {
  planner: m.team_role_kind_planner, manager: m.team_role_kind_manager, architect: m.team_role_kind_architect, lead: m.team_role_kind_lead,
  product: m.team_role_kind_product, analyst: m.team_role_kind_analyst, specification: m.team_role_kind_specification,
  designer: m.team_role_kind_designer, frontend: m.team_role_kind_frontend, developer: m.team_role_kind_developer,
  engineer: m.team_role_kind_engineer, coder: m.team_role_kind_coder, writer: m.team_role_kind_writer,
  documentation: m.team_role_kind_documentation, debugger: m.team_role_kind_debugger, tester: m.team_role_kind_tester,
  researcher: m.team_role_kind_researcher, reviewer: m.team_role_kind_reviewer, generalist: m.team_role_kind_generalist,
};

/** Skill names a card shows before "+N". */
const SHOWN_SKILLS = 3;

/** "Claude Code · Opus (latest) · High effort": the CLI, the model (a family by its label) and the agent's own level. */
function engineText(provider: Provider, model: string | null, effort: string | null): string {
  const parts = [PROVIDER_LABEL[provider] ?? provider, modelText(provider, model)];
  if (effort) parts.push(m.hub_effort_named({ effort: effortLabel(effort) }));
  return parts.join(' · ');
}

/** The CLIs' last probes, for the marks on a card; none when they cannot be read. */
async function cliHealth(client: OrqestriaClient): Promise<ProviderHealth[]> {
  try {
    return await client.providerHealth();
  } catch {
    return [];
  }
}

/** What a probe found wrong with a CLI, in a few words; null when nothing is known to be. */
function cliProblem(health: ProviderHealth[], provider: Provider): string | null {
  const probe = health.find((entry) => entry.provider === provider);
  if (!probe) return null;
  if (!probe.installed) return m.team_engine_not_installed();
  if (probe.auth.state === 'error') return m.task_block_engine_check_failed();
  return probe.auth.state === 'logged_out' ? m.team_engine_signed_out() : null;
}

/** A fallback CLI as it is said: "Codex CLI · GPT Astra (latest)", and what is wrong with its CLI. */
function chainEntry(engine: Pick<Engine, 'provider' | 'model'>, health: ProviderHealth[]): string {
  return [PROVIDER_LABEL[engine.provider] ?? engine.provider, modelText(engine.provider, engine.model), cliProblem(health, engine.provider)].filter(Boolean).join(' · ');
}

/**
 * A card's engines at a glance, with nothing to open: the CLIs' logos in the order the agent tries
 * them, the model beside its own, a CLI that cannot run dimmed, and, when its own cannot, the CLI it
 * runs on for now highlighted. Screen readers hear the same as one sentence. `mark` applies the
 * probes once they arrive.
 */
function engineRow(agent: ServerAgent): { element: HTMLElement; mark(health: ProviderHealth[]): void } {
  const own = agent.provider as Provider;
  const engines: Array<Pick<Engine, 'provider' | 'model'>> = [{ provider: own, model: agent.preferredModel }, ...(agent.fallbackEngines ?? [])];
  const adaptive = agent.modelSelection && agent.modelSelection !== 'manual';
  const modelLabel = adaptive ? modelSelectionLabel(agent.modelSelection) : modelText(own, agent.preferredModel);
  const effort = !adaptive && agent.preferredEffort ? m.hub_effort_named({ effort: effortLabel(agent.preferredEffort) }) : null;
  const element = h('div', { class: 'team-card__engine' });
  const mark = (health: ProviderHealth[]) => {
    const problems = engines.map((engine) => cliProblem(health, engine.provider));
    // Where it runs while its own CLI cannot: the first fallback that can.
    const now = problems[0] ? problems.findIndex((problem, i) => i > 0 && !problem) : -1;
    const logos = engines.map((engine, i) => h('span', {
      class: ['team-card__cli', `team-card__cli--${engine.provider}`, i ? 'is-fallback' : '', problems[i] ? 'is-down' : '', i === now ? 'is-now' : ''].filter(Boolean).join(' '),
      title: chainEntry(engine, health),
    }, cliMark(engine.provider, 'team-card__cli-mark')));
    const sameCli = agent.fallbackModels.map((model) => chainEntry({ provider: own, model }, health));
    const chain = [...sameCli, ...engines.slice(1).map((engine) => chainEntry(engine, health))].join(', ');
    const said = [PROVIDER_LABEL[own] ?? own, modelLabel, effort, problems[0]].filter(Boolean).join(' · ');
    element.replaceChildren(
      h('span', { class: 'visually-hidden' }, [
        chain ? m.team_card_engine_said({ engine: said, chain }) : m.team_card_engine_said_alone({ engine: said }),
        now > 0 ? m.team_card_engine_now({ cli: PROVIDER_LABEL[engines[now]!.provider] ?? engines[now]!.provider }) : null,
      ].filter(Boolean).join(' ')),
      h('span', { class: 'team-card__chain', 'aria-hidden': 'true' },
        logos[0]!,
        h('span', { class: 'team-card__model' }, [modelLabel, effort, problems[0]].filter(Boolean).join(' · ')),
        ...logos.slice(1)));
  };
  mark([]);
  return { element, mark };
}

/** A skill rule's mode as the person reads it (the value itself stays the API's). */
function modeLabel(mode: SkillAssignment['mode']): string {
  if (mode === 'mandatory') return m.team_mode_mandatory();
  if (mode === 'dynamic') return m.team_mode_dynamic();
  return m.team_mode_disabled();
}

export async function renderTeamPage(root: HTMLElement, client: OrqestriaClient): Promise<void> {
  // The probes can take a while on a cold start: the cards come first and their tooltips follow.
  const health = cliHealth(client);
  // The skill names are extra: a failing catalog must not hide the team.
  const [agents, skills] = await Promise.all([client.team(), client.skills().catch(() => [] as SkillInfo[])]);
  const refresh = () => void renderTeamPage(root, client);
  const grid = h('div', { class: 'team-grid' });
  for (const agent of agents) grid.appendChild(agentCard(client, agent, agentSkills(skills, agent.id), health, () => openEditor(client, agent, agents, refresh)));
  root.replaceChildren(
    h('p', { class: 'page-lead' }, m.team_page_lead()),
    agents.length ? grid : h('div', { class: 'team-empty' }, icon('bx-bot'), h('h3', {}, m.team_empty_title()), h('p', {}, m.team_empty_text())),
  );
}

/** The page header's "New agent" button (ContentTrail's "Add agent"): it starts with a free name and portrait. */
export async function openNewAgent(root: HTMLElement, client: OrqestriaClient): Promise<void> {
  const team = await client.team().catch(() => [] as ServerAgent[]);
  openEditor(client, null, team, () => void renderTeamPage(root, client));
}

/** An agent Cortex proposed, opened in the editor: saving hands the result to `create` instead of making a plain agent. */
interface AgentDraft {
  input: AgentInput;
  /** The skills and MCP servers it starts with: Cortex's, as the person left them on the card. */
  skills: SkillChoice[];
  mcp: McpChoice[];
  loadSkills: () => Promise<SkillInfo[]>;
  /** The project of the conversation, where its MCP servers are given. */
  projectId: string | null;
  create: (input: AgentInput, extras: { skills: SkillChoice[]; mcp: McpChoice[] }) => Promise<unknown>;
}

/** The Agent Hub's "Edit first" on a proposed agent: the editor filled in with it. */
export function openAgentDraft(
  client: OrqestriaClient,
  input: AgentInput,
  team: ServerAgent[],
  create: AgentDraft['create'],
  extras: { skills?: SkillChoice[]; mcp?: McpChoice[]; projectId?: string | null; loadSkills?: () => Promise<SkillInfo[]> } = {},
): void {
  openEditor(client, null, team, () => undefined, {
    input, create, skills: extras.skills ?? [], mcp: extras.mcp ?? [], projectId: extras.projectId ?? null, loadSkills: extras.loadSkills ?? (() => client.skills()),
  });
}

/** The project that is open (main.ts): MCP servers are given per project. */
let openProject: () => string | null = () => null;
export function setTeamProject(get: () => string | null): void {
  openProject = get;
}

/** The topbar search's "Edit" on an agent: its editor, over the AI team page. */
export async function openAgentEditor(root: HTMLElement, client: OrqestriaClient, agentId: string): Promise<void> {
  const team = await client.team();
  const agent = team.find((a) => a.id === agentId);
  if (agent) openEditor(client, agent, team, () => void renderTeamPage(root, client));
}

/** Usable skills the agent has a mandatory or dynamic rule for, mandatory first. */
export function agentSkills(skills: SkillInfo[], agentId: string): SkillInfo[] {
  const rules = (s: SkillInfo) => (s.assignments ?? []).filter((a) => a.agentId === agentId);
  const rank = (s: SkillInfo) => (rules(s).some((a) => a.mode === 'mandatory') ? 0 : 1);
  return skills
    .filter((s) => s.usable && rules(s).some((a) => a.mode !== 'disabled'))
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** ContentTrail agents/index.blade.php card: active switch, portrait with online dot, role tag, description, skills. */
function agentCard(client: OrqestriaClient, agent: ServerAgent, skills: SkillInfo[], health: Promise<ProviderHealth[]>, onEdit: () => void): HTMLElement {
  const toggle = h('input', { type: 'checkbox', role: 'switch', class: 'team-card__switch', checked: agent.active, 'aria-label': m.team_card_active_label({ name: agent.name }), title: m.team_active() });
  const portrait = h('button', { type: 'button', class: 'team-card__portrait', 'aria-label': m.team_card_configure_label({ name: agent.name }) },
    renderAvatar({ id: agent.id, name: agent.name, avatarUrl: agent.avatarUrl }, agent.name),
    h('span', { class: 'team-card__online', title: m.team_online() }));
  portrait.addEventListener('click', onEdit);
  const description = specialistDescription(agent);
  const role = specialistRole(agent);
  const engine = engineRow(agent);
  void health.then(engine.mark);
  const configure = h('button', { type: 'button', class: 'team-card__configure' }, h('span', {}, m.team_configure()), icon('bx-cog'));
  configure.addEventListener('click', onEdit);
  const error = h('p', { class: 'team-card__error', role: 'alert' });
  const card = h('article', { class: `team-card${agent.active ? '' : ' is-inactive'}` },
    toggle,
    portrait,
    h('h3', { class: 'team-card__name' }, agent.name),
    h('span', { class: 'team-card__role', title: role }, role || m.team_role_fallback()),
    description
      ? h('p', { class: 'team-card__description', title: description }, description)
      : h('p', { class: 'team-card__description is-empty' }, m.team_no_description()),
    skills.length
      ? h('ul', { class: 'team-card__skills', 'aria-label': m.team_skills() },
        ...skills.slice(0, SHOWN_SKILLS).map((s) => h('li', { class: 'team-card__skill', title: s.description || s.name }, s.name)),
        skills.length > SHOWN_SKILLS ? h('li', { class: 'team-card__skill team-card__skill--more', title: skills.slice(SHOWN_SKILLS).map((s) => s.name).join(', ') }, `+${skills.length - SHOWN_SKILLS}`) : null)
      : null,
    h('div', { class: 'team-card__meta' },
      h('span', {}, icon('bx-extension'), m.team_skill_count({ count: skills.length })),
      engine.element),
    configure,
    error,
  );
  toggle.addEventListener('change', async () => {
    const active = toggle.checked;
    card.classList.toggle('is-inactive', !active);
    toggle.disabled = true;
    error.textContent = '';
    try {
      Object.assign(agent, await client.updateAgent(agent.id, { active }));
    } catch (err) {
      toggle.checked = !active;
      card.classList.toggle('is-inactive', active);
      error.textContent = err instanceof ApiError ? err.message : String(err);
    } finally {
      toggle.disabled = false;
    }
  });
  return card;
}

/**
 * Mandatory and dynamic skills of one agent (ContentTrail's agent skills pivot, plus per-phase
 * modes). Rules apply at once; the dialog's Save button is for the other tabs. `onCount` hears how
 * many skills the agent gets after every load, for the tab's badge.
 */
function skillsTab(client: OrqestriaClient, agent: ServerAgent, onCount?: (count: number) => void): HTMLElement {
  const box = h('div', {}, h('p', { class: 'dash-muted' }, m.team_skills_loading()));
  const fill = async () => {
    const skills = await client.skills();
    onCount?.(agentSkills(skills, agent.id).length);
    const rules = skills.flatMap((s) => (s.assignments ?? []).filter((a) => a.agentId === agent.id).map((a) => ({ skill: s, rule: a })));
    const list = h('ul', { class: 'assign-list' });
    for (const { skill, rule } of rules) {
      const remove = h('button', { type: 'button', class: 'cai-button cai-button--small' }, icon('bx-trash'), m.common_remove());
      remove.addEventListener('click', async () => {
        await client.unassignSkill(rule.id);
        await fill();
      });
      list.appendChild(h('li', {},
        h('span', { class: `kb-pill kb-pill--${rule.mode === 'disabled' ? 'gray' : rule.mode === 'mandatory' ? 'indigo' : 'blue'}` }, modeLabel(rule.mode)),
        h('span', {}, ruleText(skill, rule)),
        remove));
    }
    if (!rules.length) list.appendChild(h('li', { class: 'dash-muted' }, m.team_rules_empty()));
    const skillSel = h('select', { 'aria-label': m.team_skill() }, ...skills.filter((s) => s.status === 'available' && s.trust !== 'blocked').map((s) => h('option', { value: s.id }, s.usable ? s.name : m.team_skill_needs_review({ name: s.name }))));
    const phaseSel = h('select', { 'aria-label': m.team_phase() }, h('option', { value: '' }, m.team_every_phase()), ...Object.entries(PHASE_LABELS).map(([id, l]) => h('option', { value: id }, l)));
    const modeSel = h('select', { 'aria-label': m.team_mode() }, ...(['mandatory', 'dynamic', 'disabled'] as const).map((mode) => h('option', { value: mode }, modeLabel(mode))));
    const add = h('button', { type: 'button', class: 'cai-button cai-button--small' }, icon('bx-plus'), m.common_add());
    const error = h('p', { class: 'cai-error', role: 'alert' });
    add.addEventListener('click', async () => {
      if (!skillSel.value) return;
      try {
        await client.assignSkill(skillSel.value, { agentId: agent.id, phase: phaseSel.value || null, mode: modeSel.value as SkillAssignment['mode'] });
        await fill();
      } catch (err) {
        error.textContent = err instanceof ApiError ? err.message : String(err);
      }
    });
    box.replaceChildren(
      h('p', { class: 'cai-field__hint' }, m.team_skills_hint({ name: agent.name })),
      list,
      skills.length ? h('div', { class: 'assign-form' }, modeSel, skillSel, phaseSel, add) : h('p', { class: 'dash-muted' }, m.team_skills_catalog_empty()),
      error);
  };
  void fill().catch((error: unknown) => box.replaceChildren(h('p', { class: 'cai-error' }, error instanceof Error ? error.message : String(error))));
  return box;
}

/** A rule's line: the skill, the phase it applies to, and whether an untrusted skill is left out. */
function ruleText(skill: SkillInfo, rule: SkillAssignment): string {
  const text = `${skill.name} · ${rule.phase ? PHASE_LABELS[rule.phase] ?? rule.phase : m.team_rule_every_phase()}`;
  return skill.usable ? text : m.team_rule_untrusted({ rule: text });
}

function field(label: string, control: HTMLElement, hint?: string): HTMLElement {
  return h('label', { class: 'cai-field' }, label, control, hint ? h('span', { class: 'cai-field__hint' }, hint) : null);
}

/** A titled box of fields in the editor (ContentTrail's card with an icon header and a line on what it is for). */
function section(iconName: string, title: string, description: string | null, ...children: Array<HTMLElement | null>): HTMLElement {
  return h('section', { class: 'agent-section' },
    h('h3', { class: 'agent-section__title' }, icon(iconName), title),
    description ? h('p', { class: 'agent-section__desc' }, description) : null,
    ...children);
}

/** `team` is everyone on the team, so a new agent gets a free name and a portrait nobody wears. */
function openEditor(client: OrqestriaClient, agent: ServerAgent | null, team: ServerAgent[], onSaved: () => void, draft?: AgentDraft): void {
  // A second click while the team list loads would stack a second editor on the first.
  if (document.querySelector('dialog.agent-editor[open]')) return;
  const others = team.filter((a) => a.id !== agent?.id);
  /** `current` is the suggestion on screen, left out so that "Another one" always changes it. */
  const suggest = (current?: { name: string; avatarUrl: string | null }) => suggestAgent({
    names: [...others.map((a) => a.name), ...(current ? [current.name] : [])],
    avatarUrls: [...others.map((a) => a.avatarUrl), ...(current ? [current.avatarUrl] : [])],
  });
  const start = agent || draft ? null : suggest();
  const dialog = h('dialog', { class: `cai-dialog agent-editor${agent && !agent.active ? ' is-inactive' : ''}`, 'aria-label': agent ? m.team_edit_title({ name: agent.name }) : m.team_new_agent() });
  const p = agent?.persona ?? draft?.input.persona ?? {};
  const name = h('input', { name: 'name', required: true, maxlength: 80, value: agent?.name ?? draft?.input.name ?? start?.name ?? '' });
  const role = h('input', { name: 'role', required: true, maxlength: 120, value: agent?.role ?? draft?.input.role ?? '', placeholder: m.team_role_placeholder() });
  let provider: Provider = (agent?.provider as Provider | undefined) ?? draft?.input.provider ?? 'claude-code';
  // One request per CLI for both pickers.
  const modelLists = new Map<Provider, Promise<ProviderModels>>();
  const loadModels = (cli: Provider) => {
    const list = modelLists.get(cli) ?? client.providerModels(cli);
    modelLists.set(cli, list);
    return list;
  };
  const models = createModelPicker(
    {
      provider,
      preferredModel: agent?.preferredModel ?? draft?.input.preferredModel ?? null,
      fallbackModels: agent?.fallbackModels ?? draft?.input.fallbackModels ?? [],
      preferredEffort: agent ? agent.preferredEffort ?? null : draft?.input.preferredEffort ?? null,
      modelSelection: agent ? agent.modelSelection ?? null : draft ? draft.input.modelSelection ?? null : 'auto',
    },
    { loadModels, adaptive: true, loadHealth: () => client.providerHealth() },
  );
  // A new agent starts with the fallbacks the runtime would give it, so they can be changed before saving.
  const chain = createEngineChain(
    { primary: provider, engines: agent ? agent.fallbackEngines ?? [] : draft?.input.fallbackEngines ?? defaultFallbackEngines(provider) },
    { loadModels },
  );
  const active = h('input', { type: 'checkbox', role: 'switch', class: 'agent-editor__switch', name: 'active', checked: agent?.active ?? true });
  const area = (n: string, value: string | undefined, placeholder: string) => {
    const t = h('textarea', { name: n, rows: 3, placeholder });
    t.value = value ?? '';
    return t;
  };
  const expertise = area('expertise', p.expertise, m.team_expertise_placeholder());
  // A tone is a few words (ContentTrail's one-line field); how the agent decides goes in its thinking DNA.
  const tone = h('input', { name: 'toneOfVoice', maxlength: 2000, value: p.toneOfVoice ?? '', placeholder: m.team_tone_placeholder() });
  const thinkingDna = area('thinkingDna', p.thinkingDna, m.team_thinking_dna_placeholder());
  const objective = area('primaryObjective', p.primaryObjective, m.team_objective_placeholder());
  const success = area('successCriteria', p.successCriteria, m.team_success_placeholder());
  const mustDo = area('mustDo', p.mustDo, m.team_must_do_placeholder());
  const mustNot = area('mustNotDo', p.mustNotDo, m.team_must_not_do_placeholder());
  const personaFields = { expertise, toneOfVoice: tone, thinkingDna, primaryObjective: objective, successCriteria: success, mustDo, mustNotDo: mustNot };
  const liveVoice = h('select', { name: 'liveVoice' },
    h('option', { value: '' }, m.live_poc_voice_auto()),
    h('option', { value: 'cove' }, m.live_poc_voice_cove()),
    h('option', { value: 'juniper' }, m.live_poc_voice_juniper()));
  liveVoice.value = p.liveVoice ?? '';
  const persona = () => ({ ...Object.fromEntries(Object.entries(personaFields)
    .map(([k, t]) => [k, t.value.trim()] as const).filter(([, v]) => v)),
    ...(liveVoice.value === 'cove' || liveVoice.value === 'juniper' ? { liveVoice: liveVoice.value as 'cove' | 'juniper' } : {}) });
  let avatar: string | null = agent?.avatarUrl ?? draft?.input.avatarUrl ?? start?.avatarUrl ?? null;

  // What the agent is told about itself: the server renders it, so the preview is the prompt text.
  const identityText = h('pre', {}, m.common_loading());
  const identity = h('section', { class: 'identity-preview', 'aria-label': m.team_identity_title() },
    h('h3', {}, icon('bx-show'), m.team_identity_title()),
    h('p', { class: 'cai-field__hint' }, m.team_identity_hint()),
    identityText);
  let previewTimer: ReturnType<typeof setTimeout> | undefined;
  let previewSeq = 0;
  const refreshPreview = () => {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      const seq = ++previewSeq;
      let text: string;
      try {
        text = (await client.identityPreview({ name: name.value.trim() || m.team_preview_name_fallback(), role: role.value.trim() || m.team_preview_role_fallback(), persona: persona() })).text;
      } catch (err) {
        text = m.team_preview_unavailable({ reason: err instanceof Error ? err.message : String(err) });
      }
      if (seq === previewSeq) identityText.textContent = text;
    }, 250);
  };

  // Header: portrait (the camera opens the Avatar tab), name, role, engine and the Active switch.
  const portrait = h('button', { type: 'button', class: 'agent-editor__portrait', 'aria-label': m.team_change_portrait(), title: m.team_change_portrait() });
  const headName = h('h2', { class: 'agent-editor__name' });
  const headRole = h('div', { class: 'agent-editor__role' });
  const engine = h('span', { class: 'agent-editor__chip' });
  const shuffle = agent || draft ? null : h('button', { type: 'button', class: 'cai-button cai-button--small agent-editor__shuffle', 'aria-label': m.team_shuffle_label(), title: m.team_shuffle_label() }, icon('bx-shuffle'), m.team_shuffle());
  const close = h('button', { type: 'button', class: 'agent-editor__close', 'aria-label': m.common_close() }, icon('bx-x'));

  // Side column: the team card as it will look.
  const cardAvatar = h('div', {});
  const cardName = h('div', { class: 'agent-preview-card__name' });
  const cardRole = h('span', { class: 'agent-preview-card__role' });
  const cardMeta = h('div', { class: 'agent-preview-card__meta' });
  const previewCard = h('section', { class: 'agent-preview-card', 'aria-label': m.team_side_card() },
    h('div', { class: 'agent-preview-card__label' }, icon('bx-grid-alt'), m.team_side_card()),
    cardAvatar, cardName, cardRole, cardMeta);

  // The kinds of work it covers, as structured data: what it is ranked by now (its own, or its shipped role's).
  // They are sent only when the person changed one, or a draft brought its own, so a shipped role keeps following its data.
  const kinds = new Set<RoleKind>(agent ? agent.roleKinds ?? agent.effectiveRoleKinds ?? [] : draft?.input.roleKinds ?? []);
  let kindsChanged = Boolean(draft?.input.roleKinds);
  const roleButtons = ROLE_KINDS.map((kind) => {
    const b = h('button', { type: 'button', class: 'agent-role', 'aria-pressed': String(kinds.has(kind)) }, ROLE_KIND_LABEL[kind]());
    b.addEventListener('click', () => {
      if (kinds.has(kind)) kinds.delete(kind);
      else kinds.add(kind);
      kindsChanged = true;
      b.setAttribute('aria-pressed', String(kinds.has(kind)));
    });
    return { kind, button: b };
  });

  const renderHeader = () => {
    const n = name.value.trim();
    const r = role.value.trim();
    headName.textContent = n || m.team_name_empty();
    headName.classList.toggle('is-empty', !n);
    headRole.textContent = r || m.team_role_empty();
    headRole.classList.toggle('is-empty', !r);
    const chosen = models.value();
    engine.replaceChildren(icon('bx-terminal'), chosen.modelSelection && chosen.modelSelection !== 'manual' ? `${PROVIDER_LABEL[provider]} · ${modelSelectionLabel(chosen.modelSelection)}` : engineText(provider, chosen.preferredModel, chosen.preferredEffort));
    cardName.textContent = n || m.team_name_empty();
    cardRole.textContent = r || m.team_role_fallback();
    cardMeta.textContent = PROVIDER_LABEL[provider] ?? provider;
  };

  // Avatar tab: the built-in portraits nobody else on the team wears, and an upload of one's own.
  const worn = new Set(others.map((a) => a.avatarUrl).filter((url): url is string => Boolean(url)));
  const picker = h('div', { class: 'portrait-picker', role: 'radiogroup', 'aria-label': m.team_portrait() });
  const options: Array<{ el: HTMLButtonElement; portrait: Portrait | null }> = [];
  const renderPortraits = () => {
    const ref = { id: agent?.id ?? 'new', name: name.value.trim() || '?', avatarUrl: avatar };
    portrait.replaceChildren(renderAvatar(ref, name.value.trim()), h('span', { class: 'agent-editor__dot' }), h('span', { class: 'agent-editor__cam', 'aria-hidden': 'true' }, icon('bx-camera')));
    cardAvatar.replaceChildren(renderAvatar(ref, name.value.trim()));
    for (const o of options) o.el.setAttribute('aria-checked', String((o.portrait?.url ?? null) === avatar));
  };
  const setAvatar = (url: string | null) => {
    avatar = url;
    renderPortraits();
  };
  const option = (choice: Portrait | null, label: string) => {
    const url = choice?.url ?? null;
    const b = h('button', { type: 'button', class: 'portrait-option', role: 'radio', 'aria-checked': 'false', 'aria-label': label, title: label },
      url ? h('img', { src: url, alt: '', loading: 'lazy' }) : h('span', { class: 'portrait-option__initials' }, 'Aa')); // i18n-ignore: a type sample, not a word
    b.addEventListener('click', () => setAvatar(url));
    options.push({ el: b, portrait: choice });
    return b;
  };
  // Numbered over the whole gallery, so a portrait keeps its number whoever wears the others.
  let unnamed = 0;
  const labelled = GALLERY.map((g) => ({ portrait: g, label: g.name ?? m.team_portrait_number({ number: ++unnamed }) }));
  picker.append(option(null, m.team_initials_only()), ...labelled.filter((l) => !worn.has(l.portrait.url)).map((l) => option(l.portrait, l.label)));

  const filters = ([['all', m.team_filter_all()], ['w', m.team_filter_women()], ['m', m.team_filter_men()]] as Array<['all' | Gender, string]>).map(([value, label]) => {
    const b = h('button', { type: 'button', 'aria-pressed': String(value === 'all') }, label);
    b.addEventListener('click', () => {
      for (const f of filters) f.setAttribute('aria-pressed', String(f === b));
      for (const o of options) o.el.hidden = value !== 'all' && o.portrait !== null && o.portrait.gender !== value;
    });
    return b;
  });

  const fileInput = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp' });
  const uploadTitle = h('span', {}, m.team_upload_title());
  const drop = h('label', { class: 'agent-upload' }, icon('bx-cloud-upload'), uploadTitle, h('small', {}, m.team_upload_hint()), fileInput);
  const uploadError = h('p', { class: 'cai-error', role: 'alert' });
  const upload = async (file: File) => {
    uploadError.textContent = '';
    drop.classList.add('is-busy');
    uploadTitle.textContent = m.team_upload_busy();
    try {
      setAvatar((await client.uploadAvatar(await prepareAvatar(file))).url);
    } catch (err) {
      uploadError.textContent = err instanceof Error ? err.message : String(err);
    } finally {
      drop.classList.remove('is-busy');
      uploadTitle.textContent = m.team_upload_title();
    }
  };
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) void upload(file);
  });
  drop.addEventListener('dragover', (event) => {
    event.preventDefault();
    drop.classList.add('is-dragging');
  });
  drop.addEventListener('dragleave', () => drop.classList.remove('is-dragging'));
  drop.addEventListener('drop', (event) => {
    event.preventDefault();
    drop.classList.remove('is-dragging');
    const file = event.dataTransfer?.files[0];
    if (file) void upload(file);
  });

  // General tab: the CLI as tiles; the model fields are the model picker's own.
  const cliLabel = `cli-${Math.random().toString(36).slice(2)}`;
  const tiles = PROVIDERS.map((id) => {
    const tile = h('button', { type: 'button', class: 'agent-cli__tile', role: 'radio', 'aria-checked': String(id === provider) },
      h('span', { class: `agent-cli__logo agent-cli__logo--${id}`, 'aria-hidden': 'true' }, cliMark(id, 'agent-cli__mark')),
      h('span', { class: 'agent-cli__text' }, PROVIDER_LABEL[id]!, h('small', {}, PROVIDER_MAKER[id])));
    tile.addEventListener('click', () => {
      if (provider === id) return;
      provider = id;
      tiles.forEach((t, i) => t.setAttribute('aria-checked', String(PROVIDERS[i] === id)));
      models.setProvider(id);
      chain.setPrimary(id);
      mcpPicker.setProvider(id);
      renderHeader();
    });
    return tile;
  });

  const skillCount = h('span', { class: 'agent-editor__count', hidden: true });
  // An agent that does not exist yet gets its skills when it is created; MCP servers are saved with the agent.
  const skillPicker = agent ? null : createSkillPicker(draft ? draft.loadSkills : () => client.skills(), draft?.skills ?? []);
  const mcpPicker = createMcpPicker({ client, projectId: draft ? draft.projectId : openProject(), provider, agentId: agent?.id ?? null, ...(draft ? { initial: draft.mcp } : {}) });
  const tabs: Array<{ icon: string; label: string; content: HTMLElement[]; wide?: boolean; badge?: HTMLElement }> = [
    { icon: 'bx-user-circle', label: m.team_tab_general(), content: [
      section('bx-id-card', m.team_section_identity(), m.team_section_identity_desc(),
        h('div', { class: 'agent-grid' }, field(m.team_field_name(), name), field(m.team_field_role(), role, m.team_field_role_hint())),
        h('div', { class: 'agent-roles', role: 'group', 'aria-label': m.team_role_kinds() }, ...roleButtons.map((r) => r.button))),
      section('bx-chip', m.team_section_engine(), m.team_section_engine_desc(),
        h('span', { class: 'agent-engine__label', id: cliLabel }, m.team_field_cli()),
        h('div', { class: 'agent-cli', role: 'radiogroup', 'aria-labelledby': cliLabel }, ...tiles),
        h('div', { class: 'agent-engine__models' }, models.selection, models.note, models.preferred, models.effort, models.fallback)),
      section('bx-transfer-alt', m.team_engines(), m.team_engines_hint(), chain.element),
    ] },
    { icon: 'bx-user-voice', label: m.team_tab_personality(), content: [
      section('bx-user-voice', m.team_tab_personality(), m.team_section_personality_desc(), field(m.team_field_expertise(), expertise), field(m.team_field_tone(), tone), field(m.live_poc_voice_label(), liveVoice, m.live_poc_voice_hint()),
        field(m.team_field_thinking_dna(), thinkingDna, m.team_thinking_dna_hint())),
    ] },
    { icon: 'bx-target-lock', label: m.team_tab_goals(), content: [
      section('bx-target-lock', m.team_section_goals(), m.team_section_goals_desc(), field(m.team_field_objective(), objective), field(m.team_field_success(), success)),
      section('bx-check-shield', m.team_section_rules(), m.team_section_rules_desc(), field(m.team_field_must_do(), mustDo), field(m.team_field_must_not_do(), mustNot)),
    ] },
    { icon: 'bx-image', label: m.team_tab_avatar(), wide: true, content: [
      h('div', { class: 'agent-avatar' },
        h('section', { class: 'agent-section' },
          h('div', { class: 'agent-avatar__head' },
            h('h3', { class: 'agent-section__title' }, icon('bx-images'), m.team_portraits_title()),
            h('div', { class: 'agent-filter', role: 'group', 'aria-label': m.team_filter_label() }, ...filters)),
          picker,
          h('p', { class: 'agent-avatar__note' }, m.team_portraits_note())),
        h('div', {}, drop, uploadError)),
    ] },
    agent
      ? { icon: 'bx-extension', label: m.team_skills(), wide: true, badge: skillCount, content: [
        section('bx-extension', m.team_skills(), null, skillsTab(client, agent, (count) => {
          skillCount.textContent = String(count);
          skillCount.hidden = count === 0;
        })),
      ] }
      : { icon: 'bx-extension', label: m.team_skills(), wide: true, content: [section('bx-extension', m.team_skills(), null, skillPicker!.el)] },
    { icon: 'bx-plug', label: m.team_tab_mcp(), wide: true, content: [section('bx-plug', m.team_section_mcp(), null, mcpPicker.el)] },
  ];

  const body = h('div', { class: 'agent-editor__body' });
  const main = h('div', { class: 'agent-editor__main' });
  const tabList = h('div', { class: 'cai-tabs agent-editor__tabs', role: 'tablist' });
  const tabButtons: HTMLButtonElement[] = [];
  const panels = tabs.map((t, i) => h('div', { class: 'cai-tabpanel', role: 'tabpanel', hidden: i !== 0 }, ...t.content));
  const selectTab = (index: number) => {
    tabButtons.forEach((b, j) => b.setAttribute('aria-selected', String(j === index)));
    panels.forEach((panel, j) => {
      panel.hidden = j !== index;
    });
    body.classList.toggle('is-wide', Boolean(tabs[index]!.wide));
  };
  tabs.forEach((t, i) => {
    const b = h('button', { type: 'button', class: 'cai-tab', role: 'tab', 'aria-selected': String(i === 0) }, icon(t.icon), t.label, t.badge ?? null);
    b.addEventListener('click', () => selectTab(i));
    tabButtons.push(b);
    tabList.appendChild(b);
  });
  main.append(...panels);
  body.append(main, h('aside', { class: 'agent-editor__side' }, previewCard, identity));
  portrait.addEventListener('click', () => selectTab(tabs.findIndex((t) => t.icon === 'bx-image')));

  const error = h('p', { class: 'cai-error', role: 'alert' });
  const cancel = h('button', { type: 'button', class: 'cai-button' }, m.common_cancel());
  const save = h('button', { type: 'submit', class: 'cai-button cai-button--dark' }, agent ? m.common_save() : m.team_create_agent());
  const remove = agent ? h('button', {
    type: 'button', class: 'cai-button agent-editor__delete',
    'aria-label': m.team_delete_title(), title: m.team_delete_title(),
  }, icon('bx-trash')) : null;
  remove?.addEventListener('click', () => {
    void confirmAction({
      tone: 'delete', title: m.team_delete_title(), body: m.team_delete_body({ name: agent!.name }),
      confirmLabel: m.common_delete(), busyLabel: m.common_deleting(), cancelLabel: m.common_cancel(),
      action: async () => {
        await client.deleteAgent(agent!.id);
        return { ok: true };
      },
      afterClose: () => { dialog.close(); onSaved(); },
    });
  });
  const form = h('form', { method: 'dialog', class: 'agent-editor__form' },
    h('div', { class: 'agent-editor__band' },
      agent ? null : h('span', { class: 'agent-editor__kicker' }, icon('bx-sparkles'), draft ? m.team_draft_kicker() : m.team_new_agent()),
      close),
    h('div', { class: 'agent-editor__id' },
      portrait,
      h('div', { class: 'agent-editor__title' },
        h('div', { class: 'agent-editor__name-row' }, headName, engine, shuffle),
        headRole),
      h('div', { class: 'agent-editor__header-actions' },
        h('label', { class: 'agent-editor__active' }, active, m.team_active()), remove)),
    tabList,
    body,
    h('div', { class: 'agent-editor__foot' },
      agent ? h('span', { class: 'cai-field__hint' }, m.team_footer_hint()) : null,
      error,
      h('div', { class: 'agent-editor__foot-actions' }, cancel, save)));

  name.addEventListener('input', () => {
    renderHeader();
    renderPortraits();
  });
  role.addEventListener('input', renderHeader);
  for (const input of [name, role, ...Object.values(personaFields)]) input.addEventListener('input', refreshPreview);
  for (const part of [models.selection, models.preferred, models.effort, models.fallback]) {
    part.addEventListener('change', renderHeader);
    part.addEventListener('input', renderHeader);
  }
  active.addEventListener('change', () => dialog.classList.toggle('is-inactive', !active.checked));
  shuffle?.addEventListener('click', () => {
    const next = suggest({ name: name.value.trim(), avatarUrl: avatar });
    if (!next) return;
    name.value = next.name;
    setAvatar(next.avatarUrl);
    name.dispatchEvent(new Event('input', { bubbles: true }));
  });
  close.addEventListener('click', () => dialog.close());
  cancel.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    clearTimeout(previewTimer);
    dialog.remove();
  });
  /** The agent being edited, or the one this dialog created. */
  let saved: ServerAgent | null = agent;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    error.textContent = '';
    const input: AgentInput = {
      name: name.value.trim(),
      role: role.value.trim(),
      ...(kindsChanged ? { roleKinds: ROLE_KINDS.filter((kind) => kinds.has(kind)) } : {}),
      provider,
      ...models.value(),
      fallbackEngines: chain.value(),
      active: active.checked,
      avatarUrl: avatar,
      persona: persona(),
    };
    const problem = models.problem() ?? mcpPicker.problem() ?? (!saved && !input.active && mcpPicker.value().length ? m.team_mcp_needs_active() : null);
    if (problem) {
      error.textContent = problem;
      return;
    }
    try {
      if (saved) {
        await client.updateAgent(saved.id, input);
        await mcpPicker.save(saved.id);
      } else if (draft) {
        await draft.create(input, { skills: skillPicker!.value(), mcp: mcpPicker.value() });
      } else {
        // Once created it is saved, not created again, if a skill or server fails below.
        saved = await client.createAgent(input);
        save.textContent = m.common_save();
        for (const skill of skillPicker!.value()) await client.assignSkill(skill.skillId, { agentId: saved.id, mode: skill.mode });
        await mcpPicker.save(saved.id);
      }
      dialog.close();
      onSaved();
    } catch (err) {
      error.textContent = err instanceof ApiError ? err.message : String(err);
    }
  });

  renderHeader();
  renderPortraits();
  refreshPreview();
  dialog.appendChild(form);
  document.body.appendChild(dialog);
  dialog.showModal();
}
