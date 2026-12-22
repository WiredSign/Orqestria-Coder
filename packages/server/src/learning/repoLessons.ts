/**
 * Automatic Post-Merge Knowledge Distillation (Contrastive Episodic Memory -> Module-Scoped Repo Rules).
 *
 * When a reviewer (especially a `challenge` seat) identifies a substantiated `critical` or `major`
 * code-caused fix finding with a reusable module-level `lesson` in round N, and the Lead resolves
 * it in round M > N (verified by an approving final review round with the finding not repeated),
 * Orqestria distills the rule into `lessons:repo` under the affected module path.
 *
 * Zero extra LLM calls: distillation piggybacks on the structured review output and is gated
 * deterministically by the Round N -> Round M contrastive verification gate.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { locales, m, type Locale } from '@orqestria/i18n';
import type { Db } from '../db.ts';
import type { KnowledgeStore } from '../knowledge.ts';
import { diffFiles, isSubstantiated, sameFinding, type Finding, type StoredReview } from '../workflow/reviews.ts';
import { readMemoryQuarantine } from './creditAssignment.ts';
import { guardLearned, type GuardNote } from './memoryGuard.ts';

export const REPO_LESSONS_KEY = 'lessons:repo';
export const MAX_RULES_PER_MODULE = 5;
export const MAX_REPO_RULES = 25;
export const REPO_LESSONS_BLOCK_CHARS = 2000;
const REMOVED_MAX = 100;

export interface RepoLessonRule {
  id: string;
  modulePath: string;
  rule: string;
  severity: 'critical' | 'major';
  seatMode: 'challenge' | 'verify';
  phase: string;
  workItemId: string;
  commitSha?: string;
  files: string[];
  hits: number;
  createdAt: string;
  lastHitAt: string;
  byPerson?: true;
}

export interface RepoLessonsRecord {
  version: 1;
  nextId: number;
  rules: RepoLessonRule[];
  removedByPerson: string[];
}

export interface VerifiedRepoLessonCandidate {
  modulePath: string;
  rule: string;
  severity: 'critical' | 'major';
  seatMode: 'challenge' | 'verify';
  phase: string;
  workItemId: string;
  files: string[];
  /** The ids of the rules this one says the opposite of (the lessons turn's author names them): see applyRepoLessons. */
  conflicts?: string[];
}

export interface RepoLessonRound {
  attempt: number;
  state: string;
  changedFiles?: string[];
  reviews: Array<{
    verdict: StoredReview['verdict'];
    seatMode?: string | null;
    findings: Finding[];
  }>;
}

const PROMPT_HEADER =
  'Module and repository rules from verified review fixes in this project; follow them in the modules they name:';

const normal = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase().replace(/[.!?]+$/, '');

function stems(text: string): Set<string> {
  // keyword-ok: stem tokenizer for deduplicating distilled module rules within the same module
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length >= 3 || /\p{N}/u.test(w)).map((w) => w.slice(0, 5)));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const s of a) if (b.has(s)) shared++;
  return shared / (a.size + b.size - shared);
}

export function emptyRepoLessons(): RepoLessonsRecord {
  return { version: 1, nextId: 1, rules: [], removedByPerson: [] };
}

/** Extracts a clean repo-relative file path from a finding's `location` string (e.g. `src/db/tx.ts:42`). */
export function cleanFileLocation(location: string | undefined): string | null {
  if (!location) return null;
  const trimmed = location.trim().replace(/^`+|`+$/g, ''); // keyword-ok: strip markdown code ticks around file path
  if (!trimmed) return null;
  const match = /^([^\s:]+?)(?::\d+(?::\d+)?)?$/.exec(trimmed); // keyword-ok: file:line[:col] location syntax
  const candidate = (match?.[1] ?? trimmed.split(/[\s:]/)[0] ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, ''); // keyword-ok: path normalization
  if (!candidate || (!candidate.includes('/') && !/\.[a-z0-9]{1,6}$/i.test(candidate))) return null; // keyword-ok: file extension check
  return candidate;
}

