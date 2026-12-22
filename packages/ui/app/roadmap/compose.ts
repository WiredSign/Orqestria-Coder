/**
 * The Roadmap's AI help on the page (Roadmap design §8.1, §8.2): "Terv összeállítása" on an empty plan
 * and "Terv frissítése a beszélgetésekből" on one with parts; while it runs, one quiet line (the page
 * can be left, the event brings the answer); the review screen, which replaces the tree while open,
 * where the person ticks what goes in, renames parts and sets Tervezett / Ötlet before "Beillesztem";
 * and "Segíts kidolgozni" under one part. Nothing reaches the plan before the person inserts it.
 */
import { m } from '@orqestria/i18n';
import { ApiError, type ComposedItem, type ComposeOrigin, type ComposePayload, type ElaboratePayload, type OrqestriaClient, type RoadmapAiProposal, type RoadmapItem } from '../../src/client/api';
import { h } from '../../src/dom';

export interface AiContext {
  projectId: string;
  client: OrqestriaClient;
  /** The live parts of the plan. */
  items: RoadmapItem[];
  /** Something changed on the runtime: the page loads again. */
  onChanged: () => void;
  openReview: (proposalId: string) => void;
  closeReview: () => void;
}

const ORIGIN: Record<ComposeOrigin, () => string> = {
  asked: () => m.roadmap_origin_asked(),
  built: () => m.roadmap_origin_built(),
  suggested: () => m.roadmap_origin_suggested(),
};

/** Why a pass failed, in the person's words. */
function failure(proposal: RoadmapAiProposal): string {
  const code = proposal.error?.code;
  return code === 'no_cli' ? m.roadmap_ai_failed_no_cli() : code === 'invalid' ? m.roadmap_ai_failed_invalid() : m.roadmap_ai_failed();
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const isStale = (error: unknown) => error instanceof ApiError && error.code === 'conflict' && Boolean((error.details as { stale?: unknown } | null)?.stale);

/** A button that runs `action` once at a time and reports a refusal in `line`. */
function action(label: string, line: HTMLElement, run: () => Promise<unknown>, className = 'cai-button'): HTMLButtonElement {
  const button = h('button', { type: 'button', class: className }, label);
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await run();
    } catch (error) {
      line.textContent = errorText(error);
      button.disabled = false;
    }
  });
  return button;
}

/** What sits above the tree about composing: the offer, the running line, a failure, a stale or ready draft. */
export function renderAiBar(slot: HTMLElement, compose: RoadmapAiProposal | null, ctx: AiContext): void {
  const error = h('p', { class: 'cai-error rm-ai__error', role: 'alert' });
  const start = (label: string, className = 'cai-button') => action(label, error, async () => {
    await ctx.client.composeRoadmap(ctx.projectId);
    ctx.onChanged();
  }, className);
  const dismiss = (proposal: RoadmapAiProposal) => action(m.roadmap_ai_dismiss(), error, async () => {
    await ctx.client.dismissRoadmapAi(ctx.projectId, proposal.id);
    ctx.onChanged();
  });
  let body: HTMLElement;
  if (compose?.status === 'running') {
    body = h('p', { class: 'rm-ai rm-ai--running', role: 'status' }, h('span', { class: 'rm-ai__spinner', 'aria-hidden': 'true' }), m.roadmap_compose_running());
  } else if (compose?.status === 'failed') {
    body = h('div', { class: 'rm-ai rm-ai--failed' }, h('p', {}, failure(compose)), h('div', { class: 'rm-ai__actions' }, start(m.roadmap_ai_retry()), dismiss(compose)), error);
  } else if (compose?.status === 'stale') {
    body = h('div', { class: 'rm-ai' }, h('p', {}, m.roadmap_ai_stale()), h('div', { class: 'rm-ai__actions' }, start(m.roadmap_ai_refresh()), dismiss(compose)), error);
  } else if (compose?.status === 'pending') {
    const review = h('button', { type: 'button', class: 'cai-button cai-button--primary' }, m.roadmap_compose_review());
    review.addEventListener('click', () => ctx.openReview(compose.id));
    body = h('div', { class: 'rm-ai rm-ai--ready' }, h('p', {}, m.roadmap_compose_ready()), h('div', { class: 'rm-ai__actions' }, review, dismiss(compose)), error);
  } else if (!ctx.items.length) {
    body = h('div', { class: 'rm-ai rm-ai--offer' }, h('p', {}, m.roadmap_compose_hint()), h('div', { class: 'rm-ai__actions' }, start(m.roadmap_compose_start(), 'cai-button cai-button--primary')), error);
  } else {
    body = h('div', { class: 'rm-ai rm-ai--quiet' }, start(m.roadmap_compose_refresh(), 'rm-link'), error);
  }
  slot.replaceChildren(body);
}

