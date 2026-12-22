import { formatPackageVersion } from '../src/packageVersion';
import { catalogBrowseLink } from './catalogBrowser';
/**
 * The skill library (MASTER-PRD "Skills"; CONTENTTRAIL-AUDIT.md item 15) in the ContentTrail KB
 * list style: shipped, discovered and manual skills with origin, version, trust and the executable
 * files they ship; trust review; mandatory / dynamic / disabled modes by agent, phase and project.
 * Which skills a project's agents get is chosen per project (projectSkills.ts).
 */
import { ApiError, type OrqestriaClient, type ServerAgent, type SkillAssignment, type SkillInfo, type SkillSources } from '../src/client/api';
import { m } from '@orqestria/i18n';
import { h, icon, normalizeText } from '../src/dom';
import { timeAgo } from './dashboard';
import { openSkillEditor } from './skillEditor';
import { openSkillImport } from './skillImport';

/** Phase names by id, in the current language (each read when used). */
export const PHASE_LABELS: Record<string, string> = {
  get chat() { return m.skills_phase_chat(); },
  get planning() { return m.skills_phase_planning(); },
  get specification() { return m.skills_phase_specification(); },
  get design() { return m.skills_phase_design(); },
  get implementation_plan() { return m.skills_phase_implementation_plan(); },
  get implementation() { return m.skills_phase_implementation(); },
  get documentation() { return m.skills_phase_documentation(); },
  get diagnosis() { return m.skills_phase_diagnosis(); },
  get fix_plan() { return m.skills_phase_fix_plan(); },
  get fix() { return m.skills_phase_fix(); },
  get investigation() { return m.skills_phase_investigation(); },
  get decision() { return m.skills_phase_decision(); },
  get knowledge_review() { return m.skills_phase_knowledge_review(); },
  get knowledge_update() { return m.skills_phase_knowledge_update(); },
};

// CLI names and the shared folder are the same in every language.
const ORIGIN: Record<string, { label: () => string; tone: string }> = {
  builtin: { label: () => m.skills_origin_builtin(), tone: 'indigo' },
  remote: { label: () => m.skills_origin_remote(), tone: 'blue' },
  'claude-code': { label: () => 'Claude Code', tone: 'indigo' },
  codex: { label: () => 'Codex', tone: 'green' },
  shared: { label: () => '~/.agents', tone: 'gray' },
  antigravity: { label: () => 'Antigravity', tone: 'blue' },
  configured: { label: () => m.skills_origin_configured(), tone: 'gray' },
  project: { label: () => m.skills_origin_project(), tone: 'fuchsia' },
  manual: { label: () => m.skills_origin_manual(), tone: 'indigo' },
  import: { label: () => m.skills_origin_import(), tone: 'gray' },
  learned: { label: () => m.skills_origin_learned(), tone: 'fuchsia' },
};

const originLabel = (origin: string): string => ORIGIN[origin]?.label?.() ?? origin;

function modeLabel(mode: SkillAssignment['mode']): string {
  return mode === 'mandatory' ? m.skills_mode_mandatory() : mode === 'dynamic' ? m.skills_mode_dynamic() : m.skills_mode_disabled();
}

export interface SkillsPageDeps {
  client: OrqestriaClient;
  projectId: string | null;
}

const view: { filter: string; query: string; open: Set<string>; reveal: { id: string; edit: boolean } | null } = { filter: 'all', query: '', open: new Set<string>(), reveal: null };

/** The topbar search: the next render shows this skill opened and in view, or opens its editor. */
export function revealSkill(skillId: string, edit = false): void {
  Object.assign(view, { filter: 'all', query: '', reveal: { id: skillId, edit } });
  view.open.add(skillId);
}

function pill(text: string, tone: string, iconName?: string, title?: string): HTMLElement {
  return h('span', { class: `kb-pill kb-pill--${tone}`, ...(title ? { title } : {}) }, iconName ? icon(iconName) : null, text);
}

function trustPill(skill: SkillInfo): HTMLElement {
  if (skill.status === 'missing') return pill(m.skills_trust_missing(), 'gray', 'bx-unlink', m.skills_trust_missing_hint());
  if (skill.trust === 'blocked') return pill(m.skills_trust_blocked(), 'red', 'bx-block');
  if (skill.usable) return pill(m.skills_trust_trusted(), 'green', 'bx-check-shield');
  return pill(m.skills_trust_needs_review(), 'yellow', 'bx-time-five', m.skills_trust_untrusted_hint());
}

