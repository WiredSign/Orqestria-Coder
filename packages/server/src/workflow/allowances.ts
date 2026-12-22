/**
 * The allowances the owner ticks under the project lead's Autonomous default (the mandate allowances
 * design, §3): each loosens exactly one stopping rule, and the host checks its condition itself. Off,
 * everything stops as today. The helpers here are pure: the text of a way forward, the environment it
 * declares, the ticked ids. They fail closed (§7a): every match of every risk and owner pattern is
 * checked on its own, and a match an allowance does not cover keeps the step with the person.
 */
import { riskyKinds, riskySpans, type RiskKind } from '../chatTasks.ts';
import type { Db } from '../db.ts';
import type { RecoveryStrategy } from '../runRecovery.ts';
import { isOwnerQuestion } from './expertMcp.ts';

/** Where a way forward says it acts (runRecovery.ts); undefined when it declared nothing. */
export type StepEnvironment = RecoveryStrategy['environment'];

export const ALLOWANCE_IDS = ['lead_swap_in_team', 'direction_decisions', 'worktree_cleanup', 'test_environment_access'] as const;
export type AllowanceId = (typeof ALLOWANCE_IDS)[number];

export function isAllowanceId(value: unknown): value is AllowanceId {
  return typeof value === 'string' && (ALLOWANCE_IDS as readonly string[]).includes(value);
}

// ------------------------------------------------------------------ worktree_cleanup

/**
 * The one data risk a cleanup can cover (chatTasks.ts RISKY): a recursive rm with its options first, its match running
 * to its last option, then its targets. An rm whose option comes after a target, git clean, find -delete, Remove-Item
 * and rd /s stay the person's.
 */