/** A tree of proposed parts with a box, an origin chip, Tervezett / Ötlet and "Módosítom" per row. */
function proposedTree(items: ComposedItem[], state: { chosen: Set<string>; edits: Record<string, { title?: string; committed?: boolean }> }, withOrigin: boolean): HTMLElement {
  const children = new Map<string | null, ComposedItem[]>();
  for (const item of items) {
    const list = children.get(item.parentKey) ?? [];
    list.push(item);
    children.set(item.parentKey, list);
  }
  const boxes = new Map<string, HTMLInputElement>();
  const under = (key: string): string[] => (children.get(key) ?? []).flatMap((c) => [c.key, ...under(c.key)]);
  const level = (parentKey: string | null): HTMLUListElement => {
    const list = h('ul', { class: 'rm-review__lvl' });
    for (const item of children.get(parentKey) ?? []) {
      const box = h('input', { type: 'checkbox', 'aria-label': m.roadmap_review_include({ title: item.title }) });
      box.checked = state.chosen.has(item.key);
      boxes.set(item.key, box);
      box.addEventListener('change', () => {
        // A part goes with its parent: unticking a parent unticks what is under it, ticking it ticks them again.
        for (const key of [item.key, ...under(item.key)]) {
          if (box.checked) state.chosen.add(key);
          else state.chosen.delete(key);
          const other = boxes.get(key);
          if (other) other.checked = box.checked;
        }
      });
      const title = h('span', { class: 'rm-review__title' }, item.title);
      const committed = () => state.edits[item.key]?.committed ?? item.committed;
      const chip = h('button', { type: 'button', class: 'rm-chip' });
      const paint = () => {
        chip.className = `rm-chip ${committed() ? 'rm-chip--planned' : 'rm-chip--idea'}`;
        chip.textContent = committed() ? m.roadmap_chip_planned() : m.roadmap_chip_idea();
      };
      paint();
      chip.addEventListener('click', () => {
        const next = !committed();
        const edit = { ...state.edits[item.key] };
        if (next === item.committed) delete edit.committed;
        else edit.committed = next;
        if (Object.keys(edit).length) state.edits[item.key] = edit;
        else delete state.edits[item.key];
        paint();
      });
      const change = h('button', { type: 'button', class: 'rm-link' }, m.roadmap_review_edit());
      change.addEventListener('click', () => {
        const field = h('input', { type: 'text', class: 'rm-review__field', maxlength: 200, value: state.edits[item.key]?.title ?? item.title, 'aria-label': m.roadmap_review_edit() });
        field.addEventListener('input', () => {
          const value = field.value.trim();
          const edit = { ...state.edits[item.key] };
          if (!value || value === item.title) delete edit.title;
          else edit.title = value;
          if (Object.keys(edit).length) state.edits[item.key] = edit;
          else delete state.edits[item.key];
        });
        title.replaceWith(field);
        change.remove();
        field.focus();
      });
      const row = h('div', { class: 'rm-review__row' },
        box, title,
        withOrigin ? h('span', { class: `rm-origin rm-origin--${item.origin}` }, ORIGIN[item.origin]()) : '',
        h('span', { class: 'rm-right' }, change, chip));
      const li = h('li', { class: 'rm-review__item', 'data-key': item.key }, row);
      if (item.criteria.length) li.append(h('ul', { class: 'rm-review__criteria' }, ...item.criteria.map((c) => h('li', {}, c))));
      if (children.get(item.key)?.length) li.append(level(item.key));
      list.append(li);
    }
    return list;
  };
  return level(null);
}

