/**
 * The card for an agent Cortex proposed in the Agent Hub: the agent as the editor's header shows it,
 * its persona and skills, and Create / Edit first / Dismiss. The skills Cortex named are matched
 * against the catalog by name; the person turns off those they do not want, and ones that are not
 * in the catalog or not trusted cannot be given. Its team-fit variant (`activate`) proposes a
 * teammate who is off in the project, for a framework no active agent covers: Turn on / Dismiss.
 */
import { m } from '@orqestria/i18n';
import type { AgentProposalSelection, AgentInput, ChatMessage, OrqestriaClient, ServerAgent, SkillInfo } from '../src/client/api';
import { h, icon } from '../src/dom';
import { renderAvatar } from '../src/render/card';
import { proposalPortrait } from './agentSuggest';
import { effortLabel, modelSelectionLabel, PROVIDER_LABEL } from './modelPicker';
import { openAgentDraft } from './team';

export interface AgentProposalDeps {
  client: OrqestriaClient;
  /** The team as the hub knows it: its names and portraits are taken. */
  team: () => ServerAgent[];
  /** The skill catalog the proposed skill names are matched against. */
  skills: () => SkillInfo[];
  /** The project of the conversation: the agent's MCP servers are given there. */
  projectId: () => string | null;
  /** The message after a create or dismiss, and the agent a create made. */
  onChange: (message: ChatMessage, agent?: ServerAgent) => void;
  openAgent: (agentId: string) => void;
  toast: (text: string) => void;
}

interface SkillChoice {
  name: string;
  mode: 'mandatory' | 'dynamic';
  /** The catalog skill it can be given as; null when there is none or it is not trusted. */
  skill: SkillInfo | null;
  label: string;
  on: boolean;
}