/**
 * Derives a normalized module path from a file location or fallback file list.
 * Examples:
 * - `src/auth/session.ts:42` -> `src/auth`
 * - `packages/server/src/workflow/reviews.ts:18` -> `packages/server/src/workflow`
 * - `packages/ui/src/index.ts` -> `packages/ui/src`
 * - `README.md` -> `root`
 */
export function deriveModulePath(location?: string, fallbackFiles?: string[]): string {
  const file = cleanFileLocation(location) ?? fallbackFiles?.map((f) => cleanFileLocation(f)).find((f): f is string => Boolean(f)) ?? null;
  if (!file) return 'root';
  const parts = file.split('/').filter(Boolean);
  if (parts.length <= 1) return 'root';
  const dirParts = parts.slice(0, -1);
  if (dirParts[0] === 'packages' || dirParts[0] === 'apps') {
    return dirParts.slice(0, Math.min(4, dirParts.length)).join('/');
  }
  return dirParts.slice(0, Math.min(2, dirParts.length)).join('/');
}

/** Normalizes an explicit module path string (`contracts/procurement`, `root`), falling back to `files`. */
export function normalizeModulePath(rawModulePath?: string | null, fallbackFiles?: string[]): string {
  const raw = (rawModulePath ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, ''); // keyword-ok: path normalization
  if (!raw || raw === '.' || raw === 'root') {
    return fallbackFiles?.length ? deriveModulePath(undefined, fallbackFiles) : 'root';
  }
  const asFile = cleanFileLocation(raw);
  if (asFile && /\.[a-z0-9]{1,6}$/i.test(asFile)) { // keyword-ok: file extension check
    return deriveModulePath(asFile, fallbackFiles);
  }
  const parts = raw.split('/').filter(Boolean);
  if (!parts.length) return 'root';
  if (parts[0] === 'packages' || parts[0] === 'apps') {
    return parts.slice(0, Math.min(4, parts.length)).join('/');
  }
  return parts.slice(0, Math.min(3, parts.length)).join('/');
}

/**
 * Contrastive Round N -> Round M Causal Verification Gate.
 * Extracts a lesson only when:
 * 1. The phase took at least 2 rounds and finished in `complete` / `approved` state with approving final reviews.
 * 2. An earlier round N < M had a substantiated `critical` or `major` finding with `kind: 'fix'`, `cause: 'code'`, and a non-empty `lesson`.
 * 3. In the final round M, that finding was NOT repeated (neither via `repeats: 'F<k>'` nor via `sameFinding`).
 */
export function extractVerifiedRepoLessons(input: {
  workItemId: string;
  phase: string;
  rounds: RepoLessonRound[];
}): VerifiedRepoLessonCandidate[] {
  if (input.rounds.length < 2) return [];
  const ordered = [...input.rounds].sort((a, b) => a.attempt - b.attempt);
  const finalRound = ordered.at(-1)!;
  if (finalRound.state !== 'complete' && finalRound.state !== 'approved') return [];
  const validFinalReviews = finalRound.reviews.filter((r) => r.verdict !== 'invalid');
  if (!validFinalReviews.length || validFinalReviews.some((r) => r.verdict !== 'approved')) return [];

  const finalFindings = validFinalReviews.flatMap((r) => r.findings);
  const repeatedNumbers = new Set(
    finalFindings
      .map((f) => Number(/^F(\d+)$/i.exec(f.repeats ?? '')?.[1] ?? 0)) // keyword-ok: F1/F2 finding reference syntax
      .filter((n) => n >= 1),
  );

  const out: VerifiedRepoLessonCandidate[] = [];
  const seenRules = new Set<string>();

  for (const round of ordered.slice(0, -1)) {
    let blockingIndex = 0;
    for (const review of round.reviews) {
      if (review.verdict === 'invalid') continue;
      const seatMode: 'challenge' | 'verify' = review.seatMode === 'challenge' ? 'challenge' : 'verify';
      for (const finding of review.findings) {
        const substantiated = isSubstantiated(finding, 'balanced');
        if (substantiated) blockingIndex += 1;
        const lesson = finding.lesson?.replace(/\s+/g, ' ').trim();
        if (!lesson || lesson.length < 12) continue;
        if (finding.severity !== 'critical' && finding.severity !== 'major') continue;
        if ((finding.kind ?? 'fix') !== 'fix') continue;
        if ((finding.cause ?? 'code') !== 'code') continue;
        if (!substantiated) continue;

        // Check that the finding was not repeated in the final round
        if (blockingIndex >= 1 && repeatedNumbers.has(blockingIndex)) continue;
        if (finalFindings.some((finalFinding) => sameFinding(finding, finalFinding))) continue;

        const explicitFile = cleanFileLocation(finding.location);
        const files = [
          ...(explicitFile ? [explicitFile] : []),
          ...(round.changedFiles ?? []).filter((f) => f === explicitFile),
        ];
        const uniqueFiles = [...new Set(files.length ? files : (finalRound.changedFiles ?? round.changedFiles ?? []).slice(0, 3))];
        const modulePath = deriveModulePath(finding.location, uniqueFiles);
        const key = `${modulePath}::${normal(lesson)}`;
        if (seenRules.has(key)) continue;
        seenRules.add(key);

        out.push({
          modulePath,
          rule: lesson,
          severity: finding.severity,
          seatMode,
          phase: input.phase,
          workItemId: input.workItemId,
          files: uniqueFiles,
        });
      }
    }
  }

  return out;
}