export function scopeText(a: SkillAssignment, agents: ServerAgent[], projectId: string | null): string {
  const agent = a.agentId ? agents.find((x) => x.id === a.agentId)?.name ?? m.skills_scope_some_agent() : m.skills_scope_every_agent();
  const phase = a.phase ? PHASE_LABELS[a.phase] ?? a.phase : m.skills_scope_every_phase();
  const project = a.projectId ? (a.projectId === projectId ? m.skills_scope_this_project() : m.skills_scope_other_project()) : m.skills_scope_every_project();
  return m.skills_scope({ mode: modeLabel(a.mode), agent, phase, project });
}

export interface SkillDetailDeps {
  client: OrqestriaClient;
  skill: SkillInfo;
  skills?: SkillInfo[];
  agents: ServerAgent[];
  projectId: string | null;
  rerender: () => void;
  /** Shown in the skill library; omitted on the project skills page where the row itself has the switch. */
  showProjectToggle?: boolean;
}

export function renderSkillDetail(deps: SkillDetailDeps): HTMLElement {
  const { client, skill, skills = [], agents, projectId, rerender, showProjectToggle = true } = deps;
  const box = h('li', { class: 'skill-detail' });
  const dl = h('dl', {},
    ...(skill.version ? [h('dt', {}, m.skills_library_version()), h('dd', {}, skill.version)] : []),
    h('dt', {}, m.skills_library_file()), h('dd', {}, skill.originPath ? h('code', {}, skill.originPath) : m.skills_library_stored()),
    h('dt', {}, m.skills_library_hash()), h('dd', {}, h('code', {}, skill.contentHash.slice(0, 16))),
    h('dt', {}, m.skills_library_reviewed()), h('dd', {}, ...(skill.reviewedBy ? [`${skill.reviewedBy}, `, timeAgo(skill.reviewedAt!)] : [m.skills_library_not_reviewed()])),
    skill.executable.length ? h('dt', {}, m.skills_library_executables_label()) : null,
    skill.executable.length ? h('dd', {}, skill.executable.join(', ')) : null,
    skill.duplicates?.length ? h('dt', {}, m.skills_library_similar()) : null,
    skill.duplicates?.length ? h('dd', {}, skill.duplicates.map((id) => skills.find((s) => s.id === id)?.name ?? id.slice(0, 8)).join(', ')) : null);
  const body = h('div', { class: 'kb-doc__text kb-doc__text--code', style: 'max-height:260px' }, m.common_loading());
  void client.skill?.(skill.id)?.then((full) => {
    body.textContent = full.body;
  });
  const act = (label: string, iconName: string, run: () => Promise<unknown>, dark = false) => {
    const b = h('button', { type: 'button', class: `cai-button cai-button--small${dark ? ' cai-button--dark' : ''}` }, icon(iconName), label);
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      b.disabled = true;
      try {
        await run();
        rerender();
      } catch (error) {
        alert(error instanceof ApiError ? error.message : String(error));
        b.disabled = false;
      }
    });
    return b;
  };
  const trustActions = h('div', { class: 'kb-actions' });
  const editButton = h('button', { type: 'button', class: 'cai-button cai-button--small cai-button--dark' }, icon('bx-edit-alt'), m.common_edit());
  editButton.addEventListener('click', async (e) => {
    e.stopPropagation();
    const full = await client.skill(skill.id);
    openSkillEditor({ client, agents, skill: { ...skill, ...full }, onSaved: rerender });
  });
  trustActions.appendChild(editButton);
  if (showProjectToggle && projectId && skill.status === 'available') {
    trustActions.appendChild(skill.activeInProject
      ? act(m.skills_library_turn_off_here(), 'bx-x', () => client.deactivateProjectSkill(projectId, skill.id))
      : act(m.skills_library_turn_on_here(), 'bx-power-off', () => client.activateProjectSkills(projectId, [skill.id]), true));
  }
  if (skill.projectId && (skill.origin === 'learned' || skill.origin === 'manual')) {
    const promoteBtn = act(m.skills_promote_to_team(), 'bx-share-alt', () => client.promoteProjectSkill(skill.projectId!, skill.id));
    promoteBtn.title = m.skills_promote_to_team_hint();
    trustActions.appendChild(promoteBtn);
  }
  if (skill.status === 'available' && !skill.usable && skill.trust !== 'blocked') {
    trustActions.appendChild(act(m.skills_library_trust(), 'bx-check-shield', async () => {
      if (skill.executable.length && !confirm(m.skills_library_trust_confirm({ name: skill.name, files: skill.executable.join('\n') }))) return;
      await client.setSkillTrust(skill.id, 'trusted', skill.executable.length > 0);
    }, true));
  }
  if (skill.usable) trustActions.appendChild(act(m.skills_library_revoke(), 'bx-shield-x', () => client.setSkillTrust(skill.id, 'untrusted')));
  if (skill.trust !== 'blocked') trustActions.appendChild(act(m.skills_library_block(), 'bx-block', () => client.setSkillTrust(skill.id, 'blocked')));
  else trustActions.appendChild(act(m.skills_library_unblock(), 'bx-undo', () => client.setSkillTrust(skill.id, 'untrusted')));

  const assigned = h('ul', { class: 'assign-list' });
  for (const a of skill.assignments ?? []) {
    assigned.appendChild(h('li', {}, pill(modeLabel(a.mode), a.mode === 'disabled' ? 'gray' : a.mode === 'mandatory' ? 'indigo' : 'blue'), h('span', {}, scopeText(a, agents, projectId)),
      act(m.common_remove(), 'bx-trash', () => client.unassignSkill(a.id))));
  }
  if (!skill.assignments?.length) assigned.appendChild(h('li', { class: 'dash-muted' }, skill.usable ? m.skills_library_no_rule_dynamic() : m.skills_library_no_rule()));
  const agentSel = h('select', { 'aria-label': m.skills_library_agent() }, h('option', { value: '' }, m.skills_library_every_agent()), ...agents.map((a) => h('option', { value: a.id }, a.name)));
  const phaseSel = h('select', { 'aria-label': m.skills_library_phase() }, h('option', { value: '' }, m.skills_library_every_phase()), ...Object.entries(PHASE_LABELS).map(([id, l]) => h('option', { value: id }, l)));
  const projectSel = h('select', { 'aria-label': m.skills_library_project() }, h('option', { value: '' }, m.skills_library_every_project()), projectId ? h('option', { value: projectId }, m.skills_library_this_project()) : null);
  const modeSel = h('select', { 'aria-label': m.skills_library_mode() }, ...(['mandatory', 'dynamic', 'disabled'] as const).map((mode) => h('option', { value: mode }, modeLabel(mode))));
  const add = act(m.skills_library_add_rule(), 'bx-plus', () => client.assignSkill(skill.id, {
    agentId: agentSel.value || null, phase: phaseSel.value || null, projectId: projectSel.value || null, mode: modeSel.value as SkillAssignment['mode'],
  }));
  const form = h('div', { class: 'assign-form' }, modeSel, agentSel, phaseSel, projectSel, add);
  for (const el of [form, agentSel, phaseSel, projectSel, modeSel]) el.addEventListener('click', (e) => e.stopPropagation());

  box.append(dl, body, trustActions, h('h3', { class: 'kb-section-title' }, m.skills_library_rules()), h('p', { class: 'dash-muted', style: 'margin:0' }, m.skills_library_rules_hint()), assigned, form);
  return box;
}

