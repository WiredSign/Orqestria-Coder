import { createCatalogBrowser, catalogBrowseLink } from './catalogBrowser';
import { specialistDescription, specialistExtraExpertise, specialistRole } from '../src/specialistLabels';
/**
 * A project's skills (the Project menu): only the skills on here reach the agents working on the
 * project, so they get fewer, relevant skills. Shipped defaults and the repository's own skills
 * are on until turned off; templates (PWA, Laravel …), opened from the page header, install the
 * shipped skills of a kind of project, picked in a modal; the skill library adds any other. The
 * repository is recognized (artisan, pubspec.yaml …) and the matching templates are offered.
 */
import { ApiError, type OrqestriaClient, type ProjectAgent, type ProjectSkill, type ProjectSkillTemplate, type ProviderId, type ServerAgent, type SkillInfo } from '../src/client/api';
import { m, message } from '@orqestria/i18n';
import { renderAvatar } from '../src/render/card';
import { cliMark } from './mcpClis';
import { effortLabel, modelText, PROVIDER_LABEL } from './modelPicker';
import { h, icon, normalizeText } from '../src/dom';
import { PROJECT_TEAM_PRESETS } from './projectTeamPicker';
import { openSkillImport } from './skillImport';
import { renderSkillDetail } from './skills';
import { renderProjectLeadPanel } from './projectLead';

export interface ProjectSkillsDeps {
  client: OrqestriaClient;
  projectId: string | null;
  projectName: string;
}

function pill(text: string, tone: string, iconName?: string, title?: string): HTMLElement {
  return h('span', { class: `kb-pill kb-pill--${tone}`, ...(title ? { title } : {}) }, iconName ? icon(iconName) : null, text);
}

/**
 * A template's name and description in the page's language: Orqestria's own templates are in the
 * templates catalog by id (ui-design → templates_ui_design_name); an unknown one keeps its English.
 */
export function templateName(t: Pick<ProjectSkillTemplate, 'id' | 'name'>): string {
  return message(`templates_${t.id.replace(/-/g, '_')}_name`) ?? t.name;
}

export function templateDescription(t: Pick<ProjectSkillTemplate, 'id' | 'description'>): string {
  return message(`templates_${t.id.replace(/-/g, '_')}_description`) ?? t.description;
}

function errorText(error: unknown): string {
  return error instanceof ApiError || error instanceof Error ? error.message : String(error);
}

function sourcePill(skill: ProjectSkill, templates: ProjectSkillTemplate[]): HTMLElement {
  const a = skill.activation;
  if (a.kind === 'default') return pill(m.skills_project_default(), 'indigo', 'bx-package', m.skills_project_default_hint());
  if (a.kind === 'repository') return pill(m.skills_origin_project(), 'fuchsia', 'bx-folder', m.skills_project_repository_hint());
  if (a.kind === 'template') {
    const template = templates.find((t) => t.id === a.templateId);
    return pill(template ? templateName(template) : m.skills_project_template(), 'blue', 'bx-layer', m.skills_project_template_hint());
  }
  return pill(m.skills_project_added(), 'gray', 'bx-plus', m.skills_project_added_hint());
}

function trustNote(skill: SkillInfo): HTMLElement | null {
  if (skill.usable) return null;
  if (skill.trust === 'blocked') return pill(m.skills_trust_blocked(), 'red', 'bx-block', m.skills_project_blocked_hint());
  return pill(m.skills_trust_needs_review(), 'yellow', 'bx-time-five', m.skills_project_review_hint());
}

const open = new Set<string>();

/** What the agent specializes in and is good for (ContentTrail's objective & expertise). */
function agentSummary(agent: Pick<ServerAgent, 'name' | 'role' | 'persona'>): string {
  return specialistDescription(agent).trim() || specialistRole(agent);
}

function agentExpertise(agent: Pick<ServerAgent, 'name' | 'role' | 'persona'>): string | null {
  return specialistExtraExpertise(agent);
}

function renderAgentModel(agent: Pick<ProjectAgent, 'provider' | 'preferredModel' | 'preferredEffort'>): HTMLElement | null {
  const own = agent.provider as ProviderId | undefined;
  if (!own) return null;
  const effort = agent.preferredEffort ? m.hub_effort_named({ effort: effortLabel(agent.preferredEffort) }) : null;
  const label = [modelText(own, agent.preferredModel ?? null), effort].filter(Boolean).join(' · ');
  const fullTitle = [PROVIDER_LABEL[own] ?? own, label].filter(Boolean).join(' · ');
  return h('span', { class: 'pa-card__model', title: fullTitle },
    h('span', { class: `team-card__cli team-card__cli--${own} pa-card__cli-badge`, 'aria-hidden': 'true' }, cliMark(own, 'team-card__cli-mark')),
    h('span', { class: 'pa-card__model-label' }, label));
}