function rulePriority(a: RepoLessonRule, b: RepoLessonRule): number {
  return (
    Number(Boolean(b.byPerson)) - Number(Boolean(a.byPerson)) ||
    Number(b.seatMode === 'challenge') - Number(a.seatMode === 'challenge') ||
    b.hits - a.hits ||
    Number(b.severity === 'critical') - Number(a.severity === 'critical') ||
    b.lastHitAt.localeCompare(a.lastHitAt)
  );
}

/**
 * Applies verified lesson candidates to `record`:
 * - skips rules deleted by a person (`removedByPerson`),
 * - masks credentials and personal data and leaves out a rule that tries to steer later turns (memoryGuard.ts),
 * - settles a rule that names the ones it contradicts (`conflicts`): it replaces the learned ones and gives way
 *   to a rule a person wrote,
 * - deduplicates similar rules within the same module by incrementing `hits`,
 * - enforces `MAX_RULES_PER_MODULE` (5) and `MAX_REPO_RULES` (25).
 */
export function applyRepoLessons(
  record: RepoLessonsRecord,
  candidates: VerifiedRepoLessonCandidate[],
  at: string,
): { record: RepoLessonsRecord; learned: number; guarded: GuardNote[] } {
  let rules = [...record.rules];
  let nextId = record.nextId || 1;
  let learned = 0;
  const guarded: GuardNote[] = [];

  for (const candidate of candidates) {
    const safe = guardLearned(candidate.rule, 'rule');
    if (safe.refused) { guarded.push({ surface: 'repo_rules', kinds: safe.kinds, action: 'refused' }); continue; }
    if (safe.kinds.length) guarded.push({ surface: 'repo_rules', kinds: safe.kinds, action: 'masked' });
    if (candidate.conflicts?.some((id) => rules.find((r) => r.id === id)?.byPerson)) { guarded.push({ surface: 'repo_rules', kinds: [], action: 'kept_person_rule' }); continue; }
    const replaced = new Set(candidate.conflicts ?? []);
    if (replaced.size) rules = rules.filter((r) => !replaced.has(r.id));
    const text = safe.text.replace(/\s+/g, ' ').trim();
    const norm = normal(text);
    if (!norm) continue;
    const candidateStems = stems(norm);
    const removedMatch = record.removedByPerson.some(
      (removed) => removed === norm || jaccard(stems(removed), candidateStems) >= 0.8,
    );
    if (removedMatch) continue;

    const existing = rules.find(
      (r) =>
        r.modulePath === candidate.modulePath &&
        (normal(r.rule) === norm || jaccard(stems(r.rule), candidateStems) >= 0.68),
    );
    if (existing) {
      rules = rules.map((r) =>
        r.id === existing.id
          ? {
              ...r,
              hits: r.hits + 1,
              lastHitAt: at,
              workItemId: candidate.workItemId,
              severity: r.severity === 'critical' || candidate.severity === 'critical' ? 'critical' : 'major',
              seatMode: r.seatMode === 'challenge' || candidate.seatMode === 'challenge' ? 'challenge' : 'verify',
              files: [...new Set([...r.files, ...candidate.files])].slice(0, 6),
            }
          : r,
      );
      continue;
    }

    rules.push({
      id: `R${nextId++}`,
      modulePath: candidate.modulePath,
      rule: text,
      severity: candidate.severity,
      seatMode: candidate.seatMode,
      phase: candidate.phase,
      workItemId: candidate.workItemId,
      files: [...new Set(candidate.files)].slice(0, 6),
      hits: 1,
      createdAt: at,
      lastHitAt: at,
    });
    learned += 1;
  }

  // Enforce per-module cap (MAX_RULES_PER_MODULE)
  const byModule = new Map<string, RepoLessonRule[]>();
  for (const rule of rules) {
    const list = byModule.get(rule.modulePath) ?? [];
    list.push(rule);
    byModule.set(rule.modulePath, list);
  }
  const moduleCapped: RepoLessonRule[] = [];
  for (const [, list] of byModule) {
    moduleCapped.push(...list.sort(rulePriority).slice(0, MAX_RULES_PER_MODULE));
  }

  // Enforce repository-wide cap (MAX_REPO_RULES)
  const finalRules = moduleCapped.sort(rulePriority).slice(0, MAX_REPO_RULES);

  return {
    record: {
      version: 1,
      nextId,
      rules: finalRules,
      removedByPerson: record.removedByPerson,
    },
    learned,
    guarded,
  };
}

