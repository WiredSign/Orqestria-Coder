/**
 * The hand-off at the end of an Agent Hub task: one card in its conversation that tells the person
 * what was built, where to open it, how to try it, what was checked and what is good to know. It is
 * read from what the runtime already has (the task's specification, its notes, and the facts the
 * chat gathers: reviews, merge, go-live, who worked on it and the tokens it took); no model is asked.
 * Go-live may settle after the card is written: its note then changes the card's `live`.
 */
import type { ChatTask, MergeProblem, NoteScreen, TaskNote } from './chatTasks.ts';
import type { GoLiveNote } from './golive/service.ts';
import type { WaitReason } from './golive/store.ts';

/** Criteria the card lists as steps to try; the rest are on the pinned task card. */
export const HANDOFF_STEPS = 4;
/** Pictures the card shows: the latest of each work item, up to this many. */
export const HANDOFF_PICTURES = 8;
const SUMMARY_CHARS = 600;

type TestsResult = Extract<TaskNote, { kind: 'tests' }>['result'];

/** Where the finished work is: merged, stuck merging, or left on its branches (by the person, or by the task settings). */
export type HandoffEnd =
  | { state: 'merged'; branch: string }
  | { state: 'merge_problems'; branch: string; problems: MergeProblem[] }
  | { state: 'not_merged' }
  | { state: 'no_merge' };

/** What go-live did with the merged work; pending until its note comes. */
export type HandoffLive =
  | { state: 'pending' }
  | { state: 'published'; url: string | null }
  | { state: 'waiting'; reason: WaitReason }
  | { state: 'failed'; environment: 'test' | 'live' }
  | { state: 'other_branch'; branch: string };

/** What the Preview phase's try-out found: the app ran and was photographed, no picture was taken, or every page failed. */
export type HandoffTryout =
  | { state: 'ok'; pictures: number }
  | { state: 'none'; error: string | null }
  | { state: 'app_failing' };

/** What is good to know beyond the checks: findings nobody had to fix, a way forward taken after a block, screens not photographed. */
export type HandoffLimit =
  | { kind: 'review_notes'; count: number }
  | { kind: 'way_forward'; title: string; choice: string }
  | { kind: 'screens_failed'; count: number }
  /** A quality gate the work passed without meeting it: what stayed open is the person's to know (runRecovery.ts OpenPoint). */
  | { kind: 'open_point'; title: string; gate: import('./blockReasons.ts').OpenGate; lines: string[] };

/** A way forward a teammate chose on its own at a stuck work item: what, why, whether it assumed for lack of information, and who. */
export interface HandoffDecision {
  title: string;
  choice: string;
  why: string | null;
  assumed: boolean;
  by: string;
}

export interface TaskHandoff {
  kind: 'handoff';
  title: string;
  /** What was built, in the speaker's words. */
  summary: string;
  end: HandoffEnd;
  live: HandoffLive | null;
  /** The acceptance criteria, as steps to try; moreSteps: those left for the task card. */
  steps: string[];
  moreSteps: number;
  /** The screens of the latest pictures, named with their route paths. */
  screens: NoteScreen[];
  /** Each result the work items' last Testing steps had, once. */
  tests: Array<{ result: TestsResult; command: string | null }>;
  tryout: HandoffTryout | null;
  /** Reviewers who approved the work. */
  reviewers: string[];
  limits: HandoffLimit[];
  /** What the team decided in the person's place, in order, each once; absent when it decided nothing. */
  decided?: HandoffDecision[];
  /** How many review insights went to the Roadmap as ideas (the last count of each work item); absent when none. */
  learned?: number;
  /** The project's goals are a draft the person has not confirmed yet; absent otherwise. */
  goalsUnconfirmed?: true;
  /** The task's work item on the board (its epic when it was split), and one with commits for the Git page. */
  workItemId: string | null;
  gitItemId: string | null;
  /** The last merge commit, when the work was merged. */
  commit: string | null;
  /** Input and output tokens, as the CLIs reported them; null when none did. */
  tokens: number | null;
  /** Who worked on it: leads first, then reviewers, then the speaker and its planners. */
  people: string[];
  /** One line per Roadmap criterion the task's work served (Roadmap design C25); absent when it served none. */
  roadmap?: HandoffCriterion[];
}

