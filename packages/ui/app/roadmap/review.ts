/**
 * The project review's band on the Roadmap page: what the project lead found when it measured the whole project
 * against its goal, the questions only the person can answer, and which of the team's ideas it would build and why.
 */
import { getLocale, m } from '@orqestria/i18n';
import type { OrqestriaClient } from '../../src/client/api';
import { reviewApi, type GradedIdea, type ReviewFinding, type ReviewView } from '../../src/client/projectReview';
import { h } from '../../src/dom';

interface ReviewDeps { client: Pick<OrqestriaClient, 'request'>; projectId: string; openConversation: (id: string) => void }

const VERDICT = { on_track: () => m.project_review_on_track(), at_risk: () => m.project_review_at_risk(), off_track: () => m.project_review_off_track() };
const EFFORT = { small: () => m.project_review_effort_small(), medium: () => m.project_review_effort_medium(), large: () => m.project_review_effort_large() };
const JOURNEY = { passed: () => m.project_review_journey_passed(), failed: () => m.project_review_journey_failed(), not_run: () => m.project_review_journey_not_run() };

/** What has to change before a first review can run; the other reasons only mean that it is not time yet. */
const MISSING: Record<string, () => string> = { power_off: () => m.srv_project_review_power_off(), paused: () => m.srv_project_review_paused(), no_lead: () => m.srv_project_review_no_lead(), nothing_to_measure: () => m.srv_project_review_no_goal(), no_code: () => m.srv_project_review_no_code() };
const HOLD = { waiting_limit: (count: number) => m.project_review_hold_waiting({ count }), nothing_left: (count: number) => m.project_review_hold_nothing_left({ count }) };
/** The projects whose folded ideas the person opened: an event's redraw keeps them open. */
const unfolded = new Set<string>();