async function loadProjectAgents(client: OrqestriaClient, projectId: string): Promise<ProjectAgent[]> {
  if (client.projectAgents) {
    try {
      return await client.projectAgents(projectId);
    } catch {
      // Fall back to team list if projectAgents is unavailable.
    }
  }
  const team = await (client.team?.() ?? Promise.resolve([] as ServerAgent[])).catch(() => [] as ServerAgent[]);
  return team.filter((a) => a.active !== false).map((a) => ({
    ...a,
    persona: a.persona ?? {},
    preferredModel: a.preferredModel ?? null,
    fallbackModels: a.fallbackModels ?? [],
    active: a.active ?? true,
    activeInProject: true,
  }));
}

export async function renderProjectSkillsPage(root: HTMLElement, deps: ProjectSkillsDeps): Promise<void> {
  const { client, projectId, projectName } = deps;
  if (!projectId) {
    root.replaceChildren(h('p', { class: 'page-lead' }, m.skills_project_pick_project()));
    return;
  }
  const [data, projectAgents] = await Promise.all([
    client.projectSkills(projectId),
    loadProjectAgents(client, projectId),
  ]);
  const agents: ServerAgent[] = projectAgents;
  const activeAgents = projectAgents.filter((a) => a.activeInProject);
  const inactiveAgents = projectAgents.filter((a) => !a.activeInProject);
  const rerender = () => void renderProjectSkillsPage(root, deps);
  const status = h('div', { 'aria-live': 'polite' });
  const on = data.skills.filter((s) => s.activation.on);
  const off = data.skills.filter((s) => !s.activation.on);

  const run = async (control: HTMLButtonElement | HTMLInputElement, action: () => Promise<unknown>, undo?: () => void) => {
    control.disabled = true;
    try {
      await action();
      rerender();
    } catch (error) {
      undo?.();
      status.replaceChildren(h('div', { class: 'kb-alert kb-alert--danger' }, errorText(error)));
      control.disabled = false;
    }
  };

  const addAgentBtn = h('button', {
    type: 'button',
    class: 'pa-add-button',
    'data-action': 'add-project-agent',
  },
    icon('bx-plus'),
    inactiveAgents.length ? m.skills_agents_add_available({ count: inactiveAgents.length }) : m.skills_agents_add(),
  );
  addAgentBtn.addEventListener('click', () => {
    void openProjectAgentPicker({ client, projectId, agents: projectAgents, onAdded: rerender });
  });

  const agentsGrid = activeAgents.length
    ? h('div', { class: 'pa-grid' }, ...activeAgents.map((agent) => {
      const summary = agentSummary(agent);
      const expertise = agentExpertise(agent);
      const input = h('input', {
        type: 'checkbox',
        role: 'switch',
        class: 'ps-switch',
        'aria-label': m.skills_agents_switch_label({ name: agent.name }),
      });
      input.checked = true;
      const card = h('article', { class: 'pa-card', 'data-agent-id': agent.id },
        h('div', { class: 'pa-card__top' },
          h('div', { class: 'pa-card__avatar-wrap' },
            renderAvatar(agent, agent.name, 'pa-card__avatar'),
            h('span', { class: 'pa-card__status-dot', 'aria-hidden': 'true' })),
          h('div', { class: 'pa-card__identity' },
            h('div', { class: 'pa-card__name-row' },
              h('h3', { class: 'pa-card__name' }, agent.name),
              h('label', { class: 'ps-switch-row is-on pa-card__switch', title: m.skills_agents_switch_hint() },
                h('span', { class: 'ps-switch-row__state' }, m.common_on()),
                input)),
            h('span', { class: 'pa-card__role' }, specialistRole(agent)),
            renderAgentModel(agent))),
        h('p', { class: 'pa-card__desc', title: summary }, summary),
        expertise ? h('p', { class: 'pa-card__expertise', title: expertise }, icon('bx-purchase-tag-alt'), expertise) : null);

      input.addEventListener('change', () => {
        if (input.checked) return;
        card.classList.add('is-leaving');
        void run(
          input,
          () => client.deactivateProjectAgent(projectId, agent.id),
          () => {
            card.classList.remove('is-leaving');
            input.checked = true;
          },
        );
      });
      return card;
    }))
    : h('div', { class: 'pa-empty' },
      h('span', { class: 'pa-empty__icon', 'aria-hidden': 'true' }, icon('bx-bot')),
      h('p', { class: 'pa-empty__text' }, m.skills_agents_empty()));
  // A green switch: on means the project's agents may get the skill.
  const toggle = (skill: ProjectSkill): HTMLElement => {
    const on = skill.activation.on;
    const input = h('input', { type: 'checkbox', role: 'switch', class: 'ps-switch', 'aria-label': m.skills_project_switch_label({ name: skill.name }) });
    input.checked = on;
    input.addEventListener('change', () => void run(input,
      () => (input.checked ? client.activateProjectSkills(projectId, [skill.id]) : client.deactivateProjectSkill(projectId, skill.id)),
      () => (input.checked = !input.checked)));
    return h('label', { class: `ps-switch-row${on ? ' is-on' : ''}`, title: on ? m.skills_project_on_hint() : m.skills_project_off_hint() },
      h('span', { class: 'ps-switch-row__state' }, on ? m.common_on() : m.common_off()), input);
  };
  const remove = (skill: ProjectSkill): HTMLButtonElement | null => {
    if (skill.activation.on || skill.activation.kind === 'default' || skill.activation.kind === 'repository') return null;
    const button = h('button', { type: 'button', class: 'cai-button cai-button--small ps-row__remove', title: m.skills_project_remove_hint(), 'aria-label': m.skills_project_remove_label({ name: skill.name }) }, icon('bx-trash'), m.common_remove());
    button.addEventListener('click', () => void run(button, () => client.removeProjectSkill(projectId, skill.id)));
    return button;
  };
  const list = (skills: ProjectSkill[], empty: string) => {
    const ul = h('ul', { class: 'kb-list ps-list' });
    const fill = () => {
      if (!skills.length) {
        ul.replaceChildren(h('li', { class: 'kb-row ps-empty' }, h('div', { class: 'kb-info' }, h('p', { class: 'kb-desc' }, empty))));
        return;
      }
      const items: HTMLElement[] = [];
      for (const skill of skills) {
        const isOpen = open.has(skill.id);
        const detailId = `ps-skill-detail-${skill.id}`;
        const actions = h('div', { class: 'ps-row__actions' }, remove(skill), toggle(skill));
        actions.addEventListener('click', (e) => e.stopPropagation());
        const item = h('li', { class: `kb-row ps-row${skill.activation.on ? '' : ' is-off'}${isOpen ? ' is-open' : ''}`, 'data-skill-id': skill.id },
          h('div', { class: 'kb-icon kb-icon--skill', 'aria-hidden': 'true' }, icon('bx-extension')),
          h('div', { class: 'kb-info' },
            h('p', { class: 'kb-title' }, h('button', { type: 'button', class: 'kb-link', 'aria-expanded': String(isOpen), 'aria-controls': detailId }, skill.name)),
            h('p', { class: 'kb-desc' }, skill.description || m.skills_no_description()),
            h('div', { class: 'kb-badges' }, sourcePill(skill, data.templates), trustNote(skill))),
          actions);
        item.addEventListener('click', () => {
          if (open.has(skill.id)) open.delete(skill.id);
          else open.add(skill.id);
          fill();
        });
        items.push(item);
        if (isOpen) {
          const box = renderSkillDetail({ client, skill, skills: data.skills, agents, projectId, rerender, showProjectToggle: false });
          box.id = detailId;
          items.push(box);
        }
      }
      ul.replaceChildren(...items);
    };
    fill();
    return ul;
  };

  const detected = data.templates.filter((t) => t.detected.length && t.skills.some((s) => s.skillId && !s.on));
  const banner = detected.length
    ? h('div', { class: 'ps-detected' },
      h('span', { class: 'ps-detected__icon', 'aria-hidden': 'true' }, icon('bx-bulb')),
      h('div', { class: 'ps-detected__text' },
        h('b', {}, m.skills_project_detected({ kinds: detected.map(templateName).join(` ${m.skills_project_and()} `) })),
        h('span', {}, m.skills_recognized_by_sentence({ signs: [...new Set(detected.flatMap((t) => t.detected))].slice(0, 3).join(', ') }))),
      (() => {
        const install = h('button', { type: 'button', class: 'cai-button cai-button--dark cai-button--small' }, icon('bx-download'), m.skills_project_pick_skills());
        install.addEventListener('click', () => openSkillTemplates({ client, projectId, templates: detected, onInstalled: rerender }));
        return install;
      })())
    : null;

  const onlineCatalog = catalogBrowseLink('skill');
  const addButton = h('button', { type: 'button', class: 'cai-button' }, icon('bx-library'), m.skills_add_from_library());
  addButton.addEventListener('click', () => openAddFromLibrary({ client, projectId, onAdded: rerender }));
  // The skill library's import dialog; what is imported here is turned on in this project.
  const importButton = h('button', { type: 'button', class: 'cai-button' }, icon('bx-import'), m.skills_import_title());
  importButton.addEventListener('click', () => openSkillImport(client, rerender, projectId));

  const lead = h('section', {});
  await renderProjectLeadPanel(lead, { client, projectId });
  const parts: Array<HTMLElement | null> = [
    lead.childElementCount ? lead : null,
    h('p', { class: 'page-lead' }, projectName ? m.skills_project_lead({ project: projectName }) : m.skills_project_lead_unnamed()),
    banner,
    status,
    h('div', { class: 'pa-section' },
      h('div', { class: 'pa-section__head' },
        h('h2', { class: 'ps-section__title' }, icon('bx-bot'), m.skills_agents_on_in_project(), h('span', { class: 'ps-section__count' }, String(activeAgents.length))),
        h('span', { class: 'kb-toolbar__spacer' }),
        addAgentBtn),
      h('p', { class: 'ps-section__hint' }, m.skills_agents_section_hint())),
    agentsGrid,
    h('div', { class: 'ps-section' },
      h('h2', { class: 'ps-section__title' }, m.skills_on_in_project(), h('span', { class: 'ps-section__count' }, String(on.length))),
      h('span', { class: 'kb-toolbar__spacer' }),
      onlineCatalog,
      importButton,
      addButton),
    list(on, m.skills_project_empty()),
    off.length ? h('div', { class: 'ps-section' }, h('h2', { class: 'ps-section__title' }, m.skills_project_turned_off(), h('span', { class: 'ps-section__count' }, String(off.length)))) : null,
    off.length ? list(off, '') : null,
  ];
  root.replaceChildren(...parts.filter((node): node is HTMLElement => node !== null));
}

