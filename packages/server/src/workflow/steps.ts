/**
 * Workflow steps (docs/superpowers/specs/2026-10-19-workflows-design.md): the settings a person
 * can put on a step, the five built-in workflows (today's templates), how a step's settings lie
 * over its step type, and the checks a workflow must pass before it can be saved. Pure: no
 * database and no HTTP. The store, the API and the engine build on these names.
 */
import { m, type LocalizedString } from '@orqestria/i18n';
import { adapters } from '@orqestria/providers';
import { currentLocale } from '../locale.ts';
import { WORK_ITEM_TYPES, type WorkItemType } from '../workItems.ts';
import { PHASES, seedDefaultKey, phaseName, TEMPLATES, type PhaseDefinition, type PhaseId } from './templates.ts';

/** How strong a model a step asks for. `default` leaves each agent on its own model. */
export type ModelLevel = 'default' | 'light' | 'balanced' | 'strong';
export type ProviderId = 'claude-code' | 'codex' | 'antigravity';

/**
 * What a reviewer seat does (docs/superpowers/specs/2026-10-29-roles-modes-decisions-design.md, A1):
 * verify judges the work against its criteria (fixes), challenge looks for a wrong premise or a
 * missed failure mode (decisions and insights), ideate proposes beyond the scope (insights only,
 * never blocking).
 */
export const MODES = ['verify', 'challenge', 'ideate'] as const;
export type Mode = (typeof MODES)[number];

/** The document types a step can read before it starts: the Knowledge Base's `DocType`s a person picks from. */
export const KNOWLEDGE_SOURCES = ['spec', 'architecture', 'impl_plan', 'impl_note', 'bug', 'plan', 'spike'] as const;
export type KnowledgeSource = (typeof KNOWLEDGE_SOURCES)[number];

/** Settings of a check step (Testing, Regression tests). */
export interface TestSettings {
  /** `all` runs the project's test command, `affected` its affected-tests command when it has one. */
  scope?: 'all' | 'affected';
  /** Where failing tests send the run: the latest code step, or one earlier step that writes code. */
  onFail?: 'latest' | PhaseId;
  /** Fix rounds before the work is blocked. `null` or missing: the Board setting. */
  fixAttempts?: number | null;
}

/** What a Knowledge review does once its reviewers approve it. Missing fields: `reviewSettings`. */
export interface ReviewSettings {
  /** Later steps of the run read the documents it found relevant. */
  handOn?: boolean;
  /** Documents it found out of date get an outdated flag. */
  flagOutdated?: boolean;
  /** `ask`: the run waits for a person when the brief names a contradiction; `note`: it goes on. */
  onContradiction?: 'ask' | 'note';
}

/** What a Knowledge update does once its reviewers approve it. Missing fields: `updateSettings`. */
export interface UpdateSettings {
  /** Rewrite the documents the change made outdated; off, it flags them instead. */
  rewrite?: boolean;
  /** Close the outdated flags of documents it checked and found still right. */
  revalidate?: boolean;
  /** Every change becomes a proposal a person accepts or rejects. */
  propose?: boolean;
}

/**
 * One step of a workflow. `type` doubles as the step's id, because a type appears once. Every
 * other field is optional: missing means "the step type's default" (`resolveStep`).
 */
export interface StepSettings {
  type: PhaseId;
  /** An agent id; `null` or missing is Auto (the rules pick by the type's roles). */
  lead?: string | null;
  reviewerIds?: string[];
  reviewerCount?: number;
  /** One per reviewer seat, in seat order; a missing entry is verify. */
  reviewerModes?: Mode[];
  level?: ModelLevel;
  /** An exact model for the chosen lead. */
  model?: string | null;
  instructions?: string;
  tdd?: boolean;
  skillIds?: string[];
  reads?: KnowledgeSource[];
  /** An approval gate after the step. */
  gate?: boolean;
  /** Revision rounds. `null` or missing: the Board setting. */
  revisionRounds?: number | null;
  boardState?: 'running' | 'validating';
  goal?: string;
  deliverable?: string;
  rubric?: string[];
  tests?: TestSettings;
  /** Knowledge review only. */
  review?: ReviewSettings;
  /** Knowledge update only. */
  update?: UpdateSettings;
  /**
   * Preview only, set by the runtime when a run starts: the project had no try-out, so the step runs only the
   * lead's Roadmap checks that need no app (orchestrator.ts checksWithoutApp). Never a person's setting.
   */
  checksWithoutApp?: boolean;
}

