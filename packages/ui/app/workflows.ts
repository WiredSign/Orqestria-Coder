import { catalogBrowseLink } from './catalogBrowser';
import { DynamicSettingsPanel } from './workflows/dynamicPanel';
/**
 * The Workflows page (docs/superpowers/specs/2026-10-19-workflows-design.md "What the person sees"):
 * every workflow as a pill tab, the open one drawn as a flowchart on the dotted canvas
 * (workflows/canvas.ts), and the right-hand panel with its two tabs, Step settings and Add to
 * canvas. It keeps the editor state: the draft of the open workflow, the version it was loaded at,
 * whether it has unsaved changes and what the last check found. The draft operations are pure
 * (workflows/model.ts); the runtime checks every edit and refuses to save a workflow with problems.
 */
import { m } from '@orqestria/i18n';
import { ApiError, type AgentInput, type ModelLevels, type OrqestriaClient, type ServerAgent, type ServerWorkflow, type SkillInfo, type WorkflowCheck, type WorkflowInput, type WorkflowProblem, type WorkflowStep } from '../src/client/api';
import { h, icon } from '../src/dom';
import { confirmAction } from '../src/render/confirmDialog';
import { workflowName } from '../src/workflowNames';
import { MODEL_SUGGESTIONS } from './modelPicker';
import { mountCanvas, type CanvasCard, type CanvasHandle, type CanvasOptions } from './workflows/canvas';
import { endCard, stepCard } from './workflows/cards';
import { renderInspector, type InspectorPatch } from './workflows/inspector';
import { chooseDialog, renderLibrary } from './workflows/library';
import { attach, cardTitle, DEFAULT_MODEL_LEVELS, displayOrder, insertStep, isCheck, moveStep, nameList, PLACEABLE_TYPES, removeStep, STEP_GROUPS, sourceLabel, STEP_TYPES, updateStep, type Drop } from './workflows/model';

/** The page header's controls (index.html), shown only on this page. */
export interface WorkflowsHeader {
  dirty: HTMLElement;
  duplicate: HTMLButtonElement;
  discard: HTMLButtonElement;
  save: HTMLButtonElement;
}

export interface WorkflowsPageDeps {
  client: OrqestriaClient;
  /** The workflow key from the address (#/workflows/<key>), or null for the first one. */
  route: string | null;
  projectId?: string | null;
  header?: WorkflowsHeader;
}

/** How long after an edit the draft is checked. */
const CHECK_DELAY_MS = 400;
const TOAST_MS = 2600;
/** A toast with Undo stays longer, and as long as the pointer or the keyboard is on it. */
const UNDO_MS = 8000;
/** The longest name the runtime stores. */
const NAME_MAX = 120;

const TYPE_LABEL: Record<string, () => string> = {
  task: () => m.board_type_task(),
  subtask: () => m.board_type_subtask(),
  bug: () => m.board_type_bug(),
  spike: () => m.board_type_spike(),
  epic: () => m.board_type_epic(),
};
const typeLabel = (type: string) => TYPE_LABEL[type]?.() ?? type;
const message = (error: unknown) => (error instanceof ApiError ? error.message : String(error));

interface View {
  tablist: HTMLElement;
  newButton: HTMLButtonElement;
  alerts: HTMLElement;
  notices: HTMLElement;
  body: HTMLElement;
  canvasHost: HTMLElement;
  dynamicHost: HTMLElement;
  title: HTMLElement;
  toast: HTMLElement;
  settingsTab: HTMLButtonElement;
  libraryTab: HTMLButtonElement;
  panelBody: HTMLElement;
  menu: HTMLElement | null;
}

interface Editor {
  root: HTMLElement;
  deps: WorkflowsPageDeps;
  workflows: ServerWorkflow[];
  agents: ServerAgent[];
  skills: SkillInfo[];
  /** The model each level means on each provider, for the inspector's Model section. */
  levels: ModelLevels;
  /** Each provider's models as its CLI lists them; the built-in list until (or unless) that arrives. */
  models: Record<string, readonly string[]>;
  /** The open workflow as it was loaded; its version goes with the save. */
  saved: ServerWorkflow;
  draft: WorkflowInput;
  dirty: boolean;
  /** A save is on its way: no second one meanwhile, it would carry a stale version. */
  saving: boolean;
  check: WorkflowCheck;
  /** A step type, `start`, `done` or nothing. */
  selected: string | null;
  showAutomatic: boolean;
  panel: 'settings' | 'library';
  /** A message over the canvas: a conflict with its Reload button, or a refusal. */
  alert: HTMLElement | null;
  view: View;
  canvas: CanvasHandle | null;
  dynamic: DynamicSettingsPanel | null;
}

let editor: Editor | null = null;
const dynamicPanels = new WeakMap<OrqestriaClient, Map<string, DynamicSettingsPanel>>();
const dynamicFirst = (list: ServerWorkflow[]) => [...list].sort((a,b) => Number(b.key === 'dynamic') - Number(a.key === 'dynamic'));
let checkTimer: ReturnType<typeof setTimeout> | undefined;
let checkToken = 0;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
/** The Undo of the toast showing now, also reached with Ctrl+Z (Cmd+Z) on the canvas. */
let undoAction: (() => void) | null = null;
let unloadWatched = false;

function toDraft(workflow: ServerWorkflow): WorkflowInput {
  return {
    name: workflow.name,
    ...(workflow.description !== undefined ? { description: workflow.description } : {}),
    defaultFor: [...workflow.defaultFor],
    steps: structuredClone(workflow.steps),
    automatic: structuredClone(workflow.automatic ?? {}),
    layout: structuredClone(workflow.layout ?? {}),
    budget: workflow.budget ?? null,
  };
}

