/**
 * The Roadmap's tree (Roadmap design §5.2–5.4): nested lists, one row per part (an arrow when it has
 * parts under it, the title, a chip, the "⋯" button), a thin line along each level's children. Only
 * open branches are in the DOM. A click on the arrow folds; a click on the row's empty space opens or
 * closes its details (folds when the page offers none); a click on the title edits it in place (spec R03). "+ Ide írok" closes each open group and adds an
 * idea there; a leaf's quiet "+" adds a part under it (at depth four it offers a sibling or a note);
 * "+ Új fő rész" adds a committed main part. A save that fails keeps what the person typed.
 */
import { getLocale, m } from '@orqestria/i18n';
import { ApiError, type ItemProgress, type LiveState, type OrqestriaClient, type RoadmapIdeaProposal, type RoadmapItem, type RowChip } from '../../src/client/api';
import { h } from '../../src/dom';
import { startDrag } from './drag';
import { conflictNotice, conflictVersion, rememberOpen, saveStatus, saveWithRetry } from './state';
import { renderThumbs } from './thumbnails';

export interface TreeContext {
  projectId: string;
  items: RoadmapItem[];
  open: Set<string>;
  client: OrqestriaClient;
  /** The plan changed here (a part added): the page loads it again. */
  onChanged: () => void;
  onMenu: (item: RoadmapItem, button: HTMLButtonElement) => void;
  onToggle: (open: Set<string>) => void;
  /** A field closed: a reload that waited for it may run. */
  onEditingDone?: () => void;
  /** The waits between save retries (tests shorten them). */
  saveWaits?: number[];
  /** What opens under a part's row on request ("Részletek"), or null. */
  detailsFor?: (item: RoadmapItem) => HTMLElement | null;
  /** A click on the row's empty space: opens or closes the part's details. */
  onToggleDetails?: (item: RoadmapItem) => void;
  /** An AI pass working the part out ("Segíts kidolgozni"), shown under its row, or null. */
  elaborationFor?: (item: RoadmapItem) => HTMLElement | null;
  /** Agents' pending ideas: dashed rows under their part (or among the main parts). */
  proposals?: RoadmapIdeaProposal[];
  /** Per part, the pictures of its linked work's latest try-out (attachment ids). */
  thumbnails?: Record<string, string[]>;
  /** Per part, its percentage and chip (the runtime's progress.ts). */
  progress?: Record<string, ItemProgress>;
  /** The parts a check run is checking now. */
  checking?: string[];
  /** Per part with work on it: who works on it, or what waits for the person (the runtime's live.ts). */
  live?: Record<string, LiveState>;
  /** A change the toast may undo ("Visszavonás"): its event and what the toast says. */
  onUndoable?: (eventId: number, text: string) => void;
}

const WAITING: Record<NonNullable<LiveState['waiting']>, () => string> = {
  blocked: () => m.roadmap_chip_waiting_blocked(),
  approval: () => m.roadmap_chip_waiting_approval(),
  hub: () => m.roadmap_chip_waiting_hub(),
  unmerged: () => m.roadmap_chip_waiting_unmerged(),
};

const CHIPS: Record<RowChip, { className: string; text: () => string }> = {
  idea: { className: 'rm-chip--idea', text: () => m.roadmap_chip_idea() },
  planned: { className: 'rm-chip--planned', text: () => m.roadmap_chip_planned() },
  unassessed: { className: 'rm-chip--unassessed', text: () => m.roadmap_chip_unassessed() },
  awaiting: { className: 'rm-chip--awaiting', text: () => m.roadmap_chip_awaiting() },
  verified: { className: 'rm-chip--verified', text: () => m.roadmap_chip_verified() },
  confirmed: { className: 'rm-chip--confirmed', text: () => m.roadmap_chip_confirmed() },
};

const MAX_DEPTH = 4;
const TITLE_MAX = 200;

type AddMode =
  | { kind: 'idea'; parentId: string }
  | { kind: 'main' }
  | { kind: 'note'; itemId: string };