/** What a person saves: everything of a workflow except what the store assigns. */
export interface WorkflowInput {
  name: string;
  /** When an agent or a person should pick this workflow for a work item. */
  description?: string;
  /** The work types that start this workflow when nothing else is chosen. */
  defaultFor: WorkItemType[];
  steps: StepSettings[];
  /** Settings of the steps the engine inserts itself. They are never part of `steps`. */
  automatic?: Partial<Record<'merge_resolution' | 'preview', StepSettings>>;
  /** Card positions on the canvas, by step type. */
  layout?: Record<string, { x: number; y: number }>;
  /** Agent runs per run. `null` or missing: the default (40). */
  budget?: number | null;
}

/** A stored workflow. */
export interface Workflow extends WorkflowInput {
  id: string;
  key: string;
  builtIn: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

/** The step type's definition with the step's settings laid over it. */
export type ResolvedStep = PhaseDefinition & { step: StepSettings };

/** A reason a workflow cannot be saved (problem) or deserves a second look (warning), as a sentence. */
export interface Problem {
  code: string;
  stepType?: PhaseId;
  message: string;
}

/** What validation needs to know about the rest of the system. */
export interface ValidationContext {
  agents: Array<{ id: string; name: string; provider: string; active: boolean }>;
  skills: Array<{ id: string; usable: boolean }>;
  /** Each provider's known model list. */
  knownModels: Record<string, readonly string[]>;
  /** The other, unarchived workflows. Their defaults count towards "every work type has one". */
  otherWorkflows: Array<{ key: string; name: string; defaultFor: WorkItemType[] }>;
  /** Names of the projects with no test command. */
  projectsWithoutTests: string[];
  /** Names of the projects with no affected-tests command. */
  projectsWithoutAffected: string[];
}

/** The built-in workflows, which keep today's template keys. */
export const BUILT_IN_KEYS = ['dynamic', 'task', 'small', 'bug', 'spike', 'epic'] as const;
export type BuiltInKey = (typeof BUILT_IN_KEYS)[number];
/** The seeded names. They are stored and a person may rename them, so they are English like other stored text. */
export const BUILT_IN_NAMES: Record<BuiltInKey, string> = {
  dynamic: 'Dynamic',
  task: 'Full workflow',
  small: 'Small task',
  bug: 'Bug fix',
  spike: 'Spike',
  epic: 'Epic planning',
};

/** Seeded "When to use" descriptions for the built-in workflows, read by agents when choosing a workflow. */
export const BUILT_IN_DESCRIPTIONS: Record<BuiltInKey, string> = {
  dynamic: 'The default for scoped tasks, bugs and subtasks with observable acceptance outcomes: one lead owns the work from start to finish within frozen scope and limits, plans, builds, consults experts when useful, verifies the result and escalates difficult recovery to the project lead.',
  task: 'Full multi-step feature development when a person wants explicit phases: specification, architecture & UX design, implementation plan, TDD implementation, test verification and documentation.',
  small: 'Focused, well-scoped changes: TDD implementation with one reviewer, then affected tests. Update documentation within implementation only when the change makes it necessary.',
  bug: 'Bug fixes and regressions: root-cause diagnosis, fix plan, TDD fix, regression tests and documentation.',
  spike: 'Read-only research, feasibility investigation, architecture exploration or technical comparison ending in a recorded decision without modifying project code.',
  epic: 'Large multi-task initiatives that should first be decomposed into ordered subtasks with dependencies and workflows.',
};

/** Steps the engine inserts when they are needed. They are never placed in a workflow's `steps`. */
export const AUTOMATIC_TYPES = ['merge_resolution', 'preview'] as const;
export const isAutomatic = (type: PhaseId): boolean => (AUTOMATIC_TYPES as readonly PhaseId[]).includes(type);

/** Every step type a person can place. */
export const PLACEABLE_TYPES: PhaseId[] = (Object.keys(PHASES) as PhaseId[]).filter((type) => !isAutomatic(type));

/** The steps that read the Knowledge Base as a whole (docs/superpowers/specs/2026-10-19-knowledge-steps-design.md). */
export const KNOWLEDGE_STEP_TYPES = ['knowledge_review', 'knowledge_update'] as const;

/** A Knowledge review's settings with the defaults filled in. */
export function reviewSettings(step: StepSettings | undefined): Required<ReviewSettings> {
  return { handOn: true, flagOutdated: true, onContradiction: 'ask', ...withoutUndefined(step?.review) };
}

/** A Knowledge update's settings with the defaults filled in. */
export function updateSettings(step: StepSettings | undefined): Required<UpdateSettings> {
  return { rewrite: true, revalidate: true, propose: false, ...withoutUndefined(step?.update) };
}

function withoutUndefined<T extends object>(value: T | undefined): Partial<T> {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Step types that change the project's code: the only ones failing tests can go back to. */
export const WRITES_CODE: readonly PhaseId[] = ['dynamic', 'implementation', 'fix'];

/**
 * The skills a step pins: its own, with test first on the shipped testing skill, and on a step that writes code
 * Ponytail, which its builder works by and its reviewers review by. `idOf` gives a shipped skill's id, null when absent.
 */
export function stepSkillIds(phase: ResolvedStep, seat: 'lead' | 'reviewer', idOf: (name: string) => string | null): string[] {
  const shipped = [phase.step.tdd ? 'testing-discipline' : null, WRITES_CODE.includes(phase.id) ? (seat === 'lead' ? 'ponytail' : 'ponytail-review') : null];
  return [...(phase.step.skillIds ?? []), ...shipped.flatMap((name) => (name && idOf(name)) || [])];
}

export const LIMITS = {
  reviewerCount: [1, 3],
  revisionRounds: [1, 10],
  fixAttempts: [1, 5],
  budget: [10, 200],
  instructions: 4000,
  description: 500,
} as const;

/** Added to the lead's prompt of a step that has Test first (TDD) on. */
export const TDD_BLOCK =
  'Work test first where the change has behaviour with logic: for each such behaviour, write a failing test, run it and see its assertion fail for the right reason, then write the code and run it again, and name in your summary the tests that failed first. A test runner that did not start is not a failing test or a passing check: resolve the setup problem or report the verification gap. Run focused tests for the affected behaviour; broaden only when the impact, failures or release requirements justify it. A change with nothing a test can check (pure copy, styling or documentation) needs no test: say in one line of your summary why.';

/**
 * The model each level means on each provider. Editable on the System page; these are the seeds.
 * Families, not versions: a run takes the newest version its CLI lists. Antigravity's carry their
 * effort (`hydrogen-high`), as its model ids do. Its CLI's list does not say which family is the
 * small or the strong one: these are the owner's choice (2026-12-10) among the families agy 1.5.27
 * lists; a family a CLI stops listing is shown on the System page and falls back (engines.ts).
 */
export const MODEL_LEVEL_DEFAULTS: Record<ProviderId, Record<Exclude<ModelLevel, 'default'>, string>> = {
  'claude-code': { light: 'haiku', balanced: 'sonnet', strong: 'opus' },
  codex: { light: 'luna', balanced: 'sol', strong: 'astra' },
  antigravity: { light: 'hydrogen-low', balanced: 'hydrogen-high', strong: 'carbon-high' },
};

const filled = (text: string | undefined): text is string => text !== undefined && text.trim() !== '';

/** The mode of a reviewer seat (0-based): the step's entry for it, else verify. */
export function seatMode(step: StepSettings, seat: number): Mode {
  return step.reviewerModes?.[seat] ?? 'verify';
}

/**
 * The step type's definition with the step's settings laid over it: the one place that says what
 * a step is at run time. Texts the step leaves empty stay the type's; check steps keep their zero
 * reviewers; Test first only exists on steps that write code.
 */
export function resolveStep(type: PhaseId, step?: StepSettings): ResolvedStep {
  const base = PHASES[type];
  const settings: StepSettings = { ...step, type };
  const rubric = settings.rubric?.filter(filled);
  return {
    ...base,
    reviewers: base.mode === 'none' || type === 'dynamic' ? 0 : (settings.reviewerCount ?? base.reviewers),
    boardState: settings.boardState ?? base.boardState,
    goal: filled(settings.goal) ? settings.goal : base.goal,
    deliverable: filled(settings.deliverable) ? settings.deliverable : base.deliverable,
    rubric: rubric && rubric.length > 0 ? rubric : [...base.rubric],
    step: {
      ...settings,
      tdd: type === 'dynamic' || (WRITES_CODE.includes(type) && settings.tdd === true),
      // A knowledge step's own settings, filled in; on any other type they mean nothing.
      review: type === 'knowledge_review' ? reviewSettings(settings) : undefined,
      update: type === 'knowledge_update' ? updateSettings(settings) : undefined,
    },
  };
}

/**
 * A built-in workflow, used by the store and reset. Code steps use Test first; small work
 * keeps one implementation review, necessary documentation in that step, and affected tests.
 */
export function builtInWorkflow(key: BuiltInKey): WorkflowInput {
  const types = TEMPLATES[key];
  if (!types) throw new Error(`Unknown built-in workflow ${key}`);
  return {
    name: BUILT_IN_NAMES[key],
    description: BUILT_IN_DESCRIPTIONS[key],
    defaultFor: WORK_ITEM_TYPES.filter((type) => seedDefaultKey(type) === key),
    steps: types.map((type): StepSettings => {
      if (key === 'small' && type === 'implementation') return {
        type, tdd: true, reviewerCount: 1,
        instructions: 'Update existing documentation within this change only when the changed behaviour, usage or setup makes it necessary. Do not create a separate document for a change that needs none.',
      };
      if ((key === 'small' || key === 'dynamic') && type === 'testing') return { type, tests: { scope: 'affected' } };
      return WRITES_CODE.includes(type) ? { type, tdd: true } : { type };
    }),
    automatic: {},
    layout: {},
  };
}


/**
 * The index of the latest step before `beforeIndex` that writes code: where failing tests go back
 * to. Documentation and Merge resolution are not code steps, so they are skipped.
 */
export function latestCodeStep(phases: PhaseId[], beforeIndex: number): number | undefined {
  for (let index = Math.min(beforeIndex, phases.length) - 1; index >= 0; index--) {
    const phase = phases[index];
    if (phase && WRITES_CODE.includes(phase)) return index;
  }
  return undefined;
}

const isPhaseId = (value: string): value is PhaseId => Object.hasOwn(PHASES, value);
const whole = (value: number, [min, max]: readonly [number, number]): boolean => Number.isInteger(value) && value >= min && value <= max;

const WORK_TYPE_NAMES: Record<WorkItemType, () => LocalizedString> = {
  epic: m.srv_workflow_type_epic,
  task: m.srv_workflow_type_task,
  subtask: m.srv_workflow_type_subtask,
  bug: m.srv_workflow_type_bug,
  spike: m.srv_workflow_type_spike,
};

/** A work type's name for a person, in the language of the request. */
export function workTypeName(type: WorkItemType): string {
  return WORK_TYPE_NAMES[type]();
}

/** A provider by its product name (Claude Code, Codex CLI, Antigravity), as the UI calls it; an unknown one by its id. */
export function providerLabel(provider: string): string {
  return Object.hasOwn(adapters, provider) ? adapters[provider as ProviderId].displayName : provider;
}

/**
 * Names joined into one list in the language of the request ("Shop, Blog and Cafe", "Implementation
 * or Fix"). Orqestria's English puts no comma before the last word, as British English does.
 */
export function nameList(names: string[], type: 'conjunction' | 'disjunction' = 'conjunction'): string {
  const locale = currentLocale();
  return new Intl.ListFormat(locale === 'en' ? 'en-GB' : locale, { type }).format(names);
}

const formatNumber = (value: number): string => value.toLocaleString(currentLocale());
const codeStepNames = (): string => nameList(WRITES_CODE.map(phaseName), 'disjunction');

/** Dynamic's final verifier must cover the last writing step, followed by automated testing. */
export function hasDynamicShape(steps: StepSettings[]): boolean {
  return steps.length === 2 && steps[0]?.type === 'dynamic' && steps[1]?.type === 'testing';
}

/**
 * Checks a workflow. Problems block saving; warnings do not. Every message is a full sentence a
 * person reads in the builder, in the language of the request, naming the step or the work type
 * the way the rest of the app does. The codes stay the same in every language.
 * `key` is the workflow's own key, so a stale copy of it in `otherWorkflows` does not count.
 */
export function validateWorkflow(input: WorkflowInput, key: string, ctx: ValidationContext): { problems: Problem[]; warnings: Problem[] } {
  const problems: Problem[] = [];
  const warnings: Problem[] = [];
  const reporter = (list: Problem[]) => (code: string, message: string, stepType?: PhaseId) => {
    list.push(stepType ? { code, stepType, message } : { code, message });
  };
  const problem = reporter(problems);
  const warn = reporter(warnings);
  const order = input.steps.map((step) => step.type);
  if ((key === 'dynamic' || order.includes('dynamic')) && !hasDynamicShape(input.steps)) problem('dynamic_shape',m.srv_dynamic_core_workflow_shape());

  // What a step says about itself, wherever it sits: its agents, ranges, model and skills.
  const checkSettings = (type: PhaseId, step: StepSettings): void => {
    const name = phaseName(type);

    const lead = step.lead ? ctx.agents.find((agent) => agent.id === step.lead) : undefined;
    if (step.lead && !lead) problem('lead_unavailable', m.srv_workflow_lead_missing({ step: name }), type);
    else if (lead && !lead.active) problem('lead_unavailable', m.srv_workflow_lead_inactive({ step: name, agent: lead.name }), type);

    const reviewerIds = step.reviewerIds ?? [];
    if (lead) {
      for (const id of reviewerIds) {
        const reviewer = ctx.agents.find((agent) => agent.id === id);
        if (reviewer && reviewer.provider === lead.provider) {
          problem('reviewer_same_provider', m.srv_workflow_reviewer_same_provider({ reviewer: reviewer.name, step: name, lead: lead.name }), type);
        }
      }
    }
    const count = resolveStep(type, step).reviewers;
    if (reviewerIds.length > count) {
      problem('too_many_reviewers', m.srv_workflow_too_many_reviewers({ step: name, chosen: reviewerIds.length, count, extra: reviewerIds.length - count }), type);
    }

    const [minReviewers, maxReviewers] = LIMITS.reviewerCount;
    if (step.reviewerCount != null && (type === 'dynamic' ? step.reviewerCount !== 0 : !whole(step.reviewerCount, LIMITS.reviewerCount))) {
      problem('out_of_range', m.srv_workflow_reviewer_count_range({ step: name, value: step.reviewerCount, min: minReviewers, max: maxReviewers }), type);
    }
    const [minRounds, maxRounds] = LIMITS.revisionRounds;
    if (step.revisionRounds != null && !whole(step.revisionRounds, LIMITS.revisionRounds)) {
      problem('out_of_range', m.srv_workflow_revision_rounds_range({ step: name, value: step.revisionRounds, min: minRounds, max: maxRounds }), type);
    }
    const fixAttempts = step.tests?.fixAttempts;
    const [minFixes, maxFixes] = LIMITS.fixAttempts;
    if (fixAttempts != null && !whole(fixAttempts, LIMITS.fixAttempts)) {
      problem('out_of_range', m.srv_workflow_fix_attempts_range({ step: name, value: fixAttempts, min: minFixes, max: maxFixes }), type);
    }
    if (step.instructions && step.instructions.length > LIMITS.instructions) {
      problem('out_of_range', m.srv_workflow_instructions_too_long({ step: name, length: formatNumber(step.instructions.length), max: formatNumber(LIMITS.instructions) }), type);
    }

    if (step.model && lead) {
      const known = ctx.knownModels[lead.provider];
      if (known && !known.includes(step.model)) {
        warn('unknown_model', m.srv_workflow_unknown_model({ model: step.model, step: name, provider: providerLabel(lead.provider), agent: lead.name }), type);
      }
    }
    const skillIds = step.skillIds ?? [];
    const unusable = skillIds.filter((id) => !ctx.skills.some((skill) => skill.id === id && skill.usable));
    if (unusable.length > 0) warn('skill_unusable', m.srv_workflow_skill_unusable({ step: name, count: unusable.length }), type);
  };

  if (input.steps.length === 0) problem('empty', m.srv_workflow_empty());

  const bothLast = order.includes('planning') && order.includes('knowledge_update');
  if (bothLast) {
    problem('knowledge_update_with_planning', m.srv_workflow_knowledge_update_with_planning({ update: phaseName('knowledge_update'), planning: phaseName('planning') }), 'knowledge_update');
  }

  const seen = new Set<PhaseId>();
  const repeated = new Set<PhaseId>();
  input.steps.forEach((step, index) => {
    const type = step.type;
    if (!isPhaseId(type)) {
      problem('unknown_step', m.srv_workflow_unknown_step({ number: index + 1, type: String(type) }));
      return;
    }
    const name = phaseName(type);
    if (isAutomatic(type)) {
      problem('automatic_step', m.srv_workflow_automatic_step({ step: name }), type);
      return;
    }
    if (!seen.has(type)) seen.add(type);
    else if (!repeated.has(type)) {
      repeated.add(type);
      problem('duplicate_step', m.srv_workflow_duplicate_step({ step: name }), type);
    }
    // Planning and Knowledge update both want the last place: one problem names the pair instead.
    const last = index === input.steps.length - 1;
    if (type === 'planning' && !last && !bothLast) {
      problem('planning_not_last', m.srv_workflow_planning_not_last({ step: name }), type);
    }
    if (type === 'knowledge_review' && index !== 0) {
      problem('knowledge_review_not_first', m.srv_workflow_knowledge_review_not_first({ step: name }), type);
    }
    if (type === 'knowledge_update' && !last && !bothLast) {
      problem('knowledge_update_not_last', m.srv_workflow_knowledge_update_not_last({ step: name }), type);
    }

    checkSettings(type, step);

    if (PHASES[type].kind === 'test') {
      if (latestCodeStep(order, index) === undefined) {
        problem('tests_without_code', m.srv_workflow_tests_without_code({ step: name, codeSteps: codeStepNames() }), type);
      }
      const onFail = step.tests?.onFail;
      if (onFail && onFail !== 'latest') {
        const target = order.indexOf(onFail);
        if (!WRITES_CODE.includes(onFail) || target < 0 || target >= index) {
          problem('on_fail_target', m.srv_workflow_on_fail_target({ step: name, codeSteps: codeStepNames() }), type);
        }
      }
      const withoutTests = ctx.projectsWithoutTests;
      if (withoutTests.length > 0) {
        warn('projects_without_tests', m.srv_workflow_projects_without_tests({ step: name, count: withoutTests.length, projects: nameList(withoutTests) }), type);
      }
      const withoutAffected = ctx.projectsWithoutAffected;
      if (step.tests?.scope === 'affected' && withoutAffected.length > 0) {
        warn('affected_fallback', m.srv_workflow_affected_fallback({ step: name, count: withoutAffected.length, projects: nameList(withoutAffected) }), type);
      }
    }
  });

  for (const type of AUTOMATIC_TYPES) {
    const step = input.automatic?.[type];
    if (!step) continue;
    if (step.type !== type) {
      const other = isPhaseId(step.type) ? phaseName(step.type) : String(step.type);
      problem('automatic_type_mismatch', m.srv_workflow_automatic_type_mismatch({ step: phaseName(type), other }), type);
    }
    checkSettings(type, step);
  }

  if (input.budget != null && !whole(input.budget, LIMITS.budget)) {
    problem('out_of_range', m.srv_workflow_budget_range({ value: input.budget, min: LIMITS.budget[0], max: LIMITS.budget[1] }));
  }
  if (input.description && input.description.length > LIMITS.description) {
    problem('out_of_range', m.srv_workflow_description_too_long({ length: formatNumber(input.description.length), max: formatNumber(LIMITS.description) }), 'start' as unknown as PhaseId);
  }

  const covered = new Set<WorkItemType>(input.defaultFor);
  for (const other of ctx.otherWorkflows) {
    if (other.key !== key) for (const type of other.defaultFor) covered.add(type);
  }
  for (const type of WORK_ITEM_TYPES) {
    if (covered.has(type)) continue;
    problem('no_default', m.srv_workflow_no_default({ type: workTypeName(type) }));
  }

  return { problems, warnings };
}

/** Lists the active workflows with their keys, defaults, step chains and descriptions for an agent prompt. */
export function describeWorkflowsForPrompt(workflows: readonly Workflow[]): string {
  if (!workflows.length) return '';
  return workflows.map((w) => {
    const steps = w.steps.map((s) => s.type).join(' -> ');
    const defaults = w.defaultFor.length ? ` (default for: ${w.defaultFor.join(', ')})` : '';
    const when = w.description?.trim() ? ` — ${w.description.trim()}` : '';
    return `- "${w.key}" (${w.name})${defaults}: [${steps}]${when}`;
  }).join('\n');
}