/** The open workflow's name as the tabs show it: a built-in under its seeded name in the page's language. */
const draftName = (e: Editor) => workflowName({ key: e.saved.key, builtIn: e.saved.builtIn, name: e.draft.name });

async function confirmLeave(e: Editor): Promise<boolean> {
  const result = await confirmAction({
    tone: 'delete',
    title: m.workflow_leave_title(),
    body: m.workflow_leave_body({ name: draftName(e) }),
    confirmLabel: m.workflow_leave_yes(),
    busyLabel: m.workflow_leave_yes(),
    cancelLabel: m.common_cancel(),
    action: async () => ({ ok: true as const }),
  });
  return Boolean(result);
}

/**
 * Whether the page may be left: true without unsaved changes, or when the person lets them go
 * (they are dropped). When the person stays, the address goes back to the open workflow.
 */
export async function leaveWorkflows(): Promise<boolean> {
  const e = editor;
  if (!e?.dirty) return true;
  if (e.root.isConnected && !(await confirmLeave(e))) {
    history.replaceState(null, '', `#/workflows/${encodeURIComponent(e.saved.key)}`);
    return false;
  }
  clearTimeout(checkTimer);
  e.dynamic?.discardLocal();
  e.draft = toDraft(e.saved);
  e.dirty = false;
  e.alert = null;
  renderHeader(e);
  return true;
}

/**
 * A workflow was saved somewhere (the `workflow.changed` event): the list is loaded again unless a
 * draft would be lost. A save of the model levels on the System page says `modelLevels` instead:
 * those are no part of a draft, so they are loaded again whatever is unsaved.
 */
export function notifyWorkflowChanged(payload: { modelLevels?: unknown; dynamicProjectId?: unknown } = {}): void {
  const e = editor;
  if (!e || !e.root.isConnected || e.root.hidden) return;
  if (payload.dynamicProjectId) {
    if (e.saved.key === 'dynamic' && e.deps.projectId === payload.dynamicProjectId && !e.dynamic?.dirty) void e.dynamic?.reload();
    return;
  }
  if (payload.modelLevels) {
    void reloadLevels(e);
    return;
  }
  if (e.dirty) return;
  void reloadList(e);
}

export async function renderWorkflowsPage(root: HTMLElement, deps: WorkflowsPageDeps): Promise<void> {
  watchUnload();
  // Until a workflow is open, the header's actions have nothing to act on.
  disableHeader(deps.header);
  let workflows: ServerWorkflow[];
  let agents: ServerAgent[];
  let skills: SkillInfo[];
  let levels: ModelLevels;
  try {
    [workflows, agents, skills, levels] = await Promise.all([
      deps.client.workflows(),
      deps.client.team().catch(() => [] as ServerAgent[]),
      deps.client.skills().catch(() => [] as SkillInfo[]),
      deps.client.modelLevels().catch(() => DEFAULT_MODEL_LEVELS),
    ]);
  } catch (error) {
    dropEditor();
    disableHeader(deps.header);
    root.replaceChildren(h('p', { class: 'cai-error', role: 'alert' }, message(error)));
    return;
  }
  // Unsaved changes survive a visit to another project and a second render of the page.
  workflows = dynamicFirst(workflows);
  const kept = editor?.dirty && (editor.saved.key !== 'dynamic' || editor.deps.projectId === deps.projectId) ? editor : null;
  let key = deps.route && workflows.some((w) => w.key === deps.route) ? deps.route : (kept?.saved.key ?? workflows[0]?.key);
  if (kept && key !== kept.saved.key && !(await confirmLeave(kept))) key = kept.saved.key;
  const fresh = workflows.find((w) => w.key === key);
  if (!fresh) {
    dropEditor();
    disableHeader(deps.header);
    root.replaceChildren(h('p', { class: 'page-lead' }, m.workflow_page_lead()), catalogBrowseLink('workflow'));
    return;
  }
  editor?.canvas?.destroy();
  closeMenu();
  const keep = kept?.saved.key === key ? kept : null;
  const e: Editor = {
    root,
    deps,
    workflows,
    agents,
    skills,
    levels,
    models: editor?.models ?? { ...MODEL_SUGGESTIONS },
    saved: keep?.saved ?? fresh,
    draft: keep?.draft ?? toDraft(fresh),
    dirty: Boolean(keep),
    saving: false,
    check: keep?.check ?? { problems: [], warnings: [] },
    selected: keep?.selected ?? null,
    showAutomatic: editor?.showAutomatic ?? true,
    panel: keep?.panel ?? 'settings',
    alert: null,
    view: buildView(),
    canvas: null,
    dynamic: null,
  };
  // A conflict's Reload belongs to the editor it was made for.
  if (keep?.alert) e.alert = keep.alert.dataset.conflict === undefined ? keep.alert : conflictAlert(e);
  // The toast of the page drawn before is gone, and its Undo with it.
  undoAction = null;
  editor = e;
  root.replaceChildren(
    h('p', { class: 'page-lead' }, m.workflow_page_lead()),
    catalogBrowseLink('workflow'),
    h('div', { class: 'wf-tabs-row' }, e.view.tablist, e.view.newButton),
    e.view.alerts,
    e.view.notices,
    e.view.body);
  loadModels(e);
  refresh(e);
  await runCheck(e);
}

// ---------------------------------------------------------------- the page's parts

