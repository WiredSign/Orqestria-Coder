/**
 * The Roadmap page (`#/roadmap`, Roadmap design §5): the project's plan in plain words. At the top the
 * goal ("Mit építünk?", edited in place), who it is for and the first version's goal (each a small
 * editor under the goal, never a side panel), and the progress strip; below them the tree. One load
 * per visit, and again (debounced) when the plan or the board changes, but never under a field the
 * person is typing in. A load answered after the project changed is dropped.
 */
import { m } from '@orqestria/i18n';
import { ApiError, type OrqestriaClient, type RoadmapItem, type RoadmapPlan, type RoadmapSnapshot } from '../src/client/api';
import { h } from '../src/dom';
import { renderAiBar, renderElaboration, renderReview, type AiContext } from './roadmap/compose';
import { conflictNotice, conflictVersion, initialOpen, rememberOpen, saveStatus, saveWithRetry } from './roadmap/state';
import { renderDetails } from './roadmap/details';
import { renderLeftovers } from './roadmap/leftovers';
import { openItemMenu, renderArchivedParts } from './roadmap/menu';
import { renderProjectReview } from './roadmap/review';
import { renderStrip } from './roadmap/strip';
import { renderTree, type TreeContext } from './roadmap/tree';
import { showUndo } from './roadmap/undo';
import { renderProjectLeadPanel } from './projectLead';
import { renderMaintenanceConflicts } from './roadmap/maintenance';
import { renderMoodboardPanel } from './moodboard';
import { focusLinkedRecord } from './linkedRecord';

export interface RoadmapPageDeps {
  itemId?: string | undefined;
  client: OrqestriaClient;
  projectId: string | null;
  openWorkItem: (id: string) => void;
  openConversation: (id: string) => void;
  openGit: () => void;
  onProgress?: (percent: number | null) => void;
}

const page: {
  root: HTMLElement | null; deps: RoadmapPageDeps | null; seq: number; snapshot: RoadmapSnapshot | null;
  timer: ReturnType<typeof setTimeout> | null; stale: boolean;
  /** The parts whose "Részletek" are open, for the project they belong to. */
  details: Set<string>; detailsProject: string | null;
  /** The composition under review, and the ones the person closed (an empty plan opens a ready one by itself). */
  review: string | null; reviewClosed: Set<string>;
} = { root: null, deps: null, seq: 0, snapshot: null, timer: null, stale: false, details: new Set(), detailsProject: null, review: null, reviewClosed: new Set() };

const RELOAD_MS = 300;
/** Git events that change what is left unmerged or uncommitted (the Git page's set): only that line reloads. */
const GIT_PREFIXES = ['worktree.', 'integration.']; // i18n-ignore: event types
const GIT_TYPES = new Set(['git.committed', 'git.pushed', 'git.pulled']); // i18n-ignore: event types
const LIVE_PREFIXES = ['roadmap.', 'work_item.', 'run.', 'chat.task_', 'integration.', 'project_review.']; // i18n-ignore: event types
const LIVE_TYPES = new Set(['preview.finished', 'tests.finished', 'project.lead_changed', 'agent.project_deactivated', 'agent.updated', 'agent.deleted']); // i18n-ignore: event types
let leftoversTimer: ReturnType<typeof setTimeout> | null = null;

const holdsDraft = (root: HTMLElement) => Boolean(root.querySelector('[data-editing], [data-dragging]'));

export async function renderRoadmapPage(root: HTMLElement, deps: RoadmapPageDeps): Promise<void> {
  const samePage = page.root === root && page.deps?.projectId === deps.projectId;
  page.root = root;
  page.deps = deps;
  if (samePage && deps.projectId && holdsDraft(root)) {
    page.stale = true;
    return;
  }
  if (!samePage) {
    page.details = new Set();
    page.review = null;
    page.stale = false;
  }
  const seq = (page.seq += 1);
  if (!deps.projectId) {
    page.snapshot = null;
    root.replaceChildren(h('div', { class: 'cai-empty-state' }, h('p', {}, m.roadmap_no_project())));
    return;
  }
  if (root.dataset.projectId !== deps.projectId) root.replaceChildren(h('p', { class: 'rm-loading' }, m.roadmap_loading()));
  root.dataset.projectId = deps.projectId;
  let snapshot: RoadmapSnapshot;
  try {
    snapshot = await deps.client.roadmap(deps.projectId);
  } catch (error) {
    if (seq === page.seq && holdsDraft(root)) { page.stale = true; return; }
    if (seq === page.seq) root.replaceChildren(h('p', { class: 'cai-error', role: 'alert' }, m.roadmap_load_failed({ error: error instanceof Error ? error.message : String(error) })));
    return;
  }
  if (seq !== page.seq) return;
  // A field or drag can start while the request is in flight.
  if (holdsDraft(root)) { page.stale = true; return; }
  page.snapshot = snapshot;
  page.stale = false;
  if (snapshot.progress.total.percent !== null) deps.onProgress?.(snapshot.progress.total.percent);
  else if (snapshot.progress.total.unassessed.length > 0) deps.onProgress?.(0);
  draw(root, deps.projectId, deps, snapshot);
}