export async function renderProjectReview(root: HTMLElement, deps: ReviewDeps): Promise<void> {
  const api = reviewApi(deps.client, deps.projectId);
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const load = async () => draw(await api.view());
  /** One action: the band is drawn again from what the runtime then says; a failure leaves it as it was and names the reason. */
  const act = async (control: HTMLButtonElement | HTMLInputElement, run: () => Promise<unknown>) => {
    const controls = [...root.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input')].filter((el) => !el.disabled); // i18n-ignore: a CSS selector
    for (const el of controls) el.disabled = true;
    error.textContent = '';
    try {
      const answer = await run();
      if (answer && typeof answer === 'object' && 'findings' in answer) draw(answer as ReviewView);
      else await load();
      if (answer && typeof answer === 'object' && 'conversationId' in answer && typeof answer.conversationId === 'string') deps.openConversation(answer.conversationId);
    } catch (failed) {
      error.textContent = failed instanceof Error ? failed.message : String(failed);
      for (const el of controls) el.disabled = false;
      if (control instanceof HTMLInputElement) control.checked = !control.checked;
    }
  };
  const button = (text: string, label: string, run: () => Promise<unknown>, quiet = false) => {
    const el = h('button', { type: 'button', class: quiet ? 'rm-link' : 'cai-button', 'aria-label': label }, text);
    el.addEventListener('click', () => void act(el, run));
    return el;
  };

  function findingRow(f: ReviewFinding): HTMLElement {
    const { title } = f;
    const asks = f.certainty === 'unsure' || f.next === 'ask_owner';
    const actions = h('div', { class: 'rm-findings__actions' });
    if (f.state === 'in_work') {
      actions.append(h('span', { class: 'rm-chip rm-chip--awaiting' }, f.ideaId ? m.project_review_on_roadmap() : m.project_review_in_work()));
      const { conversationId } = f;
      if (conversationId) {
        const open = h('button', { type: 'button', class: 'rm-link', 'aria-label': m.project_review_open_task_label({ title }) }, m.project_review_open_task());
        open.addEventListener('click', () => deps.openConversation(conversationId));
        actions.append(open);
      }
      if (f.ideaId) actions.append(button(m.project_review_dismiss(), m.project_review_dismiss_label({ title }), () => api.dismiss(f.id), true));
    } else {
      if (asks) actions.append(...f.options.map((answer, i) => button(answer, m.project_review_answer_label({ answer, title }), () => api.answer(f.id, i))));
      else if (f.next === 'add_part') actions.append(button(m.project_review_roadmap(), m.project_review_roadmap_label({ title }), () => api.toRoadmap(f.id)));
      else actions.append(button(m.project_review_fix(), m.project_review_fix_label({ title }), () => api.fix(f.id)));
      actions.append(button(m.project_review_dismiss(), m.project_review_dismiss_label({ title }), () => api.dismiss(f.id), true));
    }
    return h('li', {},
      h('div', { class: 'rm-findings__head' },
        h('span', { class: `rm-chip rm-chip--${f.impact === 'blocks_goal' ? 'unassessed' : 'planned'}` }, f.impact === 'blocks_goal' ? m.project_review_blocks_goal() : m.project_review_hurts_goal()),
        asks ? h('span', { class: 'rm-chip rm-chip--awaiting' }, m.project_review_question()) : null,
        h('strong', {}, title)),
      h('p', {}, `${f.what} ${f.consequence}`),
      f.proven ? null : h('p', { class: 'rm-strip__line' }, m.project_review_assumption()),
      asks && f.question ? h('p', { class: 'rm-findings__question' }, f.question) : null,
      actions);
  }

  function ideaRow(idea: GradedIdea, acts: boolean): HTMLElement {
    const { title } = idea;
    const decision = idea.state === 'building' ? m.project_review_idea_build() : idea.decision === 'build' ? (acts ? m.project_review_idea_build() : m.project_review_idea_recommended())
      : idea.decision === 'ask' ? m.project_review_idea_ask() : idea.decision === 'later' ? m.project_review_idea_later() : m.project_review_idea_reject();
    const tone = idea.decision === 'build' ? 'verified' : idea.decision === 'ask' ? 'awaiting' : 'planned';
    return h('li', {},
      h('div', { class: 'rm-findings__head' }, h('span', { class: `rm-chip rm-chip--${tone}` }, decision), h('strong', {}, title)),
      h('p', {}, idea.reason),
      idea.against ? h('p', { class: 'rm-strip__line' }, m.project_review_idea_against({ text: idea.against })) : null,
      h('p', { class: 'rm-strip__line' }, [m.project_review_idea_from({ agent: idea.agent }), m.project_review_idea_value({ value: idea.value }), EFFORT[idea.effort]()].join(' · ')),
      h('div', { class: 'rm-findings__actions' }, ...(idea.state === 'open'
        ? [button(m.project_review_idea_do(), m.project_review_idea_do_label({ title }), () => api.build(idea.id)),
          ...(idea.decision === 'reject' ? [] : [button(m.project_review_idea_no(), m.project_review_idea_no_label({ title }), () => api.dismissIdea(idea.id), true)])]
        : [h('span', { class: 'rm-chip rm-chip--awaiting' }, m.project_review_on_roadmap())])));
  }

  function draw(view: ReviewView): void {
    const { review, lastDone } = view;
    const running = review?.status === 'running';
    const toggle = h('input', { type: 'checkbox', role: 'switch', class: 'scheduled-switch', checked: view.enabled });
    toggle.addEventListener('change', () => void act(toggle, () => api.enable(toggle.checked)));
    const ideas = view.ideas.filter((idea) => idea.state !== 'dismissed');
    const first = ideas.filter((idea) => idea.state === 'building' || idea.decision === 'build' || idea.decision === 'ask');
    const rest = ideas.filter((idea) => !first.includes(idea));
    const missing = view.notDue ? MISSING[view.notDue]?.() : undefined;
    const fold = rest.length ? h('details', { open: unfolded.has(deps.projectId) }, h('summary', { class: 'rm-link' }, m.project_review_ideas_more({ count: rest.length })), h('ul', { class: 'rm-findings' }, ...rest.map((idea) => ideaRow(idea, view.acts)))) : null;
    fold?.addEventListener('toggle', () => { if (fold.isConnected) unfolded[fold.open ? 'add' : 'delete'](deps.projectId); });
    const when = lastDone && new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(lastDone.finishedAt ?? lastDone.startedAt));
    const nodes: Array<HTMLElement | null> = [
      h('div', { class: 'rm-strip__head' },
        h('h2', { class: 'rm-strip__title' }, m.project_review_title()),
        lastDone?.verdict ? h('span', { class: `rm-chip rm-chip--${lastDone.verdict === 'on_track' ? 'verified' : 'unassessed'}` }, VERDICT[lastDone.verdict]()) : null,
        when ? h('span', { class: 'rm-strip__line' }, m.project_review_reviewed_at({ when })) : null,
        h('span', { class: 'rm-findings__controls' },
          h('label', { class: 'rm-findings__switch' }, toggle, m.project_review_auto()),
          running ? null : button(m.project_review_now(), m.project_review_now(), () => api.now()))),
      running ? h('p', { class: 'rm-strip__checking', role: 'status' }, h('span', { class: 'rm-ai__spinner', 'aria-hidden': 'true' }), m.project_review_running()) : null,
      review?.status === 'failed' ? h('p', { class: 'rm-strip__lost', role: 'status' }, m.project_review_failed({ reason: review.error ?? '' })) : null,
      lastDone ? h('p', { class: 'rm-findings__summary' }, lastDone.summary) : running ? null : h('p', { class: 'rm-strip__line' }, m.project_review_never()),
      missing ? h('p', { class: 'rm-strip__line' }, missing) : null,
      view.hold ? h('p', { class: 'rm-strip__line', role: 'status' }, HOLD[view.hold.reason](view.hold.count)) : null,
      lastDone && (view.findings.length || first.length) ? h('p', { class: 'rm-strip__line' }, view.acts ? m.project_review_acts() : m.project_review_reports()) : null,
      view.findings.length ? h('ul', { class: 'rm-findings' }, ...view.findings.map(findingRow)) : lastDone ? h('p', { class: 'rm-strip__line' }, m.project_review_no_findings()) : null,
      view.resolvedCount ? h('p', { class: 'rm-strip__line' }, m.project_review_resolved({ count: view.resolvedCount })) : null,
      ideas.length ? h('h3', { class: 'rm-strip__title' }, m.project_review_ideas()) : null,
      first.length ? h('ul', { class: 'rm-findings' }, ...first.map((idea) => ideaRow(idea, view.acts))) : null,
      fold,
      lastDone?.journeys.length ? h('p', { class: 'rm-strip__line' }, `${m.project_review_journeys()}: ${lastDone.journeys.map((j) => `${j.title} (${JOURNEY[j.result]()}${j.result !== 'passed' && j.reason ? `: ${j.reason}` : ''})`).join(' · ')}`) : null,
      error,
    ];
    root.replaceChildren(...nodes.filter((node): node is HTMLElement => node !== null));
  }

  try {
    await load();
  } catch (failed) {
    error.textContent = failed instanceof Error ? failed.message : String(failed);
    root.replaceChildren(h('h2', { class: 'rm-strip__title' }, m.project_review_title()), error);
  }
}