/** A Roadmap criterion the task served: proven on the merged code, waiting for the check after the merge, not proven (why), or with no check yet. */
export interface HandoffCriterion { path: string; criterion: string; state: 'proven' | 'waiting' | 'failed' | 'open'; reason: string | null }

/** What the chat reads from its tables for the card. */
export interface HandoffFacts {
  end: HandoffEnd;
  live: HandoffLive | null;
  reviewers: string[];
  /** Findings of the approved reviews, which nobody had to fix. */
  reviewNotes: number;
  workItemId: string | null;
  gitItemId: string | null;
  commit: string | null;
  tokens: number | null;
  people: string[];
  roadmap?: HandoffCriterion[];
  /** The project's goals document exists and the person has not confirmed it (not human-protected). */
  goalsUnconfirmed: boolean;
  /** What the quality gates of the task's runs left open (runRecovery.ts OpenPoint), per work item. */
  openPoints?: Array<{ title: string; gate: import('./blockReasons.ts').OpenGate; lines: string[] }>;
  /** What the speaker assumed in the task's conversation and its decision record still keeps (reviewDecisions.ts). */
  assumed?: Array<{ choice: string; why: string; by: string }>;
}

/** A task note with the files it carries. */
export interface NoteWithFiles {
  note: TaskNote;
  attachmentIds: string[];
}

/** The card's `live` from a go-live note. */
export function handoffLive(note: GoLiveNote): HandoffLive {
  switch (note.kind) {
    case 'published':
      return { state: 'published', url: note.url };
    case 'publish_waiting':
      return { state: 'waiting', reason: note.reason };
    case 'publish_failed':
      return { state: 'failed', environment: note.environment };
    case 'publish_other_branch':
      return { state: 'other_branch', branch: note.branch };
  }
}

/** The last note of each work item (by title) among `kinds`, in the order the work items first had one. */
function lastByTitle<K extends TaskNote['kind']>(notes: NoteWithFiles[], kinds: readonly K[]): Map<string, { note: Extract<TaskNote, { kind: K }>; attachmentIds: string[] }> {
  const out = new Map<string, { note: Extract<TaskNote, { kind: K }>; attachmentIds: string[] }>();
  for (const entry of notes) {
    if (!(kinds as readonly string[]).includes(entry.note.kind)) continue;
    const note = entry.note as Extract<TaskNote, { kind: K }> & { title: string };
    out.set(note.title, { note, attachmentIds: entry.attachmentIds });
  }
  return out;
}

function summaryOf(task: ChatTask): string {
  const text = task.summary.trim() || (task.spec?.description ?? '').trim().split(/\n\s*\n/)[0]!.trim();
  return text.length > SUMMARY_CHARS ? `${text.slice(0, SUMMARY_CHARS - 1).trimEnd()}…` : text;
}