/**
 * Saves or updates a human-approved rule in `lessons:repo` (e.g. from an `orqestria-learn` card).
 * Marks `byPerson: true`, updates `replaceRuleId` in place when present, and clears any matching
 * tombstone in `removedByPerson`.
 */
export function upsertPersonRepoRule(
  record: RepoLessonsRecord,
  input: {
    modulePath: string;
    rule: string;
    files?: string[];
    replaceRuleId?: string | null;
  },
  at: string,
): { record: RepoLessonsRecord; ruleId: string } {
  const cleanFiles = [...new Set((input.files ?? []).map((f) => cleanFileLocation(f)).filter((f): f is string => Boolean(f)))].slice(0, 6);
  const modulePath = normalizeModulePath(input.modulePath, cleanFiles);
  const text = input.rule.replace(/\s+/g, ' ').trim();
  const norm = normal(text);
  const candidateStems = stems(norm);
  let nextId = record.nextId || 1;
  let rules = [...record.rules];

  const byReplaceId = input.replaceRuleId ? rules.find((r) => r.id === input.replaceRuleId) : undefined;
  const bySimilarity =
    !byReplaceId
      ? rules.find(
          (r) =>
            r.modulePath === modulePath &&
            (normal(r.rule) === norm || jaccard(stems(r.rule), candidateStems) >= 0.68),
        )
      : undefined;
  const target = byReplaceId ?? bySimilarity;

  let ruleId: string;
  if (target) {
    ruleId = target.id;
    rules = rules.map((r) =>
      r.id === target.id
        ? {
            ...r,
            modulePath,
            rule: text,
            files: cleanFiles.length ? cleanFiles : r.files,
            hits: r.hits + 1,
            lastHitAt: at,
            byPerson: true,
          }
        : r,
    );
  } else {
    ruleId = `R${nextId++}`;
    rules.push({
      id: ruleId,
      modulePath,
      rule: text,
      severity: 'major',
      seatMode: 'challenge',
      phase: 'manual',
      workItemId: 'human',
      files: cleanFiles,
      hits: 1,
      createdAt: at,
      lastHitAt: at,
      byPerson: true,
    });
  }

  const removedByPerson = record.removedByPerson.filter(
    (removed) => removed !== norm && jaccard(stems(removed), candidateStems) < 0.8,
  );

  return {
    record: {
      version: 1,
      nextId,
      rules,
      removedByPerson,
    },
    ruleId,
  };
}

