/**
 * "Részletek" (Roadmap design §5.4): what opens under a row on request, never on every row: the part's
 * description, "Akkor kész, ha…" (its criteria, each edited in place), the work linked to it and its
 * notes. Evidence joins in M3. Saves keep what was typed when they fail.
 */
import { getLocale, m } from '@orqestria/i18n';
import type { CriterionMark, OrqestriaClient, RoadmapCriterion, RoadmapItem, RoadmapLink, RoadmapNote } from '../../src/client/api';
import { h } from '../../src/dom';
import { stateLabel } from '../gitPanel';
import { saveStatus, saveWithRetry } from './state';

export interface DetailsContext {
  projectId: string;
  client: OrqestriaClient;
  onChanged: () => void;
  onClose?: () => void;
  onEditingDone?: () => void;
  /** Opens a linked work item (the task modal). */
  openWorkItem?: (id: string) => void;
  /** The waits between save retries (tests shorten them). */
  saveWaits?: number[];
}

/** What the details of one part show, from the page's snapshot. */
export interface DetailsData {
  notes: RoadmapNote[];
  criteria?: RoadmapCriterion[];
  links?: RoadmapLink[];
  /** Each criterion's mark (progress.ts). */
  states?: Record<string, CriterionMark>;
  /** Why the last check run could not run a criterion's check, by criterion. */
  notRun?: Record<string, string>;
  /** The plan's proven and all committed criteria, by count and weight: what a new one would do (spec R08). */
  effect?: { verified: number; count: number; verifiedWeight: number; totalWeight: number };
}

export function renderDetails(container: HTMLElement, item: RoadmapItem, data: DetailsData, ctx: DetailsContext): void {
  const notes = data.notes;
  const description = h('textarea', { rows: 3, maxlength: 5000, 'aria-label': m.roadmap_description() });
  description.value = item.description;
  marksEditing(description, () => description.value !== item.description, ctx);
  const descStatus = saveStatus();
  const saveDescription = h('button', { type: 'button', class: 'cai-button' }, m.roadmap_save());
  saveDescription.addEventListener('click', async () => {
    saveDescription.disabled = true;
    const value = description.value;
    try {
      const saved = await saveWithRetry(() => ctx.client.updateRoadmapItem(ctx.projectId, item.id, { description: value, expectedVersion: item.version }), descStatus.set);
      Object.assign(item, saved);
      item.description = value;
      description.toggleAttribute('data-editing', description.value !== value);
      ctx.onChanged();
    } catch {
      // The text stays; the status says the save failed.
    } finally {
      saveDescription.disabled = false;
    }
  });

  const list = h('ul', { class: 'rm-details__notes' });
  if (!notes.length) list.append(h('li', { class: 'rm-empty' }, m.roadmap_no_notes()));
  for (const note of notes) list.append(noteRow(note, ctx));

  const newNote = h('textarea', { rows: 2, maxlength: 5000, placeholder: m.roadmap_note_placeholder(), 'aria-label': m.roadmap_note_placeholder() });
  marksEditing(newNote, () => newNote.value.trim() !== '', ctx);
  const addStatus = saveStatus();
  const add = h('button', { type: 'button', class: 'cai-button' }, m.roadmap_add_note());
  let key: string | null = null;
  add.addEventListener('click', async () => {
    const text = newNote.value.trim();
    if (!text) {
      newNote.focus();
      return;
    }
    key ??= ctx.client.roadmapKey();
    add.disabled = true;
    try {
      await saveWithRetry(() => ctx.client.addRoadmapNote(ctx.projectId, item.id, text, key!), addStatus.set);
      // The next note is another note: a new key, an empty field.
      key = null;
      if (newNote.value.trim() === text) newNote.value = '';
      newNote.toggleAttribute('data-editing', newNote.value.trim() !== '');
      ctx.onChanged();
    } catch {
      // The note stays in the field.
    } finally {
      add.disabled = false;
    }
  });

  const close = ctx.onClose ? h('button', { type: 'button', class: 'rm-link rm-details__close' }, m.roadmap_close_details()) : null;
  close?.addEventListener('click', () => ctx.onClose!());

  container.replaceChildren(h('section', { class: 'rm-details' },
    h('div', { class: 'rm-details__description' }, h('h3', {}, m.roadmap_description()), description, h('div', { class: 'rm-details__actions' }, saveDescription, descStatus.element)),
    criteriaSection(item, data.criteria ?? [], ctx, data),
    linksSection(item, data.links ?? [], ctx),
    h('div', {}, h('h3', {}, m.roadmap_notes()), list),
    h('div', { class: 'rm-details__new-note' }, newNote, h('div', { class: 'rm-details__actions' }, add, addStatus.element)),
    close,
  ));
}