/** The card for a task whose work is done, and the pictures it shows. */
export function handoffNote(task: ChatTask, notes: NoteWithFiles[], facts: HandoffFacts): { note: TaskHandoff; attachmentIds: string[] } {
  const spec = task.spec;
  const criteria = spec?.acceptance.length ? spec.acceptance : (spec?.subtasks ?? []).flatMap((s) => s.acceptance);

  const screens: NoteScreen[] = [];
  const seen = new Set<string>();
  const attachmentIds: string[] = [];
  let pictures = 0;
  let failedScreens = 0;
  let noPicture: Extract<HandoffTryout, { state: 'none' }> | null = null;
  let appFailing = false;
  for (const { note, attachmentIds: files } of lastByTitle(notes, ['screenshots', 'no_screenshots', 'tryout'] as const).values()) {
    if (note.kind === 'tryout') {
      if (note.result === 'app_failing') appFailing = true;
    } else if (note.kind === 'no_screenshots') {
      noPicture ??= { state: 'none', error: note.error };
    } else {
      pictures += note.count;
      failedScreens += note.failed;
      attachmentIds.push(...files);
      for (const screen of note.screens ?? []) {
        const key = `${screen.title}\n${screen.path}`;
        if (!seen.has(key)) {
          seen.add(key);
          screens.push(screen);
        }
      }
    }
  }
  const tryout: HandoffTryout | null = appFailing ? { state: 'app_failing' } : pictures ? { state: 'ok', pictures } : noPicture;

  const tests: TaskHandoff['tests'] = [];
  for (const { note } of lastByTitle(notes, ['tests'] as const).values()) {
    if (!tests.some((t) => t.result === note.result)) tests.push({ result: note.result, command: note.command });
  }

  // A way forward the person chose is good to know; one a teammate chose is a decision made in their place.
  const limits: HandoffLimit[] = [];
  const decided: HandoffDecision[] = [];
  if (facts.reviewNotes) limits.push({ kind: 'review_notes', count: facts.reviewNotes });
  for (const { note } of notes) {
    if (note.kind !== 'unblock_chosen' || !note.choice) continue;
    const { title, choice } = note;
    if (note.speaker) {
      if (!decided.some((d) => d.title === title && d.choice === choice)) decided.push({ title, choice, why: note.why ?? null, assumed: note.assumed === true, by: note.speaker });
    } else if (!limits.some((l) => l.kind === 'way_forward' && l.title === title && l.choice === choice)) limits.push({ kind: 'way_forward', title, choice });
  }
  for (const { choice, why, by } of facts.assumed ?? []) {
    if (!decided.some((d) => d.choice === choice)) decided.push({ title: spec?.title ?? task.title, choice, why: why || null, assumed: true, by });
  }
  for (const point of facts.openPoints ?? []) limits.push({ kind: 'open_point', ...point });
  if (failedScreens) limits.push({ kind: 'screens_failed', count: failedScreens });

  let learned = 0;
  for (const { note } of lastByTitle(notes, ['review_insights'] as const).values()) learned += note.count;

  return {
    note: {
      kind: 'handoff',
      title: spec?.title ?? task.title,
      summary: summaryOf(task),
      end: facts.end,
      live: facts.live,
      steps: criteria.slice(0, HANDOFF_STEPS),
      moreSteps: Math.max(0, criteria.length - HANDOFF_STEPS),
      screens,
      tests,
      tryout,
      reviewers: facts.reviewers,
      limits,
      ...(decided.length ? { decided } : {}),
      ...(learned ? { learned } : {}),
      ...(facts.goalsUnconfirmed ? { goalsUnconfirmed: true as const } : {}),
      workItemId: facts.workItemId,
      gitItemId: facts.gitItemId,
      commit: facts.commit,
      tokens: facts.tokens,
      people: facts.people,
      ...(facts.roadmap?.length ? { roadmap: facts.roadmap } : {}),
    },
    attachmentIds: attachmentIds.slice(0, HANDOFF_PICTURES),
  };
}

// ------------------------------------------------------------------ English

const quoted = (title: string) => `"${title}"`;
const names = (list: string[]) => new Intl.ListFormat('en', { type: 'conjunction' }).format(list);
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
const problem = (p: MergeProblem) => `${quoted(p.title)}: ${'state' in p ? p.state.replace('_', ' ') : p.error}`;

function endContent(end: HandoffEnd): string {
  switch (end.state) {
    case 'merged':
      return `Merged into ${end.branch}.`;
    case 'merge_problems':
      return `Not everything could be merged into ${end.branch}: ${end.problems.map(problem).join('; ')}.`;
    case 'not_merged':
      return 'Not merged: the finished work stays on its branches.';
    case 'no_merge':
      return 'Not merged: merging at the end is off in the task settings.';
  }
}

function liveContent(live: HandoffLive): string {
  switch (live.state) {
    case 'pending':
      return 'Going live next.';
    case 'published':
      return live.url ? `Live at ${live.url}` : 'Published to Live.';
    case 'waiting':
      return 'Waiting for you to publish.';
    case 'failed':
      return `The publish to ${live.environment === 'live' ? 'Live' : 'Test'} did not go through.`;
    case 'other_branch':
      return 'Publish does not publish from this branch.';
  }
}

const TESTS: Record<TestsResult, (command: string | null) => string> = {
  passed: (command) => `tests passed${command ? ` (${command})` : ''}`,
  failed: (command) => `tests failed${command ? ` (${command})` : ''}`,
  none: () => 'no automated tests',
  unsafe: (command) => `tests not run, they would reset a database${command ? ` (${command})` : ''}`,
  off: () => 'tests switched off',
  not_started: (command) => `tests could not start${command ? ` (${command})` : ''}`,
  timed_out: (command) => `tests did not finish in time${command ? ` (${command})` : ''}`,
  stood_in: () => 'tests could not run here; an independent review verified the criteria instead',
  inherited: (command) => `tests fail on the default branch too${command ? ` (${command})` : ''}; this change did not cause it`,
};