function isGeneralHeading(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === 'root' || locales.some((locale) => m.srv_lessons_repo_general_heading({}, { locale }) === trimmed);
}

/**
 * Merges a person's markdown edits over the stored `RepoLessonsRecord`:
 * - deleted lines are added to `removedByPerson` and never re-learned,
 * - edited lines become `byPerson: true`,
 * - new bullets under `## <module>` become `byPerson: true` rules for that module.
 */
export function mergePersonRepoEdit(record: RepoLessonsRecord, text: string, at: string): RepoLessonsRecord {
  const kept = new Set<string>();
  const rules: RepoLessonRule[] = [];
  let nextId = record.nextId || 1;
  let currentModule = 'root';

  for (const line of text.split('\n')) {
    // keyword-ok: our own rendered headings, rule ids and indented evidence lines, never prose to classify
    if (/^\s+\S/.test(line)) continue;
    const head = /^#{2,}\s+(.+)$/.exec(line); // keyword-ok: markdown section heading
    if (head) {
      const title = head[1]!.trim();
      currentModule = isGeneralHeading(title) ? 'root' : title;
      continue;
    }
    const entry = /^[-*]\s+(?:\[(R\d+)\]\s*)?(.*\S)\s*$/.exec(line); // keyword-ok: rendered repo rule bullet
    if (!entry) continue;
    const [, id, body] = entry;
    const cleanBody = body!.trim();
    const byId = id && !kept.has(id) ? record.rules.find((r) => r.id === id) : undefined;
    const byModuleOrder =
      !byId && !id
        ? record.rules.find((r) => !kept.has(r.id) && r.modulePath === currentModule && normal(r.rule) === normal(cleanBody)) ??
          record.rules.find((r) => !kept.has(r.id) && r.modulePath === currentModule)
        : undefined;
    const matched = byId ?? byModuleOrder;
    if (matched) {
      kept.add(matched.id);
      const unchanged = normal(matched.rule) === normal(cleanBody) && matched.modulePath === currentModule;
      rules.push(
        unchanged
          ? matched
          : {
              ...matched,
              modulePath: currentModule,
              rule: cleanBody,
              byPerson: true,
            },
      );
    } else {
      rules.push({
        id: `R${nextId++}`,
        modulePath: currentModule,
        rule: cleanBody,
        severity: 'major',
        seatMode: 'challenge',
        phase: 'manual',
        workItemId: 'human',
        files: [],
        hits: 1,
        createdAt: at,
        lastHitAt: at,
        byPerson: true,
      });
    }
  }

  const removed = record.rules.filter((r) => !kept.has(r.id)).map((r) => normal(r.rule));
  return {
    version: 1,
    nextId,
    rules,
    removedByPerson: [...new Set([...record.removedByPerson, ...removed])].slice(-REMOVED_MAX),
  };
}

/** Formats the `lessons:repo` Knowledge Base document in the user's language. */
export function formatRepoLessonsDoc(record: RepoLessonsRecord, locale?: Locale): string {
  const options = locale ? { locale } : undefined;
  const parts: string[] = [
    `# ${m.srv_lessons_repo_doc_title({}, options)}`,
    m.srv_lessons_repo_intro({}, options),
  ];

  const modules = [...new Set(record.rules.map((r) => r.modulePath))].sort((a, b) => {
    if (a === 'root') return -1;
    if (b === 'root') return 1;
    return a.localeCompare(b);
  });

  for (const mod of modules) {
    const modRules = record.rules.filter((r) => r.modulePath === mod).sort(rulePriority);
    if (!modRules.length) continue;
    const heading = mod === 'root' ? m.srv_lessons_repo_general_heading({}, options) : mod;
    const lines = [`## ${heading}`];
    for (const r of modRules) {
      lines.push(`- [${r.id}] ${r.rule}`);
      if (r.workItemId && r.workItemId !== 'human') {
        const commit = r.commitSha ? ` (${r.commitSha.slice(0, 7)})` : '';
        lines.push(`  ${m.srv_lessons_repo_evidence({ item: r.workItemId, commit }, options)}`);
      }
    }
    parts.push(lines.join('\n'));
  }

  return `${parts.join('\n\n')}\n`;
}