export interface ProjectAgentPickerOptions {
  client: OrqestriaClient;
  projectId: string;
  agents?: ProjectAgent[];
  onAdded: () => void;
}

/** Edit project membership without changing the agents in other projects. */
export async function openProjectAgentPicker(options: ProjectAgentPickerOptions): Promise<HTMLDialogElement> {
  const { client, projectId } = options;
  let libraryError: unknown;
  const [all, library] = await Promise.all([
    options.agents ? Promise.resolve(options.agents) : loadProjectAgents(client, projectId),
    client.catalogLibrary ? client.catalogLibrary().catch(err => { libraryError = err; return {teams: []}; }) : Promise.resolve({teams: []}),
  ]);
  const groups = [
    ...library.teams.map(team => ({id: team.id, catalog: true, icon: 'bx-group', title: team.name, description: team.description,
      agents: all.filter(agent => team.agentIds.includes(agent.id))})),
    ...PROJECT_TEAM_PRESETS.map(preset => ({id: preset.id, catalog: false, icon: preset.icon, title: preset.title(), description: preset.description(),
      agents: all.filter(agent => preset.agentNames.some(name => name.toLowerCase() === agent.name.toLowerCase()))})),
  ];
  const inactive = all.filter((a) => !a.activeInProject);
  const active = all.filter((a) => a.activeInProject);
  const ordered = [...inactive, ...active];
  const dialog = h('dialog', { class: 'cai-dialog cai-dialog--wide ps-modal pa-modal', 'aria-labelledby': 'pa-picker-title' });
  const search = h('input', { type: 'search', placeholder: m.skills_agents_picker_search(), 'aria-label': m.skills_agents_picker_search() });
  const selectAllBtn = inactive.length > 1
    ? h('button', { type: 'button', class: 'pa-modal__select-all' }, icon('bx-check-double'), m.skills_agents_picker_select_all())
    : null;
  const list = h('div', { class: 'pa-picker-grid' });
  const error = h('p', { class: 'cai-error', role: 'alert' });
  if (libraryError) error.textContent = errorText(libraryError);
  const cancel = h('button', { type: 'button', class: 'cai-button' }, m.common_cancel());
  const submit = h('button', { type: 'submit', class: 'cai-button cai-button--dark' }, m.skills_agents_turn_on());
  const baseline = new Set(active.map(agent => agent.id));
  const chosen = new Set(baseline);
  let saving = false;
  let mode: 'simple' | 'advanced' = 'advanced';
  const toolbarWrap = h('div', { class: 'pa-modal__toolbar' },
    h('div', { class: 'kb-search ps-modal__search pa-modal__search' }, icon('bx-search'), search),
    selectAllBtn);

  const render = () => {
    const added = [...chosen].filter(id => !baseline.has(id)).length;
    const removed = [...baseline].some(id => !chosen.has(id));
    submit.textContent = removed || !added ? m.skills_agents_save_changes() : m.skills_agents_turn_on_count({ count: added });
    submit.disabled = saving || (!added && !removed);
  };

  const fillSimple = () => {
    const grid = h('div', { class: 'pt-presets-grid pa-picker-presets' });
    for (const group of groups) {
      const groupAgents = group.agents;
      const selected = groupAgents.length > 0 && groupAgents.every(agent => chosen.has(agent.id));
      const avatars = groupAgents.slice(0, 6).map((a) =>
        renderAvatar(a, `${a.name} — ${specialistRole(a)}`, 'pt-preset__ava'),
      );
      const extra = groupAgents.length > 6
        ? h('span', { class: 'pt-preset__ava-more' }, `+${groupAgents.length - 6}`)
        : null;
      const card = h('button', {
        type: 'button',
        class: `pt-preset-card${selected ? ' is-selected' : ''}`,
        role: 'checkbox',
        'aria-checked': String(selected),
        ...(group.catalog ? {'data-catalog-team-id': group.id} : {'data-preset-id': group.id}),
        disabled: !groupAgents.length,
      },
        h('div', { class: 'pt-preset-card__top' },
          h('span', { class: 'pt-preset-card__icon', 'aria-hidden': 'true' }, icon(group.icon)),
          h('div', { class: 'pt-preset-card__titles' },
            h('span', { class: 'pt-preset-card__title' }, group.title),
            h('span', { class: 'pt-preset-card__count' }, m.setup_team_group_agent_count({ count: groupAgents.length }))),
          h('span', { class: `pt-check${selected ? ' is-on' : ''}`, 'aria-hidden': 'true' }, icon('bx-check'))),
        h('p', { class: 'pt-preset-card__desc' }, group.description),
        h('div', { class: 'pt-preset-card__avatars' }, ...avatars, extra));

      card.addEventListener('click', () => {
        const ids = groupAgents.map(agent => agent.id);
        if (selected) {
          for (const id of ids) chosen.delete(id);
        } else {
          for (const id of ids) chosen.add(id);
        }
        fill();
        render();
      });
      grid.append(card);
    }
    list.replaceChildren(grid);
  };

  const fill = () => {
    toolbarWrap.hidden = mode === 'simple';
    if (mode === 'simple') {
      fillSimple();
      return;
    }
    const q = normalizeText(search.value);
    const shown = ordered.filter((a) => {
      if (!q) return true;
      const hay = normalizeText(`${a.name} ${a.role} ${a.persona?.primaryObjective ?? ''} ${a.persona?.expertise ?? ''}`);
      return hay.includes(q);
    });
    const children: HTMLElement[] = [];
    if (!shown.length) {
      children.push(h('p', { class: 'ps-modal__empty' }, m.skills_agents_picker_no_match()));
    } else {
      for (const agent of shown) {
        const alreadyOn = baseline.has(agent.id);
        const summary = agentSummary(agent);
        const expertise = agentExpertise(agent);
        const box = h('input', { type: 'checkbox', value: agent.id, 'data-agent-id': agent.id });
        box.checked = chosen.has(agent.id);
        const row = h('label', {
          class: `pa-picker-agent${box.checked ? ' is-selected' : ''}`,
          'data-picker-agent': agent.id,
        },
          box,
          renderAvatar(agent, agent.name, 'pa-picker-agent__avatar'),
          h('span', { class: 'pa-picker-agent__body' },
            h('span', { class: 'pa-picker-agent__top' },
              h('span', { class: 'pa-picker-agent__name' }, agent.name),
              h('span', { class: 'pa-picker-agent__role', title: specialistRole(agent) }, specialistRole(agent)),
              alreadyOn ? pill(m.skills_agents_picker_active_badge(), 'green', 'bx-check') : null),
            renderAgentModel(agent),
            h('span', { class: 'pa-picker-agent__desc', title: summary }, summary),
            expertise ? h('span', { class: 'pa-picker-agent__expertise', title: expertise }, expertise) : null),
          h('span', { class: 'pa-picker-agent__check', 'aria-hidden': 'true' }, icon('bx-check')));
        box.addEventListener('change', () => {
          if (box.checked) chosen.add(agent.id);
          else chosen.delete(agent.id);
          fill();
          render();
        });
        children.push(row);
      }
    }
    list.replaceChildren(...children);
  };

  selectAllBtn?.addEventListener('click', () => {
    const allChosen = inactive.every((a) => chosen.has(a.id));
    for (const a of inactive) {
      if (allChosen) chosen.delete(a.id);
      else chosen.add(a.id);
    }
    fill();
    render();
  });
  search.addEventListener('input', fill);

  const simpleTab = h('button', {
    type: 'button',
    class: 'pt-mode-btn',
    'aria-pressed': 'false',
    'data-team-mode': 'simple',
  }, icon('bx-grid-alt'), m.setup_team_mode_simple());
  const advancedTab = h('button', {
    type: 'button',
    class: 'pt-mode-btn is-active',
    'aria-pressed': 'true',
    'data-team-mode': 'advanced',
  }, icon('bx-id-card'), m.setup_team_mode_advanced());

  const syncModeTabs = () => {
    simpleTab.classList.toggle('is-active', mode === 'simple');
    simpleTab.setAttribute('aria-pressed', String(mode === 'simple'));
    advancedTab.classList.toggle('is-active', mode === 'advanced');
    advancedTab.setAttribute('aria-pressed', String(mode === 'advanced'));
  };

  simpleTab.addEventListener('click', () => {
    if (mode === 'simple') return;
    mode = 'simple';
    syncModeTabs();
    fill();
  });
  advancedTab.addEventListener('click', () => {
    if (mode === 'advanced') return;
    mode = 'advanced';
    syncModeTabs();
    fill();
  });

  const form = h('form', { method: 'dialog' },
    h('div', { class: 'pa-modal__head' },
      h('span', { class: 'pa-modal__icon', 'aria-hidden': 'true' }, icon('bx-bot')),
      h('div', { class: 'pa-modal__titles' },
        h('h2', { id: 'pa-picker-title' }, m.skills_agents_picker_title()),
        h('p', { class: 'cai-field__hint' }, m.skills_agents_picker_hint())),
      h('div', { class: 'pt-mode-switch pa-modal__modes', role: 'group', 'aria-label': m.setup_team_section_title() },
        simpleTab,
        advancedTab)),
    toolbarWrap,
    list,
    error,
    h('div', { class: 'cai-dialog__actions' }, cancel, submit));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const added = [...chosen].filter(id => !baseline.has(id));
    const removed = [...baseline].filter(id => !chosen.has(id));
    if (saving || (!added.length && !removed.length)) return;
    saving = true;
    form.inert = true;
    submit.disabled = true;
    error.textContent = '';
    let applied = false;
    try {
      for (const id of removed) {
        await client.deactivateProjectAgent(projectId, id);
        baseline.delete(id);
        applied = true;
      }
      if (added.length) {
        await client.activateProjectAgents(projectId, added);
        for (const id of added) baseline.add(id);
        applied = true;
      }
      dialog.close();
      options.onAdded();
    } catch (err) {
      error.textContent = errorText(err);
      if (applied) options.onAdded();
    } finally {
      saving = false;
      form.inert = false;
      fill();
      render();
    }
  });
  dialog.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
  cancel.addEventListener('click', () => { if (!saving) dialog.close(); });
  dialog.replaceChildren(form);
  fill();
  render();
  return openModal(dialog);
}