/** The page's answer to a runtime event: a reload a moment later, or after the field being edited closes. */
export function roadmapOnEvent(type: string): void {
  if (!page.root || page.root.hidden || !page.deps?.projectId) return;
  if (GIT_TYPES.has(type) || GIT_PREFIXES.some((prefix) => type.startsWith(prefix))) {
    if (leftoversTimer) clearTimeout(leftoversTimer);
    leftoversTimer = setTimeout(() => {
      leftoversTimer = null;
      refreshLeftovers();
    }, RELOAD_MS);
    if (!type.startsWith('integration.')) return; // i18n-ignore: event type
  }
  if (!LIVE_PREFIXES.some((prefix) => type.startsWith(prefix)) && !LIVE_TYPES.has(type)) return;
  if (page.timer) clearTimeout(page.timer);
  page.timer = setTimeout(() => {
    page.timer = null;
    reloadWhenIdle();
  }, RELOAD_MS);
}

/** What is left unmerged or uncommitted, loaded again into the strip of the page drawn now. */
function refreshLeftovers(): void {
  const { root, deps } = page;
  const strip = root?.querySelector<HTMLElement>('.rm-strip');
  if (!root || !deps?.projectId || !strip) return;
  const seq = page.seq;
  deps.client.roadmapLeftovers(deps.projectId).then((leftovers) => {
    if (seq === page.seq) renderLeftovers(strip, leftovers, deps);
  }, () => undefined);
}

/** Reloads now, or marks the page stale while a field is open; closing the field reloads it. */
function reloadWhenIdle(): void {
  if (!page.root || !page.deps) return;
  if (holdsDraft(page.root)) {
    page.stale = true;
    return;
  }
  void renderRoadmapPage(page.root, page.deps);
}

/** Called when a field closes: a reload that waited for it runs now. */
export function editingDone(): void {
  if (page.stale) reloadWhenIdle();
}

