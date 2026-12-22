/**
 * A part's "⋯" menu (Roadmap design §5.5): Részletek; for an idea Tervbe emelem and Jegyzetként
 * megtartom; for a part with criteria Ellenőrizzük most and Kipróbáltam, működik; Segíts kidolgozni
 * (an AI pass, compose.ts shows its answer); Mozgatás…; Archiválás. A menu button: arrow keys move, Escape closes and
 * gives the focus back, a click elsewhere closes it; nothing needs hovering. Archiving asks first and
 * says how many parts go with it, and when a committed part goes, that it changes the plan. The
 * archived parts are listed at the bottom of the page, each with Visszaállítás.
 */
import { getLocale, m } from '@orqestria/i18n';
import type { ArchivedPart, ItemProgress, OrqestriaClient, RoadmapItem } from '../../src/client/api';
import { h } from '../../src/dom';
import { confirmAction } from '../../src/render/confirmDialog';
import { openMoveDialog } from './moveDialog';

export interface MenuContext {
  projectId: string;
  planVersion: number;
  client: OrqestriaClient;
  items: RoadmapItem[];
  /** The plan changed: the page loads it again. */
  onChanged: () => void;
  openDetails: (item: RoadmapItem) => void;
  /** A change the runtime refused, in its words. */
  onError?: (message: string) => void;
  /** Per part, how many committed criteria it has (Ellenőrizzük most and Kipróbáltam need one). */
  progress?: Record<string, ItemProgress>;
  /** Opens a Hub conversation ("Elkészíttetem" lands there). */
  openConversation?: (id: string) => void;
  /** Opens a work item (the open work "Elkészíttetem" shows first). */
  openWorkItem?: (id: string) => void;
  reducedMotion?: boolean;
  /** A change the toast may undo ("Visszavonás"). */
  onUndoable?: (eventId: number, text: string) => void;
}

let open: { menu: HTMLElement; anchor: HTMLButtonElement; outside: (event: MouseEvent) => void } | null = null;

/**
 * "Elkészíttetem" (Roadmap design C13): the Hub opens on the part's task, a new one or the one already
 * open; open work on the part is shown first, with "Megnyitom" and "Mégis újat kérek".
 */
async function make(item: RoadmapItem, ctx: MenuContext, force: boolean): Promise<void> {
  let result;
  try {
    result = await ctx.client.makeRoadmapItem(ctx.projectId, item.id, force);
  } catch (error) {
    ctx.onError?.(error instanceof Error ? error.message : String(error));
    return;
  }
  if ('started' in result) {
    ctx.openConversation?.(result.started.conversationId);
    return;
  }
  if (result.open.task) {
    ctx.openConversation?.(result.open.task.conversationId);
    return;
  }
  const first = result.open.work[0]!;
  await confirmAction({
    tone: 'archive',
    iconName: 'bx-hard-hat',
    title: m.roadmap_make_open_title({ title: first.title }),
    body: m.roadmap_make_open_body(),
    confirmLabel: m.roadmap_make_new_anyway(),
    busyLabel: m.roadmap_make_busy(),
    cancelLabel: m.roadmap_cancel(),
    ...(ctx.reducedMotion !== undefined ? { reducedMotion: ctx.reducedMotion } : {}),
    content: (controls) => {
      const openIt = h('button', { type: 'button', class: 'cai-button' }, m.roadmap_make_open_it());
      openIt.addEventListener('click', () => {
        controls.cancel();
        ctx.openWorkItem?.(first.workItemId);
      });
      return h('div', { class: 'rm-make-open' }, h('ul', {}, ...result.open.work.map((w) => h('li', {}, w.title))), openIt);
    },
    action: async () => {
      const again = await ctx.client.makeRoadmapItem(ctx.projectId, item.id, true);
      const conversation = 'started' in again ? again.started.conversationId : again.open.task?.conversationId;
      if (conversation) ctx.openConversation?.(conversation);
      return { ok: true as const };
    },
  });
}

/** Closes the open menu; `focusAnchor` gives the focus back to its "⋯" button. */
export function closeItemMenu(focusAnchor = false): void {
  if (!open) return;
  const { menu, anchor, outside } = open;
  open = null;
  document.removeEventListener('click', outside, true);
  menu.remove();
  anchor.setAttribute('aria-expanded', 'false');
  if (focusAnchor) anchor.focus();
}

