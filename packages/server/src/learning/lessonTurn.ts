/**
 * The lessons turn (handoff lessons design, step 4): when a Hub task ends, every author with new signals about
 * its briefs gets one hidden, light turn on its own CLI. The facts come from outside (a reviewer's checked
 * quote, the lead's assumptions, what the person sent back); the author words the rules itself, as it will read
 * them (Reflexion). An unusable answer is asked for once more, then the step is skipped: the task ended already
 * and never waits for it. One author's turns run one after another, so two tasks ending together lose nothing.
 * A turn that did not learn leaves its signals for the author's next turn and says why (`learning.turn_skipped`).
 */
import { z } from 'zod';
import type { Agent } from '../agents.ts';
import type { ChatTask, TaskNote } from '../chatTasks.ts';
import type { Db } from '../db.ts';
import type { EventStore } from '../events.ts';
import type { ExecutionBackend } from '../execution/backend.ts';
import type { KnowledgeStore } from '../knowledge.ts';
import type { ProviderMonitor } from '../providerMonitor.ts';
import type { ProjectRegistry } from '../projects.ts';
import { blockRetryPrompt, type BlockShape } from '../workflow/blockRetry.ts';
import { data } from '../workflow/prompts.ts';
import { SPEC_GAPS } from '../workflow/reviews.ts';
import { backgroundTurn, recordSkippedTurn, type BackgroundTurn } from './backgroundTurn.ts';
import { applyLessonOps, checkLessonOps, guardLessonOps, MAX_RULES, readLessons, writeLessons, type LessonOp, type LessonsState } from './lessons.ts';
import { lateSignals, taskSignals, type LessonSignal } from './lessonSignals.ts';
import { recordGuarded, type GuardNote } from './memoryGuard.ts';
import { applyRepoLessons, cleanFileLocation, normalizeModulePath, readRepoLessons, writeRepoLessons, type VerifiedRepoLessonCandidate } from './repoLessons.ts';

export const LESSONS_FENCE = 'orqestria-lessons';
export const LESSONS_BLOCK: BlockShape = {
  fence: LESSONS_FENCE,
  example: '{"signals":[{"id":"C:1","verdict":"lesson","why":"The brief never said from which event the deadline runs."}],"ops":[{"op":"add","rule":"Say from which event every deadline or period runs.","gap":"missing","example":"30 days from delivery","evidence":["C:1"]}],"repoOps":[]}',
};
const LESSONS_TIMEOUT_MS = 5 * 60_000;
const BRIEF_CHARS = 6000;

export interface RepoLessonOp {
  op: 'add';
  modulePath: string;
  rule: string;
  files: string[];
  evidence: string[];
  conflicts?: string[] | undefined;
}

const blockSchema = z.object({
  signals: z.array(z.object({ id: z.string(), verdict: z.enum(['lesson', 'builders_call', 'not_spec']), why: z.string().max(1000).default('') })).max(100).default([]),
  ops: z.array(z.discriminatedUnion('op', [
    z.object({ op: z.literal('add'), rule: z.string().trim().min(8).max(300), gap: z.enum(SPEC_GAPS).optional().catch(undefined), example: z.string().trim().max(300).optional(), evidence: z.array(z.string()).min(1).max(20), reach: z.enum(['everywhere']).optional().catch(undefined), conflicts: z.array(z.string()).max(5).optional() }),
    z.object({ op: z.literal('merge'), into: z.string(), evidence: z.array(z.string()).min(1).max(20) }),
    z.object({ op: z.literal('drop'), id: z.string(), why: z.string().max(500).default('') }),
  ])).max(20).default([]),
  repoOps: z.array(z.object({
    op: z.literal('add'),
    modulePath: z.string().trim().min(1).max(160).default('root'),
    rule: z.string().trim().min(8).max(300),
    files: z.array(z.string().trim().min(1).max(240)).max(6).default([]),
    evidence: z.array(z.string()).min(1).max(20),
    conflicts: z.array(z.string()).max(5).optional(),
  })).max(10).default([]),
});

function checkRepoOps(repoOps: RepoLessonOp[], signals: ReadonlyArray<{ id: string }>, rules: ReadonlySet<string>): string | null {
  const known = new Set(signals.map((s) => s.id));
  for (const op of repoOps) {
    const unknown = op.evidence.find((id) => !known.has(id));
    if (unknown) return `"repoOps" evidence names ${unknown}, which is not one of the signals`;
    const missing = op.conflicts?.find((id) => !rules.has(id));
    if (missing) return `"repoOps" conflicts names ${missing}, which is not one of the repository rules`;
  }
  return null;
}