/** "Akkor kész, ha…": what must be true for the part to count as done; each line edits in place. */
function criteriaSection(item: RoadmapItem, criteria: RoadmapCriterion[], ctx: DetailsContext, data: DetailsData): HTMLElement {
  const list = h('ul', { class: 'rm-criteria__list' });
  if (!criteria.length) list.append(h('li', { class: 'rm-empty' }, m.roadmap_criteria_empty()));
  for (const criterion of criteria) list.append(criterionRow(criterion, ctx, data.states?.[criterion.id] ?? null, data.notRun?.[criterion.id] ?? null));
  const add = h('button', { type: 'button', class: 'rm-link' }, m.roadmap_criterion_add());
  const slot = h('div', { class: 'rm-criteria__new' }, add);
  add.addEventListener('click', () => {
    const field = h('textarea', { rows: 2, maxlength: 1000, placeholder: m.roadmap_criterion_placeholder(), 'aria-label': m.roadmap_criterion_placeholder(), 'data-editing': '' });
    const status = saveStatus();
    // One key per field: a retry of the same text never adds it twice.
    let key = ctx.client.roadmapKey();
    let busy = false;
    const back = () => {
      slot.replaceChildren(add);
      add.focus();
      ctx.onEditingDone?.();
    };
    field.addEventListener('keydown', async (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        back();
        return;
      }
      if (event.key !== 'Enter' || event.shiftKey) return;
      event.preventDefault();
      const text = field.value.trim();
      if (!text || busy) return;
      busy = true;
      try {
        await saveWithRetry(() => ctx.client.addRoadmapCriterion(ctx.projectId, item.id, text, key), status.set, ctx.saveWaits);
        if (field.value.trim() === text) slot.replaceChildren(add);
        else key = ctx.client.roadmapKey();
        ctx.onChanged();
      } catch {
        // The text stays; the status says the save failed.
      } finally {
        busy = false;
      }
    });
    // While something is typed, what one more criterion does to the plan's percentage (a committed part only).
    const effect = h('p', { class: 'rm-criteria__effect', 'aria-live': 'polite' });
    const e = item.committed ? data.effect : undefined;
    if (e) {
      field.addEventListener('input', () => {
        const floor = (done: number, all: number) => (all ? Math.floor((100 * done) / all + 1e-9) : 0);
        effect.textContent = field.value.trim()
          ? m.roadmap_criterion_effect({ verified: e.verified, count: e.count, next: e.count + 1, before: floor(e.verifiedWeight, e.totalWeight), after: floor(e.verifiedWeight, e.totalWeight + 1) })
          : '';
      });
    }
    slot.replaceChildren(field, effect, status.element);
    field.focus();
  });
  return h('div', { class: 'rm-criteria' }, h('h3', {}, m.roadmap_criteria_title()), list, slot);
}

const MARKS: Record<CriterionMark['state'], string> = { open: '○', waiting_merge: '◔', verified: '✓', confirmed: '✓✓', failed: '✗', changed: '!', bug: '⚠' }; // i18n-ignore: marks, not words

/** Why a criterion has its mark, in a line; null for an open one. */
function why(mark: CriterionMark | null): string | null {
  if (!mark) return null;
  const when = mark.at ? new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium' }).format(new Date(mark.at)) : '';
  switch (mark.state) {
    case 'verified': return m.roadmap_criterion_verified({ when });
    case 'confirmed': return m.roadmap_criterion_confirmed({ when });
    case 'waiting_merge': return m.roadmap_criterion_waiting();
    case 'failed': return m.roadmap_criterion_failed({ reason: mark.evidence?.reason ?? '' });
    case 'changed': return m.roadmap_criterion_changed();
    case 'bug': return m.roadmap_criterion_bug();
    default: return null;
  }
}

