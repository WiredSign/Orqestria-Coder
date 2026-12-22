/**
 * The known limits of a project's environment: what reviews found this computer, or the access the project
 * has, cannot do. One Knowledge document per project (`lessons:limits`); the database is this computer's, so
 * the list is this project's on this computer and never another project's.
 *
 * A reviewer states a limit in a structured field of its finding (`limit`, a new one; `knownLimit`, the id of
 * a listed one; `limitsGone` on the review, the listed ones it saw no longer hold). The program only counts
 * ids: it never reads the prose of a finding to decide whether two are the same. The list informs the lead
 * and the reviewer and waives nothing: a finding is reported and blocks exactly as without it.
 *
 * The limits live in the revisions' provenance; the text is their rendering in the person's language, which
 * the person may edit, and their edit wins: a deleted line is a limit they fixed, a changed line is theirs.
 */
import { getLocale, locales, m, type Locale } from '@orqestria/i18n';
import { now, type Db } from '../db.ts';
import type { EventStore } from '../events.ts';
import type { KnowledgeStore } from '../knowledge.ts';
import type { NoticeService } from '../notices.ts';
import { guardLearned } from './memoryGuard.ts';

export const KNOWN_LIMITS_KEY = 'lessons:limits';
const ACTOR = 'orchestrator';
/** Limits kept per project; the person's own and the ones they said to keep do not count to it. */
export const MAX_LIMITS = 30;
/** The limits in a prompt, header included. */
export const LIMITS_BLOCK_CHARS = 1200;
/** Reviewed runs without a citation after which the lead is no longer told a limit. */
export const QUIET_RUNS = 5;
/** The runs kept per limit, newest last. */
const RUNS_KEPT = 20;
/** The window of the measure: this many reviewed runs lately, against the ones before them. */
const TREND_RUNS = 10;
const TREND_BEFORE_MAX = 30;

export const LIMIT_CAUSES = ['environment', 'access'] as const;
export type LimitCause = (typeof LIMIT_CAUSES)[number];

export interface KnownLimit {
  id: string;
  text: string;
  cause: LimitCause;
  /** The runs whose reviews reported it, each once, newest last. */
  runs: string[];
  firstSeenAt: string;
  lastSeenAt: string;
  /** When the person was told; a limit is told once. */
  noticedAt?: string;
  /** The person said to keep it and work around it: it stays in the lead's instructions however quiet. */
  kept?: true;
  /** The person wrote or reworded it. */
  byPerson?: true;
}

export interface KnownLimitsState {
  limits: KnownLimit[];
  nextId: number;
}

/** What the program reads of a finding: its cause and the reviewer's two structured fields. */
export interface LimitFinding {
  cause?: string | undefined;
  limit?: string | undefined;
  knownLimit?: string | undefined;
}

export interface ReviewLimits {
  state: KnownLimitsState;
  added: KnownLimit[];
  closed: KnownLimit[];
  /** The limits the person is told of now. */
  due: KnownLimit[];
}

const LEAD_HEADER =
  'Known limits of this project\'s environment on this computer, found by earlier reviews. Plan around them and do not spend the work finding them again:';
const REVIEWER_HEADER = 'KNOWN LIMITS of this project\'s environment on this computer, found by earlier reviews, each with its id:';

const normal = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();
const isLimitCause = (cause: string | undefined): cause is LimitCause => cause === 'environment' || cause === 'access';
/** A finding no revision of the work can answer: its cause is the machine the work runs on, or an access only a person gives. */
export const outsideTheWork = (finding: { cause?: string | undefined }): boolean => isLimitCause(finding.cause);
/** The person's own and kept limits outlast the cap and the quiet period. */
const pinned = (limit: KnownLimit): boolean => Boolean(limit.kept || limit.byPerson);

export function emptyLimits(): KnownLimitsState {
  return { limits: [], nextId: 1 };
}

/**
 * The limits after one review: a named limit is added (the same sentence once), a cited one counts its run, a
 * listed one the reviewer saw gone is closed unless this review still cites it. `due`: the limits the person
 * hears of now, marked so they are told once. Only an access limit is told, since only the person can give
 * access; a limit of the computer is recorded and worked around without asking anyone.
 */