function tryoutContent(tryout: HandoffTryout): string {
  switch (tryout.state) {
    case 'ok':
      return `tried out: ${plural(tryout.pictures, 'picture')} of the running app`;
    case 'none':
      return `not tried out: ${tryout.error ?? 'no screen could be taken'}`;
    case 'app_failing':
      return 'every page answered with an error in the try-out';
  }
}

/** One decision: the way forward, then in brackets its basis (an assumption, or the reason) and who chose. */
function decisionContent(decision: HandoffDecision): string {
  const basis = decision.assumed ? (decision.why ? `assumed: ${decision.why}` : 'assumed for lack of information') : decision.why;
  return `${quoted(decision.title)}: ${decision.choice} (${[basis, decision.by].filter(Boolean).join('; ')})`;
}

/** What waits for the person after the work: the goals draft, the assumptions to confirm. */
function needsYouContent(note: TaskHandoff): string[] {
  const assumptions = (note.decided ?? []).filter((d) => d.assumed).length;
  return [
    ...(note.goalsUnconfirmed ? ['confirm the goals draft'] : []),
    ...(assumptions ? [`${plural(assumptions, 'assumption')} to confirm`] : []),
  ];
}

function limitContent(limit: HandoffLimit): string {
  switch (limit.kind) {
    case 'review_notes':
      return `${plural(limit.count, 'smaller review finding')} left open`;
    case 'way_forward':
      return `${quoted(limit.title)} went on after a block: ${limit.choice}`;
    case 'screens_failed':
      return `${plural(limit.count, 'screen')} could not be taken`;
    case 'open_point':
      return `${quoted(limit.title)} was finished with ${{ review: 'review findings', tests: 'failing tests', proof: 'criteria without proof', obstacle: 'an obstacle' }[limit.gate]} left open${limit.lines.length ? `: ${limit.lines.join('; ')}` : ''}`;
  }
}

/** The card in English (its chat message's content), a line each. */
const ROADMAP_STATES: Record<HandoffCriterion['state'], string> = {
  proven: 'proven on the merged code',
  waiting: 'waiting for the check after the merge',
  failed: 'not proven',
  open: 'no check yet',
};

/** The Roadmap lines in English, grouped by how they stand. */
function roadmapContent(lines: HandoffCriterion[]): string {
  return (Object.keys(ROADMAP_STATES) as Array<HandoffCriterion['state']>)
    .map((state) => [state, lines.filter((l) => l.state === state)] as const)
    .filter(([, list]) => list.length)
    .map(([state, list]) => `${ROADMAP_STATES[state]}: ${list.map((l) => (l.reason ? `${l.criterion} (${l.reason})` : l.criterion)).join(', ')}`)
    .join('; ');
}

export function handoffContent(note: TaskHandoff): string {
  const checked = [
    ...note.tests.map((t) => TESTS[t.result](t.command)),
    ...(note.tryout ? [tryoutContent(note.tryout)] : []),
    ...(note.reviewers.length ? [`approved by ${names(note.reviewers)}`] : []),
  ];
  const team = [
    ...(note.people.length ? [names(note.people)] : []),
    ...(note.tokens !== null ? [`${new Intl.NumberFormat('en').format(note.tokens)} tokens`] : []),
  ];
  const needsYou = needsYouContent(note);
  return [
    `Ready for you: ${quoted(note.title)}.${note.summary ? ` ${note.summary}` : ''}`,
    [endContent(note.end), ...(note.live ? [liveContent(note.live)] : [])].join(' '),
    note.steps.length ? `Try: ${note.steps.join('; ')}${note.moreSteps ? ` (and ${note.moreSteps} more on the task card)` : ''}.` : '',
    checked.length ? `Checked: ${checked.join('; ')}.` : '',
    note.decided?.length ? `Decided for you: ${note.decided.map(decisionContent).join('; ')}.` : '',
    needsYou.length ? `Needs you: ${needsYou.join('; ')}.` : '',
    note.learned ? `Learned: ${note.learned === 1 ? '1 insight is on the Roadmap as an idea' : `${note.learned} insights are on the Roadmap as ideas`}.` : '',
    note.roadmap?.length ? `Roadmap: ${roadmapContent(note.roadmap)}.` : '',
    note.limits.length ? `Good to know: ${note.limits.map(limitContent).join('; ')}.` : '',
    team.length ? `Worked on it: ${team.join('; ')}.` : '',
  ].filter(Boolean).join('\n');
}
