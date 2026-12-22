/**
 * Pure operations on a workflow draft (docs/superpowers/specs/2026-10-19-workflows-design.md "The
 * canvas", "The right-hand panel"): add, remove, move and change steps, put agents, skills and
 * knowledge on them, and the order the canvas draws, with the automatic steps where the engine
 * would put them. Every operation returns a new draft, or the same one when nothing changes. No
 * DOM and no requests.
 */
import { getLocale, m } from '@orqestria/i18n';
import type { ModelLevels, SkillInfo, WorkflowInput, WorkflowStep } from '../../src/client/api';
import { phaseTitle } from '../../src/phaseNames';
import { PROVIDER_LABEL } from '../modelPicker';

/** How a card is coloured: by what the step does (the spec's kinds). */
export type StepKind = 'document' | 'change' | 'check' | 'plan' | 'knowledge';

/**
 * What the page draws of each step type (packages/server/src/workflow/templates.ts PHASES): its
 * kind, its icon, the Knowledge Base document type it saves its approved result as (`saves`, the
 * type's `knowledge.docType`), and its Board column when that is Validating (`board`; Running
 * otherwise).
 */
export const STEP_TYPES: Record<string, { kind: StepKind; icon: string; saves?: string; board?: 'validating' }> = {
  dynamic: { kind: 'change', icon: 'bx-bot' },
  merge_resolution: { kind: 'change', icon: 'bx-git-merge' },
  specification: { kind: 'document', icon: 'bx-clipboard', saves: 'spec' },
  design: { kind: 'document', icon: 'bx-palette', saves: 'architecture' },
  implementation_plan: { kind: 'document', icon: 'bx-list-ol', saves: 'impl_plan' },
  implementation: { kind: 'change', icon: 'bx-code-alt' },
  testing: { kind: 'check', icon: 'bx-test-tube', board: 'validating' },
  preview: { kind: 'check', icon: 'bx-camera', board: 'validating' },
  documentation: { kind: 'change', icon: 'bx-book-open', saves: 'impl_note', board: 'validating' },
  diagnosis: { kind: 'document', icon: 'bx-search-alt', saves: 'bug' },
  fix_plan: { kind: 'document', icon: 'bx-list-check' },
  fix: { kind: 'change', icon: 'bx-wrench' },
  regression: { kind: 'check', icon: 'bx-revision', board: 'validating' },
  investigation: { kind: 'document', icon: 'bx-search' },
  decision: { kind: 'document', icon: 'bx-bulb', saves: 'spike', board: 'validating' },
  planning: { kind: 'plan', icon: 'bx-sitemap', saves: 'plan' },
  knowledge_review: { kind: 'knowledge', icon: 'bx-book-reader' },
  knowledge_update: { kind: 'knowledge', icon: 'bx-book-add', board: 'validating' },
};

/** The steps the engine puts in by itself (packages/server/src/workflow/steps.ts AUTOMATIC_TYPES). */
export const AUTOMATIC_TYPES: readonly string[] = ['merge_resolution', 'preview'];
/** The steps that read the Knowledge Base as a whole (steps.ts KNOWLEDGE_STEP_TYPES). */
export const KNOWLEDGE_STEPS: readonly string[] = ['knowledge_review', 'knowledge_update'];
/** The step types a person places, by the library's groups and in their order: the knowledge steps first. */
export const STEP_GROUPS: ReadonlyArray<{ id: 'knowledge' | 'steps'; types: readonly string[] }> = [
  { id: 'knowledge', types: KNOWLEDGE_STEPS },
  {
    id: 'steps',
    types: [
      'specification', 'design', 'implementation_plan', 'implementation', 'documentation', 'testing',
      'diagnosis', 'fix_plan', 'fix', 'regression', 'investigation', 'decision', 'planning',
    ],
  },
];
/** Every step type a person places, in the library's order. */
export const PLACEABLE_TYPES: readonly string[] = STEP_GROUPS.flatMap((group) => group.types);
/** The step types that change the project's code (steps.ts WRITES_CODE). */
export const WRITES_CODE: readonly string[] = ['implementation', 'fix', 'dynamic'];
/** Chosen reviewers a step can have (steps.ts LIMITS.reviewerCount), and its count when none is set (templates.ts). */
export const MAX_REVIEWERS = 3;
export const DEFAULT_REVIEWERS = 2;
/** Agent runs per run when the workflow sets none (packages/server/src/workflow/steps.ts). */
export const DEFAULT_BUDGET = 40;
/** The seeded model levels (steps.ts MODEL_LEVEL_DEFAULTS), shown when the runtime's table cannot be loaded. */
export const DEFAULT_MODEL_LEVELS: ModelLevels = {
  'claude-code': { light: 'haiku', balanced: 'sonnet', strong: 'opus' },
  codex: { light: 'luna', balanced: 'sol', strong: 'astra' },
  antigravity: { light: 'hydrogen-low', balanced: 'hydrogen-high', strong: 'carbon-high' },
};

