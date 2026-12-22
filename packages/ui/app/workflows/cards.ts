/**
 * The cards of the Workflows canvas (docs/superpowers/specs/2026-10-19-workflows-design.md "The
 * canvas", "A step card"): Start and Done, and a card per step with its kind, model level, marks and
 * the Agents, Skills and Knowledge rows, or what a check step runs. Drawn from the draft; the page
 * (app/workflows.ts) hands them to the canvas.
 */
import { m } from '@orqestria/i18n';
import type { ServerAgent, SkillInfo, WorkflowInput, WorkflowProblem, WorkflowStep } from '../../src/client/api';
import { h, icon } from '../../src/dom';
import { renderAvatar } from '../../src/render/card';
import { cardTitle, DEFAULT_BUDGET, defaultReviewers, isCheck, kindLabel, REVIEW_DEFAULTS, sourceLabel, STEP_TYPES, stepOf, UPDATE_DEFAULTS } from './model';

/** What the cards are drawn from. */
export interface CardContext {
  draft: WorkflowInput;
  agents: ServerAgent[];
  skills: SkillInfo[];
}

const LEVEL_LABEL: Record<string, () => string> = {
  default: () => m.workflow_level_default(),
  light: () => m.workflow_level_light(),
  balanced: () => m.workflow_level_balanced(),
  strong: () => m.workflow_level_strong(),
};

const row = (name: string, label: string, ...values: Array<Node | string>) =>
  h('div', { class: 'wf-card__row' }, h('span', { class: 'wf-card__row-icon', title: label }, icon(name)), h('span', { class: 'wf-card__values' }, ...values));
const chip = (text: string, variant: string, title?: string, iconName?: string) =>
  h('span', { class: `wf-chip wf-chip--${variant}`, ...(title ? { title } : {}) }, iconName ? icon(iconName) : null, text);

/*
 * A card's title is its button (the canvas gives it the keyboard focus): the name says what matters
 * (Step 2 of 6, Design, lead …) and holds the visible title (WCAG 2.5.3, label in name). A click
 * anywhere on the card chooses it too. The subtitle, marks and rows are drawn for the eye; the step's
 * settings say the same in the panel.
 */
const tray = (...rows: HTMLElement[]) => h('div', { class: 'wf-card__tray', 'aria-hidden': 'true' }, ...rows);

function cardHead(iconName: string, title: string, name: string, invalid: boolean, subtitle: string, ...marks: Array<Node | null>): HTMLElement {
  return h('div', { class: 'wf-card__head' },
    h('span', { class: 'wf-card__icon' }, icon(iconName)),
    h('div', { class: 'wf-card__title' },
      h('button', { type: 'button', class: 'wf-card__name', 'data-card-focus': '', 'aria-label': name, 'aria-invalid': invalid ? 'true' : null }, title),
      h('small', { 'aria-hidden': 'true' }, subtitle)),
    h('span', { class: 'wf-card__marks', 'aria-hidden': 'true' }, ...marks));
}

/** The Start card (worktree and budget) or the Done card. */
export function endCard(ctx: CardContext, id: 'start' | 'done'): HTMLElement {
  const start = id === 'start';
  const card = h('div', { class: `wf-card wf-card--${id} wf-kind-${id}` },
    h('span', { class: `wf-port ${start ? 'wf-port--out' : 'wf-port--in'}`, 'aria-hidden': 'true' }),
    cardHead(start ? 'bxs-bolt' : 'bx-check', cardTitle(id), cardTitle(id), false, start ? m.workflow_start_subtitle() : m.workflow_done_subtitle()));
  if (start) {
    card.append(tray(
      row('bx-git-branch', m.workflow_row_worktree(), chip(m.workflow_worktree_value(), 'mono')),
      row('bx-tachometer', m.workflow_row_budget(), chip(m.workflow_budget_value({ count: ctx.draft.budget ?? DEFAULT_BUDGET }), 'muted'))));
  }
  return card;
}