function buildView(): View {
  const tablist = h('div', { class: 'wf-tabs', role: 'tablist', 'aria-label': m.workflow_page_title() });
  tablist.addEventListener('keydown', (event) => moveFocusAmongTabs(tablist, event));
  const newButton = h('button', { type: 'button', class: 'wf-tab wf-tab--new' }, icon('bx-plus'), m.workflow_new());
  newButton.addEventListener('click', () => void newWorkflow());

  const canvasHost = h('section', { class: 'wf-canvas', 'aria-label': m.workflow_canvas_label() });
  canvasHost.addEventListener('keydown', (event) => {
    if (!undoAction || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'z') return;
    event.preventDefault();
    undoAction();
  });
  const settingsTab = h('button', { type: 'button', role: 'tab', class: 'wf-panel__tab', id: 'wf-panel-tab-settings', 'aria-controls': 'wf-panel-body' }, icon('bx-slider-alt'), m.workflow_tab_settings());
  const libraryTab = h('button', { type: 'button', role: 'tab', class: 'wf-panel__tab', id: 'wf-panel-tab-library', 'aria-controls': 'wf-panel-body' }, icon('bx-customize'), m.workflow_tab_library());
  settingsTab.addEventListener('click', () => showPanel('settings'));
  libraryTab.addEventListener('click', () => showPanel('library'));
  const panelTabs = h('div', { class: 'wf-panel__tabs', role: 'tablist', 'aria-label': m.workflow_panel_label() }, settingsTab, libraryTab);
  panelTabs.addEventListener('keydown', (event) => moveFocusAmongTabs(panelTabs, event));
  const panelBody = h('div', { class: 'wf-panel__body', role: 'tabpanel', id: 'wf-panel-body' });
  const dynamicHost = h('div', { class: 'dynamic-settings', hidden: true });

  return {
    tablist,
    newButton,
    alerts: h('div', { class: 'wf-alerts' }),
    notices: h('div', { class: 'wf-notices', 'aria-live': 'polite' }),
    body: h('div', { class: 'wf-body', role: 'tabpanel', id: 'wf-tabpanel' },
      canvasHost,
      h('aside', { class: 'wf-panel', 'aria-label': m.workflow_panel_label() }, panelTabs, panelBody), dynamicHost),
    canvasHost,
    dynamicHost,
    title: h('div', { class: 'wf-overlay wf-glass wf-title' }),
    toast: h('div', { class: 'wf-overlay wf-toast', role: 'status', 'aria-live': 'polite' }),
    settingsTab,
    libraryTab,
    panelBody,
    menu: null,
  };
}

/** Arrow keys, Home and End move between tabs; Enter or Space opens one (a switch may ask first). */
function moveFocusAmongTabs(list: HTMLElement, event: KeyboardEvent): void {
  const tabs = [...list.querySelectorAll<HTMLElement>('[role="tab"]')];
  const at = tabs.indexOf(document.activeElement as HTMLElement);
  if (at < 0) return;
  const to = ({ ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 } as Record<string, number>)[event.key];
  if (to === undefined) return;
  event.preventDefault();
  tabs[(to + tabs.length) % tabs.length]!.focus();
}

function refresh(e: Editor): void {
  const dynamic = e.saved.key === 'dynamic';
  e.view.body.classList.toggle('wf-body--dynamic', dynamic);
  e.view.dynamicHost.hidden = !dynamic;
  if (dynamic) {
    e.canvas?.destroy(); e.canvas = null;
    renderTabs(e);
    e.view.alerts.replaceChildren(); e.view.notices.replaceChildren();
    const projectId = e.deps.projectId;
    if (projectId) {
      let panels = dynamicPanels.get(e.deps.client);
      if (!panels) { panels = new Map(); dynamicPanels.set(e.deps.client, panels); }
      let panel = panels.get(projectId);
      if (!panel) { panel = new DynamicSettingsPanel(e.deps.client, projectId); panels.set(projectId, panel); }
      e.dynamic = panel;
      panel.onChange = () => { if (editor === e && e.saved.key === 'dynamic') { e.dirty = panel.dirty; renderHeader(e); } };
      e.dirty = panel.dirty;
      panel.mount(e.view.dynamicHost);
    } else { e.dynamic = null; e.dirty = false; e.view.dynamicHost.replaceChildren(h('p', {}, m.dynamic_select_project())); }
    renderHeader(e); return;
  }
  e.dynamic = null;
  if (!e.canvas) {
    e.canvas = mountCanvas(e.view.canvasHost, canvasOptions(e));
    e.view.canvasHost.prepend(e.view.title); e.view.canvasHost.append(e.view.toast);
  }
  const visible = new Set(canvasCards(e).map((card) => card.id));
  if (e.selected && !visible.has(e.selected)) e.selected = null;
  renderTabs(e);
  renderTitle(e);
  // Put back on every edit, an alert would be read out again each time.
  if (e.view.alerts.firstChild !== e.alert) e.view.alerts.replaceChildren(...(e.alert ? [e.alert] : []));
  renderNotices(e);
  e.canvas?.update(canvasOptions(e));
  renderPanel(e);
  renderHeader(e);
}

function renderTabs(e: Editor): void {
  const focused = e.view.tablist.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.key : undefined;
  e.view.tablist.replaceChildren(...e.workflows.map((workflow) => {
    const open = workflow.key === e.saved.key;
    const shown = open ? { ...workflow, ...e.draft } : workflow;
    const tab = h('button', {
      type: 'button',
      role: 'tab',
      class: 'wf-tab',
      id: `wf-tab-${workflow.key}`,
      'data-key': workflow.key,
      'aria-selected': String(open),
      'aria-controls': 'wf-tabpanel',
      tabindex: open ? '0' : '-1',
    },
    ...shown.defaultFor.map((type) => h('span', { class: `wf-tab__type wf-type-${type}` }, typeLabel(type))),
    h('span', { class: 'wf-tab__name' }, open ? draftName(e) : workflowName(workflow)),
    h('span', { class: 'wf-tab__count' }, m.workflow_step_count({ count: shown.steps.length })));
    tab.addEventListener('click', () => void openWorkflow(workflow.key));
    return tab;
  }));
  e.view.body.setAttribute('aria-labelledby', `wf-tab-${e.saved.key}`);
  if (focused) e.view.tablist.querySelector<HTMLElement>(`[data-key="${focused}"]`)?.focus();
}