/** The author's block, or what is wrong with it for the retry. */
export function extractLessons(answer: string): { value: { ops: LessonOp[]; repoOps: RepoLessonOp[] } } | { problem: string } {
  const match = new RegExp('```' + LESSONS_FENCE + '[ \\t]*\\n([\\s\\S]*?)```').exec(answer);
  if (!match) return { problem: 'there was none' };
  let json: unknown;
  try { json = JSON.parse(match[1]!); } catch { return { problem: 'its JSON does not parse' }; }
  const parsed = blockSchema.safeParse(json);
  if (!parsed.success) return { problem: `it does not have the shape of the example (${parsed.error.issues[0]?.path.join('.') || 'the object'})` };
  return { value: { ops: parsed.data.ops as LessonOp[], repoOps: parsed.data.repoOps } };
}

const KIND_NAMES: Record<LessonSignal['kind'], string> = { task_spec: 'task specification', document: 'document', finding: 'review finding' };

/** The turn's prompt (model input, so English): the author's briefs, the signals, its rules and the rules for rules. */
export function lessonsPrompt(input: { authorName: string; briefs: string; signals: LessonSignal[]; state: LessonsState; repoRemoved?: string[]; repoRules?: Array<{ id: string; modulePath: string; rule: string }> }): string {
  const signals = input.signals.map((s) => `- ${s.id} (${KIND_NAMES[s.kind]}${s.fromReviewer ? ', from a reviewer, quote checked' : ''}${s.gap ? `, ${s.gap}` : ''}): ${s.quote ? `quoted "${s.quote}". ` : ''}${s.text}`).join('\n');
  const rules = input.state.rules.map((r) => `- [${r.id}] (${KIND_NAMES[r.kind]}, ${r.hits} signal${r.hits === 1 ? '' : 's'}${r.byPerson ? ', by the person' : ''}) ${r.text}`).join('\n');
  const deleted = [...input.state.removedByPerson, ...(input.repoRemoved ?? [])];
  return [
    `You are ${input.authorName}. In this project you wrote briefs other agents worked from. Below is what happened to the work built on them: findings a reviewer said your brief caused (their quote was checked against your text), points the lead had to assume because your brief left them open, and what the person sent back or rewrote.`,
    'For each signal decide: "lesson" when your brief should have said it, "builders_call" when how to build or draft the deliverable was an execution convention for the team rather than brief scope, "not_spec" when it had nothing to do with either. A signal from a reviewer was checked against your text: you cannot set it aside, so put it in the evidence of an "add" or a "merge".',
    'Then keep your rules for writing briefs ("ops") and, when a "builders_call" signal from the person states a standing module or project convention for future work, add it to "repoOps":',
    '- In "ops", each rule is one imperative sentence about what a brief must contain, never about how to build the work.',
    '- It names the class of the problem, not this case: "Name the format of every file the work reads or writes", not "Say that the CSV uses semicolons". Put the case in "example".',
    `- Merge a signal into an existing rule when the rule covers it. At most ${MAX_RULES} rules per kind of brief: merge or drop one before you add past that. Never drop a rule the person wrote, and never write again a rule the person deleted.`,
    '- In "repoOps" (optional), record standing module or repository rules from "builders_call" signals as {"op":"add","modulePath":"folder/subpath or root","rule":"Imperative execution rule for that module","files":["optional/path.ext"],"evidence":["C:1"]}. Leave "repoOps" empty when no standing execution rule applies.',
    '- "reach": "everywhere" on an "add" only when what the person sent back shows how they think in any project: how they judge a result or decide (for example that a result must match the references they gave, or that a generic default is not good enough). Never for this project\'s style, look, wording, content or technical choices: those stay in this project, so leave "reach" out.',
    '- "conflicts" (optional, on an "add" or a "repoOps" entry): the ids of the rules this one says the opposite of, so that they are not both followed. It replaces your own; a rule the person wrote stays and the new one is left out. Leave it out when no rule is contradicted: do not use it to reword a rule (that is a "merge").',
    '- Write the rules in the language of your briefs.',
    data('YOUR BRIEFS', input.briefs || '(their text is in the quotes of the signals)'),
    data('SIGNALS (id, kind of brief, what happened)', signals),
    data('YOUR RULES (id, kind, signals behind it)', rules || '(none yet)'),
    data('RULES THE PERSON DELETED', deleted.join('\n') || '(none)'),
    ...(input.repoRules?.length ? [data('REPOSITORY RULES (id, module)', input.repoRules.map((r) => `- [${r.id}] (${r.modulePath}) ${r.rule}`).join('\n'))] : []),
    `End your answer with the block, in this shape:\n\`\`\`${LESSONS_FENCE}\n${LESSONS_BLOCK.example}\n\`\`\``,
  ].join('\n\n');
}

