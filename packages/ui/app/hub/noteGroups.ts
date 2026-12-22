import { m } from '@orqestria/i18n';
import { h, icon } from '../../src/dom';

/**
 * A run of task notes shares one card, as Claude groups its tool calls: divided rows under a header
 * that folds them. Anything else drawn ends the run; the last group is open, older ones start folded.
 */
export class NoteGroups {
  /** Groups the person opened or folded, by their first note's id; otherwise only the last is open. */
  private readonly open = new Map<string, boolean>();
  private groups: HTMLElement[] = [];
  private rows: HTMLElement | null = null;

  /** A new drawing of the chat starts. */
  start(): void {
    this.groups = [];
    this.rows = null;
  }

  /** Something other than a grouped note was drawn: the next note starts a new group. */
  end(): void {
    this.rows = null;
  }

  /** Adds a note to the current run, opening a group with it when there is none. */
  add(list: HTMLElement, note: HTMLElement, messageId: string): void {
    if (!this.rows) {
      this.rows = h('div', { class: 'hub-note-group__rows' });
      this.groups.push(list.appendChild(h('div', { class: 'hub-note-group', 'data-group': messageId }, this.rows)));
    }
    this.rows.appendChild(note);
  }

  /** Two or more notes get a header that folds them; the last group is open unless the person folded it. */
  finish(): void {
    this.groups.forEach((group, i) => {
      const count = group.querySelectorAll('.hub-note').length;
      const key = group.dataset.group!;
      const open = count < 2 || (this.open.get(key) ?? i === this.groups.length - 1);
      group.classList.toggle('is-open', open);
      if (count < 2) return;
      const head = h('button', { type: 'button', class: 'hub-note-group__head', 'aria-expanded': String(open) }, m.hub_note_group({ count }), icon('bx-chevron-down'));
      head.addEventListener('click', () => {
        const next = !group.classList.contains('is-open');
        this.open.set(key, next);
        group.classList.toggle('is-open', next);
        head.setAttribute('aria-expanded', String(next));
      });
      group.prepend(head);
    });
  }
}

/** A note in a folded group: its group opens, so the note is there to see. */
export function openNoteGroupOf(el: HTMLElement): void {
  const group = el.closest('.hub-note-group');
  if (group && !group.classList.contains('is-open')) group.querySelector<HTMLButtonElement>('.hub-note-group__head')?.click();
}
