/** Board and column markup — ported from ContentTrail task-board/index.blade.php (267-475). */
import { h, icon } from '../dom';
import type { BoardCard, BoardColumn } from '../types';
import { renderCard, type RenderContext } from './card';

export function renderColumn(column: BoardColumn, cards: BoardCard[], ctx: RenderContext): HTMLElement {
  const titleId = `column-title-${column.id}`;
  const list = h('div', {
    class: 'kanban-cards',
    'data-column-id': column.id,
    role: 'list',
    'aria-labelledby': titleId,
  });
  // Decorative placeholder: an empty list already reads as "0 items".
  list.appendChild(h('div', { class: 'kanban-empty', 'aria-hidden': 'true' }, ctx.messages.emptyColumn));
  for (const card of cards) {
    const cardEl = renderCard(card, ctx);
    cardEl.setAttribute('role', 'listitem');
    list.appendChild(cardEl);
  }

  return h('section', { class: 'kanban-column', 'data-column-id': column.id, style: `--column-color: ${column.color}` },
    h('header', { class: 'kanban-column-header' },
      h('span', { class: 'kanban-column-dot', 'aria-hidden': 'true' }),
      h('h2', { class: 'kanban-column-title', id: titleId }, column.title),
      ctx.archiveAll && column.archiveAll ? renderArchiveAll(column, cards.length, ctx) : null,
      h('span', { class: 'kanban-column-count', 'data-count-for': column.id }, String(cards.length))),
    ctx.quickAdd && column.quickAdd ? renderQuickAdd(column, ctx) : null,
    list,
  );
}

/**
 * Inline quick-add (task-board/index.blade.php 314-330). It sits between the header and the
 * card list rather than inside the list, so drag and drop never drops a card above it.
 */
function renderQuickAdd(column: BoardColumn, ctx: RenderContext): HTMLElement {
  const { quickAdd } = ctx.messages;
  return h('div', { class: 'kanban-quick-add' },
    h('div', { class: 'quick-add-trigger' },
      h('button', { type: 'button', class: 'quick-add-placeholder', 'aria-label': quickAdd.inputLabel(column.title) },
        icon('bx-plus'),
        h('span', {}, quickAdd.label)),
      h('div', { class: 'quick-add-form' },
        h('input', {
          type: 'text',
          class: 'quick-add-input',
          placeholder: quickAdd.placeholder,
          'aria-label': quickAdd.inputLabel(column.title),
          maxlength: 300,
          autocomplete: 'off',
        }),
        h('p', { class: 'quick-add-error' }),
        h('button', { type: 'button', class: 'quick-add-retry cai-button cai-button--small', hidden: true }, quickAdd.retry))));
}

/**
 * ContentTrail's "archive all items" button in the column header (task-board/index.blade.php
 * 298-305): it shows on hover or focus, and only while the column has cards.
 */
function renderArchiveAll(column: BoardColumn, count: number, ctx: RenderContext): HTMLElement {
  const label = ctx.messages.removal.archiveAllLabel(column.title);
  return h('button', {
    type: 'button',
    class: 'kanban-column-archive',
    'data-archive-column': column.id,
    title: label,
    'aria-label': label,
    hidden: count === 0,
  }, icon('bx-archive-in'));
}

export function renderBoard(columns: BoardColumn[], cards: BoardCard[], ctx: RenderContext): HTMLElement {
  const board = h('div', { class: 'kanban-board' });
  for (const column of columns) {
    board.appendChild(renderColumn(column, cards.filter((c) => column.states.includes(c.state)), ctx));
  }
  return board;
}

export function updateColumnCounts(board: HTMLElement): void {
  board.querySelectorAll<HTMLElement>('.kanban-column').forEach((col) => {
    const count = col.querySelectorAll('.kanban-cards > .kanban-card:not([hidden]):not(.kanban-card--leaving)').length;
    const badge = col.querySelector('.kanban-column-count');
    if (badge) badge.textContent = String(count);
    const archiveAll = col.querySelector<HTMLElement>('.kanban-column-archive');
    if (archiveAll) archiveAll.hidden = count === 0 || board.hasAttribute('data-card-filter-active');
    const empty = col.querySelector<HTMLElement>('.kanban-empty');
    if (empty) empty.hidden = count > 0;
  });
}