export function applyReviewLimits(state: KnownLimitsState, input: { runId: string; findings: LimitFinding[]; gone?: string[] | undefined; at: string }): ReviewLimits {
  let limits = state.limits.map((limit) => ({ ...limit }));
  let nextId = state.nextId;
  const touched = new Set<string>();
  const added: KnownLimit[] = [];
  const seen = (limit: KnownLimit): void => {
    touched.add(limit.id);
    // A run counts once, at its first review that reports the limit: its later reviews change nothing.
    if (limit.runs.at(-1) === input.runId) return;
    limit.runs = [...limit.runs.filter((run) => run !== input.runId), input.runId].slice(-RUNS_KEPT);
    limit.lastSeenAt = input.at;
  };
  for (const finding of input.findings) {
    if (!isLimitCause(finding.cause)) continue;
    const cited = finding.knownLimit ? limits.find((limit) => limit.id === finding.knownLimit) : undefined;
    if (cited) { seen(cited); continue; }
    const said = finding.limit?.replace(/\s+/g, ' ').trim();
    // The limit is shown to every later lead and reviewer: masked, or left out when it tries to steer them.
    const safe = said ? guardLearned(said, 'rule') : null;
    const text = safe && !safe.refused ? safe.text : '';
    if (!text) continue;
    const same = limits.find((limit) => normal(limit.text) === normal(text));
    if (same) { seen(same); continue; }
    const limit: KnownLimit = { id: `K${nextId++}`, text, cause: finding.cause, runs: [], firstSeenAt: input.at, lastSeenAt: input.at };
    seen(limit);
    limits.push(limit);
    added.push(limit);
  }
  const gone = new Set((input.gone ?? []).filter((id) => !touched.has(id)));
  const closed = limits.filter((limit) => gone.has(limit.id));
  limits = limits.filter((limit) => !gone.has(limit.id));
  // Past the cap the limits seen longest ago go, never the person's.
  const over = limits.filter((limit) => !pinned(limit)).length - MAX_LIMITS;
  if (over > 0) {
    const dropped = new Set(limits.filter((limit) => !pinned(limit)).sort((a, b) => a.lastSeenAt.localeCompare(b.lastSeenAt)).slice(0, over).map((limit) => limit.id));
    limits = limits.filter((limit) => !dropped.has(limit.id));
  }
  const due = limits.filter((limit) => touched.has(limit.id) && !limit.noticedAt && !pinned(limit)
    && limit.cause === 'access');
  for (const limit of due) limit.noticedAt = input.at;
  return { state: { limits, nextId }, added: added.filter((limit) => limits.includes(limit)), closed, due };
}

const heading = (cause: LimitCause, locale?: Locale): string => {
  const options = locale ? { locale } : undefined;
  return cause === 'environment' ? m.srv_lessons_limits_heading_environment({}, options) : m.srv_lessons_limits_heading_access({}, options);
};

/** The cause whose heading, in any language, this is: the document may have been rendered in another. */
function causeOfHeading(text: string): LimitCause | null {
  return LIMIT_CAUSES.find((cause) => locales.some((locale) => heading(cause, locale) === text.trim())) ?? null;
}

/**
 * The person's text over the state it was rendered from: a limit whose line is gone is one they fixed, a
 * changed line is their wording, a new line without an id is a limit of its section they wrote.
 */
export function mergePersonLimitsEdit(state: KnownLimitsState, text: string, at: string): KnownLimitsState {
  const kept = new Set<string>();
  const limits: KnownLimit[] = [];
  let nextId = state.nextId;
  let cause: LimitCause = 'environment';
  for (const line of text.split('\n')) {
    // keyword-ok: our own rendering's headings, ids and indented detail lines, never prose to classify
    if (/^\s+\S/.test(line)) continue;
    const head = /^#{2,}\s+(.+)$/.exec(line); // keyword-ok: our rendered section heading
    if (head) { cause = causeOfHeading(head[1]!) ?? cause; continue; }
    const entry = /^[-*]\s+(?:\[(K\d+)\]\s*)?(.*\S)\s*$/.exec(line); // keyword-ok: our rendered limit line
    if (!entry) continue;
    const [, id, body] = entry;
    const limit = id && !kept.has(id) ? state.limits.find((l) => l.id === id) : undefined;
    if (limit) {
      kept.add(limit.id);
      limits.push(normal(limit.text) === normal(body!) ? (limit.cause === cause ? limit : { ...limit, cause }) : { ...limit, cause, text: body!, byPerson: true });
    } else {
      limits.push({ id: `K${nextId++}`, text: body!, cause, runs: [], firstSeenAt: at, lastSeenAt: at, byPerson: true });
    }
  }
  return { limits, nextId };
}