function criterionRow(criterion: RoadmapCriterion, ctx: DetailsContext, mark: CriterionMark | null, notRun: string | null): HTMLElement {
  const text = h('span', { class: 'rm-criterion__text', role: 'button', tabindex: 0 }, criterion.text);
  const archive = h('button', { type: 'button', class: 'rm-link', 'aria-label': m.roadmap_criterion_archive(), title: m.roadmap_criterion_archive() }, '⌫');
  const state = mark?.state ?? 'open';
  // A check that could not run says why, unless the criterion has a mark of its own to explain.
  const reason = why(mark) ?? (notRun ? m.roadmap_criterion_not_run({ reason: notRun }) : null);
  const weight = h('button', { type: 'button', class: 'rm-link rm-criterion__weight', title: criterion.weightReason || m.roadmap_weight_label() }, m.roadmap_weight({ weight: criterion.weight }));
  const body = h('span', { class: 'rm-criterion__body' }, text, reason ? h('span', { class: 'rm-criterion__why' }, reason) : '');
  const row = h('li', { class: `rm-criterion rm-criterion--${state}` }, h('span', { class: 'rm-criterion__mark', 'aria-hidden': 'true' }, MARKS[state]), body, weight, archive);
  weight.addEventListener('click', () => {
    const value = h('input', { type: 'number', min: '0.25', max: '10', step: '0.25', value: String(criterion.weight), 'aria-label': m.roadmap_weight_label() });
    const why = h('input', { type: 'text', maxlength: 1000, value: criterion.weightReason, placeholder: m.roadmap_weight_reason(), 'aria-label': m.roadmap_weight_reason(), 'data-editing': '' });
    const status = saveStatus();
    const save = h('button', { type: 'button', class: 'cai-button' }, m.roadmap_save());
    const cancel = h('button', { type: 'button', class: 'cai-button' }, m.roadmap_cancel());
    const editor = h('li', { class: 'rm-weight' }, value, why, save, cancel, status.element);
    cancel.addEventListener('click', () => { editor.remove(); ctx.onEditingDone?.(); });
    save.addEventListener('click', async () => {
      save.disabled = true;
      const input = { weight: Number(value.value), weightReason: why.value.trim(), expectedVersion: criterion.version };
      try {
        const saved = await saveWithRetry(() => ctx.client.updateRoadmapCriterion(ctx.projectId, criterion.id, input), status.set, ctx.saveWaits);
        Object.assign(criterion, saved);
        if (Number(value.value) === input.weight && why.value.trim() === input.weightReason) editor.remove();
        ctx.onChanged();
      } catch (error) {
        // The runtime's words (a reason is needed for a weight other than 1, the range) stay next to the field.
        status.element.textContent = error instanceof Error ? error.message : String(error);
      } finally {
        save.disabled = false;
      }
    });
    row.after(editor);
    value.focus();
  });
  archive.addEventListener('click', async () => {
    archive.disabled = true;
    try {
      await ctx.client.archiveRoadmapCriterion(ctx.projectId, criterion.id);
      ctx.onChanged();
    } catch {
      archive.disabled = false;
    }
  });
  const edit = () => {
    const field = h('textarea', { rows: 2, maxlength: 1000, 'aria-label': m.roadmap_criterion_edit(), 'data-editing': '' });
    field.value = criterion.text;
    const status = saveStatus();
    let closing = false;
    const restore = () => {
      field.replaceWith(text);
      status.element.remove();
      text.focus();
      ctx.onEditingDone?.();
    };
    const save = async () => {
      if (closing) return;
      closing = true;
      const value = field.value.trim();
      if (!value || value === criterion.text) return restore();
      try {
        const saved = await saveWithRetry(() => ctx.client.updateRoadmapCriterion(ctx.projectId, criterion.id, { text: value, expectedVersion: criterion.version }), status.set, ctx.saveWaits);
        Object.assign(criterion, saved);
        text.textContent = criterion.text;
        if (field.value.trim() === value) {
          field.replaceWith(text);
          status.element.remove();
        } else closing = false;
        ctx.onChanged();
      } catch {
        closing = false;
      }
    };
    field.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        void save();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        closing = true;
        restore();
      }
    });
    field.addEventListener('blur', () => void save());
    text.replaceWith(field);
    field.after(status.element);
    field.focus();
    field.select();
  };
  text.addEventListener('click', edit);
  text.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      edit();
    }
  });
  return row;
}

