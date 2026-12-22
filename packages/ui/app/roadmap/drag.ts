/**
 * Drag with a handle (Roadmap design §5.6, spec R07): the handle on the left of a row starts it, an
 * insertion line on the row under the pointer shows where the part would go (above it, below it, or
 * inside it), and a target the "Mozgatás…" dialog would disable says why instead. Mouse and touch go
 * through pointer events; the dialog stays the keyboard way. The runtime checks the same rules again.
 */
import { m } from '@orqestria/i18n';
import type { OrqestriaClient, RoadmapItem } from '../../src/client/api';
import { validTargets } from './moveDialog';

export type DropZone = 'before' | 'after' | 'inside';
export type Placement = { parentId: string | null; position: number };

/** How far the pointer goes before a press becomes a drag. */
const START_PX = 4;
const CLASSES = ['rm-row--drop-before', 'rm-row--drop-after', 'rm-row--drop-inside', 'rm-row--drop-refused'];

/** The top quarter of a row puts the part above it, the bottom quarter below it, the rest inside it. */
export function zoneOf(rect: { top: number; height: number }, y: number): DropZone {
  const at = (y - rect.top) / (rect.height || 1);
  return at < 0.25 ? 'before' : at > 0.75 ? 'after' : 'inside';
}

/**
 * Where dropping `dragId` on `overId` puts it: the new parent and the position among its new siblings
 * (counted without the part, as the runtime's move counts them); the dialog's reason when it may not go
 * there; null when it would stay where it is.
 */
export function dropPlacement(items: RoadmapItem[], dragId: string, overId: string, zone: DropZone): Placement | { refused: 'self' | 'too_deep' } | null {
  const dragged = items.find((x) => x.id === dragId);
  const over = items.find((x) => x.id === overId);
  if (!dragged || !over) return null;
  if (overId === dragId) return zone === 'inside' ? { refused: 'self' } : null;
  const parentId = zone === 'inside' ? over.id : over.parentId;
  const siblings = items.filter((x) => x.parentId === parentId && x.id !== dragId);
  const position = zone === 'inside' ? siblings.length : siblings.indexOf(over) + (zone === 'after' ? 1 : 0);
  if (parentId !== null) {
    const target = validTargets(dragged, items).find((t) => t.parentId === parentId);
    if (target && target.disabled) return { refused: target.disabled };
  }
  const now = items.filter((x) => x.parentId === dragged.parentId).indexOf(dragged);
  if (parentId === dragged.parentId && position === now) return null;
  return { parentId, position };
}

export interface DragContext {
  projectId: string;
  items: RoadmapItem[];
  client: OrqestriaClient;
  /** The tree the rows are in: a drop elsewhere does nothing. */
  container: HTMLElement;
  onChanged: () => void;
  onUndoable?: (eventId: number, text: string) => void;
  onError?: (message: string) => void;
  onFinished?: () => void;
}

/** Starts following the pointer from a press on `item`'s handle. */
export function startDrag(press: MouseEvent, item: RoadmapItem, ctx: DragContext): void {
  if (press.button !== 0) return;
  press.preventDefault();
  const li = ctx.container.querySelector<HTMLElement>(`[data-id="${CSS.escape(item.id)}"]`);
  ctx.container.setAttribute('data-dragging', '');
  let started = false;
  let shown: HTMLElement | null = null;
  let placement: Placement | null = null;

  const clear = () => {
    if (shown) {
      shown.classList.remove(...CLASSES);
      shown.removeAttribute('title');
    }
    shown = null;
    placement = null;
  };
  const stop = () => {
    clear();
    li?.classList.remove('rm-item--dragging');
    document.body.classList.remove('rm-dragging');
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', up);
    document.removeEventListener('pointercancel', stop);
    document.removeEventListener('keydown', key, true);
    ctx.container.removeAttribute('data-dragging');
    ctx.onFinished?.();
  };
  const move = (event: MouseEvent) => {
    if (!started) {
      if (Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) < START_PX) return;
      started = true;
      li?.classList.add('rm-item--dragging');
      document.body.classList.add('rm-dragging');
    }
    clear();
    const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('.rm-row') ?? null;
    const overId = row && ctx.container.contains(row) ? row.parentElement?.dataset.id : undefined;
    if (!row || !overId) return;
    const zone = zoneOf(row.getBoundingClientRect(), event.clientY);
    const result = dropPlacement(ctx.items, item.id, overId, zone);
    if (!result) return;
    shown = row;
    if ('refused' in result) {
      row.classList.add('rm-row--drop-refused');
      row.title = result.refused === 'self' ? m.roadmap_move_self() : m.roadmap_move_too_deep();
      return;
    }
    row.classList.add(`rm-row--drop-${zone}`);
    placement = result;
  };
  const up = () => {
    const target = placement;
    stop();
    if (!target) return;
    void (async () => {
      try {
        const moved = await ctx.client.moveRoadmapItem(ctx.projectId, item.id, { ...target, expectedVersion: item.version });
        if (typeof moved?.eventId === 'number') ctx.onUndoable?.(moved.eventId, m.roadmap_undo_moved());
        ctx.onChanged();
      } catch (error) {
        ctx.onError?.(error instanceof Error ? error.message : String(error));
      }
    })();
  };
  const key = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    stop();
  };
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', up);
  document.addEventListener('pointercancel', stop);
  document.addEventListener('keydown', key, true);
}