const RM = /^rm(?:\s+--?[a-z][\w-]*)+$/i;
/** A relative path into the worktree's own output folders: no parent, root, home, variable or glob. */
const OUTPUT = /^(?:\.\/)?(?:build|dist|out|node_modules|\.cache|coverage|\.next|tmp)(?:\/[A-Za-z0-9._-]+)*\/?$/;
const isTarget = (word: string): boolean => OUTPUT.test(word) && !word.split('/').includes('..');
/** Marks around a word that are not part of the path: quotes, code spans, brackets, the sentence's punctuation. */
const OPENING = /^[`'"([]+/;
const CLOSING = /[,;:`'")\].!?]+$/;
/** A trailing mark after which the command is over: a code span or bracket closes, a clause or the sentence ends. */
const ENDS_COMMAND = /[;:`)\].!?]/;
const COMMAND_END = new Set([';', '&&', '||', '|']);
/** Words that start the next step: the targets end before them. "and" does not: "rm -rf build and docs" deletes docs. */
const NEXT_STEP = new Set(['then', 'majd', 'aztán', 'utána', 'dann', 'danach']);
const ALSO = new Set(['and', 'or', 'és', 'vagy', 'und', 'oder']);
const PATHLIKE = /[/~$*?{}[\]]|^\./;

/** The word after the command: harmless unless it looks like a path that is not an output folder. */
function safeAfter(raw: string | undefined): boolean {
  if (!raw) return true;
  const word = raw.replace(OPENING, '').replace(CLOSING, '');
  return isTarget(word) || !PATHLIKE.test(word);
}

/** Every word after one `rm -rf`, up to where the command ends, is an output folder of the worktree. */
function targetsValid(rest: string): boolean {
  const words = rest.trim().split(/\s+/).filter(Boolean);
  let targets = 0;
  for (let i = 0; i < words.length; i++) {
    const raw = words[i]!;
    if (COMMAND_END.has(raw) || NEXT_STEP.has(raw.toLowerCase())) return targets > 0 && safeAfter(words[i + 1]);
    if (ALSO.has(raw.toLowerCase())) continue;
    const marks = raw.match(CLOSING)?.[0] ?? '';
    const word = raw.replace(OPENING, '').replace(CLOSING, '');
    if (!isTarget(word)) return false;
    targets += 1;
    if (ENDS_COMMAND.test(marks)) return safeAfter(words[i + 1]);
  }
  return targets > 0;
}

/** Every data risk of the text is an `rm -rf` of output folders: a table, a database, a volume or a reset never is. */
function cleanupCovers(text: string): boolean {
  const spans = riskySpans(text).filter((span) => span.kind === 'data');
  return spans.length > 0 && spans.every((span) => RM.test(text.slice(span.start, span.end)) && targetsValid(text.slice(span.end)));
}

// ------------------------------------------------------------------ test_environment_access

/** A live system named in the text keeps an access change the person's whatever the declaration: prod, production, produktiv, live, éles. */
const LIVE = /\bprod|\blive\b|éles/i; // keyword-ok: fail-closed backstop, it only keeps a step with the person

/**
 * The way forward declared that it acts on a test or local environment, and its text names no live system. The
 * declaration is the model's (unblockDecisionRules); the words never lift a stop, they can only keep one.
 */
const testEnvironment = (text: string, environment: StepEnvironment): boolean =>
  (environment === 'test' || environment === 'local') && !LIVE.test(text.normalize('NFKC'));

/**
 * Data the step removes or resets is the run's own test data: the speaker declared that this run created it for its
 * checks (runOwnedData) in a test or local environment, the owner ticked test_environment_access, and the text names
 * no live system. It can be created again, so neither its data risk nor its irreversibility needs the person.
 */
export const disposableTestData = (text: string, allowances: ReadonlyArray<AllowanceId>, environment: StepEnvironment, runOwnedData: boolean | undefined): boolean =>
  runOwnedData === true && allowances.includes('test_environment_access') && testEnvironment(text, environment);

// ------------------------------------------------------------------ the gates' questions

/** The first risk the text still carries after the ticked allowances covered what they can; null when none. */
export function allowedRisk(text: string, allowances: ReadonlyArray<AllowanceId>, environment?: StepEnvironment): RiskKind | null {
  for (const kind of riskyKinds(text)) {
    if (kind === 'data' && allowances.includes('worktree_cleanup') && cleanupCovers(text)) continue;
    if (kind === 'access' && allowances.includes('test_environment_access') && testEnvironment(text, environment)) continue;
    return kind;
  }
  return null;
}

/**
 * Whether the owner patterns (expertMcp.ts) keep the text with the person: test_environment_access lifts their
 * access category only, and only for a way forward that declared a test or local environment.
 */
export function ownerReserved(text: string, allowances: ReadonlyArray<AllowanceId>, environment?: StepEnvironment): boolean {
  if (!isOwnerQuestion(text)) return false;
  if (!allowances.includes('test_environment_access') || !testEnvironment(text, environment)) return true;
  return isOwnerQuestion(text.normalize('NFKC'), { except: ['access'] });
}

/**
 * The allowance that let the text through, for the event and the note: null when it needed none or one is still
 * missing. `ownerGate`: the step also passed the owner patterns (a level-2 way forward, recoveryLevel2.ts).
 */
export function allowanceFor(text: string, allowances: ReadonlyArray<AllowanceId>, options: { ownerGate?: boolean; environment?: StepEnvironment; runOwnedData?: boolean } = {}): AllowanceId | null {
  const { environment } = options;
  // The run's own test data, removed or reset: the test-environment allowance let it through (levels.ts ownerReason).
  if (disposableTestData(text, allowances, environment, options.runOwnedData) && riskyKinds(text).every((kind) => kind === 'data' || kind === 'access')) return 'test_environment_access';
  if (allowedRisk(text, allowances, environment) !== null || (options.ownerGate && ownerReserved(text, allowances, environment))) return null;
  const kinds = riskyKinds(text);
  if (kinds.includes('data')) return 'worktree_cleanup';
  if (kinds.includes('access') || (options.ownerGate && isOwnerQuestion(text))) return 'test_environment_access';
  return null;
}

/**
 * The allowances in force for a task, read live at the decision (design §5): the task runs Autonomous and is
 * bound to the project lead (settings.projectLead names an agent, no Cortex fallback), and the project's
 * stored policy lists them now; never the task's bound snapshot. Unknown ids are dropped. [] otherwise.
 */
export function taskAllowances(db: Db, taskId: string | null): AllowanceId[] {
  if (!taskId) return [];
  const task = db.prepare('SELECT autonomy, settings, project_id FROM chat_tasks WHERE id = ?').get(taskId) as { autonomy: string; settings: string; project_id: string } | undefined;
  if (!task || task.autonomy !== 'autonomous') return [];
  const bound = (JSON.parse(task.settings) as { projectLead?: { agentId?: string | null; cortexFallback?: boolean } }).projectLead;
  if (!bound?.agentId || bound.cortexFallback) return [];
  const project = db.prepare('SELECT settings FROM projects WHERE id = ?').get(task.project_id) as { settings: string } | undefined;
  const policy = project ? (JSON.parse(project.settings) as { projectLead?: { allowances?: unknown } }).projectLead : undefined;
  const list = Array.isArray(policy?.allowances) ? policy.allowances : [];
  // A project run works locally with made-up data: a test environment stays the owner's (autonomous project run design §4).
  const inRun = Boolean((JSON.parse(task.settings) as { projectRunId?: string }).projectRunId);
  return ALLOWANCE_IDS.filter((id) => list.includes(id) && !(inRun && id === 'test_environment_access'));
}