export function renderAgentProposal(message: ChatMessage, deps: AgentProposalDeps): HTMLElement {
  const proposal = message.agentProposal!;
  if (proposal.dismissed) return h('div', { class: 'hub-agent is-dismissed', role: 'status' }, icon('bx-user-x'), m.hub_agent_dismissed({ name: proposal.name }));

  const team = deps.team();
  // A team-fit card proposes a teammate who is already on the team: it shows that agent.
  const existingId = proposal.update?.agentId ?? proposal.activate?.agentId ?? proposal.agentId;
  const created = existingId ? team.find((a) => a.id === existingId) : undefined;
  const avatarUrl = created?.avatarUrl ?? proposalPortrait({ name: proposal.name, gender: proposal.gender, takenUrls: team.map((a) => a.avatarUrl) }, message.id);
  const header = h('div', { class: 'hub-agent__id' },
    h('div', { class: 'hub-agent__portrait' }, renderAvatar({ id: existingId ?? `proposal-${message.id}`, name: proposal.name, avatarUrl }, proposal.name)),
    h('div', { class: 'hub-agent__title' },
      h('div', { class: 'hub-agent__name-row' },
        h('strong', { class: 'hub-agent__name' }, proposal.structured ? proposal.name : created?.name ?? proposal.name),
        h('span', { class: 'hub-agent__chip' }, icon('bx-terminal'), [
          PROVIDER_LABEL[proposal.provider] ?? proposal.provider,
          proposal.preferredModel ?? m.team_cli_default_model(),
          ...(proposal.preferredEffort ? [m.hub_effort_named({ effort: effortLabel(proposal.preferredEffort) })] : []),
        ].join(' · '))),
      h('div', { class: 'hub-agent__role' }, proposal.structured ? proposal.role : created?.role ?? proposal.role)));

  if (proposal.structured) {
    const section = (label: string, value: string, before?: string) => h('div', { class: 'hub-agent__section' }, h('div', { class: 'hub-agent__label' }, label), h('p', {}, before === undefined ? value : `${before} → ${value}`)); // i18n-ignore: punctuation between translated parts
    const show = (value: string | null | undefined) => value || '—';
    const labels: Array<[keyof NonNullable<AgentInput['persona']>, () => string]> = [
      ['expertise', m.team_field_expertise], ['toneOfVoice', m.team_field_tone], ['thinkingDna', m.team_field_thinking_dna],
      ['primaryObjective', m.team_field_objective], ['successCriteria', m.team_field_success], ['mustDo', m.team_field_must_do], ['mustNotDo', m.team_field_must_not_do], ['liveVoice', m.hub_agent_voice],
    ];
    const selected = proposal.structured, before = proposal.update?.before;
    const body: HTMLElement[] = [];
    const add = (label: string, value: string, previous?: string) => { if ((!before && value) || (before && value !== previous)) body.push(section(label, show(value), previous === undefined ? undefined : show(previous))); };
    const selectionMode = proposal.update?.modelSelection;
    if (selectionMode) add(m.model_selection_label(), modelSelectionLabel(selectionMode.after ?? null), modelSelectionLabel(selectionMode.before ?? null));
    else if (!before) add(m.model_selection_label(), modelSelectionLabel(selected.agent.preferredModel ? 'manual' : null));
    add(m.team_field_name(), selected.agent.name, before?.agent.name);
    add(m.team_field_role(), selected.agent.role, before?.agent.role);
    add(m.hub_agent_provider(), PROVIDER_LABEL[selected.agent.provider], before ? PROVIDER_LABEL[before.agent.provider] : undefined);
    add(m.team_model_preferred_name(), selected.agent.preferredModel ?? m.team_cli_default_model(), before ? before.agent.preferredModel ?? m.team_cli_default_model() : undefined);
    add(m.hub_agent_effort(), selected.agent.preferredEffort ? effortLabel(selected.agent.preferredEffort) : '—', before ? before.agent.preferredEffort ? effortLabel(before.agent.preferredEffort) : '—' : undefined);
    const kinds = (value: AgentProposalSelection) => (value.agent.roleKinds ?? []).map(kind => m[`team_role_kind_${kind}`]()).join(', ');
    add(m.team_role_kinds(), kinds(selected), before ? kinds(before) : undefined);
    for (const [key, label] of labels) add(label(), selected.agent.persona?.[key] ?? '', before ? before.agent.persona?.[key] ?? '' : undefined);
    const skillText = (value: AgentProposalSelection) => value.skills.map(s => { const name = deps.skills().find(k => k.id === s.skillId)?.name ?? s.skillId; return s.mode === 'mandatory' ? m.hub_agent_skill_mandatory({ name }) : m.hub_agent_skill_dynamic({ name }); }).join(', ');
    const mcpText = (value: AgentProposalSelection) => value.mcp.map(s => `${s.serverName}: ${s.instruction}`).join(' · ');
    add(m.hub_agent_section_skills(), skillText(selected), before ? skillText(before) : undefined);
    add(m.hub_agent_section_mcp(), mcpText(selected), before ? mcpText(before) : undefined);
    const band = h('div', { class: 'hub-agent__band' }, h('span', { class: 'hub-agent__kicker' }, proposal.update ? m.hub_agent_update() : m.hub_agent_proposal_kicker()));
    if (proposal.agentId) {
      const open = h('button', { type: 'button', class: 'cai-button cai-button--small hub-agent__open' }, icon('bx-cog'), m.hub_agent_open());
      open.addEventListener('click', () => deps.openAgent(proposal.agentId!));
      return h('div', { class: 'hub-agent is-created' }, band, header, ...body, h('div', { class: 'hub-agent__done', role: 'status' }, proposal.update ? m.hub_agent_updated() : m.hub_agent_created(), open));
    }
    const apply = h('button', { type: 'button', class: 'cai-button cai-button--dark hub-agent__create' }, proposal.update ? m.hub_agent_update() : m.hub_agent_create());
    const dismiss = h('button', { type: 'button', class: 'cai-button hub-agent__dismiss' }, m.hub_agent_dismiss());
    const approvalHash = proposal.approvalHash;
    const act = async (accept: boolean) => {
      apply.disabled = dismiss.disabled = true;
      try {
        if (accept) { const result = await deps.client.applyAgentProposal(message.id, approvalHash); deps.onChange(result.message, result.agent); }
        else deps.onChange(await deps.client.dismissAgentProposal(message.id));
      } catch (error) { apply.disabled = dismiss.disabled = false; deps.toast(error instanceof Error ? error.message : String(error)); }
    };
    apply.addEventListener('click', () => void act(true));
    dismiss.addEventListener('click', () => void act(false));
    return h('div', { class: 'hub-agent' }, band, header, ...body, h('div', { class: 'hub-agent__actions' }, dismiss, apply));
  }

  if (proposal.agentId) {
    const open = h('button', { type: 'button', class: 'cai-button cai-button--small hub-agent__open' }, icon('bx-cog'), m.hub_agent_open());
    open.addEventListener('click', () => deps.openAgent(proposal.agentId!));
    return h('div', { class: 'hub-agent is-created' }, header, h('div', { class: 'hub-agent__done', role: 'status' }, icon('bxs-check-circle'), h('span', {}, proposal.activate ? m.hub_agent_activated() : m.hub_agent_created()), open));
  }

  const fail = (error: unknown) => deps.toast(error instanceof Error ? error.message : String(error));
  const dismiss = h('button', { type: 'button', class: 'cai-button hub-agent__dismiss' }, m.hub_agent_dismiss());
  dismiss.addEventListener('click', async () => {
    dismiss.disabled = true;
    try {
      deps.onChange(await deps.client.dismissAgentProposal(message.id));
    } catch (error) {
      dismiss.disabled = false;
      fail(error);
    }
  });

  if (proposal.activate) {
    const turnOn = h('button', { type: 'button', class: 'cai-button cai-button--dark hub-agent__create' }, icon('bx-power-off'), m.hub_agent_activate());
    turnOn.addEventListener('click', async () => {
      turnOn.disabled = true;
      try {
        const result = await deps.client.activateAgentFromProposal(message.id);
        deps.onChange(result.message, result.agent);
      } catch (error) {
        turnOn.disabled = false;
        fail(error);
      }
    });
    return h('div', { class: 'hub-agent' },
      h('div', { class: 'hub-agent__band' }, h('span', { class: 'hub-agent__kicker' }, icon('bx-user-check'), m.hub_agent_activation_kicker())),
      header,
      h('div', { class: 'hub-agent__section' }, h('p', {}, m.hub_agent_activation_reason({ framework: proposal.activate.framework }))),
      h('div', { class: 'hub-agent__actions' }, dismiss, turnOn));
  }

  const catalog = deps.skills();
  const choices: SkillChoice[] = proposal.skills.map((s) => {
    const found = catalog.find((c) => c.name.toLowerCase() === s.name.toLowerCase()) ?? null;
    // usable: trusted, present and unchanged since it was trusted (the runtime's own rule).
    const usable = Boolean(found?.usable);
    const label = !found ? m.hub_agent_skill_missing({ name: s.name })
      : !usable ? m.hub_agent_skill_untrusted({ name: found.name })
        : s.mode === 'mandatory' ? m.hub_agent_skill_mandatory({ name: found.name }) : found.name;
    return { name: s.name, mode: s.mode, skill: usable ? found : null, label, on: usable };
  });
  const chosen = () => choices.filter((c) => c.on && c.skill).map((c) => ({ skillId: c.skill!.id, mode: c.mode }));
  // MCP servers Cortex chose for the agent's CLI; the runtime checks them against the project's list when it creates the agent.
  const mcpChoices = (proposal.mcp ?? []).map((s) => ({ ...s, on: true }));
  const chosenMcp = () => mcpChoices.filter((s) => s.on).map((s) => ({ serverName: s.server, instruction: s.instruction }));
  const mcpButtons = mcpChoices.map((choice) => {
    const b = h('button', { type: 'button', class: 'hub-agent__mcp', 'aria-pressed': 'true', title: choice.instruction }, icon('bx-check'), icon('bx-plug'), choice.server);
    b.addEventListener('click', () => {
      choice.on = !choice.on;
      b.setAttribute('aria-pressed', String(choice.on));
      b.replaceChildren(...(choice.on ? [icon('bx-check')] : []), icon('bx-plug'), choice.server);
    });
    return b;
  });
  const skillButtons = choices.map((choice) => {
    const b = h('button', { type: 'button', class: 'hub-agent__skill', 'aria-pressed': String(choice.on), disabled: !choice.skill, title: choice.skill ? m.hub_agent_skill_toggle({ name: choice.skill.name }) : choice.label },
      choice.on ? icon('bx-check') : null, choice.label);
    b.addEventListener('click', () => {
      choice.on = !choice.on;
      b.setAttribute('aria-pressed', String(choice.on));
      b.replaceChildren(...(choice.on ? [icon('bx-check')] : []), choice.label);
    });
    return b;
  });

  const p = proposal.persona;
  const section = (title: string, ...lines: Array<string | undefined>) => {
    const text = lines.filter(Boolean);
    return text.length ? h('div', { class: 'hub-agent__section' }, h('div', { class: 'hub-agent__label' }, title), ...text.map((t) => h('p', {}, t!))) : null;
  };
  const input = (): AgentInput => ({
    name: proposal.name, role: proposal.role, ...(proposal.roleKinds?.length ? { roleKinds: proposal.roleKinds } : {}), provider: proposal.provider, preferredModel: proposal.preferredModel,
    ...(proposal.preferredEffort ? { preferredEffort: proposal.preferredEffort } : {}),
    avatarUrl, active: true, persona: proposal.persona,
  });

  const edit = h('button', { type: 'button', class: 'cai-button hub-agent__edit' }, icon('bx-edit'), m.hub_agent_edit());
  const create = h('button', { type: 'button', class: 'cai-button cai-button--dark hub-agent__create' }, icon('bx-plus'), m.hub_agent_create());
  create.addEventListener('click', async () => {
    create.disabled = true;
    try {
      const result = await deps.client.createAgentFromProposal(message.id, { agent: input(), skills: chosen(), mcp: chosenMcp() });
      deps.onChange(result.message, result.agent);
    } catch (error) {
      create.disabled = false;
      fail(error);
    }
  });
  edit.addEventListener('click', () => openAgentDraft(deps.client, input(), team, async (agent, extras) => {
    const result = await deps.client.createAgentFromProposal(message.id, { agent, skills: extras.skills, mcp: extras.mcp });
    deps.onChange(result.message, result.agent);
  }, { skills: chosen(), mcp: chosenMcp(), projectId: deps.projectId(), loadSkills: async () => deps.skills() }));

  return h('div', { class: 'hub-agent' },
    h('div', { class: 'hub-agent__band' }, h('span', { class: 'hub-agent__kicker' }, icon('bx-sparkles'), m.hub_agent_proposal_kicker())),
    header,
    section(m.hub_agent_section_persona(), [p.expertise, p.toneOfVoice].filter(Boolean).join(' · ') || undefined),
    section(m.hub_agent_section_thinking(), p.thinkingDna),
    section(m.hub_agent_section_goal(), p.primaryObjective, p.successCriteria),
    section(m.hub_agent_section_rules(), p.mustDo ? m.hub_agent_rule_always({ text: p.mustDo }) : undefined, p.mustNotDo ? m.hub_agent_rule_never({ text: p.mustNotDo }) : undefined),
    choices.length ? h('div', { class: 'hub-agent__section' }, h('div', { class: 'hub-agent__label' }, m.hub_agent_section_skills()), h('div', { class: 'hub-agent__skills' }, ...skillButtons)) : null,
    mcpButtons.length ? h('div', { class: 'hub-agent__section' }, h('div', { class: 'hub-agent__label' }, m.hub_agent_section_mcp()), h('div', { class: 'hub-agent__skills' }, ...mcpButtons)) : null,
    h('div', { class: 'hub-agent__actions' }, dismiss, edit, create));
}