export const isAutomatic = (type: string): boolean => AUTOMATIC_TYPES.includes(type);
export const isKnowledgeStep = (type: string): boolean => KNOWLEDGE_STEPS.includes(type);
/** What a Knowledge review and a Knowledge update do when their step sets nothing (steps.ts reviewSettings, updateSettings). */
export const REVIEW_DEFAULTS = { handOn: true, flagOutdated: true, onContradiction: 'ask' as 'ask' | 'note' };
export const UPDATE_DEFAULTS = { rewrite: true, revalidate: true, propose: false };
/** Testing, Regression tests and Preview: the orchestrator runs them, no agent. */
export const isCheck = (type: string): boolean => STEP_TYPES[type]?.kind === 'check';

/** A step type's reviewer count when its step sets none (templates.ts `reviewers`). */
export function defaultReviewers(type: string): number {
  if (isCheck(type) || type === 'dynamic') return 0;
  return type === 'knowledge_review' ? 1 : DEFAULT_REVIEWERS;
}

const KIND_LABEL: Record<StepKind, () => string> = {
  document: () => m.workflow_kind_document(),
  change: () => m.workflow_kind_change(),
  check: () => m.workflow_kind_check(),
  plan: () => m.workflow_kind_plan(),
  knowledge: () => m.workflow_kind_knowledge(),
};
/** What a kind of step is called: Document, Code change, Check, Plan, Knowledge. */
export const kindLabel = (kind: StepKind): string => KIND_LABEL[kind]();

/** The knowledge a step can read before it starts (steps.ts KNOWLEDGE_SOURCES), as a person names it. */
const SOURCES: Record<string, () => string> = {
  spec: () => m.workflow_source_spec(),
  architecture: () => m.workflow_source_architecture(),
  impl_plan: () => m.workflow_source_impl_plan(),
  impl_note: () => m.workflow_source_impl_note(),
  bug: () => m.workflow_source_bug(),
  plan: () => m.workflow_source_plan(),
  spike: () => m.workflow_source_spike(),
};
export const KNOWLEDGE_SOURCES: readonly string[] = Object.keys(SOURCES);
export const sourceLabel = (id: string): string => SOURCES[id]?.() ?? id;

/** Why a skill cannot reach a prompt, with what to do on the Skills page. */
export function skillReason(skill: Pick<SkillInfo, 'status' | 'trust'>): string {
  if (skill.trust === 'blocked') return m.workflow_insp_skill_blocked();
  if (skill.status === 'missing') return m.workflow_insp_skill_missing();
  if (skill.trust === 'untrusted') return m.workflow_insp_skill_untrusted();
  return m.workflow_insp_skill_changed();
}

/** The name of a card: Start, Done or the step type's title. */
export function cardTitle(id: string): string {
  if (id === 'start') return m.workflow_start();
  if (id === 'done') return m.workflow_done();
  return phaseTitle(id);
}