/** The review of a composed plan, in place of the tree. */
export function renderReview(container: HTMLElement, proposal: RoadmapAiProposal, ctx: AiContext): void {
  const payload = proposal.payload as ComposePayload;
  const state = { chosen: new Set(payload.items.map((i) => i.key)), edits: {} as Record<string, { title?: string; committed?: boolean }> };
  const error = h('p', { class: 'cai-error rm-ai__error', role: 'alert' });
  const staleSlot = h('div', { class: 'rm-review__stale' });

  const texts = [
    [m.roadmap_goal_label(), payload.goal],
    [m.roadmap_audience_button(), payload.audience],
    [m.roadmap_release_goal_button(), payload.releaseGoal],
  ].filter(([, text]) => text);
  const planTexts = h('input', { type: 'checkbox' });
  const planBlock = texts.length
    ? h('div', { class: 'rm-review__plan' },
      h('dl', {}, ...texts.flatMap(([label, text]) => [h('dt', {}, label!), h('dd', {}, text!)])),
      h('label', { class: 'rm-review__plan-texts' }, planTexts, ' ', m.roadmap_review_plan_texts()))
    : null;

  const answers = payload.questions.map((question) => ({ question, field: h('textarea', { rows: 2, maxlength: 1500, 'aria-label': m.roadmap_review_answer(), placeholder: m.roadmap_review_answer() }) }));
  const recompose = action(m.roadmap_review_recompose(), error, async () => {
    const given = answers.filter((a) => a.field.value.trim()).map((a) => `${a.question} — ${a.field.value.trim()}`);
    if (given.length) await ctx.client.composeRoadmap(ctx.projectId, given);
    else await ctx.client.composeRoadmap(ctx.projectId);
    ctx.closeReview();
    ctx.onChanged();
  });
  const questions = answers.length
    ? h('div', { class: 'rm-review__questions' }, h('h3', {}, m.roadmap_review_questions()),
      ...answers.map((a) => h('div', { class: 'rm-review__question' }, h('p', {}, a.question), a.field)), recompose)
    : null;

  const insert = h('button', { type: 'button', class: 'cai-button cai-button--primary' }, m.roadmap_ai_apply());
  insert.addEventListener('click', async () => {
    insert.disabled = true;
    error.textContent = '';
    try {
      await ctx.client.applyRoadmapAi(ctx.projectId, proposal.id, {
        selection: payload.items.filter((i) => state.chosen.has(i.key)).map((i) => i.key),
        edits: Object.fromEntries(Object.entries(state.edits).filter(([key]) => state.chosen.has(key))),
        keepPlanTexts: planTexts.checked,
      });
      ctx.closeReview();
      ctx.onChanged();
    } catch (failed) {
      insert.disabled = false;
      if (!isStale(failed)) {
        error.textContent = m.roadmap_ai_apply_failed({ error: errorText(failed) });
        return;
      }
      staleSlot.replaceChildren(h('p', { class: 'rm-ai', role: 'alert' }, m.roadmap_ai_stale(), ' ', action(m.roadmap_ai_refresh(), error, async () => {
        await ctx.client.composeRoadmap(ctx.projectId);
        ctx.closeReview();
        ctx.onChanged();
      }, 'rm-link')));
    }
  });
  const discard = action(m.roadmap_ai_dismiss(), error, async () => {
    await ctx.client.dismissRoadmapAi(ctx.projectId, proposal.id);
    ctx.closeReview();
    ctx.onChanged();
  });
  const later = h('button', { type: 'button', class: 'cai-button' }, m.roadmap_review_later());
  later.addEventListener('click', () => ctx.closeReview());

  container.replaceChildren(h('section', { class: 'rm-review', 'aria-label': m.roadmap_review_title() },
    h('h2', {}, m.roadmap_review_title()),
    h('p', { class: 'rm-review__intro' }, m.roadmap_review_intro()),
    planBlock ?? '',
    questions ?? '',
    payload.items.length ? proposedTree(payload.items, state, true) : h('p', { class: 'rm-empty' }, m.roadmap_review_empty()),
    staleSlot,
    h('div', { class: 'rm-review__actions' }, insert, discard, later),
    error,
  ));
}

