/**
 * The numbers of one project's run in an Orqestria home, read from its database without writing:
 * what the baseline runs compare (docs/coffee-baseline-2026-10-30.md). Prints one Markdown table
 * from the structural run record (packages/server/src/learning/runRecord.ts), the one sharing sends.
 *
 * Usage: node --disable-warning=ExperimentalWarning scripts/runMetrics.ts <home or orqestria.db> [project name or id]
 */
import { m, getLocale } from '@orqestria/i18n';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runRecord } from '../packages/server/src/learning/runRecord.ts';

type Row = Record<string, string | number | null>;

const [target, projectArg] = process.argv.slice(2);
if (!target) {
  console.error('usage: runMetrics.ts <home or orqestria.db> [project name or id]');
  process.exit(2);
}
const dbPath = statSync(target).isDirectory() ? join(target, 'orqestria.db') : target;
const db = new DatabaseSync(dbPath, { readOnly: true });
const all = (sql: string, ...args: Array<string | number>) => db.prepare(sql).all(...args) as Row[];
const one = (sql: string, ...args: Array<string | number>) => (db.prepare(sql).get(...args) ?? {}) as Row;

const projects = all('SELECT id, name FROM projects ORDER BY created_at');
const project = projectArg
  ? projects.find((p) => p.id === projectArg || p.name === projectArg)
  : projects.length === 1 ? projects[0] : undefined;
if (!project) {
  console.error(projectArg ? `no project "${projectArg}"` : 'name the project:');
  for (const p of projects) console.error(`  ${p.id}  ${p.name}`);
  process.exit(2);
}
const P = String(project.id);

const r = runRecord(db, P);
// The record keeps no time of day: the wall-time row names the first and last execution's times.
const span = one('SELECT min(started_at) first, max(finished_at) last FROM executions WHERE project_id = ?', P);

/** The present entries of a count record, as `n key`; alphabetical when `sorted`, else in the record's order. */
const list = (record: Record<string, number>, sorted = false) => {
  const entries = Object.entries(record).filter(([, n]) => n > 0);
  if (sorted) entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries.map(([k, n]) => `${n} ${k}`).join(', ') || '0';
};
const share = (part: number, whole: number) => (whole ? `${part} of ${whole} (${Math.round((100 * part) / whole)}%)` : '0 of 0');
const roles = (['lead', 'reviewer'] as const).filter((role) => r.executions.byRole[role].count > 0);
const { acceptance, roadmap } = r.criteria;
const perProven = (value: number | null, unit: (v: number) => string) => (acceptance.proven && value !== null ? unit(value / acceptance.proven) : 'none proven');
const questionsAsked = Object.values(r.person.questionsByKind).reduce((sum, n) => sum + n, 0);

const n = (value: number) => new Intl.NumberFormat(getLocale()).format(value);
/** The seats that reviewed, as `name: findings (unique) in reviews`. */
const seats = (record: Record<string, { reviews: number; findings: number; unique: number }>) => Object.entries(record)
  .filter(([, s]) => s.reviews > 0)
  .map(([name, s]) => m.srv_expert_metrics_seat_value({ name, findings: n(s.findings), unique: n(s.unique), reviews: n(s.reviews) }))
  .join('; ') || m.srv_expert_metrics_none();