export interface SkillTemplatesOptions {
  client: OrqestriaClient;
  projectId: string;
  templates: ProjectSkillTemplate[];
  /** Shown above the list (a new project: "Orqestria recognized …"). */
  lead?: string;
  onInstalled: () => void;
}

function openModal(dialog: HTMLDialogElement): HTMLDialogElement {
  dialog.addEventListener('close', () => dialog.remove());
  document.body.appendChild(dialog);
  dialog.showModal();
  return dialog;
}

/** Picks the skills of one or more templates to turn on in a project. */
export function openSkillTemplates(options: SkillTemplatesOptions): HTMLDialogElement {
  const dialog = h('dialog', { class: 'cai-dialog cai-dialog--wide ps-modal' });
  mountPicker(dialog, options);
  return openModal(dialog);
}

/** The template picker in a dialog; onBack goes back to the template cards it was opened from. */
function mountPicker(dialog: HTMLDialogElement, options: SkillTemplatesOptions, onBack?: () => void): void {
  const { client, projectId, templates } = options;
  const needsFetch = (name: string) => templates.some((t) => t.skills.some((s) => s.name === name && s.url && !s.skillId));
  const single = templates.length === 1 ? templates[0]! : null;
  // As wide as the template cards it is opened from, with the skills in columns.
  dialog.classList.remove('ps-modal--gallery');
  dialog.classList.add('ps-modal--picker');
  dialog.setAttribute('aria-labelledby', 'ps-modal-title');
  const back = onBack ? h('button', { type: 'button', class: 'ps-modal__back' }, icon('bx-chevron-left'), m.skills_template_all()) : null;
  back?.addEventListener('click', onBack!);
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const cancel = h('button', { type: 'button', class: 'cai-button' }, m.common_cancel());
  const submit = h('button', { type: 'submit', class: 'cai-button cai-button--dark' }, m.skills_template_install());
  const boxes: HTMLInputElement[] = [];
  const count = () => new Set(boxes.filter((b) => b.checked && !b.disabled).map((b) => b.value)).size;
  const render = () => {
    const n = count();
    submit.textContent = n ? m.skills_turn_on_count({ count: n }) : m.skills_turn_on();
    submit.disabled = !n;
  };
  const section = (t: ProjectSkillTemplate) => h('section', { class: 'ps-modal__template' },
    single ? null : h('h3', { class: 'ps-modal__template-title' }, icon(t.icon), templateName(t)),
    t.detected.length ? h('p', { class: 'ps-modal__detected' }, icon('bx-bulb'), m.skills_recognized_by_sentence({ signs: t.detected.join(', ') })) : null,
    h('ul', { class: 'ps-modal__skills' }, ...t.skills.map((s) => {
      // A shipped skill that is missing cannot be had; a linked one is fetched when turned on.
      const available = !!s.skillId || !!s.url;
      // A stack-dependent skill is pre-checked only where the repository uses its stack.
      const used = s.detected == null || s.detected.length > 0;
      const box = h('input', { type: 'checkbox', value: s.name, 'data-skill': s.name });
      box.checked = available && !s.on && used;
      box.disabled = !available || s.on;
      if (available && !s.on) boxes.push(box);
      // The same skill in two templates is one choice.
      box.addEventListener('change', () => {
        for (const other of boxes) if (other.value === box.value) other.checked = box.checked;
        render();
      });
      const linked = s.url
        ? h('a', { class: 'ps-modal__source', href: s.url, target: '_blank', rel: 'noopener noreferrer', title: s.license ? m.skills_template_fetched_hint_license({ license: s.license }) : m.skills_template_fetched_hint() }, // i18n-ignore: rel value
          icon('bxl-github'), s.source ?? 'GitHub', s.license ? h('span', { class: 'ps-modal__license' }, s.license) : null)
        : null;
      linked?.addEventListener('click', (event) => event.stopPropagation());
      return h('li', { class: `ps-modal__skill${box.disabled ? ' is-disabled' : ''}` },
        h('label', {},
          box,
          h('span', { class: 'ps-modal__skill-body' },
            h('span', { class: 'ps-modal__skill-name' }, s.name,
              s.on ? pill(m.skills_template_already_on(), 'green', 'bx-check') : null,
              !available ? pill(m.skills_template_not_shipped(), 'gray', undefined, m.skills_template_not_shipped_hint()) : null,
              s.detected?.length ? pill(m.skills_template_used(), 'green', 'bx-check-circle', m.skills_recognized_by({ signs: s.detected.join(', ') })) : null,
              available && !s.on && !used ? pill(m.skills_template_not_used(), 'gray', undefined, m.skills_template_not_used_hint()) : null,
              linked),
            s.description ? h('span', { class: 'ps-modal__skill-desc', title: s.description }, s.description) : null)));
    })));
  const form = h('form', { method: 'dialog' },
    back,
    h('div', { class: 'ps-modal__head' },
      single ? h('span', { class: 'ps-template__icon', 'aria-hidden': 'true' }, icon(single.icon)) : null,
      h('div', {},
        h('h2', { id: 'ps-modal-title' }, single ? m.skills_template_skills_of({ name: templateName(single) }) : m.skills_template_for_project()),
        h('p', { class: 'cai-field__hint' }, options.lead ?? (single ? templateDescription(single) : m.skills_template_pick_hint())))),
    h('div', { class: 'ps-modal__body' }, ...templates.map(section)),
    error,
    h('div', { class: 'cai-dialog__actions' }, cancel, submit));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    error.textContent = '';
    submit.textContent = boxes.some((b) => b.checked && needsFetch(b.value)) ? m.skills_template_fetching() : m.skills_template_turning_on();
    try {
      const done = new Set<string>();
      const problems: string[] = [];
      for (const t of templates) {
        const names = [...new Set(boxes.filter((b) => b.checked && !done.has(b.value) && t.skills.some((s) => s.name === b.value)).map((b) => b.value))];
        if (!names.length) continue;
        const result = await client.installSkillTemplate(projectId, t.id, names);
        problems.push(...result.problems);
        for (const name of names) done.add(name);
      }
      options.onInstalled();
      if (!problems.length) {
        dialog.close();
        return;
      }
      // The rest are on; say which links could not be fetched.
      error.textContent = m.skills_template_not_turned_on({ problems: problems.join('; ') });
      for (const b of boxes) if (b.checked && !problems.some((p) => p.startsWith(`${b.value}:`))) b.disabled = true;
      render();
    } catch (err) {
      error.textContent = errorText(err);
      render();
    }
  });
  cancel.addEventListener('click', () => dialog.close());
  dialog.replaceChildren(form);
  render();
  (back ?? boxes[0] ?? submit).focus();
}