export async function renderSkillsPage(root: HTMLElement, deps: SkillsPageDeps): Promise<void> {
  const { client, projectId } = deps;
  const [skills, sources, agents] = await Promise.all([client.skills(projectId ?? undefined), client.skillSources(), client.team()]);
  const rerender = () => void renderSkillsPage(root, deps);

  const native = h('div', { class: 'kb-alert' },
    h('b', {}, m.skills_library_native_title()),
    m.skills_library_native_body(),
    h('ul', { style: 'margin:6px 0 0; padding-left:18px' },
      ...Object.entries(sources.nativeSkillControl).map(([provider, c]) => h('li', {}, h('b', {}, originLabel(provider)), c.off ? m.skills_library_native_off() : ' — ', c.off ? h('span', { class: 'dash-muted' }, c.how) : h('span', { style: 'color:#92400e' }, c.how)))));

  const search = h('input', { type: 'search', placeholder: m.skills_filter_placeholder(), 'aria-label': m.skills_filter_placeholder(), value: view.query });
  const filter = h('select', { 'aria-label': m.skills_library_show() },
    ...[['all', m.skills_library_filter_all()], ...(projectId ? [['project', m.skills_on_in_project()]] : []), ['review', m.skills_trust_needs_review()], ['trusted', m.skills_trust_trusted()], ['blocked', m.skills_trust_blocked()], ['missing', m.skills_trust_missing()]].map(([v, l]) => h('option', { value: v! }, l!)));
  filter.value = view.filter === 'project' && !projectId ? 'all' : view.filter;
  const discover = h('button', { type: 'button', class: 'cai-button' }, icon('bx-refresh'), m.skills_library_scan());
  const folders = h('button', { type: 'button', class: 'cai-button' }, icon('bx-folder'), m.skills_library_folders());
  const importButton = h('button', { type: 'button', class: 'cai-button' }, icon('bx-import'), m.skills_library_import());
  const create = h('button', { type: 'button', class: 'cai-button cai-button--dark' }, icon('bx-plus'), m.skills_library_new());
  const status = h('div', { 'aria-live': 'polite' });
  const list = h('ul', { class: 'kb-list' });

  const matches = (s: SkillInfo) => {
    if (view.filter === 'project' && projectId && !s.activeInProject) return false;
    if (view.filter === 'review' && !(s.trust === 'untrusted' && s.status === 'available')) return false;
    if (view.filter === 'trusted' && !s.usable) return false;
    if (view.filter === 'blocked' && s.trust !== 'blocked') return false;
    if (view.filter === 'missing' && s.status !== 'missing') return false;
    const q = normalizeText(view.query);
    return !q || normalizeText(`${s.name} ${s.description}`).includes(q);
  };

  const fill = () => {
    list.replaceChildren();
    const shown = skills.filter(matches);
    if (!shown.length) {
      list.appendChild(h('li', { class: 'kb-row', style: 'cursor:default' }, h('div', { class: 'kb-info' },
        h('p', { class: 'kb-title' }, skills.length ? m.skills_library_no_match() : m.skills_library_none_yet()),
        h('p', { class: 'kb-desc' }, skills.length ? m.skills_library_change_filter() : m.skills_library_empty_hint()))));
      return;
    }
    for (const skill of shown) {
      const tone = ORIGIN[skill.origin]?.tone ?? 'gray';
      const detailId = `skill-detail-${skill.id}`;
      const row = h('li', { class: `kb-row${view.open.has(skill.id) ? ' is-open' : ''}`, 'data-skill-id': skill.id },
        h('div', { class: 'kb-icon kb-icon--skill', 'aria-hidden': 'true' }, icon('bx-extension')),
        h('div', { class: 'kb-info' },
          h('p', { class: 'kb-title' }, h('button', { type: 'button', class: 'kb-link', 'aria-expanded': String(view.open.has(skill.id)), 'aria-controls': detailId }, skill.name)),
          h('p', { class: 'kb-desc' }, skill.description || m.skills_no_description()),
          h('div', { class: 'kb-badges' },
            pill(originLabel(skill.origin), tone),
            trustPill(skill),
            skill.activeInProject ? pill(m.skills_on_in_project(), 'blue', 'bx-check-circle', m.skills_library_on_hint()) : null,
            skill.executable.length ? pill(m.skills_library_executables({ count: skill.executable.length }), 'red', 'bx-terminal') : null,
            skill.duplicates?.length ? pill(m.skills_library_duplicate(), 'gray', 'bx-copy') : null,
            ...(skill.assignments ?? []).map((a) => pill(modeLabel(a.mode), a.mode === 'disabled' ? 'gray' : a.mode === 'mandatory' ? 'indigo' : 'blue', undefined, scopeText(a, agents, projectId))))),
        h('div', { class: 'kb-meta' },
          h('div', { class: 'kb-meta__item' }, h('span', { class: 'kb-meta__label' }, m.skills_library_version()), h('span', { class: 'kb-meta__value', title: skill.version }, skill.version ? formatPackageVersion(skill.version) : '—')),
          h('div', { class: 'kb-meta__item' }, h('span', { class: 'kb-meta__label' }, m.skills_library_updated()), h('span', { class: 'kb-meta__value' }, timeAgo(skill.updatedAt)))));
      const toggle = () => {
        if (view.open.has(skill.id)) view.open.delete(skill.id);
        else view.open.add(skill.id);
        fill();
      };
      row.addEventListener('click', toggle);
      list.appendChild(row);
      if (view.open.has(skill.id)) {
        const box = renderSkillDetail({ client, skill, skills, agents, projectId, rerender });
        box.id = detailId;
        list.appendChild(box);
      }
    }
  };

  search.addEventListener('input', () => {
    view.query = search.value;
    fill();
  });
  filter.addEventListener('change', () => {
    view.filter = filter.value;
    fill();
  });
  discover.addEventListener('click', async () => {
    discover.disabled = true;
    try {
      const report = await client.discoverSkills();
      const counts = { folders: report.sources.filter((s) => s.exists).length, added: report.added, changed: report.changed, missing: report.missing };
      status.replaceChildren(h('div', { class: 'kb-alert kb-alert--success' },
        report.trustRevoked ? m.skills_library_scanned_revoked({ ...counts, revoked: report.trustRevoked }) : m.skills_library_scanned(counts)));
      setTimeout(rerender, 1200);
    } catch (error) {
      status.replaceChildren(h('div', { class: 'kb-alert kb-alert--danger' }, error instanceof ApiError ? error.message : String(error)));
    } finally {
      discover.disabled = false;
    }
  });
  folders.addEventListener('click', () => openFolders(client, sources, rerender));
  importButton.addEventListener('click', () => openSkillImport(client, rerender, projectId));
  create.addEventListener('click', () => openSkillEditor({ client, agents, onSaved: rerender, projectId }));

  const review = skills.filter((s) => s.trust === 'untrusted' && s.status === 'available').length;
  root.replaceChildren(
    h('p', { class: 'page-lead' }, `${m.skills_library_lead()}${review ? ` ${m.skills_library_waiting({ count: review })}` : ''}`),
    catalogBrowseLink('skill'),
    native,
    h('div', { class: 'kb-toolbar' }, h('div', { class: 'kb-search' }, icon('bx-search'), search), filter, h('span', { class: 'kb-toolbar__spacer' }), discover, folders, importButton, create),
    status,
    list,
  );
  fill();

  const reveal = view.reveal;
  view.reveal = null;
  const revealed = reveal ? skills.find((s) => s.id === reveal.id) : undefined;
  if (!reveal || !revealed) return;
  [...list.children].find((li) => (li as HTMLElement).dataset.skillId === revealed.id)?.scrollIntoView?.({ block: 'center' });
  if (reveal.edit) {
    const full = await client.skill(revealed.id);
    openSkillEditor({ client, agents, skill: { ...revealed, ...full }, onSaved: rerender });
  }
}