function draw(root: HTMLElement, projectId: string, deps: RoadmapPageDeps, snapshot: RoadmapSnapshot): void {
  const tree = h('section', { class: 'rm-tree', 'aria-label': m.shell_nav_roadmap() });
  const strip = h('section', { class: 'rm-strip' });
  const aiSlot = h('div', { class: 'rm-ai-slot' });
  const reviewSlot = h('div', { class: 'rm-review-slot' });
  const archived = h('div', { class: 'rm-archived-slot' });
  const moodboard = h('section', { class: 'mb-panel' });
  const pageError = h('p', { class: 'cai-error rm-page-error', role: 'alert' });
  const lead = h('section', {});
  void renderProjectLeadPanel(lead, { client: deps.client, projectId, mandate: true });
  const projectReview = h('section', { class: 'rm-strip rm-project-review' });
  const content = h('div', { class: 'rm-page' },
    goalSection(projectId, deps.client, snapshot),
    strip,
    renderMaintenanceConflicts(snapshot.maintenance ?? [], deps.openWorkItem),
    lead,
    projectReview,
    aiSlot,
    pageError,
    reviewSlot,
    tree,
    archived,
    moodboard,
  );
  // Never detach the toast: moving the same node still drops its keyboard focus.
  const previous = root.querySelector(':scope > .rm-page');
  if (previous) previous.replaceWith(content);
  else root.replaceChildren(content);
  void renderProjectReview(projectReview, { client: deps.client, projectId, openConversation: deps.openConversation });
  void renderMoodboardPanel(moodboard, { client: deps.client, projectId, onEditingDone: editingDone });
  const reload = () => { if (page.root === root && page.deps?.projectId === projectId) reloadWhenIdle(); };
  // The toast lives on the page's root, outside what a reload redraws, so a reload keeps its Undo.
  const onUndoable = (eventId: number, text: string) => showUndo(root, text, async () => {
    await deps.client.undoRoadmap(projectId, eventId);
    reload();
  });
  renderStrip(strip, { projectId, client: deps.client, items: snapshot.items, planVersion: snapshot.plan.version, progress: snapshot.progress, checking: snapshot.checking, onChanged: reload });
  if (page.detailsProject !== projectId) page.reviewClosed = new Set();
  const compose = snapshot.ai.find((p) => p.kind === 'compose') ?? null;
  const aiCtx: AiContext = {
    projectId,
    client: deps.client,
    items: snapshot.items,
    onChanged: reload,
    openReview: (id) => {
      page.review = id;
      page.reviewClosed.delete(id);
      reload();
    },
    closeReview: () => {
      if (page.review) page.reviewClosed.add(page.review);
      page.review = null;
      reviewSlot.replaceChildren();
      editingDone();
    },
  };
  // A ready draft of an empty plan opens by itself, unless the person closed it.
  const reviewing = compose?.status === 'pending' && compose.payload
    && (page.review === compose.id || (!snapshot.items.length && !page.reviewClosed.has(compose.id)));
  if (reviewing) {
    page.review = compose.id;
    renderReview(reviewSlot, compose, aiCtx);
    // The review holds ticks and new titles: an event's reload waits until it closes.
    reviewSlot.firstElementChild?.setAttribute('data-editing', '');
  } else {
    page.review = null;
    renderAiBar(aiSlot, compose, aiCtx);
  }
  tree.hidden = Boolean(reviewing);
  archived.hidden = Boolean(reviewing);
  const onError = (message: string) => {
    pageError.textContent = message;
  };
  if (page.detailsProject !== projectId) {
    page.details = new Set();
    page.detailsProject = projectId;
  }
  const open = initialOpen(projectId, snapshot.items.filter((i) => i.parentId === null).map((i) => i.id));
  const linked = snapshot.items.find(item => item.id === deps.itemId);
  if (linked) {
    page.details.add(linked.id);
    let parentId = linked.parentId;
    const visited = new Set<string>();
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      open.add(parentId);
      parentId = snapshot.items.find(item => item.id === parentId)?.parentId ?? null;
    }
    rememberOpen(projectId, open);
  }
  function toggleDetails(part: RoadmapItem): void {
    const row = tree.querySelector<HTMLElement>(`[data-id="${CSS.escape(part.id)}"]`);
    if (!row) return;
    if (page.details.has(part.id)) {
      page.details.delete(part.id);
      row.querySelector(':scope > .rm-details-slot')?.remove();
      editingDone();
    } else {
      page.details.add(part.id);
      const details = treeCtx.detailsFor?.(part);
      if (details) row.querySelector(':scope > .rm-row')?.after(details);
    }
  }
  const treeCtx: TreeContext = {
    projectId,
    items: snapshot.items,
    open,
    client: deps.client,
    onChanged: reload,
    onMenu: (item, button) => openItemMenu(item, button, {
      projectId,
      planVersion: snapshot.plan.version,
      client: deps.client,
      items: snapshot.items,
      onChanged: reload,
      onError,
      progress: snapshot.progress.items,
      openConversation: deps.openConversation,
      openWorkItem: deps.openWorkItem,
      onUndoable,
      openDetails: toggleDetails,
    }),
    onToggle: () => undefined,
    onToggleDetails: toggleDetails,
    onEditingDone: editingDone,
    onUndoable,
    proposals: snapshot.proposals,
    thumbnails: snapshot.thumbnails,
    progress: snapshot.progress.items,
    checking: snapshot.checking.running,
    live: snapshot.live,
    elaborationFor: (item) => {
      const pass = snapshot.ai.find((p) => p.kind === 'elaborate' && p.anchorItemId === item.id);
      return pass ? renderElaboration(item, pass, aiCtx) : null;
    },
    detailsFor: (item) => {
      if (!page.details.has(item.id)) return null;
      const box = h('div', { class: 'rm-details-slot' });
      renderDetails(box, item, {
        notes: snapshot.notes.filter((n) => n.itemId === item.id),
        criteria: snapshot.criteria.filter((c) => c.itemId === item.id),
        links: snapshot.links.filter((l) => l.itemId === item.id),
        states: snapshot.progress.criteria,
        notRun: Object.fromEntries((snapshot.checking.last?.notRun ?? []).map((n) => [n.criterionId, n.reason])),
        effect: effectOf(snapshot),
      }, {
        projectId,
        client: deps.client,
        onChanged: reload,
        onEditingDone: editingDone,
        openWorkItem: deps.openWorkItem,
        onClose: () => {
          page.details.delete(item.id);
          box.remove();
          editingDone();
        },
      });
      return box;
    },
  };
  renderTree(tree, treeCtx);
  if (linked) {
    focusLinkedRecord(tree.querySelector<HTMLElement>(`[data-id="${CSS.escape(linked.id)}"] > .rm-row`));
    deps.itemId = undefined;
  }
  renderArchivedParts(archived, snapshot.archived, { projectId, client: deps.client, onChanged: reload, onError });
  // What agents left unmerged or uncommitted: git runs on the runtime, so it comes after the plan.
  const seq = page.seq;
  deps.client.roadmapLeftovers(projectId).then((leftovers) => {
    if (seq === page.seq) renderLeftovers(strip, leftovers, deps);
  }, () => undefined);
}