/** The templates as cards (the page header's Templates button); a card opens its skills to pick. */
export function openTemplateGallery(options: Omit<SkillTemplatesOptions, 'lead'>): HTMLDialogElement {
  const dialog = h('dialog', { class: 'cai-dialog cai-dialog--wide ps-modal' });
  let browser: ReturnType<typeof createCatalogBrowser> | null = null;
  const navigation = (online: boolean) => {
    const remote = h('button', {type: 'button', class: 'cai-button', 'aria-pressed': String(online)}, m.catalog_online());
    const local = h('button', {type: 'button', class: 'cai-button', 'aria-pressed': String(!online)}, m.catalog_local_templates());
    remote.addEventListener('click', () => {if (!online) showOnline();});
    local.addEventListener('click', () => {if (online) showCards();});
    return h('div', {class: 'catalog-gallery-switch'}, remote, local);
  };
  const closeButton = () => {
    const close = h('button', {type: 'button', class: 'cai-button'}, m.common_close());
    close.addEventListener('click', () => dialog.close());
    return h('div', {class: 'cai-dialog__actions'}, close);
  };
  const showOnline = () => {
    browser?.dispose();
    dialog.classList.remove('ps-modal--picker');
    dialog.classList.add('ps-modal--gallery');
    dialog.setAttribute('aria-labelledby', 'ps-gallery-title');
    browser = createCatalogBrowser({client: options.client, onNavigate: () => dialog.close()});
    dialog.replaceChildren(h('div', {}, h('h2', {id: 'ps-gallery-title'}, m.skills_template_gallery_title()),
      h('p', {class: 'cai-field__hint ps-gallery__hint'}, m.catalog_online_gallery_intro()), navigation(true), browser.element, closeButton()));
  };
  const showCards = () => {
    browser?.dispose(); browser = null;
    dialog.classList.remove('ps-modal--picker');
    dialog.classList.add('ps-modal--gallery');
    dialog.setAttribute('aria-labelledby', 'ps-gallery-title');
    const cards = options.templates.map((t) => {
      // Shipped skills and linked ones (fetched when turned on).
      const shipped = t.skills.filter((s) => s.skillId || s.url);
      const count = shipped.filter((s) => s.on).length;
      const card = h('button', { type: 'button', class: `ps-template${t.detected.length ? ' is-detected' : ''}${shipped.length && count === shipped.length ? ' is-installed' : ''}` },
        h('span', { class: 'ps-template__icon', 'aria-hidden': 'true' }, icon(t.icon)),
        h('span', { class: 'ps-template__body' },
          h('span', { class: 'ps-template__name' }, templateName(t), t.detected.length ? h('span', { class: 'ps-template__tag' }, m.skills_template_recognized()) : null),
          h('span', { class: 'ps-template__desc' }, templateDescription(t)),
          h('span', { class: 'ps-template__count' }, count ? m.skills_template_count_on({ on: count, total: shipped.length }) : m.skills_template_count({ count: shipped.length }))));
      card.addEventListener('click', () => mountPicker(dialog, { ...options, templates: [t] }, showCards));
      return card;
    });
    const close = h('button', { type: 'button', class: 'cai-button' }, m.common_close());
    close.addEventListener('click', () => dialog.close());
    dialog.replaceChildren(h('div', {},
      h('h2', { id: 'ps-gallery-title' }, m.skills_template_gallery_title()),
      h('p', { class: 'cai-field__hint ps-gallery__hint' }, m.skills_template_gallery_hint()),
      navigation(false),
      cards.length ? h('div', { class: 'ps-templates' }, ...cards) : h('p', { class: 'ps-modal__empty' }, m.skills_template_none()),
      h('div', { class: 'cai-dialog__actions' }, close)));
    (cards[0] ?? close).focus();
  };
  dialog.addEventListener('close', () => browser?.dispose());
  showOnline();
  return openModal(dialog);
}