export interface HandoffLessonsDeps {
  db: Db;
  events: EventStore;
  /** Absent in a runtime without Knowledge: nothing is learned. */
  knowledge?: KnowledgeStore;
  projects: ProjectRegistry;
  backend: ExecutionBackend;
  monitor: ProviderMonitor;
  /** The author as it runs in the project now (Cortex on its CLI); null when it is turned off, removed or cannot run. */
  authorAgent: (projectId: string, author: string) => Promise<Agent | null>;
  note: (taskId: string, note: TaskNote) => void;
  /** How long a turn waits for a free slot; absent: SLOT_WAIT_MS. */
  slotWaitMs?: number;
}

export class HandoffLessons {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly runs = new Set<AbortController>();
  private stopped = false;
  /** Raised when the person turns the power off: the turns started before it give up. */
  private generation = 0;

  private readonly d: HandoffLessonsDeps;

  constructor(deps: HandoffLessonsDeps) {
    this.d = deps;
  }

  /** Every author with new signals from this task learns; resolves when all of them did or skipped. */
  async afterTask(task: ChatTask): Promise<void> {
    const knowledge = this.d.knowledge;
    if (this.stopped || !knowledge || !task.workItemIds.length) return;
    const signals = taskSignals(this.d.db, knowledge, task.projectId, task.workItemIds);
    const briefAuthors = (this.d.db.prepare('SELECT DISTINCT brief_author AS author FROM work_items WHERE brief_author IS NOT NULL AND id IN (SELECT value FROM json_each(?))').all(JSON.stringify(task.workItemIds)) as Array<{ author: string }>).map((row) => row.author);
    const authors = [...new Set([...briefAuthors, ...signals.map((s) => s.author)])];
    await Promise.all(authors.map((author) => this.queued(`${task.projectId}:${author}`, () => this.learn(knowledge, task, author, signals.filter((s) => s.author === author)))));
  }

  stop(): void {
    this.stopped = true;
    for (const controller of this.runs) controller.abort('shutdown');
  }

  /** The person turned the power off: the running turns stop, the next task's start afresh. */
  pause(): void {
    this.generation++;
    for (const controller of this.runs) controller.abort('person');
  }

  private queued(key: string, work: () => Promise<void>): Promise<void> {
    const next = (this.queues.get(key) ?? Promise.resolve()).then(work, work).catch((error) => console.error('lessons step failed', error)); // i18n-ignore: log line
    this.queues.set(key, next);
    return next.finally(() => { if (this.queues.get(key) === next) this.queues.delete(key); });
  }