const d = r.dynamic;
const h = r.harness;
const rows: Array<[string, string]> = [
  [m.srv_expert_metrics_harness_coverage(),m.srv_expert_metrics_harness_coverage_value({observed:n(h.coverage.instrumentedExecutions),total:n(h.coverage.executions),missing:n(h.coverage.missingExecutions),sources:n(h.coverage.unknownInitialSources),dispatches:n(h.coverage.unknownInitialDispatches)})],
  [m.srv_expert_metrics_harness_skills(),m.srv_expert_metrics_harness_skills_value({lists:n(h.listRequests),pages:n(h.pageReads),denied:n(h.deniedReads),complete:n(h.completeVersions),offered:n(h.initial.offered),served:n(h.initial.served),full:n(h.initial.complete),mandatory:n(h.initial.mandatory),explicit:n(h.initial.explicit)})],
  [m.srv_expert_metrics_harness_remediation(),m.srv_expert_metrics_harness_remediation_value({requested:n(h.remediation.requested),delivered:n(h.remediation.delivered),unavailable:n(h.remediation.unavailable),denied:n(h.remediation.permissionDenied),pending:n(h.remediation.pending)})],
  [m.srv_expert_metrics_harness_outcomes(),(['light','balanced','strong'] as const).map(tier=>{
    const o=r.modelSelection.byTier[tier].outcomes;
    const label={light:m.srv_expert_metrics_harness_light(),balanced:m.srv_expert_metrics_harness_balanced(),strong:m.srv_expert_metrics_harness_strong()}[tier];
    return m.srv_expert_metrics_harness_outcome_value({tier:label,attempts:n(o.attempts),completed:n(o.completedAttempts),first:n(o.firstPassAttempts),retries:n(o.retryExecutions)});
  }).join('; ')],
  [m.srv_expert_metrics_harness_limits(),m.srv_expert_metrics_harness_limits_value()],
  ['Project', `${project.name} (${dbPath})`],
  ['Wall time (first to last execution)', span.first ? `${r.runs.wallMinutes} min, ${String(span.first).slice(0, 16)} to ${String(span.last).slice(11, 16)}` : 'no executions'],
  ['Work items by state', list(r.workItems.byState, true)],
  ['Runs', `${r.runs.count}; executions used ${r.runs.executionsUsed} of ${r.runs.executionBudget}; budget exhausted ${r.runs.budgetExhausted}; restarts ${r.runs.restarts}`],
  ['Executions by role', roles.map((role) => {
    const s = r.executions.byRole[role];
    return `${role} ${s.count} (${s.failed} failed, ${s.minutes} min${s.priced ? `, $${s.usd}` : ''})`;
  }).join('; ') || '0'],
  ['Failed executions by cause', list(r.executions.failedByClass)],
  ['Cost recorded', `$${r.executions.usd.toFixed(2)}${r.executions.unpriced ? ` (${r.executions.unpriced} executions without a price)` : ''}`],
  ['Review verdicts', list(r.reviews.verdicts)],
  ['Revision rounds', String(r.runs.revisionRounds)],
  ['Repeated findings', share(r.reviews.repeatedFindings, r.reviews.findings)],
  ['Runs stalled (two rounds without progress)', String(r.runs.stalled)],
  ['Restarts skipped (stalled)', String(r.runs.restartsSkipped)],
  ['Questions to the person', `${r.person.questions}${r.person.firstQuestionMinutes !== null ? `; first after ${r.person.firstQuestionMinutes} min` : ''}`],
  ['Messages from the person', String(r.person.messages)],
  ["Speaker answers that failed", String(r.person.speakerFailed)],
  ['Blocks from internal errors', String(r.person.internalBlocks)],
  ['Ways forward chosen', `${r.person.waysChosen} (${r.person.waysAssumed} assumed)`],
  // Cards that stopped the work for the person (notice.posted, what: stuck); the recovery autonomy design's measure.
  ['Owner hand-offs', String(one("SELECT count(*) AS n FROM events WHERE project_id = ? AND type = 'notice.posted' AND json_extract(payload, '$.notice.what') = 'stuck'", P).n ?? 0)],
  ['Decisions recorded', String(r.knowledge.decisions)],
  ['Insights to the Roadmap', String(r.knowledge.insights)],
  ['Development log entries', String(r.knowledge.devlogs)],
  ['Work items merged', String(r.merged.noted)],
  ['Acceptance criteria proven', acceptance.evidenceRecorded ? share(acceptance.proven, acceptance.total) : `0 of ${acceptance.total} (no proof recorded before the evidence contract)`],
  ['Roadmap criteria proven', share(roadmap.proven, roadmap.total)],
  ['Cost per proven criterion', roadmap.proven ? `$${(r.executions.usd / roadmap.proven).toFixed(2)}` : 'none proven'],
  ['Work items merged per run', share(r.merged.workItems, r.runs.count)],
  ['Merged items with green tests', share(r.merged.withGreenTests, r.merged.workItems)],
  ['Error reports', `${r.errors.reports} in ${r.errors.tickets} tickets`],
  ['Findings per reviewed attempt', `${r.reviews.findings} over ${r.reviews.reviewedAttempts}${r.reviews.reviewedAttempts ? ` (${(r.reviews.findings / r.reviews.reviewedAttempts).toFixed(1)})` : ''}`],
  ['Rework after approval', share(r.reviews.reworkAfterApproval, r.reviews.attempts)],
  [m.srv_expert_metrics_by_seat(), seats(r.reviews.bySeat)],
  [m.srv_expert_metrics_by_cli(), seats(r.reviews.byProvider)],
  ['Cost per proven acceptance criterion', perProven(r.executions.usd, (v) => `$${v.toFixed(2)}`)],
  ['Minutes per proven acceptance criterion', perProven(r.runs.wallMinutes, (v) => `${Math.round(v)} min`)],
  ['Questions by kind', list(r.person.questionsByKind, true)],
  ['Cost per question to the person', questionsAsked ? `$${(r.executions.usd / questionsAsked).toFixed(2)}` : 'no questions'],
  [m.srv_expert_metrics_consultations(), m.srv_expert_metrics_consultations_value({count:n(d.consultations),failed:n(d.failedConsultations),ms:n(d.consultationMs)})],
  [m.srv_expert_metrics_per_item(), d.consultsPerItem.map(bin => m.srv_expert_metrics_item_bin({items:n(bin.items),consults:n(bin.consults)})).join('; ') || m.srv_expert_metrics_none()],
  [m.srv_expert_metrics_rounds(), d.roundsPerQuestion.map(bin => m.srv_expert_metrics_round_bin({questions:n(bin.questions),rounds:n(bin.rounds)})).join('; ') || m.srv_expert_metrics_none()],
  [m.srv_expert_metrics_roles(), m.srv_expert_metrics_roles_value({draft:n(d.byRole.draft),spec:n(d.byRole.spec),opinion:n(d.byRole.opinion),unblock:n(d.byRole.unblock)})],
  [m.srv_expert_metrics_cap(), m.srv_expert_metrics_cap_value({decided:n(d.decidedAfterCap),capped:n(d.capQuestions),assumed:n(d.assumedAfterCap),unknown:n(d.unknownBasisAfterCap)})],
  [m.srv_expert_metrics_owner(), n(d.ownerQuestions)],
  [m.srv_expert_metrics_reserve(), m.srv_expert_metrics_reserve_value({reserve:n(d.reserveItems),proposals:n(d.roadmapProposals)})],
  [m.srv_expert_metrics_checks(), m.srv_expert_metrics_checks_value({all:n(d.finalChecks),approved:n(d.approvedChecks),rejected:n(d.rejectedChecks)})],
  [m.srv_expert_metrics_recovery(), m.srv_expert_metrics_recovery_value({all:n(d.recovery.decisions),lead:n(d.recovery.byOwner.project_lead),cortex:n(d.recovery.byOwner.cortex),person:n(d.recovery.byOwner.person),unknown:n(d.recovery.byOwner.unknown)})],
  [m.srv_expert_metrics_results(), m.srv_expert_metrics_results_value({completed:n(d.recovery.results.completed),active:n(d.recovery.results.active),blocked:n(d.recovery.results.blocked),failed:n(d.recovery.results.failed),cancelled:n(d.recovery.results.cancelled),paused:n(d.recovery.results.paused),waiting:n(d.recovery.results.waiting_approval),superseded:n(d.recovery.results.superseded),unknown:n(d.recovery.results.unknown)})],
  [m.srv_expert_metrics_configuration(), m.srv_expert_metrics_configuration_value({changes:n(d.configuration.changes),effective:n(d.configuration.effectiveRevision),revisions:d.configuration.revisions.map(n).join(', ') || m.srv_expert_metrics_none(),contracts:d.configuration.contractRevisions.map(bin => m.srv_expert_metrics_contract_bin({revision:n(bin.revision),runs:n(bin.runs)})).join('; ') || m.srv_expert_metrics_none()})],
];
console.log('| Metric | Value |\n| --- | --- |');
for (const [k, v] of rows) console.log(`| ${k} | ${v} |`);
