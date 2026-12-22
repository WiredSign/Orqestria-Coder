/**
 * The hand-off card that closes a finished Agent Hub task (packages/server/src/handoff.ts): what was
 * built, where to open it, the latest pictures, steps to try, what was checked, what is good to
 * know, and a footer with the work item, its commit, the tokens and who worked on it.
 */
import { getLocale, m } from '@orqestria/i18n';
import type { Attachment, LaunchTargetRef, MergeProblem, OrqestriaClient, TaskHandoff } from '../src/client/api';
import { h, icon } from '../src/dom';
import { renderMarkdown } from '../src/markdown';
import { documentHref } from './appLinks';
import { formatTokens } from './dashboard';
import { gitCommitHref, gitItemHref } from './gitLinks';
import { openPointText } from './hub/noteFormatters';
import { waitReasonText } from './goLiveTexts';
import { renderMessageFiles } from './hubAttachments';
import { integrationState } from './runText';

/** Portraits the footer shows before "+N". */
const FACES = 3;
const NEW_TAB_REL = 'noopener noreferrer'; // i18n-ignore: a rel value

export interface HandoffDeps {
  client: OrqestriaClient;
  /** The project the card belongs to: its goals draft is looked up there. */
  projectId: string | null;
  /** A teammate's portrait by name; Cortex has its mark. */
  portrait: (name: string) => HTMLElement;
  openWorkItem: (workItemId: string) => void;
  /** Opens the project on this computer; without it the card has no Open project. */
  openLaunchModal?: (target?: LaunchTargetRef) => void;
}

type Tone = 'ok' | 'warn' | 'bad';

const GOALS_KEY = 'project:goals'; // i18n-ignore: a document key

/**
 * The goals draft the person is asked to confirm, with the two ways to answer it on the spot: open
 * it in Knowledge, or confirm it here. The draft is looked up live, so a card written before the
 * person confirmed it (or before cards carried a link) shows the goals as confirmed, not as waiting.
 */
function goalsLine(deps: HandoffDeps): HTMLElement {
  const open = h('a', { class: 'cai-button cai-button--small hub-handoff__need-open', href: '#/knowledge' }, m.hub_handoff_goals_open());
  const confirm = h('button', { type: 'button', class: 'cai-button cai-button--dark cai-button--small hub-handoff__need-confirm', disabled: true }, m.hub_handoff_goals_confirm());
  const need = h('div', { class: 'hub-handoff__need' }, h('span', { class: 'hub-handoff__need-text' }, m.hub_handoff_confirm_goals()),
    h('span', { class: 'hub-handoff__need-actions' }, confirm, open));
  const li = h('li', { 'data-tone': 'warn' }, icon('bx-error-circle'), need);
  const confirmed = () => {
    li.dataset.tone = 'ok';
    li.replaceChildren(icon('bx-check-circle'), m.hub_handoff_goals_confirmed());
  };
  if (!deps.projectId) return li;
  void deps.client.knowledge(deps.projectId).then((docs) => {
    const goals = docs.find((d) => d.canonicalKey === GOALS_KEY);
    if (!goals || goals.humanProtected) return confirmed();
    open.setAttribute('href', documentHref(goals.id));
    // The draft reads on the card, folded, so the person confirms what they have read.
    void deps.client.document(goals.id).then((detail) => {
      const text = detail.revisions[0]?.content.trim();
      if (text) need.appendChild(h('details', { class: 'hub-handoff__need-goals' }, h('summary', {}, m.hub_handoff_goals_read()),
        h('div', { class: 'hub-handoff__need-goals-text td-markdown' }, renderMarkdown(text))));
    }).catch(() => undefined);
    confirm.disabled = false;
    confirm.addEventListener('click', () => {
      confirm.disabled = true;
      deps.client.setProtection(goals.id, true).then(confirmed, () => { confirm.disabled = false; });
    });
  }).catch(() => undefined);
  return li;
}

type RoadmapLine = NonNullable<TaskHandoff['roadmap']>[number];
const ROADMAP_TONE: Record<RoadmapLine['state'], Tone> = { proven: 'ok', waiting: 'warn', failed: 'bad', open: 'warn' };
const ROADMAP_ICON: Record<RoadmapLine['state'], string> = { proven: 'bx-check-circle', waiting: 'bx-time-five', failed: 'bx-x-circle', open: 'bx-radio-circle' };