/** Names as one list in the page's language ("Orion and Maya"); English without the serial comma, as the runtime writes it. */
export function nameList(names: string[]): string {
  const locale = getLocale();
  return new Intl.ListFormat(locale === 'en' ? 'en-GB' : locale, { type: 'conjunction' }).format(names);
}

/** A step's settings: from the steps, or from `automatic` for the steps the engine inserts. */
export function stepOf(draft: WorkflowInput, type: string): WorkflowStep | undefined {
  return draft.steps.find((step) => step.type === type) ?? draft.automatic?.[type] ?? (isAutomatic(type) ? { type } : undefined);
}

function withStep(draft: WorkflowInput, step: WorkflowStep): WorkflowInput {
  if (isAutomatic(step.type)) return { ...draft, automatic: { ...draft.automatic, [step.type]: step } };
  return { ...draft, steps: draft.steps.map((s) => (s.type === step.type ? step : s)) };
}

/** Puts a step of `type` after the step at `afterIndex` (-1: first). A type appears once, and the automatic ones never. */
export function insertStep(draft: WorkflowInput, type: string, afterIndex: number): WorkflowInput {
  if (!STEP_TYPES[type] || isAutomatic(type) || draft.steps.some((step) => step.type === type)) return draft;
  const at = Math.max(0, Math.min(draft.steps.length, afterIndex + 1));
  // Test first is on for a new code step, as in the built-ins (the runtime's default is off).
  const step: WorkflowStep = WRITES_CODE.includes(type) ? { type, tdd: true } : { type };
  return { ...draft, steps: [...draft.steps.slice(0, at), step, ...draft.steps.slice(at)] };
}

/** Takes a step out, and its card position with it. The automatic steps stay. */
export function removeStep(draft: WorkflowInput, type: string): WorkflowInput {
  if (!draft.steps.some((step) => step.type === type)) return draft;
  const { [type]: _gone, ...layout } = draft.layout ?? {};
  return { ...draft, steps: draft.steps.filter((step) => step.type !== type), layout };
}

/** Moves a step one place earlier (-1) or later (1). The two cards trade their positions too. */
export function moveStep(draft: WorkflowInput, type: string, delta: -1 | 1): WorkflowInput {
  const from = draft.steps.findIndex((step) => step.type === type);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= draft.steps.length) return draft;
  const steps = [...draft.steps];
  const other = steps[to]!;
  steps[to] = steps[from]!;
  steps[from] = other;
  const layout = { ...draft.layout };
  const mine = layout[type];
  const theirs = layout[other.type];
  delete layout[type];
  delete layout[other.type];
  if (theirs) layout[type] = theirs;
  if (mine) layout[other.type] = mine;
  return { ...draft, steps, layout };
}

/** Changes a step's settings. Another lead clears the exact model, which belonged to the old lead's provider. */
export function updateStep(draft: WorkflowInput, type: string, patch: Partial<WorkflowStep>): WorkflowInput {
  const current = stepOf(draft, type);
  if (!current) return draft;
  const next: WorkflowStep = { ...current, ...patch, type };
  if ('lead' in patch && (patch.lead ?? null) !== (current.lead ?? null) && !('model' in patch)) delete next.model;
  return withStep(draft, next);
}

/** What is dropped on a step from the library. */
export type Drop = { kind: 'agent'; id: string } | { kind: 'skill'; id: string } | { kind: 'source'; id: string };

/**
 * Puts an agent, a skill or a knowledge source on a step, with the sentence the toast shows. The
 * first agent leads; later ones review, never on the lead's provider. A refusal keeps the draft.
 * `skills` gives the skills' names for the sentence.
 */