/** A step's card. `own` is its place among the workflow's own steps; null for an automatic step. */
export function stepCard(ctx: CardContext, type: string, own: { index: number; count: number } | null, problems: WorkflowProblem[]): HTMLElement {
  const def = STEP_TYPES[type] ?? { kind: 'document' as const, icon: 'bx-square' };
  const step = stepOf(ctx.draft, type) ?? { type };
  const title = cardTitle(type);
  const gate = step.gate === true;
  const lead = step.lead ? ctx.agents.find((agent) => agent.id === step.lead) : undefined;
  const name = [own ? m.workflow_card_step({ index: own.index, count: own.count, title }) : m.workflow_card_automatic({ title })];
  if (step.lead) name.push(m.workflow_card_lead({ agent: lead?.name ?? step.lead }));
  if (gate) name.push(m.workflow_card_gate());
  if (problems.length) name.push(m.workflow_problem_count({ count: problems.length }));

  const subtitle = own === null
    ? (type === 'merge_resolution' ? m.workflow_auto_merge() : m.workflow_auto_preview())
    : isCheck(type) ? m.workflow_check_subtitle() : `${kindLabel(def.kind)} · ${LEVEL_LABEL[step.level ?? 'default']!()}`;
  const marks = [
    own === null ? h('span', { class: 'wf-card__badge' }, m.workflow_auto_tag()) : null,
    step.instructions?.trim() ? h('span', { class: 'wf-card__mark', title: m.workflow_has_instructions() }, icon('bx-message-square-detail')) : null,
    gate ? h('span', { class: 'wf-card__mark wf-card__mark--gate', title: m.workflow_gate_bar() }, icon('bxs-check-shield')) : null,
    problems.length ? h('span', { class: 'wf-card__mark wf-card__mark--problem', title: problems.map((p) => p.message).join(' ') }, icon('bx-error-circle')) : null,
  ];
  const classes = ['wf-card', `wf-kind-${def.kind}`, own === null ? 'wf-card--auto' : '', gate ? 'wf-card--gate' : '', problems.length ? 'wf-card--invalid' : ''].filter(Boolean).join(' ');
  return h('div', { class: classes },
    h('span', { class: 'wf-port wf-port--in', 'aria-hidden': 'true' }),
    h('span', { class: 'wf-port wf-port--out', 'aria-hidden': 'true' }),
    cardHead(def.icon, title, name.join(', '), problems.length > 0, subtitle, ...marks),
    isCheck(type) ? checkTray(step) : agentTray(ctx, step, lead),
    gate ? h('div', { class: 'wf-card__gate', 'aria-hidden': 'true' }, icon('bx-pause-circle'), m.workflow_gate_bar()) : null);
}

function checkTray(step: WorkflowStep): HTMLElement {
  if (step.type === 'preview') {
    return tray(
      row('bx-camera', m.workflow_row_how(), chip(m.workflow_preview_screenshots(), 'muted')),
      row('bx-terminal', m.workflow_row_runs(), chip(m.workflow_preview_dev_server(), 'mono')));
  }
  const affected = step.tests?.scope === 'affected';
  return tray(
    row('bx-terminal', m.workflow_row_runs(), chip(m.workflow_test_command(), 'mono')),
    row('bx-filter-alt', m.workflow_row_tests(), chip(affected ? m.workflow_tests_affected() : m.workflow_tests_all(), 'muted')));
}