function roadmapState(line: RoadmapLine): string {
  switch (line.state) {
    case 'proven': return m.hub_handoff_roadmap_proven();
    case 'waiting': return m.hub_handoff_roadmap_waiting();
    case 'failed': return line.reason ? m.hub_handoff_roadmap_failed({ reason: line.reason }) : m.hub_handoff_roadmap_failed_plain();
    default: return m.hub_handoff_roadmap_open();
  }
}

/** What needs the person first: a failed proof, then a pending check, then the unchecked, the proven last. */
const ROADMAP_ORDER: Record<RoadmapLine['state'], number> = { failed: 0, waiting: 1, open: 2, proven: 3 };
/** Criteria shown before "Show N more". */
const ROADMAP_SHOWN = 5;

/**
 * The Roadmap criteria the work served (Roadmap design C25): the mark says the state, words follow only
 * where they add something (why it failed, what it waits for), and the title counts the proven ones.
 */
function roadmapSection(lines: RoadmapLine[]): HTMLElement {
  const paths = [...new Set(lines.map((l) => l.path))];
  const proven = lines.filter((l) => l.state === 'proven').length;
  const sorted = [...lines].sort((a, b) => ROADMAP_ORDER[a.state] - ROADMAP_ORDER[b.state]);
  const items = sorted.map((l, i) => {
    const state = roadmapState(l);
    const mark = h('i', { class: `bx ${ROADMAP_ICON[l.state]}`, role: 'img', 'aria-label': state, title: state });
    const li = h('li', { 'data-state': l.state, 'data-tone': ROADMAP_TONE[l.state], title: l.path }, mark,
      h('div', { class: 'hub-handoff__decision' },
        h('span', { class: 'hub-handoff__criterion' }, l.criterion),
        l.state === 'failed' || l.state === 'waiting' ? h('div', { class: 'hub-handoff__why' }, state) : null));
    li.hidden = i >= ROADMAP_SHOWN;
    return li;
  });
  const list = h('ul', { class: 'hub-handoff__checks hub-handoff__roadmap' }, ...items);
  const rest = items.length - ROADMAP_SHOWN;
  let more: HTMLElement | null = null;
  if (rest > 0) {
    more = h('button', { type: 'button', class: 'hub-handoff__roadmap-more' }, m.hub_handoff_roadmap_more({ count: rest }));
    more.addEventListener('click', () => { for (const li of items) li.hidden = false; more!.remove(); });
  }
  // Folded once every criterion is proven: then the tally says it all.
  return fold(paths.length === 1 ? m.hub_handoff_roadmap({ paths: paths[0]! }) : m.hub_handoff_roadmap_parts({ count: paths.length }),
    m.hub_handoff_roadmap_tally({ proven, total: lines.length }), proven < lines.length, list, more);
}

/** A folded row of the card: a title with its count, the content under it. */
function fold(title: string, tally: string | null, open: boolean, ...children: Array<HTMLElement | null>): HTMLDetailsElement {
  const details = h('details', { class: 'hub-handoff__section hub-handoff__fold' },
    h('summary', { class: 'hub-handoff__section-title' }, title, tally ? h('span', { class: 'hub-handoff__tally' }, tally) : null),
    h('div', { class: 'hub-handoff__fold-body' }, ...children)) as HTMLDetailsElement;
  details.open = open;
  return details;
}

const names = (list: string[]) => new Intl.ListFormat(getLocale(), { type: 'conjunction' }).format(list);
const problems = (list: MergeProblem[]) => list.map((p) => m.hub_note_merge_problem({ title: p.title, problem: 'state' in p ? integrationState(p.state) : p.error })).join('; ');

/** The chip in the card's head: go-live's word once it has one, else where the merge left the work. */
function stateOf(note: TaskHandoff): { state: string; text: string } {
  switch (note.live?.state) {
    case 'published': return { state: 'live', text: m.hub_handoff_state_live() };
    case 'pending': return { state: 'pending', text: m.hub_handoff_state_pending() };
    case 'waiting': return { state: 'waiting', text: m.hub_handoff_state_waiting() };
    case 'failed': return { state: 'failed', text: m.hub_handoff_state_failed() };
  }
  if (note.end.state === 'merged') return { state: 'merged', text: m.hub_handoff_state_merged({ branch: note.end.branch }) };
  if (note.end.state === 'merge_problems') return { state: 'stuck', text: m.hub_handoff_state_stuck() };
  return { state: 'unmerged', text: m.hub_handoff_state_unmerged() };
}