export interface LimitsTrend {
  recent: TrendWindow;
  /** The reviewed runs before the recent ones; null when there were none. */
  before: TrendWindow | null;
}
/** Reviewed runs, their findings, how many of those the environment or access caused, and the runs that stopped on such a cause. */
export interface TrendWindow { runs: number; findings: number; outside: number; stops: number }

/** How much of the reviews' findings the environment causes and how many runs stopped on it: the last runs against the ones before. */
export function limitsTrend(db: Db, projectId: string): LimitsTrend {
  const runs = db.prepare(`
    SELECT ru.id AS id,
      (SELECT COUNT(*) FROM reviews r JOIN phase_attempts pa ON pa.id = r.attempt_id, json_each(r.findings) f WHERE pa.run_id = ru.id) AS findings,
      (SELECT COUNT(*) FROM reviews r JOIN phase_attempts pa ON pa.id = r.attempt_id, json_each(r.findings) f
        WHERE pa.run_id = ru.id AND json_extract(f.value, '$.cause') IN ('environment', 'access')) AS outside
    FROM runs ru
    WHERE ru.project_id = ? AND EXISTS (SELECT 1 FROM reviews r JOIN phase_attempts pa ON pa.id = r.attempt_id WHERE pa.run_id = ru.id)
    ORDER BY ru.created_at DESC, ru.rowid DESC
    LIMIT ?
  `).all(projectId, TREND_RUNS + TREND_BEFORE_MAX) as Array<{ id: string; findings: number; outside: number }>;
  // The runs that stopped because every blocking finding was outside the work (orchestrator.ts outsideTheWork), read once.
  const stopped = new Set((db.prepare(`
    SELECT DISTINCT json_extract(payload, '$.runId') AS id FROM events
    WHERE project_id = ? AND type = 'run.blocked' AND json_extract(payload, '$.detail.outside') = 1
  `).all(projectId) as Array<{ id: string | null }>).map((row) => row.id));
  const window = (rows: typeof runs): TrendWindow => ({
    runs: rows.length,
    findings: rows.reduce((sum, row) => sum + row.findings, 0),
    outside: rows.reduce((sum, row) => sum + row.outside, 0),
    stops: rows.filter((row) => stopped.has(row.id)).length,
  });
  const before = runs.slice(TREND_RUNS);
  return { recent: window(runs.slice(0, TREND_RUNS)), before: before.length ? window(before) : null };
}

function trendLine(trend: LimitsTrend | undefined, locale?: Locale): string | null {
  if (!trend?.recent.runs) return null;
  const options = locale ? { locale } : undefined;
  const numbers = new Intl.NumberFormat(locale ?? getLocale());
  const percent = new Intl.NumberFormat(locale ?? getLocale(), { style: 'percent', maximumFractionDigits: 0 });
  const words = (w: TrendWindow) => ({ count: w.runs, share: percent.format(w.findings ? w.outside / w.findings : 0), stops: numbers.format(w.stops) });
  return m.srv_lessons_limits_trend(words(trend.recent), options) + (trend.before ? ` ${m.srv_lessons_limits_trend_before(words(trend.before), options)}` : '');
}

/** The document's text in the person's language: the measure, then a section per cause, a limit a line with its id. */
export function renderLimits(state: KnownLimitsState, locale?: Locale, trend?: LimitsTrend): string {
  const options = locale ? { locale } : undefined;
  const dates = new Intl.DateTimeFormat(locale ?? getLocale(), { dateStyle: 'medium', timeZone: 'UTC' });
  const parts = [`# ${m.srv_lessons_limits_doc_title({}, options)}`, m.srv_lessons_limits_intro({}, options)];
  const measure = trendLine(trend, locale);
  if (measure) parts.push(measure);
  for (const cause of LIMIT_CAUSES) {
    const limits = state.limits.filter((limit) => limit.cause === cause);
    if (!limits.length) continue;
    parts.push([`## ${heading(cause, locale)}`, ...limits.flatMap((limit) => [
      `- [${limit.id}] ${limit.text}`,
      ...(limit.runs.length ? [`  ${m.srv_lessons_limits_seen({ count: limit.runs.length, date: dates.format(new Date(limit.lastSeenAt)) }, options)}`] : []),
      ...(limit.kept ? [`  ${m.srv_lessons_limits_kept({}, options)}`] : []),
    ])].join('\n'));
  }
  return `${parts.join('\n\n')}\n`;
}