/** Reads `lessons:repo` rule count directly from SQLite (read-only, including human markdown edits). */
export function countRepoRulesInDb(db: Db, projectId: string): number {
  const rows = db
    .prepare(
      `SELECT kr.content, kr.provenance, kr.created_at
       FROM knowledge_revisions kr
       JOIN knowledge_documents kd ON kd.id = kr.document_id
       WHERE kd.project_id = ? AND kd.canonical_key = ?
       ORDER BY kr.version DESC`,
    )
    .all(projectId, REPO_LESSONS_KEY) as Array<{ content: string; provenance: string; created_at: string }>;
  if (!rows.length) return 0;
  let stored: RepoLessonsRecord | undefined;
  let latestSource: string | undefined;
  for (const [index, row] of rows.entries()) {
    try {
      const prov = JSON.parse(row.provenance) as { source?: string; repoLessons?: RepoLessonsRecord };
      if (index === 0) latestSource = prov.source;
      if (!stored && prov.repoLessons && Array.isArray(prov.repoLessons.rules)) {
        stored = prov.repoLessons;
      }
    } catch {
      // ignore malformed provenance
    }
  }
  const base: RepoLessonsRecord = stored ? { ...emptyRepoLessons(), ...stored, version: 1 } : emptyRepoLessons();
  const record = latestSource === 'human' ? mergePersonRepoEdit(base, rows[0]!.content, rows[0]!.created_at) : base;
  return record.rules.length;
}

/** Reads `lessons:repo` from `KnowledgeStore`, merging in any human edits on the latest revision. */
export function readRepoLessons(
  knowledge: KnowledgeStore,
  projectId: string,
): { documentId: string | null; version: number; record: RepoLessonsRecord } {
  const doc = knowledge.documentByKey(projectId, REPO_LESSONS_KEY);
  if (!doc) return { documentId: null, version: 0, record: emptyRepoLessons() };
  const revisions = knowledge.revisions(doc.id).sort((a, b) => b.version - a.version);
  const stored = revisions
    .map((rev) => rev.provenance.repoLessons as RepoLessonsRecord | undefined)
    .find((entry) => entry && Array.isArray(entry.rules));
  const base: RepoLessonsRecord = stored
    ? { ...emptyRepoLessons(), ...stored, version: 1 }
    : emptyRepoLessons();
  const latest = revisions[0];
  return {
    documentId: doc.id,
    version: doc.currentVersion,
    record: latest?.provenance.source === 'human' ? mergePersonRepoEdit(base, latest.content, latest.createdAt) : base,
  };
}

/** Writes `RepoLessonsRecord` as a new revision of `lessons:repo`. */
export function writeRepoLessons(
  knowledge: KnowledgeStore,
  input: {
    projectId: string;
    record: RepoLessonsRecord;
    locale?: Locale;
    actor: string;
    workItemId?: string | null;
  },
): { documentId: string; changed: boolean } {
  const options = input.locale ? { locale: input.locale } : undefined;
  const result = knowledge.writeRevision({
    projectId: input.projectId,
    canonicalKey: REPO_LESSONS_KEY,
    docType: 'note',
    title: m.srv_lessons_repo_doc_title({}, options),
    content: formatRepoLessonsDoc(input.record, input.locale),
    provenance: { source: 'repo_lessons', repoLessons: input.record },
    actor: input.actor,
    ...(input.workItemId !== undefined ? { workItemId: input.workItemId } : {}),
  });
  return { documentId: result.document.id, changed: result.changed };
}

/**
 * Inspects a completed run's review rounds across all phases, extracts verified contrastive
 * code lessons, and persists them to `lessons:repo`.
 */