/** The plan's proven and all committed criteria, by count and by weight, for a new criterion's effect. */
function effectOf(snapshot: RoadmapSnapshot): { verified: number; count: number; verifiedWeight: number; totalWeight: number } {
  const committed = new Set(snapshot.items.filter((i) => i.committed && snapshot.progress.items[i.id]?.chip !== 'idea').map((i) => i.id));
  const counted = snapshot.criteria.filter((c) => committed.has(c.itemId));
  const proven = counted.filter((c) => ['verified', 'confirmed'].includes(snapshot.progress.criteria[c.id]?.state ?? 'open'));
  const weight = (list: typeof counted) => list.reduce((sum, c) => sum + c.weight, 0);
  return { verified: proven.length, count: counted.length, verifiedWeight: weight(proven), totalWeight: weight(counted) };
}

/** Saves part of the plan; a conflict keeps the text and asks; returns the saved plan, or null. */
async function savePlan(client: OrqestriaClient, projectId: string, patch: { goal?: string; audience?: string; releaseGoal?: string }, status: ReturnType<typeof saveStatus>, conflictSlot: HTMLElement, discard?: () => void): Promise<RoadmapPlan | null> {
  const snapshot = page.snapshot!;
  const had = { ...snapshot.plan };
  const attempt = async (expectedVersion: number, quiet = true): Promise<RoadmapPlan | null> => {
    try {
      const plan = await saveWithRetry(() => client.updateRoadmapPlan(projectId, { ...patch, expectedVersion }), status.set);
      snapshot.plan = plan;
      return plan;
    } catch (error) {
      const current = conflictVersion(error);
      // The plan's version moves with every change of the plan; when the texts saved here are still what
      // the page had, nobody changed them: save over the newer version without asking, once.
      const now = (error instanceof ApiError ? (error.details as { current?: Partial<RoadmapPlan> } | null)?.current : undefined) ?? null;
      const untouched = now !== null && (Object.keys(patch) as Array<keyof typeof patch>).every((key) => now[key] === had[key]);
      if (current !== null && quiet && untouched) return attempt(current, false);
      if (current === null) {
        if (!(error instanceof ApiError) || error.code !== 'validation_error') return null;
        status.element.textContent = error.message;
        return null;
      }
      return new Promise((resolve) => {
        conflictSlot.replaceChildren(conflictNotice(
          () => {
            conflictSlot.replaceChildren();
            void attempt(current, false).then(resolve);
          },
          () => {
            conflictSlot.replaceChildren();
            resolve(null);
            discard?.();
            reloadWhenIdle();
          },
        ));
      });
    }
  };
  return attempt(snapshot.plan.version);
}