/**
 * The limits as the newest revision that carries them has them, with the person's latest text merged in when
 * the person wrote the latest revision. `version`: the document's version it was read at.
 */
export function readLimits(knowledge: KnowledgeStore, projectId: string): { documentId: string | null; version: number; state: KnownLimitsState } {
  const doc = knowledge.documentByKey(projectId, KNOWN_LIMITS_KEY);
  if (!doc) return { documentId: null, version: 0, state: emptyLimits() };
  const revisions = knowledge.revisions(doc.id).sort((a, b) => b.version - a.version);
  const stored = revisions.map((rev) => rev.provenance.knownLimits as KnownLimitsState | undefined).find((limits) => limits && Array.isArray(limits.limits));
  const state = stored ? { ...emptyLimits(), ...stored } : emptyLimits();
  const latest = revisions[0];
  return { documentId: doc.id, version: doc.currentVersion, state: latest?.provenance.source === 'human' ? mergePersonLimitsEdit(state, latest.content, latest.createdAt) : state };
}

/** Stores the state as a new revision, also after the person edited the document (their edit is in the state already). */
export function writeLimits(knowledge: KnowledgeStore, input: { projectId: string; state: KnownLimitsState; trend?: LimitsTrend; locale?: Locale; actor: string }): { documentId: string; changed: boolean } {
  const result = knowledge.writeRevision({
    projectId: input.projectId, canonicalKey: KNOWN_LIMITS_KEY, docType: 'note',
    title: m.srv_lessons_limits_doc_title({}, input.locale ? { locale: input.locale } : undefined),
    content: renderLimits(input.state, input.locale, input.trend), provenance: { source: 'known_limits', knownLimits: input.state }, actor: input.actor,
  });
  return { documentId: result.document.id, changed: result.changed };
}

/**
 * A stored review's part in the project's known limits. Writes only when the review named, cited or closed a
 * limit; `documentId`: the document, when there is one.
 */
export function recordReviewLimits(
  d: { db: Db; knowledge: KnowledgeStore },
  input: { projectId: string; runId: string; findings: LimitFinding[]; gone?: string[] | undefined; at: string; actor: string; locale?: Locale },
): ReviewLimits & { documentId: string | null } {
  const touches = input.findings.some((finding) => isLimitCause(finding.cause) && (finding.limit || finding.knownLimit)) || Boolean(input.gone?.length);
  const read = readLimits(d.knowledge, input.projectId);
  if (!touches) return { state: read.state, added: [], closed: [], due: [], documentId: read.documentId };
  const result = applyReviewLimits(read.state, input);
  if (JSON.stringify(result.state) === JSON.stringify(read.state)) return { ...result, documentId: read.documentId };
  const written = writeLimits(d.knowledge, { projectId: input.projectId, state: result.state, trend: limitsTrend(d.db, input.projectId), actor: input.actor, ...(input.locale ? { locale: input.locale } : {}) });
  return { ...result, documentId: written.documentId };
}

/**
 * Keeps a project's known limits current: after the orchestrator stored a review (its `review.submitted` event),
 * the limits that review named, cited or saw gone are recorded, and the person is told once of an access limit.
 * Runs after the review is committed and never fails it. Returns the function that stops it.
 */