  private async learn(knowledge: KnowledgeStore, task: ChatTask, author: string, own: LessonSignal[]): Promise<void> {
    const generation = this.generation;
    const live = () => !this.stopped && this.generation === generation && this.d.db.isOpen;
    if (!live()) return;
    const agent = await this.d.authorAgent(task.projectId, author);
    if (!agent || !live()) return;
    const { documentId, version, state } = readLessons(knowledge, task.projectId, author);
    const late = lateSignals(this.d.db, knowledge, task.projectId, author, task.workItemIds);
    const ids = new Set<string>();
    const fresh = [...own, ...late].filter((s) => !state.seen.includes(s.id) && !ids.has(s.id) && Boolean(ids.add(s.id)));
    const at = new Date().toISOString();
    const write = (next: LessonsState) => writeLessons(knowledge, { projectId: task.projectId, author, authorName: agent.name, state: next, ...(task.settings.locale ? { locale: task.settings.locale } : {}), actor: agent.name });
    if (!fresh.length) {
      // The trend counts a task without signals too, once the author has rules to compare against.
      if (documentId && !state.trend.some((entry) => entry.taskId === task.id)) write(applyLessonOps(state, [], [], task.id, at).state);
      return;
    }
    const initialRepo = readRepoLessons(knowledge, task.projectId);
    const prompt = lessonsPrompt({ authorName: agent.name, briefs: this.briefs(author, fresh), signals: fresh, state, repoRemoved: initialRepo.record.removedByPerson, repoRules: initialRepo.record.rules.map((r) => ({ id: r.id, modulePath: r.modulePath, rule: r.rule })) });
    const read = (answer: string | null): { ops: LessonOp[]; repoOps: RepoLessonOp[] } | { problem: string } => {
      if (answer === null) return { problem: 'the run did not finish' };
      const parsed = extractLessons(answer);
      if ('problem' in parsed) return parsed;
      const problem = checkLessonOps(state, parsed.value.ops, fresh) ?? checkRepoOps(parsed.value.repoOps, fresh, new Set(initialRepo.record.rules.map((r) => r.id)));
      return problem ? { problem } : parsed.value;
    };
    const cwd = this.d.projects.get(task.projectId).repoPath;
    const skipped = (reason: Parameters<typeof recordSkippedTurn>[1]['reason'], more: Record<string, string> = {}) =>
      recordSkippedTurn(this.d.events, { projectId: task.projectId, kind: 'lessons', reason, actor: agent.name, detail: { taskId: task.id, author, ...more } });
    // A turn that found no slot or whose CLI cannot run leaves its signals for the author's next turn; a run that failed is asked once more.
    const waits = (turn: BackgroundTurn) => turn.skip === 'no_slot' || turn.skip === 'provider_unavailable';
    let turn = await this.run(agent, cwd, prompt);
    if (!live()) return;
    if (waits(turn)) return skipped(turn.skip!);
    let result = read(turn.answer);
    if ('problem' in result) {
      turn = await this.run(agent, cwd, `${prompt}\n\n${blockRetryPrompt(LESSONS_BLOCK, result.problem, turn.answer ? { previous: turn.answer } : {})}`);
      if (!live()) return;
      if (waits(turn)) return skipped(turn.skip!);
      result = read(turn.answer);
    }
    if ('problem' in result) return turn.skip ? skipped(turn.skip, turn.errorClass ? { errorClass: turn.errorClass } : {}) : skipped('invalid_answer', { problem: result.problem });
    // The person may have edited the document while the turn ran: the operations go onto it as it is now.
    let base = state;
    let signals = fresh;
    const now = readLessons(knowledge, task.projectId, author);
    if (now.version !== version) {
      base = now.state;
      signals = fresh.filter((s) => !base.seen.includes(s.id));
      const problem = checkLessonOps(base, result.ops, signals);
      if (problem) return skipped('document_changed', { problem });
    }
    const guardedOps = guardLessonOps(base, result.ops);
    const { state: next, applied } = applyLessonOps(base, guardedOps.ops, signals, task.id, at);
    const guardNotes: GuardNote[] = guardedOps.notes;
    const written = write(next);
    if (applied > 0) this.d.note(task.id, { kind: 'lessons_learned', agent: agent.name, count: applied, documentId: written.documentId });

    if (result.repoOps.length > 0) {
      const signalById = new Map(signals.map((s) => [s.id, s]));
      const candidates: VerifiedRepoLessonCandidate[] = [];
      for (const op of result.repoOps) {
        const evidenceSignals = op.evidence.map((id) => signalById.get(id)).filter((s): s is LessonSignal => Boolean(s));
        if (!evidenceSignals.length) continue;
        const cleanFiles = [...new Set(op.files.map((f) => cleanFileLocation(f)).filter((f): f is string => Boolean(f)))].slice(0, 6);
        candidates.push({
          ...(op.conflicts?.length ? { conflicts: op.conflicts } : {}),
          modulePath: normalizeModulePath(op.modulePath, cleanFiles),
          rule: op.rule,
          severity: 'major',
          seatMode: 'verify',
          phase: 'handoff',
          workItemId: evidenceSignals[0]!.workItemId,
          files: cleanFiles,
        });
      }
      if (candidates.length > 0) {
        const latestRepo = readRepoLessons(knowledge, task.projectId);
        const { record: nextRepo, learned, guarded } = applyRepoLessons(latestRepo.record, candidates, at);
        guardNotes.push(...guarded);
        if (learned > 0) {
          const writtenRepo = writeRepoLessons(knowledge, {
            projectId: task.projectId,
            record: nextRepo,
            ...(task.settings.locale ? { locale: task.settings.locale } : {}),
            actor: agent.name,
            workItemId: candidates[0]!.workItemId,
          });
          this.d.note(task.id, { kind: 'repo_lessons_learned', count: learned, documentId: writtenRepo.documentId });
        }
      }
    }
    recordGuarded(this.d.events, task.projectId, guardNotes, agent.name);
  }

  /** The task specifications the signals are about, as the author wrote them. */
  private briefs(author: string, signals: LessonSignal[]): string {
    const ids = [...new Set(signals.filter((s) => s.kind === 'task_spec').map((s) => s.workItemId))];
    const rows = this.d.db.prepare('SELECT title, description, acceptance FROM work_items WHERE brief_author = ? AND id IN (SELECT value FROM json_each(?))').all(author, JSON.stringify(ids)) as Array<{ title: string; description: string; acceptance: string }>;
    const text = rows.map((row) => [row.title, row.description, ...(JSON.parse(row.acceptance) as string[]).map((criterion) => `Acceptance: ${criterion}`)].filter(Boolean).join('\n')).join('\n\n');
    return text.length > BRIEF_CHARS ? `${text.slice(0, BRIEF_CHARS - 1)}…` : text;
  }

  /** One turn as background work (backgroundTurn), within its time. */
  private run(agent: Agent, cwd: string, prompt: string): Promise<BackgroundTurn> {
    return backgroundTurn(this.d, { agent, cwd, prompt, timeoutMs: LESSONS_TIMEOUT_MS, slotWaitMs: this.d.slotWaitMs, runs: this.runs });
  }
}