export function recordRunRepoLessons(
  db: Db,
  knowledge: KnowledgeStore,
  projectId: string,
  runId: string,
): number {
  const runRow = db
    .prepare('SELECT id, work_item_id, state FROM runs WHERE id = ? AND project_id = ?')
    .get(runId, projectId) as { id: string; work_item_id: string; state: string } | undefined;
  if (!runRow || runRow.state !== 'completed') return 0;

  const attemptRows = db
    .prepare(
      `SELECT pa.id, pa.phase, pa.attempt, pa.state, a.kind AS artifact_kind, a.content AS artifact_content
       FROM phase_attempts pa
       LEFT JOIN artifacts a ON a.id = pa.artifact_id
       WHERE pa.run_id = ?
       ORDER BY pa.phase, pa.attempt`,
    )
    .all(runId) as Array<{
    id: string;
    phase: string;
    attempt: number;
    state: string;
    artifact_kind: string | null;
    artifact_content: string | null;
  }>;

  if (attemptRows.length < 2) return 0;

  const byPhase = new Map<string, typeof attemptRows>();
  for (const row of attemptRows) {
    const list = byPhase.get(row.phase) ?? [];
    list.push(row);
    byPhase.set(row.phase, list);
  }

  const allCandidates: VerifiedRepoLessonCandidate[] = [];
  for (const [phase, attempts] of byPhase) {
    if (attempts.length < 2) continue;
    const rounds: RepoLessonRound[] = attempts.map((att) => {
      const changedFiles =
        att.artifact_kind === 'change' && att.artifact_content ? (diffFiles(att.artifact_content) ?? []) : [];
      const reviewRows = db
        .prepare(
          `SELECT r.verdict, r.findings, e.seat_mode
           FROM reviews r
           LEFT JOIN executions e ON e.id = r.execution_id
           WHERE r.attempt_id = ?
           ORDER BY r.created_at, r.id`,
        )
        .all(att.id) as Array<{
        verdict: StoredReview['verdict'];
        findings: string;
        seat_mode: string | null;
      }>;
      return {
        attempt: att.attempt,
        state: att.state,
        changedFiles,
        reviews: reviewRows.map((r) => ({
          verdict: r.verdict,
          seatMode: r.seat_mode,
          findings: JSON.parse(r.findings) as Finding[],
        })),
      };
    });

    allCandidates.push(
      ...extractVerifiedRepoLessons({
        workItemId: runRow.work_item_id,
        phase,
        rounds,
      }),
    );
  }

  if (!allCandidates.length) return 0;

  const current = readRepoLessons(knowledge, projectId);
  const at = new Date().toISOString();
  const { record, learned, guarded } = applyRepoLessons(current.record, allCandidates, at);
  knowledge.noteGuarded(projectId, guarded, 'orchestrator');
  writeRepoLessons(knowledge, {
    projectId,
    record,
    actor: 'orchestrator',
    workItemId: runRow.work_item_id,
  });
  return learned;
}

/**
 * Enriches rules distilled from `workItemId` with the final `mergeSha` and merged file paths
 * when `IntegrationManager` / `DevelopmentLog.write` completes the merge.
 */
export function recordIntegrationRepoLessons(
  knowledge: KnowledgeStore,
  input: {
    projectId: string;
    workItemId: string;
    commitSha: string | null;
    files: string[];
    actor: string;
  },
): boolean {
  const commitSha = input.commitSha;
  if (!commitSha) return false;
  const current = readRepoLessons(knowledge, input.projectId);
  if (!current.documentId) return false;
  let touched = false;
  const updatedRules: RepoLessonRule[] = current.record.rules.map((rule) => {
    if (rule.workItemId !== input.workItemId) return rule;
    if (rule.commitSha === commitSha) return rule;
    touched = true;
    const matchingFiles = input.files.filter((file) => deriveModulePath(file) === rule.modulePath);
    return {
      ...rule,
      commitSha,
      files: [...new Set([...rule.files, ...matchingFiles])].slice(0, 6),
    };
  });
  if (!touched) return false;
  writeRepoLessons(knowledge, {
    projectId: input.projectId,
    record: { ...current.record, rules: updatedRules },
    actor: input.actor,
    workItemId: input.workItemId,
  });
  return true;
}