function goalSection(projectId: string, client: OrqestriaClient, snapshot: RoadmapSnapshot): HTMLElement {
  const status = saveStatus();
  const conflictSlot = h('div', { class: 'rm-conflict-slot' });
  const section = h('section', { class: 'rm-goal' });
  const label = h('div', { class: 'rm-goal__label', id: 'rm-goal-label' }, m.roadmap_goal_label());

  const shown = () => {
    const goal = snapshot.plan.goal;
    const text = h('p', { class: goal ? 'rm-goal__text' : 'rm-goal__text rm-goal__text--empty', role: 'button', tabindex: 0, 'aria-describedby': 'rm-goal-label' }, goal || m.roadmap_goal_empty());
    text.addEventListener('click', edit);
    text.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        edit();
      }
    });
    return text;
  };
  let display: HTMLElement = shown();

  function edit(): void {
    const field = h('textarea', { class: 'rm-goal__field', rows: 2, maxlength: 400, 'aria-label': m.roadmap_goal_field(), 'data-editing': '' });
    field.value = snapshot.plan.goal;
    let closing = false;
    const close = () => {
      const next = shown();
      field.replaceWith(next);
      display = next;
      editingDone();
    };
    const save = async () => {
      if (closing) return;
      closing = true;
      const goal = field.value.trim();
      if (goal === snapshot.plan.goal) return close();
      const saved = await savePlan(client, projectId, { goal }, status, conflictSlot, close);
      if (saved && field.value.trim() === goal) close();
      else closing = false;
    };
    field.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        void save();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        closing = true;
        close();
      }
    });
    field.addEventListener('blur', () => void save());
    display.replaceWith(field);
    display = field;
    field.focus();
  }

  const suggestion = !snapshot.plan.goal && snapshot.goalSuggestion
    ? (() => {
      const use = h('button', { type: 'button', class: 'rm-link' }, m.roadmap_goal_use_suggestion());
      const line = h('p', { class: 'rm-goal__suggestion' }, m.roadmap_goal_suggestion({ text: snapshot.goalSuggestion }), ' ', use);
      use.addEventListener('click', async () => {
        use.disabled = true;
        const saved = await savePlan(client, projectId, { goal: snapshot.goalSuggestion! }, status, conflictSlot);
        if (saved) {
          line.remove();
          const next = shown();
          display.replaceWith(next);
          display = next;
        } else use.disabled = false;
      });
      return line;
    })()
    : null;

  const editor = h('div', { class: 'rm-goal__editor', hidden: true });
  const more = h('div', { class: 'rm-goal__more' });
  const fields: Array<{ key: 'audience' | 'releaseGoal'; label: () => string }> = [
    { key: 'audience', label: () => m.roadmap_audience_button() },
    { key: 'releaseGoal', label: () => m.roadmap_release_goal_button() },
  ];
  for (const { key, label: text } of fields) {
    const button = h('button', { type: 'button', class: 'rm-link', 'aria-expanded': 'false' }, text());
    button.addEventListener('click', () => {
      const open = button.getAttribute('aria-expanded') === 'true';
      for (const b of more.querySelectorAll('button')) b.setAttribute('aria-expanded', 'false');
      if (open) {
        editor.hidden = true;
        editor.replaceChildren();
        editingDone();
        return;
      }
      button.setAttribute('aria-expanded', 'true');
      const area = h('textarea', { rows: 3, maxlength: 5000, 'aria-label': text(), 'data-editing': '' });
      area.value = snapshot.plan[key];
      const save = h('button', { type: 'button', class: 'cai-button cai-button--primary' }, m.roadmap_save());
      const cancel = h('button', { type: 'button', class: 'cai-button' }, m.roadmap_cancel());
      const shut = () => {
        editor.hidden = true;
        editor.replaceChildren();
        button.setAttribute('aria-expanded', 'false');
        button.focus();
        editingDone();
      };
      cancel.addEventListener('click', shut);
      save.addEventListener('click', async () => {
        save.disabled = true;
        const value = area.value.trim();
        const saved = await savePlan(client, projectId, { [key]: value }, status, conflictSlot, shut);
        save.disabled = false;
        if (saved && area.value.trim() === value) shut();
      });
      editor.replaceChildren(area, h('div', { class: 'rm-goal__actions' }, save, cancel));
      editor.hidden = false;
      area.focus();
    });
    more.append(button);
  }

  section.append(label, display, suggestion ?? '', more, editor, status.element, conflictSlot);
  return section;
}