/** What the person should know about where the work is: not merged, stuck merging, or not live. */
function whereLimits(note: TaskHandoff): string[] {
  const out: string[] = [];
  if (note.end.state === 'not_merged') out.push(m.hub_note_not_merged());
  if (note.end.state === 'no_merge') out.push(m.hub_note_all_done_no_merge());
  if (note.end.state === 'merge_problems') out.push(m.hub_note_merge_problems({ branch: note.end.branch, problems: problems(note.end.problems) }));
  if (note.live?.state === 'waiting') out.push(m.hub_handoff_waiting({ reason: waitReasonText(note.live.reason) }));
  if (note.live?.state === 'failed') out.push(note.live.environment === 'live' ? m.hub_handoff_failed_live() : m.hub_handoff_failed_test());
  if (note.live?.state === 'other_branch') out.push(m.hub_note_publish_other_branch({ branch: note.live.branch }));
  return out;
}

function checks(note: TaskHandoff): Array<{ tone: Tone; text: string; command?: string | null }> {
  const out: Array<{ tone: Tone; text: string; command?: string | null }> = [];
  for (const t of note.tests) {
    const text = {
      passed: m.hub_handoff_tests_passed,
      failed: m.hub_handoff_tests_failed,
      none: m.hub_handoff_tests_none,
      unsafe: m.hub_handoff_tests_unsafe,
      off: m.hub_handoff_tests_off,
      not_started: m.hub_handoff_tests_not_started,
      timed_out: m.hub_handoff_tests_timed_out,
      stood_in: m.hub_handoff_tests_stood_in,
      inherited: m.hub_handoff_tests_inherited,
    }[t.result]();
    out.push({ tone: t.result === 'passed' ? 'ok' : t.result === 'failed' ? 'bad' : 'warn', text, command: t.result === 'none' || t.result === 'off' ? null : t.command });
  }
  const tryout = note.tryout;
  if (tryout?.state === 'ok') out.push({ tone: 'ok', text: m.hub_handoff_tryout_ok({ count: tryout.pictures }) });
  if (tryout?.state === 'none') out.push({ tone: 'warn', text: m.hub_handoff_tryout_none({ error: tryout.error ?? m.hub_note_no_screen() }) });
  if (tryout?.state === 'app_failing') out.push({ tone: 'bad', text: m.hub_handoff_tryout_failing() });
  if (note.reviewers.length) out.push({ tone: 'ok', text: m.hub_handoff_approved({ names: names(note.reviewers) }) });
  return out;
}

/** `task` is the card's own title: a line about the card's own work does not repeat it. */
function limitText(limit: TaskHandoff['limits'][number], task: string): string {
  switch (limit.kind) {
    case 'review_notes': return m.hub_handoff_review_notes({ count: limit.count });
    case 'way_forward': return limit.title === task ? m.hub_handoff_way_forward_here({ choice: limit.choice }) : m.hub_handoff_way_forward({ title: limit.title, choice: limit.choice });
    case 'screens_failed': return m.hub_handoff_screens_failed({ count: limit.count });
    case 'open_point': return openPointText(limit.title, limit.gate, limit.lines);
  }
}

const CHECK_ICON: Record<Tone, string> = { ok: 'bx-check-circle', warn: 'bx-error-circle', bad: 'bx-x-circle' };