export function attach(
  draft: WorkflowInput,
  type: string,
  drop: Drop,
  agents: Array<{ id: string; name: string; provider: string }>,
  skills: Array<{ id: string; name: string }> = [],
): { draft: WorkflowInput; message: string; ok: boolean } {
  const title = cardTitle(type);
  const refuse = (message: string) => ({ draft, message, ok: false });
  const step = stepOf(draft, type);
  if (!step || isCheck(type)) return refuse(m.workflow_attach_refused({ step: title }));
  const done = (next: WorkflowStep, message: string) => ({ draft: withStep(draft, next), message, ok: true });

  if (drop.kind === 'skill') {
    const skill = skills.find((s) => s.id === drop.id)?.name ?? drop.id;
    const ids = step.skillIds ?? [];
    if (ids.includes(drop.id)) return refuse(m.workflow_attach_skill_already({ skill, step: title }));
    return done({ ...step, skillIds: [...ids, drop.id] }, m.workflow_attach_skill({ skill, step: title }));
  }
  if (drop.kind === 'source') {
    const source = sourceLabel(drop.id);
    const reads = step.reads ?? [];
    if (reads.includes(drop.id)) return refuse(m.workflow_attach_source_already({ step: title, source }));
    return done({ ...step, reads: [...reads, drop.id] }, m.workflow_attach_source({ step: title, source }));
  }

  const byId = (id: string) => agents.find((a) => a.id === id);
  const agent = byId(drop.id);
  const name = agent?.name ?? drop.id;
  const reviewers = step.reviewerIds ?? [];
  if (step.lead === drop.id || reviewers.includes(drop.id)) return refuse(m.workflow_attach_already({ agent: name, step: title }));
  if (!step.lead) {
    // A chosen reviewer on the new lead's provider could not review it: they leave.
    const left = reviewers.filter((id) => agent && byId(id)?.provider === agent.provider);
    const next: WorkflowStep = { ...step, lead: drop.id };
    delete next.model;
    if (step.reviewerIds) next.reviewerIds = reviewers.filter((id) => !left.includes(id));
    const message = left.length
      ? m.workflow_attach_lead_left({ agent: name, step: title, names: nameList(left.map((id) => byId(id)?.name ?? id)), count: left.length })
      : m.workflow_attach_lead({ agent: name, step: title });
    return done(next, message);
  }
  const lead = byId(step.lead);
  if (lead && agent && lead.provider === agent.provider) {
    const provider = PROVIDER_LABEL[agent.provider as keyof typeof PROVIDER_LABEL] ?? agent.provider;
    return refuse(m.workflow_attach_same_provider({ agent: name, lead: lead.name, provider }));
  }
  if (reviewers.length >= MAX_REVIEWERS) return refuse(m.workflow_attach_reviewers_full({ step: title, count: MAX_REVIEWERS }));
  const ids = [...reviewers, drop.id];
  const next: WorkflowStep = { ...step, reviewerIds: ids };
  if (ids.length > (step.reviewerCount ?? defaultReviewers(type))) next.reviewerCount = ids.length;
  return done(next, m.workflow_attach_reviewer({ agent: name, step: title }));
}

/**
 * The steps in the order the canvas draws them, Start and Done left out. With the automatic steps,
 * as the engine's `start` and `withPreview` place them (packages/server/src/orchestrator.ts):
 * Merge resolution first; Preview right after the first check that follows the last step writing
 * code, or right after that step when no check follows; no Preview without a step writing code.
 */
export function displayOrder(draft: WorkflowInput, showAutomatic: boolean): Array<{ type: string; automatic: boolean }> {
  const types = draft.steps.map((step) => step.type);
  if (!showAutomatic) return types.map((type) => ({ type, automatic: false }));
  const order = ['merge_resolution', ...types];
  const lastCode = order.findLastIndex((type) => WRITES_CODE.includes(type));
  if (lastCode >= 0 && !order.includes('preview')) {
    const check = order.findIndex((type, i) => i > lastCode && isCheck(type));
    order.splice((check === -1 ? lastCode : check) + 1, 0, 'preview');
  }
  return order.map((type) => ({ type, automatic: isAutomatic(type) }));
}