/** "Segíts kidolgozni" under a part: the running line, a failure, or the proposal to insert. */
export function renderElaboration(item: RoadmapItem, proposal: RoadmapAiProposal, ctx: AiContext): HTMLElement {
  const error = h('p', { class: 'cai-error rm-ai__error', role: 'alert' });
  const again = (label: string) => action(label, error, async () => {
    await ctx.client.elaborateRoadmapItem(ctx.projectId, item.id);
    ctx.onChanged();
  });
  const dismiss = action(m.roadmap_ai_dismiss(), error, async () => {
    await ctx.client.dismissRoadmapAi(ctx.projectId, proposal.id);
    ctx.onChanged();
  });
  if (proposal.status === 'running') {
    return h('div', { class: 'rm-elaborate rm-ai--running', role: 'status' }, h('span', { class: 'rm-ai__spinner', 'aria-hidden': 'true' }), m.roadmap_elaborate_running());
  }
  if (proposal.status === 'failed') return h('div', { class: 'rm-elaborate' }, h('p', {}, failure(proposal)), h('div', { class: 'rm-ai__actions' }, again(m.roadmap_ai_retry()), dismiss), error);
  if (proposal.status === 'stale') return h('div', { class: 'rm-elaborate' }, h('p', {}, m.roadmap_ai_stale()), h('div', { class: 'rm-ai__actions' }, again(m.roadmap_ai_refresh()), dismiss), error);

  const payload = proposal.payload as ElaboratePayload;
  const chosen = new Set(payload.children.map((c) => c.key));
  const checkbox = (label: string, checked = true) => {
    const box = h('input', { type: 'checkbox' });
    box.checked = checked;
    return { box, label: h('label', { class: 'rm-elaborate__check' }, box, ' ', label) };
  };
  const description = payload.description ? checkbox(m.roadmap_elaborate_description()) : null;
  const criteria = payload.criteria.length ? checkbox(m.roadmap_elaborate_criteria()) : null;
  const similar = payload.similarItemId ? ctx.items.find((i) => i.id === payload.similarItemId) ?? null : null;
  const target = similar ? checkbox(m.roadmap_elaborate_similar({ title: similar.title }), false) : null;
  const children = payload.children.map((child) => {
    const pick = checkbox(child.title);
    pick.box.addEventListener('change', () => {
      if (pick.box.checked) chosen.add(child.key);
      else chosen.delete(child.key);
    });
    return h('li', {}, pick.label, child.criteria.length ? h('ul', { class: 'rm-review__criteria' }, ...child.criteria.map((c) => h('li', {}, c))) : '');
  });
  const insert = h('button', { type: 'button', class: 'cai-button cai-button--primary' }, m.roadmap_ai_apply());
  insert.addEventListener('click', async () => {
    insert.disabled = true;
    try {
      await ctx.client.applyRoadmapAi(ctx.projectId, proposal.id, {
        selection: payload.children.filter((c) => chosen.has(c.key)).map((c) => c.key),
        edits: {},
        description: description?.box.checked ?? false,
        criteria: criteria?.box.checked ?? false,
        target: target?.box.checked ? 'similar' : 'item',
      });
      ctx.onChanged();
    } catch (failed) {
      insert.disabled = false;
      error.textContent = isStale(failed) ? m.roadmap_ai_stale() : m.roadmap_ai_apply_failed({ error: errorText(failed) });
    }
  });
  return h('section', { class: 'rm-elaborate rm-elaborate--ready', 'aria-label': m.roadmap_elaborate_title({ title: item.title }) },
    h('h3', {}, m.roadmap_elaborate_title({ title: item.title })),
    payload.description ? h('div', {}, h('p', { class: 'rm-elaborate__text' }, payload.description), description!.label) : '',
    payload.criteria.length ? h('div', {}, h('ul', { class: 'rm-review__criteria' }, ...payload.criteria.map((c) => h('li', {}, c))), criteria!.label) : '',
    children.length ? h('div', {}, h('h4', {}, m.roadmap_elaborate_children()), h('ul', { class: 'rm-elaborate__children' }, ...children)) : '',
    target?.label ?? '',
    h('div', { class: 'rm-ai__actions' }, insert, dismiss),
    error,
  );
}