function renderTitle(e: Editor): void {
  const automatic = displayOrder(e.draft, true).filter((entry) => entry.automatic).length;
  const facts = [
    e.draft.defaultFor.length ? m.workflow_default_for({ types: nameList(e.draft.defaultFor.map(typeLabel)) }) : m.workflow_no_default(),
    m.workflow_step_count({ count: e.draft.steps.length }),
    ...(automatic ? [m.workflow_automatic_count({ count: automatic })] : []),
  ];
  const problems = e.check.problems.length;
  // A built-in goes back to the shipped version; a custom one is archived. Icon-only, so the name keeps its room.
  const label = e.saved.builtIn ? m.workflow_reset() : m.workflow_archive();
  const action = h('button', { type: 'button', class: 'wf-title__action', 'aria-label': label, title: label }, icon(e.saved.builtIn ? 'bx-reset' : 'bx-archive-in'));
  action.addEventListener('click', () => void (e.saved.builtIn ? resetWorkflow(e) : archiveWorkflow(e)));
  e.view.title.replaceChildren(
    h('span', { class: 'wf-title__icon', 'aria-hidden': 'true' }, icon('bx-git-repo-forked')),
    h('div', { class: 'wf-title__text' }, h('b', {}, draftName(e)), h('small', {}, facts.join(' · '))),
    h('span', { class: `wf-status ${problems ? 'wf-status--problems' : 'wf-status--ready'}` },
      icon(problems ? 'bx-error-circle' : 'bx-check-circle'),
      problems ? m.workflow_problem_count({ count: problems }) : m.workflow_status_ready()),
    action);
}

/** Problems of no one step, and of a step whose card is hidden, show above the canvas. */
function renderNotices(e: Editor): void {
  const visible = new Set(canvasCards(e).map((card) => card.id));
  const loose = e.check.problems.filter((problem) => !problem.stepType || !visible.has(problem.stepType));
  // The same notices again are left alone, so the live region does not repeat them.
  if (e.view.notices.textContent === loose.map((problem) => problem.message).join('')) return;
  e.view.notices.replaceChildren(...loose.map((problem) => h('p', { class: 'wf-notice' }, icon('bx-error-circle'), problem.message)));
}

function renderHeader(e: Editor): void {
  const head = e.deps.header;
  if (!head || editor !== e) return;
  head.dirty.hidden = !e.dirty;
  head.save.disabled = !e.dirty || e.saving || Boolean(e.dynamic?.busy);
  head.discard.disabled = !e.dirty || Boolean(e.dynamic?.busy);
  head.duplicate.disabled = e.saved.key === 'dynamic';
  head.save.onclick = () => void save(e);
  head.discard.onclick = () => void discard(e);
  head.duplicate.onclick = () => void duplicate(e);
}

/** No workflow is open (still loading, or the load failed): the header's actions wait. */
function disableHeader(head: WorkflowsHeader | undefined): void {
  if (!head) return;
  for (const button of [head.duplicate, head.discard, head.save]) {
    button.disabled = true;
    button.onclick = null;
  }
  head.dirty.hidden = !editor?.dirty;
}

/** The page could not show a workflow: an editor without unsaved changes has nothing left to keep. */
function dropEditor(): void {
  if (!editor || editor.dirty) return;
  closeMenu();
  clearTimeout(checkTimer);
  editor.canvas?.destroy();
  editor = null;
}

// ---------------------------------------------------------------- the canvas and its cards

function canvasCards(e: Editor): CanvasCard[] {
  const count = e.draft.steps.length;
  const problems = (type: string) => e.check.problems.filter((problem) => problem.stepType === type);
  return [
    { id: 'start', title: cardTitle('start'), kind: 'start', automatic: false, render: () => endCard(e, 'start') },
    ...displayOrder(e.draft, e.showAutomatic).map(({ type, automatic }): CanvasCard => ({
      id: type,
      title: cardTitle(type),
      kind: STEP_TYPES[type]?.kind ?? 'document',
      automatic,
      render: () => stepCard(e, type, automatic ? null : { index: e.draft.steps.findIndex((s) => s.type === type) + 1, count }, problems(type)),
    })),
    { id: 'done', title: cardTitle('done'), kind: 'done', automatic: false, render: () => endCard(e, 'done') },
  ];
}

function canvasOptions(e: Editor): CanvasOptions {
  return {
    cards: canvasCards(e),
    layout: e.draft.layout ?? {},
    selected: e.selected,
    showAutomatic: e.showAutomatic,
    // Clicking the empty canvas opens the library, as in the mockup; Escape only clears the choice.
    onSelect: (id, escape) => select(e, id, !escape),
    onMove: (id, x, y) => change(e, { ...e.draft, layout: { ...e.draft.layout, [id]: { x, y } } }),
    onInsertAt: (edgeIndex, anchor) => openMenu(e, edgeIndex, anchor),
    onDropStep: (type, edgeIndex) => insertAt(e, type, edgeIndex),
    onDropOnStep: (id, drop) => attachTo(e, id, drop, true),
    onMoveStep: (id, delta) => change(e, moveStep(e.draft, id, delta)),
    onRemoveStep: (id) => remove(e, id),
    onShowAutomatic: (on) => {
      e.showAutomatic = on;
      refresh(e);
      e.canvas?.fit();
    },
    onTidy: () => {
      if (Object.keys(e.draft.layout ?? {}).length) change(e, { ...e.draft, layout: {} });
      e.canvas?.fit();
      toast(e, m.workflow_tidied());
    },
  };
}