/** The work items that build this part, with their state; a title opens the work item. */
function linksSection(item: RoadmapItem, links: RoadmapLink[], ctx: DetailsContext): HTMLElement {
  const list = h('ul', { class: 'rm-links__list' });
  if (!links.length) list.append(h('li', { class: 'rm-empty' }, m.roadmap_links_empty()));
  for (const link of links) {
    const open = h('button', { type: 'button', class: 'rm-link rm-link-row__title' }, link.title);
    open.addEventListener('click', () => ctx.openWorkItem?.(link.workItemId));
    const unlink = h('button', { type: 'button', class: 'rm-link' }, m.roadmap_unlink());
    unlink.addEventListener('click', async () => {
      unlink.disabled = true;
      try {
        await ctx.client.unlinkRoadmapWorkItem(ctx.projectId, item.id, link.workItemId);
        ctx.onChanged();
      } catch {
        unlink.disabled = false;
      }
    });
    list.append(h('li', { class: 'rm-link-row' }, open, h('span', { class: 'rm-link-row__state' }, stateLabel(link.state) ?? link.state), unlink));
  }
  const add = h('button', { type: 'button', class: 'rm-link' }, m.roadmap_link_existing());
  const slot = h('div', { class: 'rm-links__picker' });
  add.addEventListener('click', async () => {
    add.disabled = true;
    const status = h('p', { role: 'status' }, m.roadmap_link_loading());
    slot.replaceChildren(status);
    try {
      const board = await ctx.client.board(ctx.projectId);
      const linked = new Set(links.map((link) => link.workItemId));
      const choices = board.projectId === ctx.projectId ? board.cards.filter((card) => !linked.has(card.id)) : [];
      if (!choices.length) { status.textContent = m.roadmap_link_none(); return; }
      const select = h('select', { 'aria-label': m.roadmap_link_choose(), 'data-editing': '' }, ...choices.map((card) => h('option', { value: card.id }, card.title)));
      const submit = h('button', { type: 'button', class: 'cai-button' }, m.roadmap_link_submit());
      const cancel = h('button', { type: 'button', class: 'cai-button' }, m.roadmap_cancel());
      const close = () => { slot.replaceChildren(); add.disabled = false; ctx.onEditingDone?.(); };
      cancel.addEventListener('click', close);
      select.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.preventDefault(); close(); add.focus(); } });
      submit.addEventListener('click', async () => {
        submit.disabled = true;
        try {
          await ctx.client.linkRoadmapWorkItem(ctx.projectId, item.id, select.value);
          slot.replaceChildren();
          add.disabled = false;
          ctx.onChanged();
        } catch (error) {
          status.textContent = m.roadmap_link_failed({ error: error instanceof Error ? error.message : String(error) });
          submit.disabled = false;
        }
      });
      status.textContent = '';
      slot.replaceChildren(select, h('div', { class: 'rm-details__actions' }, submit, cancel), status);
      select.focus();
    } catch (error) {
      status.textContent = m.roadmap_link_failed({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      if (!slot.querySelector('select')) add.disabled = false;
    }
  });
  return h('div', { class: 'rm-links' }, h('h3', {}, m.roadmap_links_title()), list, add, slot);
}

/**
 * Marks a field as holding unsaved text (data-editing) while `dirty` says so: a reload from an event
 * waits for it, so what is typed survives (roadmap.ts reloadWhenIdle).
 */
function marksEditing(field: HTMLTextAreaElement, dirty: () => boolean, ctx: DetailsContext): void {
  field.addEventListener('input', () => {
    const changed = dirty();
    field.toggleAttribute('data-editing', changed);
    if (!changed) ctx.onEditingDone?.();
  });
}

function noteRow(note: RoadmapNote, ctx: DetailsContext): HTMLElement {
  const text = h('p', { class: 'rm-details__note-text' }, note.text);
  const edit = h('button', { type: 'button', class: 'rm-link', 'aria-label': m.roadmap_note_edit() }, '✎');
  const archive = h('button', { type: 'button', class: 'rm-link', 'aria-label': m.roadmap_note_archive() }, '⌫');
  const row = h('li', { class: 'rm-details__note' }, text, h('span', { class: 'rm-details__note-actions' }, edit, archive));
  archive.addEventListener('click', async () => {
    archive.disabled = true;
    try {
      await ctx.client.archiveRoadmapNote(ctx.projectId, note.id);
      ctx.onChanged();
    } catch {
      archive.disabled = false;
    }
  });
  edit.addEventListener('click', () => {
    const field = h('textarea', { rows: 2, maxlength: 5000, 'aria-label': m.roadmap_note_edit(), 'data-editing': '' });
    field.value = note.text;
    const status = saveStatus();
    const save = h('button', { type: 'button', class: 'cai-button' }, m.roadmap_save());
    const cancel = h('button', { type: 'button', class: 'cai-button' }, m.roadmap_cancel());
    const editor = h('div', { class: 'rm-details__note-editor' }, field, h('div', { class: 'rm-details__actions' }, save, cancel, status.element));
    cancel.addEventListener('click', () => { editor.replaceWith(row); ctx.onEditingDone?.(); });
    save.addEventListener('click', async () => {
      save.disabled = true;
      const input = { text: field.value, expectedVersion: note.version };
      try {
        const saved = await saveWithRetry(() => ctx.client.updateRoadmapNote(ctx.projectId, note.id, input), status.set);
        Object.assign(note, saved);
        text.textContent = note.text;
        if (field.value === input.text) editor.replaceWith(row);
        ctx.onChanged();
      } catch {
        // Keep the current draft after a failed save.
      } finally {
        save.disabled = false;
      }
    });
    row.replaceWith(editor);
    field.focus();
  });
  return row;
}