export function renderTree(container: HTMLElement, ctx: TreeContext): void {
  const children = new Map<string | null, RoadmapItem[]>();
  const ideas = new Map<string | null, RoadmapIdeaProposal[]>();
  const index = () => {
    children.clear();
    ideas.clear();
    const live = new Set(ctx.items.map((x) => x.id));
    for (const p of ctx.proposals ?? []) {
      if (p.status !== 'pending') continue;
      const at = p.anchorItemId && live.has(p.anchorItemId) ? p.anchorItemId : null;
      ideas.set(at, [...(ideas.get(at) ?? []), p]);
    }
    for (const item of ctx.items) {
      const list = children.get(item.parentId) ?? [];
      list.push(item);
      children.set(item.parentId, list);
    }
  };

  const draw = (focus?: string) => {
    index();
    const newMain = h('button', { type: 'button', class: 'rm-newmain' }, m.roadmap_add_main());
    newMain.addEventListener('click', () => addBox({ kind: 'main' }, newMain));
    const top = children.get(null) ?? [];
    container.replaceChildren(
      top.length || ideasUnder(null).length ? level(null, 1) : h('p', { class: 'rm-empty' }, m.roadmap_empty_plan()),
      newMain,
    );
    if (focus) container.querySelector<HTMLElement>(focus)?.focus();
  };

  const done = () => ctx.onEditingDone?.();

  function level(parentId: string | null, depth: number): HTMLUListElement {
    const list = h('ul', { class: 'rm-lvl' });
    for (const item of children.get(parentId) ?? []) list.append(node(item, depth));
    for (const idea of ideasUnder(parentId)) list.append(proposalRow(idea));
    if (parentId !== null) {
      const add = h('button', { type: 'button', class: 'rm-add' }, m.roadmap_add_here());
      const holder = h('li', { class: 'rm-add-row' }, add);
      add.addEventListener('click', () => addBox({ kind: 'idea', parentId }, add));
      list.append(holder);
    }
    return list;
  }

  function node(item: RoadmapItem, depth: number): HTMLLIElement {
    const kids = children.get(item.id) ?? [];
    const open = kids.length > 0 && ctx.open.has(item.id);
    const li = h('li', { class: `rm-item rm-item--l${depth}`, 'data-id': item.id });
    li.append(row(item, depth, kids.length > 0, open));
    if (ctx.checking?.includes(item.id)) li.append(h('p', { class: 'rm-checking', role: 'status' }, h('span', { class: 'rm-ai__spinner', 'aria-hidden': 'true' }), m.roadmap_checking()));
    const elaboration = ctx.elaborationFor?.(item);
    if (elaboration) li.append(elaboration);
    const details = ctx.detailsFor?.(item);
    if (details) li.append(details);
    if (open) li.append(level(item.id, depth + 1));
    else if (!kids.length && ideasUnder(item.id).length) li.append(h('ul', { class: 'rm-lvl' }, ...ideasUnder(item.id).map(proposalRow)));
    else if (!kids.length && item.kind === 'group') {
      // An empty group asks what goes in it, with the field to add it.
      const add = h('button', { type: 'button', class: 'rm-add' }, m.roadmap_add_here());
      add.addEventListener('click', () => addBox({ kind: 'idea', parentId: item.id }, add));
      li.append(h('ul', { class: 'rm-lvl' }, h('li', { class: 'rm-add-row' }, h('p', { class: 'rm-empty' }, m.roadmap_empty_group()), add)));
    }
    return li;
  }

  function row(item: RoadmapItem, depth: number, hasChildren: boolean, open: boolean): HTMLElement {
    const el = h('div', { class: 'rm-row' });
    // Dragging is the pointer's way; "Mozgatás…" in the menu is the keyboard's.
    const handle = h('span', { class: 'rm-handle', 'aria-hidden': 'true', title: m.roadmap_drag_handle() }, '⠿');
    handle.addEventListener('pointerdown', (event) => {
      event.stopPropagation();
      startDrag(event, item, { projectId: ctx.projectId, items: ctx.items, client: ctx.client, container, onChanged: ctx.onChanged, onFinished: done, ...(ctx.onUndoable ? { onUndoable: ctx.onUndoable } : {}) });
    });
    el.append(handle);
    if (hasChildren) {
      const chev = h('button', { type: 'button', class: 'rm-chev', 'aria-expanded': String(open), 'aria-label': m.roadmap_toggle({ title: item.title }) }, '▾');
      chev.addEventListener('click', (event) => {
        event.stopPropagation();
        toggle(item);
      });
      el.append(chev);
    } else el.append(h('span', { class: 'rm-chev rm-chev--none', 'aria-hidden': 'true' }));
    const title = h('span', { class: 'rm-title', role: 'button', tabindex: 0 }, item.title);
    title.addEventListener('click', (event) => {
      event.stopPropagation();
      editTitle(item, el, title);
    });
    title.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        editTitle(item, el, title);
      }
    });
    el.append(title);
    const pictures = ctx.thumbnails && Object.hasOwn(ctx.thumbnails, item.id) ? ctx.thumbnails[item.id] ?? [] : [];
    if (pictures.length) el.append(renderThumbs(item.title, pictures, ctx.client));
    if (!hasChildren) {
      const plus = h('button', { type: 'button', class: 'rm-add-child', 'aria-label': m.roadmap_add_child({ title: item.title }), title: m.roadmap_add_child({ title: item.title }) }, '+');
      plus.addEventListener('click', (event) => {
        event.stopPropagation();
        addUnder(item, depth, el);
      });
      el.append(plus);
    }
    const measured = ctx.progress && Object.hasOwn(ctx.progress, item.id) ? ctx.progress[item.id]! : null;
    const look = CHIPS[item.committed ? measured?.chip ?? 'planned' : 'idea'];
    // What waits for the person comes first, then the work running on it, then how much is proven.
    const live = item.committed && measured?.chip !== 'idea' && ctx.live && Object.hasOwn(ctx.live, item.id) ? ctx.live[item.id]! : null;
    const titled = live?.workTitle ? { title: live.workTitle } : {};
    const chip = !live ? h('span', { class: `rm-chip ${look.className}` }, look.text())
      : live.waiting ? h('span', { class: 'rm-chip rm-chip--waiting', ...titled }, WAITING[live.waiting]())
      : h('span', { class: 'rm-chip rm-chip--working', ...titled }, m.roadmap_chip_working());
    const agent = live && !live.waiting && live.working ? h('span', { class: 'rm-agent' }, m.roadmap_agent_working({ agent: live.working })) : null;
    // A part with criteria in the plan shows how much of it is proven.
    const mini = measured && measured.percent !== null && item.committed
      ? h('span', { class: 'rm-mini', title: m.roadmap_row_counts({ verified: measured.verified, count: measured.count }) },
        h('span', { class: 'rm-mini__bar', 'aria-hidden': 'true' }, h('span', { class: 'rm-mini__fill', style: `width: ${measured.percent}%` })), // i18n-ignore: a CSS width
        h('span', { class: 'rm-mini__pct' }, new Intl.NumberFormat(getLocale(), { style: 'percent' }).format(measured.percent / 100)))
      : null;
    const dots = h('button', { type: 'button', class: 'rm-dots', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': m.roadmap_menu({ title: item.title }) }, '⋯');
    dots.addEventListener('click', (event) => {
      event.stopPropagation();
      ctx.onMenu(item, dots);
    });
    el.append(h('span', { class: 'rm-right' }, agent ?? '', mini ?? '', chip, dots));
    el.addEventListener('click', (event) => {
      if ((event.target as HTMLElement).closest('input, textarea, button, .rm-title, .rm-handle')) return;
      if (ctx.onToggleDetails) ctx.onToggleDetails(item);
      else if (hasChildren) toggle(item);
    });
    return el;
  }

  /** The pending ideas anchored to a part, or to the top when the anchor is null or no longer a live part. */
  function ideasUnder(parentId: string | null): RoadmapIdeaProposal[] {
    return ideas.get(parentId) ?? [];
  }

  function proposalRow(idea: RoadmapIdeaProposal): HTMLLIElement {
    const accept = h('button', { type: 'button', class: 'rm-link' }, m.roadmap_proposal_accept());
    const dismiss = h('button', { type: 'button', class: 'rm-link' }, m.roadmap_proposal_dismiss());
    const decide = (run: () => Promise<unknown>) => async () => {
      accept.disabled = dismiss.disabled = true;
      try {
        await run();
        ctx.onChanged();
      } catch {
        accept.disabled = dismiss.disabled = false;
      }
    };
    accept.addEventListener('click', decide(() => ctx.client.acceptRoadmapIdea(ctx.projectId, idea.id)));
    dismiss.addEventListener('click', decide(() => ctx.client.dismissRoadmapIdea(ctx.projectId, idea.id)));
    return h('li', { class: 'rm-proposal' },
      h('span', { class: 'rm-proposal__title' }, idea.title),
      h('span', { class: 'rm-proposal__by', ...(idea.reason ? { title: idea.reason } : {}) }, m.roadmap_proposal_by({ agent: idea.createdBy })),
      h('span', { class: 'rm-right' }, accept, dismiss));
  }

  function toggle(item: RoadmapItem): void {
    if (ctx.open.has(item.id)) ctx.open.delete(item.id);
    else ctx.open.add(item.id);
    rememberOpen(ctx.projectId, ctx.open);
    ctx.onToggle(new Set(ctx.open));
    const li = container.querySelector<HTMLElement>(`[data-id="${CSS.escape(item.id)}"]`);
    const arrow = li?.querySelector<HTMLElement>(':scope > .rm-row .rm-chev');
    const expanded = ctx.open.has(item.id);
    arrow?.setAttribute('aria-expanded', String(expanded));
    const children = li?.querySelector<HTMLElement>(':scope > .rm-lvl');
    if (expanded) {
      if (children) children.hidden = false;
      else li?.append(level(item.id, depthOf(item.id) + 1));
    } else if (children) {
      // Collapsing one branch must not discard fields in it or redraw another branch's draft.
      if (children.querySelector('[data-editing]')) children.hidden = true;
      else children.remove();
    }
    arrow?.focus();
  }

  function depthOf(id: string): number {
    let depth = 1;
    for (let parent = ctx.items.find((x) => x.id === id)?.parentId; parent; parent = ctx.items.find((x) => x.id === parent)?.parentId) depth += 1;
    return depth;
  }

  /** A leaf's "+": a field under it, or at depth four the choice of a sibling or a note. */
  function addUnder(item: RoadmapItem, depth: number, rowEl: HTMLElement): void {
    const li = rowEl.parentElement!;
    li.querySelector(':scope > .rm-lvl')?.remove();
    const slot = h('li', { class: 'rm-add-row' });
    li.append(h('ul', { class: 'rm-lvl' }, slot));
    if (depth < MAX_DEPTH) {
      const anchor = h('span');
      slot.append(anchor);
      addBox({ kind: 'idea', parentId: item.id }, anchor);
      return;
    }
    const beside = h('button', { type: 'button', class: 'rm-link' }, m.roadmap_add_beside());
    const note = h('button', { type: 'button', class: 'rm-link' }, m.roadmap_write_note());
    const message = h('p', { class: 'rm-limit' }, m.roadmap_depth_limit(), ' ', beside, ' · ', note);
    beside.addEventListener('click', () => addBox({ kind: 'idea', parentId: item.parentId! }, message));
    note.addEventListener('click', () => addBox({ kind: 'note', itemId: item.id }, message));
    slot.append(message);
  }

  /** Puts the field that adds an idea, a main part or a note where `replaced` was, focused; Mégse puts it back. */
  function addBox(mode: AddMode, replaced: HTMLElement): void {
    const placeholder = mode.kind === 'main' ? m.roadmap_add_main_placeholder() : mode.kind === 'note' ? m.roadmap_note_placeholder() : m.roadmap_add_placeholder();
    const field = h('textarea', { rows: 2, maxlength: 5000, placeholder, 'aria-label': placeholder, 'data-editing': '' });
    const submit = h('button', { type: 'button', class: 'cai-button cai-button--primary' }, m.roadmap_add_submit());
    const cancel = h('button', { type: 'button', class: 'cai-button' }, m.roadmap_cancel());
    const status = saveStatus();
    const box = h('div', { class: 'rm-addbox' }, field, h('div', { class: 'rm-addbox__actions' }, submit, cancel, status.element));
    let key = ctx.client.roadmapKey();
    let busy = false;
    const close = () => {
      box.replaceWith(replaced);
      done();
    };
    const send = async () => {
      const text = field.value.trim();
      if (busy) return;
      if (!text) {
        field.focus();
        return;
      }
      busy = true;
      submit.disabled = true;
      try {
        const saved = await saveWithRetry<unknown>(() => {
          if (mode.kind === 'note') return ctx.client.addRoadmapNote(ctx.projectId, mode.itemId, text, key);
          if (mode.kind === 'main') return ctx.client.createRoadmapItem(ctx.projectId, { parentId: null, ...ideaFrom(text), committed: true, kind: 'group' }, key);
          return ctx.client.createRoadmapItem(ctx.projectId, { parentId: mode.parentId, ...ideaFrom(text), committed: false }, key);
        }, status.set, ctx.saveWaits);
        if (field.value.trim() === text) {
          box.remove();
          done();
        } else {
          key = ctx.client.roadmapKey();
          busy = false;
          submit.disabled = false;
        }
        const eventId = (saved as { eventId?: unknown } | null)?.eventId;
        if (mode.kind !== 'note' && typeof eventId === 'number') ctx.onUndoable?.(eventId, m.roadmap_undo_added());
        ctx.onChanged();
      } catch (error) {
        // The text stays in the field; the status line says the save failed, or what the runtime refused.
        if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.code !== 'version_conflict') status.element.textContent = error.message;
        busy = false;
        submit.disabled = false;
      }
    };
    submit.addEventListener('click', () => void send());
    cancel.addEventListener('click', close);
    field.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        void send();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        close();
      }
    });
    replaced.replaceWith(box);
    field.focus();
  }

  function editTitle(item: RoadmapItem, rowEl: HTMLElement, title: HTMLElement): void {
    const field = h('input', { type: 'text', class: 'rm-title-field', maxlength: TITLE_MAX, 'aria-label': m.roadmap_title_field(), 'data-editing': '' });
    field.value = item.title;
    const status = saveStatus();
    const error = h('span', { class: 'rm-field-error', role: 'alert' });
    const conflictSlot = h('span', { class: 'rm-conflict-slot' });
    const retry = h('button', { type: 'button', class: 'rm-link', hidden: true }, m.roadmap_retry());
    const extras = h('span', { class: 'rm-row__extras' }, error, status.element, retry, conflictSlot);
    let saving = false;
    let closed = false;

    const close = (focus = true) => {
      if (closed) return;
      closed = true;
      title.textContent = ctx.items.find((x) => x.id === item.id)?.title ?? item.title;
      field.replaceWith(title);
      extras.remove();
      if (focus) title.focus();
      done();
    };
    const attempt = async (value: string, expectedVersion: number): Promise<void> => {
      saving = true;
      retry.hidden = true;
      try {
        const saved = await saveWithRetry(() => ctx.client.updateRoadmapItem(ctx.projectId, item.id, { title: value, expectedVersion }), status.set, ctx.saveWaits);
        const at = ctx.items.findIndex((x) => x.id === item.id);
        Object.assign(item, saved);
        if (at >= 0) ctx.items[at] = item;
        if (field.value.trim() === value) close();
        else saving = false;
      } catch (err) {
        saving = false;
        const current = conflictVersion(err);
        if (current !== null) {
          status.set(null);
          conflictSlot.replaceChildren(conflictNotice(
            () => {
              conflictSlot.replaceChildren();
              void attempt(field.value.trim(), current);
            },
            () => {
              close();
              ctx.onChanged();
            },
          ));
          return;
        }
        retry.hidden = false;
      }
    };
    const save = () => {
      if (saving || closed) return;
      const value = field.value.trim();
      if (!value) {
        error.textContent = m.roadmap_title_required();
        field.focus();
        return;
      }
      error.textContent = '';
      if (value === item.title) return close();
      void attempt(value, item.version);
    };
    retry.addEventListener('click', save);
    field.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        save();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        close();
      }
    });
    field.addEventListener('blur', () => {
      if (closed) return;
      if (field.value.trim()) save();
      else error.textContent = m.roadmap_title_required();
    });
    title.replaceWith(field);
    rowEl.append(extras);
    field.focus();
    // Renaming replaces the title: what is typed first takes its place; an arrow key keeps it.
    field.select();
  }

  draw();
}

/** A free text as an idea: short and on one line, it is the title; else its first line is, and all of it the description. */
function ideaFrom(text: string): { title: string; description?: string } {
  if (text.length <= TITLE_MAX && !text.includes('\n')) return { title: text };
  const first = text.split('\n')[0]!.trim();
  const title = first.length <= TITLE_MAX ? first : `${first.slice(0, TITLE_MAX - 1).replace(/\s+\S*$/, '')}…`;
  return { title, description: text };
}