// ---------------------------------------------------------------- the right-hand panel

function showPanel(panel: Editor['panel']): void {
  const e = editor;
  if (!e) return;
  e.panel = panel;
  renderPanel(e);
}

/** The two tabs: the selected step's settings (the inspector), or the library. */
function renderPanel(e: Editor): void {
  const { settingsTab, libraryTab, panelBody } = e.view;
  for (const [tab, on] of [[settingsTab, e.panel === 'settings'], [libraryTab, e.panel === 'library']] as const) {
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
  }
  panelBody.setAttribute('aria-labelledby', e.panel === 'settings' ? settingsTab.id : libraryTab.id);
  if (e.panel === 'library') {
    renderLibrary(panelBody, {
      draft: e.draft,
      agents: e.agents,
      skills: e.skills,
      onAddStep: (type) => askWhere(e, type),
      onAttach: (drop) => askWhich(e, drop),
    });
    return;
  }
  const id = e.selected;
  if (!id) {
    panelBody.replaceChildren(h('div', { class: 'wf-panel__empty' }, icon('bx-pointer'), h('b', {}, m.workflow_select_title()), h('p', {}, m.workflow_select_text())));
    return;
  }
  renderInspector(panelBody, {
    draft: e.draft,
    selected: id,
    name: draftName(e),
    agents: e.agents,
    skills: e.skills,
    levels: e.levels,
    models: e.models,
    problems: e.check.problems.filter((problem) => problem.stepType === id),
    warnings: e.check.warnings.filter((warning) => warning.stepType === id),
    onChange: (patch) => edit(e, id, patch),
    onRemove: () => remove(e, id),
  });
}

/** Each provider's models, once per visit of the page, as the agent editor's model picker loads them. */
function loadModels(e: Editor): void {
  for (const provider of Object.keys(MODEL_SUGGESTIONS) as Array<AgentInput['provider']>) {
    e.deps.client.providerModels(provider).then((list) => {
      if (editor !== e || !list.models.length) return;
      e.models = { ...e.models, [provider]: list.models };
      if (e.panel === 'settings' && e.selected) renderPanel(e);
    }, () => {
      // The built-in list stays: the exact model can still be picked from it.
    });
  }
}

/** A change from the inspector: the workflow's own on Start, else the step's. */
function edit(e: Editor, id: string, patch: InspectorPatch): void {
  if (editor !== e || e.selected !== id) return;
  const next = id === 'start' ? { ...e.draft, ...patch } as WorkflowInput : updateStep(e.draft, id, patch as Partial<WorkflowStep>);
  // A control set back to what the draft already says is no change.
  if (JSON.stringify(next) === JSON.stringify(e.draft)) return;
  change(e, next);
}

/**
 * Remove step (the inspector's button, or Delete on the card): the canvas closes the gap, the
 * keyboard goes to the card that took its place, and the toast offers Undo.
 */
function remove(e: Editor, type: string): void {
  const at = e.draft.steps.findIndex((step) => step.type === type);
  const next = removeStep(e.draft, type);
  if (next === e.draft) return;
  const step = e.draft.steps[at]!;
  const place = e.draft.layout?.[type];
  const key = e.saved.key;
  e.selected = null;
  change(e, next);
  toast(e, m.workflow_removed({ step: cardTitle(type) }), { label: m.workflow_undo(), run: () => restore(e, key, step, at, place) });
  focusCard(e, e.draft.steps[at]?.type ?? 'done');
}

/** Undo of a removal: the step comes back where it was, with its settings and its place on the canvas. */
function restore(e: Editor, key: string, step: WorkflowStep, at: number, place: { x: number; y: number } | undefined): void {
  if (editor !== e || e.saved.key !== key || e.draft.steps.some((s) => s.type === step.type)) return;
  const steps = [...e.draft.steps];
  steps.splice(Math.min(at, steps.length), 0, step);
  change(e, { ...e.draft, steps, layout: place ? { ...e.draft.layout, [step.type]: place } : e.draft.layout });
  toast(e, m.workflow_restored({ step: cardTitle(step.type) }));
  focusCard(e, step.type);
}

/** Puts the keyboard on a card's button. */
function focusCard(e: Editor, id: string): void {
  e.view.canvasHost.querySelector<HTMLElement>(`[data-card="${id}"] [data-card-focus]`)?.focus();
}

// ---------------------------------------------------------------- editing

/** A chosen card shows its settings; no card shows the library when `openLibrary`, else keeps the tab. */
function select(e: Editor, id: string | null, openLibrary = true): void {
  closeMenu();
  e.selected = id;
  if (id) e.panel = 'settings';
  else if (openLibrary) e.panel = 'library';
  e.canvas?.update(canvasOptions(e));
  renderPanel(e);
}

/** Takes an edit: the draft has unsaved changes and is checked again shortly. */
function change(e: Editor, next: WorkflowInput): void {
  if (next === e.draft) return;
  e.draft = next;
  e.dirty = true;
  refresh(e);
  clearTimeout(checkTimer);
  checkTimer = setTimeout(() => void runCheck(e), CHECK_DELAY_MS);
}

