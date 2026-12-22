/**
 * "Mozgatás…" (Roadmap design §5.6, spec R06–R07): the keyboard and touch way to move a part. The plan
 * as an indented list of places to put it, the part itself, the parts under it and places that would
 * make the tree deeper than four levels disabled with the reason; then where among its new siblings.
 * The runtime checks the same rules again.
 */
import { m } from '@orqestria/i18n';
import type { OrqestriaClient, RoadmapItem } from '../../src/client/api';
import { h } from '../../src/dom';

const MAX_DEPTH = 4;

export interface MoveTarget {
  /** The new parent; null for the main parts. */
  parentId: string | null;
  /** The parent's depth (0 for the main parts' level). */
  depth: number;
  disabled: false | 'self' | 'too_deep';
}

/** The places a part can go, in the plan's order: the top level first, then every part. */
export function validTargets(item: RoadmapItem, items: RoadmapItem[]): MoveTarget[] {
  const byId = new Map(items.map((x) => [x.id, x]));
  const depthOf = (x: RoadmapItem): number => (x.parentId && byId.has(x.parentId) ? depthOf(byId.get(x.parentId)!) + 1 : 1);
  const subtree = new Set<string>([item.id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const x of items) {
      if (x.parentId && subtree.has(x.parentId) && !subtree.has(x.id)) {
        subtree.add(x.id);
        grew = true;
      }
    }
  }
  const base = depthOf(item);
  const height = Math.max(...[...subtree].map((id) => depthOf(byId.get(id)!) - base + 1));
  return [
    { parentId: null, depth: 0, disabled: false },
    ...items.map((x): MoveTarget => {
      const depth = depthOf(x);
      return { parentId: x.id, depth, disabled: subtree.has(x.id) ? 'self' : depth + height > MAX_DEPTH ? 'too_deep' : false };
    }),
  ];
}

export function openMoveDialog(item: RoadmapItem, items: RoadmapItem[], ctx: { projectId: string; client: OrqestriaClient; onChanged: () => void; onUndoable?: (eventId: number, text: string) => void }): HTMLDialogElement {
  const byId = new Map(items.map((x) => [x.id, x]));
  const targets = validTargets(item, items);
  const position = h('select', { class: 'rm-move__position' });
  const error = h('p', { class: 'cai-error', role: 'alert' });
  let chosen: string | null = item.parentId;

  const fillPositions = () => {
    const siblings = items.filter((x) => x.parentId === chosen && x.id !== item.id);
    position.replaceChildren(
      h('option', { value: '0' }, m.roadmap_move_first()),
      ...siblings.map((s, i) => h('option', { value: String(i + 1) }, m.roadmap_move_after({ title: s.title }))),
    );
    position.value = chosen === item.parentId ? String(Math.min(item.position, siblings.length)) : String(siblings.length);
  };

  const list = h('ul', { class: 'rm-move__targets' });
  for (const target of targets) {
    const id = `rm-move-${target.parentId ?? 'top'}`;
    const radio = h('input', { type: 'radio', name: 'rm-move-target', id, value: target.parentId ?? '', disabled: target.disabled !== false });
    radio.checked = target.parentId === item.parentId;
    radio.addEventListener('change', () => {
      chosen = target.parentId;
      fillPositions();
    });
    const name = target.parentId === null ? m.roadmap_move_top() : byId.get(target.parentId)!.title;
    const reason = target.disabled === 'self' ? m.roadmap_move_self() : target.disabled === 'too_deep' ? m.roadmap_move_too_deep() : '';
    list.append(h('li', { class: 'rm-move__target', style: `padding-left:${target.depth * 16}px` },
      radio, h('label', { for: id }, name), reason ? h('span', { class: 'rm-move__reason' }, reason) : null));
  }
  fillPositions();

  const submit = h('button', { type: 'submit', class: 'cai-button cai-button--primary' }, m.roadmap_move_submit());
  const cancel = h('button', { type: 'button', class: 'cai-button' }, m.roadmap_cancel());
  const form = h('form', { method: 'dialog', class: 'rm-move__form' },
    h('h2', { class: 'rm-move__title' }, m.roadmap_move_title({ title: item.title })),
    h('fieldset', {}, h('legend', {}, m.roadmap_move_where()), list),
    h('label', { class: 'rm-move__position-label' }, m.roadmap_move_position(), position),
    error,
    h('div', { class: 'rm-move__actions' }, submit, cancel),
  );
  const dialog = h('dialog', { class: 'rm-move', 'aria-label': m.roadmap_move_title({ title: item.title }) }, form);
  const close = () => {
    if (dialog.open) dialog.close();
    dialog.remove();
  };
  cancel.addEventListener('click', close);
  dialog.addEventListener('cancel', () => dialog.remove());
  const move = async () => {
    submit.disabled = true;
    error.textContent = '';
    try {
      const moved = await ctx.client.moveRoadmapItem(ctx.projectId, item.id, { parentId: chosen, position: Number(position.value), expectedVersion: item.version });
      close();
      if (typeof moved?.eventId === 'number') ctx.onUndoable?.(moved.eventId, m.roadmap_undo_moved());
      ctx.onChanged();
    } catch (err) {
      submit.disabled = false;
      error.textContent = err instanceof Error ? err.message : String(err);
    }
  };
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void move();
  });
  submit.addEventListener('click', (event) => {
    event.preventDefault();
    void move();
  });
  document.body.append(dialog);
  try {
    dialog.showModal();
  } catch {
    dialog.setAttribute('open', '');
  }
  list.querySelector<HTMLInputElement>('input:checked')?.focus();
  return dialog;
}