export function openItemMenu(item: RoadmapItem, anchor: HTMLButtonElement, ctx: MenuContext): void {
  closeItemMenu();
  const hasChildren = ctx.items.some((x) => x.parentId === item.id);
  const run = (action: () => Promise<unknown>) => async () => {
    closeItemMenu();
    try {
      await action();
      ctx.onChanged();
    } catch (error) {
      ctx.onError?.(error instanceof Error ? error.message : String(error));
    }
  };
  const entries: Array<[string, () => void]> = [[m.roadmap_menu_details(), () => {
    closeItemMenu();
    ctx.openDetails(item);
  }]];
  if (!item.committed) {
    entries.push([m.roadmap_menu_commit(), run(() => ctx.client.updateRoadmapItem(ctx.projectId, item.id, { committed: true, expectedVersion: item.version }))]);
    if (item.parentId !== null && !hasChildren) entries.push([m.roadmap_menu_keep_as_note(), run(() => ctx.client.keepRoadmapItemAsNote(ctx.projectId, item.id, item.version))]);
  }
  const measured = ctx.progress && Object.hasOwn(ctx.progress, item.id) ? ctx.progress[item.id]! : null;
  if (item.committed && measured && measured.count > 0) {
    entries.push([m.roadmap_menu_check(), run(() => ctx.client.checkRoadmap(ctx.projectId, [item.id]))]);
    entries.push([m.roadmap_menu_confirm(), () => {
      closeItemMenu();
      void confirmPart(item, measured.count, ctx);
    }]);
  }
  if (item.committed) entries.push([m.roadmap_menu_make(), () => {
    closeItemMenu();
    void make(item, ctx, false);
  }]);
  entries.push([m.roadmap_menu_elaborate(), run(() => ctx.client.elaborateRoadmapItem(ctx.projectId, item.id))]);
  entries.push([m.roadmap_menu_move(), () => {
    closeItemMenu();
    openMoveDialog(item, ctx.items, ctx);
  }]);
  entries.push([m.roadmap_menu_archive(), () => {
    closeItemMenu();
    void archive(item, ctx);
  }]);

  const buttons = entries.map(([label, action]) => {
    const b = h('button', { type: 'button', role: 'menuitem', tabindex: -1, class: 'rm-menu__item' }, label);
    b.addEventListener('click', (event) => {
      event.stopPropagation();
      action();
    });
    return b;
  });
  const menu = h('div', { class: 'rm-menu', role: 'menu', 'aria-label': m.roadmap_menu({ title: item.title }) }, ...buttons);
  menu.addEventListener('keydown', (event) => {
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const go = (i: number) => buttons[(i + buttons.length) % buttons.length]!.focus();
    if (event.key === 'ArrowDown') go(at + 1);
    else if (event.key === 'ArrowUp') go(at - 1);
    else if (event.key === 'Home') go(0);
    else if (event.key === 'End') go(buttons.length - 1);
    else if (event.key === 'Escape') closeItemMenu(true);
    else if (event.key === 'Tab') closeItemMenu();
    else return;
    event.preventDefault();
  });
  const outside = (event: MouseEvent) => {
    if (!menu.contains(event.target as Node) && event.target !== anchor) closeItemMenu();
  };
  anchor.insertAdjacentElement('afterend', menu);
  anchor.setAttribute('aria-expanded', 'true');
  open = { menu, anchor, outside };
  document.addEventListener('click', outside, true);
  buttons[0]!.focus();
}

/** A personal confirmation covers every committed criterion in the part's subtree. */
async function confirmPart(item: RoadmapItem, count: number, ctx: MenuContext): Promise<void> {
  const result = await confirmAction({
    tone: 'archive',
    iconName: 'bx-check-double',
    title: m.roadmap_confirm_title({ title: item.title }),
    body: m.roadmap_confirm_body({ count }),
    confirmLabel: m.roadmap_menu_confirm(),
    busyLabel: m.roadmap_confirm_busy(),
    cancelLabel: m.roadmap_cancel(),
    ...(ctx.reducedMotion !== undefined ? { reducedMotion: ctx.reducedMotion } : {}),
    action: async () => {
      try { await ctx.client.confirmRoadmapItem(ctx.projectId, item.id, ctx.planVersion); return { ok: true }; }
      catch (error) { return { ok: false, reason: error instanceof Error ? error.message : String(error) }; }
    },
  });
  if (result) ctx.onChanged();
}

/** "Archiválás": asks first, with how many parts go along and whether the plan changes. */
async function archive(item: RoadmapItem, ctx: MenuContext): Promise<void> {
  const below = descendants(item.id, ctx.items);
  const body = [
    below ? m.roadmap_archive_with_children({ count: below }) : '',
    item.committed ? m.roadmap_archive_committed() : '',
    m.roadmap_archive_body(),
  ].filter(Boolean).join(' ');
  const result = await confirmAction({
    tone: 'archive',
    title: m.roadmap_archive_title({ title: item.title }),
    body,
    confirmLabel: m.roadmap_menu_archive(),
    busyLabel: m.roadmap_archiving(),
    cancelLabel: m.roadmap_cancel(),
    ...(ctx.reducedMotion ? { reducedMotion: true } : {}),
    action: async () => {
      try {
        const done = await ctx.client.archiveRoadmapItem(ctx.projectId, item.id, item.version);
        if (typeof done?.eventId === 'number') ctx.onUndoable?.(done.eventId, m.roadmap_undo_archived());
        return { ok: true };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    },
  });
  if (result) ctx.onChanged();
}

function descendants(id: string, items: RoadmapItem[]): number {
  let count = 0;
  const walk = (parentId: string) => {
    for (const x of items) {
      if (x.parentId === parentId) {
        count += 1;
        walk(x.id);
      }
    }
  };
  walk(id);
  return count;
}

/** "Archivált részek" at the bottom of the page; nothing when no part is archived. */
export function renderArchivedParts(container: HTMLElement, parts: ArchivedPart[], ctx: Pick<MenuContext, 'projectId' | 'client' | 'onChanged' | 'onError'>): void {
  if (!parts.length) {
    container.replaceChildren();
    return;
  }
  const date = new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' });
  const rows = parts.map((part) => {
    const restore = h('button', { type: 'button', class: 'rm-link' }, m.roadmap_restore());
    restore.addEventListener('click', async () => {
      restore.disabled = true;
      try {
        await ctx.client.restoreRoadmapItem(ctx.projectId, part.id);
        ctx.onChanged();
      } catch (error) {
        restore.disabled = false;
        ctx.onError?.(error instanceof Error ? error.message : String(error));
      }
    });
    return h('li', { class: 'rm-archived__row' },
      h('span', { class: 'rm-archived__title' }, part.title),
      h('span', { class: 'rm-archived__meta' }, m.roadmap_archived_count({ count: part.count }), ' · ', h('time', { datetime: part.archivedAt }, date.format(new Date(part.archivedAt)))),
      restore);
  });
  container.replaceChildren(h('section', { class: 'rm-archived' }, h('h2', { class: 'rm-archived__heading' }, m.roadmap_archived_heading()), h('ul', { class: 'rm-archived__list' }, ...rows)));
}