/** The card for a hand-off note; `extraClass` is the chat's (a fresh message pops in). */
export function renderHandoff(note: TaskHandoff, messageId: string, attachments: Attachment[], deps: HandoffDeps, extraClass = ''): HTMLElement {
  const section = (title: string, ...children: Array<HTMLElement | null>) => h('div', { class: 'hub-handoff__section' }, h('div', { class: 'hub-handoff__section-title' }, title), ...children);
  const card = h('div', { class: `hub-handoff${extraClass}`, role: 'group', 'aria-label': m.hub_note_handoff({ title: note.title }), 'data-message-id': messageId });

  const { state, text } = stateOf(note);
  card.appendChild(h('div', { class: 'hub-handoff__head' },
    h('div', { class: 'hub-handoff__meta' }, h('span', { class: 'hub-handoff__label' }, m.hub_handoff_label()),
      h('span', { class: 'hub-handoff__state', 'data-state': state }, text)),
    h('strong', { class: 'hub-handoff__title' }, note.title)));
  // The speaker's words: shown as text, three lines of it until the person asks for the rest.
  if (note.summary) {
    const summary = h('p', { class: 'hub-handoff__summary' }, note.summary);
    card.appendChild(summary);
    requestAnimationFrame(() => {
      if (summary.scrollHeight <= summary.clientHeight + 1) return;
      const more = h('button', { type: 'button', class: 'hub-handoff__summary-more', 'aria-expanded': 'false' }, m.hub_handoff_summary_more());
      more.addEventListener('click', () => {
        const open = summary.classList.toggle('is-open');
        more.setAttribute('aria-expanded', String(open));
        more.textContent = open ? m.hub_handoff_summary_less() : m.hub_handoff_summary_more();
      });
      summary.after(more);
    });
  }
  // What was checked, in one line under the summary.
  const checked = checks(note);
  if (checked.length) {
    card.appendChild(h('ul', { class: 'hub-handoff__checks hub-handoff__checked', 'aria-label': m.hub_handoff_checked() },
      ...checked.map((c) => h('li', { 'data-tone': c.tone, title: c.command ?? '' }, icon(CHECK_ICON[c.tone]), c.text))));
  }

  // Where to open it: the live site once it is published, the project on this computer once it is merged.
  const url = note.live?.state === 'published' && note.live.url && /^https?:\/\//i.test(note.live.url) ? note.live.url : null;
  const open: HTMLElement[] = [];
  if (url) open.push(h('a', { class: 'cai-button cai-button--dark hub-handoff__live', href: url, target: '_blank', rel: NEW_TAB_REL }, m.hub_handoff_open_live()));
  if (note.end.state === 'merged' && deps.openLaunchModal) {
    const project = h('button', { type: 'button', class: 'cai-button hub-handoff__project' }, m.hub_task_open_project());
    project.addEventListener('click', () => deps.openLaunchModal?.({ kind: 'main' }));
    open.push(project);
  }
  if (open.length) card.appendChild(h('div', { class: 'hub-handoff__open' }, ...open));

  // The pictures always show; each screen opens on the live site once there is one.
  if (attachments.length) card.appendChild(h('div', { class: 'hub-handoff__shots' }, renderMessageFiles(deps.client, attachments)));
  if (note.screens.length) {
    card.appendChild(h('div', { class: 'hub-handoff__screens' }, ...note.screens.map((s) => {
      const parts = [icon('bx-window-open'), h('span', { class: 'hub-handoff__screen-title' }, s.title), h('code', { class: 'hub-handoff__screen-path' }, s.path)];
      return url
        ? h('a', { class: 'hub-handoff__screen', href: `${url.replace(/\/+$/, '')}${s.path.startsWith('/') ? '' : '/'}${s.path}`, target: '_blank', rel: NEW_TAB_REL }, ...parts)
        : h('span', { class: 'hub-handoff__screen' }, ...parts);
    })));
  }

  // What waits for the person, first and in one place: the goals draft and every assumption made for lack of information.
  // An assumption reads as the choice, then who assumed it and why, in one quiet line each.
  const assumption = (d: NonNullable<TaskHandoff['decided']>[number]) => h('li', { 'data-tone': 'warn' }, icon('bx-help-circle'),
    h('div', { class: 'hub-handoff__decision' },
      h('div', {}, d.title === note.title ? d.choice : m.hub_handoff_decided_line({ title: d.title, choice: d.choice })),
      h('div', { class: 'hub-handoff__by' }, h('span', {}, d.by), h('span', { class: 'hub-handoff__assumed' }, m.hub_handoff_assumed())),
      d.why ? h('div', { class: 'hub-handoff__why' }, d.why) : null));
  const decision = (d: NonNullable<TaskHandoff['decided']>[number]) => h('li', { 'data-tone': d.assumed ? 'warn' : 'ok' }, icon(d.assumed ? 'bx-help-circle' : 'bx-check-circle'),
    h('div', { class: 'hub-handoff__decision' },
      h('div', {}, d.title === note.title ? d.choice : m.hub_handoff_decided_line({ title: d.title, choice: d.choice }),
        h('span', { class: 'hub-handoff__avatar', title: d.by }, deps.portrait(d.by)), d.by,
        d.assumed ? h('span', { class: 'hub-handoff__chip', 'data-tone': 'warn' }, m.hub_handoff_assumed()) : null),
      d.why ? h('div', { class: 'hub-handoff__why' }, d.why) : null));
  const assumed = (note.decided ?? []).filter((d) => d.assumed);
  if (note.goalsUnconfirmed || assumed.length) {
    card.appendChild(section(m.hub_handoff_needs_you(), h('ul', { class: 'hub-handoff__checks hub-handoff__needs-you' },
      note.goalsUnconfirmed ? goalsLine(deps) : null, ...assumed.map(assumption))));
  }

  // The rest folds away: open only where something went wrong.
  const folds: HTMLElement[] = [];
  if (note.steps.length) {
    folds.push(fold(m.hub_handoff_try(), String(note.steps.length + note.moreSteps), false, h('ul', { class: 'hub-handoff__steps' },
      ...note.steps.map((step) => h('li', {}, icon('bx-checkbox'), step)),
      note.moreSteps ? h('li', { class: 'hub-handoff__more-steps' }, m.hub_handoff_more_steps({ count: note.moreSteps })) : null)));
  }
  const decided = (note.decided ?? []).filter((d) => !d.assumed);
  if (decided.length) folds.push(fold(m.hub_handoff_decided(), String(decided.length), false, h('ul', { class: 'hub-handoff__checks hub-handoff__decided' }, ...decided.map(decision))));
  // The Roadmap criteria the work served: proven on the merged code, or not yet, and why (Roadmap design C25).
  if (note.roadmap?.length) folds.push(roadmapSection(note.roadmap));
  const where = whereLimits(note);
  const limits = [...where, ...note.limits.map((l) => limitText(l, note.title))];
  if (limits.length) {
    const notes = fold(m.hub_handoff_notes(), String(limits.length), where.length > 0, h('ul', {}, ...limits.map((line) => h('li', {}, line))));
    notes.classList.add('hub-handoff__limits');
    folds.push(notes);
  }
  if (note.learned) folds.push(h('ul', { class: 'hub-handoff__checks hub-handoff__learned' }, h('li', { 'data-tone': 'ok' }, icon('bx-bulb'), m.hub_handoff_learned({ count: note.learned }))));
  if (folds.length) card.appendChild(h('div', { class: 'hub-handoff__folds' }, ...folds));

  const foot = h('div', { class: 'hub-handoff__foot' });
  if (note.workItemId) {
    const board = h('button', { type: 'button', class: 'hub-handoff__chip hub-handoff__board' }, icon('bx-columns'), m.hub_task_on_board());
    board.addEventListener('click', () => deps.openWorkItem(note.workItemId!));
    foot.appendChild(board);
  }
  if (note.commit) foot.appendChild(h('a', { class: 'hub-handoff__chip hub-handoff__git hub-handoff__sha', href: gitCommitHref(note.commit), title: m.hub_handoff_open_git() }, icon('bx-git-commit'), note.commit.slice(0, 7)));
  else if (note.gitItemId) foot.appendChild(h('a', { class: 'hub-handoff__chip hub-handoff__git', href: gitItemHref(note.gitItemId), title: m.hub_handoff_open_git() }, icon('bx-git-branch'), m.shell_nav_git()));
  if (note.tokens !== null) foot.appendChild(h('span', { class: 'hub-handoff__tokens' }, icon('bx-bolt-circle'), m.hub_handoff_tokens({ count: formatTokens(note.tokens) })));
  if (note.people.length) {
    const more = note.people.length - FACES;
    foot.appendChild(h('span', { class: 'hub-handoff__people', role: 'img', 'aria-label': m.hub_handoff_people({ names: names(note.people) }) },
      ...note.people.slice(0, FACES).map((name) => h('span', { class: 'hub-handoff__avatar', title: name }, deps.portrait(name))),
      more > 0 ? h('span', { class: 'hub-handoff__more' }, m.hub_handoff_people_more({ count: more })) : null));
  }
  if (foot.childElementCount) card.appendChild(foot);
  return card;
}