async function runCheck(e: Editor): Promise<void> {
  if (e.saved.key === 'dynamic') return;
  const token = ++checkToken;
  const { key } = e.saved;
  const draft = e.draft;
  let result: WorkflowCheck;
  try {
    result = await e.deps.client.checkWorkflow(key, draft);
  } catch {
    return; // the marks of the last check stay; the save checks again anyway
  }
  // An answer about an older draft is not about this one: the check of the newer one follows.
  if (token !== checkToken || editor !== e || e.saved.key !== key || e.draft !== draft) return;
  // Nothing new: the cards stay as they are (a redraw would read the focused card out again).
  if (JSON.stringify(result) === JSON.stringify(e.check)) return;
  e.check = result;
  renderTitle(e);
  renderNotices(e);
  e.canvas?.update(canvasOptions(e));
  // The inspector brings its problems and warnings up to date and leaves the fields as they are.
  if (e.panel === 'settings' && e.selected) renderPanel(e);
}

/** The step the + after card `edgeIndex` puts a new step behind: the nearest own step at or before it. */
function afterIndexFor(e: Editor, edgeIndex: number): number {
  const cards = canvasCards(e);
  for (let i = Math.min(edgeIndex, cards.length - 1); i >= 0; i--) {
    const at = e.draft.steps.findIndex((step) => step.type === cards[i]!.id);
    if (at >= 0) return at;
  }
  return -1;
}

function insertAt(e: Editor, type: string, edgeIndex: number): void {
  placeStep(e, type, afterIndexFor(e, edgeIndex));
}

/** Puts a new step after the own step at `afterIndex` (-1: first) and shows its settings. */
function placeStep(e: Editor, type: string, afterIndex: number): void {
  const next = insertStep(e.draft, type, afterIndex);
  if (next === e.draft) return;
  e.selected = type;
  e.panel = 'settings';
  change(e, next);
  toast(e, m.workflow_added({ step: cardTitle(type) }));
  focusCard(e, type);
}

/**
 * Puts an agent, a skill or a source on a step, with the toast `attach` words. A drop shows the
 * step's settings (`openSettings`); the library's Add keeps the library, for the next item.
 */
function attachTo(e: Editor, id: string, drop: Drop, openSettings: boolean): void {
  const result = attach(e.draft, id, drop, e.agents, e.skills);
  toast(e, result.message);
  if (!result.ok) return;
  e.selected = id;
  if (openSettings) e.panel = 'settings';
  change(e, result.draft);
}

/** Add on a step type in the library: after which step it goes. */
function askWhere(e: Editor, type: string): void {
  const key = e.saved.key;
  chooseDialog({
    title: m.workflow_library_where({ step: cardTitle(type) }),
    choices: [{ id: '-1', label: m.workflow_library_after({ step: cardTitle('start') }), card: 'start' },
      ...e.draft.steps.map((step, i) => ({ id: String(i), label: m.workflow_library_after({ step: cardTitle(step.type) }), card: step.type }))],
    empty: '',
    onChoose: (id) => {
      if (editor === e && e.saved.key === key) placeStep(e, type, Number(id));
    },
  });
}

/** Add on an agent, a skill or a source in the library: which step it goes on (the steps agents work on, as drawn). */
function askWhich(e: Editor, drop: Drop): void {
  const key = e.saved.key;
  const name = drop.kind === 'agent' ? e.agents.find((a) => a.id === drop.id)?.name
    : drop.kind === 'skill' ? e.skills.find((s) => s.id === drop.id)?.name
      : sourceLabel(drop.id);
  chooseDialog({
    title: m.workflow_library_which(),
    text: m.workflow_library_which_text({ name: name ?? drop.id }),
    choices: displayOrder(e.draft, e.showAutomatic).filter(({ type }) => !isCheck(type)).map(({ type }) => ({ id: type, label: cardTitle(type), card: type })),
    empty: m.workflow_library_which_none(),
    onChoose: (id) => {
      if (editor === e && e.saved.key === key) attachTo(e, id, drop, false);
    },
  });
}

/** The menu of step types the + on an arrow opens; the types already in the workflow are left out. */
function openMenu(e: Editor, edgeIndex: number, anchor: HTMLElement): void {
  closeMenu();
  const items: HTMLButtonElement[] = [];
  // The knowledge steps first, then the others, each group under its heading (as in the library).
  const groups = STEP_GROUPS.flatMap((group) => {
    const available = group.types.filter((type) => !e.draft.steps.some((step) => step.type === type));
    if (!available.length) return [];
    const buttons = available.map((type) => {
      const item = h('button', { type: 'button', class: `wf-menu__item wf-kind-${STEP_TYPES[type]!.kind}` },
        h('span', { class: 'wf-card__icon' }, icon(STEP_TYPES[type]!.icon)), cardTitle(type));
      item.addEventListener('click', () => {
        closeMenu();
        insertAt(e, type, edgeIndex);
      });
      items.push(item);
      return item;
    });
    return [h('p', { class: 'wf-menu__group' }, group.id === 'knowledge' ? m.workflow_library_knowledge_steps() : m.workflow_library_steps()), ...buttons];
  });
  const menu = h('div', { class: 'wf-overlay wf-menu', role: 'group', 'aria-label': m.workflow_menu_title() },
    h('p', { class: 'wf-menu__title' }, m.workflow_menu_title()),
    ...(items.length ? groups : [h('p', { class: 'wf-menu__empty' }, m.workflow_menu_none())]));
  const host = e.view.canvasHost;
  const at = anchor.getBoundingClientRect();
  const box = host.getBoundingClientRect();
  const place = (value: number, max: number) => Math.max(8, Math.min(value, max));
  menu.style.left = `${place(at.left - box.left + 18, box.width - 258)}px`;
  menu.style.top = `${place(at.top - box.top - 20, box.height - 358)}px`;
  menu.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeMenu();
      anchor.focus();
      return;
    }
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!step || !items.length) return;
    event.preventDefault();
    const now = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(now + step + items.length) % items.length]!.focus();
  });
  const outside = (event: Event) => {
    if (!menu.contains(event.target as Node) && event.target !== anchor) closeMenu();
  };
  document.addEventListener('pointerdown', outside, true);
  menu.addEventListener('focusout', (event) => {
    if (!menu.contains(event.relatedTarget as Node | null) && event.relatedTarget) closeMenu();
  });
  e.view.menu = menu;
  menuCleanup = () => document.removeEventListener('pointerdown', outside, true);
  host.append(menu);
  (items[0] ?? menu).focus();
}