function openFolders(client: OrqestriaClient, sources: SkillSources, onSaved: () => void): void {
  const dialog = h('dialog', { class: 'cai-dialog cai-dialog--wide', 'aria-label': m.skills_folders_title() });
  const area = h('textarea', { rows: 4, placeholder: m.skills_folders_placeholder() });
  area.value = sources.configuredPaths.join('\n');
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const cancel = h('button', { type: 'button', class: 'cai-button' }, m.common_close());
  const save = h('button', { type: 'submit', class: 'cai-button cai-button--dark' }, m.skills_folders_save());
  const builtIn = sources.sources.filter((s) => s.origin !== 'configured');
  const form = h('form', { method: 'dialog' },
    h('h2', {}, m.skills_folders_title()),
    h('p', { class: 'cai-field__hint' }, m.skills_folders_hint()),
    h('ul', { class: 'kb-provenance' }, ...builtIn.map((s) => h('li', {}, h('b', {}, originLabel(s.origin)), h('code', {}, s.dir)))),
    h('label', { class: 'cai-field', style: 'margin-top:12px' }, m.skills_folders_additional(), area),
    error,
    h('div', { class: 'cai-dialog__actions' }, cancel, save));
  cancel.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      await client.setSkillPaths(area.value.split('\n').map((l) => l.trim()).filter(Boolean));
      await client.discoverSkills();
      dialog.close();
      onSaved();
    } catch (err) {
      error.textContent = err instanceof ApiError ? err.message : String(err);
    }
  });
  dialog.appendChild(form);
  document.body.appendChild(dialog);
  dialog.showModal();
}