/** Turns on skills from the library (discovered, imported, written here) in a project. */
export async function openAddFromLibrary(options: { client: OrqestriaClient; projectId: string; onAdded: () => void }): Promise<void> {
  const { client, projectId } = options;
  const all = (await client.skills(projectId)).filter((s) => !s.activeInProject && s.status === 'available' && s.trust !== 'blocked');
  const dialog = h('dialog', { class: 'cai-dialog cai-dialog--wide ps-modal ps-modal--library', 'aria-labelledby': 'ps-library-title' });
  const search = h('input', { type: 'search', placeholder: m.skills_filter_placeholder(), 'aria-label': m.skills_filter_placeholder() });
  const list = h('ul', { class: 'ps-modal__skills ps-modal__skills--library' });
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const cancel = h('button', { type: 'button', class: 'cai-button' }, m.common_cancel());
  const submit = h('button', { type: 'submit', class: 'cai-button cai-button--dark' }, m.skills_turn_on());
  const chosen = new Set<string>();
  const render = () => {
    submit.textContent = chosen.size ? m.skills_turn_on_count({ count: chosen.size }) : m.skills_turn_on();
    submit.disabled = !chosen.size;
  };
  const fill = () => {
    const q = normalizeText(search.value);
    const shown = all.filter((s) => !q || normalizeText(`${s.name} ${s.description}`).includes(q));
    list.replaceChildren(...(shown.length ? shown.map((s) => {
      const box = h('input', { type: 'checkbox', value: s.id });
      box.checked = chosen.has(s.id);
      box.addEventListener('change', () => {
        if (box.checked) chosen.add(s.id);
        else chosen.delete(s.id);
        render();
      });
      return h('li', { class: 'ps-modal__skill' }, h('label', {}, box,
        h('span', { class: 'ps-modal__skill-body' },
          h('span', { class: 'ps-modal__skill-name' }, s.name, s.usable ? null : pill(m.skills_trust_needs_review(), 'yellow', 'bx-time-five', m.skills_project_library_review_hint())),
          h('span', { class: 'ps-modal__skill-desc', title: s.description }, s.description || m.skills_no_description()))));
    }) : [h('li', { class: 'ps-modal__empty' }, all.length ? m.skills_project_library_no_match() : m.skills_project_library_all_on())]));
  };
  search.addEventListener('input', fill);
  const form = h('form', { method: 'dialog' },
    h('h2', { id: 'ps-library-title' }, m.skills_add_from_library()),
    h('p', { class: 'cai-field__hint' }, m.skills_project_library_hint()),
    h('div', { class: 'kb-search ps-modal__search' }, icon('bx-search'), search),
    list,
    error,
    h('div', { class: 'cai-dialog__actions' }, cancel, submit));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      await client.activateProjectSkills(projectId, [...chosen]);
      dialog.close();
      options.onAdded();
    } catch (err) {
      error.textContent = errorText(err);
      render();
    }
  });
  cancel.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  dialog.appendChild(form);
  document.body.appendChild(dialog);
  fill();
  render();
  dialog.showModal();
}