let menuCleanup: (() => void) | null = null;
function closeMenu(): void {
  menuCleanup?.();
  menuCleanup = null;
  editor?.view.menu?.remove();
  if (editor) editor.view.menu = null;
}

/** A message over the canvas, read out as a status; with `action`, a button (Undo) after it. */
function toast(e: Editor, text: string, action?: { label: string; run(): void }): void {
  const el = e.view.toast;
  clearTimeout(toastTimer);
  undoAction = null;
  if (action) {
    const run = () => {
      hideToast(e, true);
      action.run();
    };
    const button = h('button', { type: 'button', class: 'wf-toast__action', 'aria-keyshortcuts': 'Control+Z Meta+Z' }, action.label);
    button.addEventListener('click', run);
    undoAction = run;
    el.replaceChildren(h('span', { class: 'wf-toast__text' }, text), button);
  } else el.textContent = text;
  el.classList.add('wf-toast--on');
  toastTimer = setTimeout(() => hideToast(e), action ? UNDO_MS : TOAST_MS);
}

/** The toast fades; its Undo goes with it, unless the pointer or the keyboard is on it (`now` hides it anyway). */
function hideToast(e: Editor, now = false): void {
  const el = e.view.toast;
  clearTimeout(toastTimer);
  if (!now && undoAction && (el.matches(':hover') || el.contains(document.activeElement))) {
    toastTimer = setTimeout(() => hideToast(e), TOAST_MS);
    return;
  }
  el.classList.remove('wf-toast--on');
  el.querySelector('.wf-toast__action')?.remove();
  undoAction = null;
}

// ---------------------------------------------------------------- loading, saving, switching

/** Shows another workflow; a draft with unsaved changes is given up only when the person agrees. */
async function openWorkflow(key: string): Promise<void> {
  const e = editor;
  if (!e || key === e.saved.key) return;
  if (e.dirty && !(await confirmLeave(e))) return;
  const workflow = e.workflows.find((w) => w.key === key);
  if (workflow) show(e, workflow);
}

function show(e: Editor, workflow: ServerWorkflow, draft: WorkflowInput = toDraft(workflow), dirty = false): void {
  closeMenu();
  clearTimeout(checkTimer);
  // An Undo belongs to the workflow it was offered on.
  if (undoAction) hideToast(e, true);
  e.saved = workflow;
  e.draft = draft;
  e.dirty = dirty;
  e.check = { problems: [], warnings: [] };
  e.selected = null;
  e.panel = 'settings';
  e.alert = null;
  if (location.hash.startsWith('#/workflows')) history.replaceState(null, '', `#/workflows/${encodeURIComponent(workflow.key)}`);
  refresh(e);
  e.canvas?.fit();
  void runCheck(e);
}

/** The model each level means, as saved now; the inspector's Model section shows them. */
async function reloadLevels(e: Editor): Promise<void> {
  let levels: ModelLevels;
  try {
    levels = await e.deps.client.modelLevels();
  } catch {
    return;
  }
  if (editor !== e) return;
  e.levels = levels;
  renderPanel(e);
}

async function reloadList(e: Editor): Promise<void> {
  let workflows: ServerWorkflow[];
  try {
    workflows = dynamicFirst(await e.deps.client.workflows());
  } catch {
    return;
  }
  if (editor !== e) return;
  e.workflows = workflows;
  const fresh = workflows.find((w) => w.key === e.saved.key);
  if (!e.dirty && !fresh && workflows[0]) {
    show(e, workflows[0]);
    return;
  }
  if (!e.dirty && fresh && fresh.version !== e.saved.version) {
    e.saved = fresh;
    e.draft = toDraft(fresh);
    void runCheck(e);
  }
  refresh(e);
}

/** The open workflow as saved now: after a conflict, and for Discard. */
async function reloadWorkflow(e: Editor): Promise<boolean> {
  try {
    const { problems, warnings, ...workflow } = await e.deps.client.workflow(e.saved.key);
    if (editor !== e) return false;
    clearTimeout(checkTimer);
    e.workflows = e.workflows.map((w) => (w.key === workflow.key ? workflow : w));
    e.saved = workflow;
    e.draft = toDraft(workflow);
    e.dirty = false;
    e.alert = null;
    e.check = { problems, warnings };
    refresh(e);
    return true;
  } catch (error) {
    if (editor === e) {
      e.alert = errorAlert(message(error));
      refresh(e);
    }
    return false;
  }
}

function errorAlert(text: string): HTMLElement {
  return h('div', { class: 'cai-error wf-alert', role: 'alert' }, icon('bx-error-circle'), h('span', {}, text));
}

function conflictAlert(e: Editor): HTMLElement {
  const reload = h('button', { type: 'button', class: 'cai-button cai-button--small' }, icon('bx-refresh'), m.workflow_reload());
  reload.addEventListener('click', () => void reloadWorkflow(e));
  return h('div', { class: 'cai-error wf-alert', role: 'alert', 'data-conflict': '' }, icon('bx-error-circle'), h('span', {}, m.workflow_conflict()), reload);
}