export function followReviewLimits(d: {
  db: Db; knowledge: KnowledgeStore; events: Pick<EventStore, 'subscribe' | 'append'>;
  notices: Pick<NoticeService, 'notify' | 'locale'>; projectName: (projectId: string) => string;
}): () => void {
  return d.events.subscribe((event) => {
    const projectId = event.projectId;
    if (event.type !== 'review.submitted' || !projectId || event.payload.carriedForward === true) return;
    try {
      const row = d.db.prepare(`
        SELECT pa.run_id AS runId, r.findings FROM reviews r JOIN phase_attempts pa ON pa.id = r.attempt_id
        WHERE r.attempt_id = ? AND r.reviewer_agent_id = ?
      `).get(String(event.payload.attemptId), String(event.payload.reviewerAgentId)) as { runId: string; findings: string } | undefined;
      if (!row) return;
      const gone = Array.isArray(event.payload.limitsGone) ? event.payload.limitsGone.filter((id): id is string => typeof id === 'string') : [];
      const result = recordReviewLimits(d, { projectId, runId: row.runId, findings: JSON.parse(row.findings) as LimitFinding[], gone, at: now(), actor: ACTOR, locale: d.notices.locale() });
      for (const limit of result.added) d.events.append({ projectId, type: 'learning.limit_recorded', payload: { runId: row.runId, limitId: limit.id, cause: limit.cause }, actor: ACTOR });
      for (const limit of result.closed) d.events.append({ projectId, type: 'learning.limit_closed', payload: { runId: row.runId, limitId: limit.id, cause: limit.cause, by: 'reviewer' }, actor: ACTOR });
      const documentId = result.documentId;
      if (!documentId || !result.due.length) return;
      const title = d.projectName(projectId);
      for (const limit of result.due) d.notices.notify({ type: 'known_limit', text: limit.text, subject: { kind: 'limit', projectId, limitId: limit.id, documentId, title } });
    } catch (error) {
      console.warn(`[learning] the known limits of project ${projectId} were not updated: ${error instanceof Error ? error.message : String(error)}`); // i18n-ignore: log line
    }
  });
}

/** The reviewed runs of the project after the limit was last seen, other than the run that saw it. */
function quietRuns(db: Db, projectId: string, limit: KnownLimit): number {
  const row = db.prepare(`
    SELECT COUNT(DISTINCT pa.run_id) AS n FROM reviews r
    JOIN phase_attempts pa ON pa.id = r.attempt_id JOIN runs ru ON ru.id = pa.run_id
    WHERE ru.project_id = ? AND r.created_at > ? AND pa.run_id <> ?
  `).get(projectId, limit.lastSeenAt, limit.runs.at(-1) ?? '') as { n: number };
  return row.n;
}

/**
 * The limits for a prompt; '' when there are none. The reviewer gets every one with its id, so it can cite
 * or close it; the lead the ones still current (cited within the last runs, or the person's), to plan around.
 * The person's first, then the most seen, then the latest, within the budget.
 */
export function limitsBlock(d: { db: Db; knowledge: KnowledgeStore }, projectId: string, audience: 'lead' | 'reviewer'): string {
  const limits = readLimits(d.knowledge, projectId).state.limits
    .filter((limit) => audience === 'reviewer' || pinned(limit) || quietRuns(d.db, projectId, limit) < QUIET_RUNS)
    .sort((a, b) => Number(pinned(b)) - Number(pinned(a)) || b.runs.length - a.runs.length || b.lastSeenAt.localeCompare(a.lastSeenAt));
  if (!limits.length) return '';
  let block = audience === 'reviewer' ? REVIEWER_HEADER : LEAD_HEADER;
  for (const limit of limits) {
    const line = audience === 'reviewer' ? `\n- ${limit.id}: ${limit.text}` : `\n- ${limit.text}`;
    if (block.length + line.length > LIMITS_BLOCK_CHARS) break;
    block += line;
  }
  return block;
}

/**
 * The person's answer to a limit: 'fixed' closes it, so the next review looks at it afresh and names it again
 * if it still holds; 'keep' leaves it with the team for good. False when the limit is no longer listed.
 */
export function answerLimit(d: { db: Db; knowledge: KnowledgeStore }, input: { projectId: string; limitId: string; answer: 'fixed' | 'keep'; actor: string; locale?: Locale }): boolean {
  const { state } = readLimits(d.knowledge, input.projectId);
  if (!state.limits.some((limit) => limit.id === input.limitId)) return false;
  const limits = input.answer === 'fixed' ? state.limits.filter((limit) => limit.id !== input.limitId)
    : state.limits.map((limit) => (limit.id === input.limitId ? { ...limit, kept: true as const } : limit));
  writeLimits(d.knowledge, { projectId: input.projectId, state: { ...state, limits }, trend: limitsTrend(d.db, input.projectId), actor: input.actor, ...(input.locale ? { locale: input.locale } : {}) });
  return true;
}