/**
 * Builds the bounded, module-scoped prompt block for Lead and Reviewer prompts from Round 1.
 * - Self-expiring: omits any rule whose anchored `files` were all deleted from `repoRoot`.
 * - Module-scoped: includes rules whose `modulePath` is `'root'`, matches `moduleHints`, or is
 *   referenced in `taskText`.
 */
export function selectRepoLessonsForPrompt(
  knowledge: KnowledgeStore,
  projectId: string,
  scope: {
    repoRoot?: string;
    taskText?: string;
    moduleHints?: string[];
  } = {},
): { block: string; ruleIds: string[] } {
  const { record } = readRepoLessons(knowledge, projectId);
  if (!record.rules.length) return { block: '', ruleIds: [] };

  const quarantinedIds = new Set(
    readMemoryQuarantine(knowledge, projectId)
      .entries.filter((e) => e.kind === 'repo_rule')
      .map((e) => e.id),
  );

  // 1. Self-expiring file anchor check + counterfactual negative-transfer quarantine filter
  const liveRules = record.rules.filter((rule) => {
    if (quarantinedIds.has(rule.id)) return false;
    if (!scope.repoRoot || !rule.files.length) return true;
    return rule.files.some((relPath) => existsSync(join(scope.repoRoot!, relPath)));
  });
  if (!liveRules.length) return { block: '', ruleIds: [] };

  // 2. Derive active module paths from hints and task text
  const hintedModules = new Set<string>();
  const hintedFiles = new Set<string>();
  for (const hint of scope.moduleHints ?? []) {
    const clean = cleanFileLocation(hint);
    if (clean) hintedFiles.add(clean);
    const mod = deriveModulePath(hint);
    if (mod !== 'root') hintedModules.add(mod);
    const normalizedHint = hint.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, ''); // keyword-ok: path normalization
    if (normalizedHint && normalizedHint.includes('/')) hintedModules.add(normalizedHint);
  }

  const lowerTask = (scope.taskText ?? '').toLowerCase();
  for (const token of lowerTask.split(/[\s,;:()"'`[\]{}]+/)) { // keyword-ok: path token splitting in task text
    if (token.includes('/')) {
      const clean = cleanFileLocation(token);
      if (clean) {
        hintedFiles.add(clean);
        const mod = deriveModulePath(clean);
        if (mod !== 'root') hintedModules.add(mod);
      }
      hintedModules.add(token.replace(/^\/+|\/+$/g, ''));
    }
  }

  const hasSpecificScope = hintedModules.size > 0 || hintedFiles.size > 0;

  const matched = liveRules.filter((rule) => {
    if (rule.modulePath === 'root') return true;
    const modLower = rule.modulePath.toLowerCase();
    if (lowerTask.includes(modLower)) return true;
    if (rule.files.some((f) => hintedFiles.has(f) || lowerTask.includes(f.toLowerCase()))) return true;
    for (const hinted of hintedModules) {
      const h = hinted.toLowerCase();
      if (h === modLower || h.startsWith(`${modLower}/`) || modLower.startsWith(`${h}/`)) return true;
    }
    // When a task names no file or module path at all, surface only human-authored or multi-hit rules
    return !hasSpecificScope && (Boolean(rule.byPerson) || rule.hits >= 2);
  });

  if (!matched.length) return { block: '', ruleIds: [] };

  const sorted = [...matched].sort(rulePriority);
  let block = PROMPT_HEADER;
  const ruleIds: string[] = [];
  for (const rule of sorted) {
    const prefix = rule.modulePath === 'root' ? '' : `[${rule.modulePath}] `;
    const line = `\n- ${prefix}${rule.rule}`;
    if (block.length + line.length > REPO_LESSONS_BLOCK_CHARS) continue; // a shorter, lower-priority rule may still fit
    block += line;
    ruleIds.push(rule.id);
  }
  return block === PROMPT_HEADER ? { block: '', ruleIds: [] } : { block, ruleIds };
}

export function repoLessonsBlock(
  knowledge: KnowledgeStore,
  projectId: string,
  scope: {
    repoRoot?: string;
    taskText?: string;
    moduleHints?: string[];
  } = {},
): string {
  return selectRepoLessonsForPrompt(knowledge, projectId, scope).block;
}