async function save(e: Editor): Promise<void> {
  if (e.saved.key === 'dynamic') { await e.dynamic?.save(); return; }
  if (!e.dirty || e.saving) return;
  // Edits made while the save is on its way stay in the draft, unsaved.
  const sent = e.draft;
  const { key } = e.saved;
  e.saving = true;
  renderHeader(e);
  try {
    const saved = await e.deps.client.saveWorkflow(key, sent, e.saved.version);
    if (editor !== e) return;
    e.saving = false;
    e.workflows = e.workflows.map((w) => (w.key === saved.key ? saved : w));
    // The person left that workflow for another one meanwhile: only its tab changes.
    if (e.saved.key !== key) {
      refresh(e);
      return;
    }
    e.saved = saved;
    e.alert = null;
    if (e.draft === sent) {
      clearTimeout(checkTimer);
      e.draft = toDraft(saved);
      e.dirty = false;
      // The runtime refuses a workflow with problems, so the saved one has none; the check runs again for its warnings.
      e.check = { problems: [], warnings: e.check.warnings };
      void runCheck(e);
    }
    refresh(e);
    toast(e, m.workflow_saved({ name: workflowName(saved) }));
    // Marking a work type as this one's default took it from another workflow.
    void reloadList(e);
  } catch (error) {
    if (editor !== e) return;
    e.saving = false;
    if (e.saved.key !== key) {
      renderHeader(e);
      return;
    }
    if (error instanceof ApiError && error.code === 'version_conflict') e.alert = conflictAlert(e);
    else if (error instanceof ApiError && error.code === 'validation_error' && Array.isArray((error.details as { problems?: unknown } | null)?.problems)) {
      e.check = { problems: (error.details as { problems: WorkflowProblem[] }).problems, warnings: e.check.warnings };
      e.alert = null;
    } else e.alert = errorAlert(message(error));
    refresh(e);
  }
}

async function discard(e: Editor): Promise<void> {
  if (e.saved.key === 'dynamic') { await e.dynamic?.reload(); return; }
  if (!(await reloadWorkflow(e))) return;
  toast(e, m.workflow_discarded());
  // The other tabs' work types and step counts may have changed meanwhile too.
  void reloadList(e);
}

/** A copy of the open workflow, with the changes not saved yet carried over to it. */
async function duplicate(e: Editor): Promise<void> {
  const from = draftName(e);
  try {
    const copy = await e.deps.client.createWorkflow(e.saved.key, m.workflow_copy_name({ name: from }).slice(0, NAME_MAX));
    if (editor !== e) return;
    e.workflows = [...e.workflows, copy];
    show(e, copy, e.dirty ? { ...e.draft, name: copy.name, defaultFor: [] } : toDraft(copy), e.dirty);
    toast(e, m.workflow_created({ name: copy.name, from }));
  } catch (error) {
    if (editor !== e) return;
    e.alert = errorAlert(message(error));
    refresh(e);
  }
}

/** A new workflow starts as a copy of Small task. */
async function newWorkflow(): Promise<void> {
  const e = editor;
  if (!e || (e.dirty && !(await confirmLeave(e)))) return;
  const from = e.workflows.find((w) => w.key === 'small') ?? e.saved;
  try {
    const created = await e.deps.client.createWorkflow(from.key, m.workflow_untitled());
    if (editor !== e) return;
    e.workflows = [...e.workflows, created];
    show(e, created);
    toast(e, m.workflow_created({ name: created.name, from: workflowName(from) }));
  } catch (error) {
    if (editor !== e) return;
    e.alert = errorAlert(message(error));
    refresh(e);
  }
}

async function resetWorkflow(e: Editor): Promise<void> {
  const name = draftName(e);
  const key = e.saved.key;
  let fresh: ServerWorkflow | null = null;
  const result = await confirmAction({
    tone: 'delete',
    iconName: 'bx-reset',
    title: m.workflow_reset_title({ name }),
    body: m.workflow_reset_body(),
    confirmLabel: m.workflow_reset_yes(),
    busyLabel: m.workflow_reset_busy(),
    cancelLabel: m.common_cancel(),
    action: async () => {
      try {
        fresh = await e.deps.client.resetWorkflow(key);
        return { ok: true as const };
      } catch (error) {
        return { ok: false as const, reason: message(error) };
      }
    },
  });
  if (!result || !fresh || editor !== e) return;
  const reset: ServerWorkflow = fresh;
  e.workflows = e.workflows.map((w) => (w.key === reset.key ? reset : w));
  show(e, reset);
  toast(e, m.workflow_reset_done({ name: workflowName(reset) }));
}

async function archiveWorkflow(e: Editor): Promise<void> {
  const name = draftName(e);
  const key = e.saved.key;
  const result = await confirmAction({
    tone: 'archive',
    title: m.workflow_archive_title({ name }),
    body: m.workflow_archive_body(),
    confirmLabel: m.workflow_archive_yes(),
    busyLabel: m.workflow_archive_busy(),
    cancelLabel: m.common_cancel(),
    action: async () => {
      try {
        await e.deps.client.archiveWorkflow(key);
        return { ok: true as const };
      } catch (error) {
        return { ok: false as const, reason: message(error) };
      }
    },
  });
  if (!result || editor !== e) return;
  e.workflows = e.workflows.filter((w) => w.key !== key);
  if (e.workflows[0]) show(e, e.workflows[0]);
  toast(e, m.workflow_archived({ name }));
}

function watchUnload(): void {
  if (unloadWatched) return;
  unloadWatched = true;
  window.addEventListener('beforeunload', (event) => {
    if (!editor?.dirty) return;
    event.preventDefault();
    event.returnValue = '';
  });
}