function agentTray(ctx: CardContext, step: WorkflowStep, lead: ServerAgent | undefined): HTMLElement {
  const avatar = (agent: ServerAgent | undefined, id: string, tooltip: string) => renderAvatar({ id, name: agent?.name ?? id, avatarUrl: agent?.avatarUrl ?? null }, tooltip, 'wf-avatar');
  const leadView = step.lead
    ? h('span', { class: 'wf-lead' }, avatar(lead, step.lead, m.workflow_avatar_lead({ agent: lead?.name ?? step.lead })), icon('bxs-crown', 'wf-lead__crown'))
    : chip(m.workflow_lead_auto(), 'auto', m.workflow_lead_auto_hint(), 'bx-shuffle');
  const chosen = step.reviewerIds ?? [];
  const byRules = Math.max(0, (step.reviewerCount ?? defaultReviewers(step.type)) - chosen.length);
  const reviewers = h('span', { class: 'wf-avatars' },
    ...chosen.map((id) => {
      const agent = ctx.agents.find((a) => a.id === id);
      return avatar(agent, id, m.workflow_avatar_reviewer({ agent: agent?.name ?? id }));
    }),
    byRules ? h('span', { class: 'wf-avatar wf-avatar--more', title: m.workflow_reviewers_rules({ count: byRules }) }, `+${byRules}`) : null);

  const skillIds = step.skillIds ?? [];
  const skillName = (id: string) => ctx.skills.find((s) => s.id === id)?.name ?? id;
  const skills = skillIds.length
    ? [chip(skillName(skillIds[0]!), 'skill', skillIds.map(skillName).join(', '), 'bx-extension'), skillIds.length > 1 ? chip(`+${skillIds.length - 1}`, 'muted') : null]
    : [chip(m.workflow_skills_none(), 'empty')];

  const reads = step.reads ?? [];
  const saves = Boolean(STEP_TYPES[step.type]?.saves);
  const readsChip = reads.length ? chip(reads.length === 1 ? sourceLabel(reads[0]!) : m.workflow_source_count({ count: reads.length }), 'reads', reads.map(sourceLabel).join(', '), 'bx-book-open') : null;
  const knowledge = (STEP_TYPES[step.type]?.kind === 'knowledge' ? knowledgeChips(step, readsChip) : [
    readsChip,
    saves ? chip(m.workflow_saves(), 'saves', m.workflow_saves_hint(), 'bx-save') : null,
  ]).filter(Boolean) as HTMLElement[];

  return tray(
    row('bx-bot', m.workflow_row_agents(), leadView, h('span', { class: 'wf-card__sep', 'aria-hidden': 'true' }), reviewers),
    row('bx-extension', m.workflow_row_skills(), ...skills.filter((x): x is HTMLElement => x !== null)),
    row('bx-book-content', m.workflow_row_knowledge(), ...(knowledge.length ? knowledge : [chip(m.workflow_knowledge_none(), 'empty')])));
}

/** A knowledge step's Knowledge row: what it looks at (all documents, or the chosen types) and what it does on approval. */
function knowledgeChips(step: WorkflowStep, readsChip: HTMLElement | null): Array<HTMLElement | null> {
  const looks = readsChip ?? chip(m.workflow_knowledge_all_docs(), 'reads', m.workflow_knowledge_all_docs_hint(), 'bx-book-open');
  if (step.type === 'knowledge_review') {
    const review = { ...REVIEW_DEFAULTS, ...step.review };
    return [
      looks,
      review.handOn ? chip(m.workflow_kn_hands_on(), 'saves', m.workflow_kn_hands_on_hint(), 'bx-share') : null,
      review.flagOutdated ? chip(m.workflow_kn_flags(), 'saves', m.workflow_kn_flags_hint(), 'bx-flag') : null,
      review.onContradiction === 'ask' ? chip(m.workflow_kn_asks(), 'saves', m.workflow_kn_asks_hint(), 'bx-shield-quarter') : null,
    ];
  }
  const update = { ...UPDATE_DEFAULTS, ...step.update };
  const does = !update.rewrite ? chip(m.workflow_kn_flags_only(), 'saves', m.workflow_kn_flags_only_hint(), 'bx-flag')
    : update.propose ? chip(m.workflow_kn_proposes(), 'saves', m.workflow_kn_proposes_hint(), 'bx-git-pull-request')
    : chip(m.workflow_kn_updates(), 'saves', m.workflow_kn_updates_hint(), 'bx-save');
  return [looks, does];
}
