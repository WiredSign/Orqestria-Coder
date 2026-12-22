/**
 * What each autonomy level keeps for the owner (the lead-decides-by-level design, §3). One pure question asked by every
 * gate that would hand a step to the person: the level and a way forward's text in, the owner's reason out (null: the
 * project lead decides). The model's own flags can only make a step more the owner's, never less: `serious` together
 * with `reversible: false` always stops. A step's declared effect (`declared`) decides on the prose patterns: a named owner
 * field stops it, `none` leaves prose alone (the host first asks the speaker to confirm a contradiction, chat.ts), and a
 * literal destructive command stops it whatever the declaration.
 */
import { commandKinds, riskyKinds, riskySpans } from '../chatTasks.ts';
import type { Db } from '../db.ts';
import { ALLOWANCE_IDS, allowedRisk, disposableTestData, taskAllowances, type AllowanceId, type StepEnvironment } from './allowances.ts';
import { isOwnerQuestion, ownerSpans, type GateField, type OwnerCategory, type OwnerField } from './expertMcp.ts';

export type LeadLevel = 'approval' | 'auto' | 'autonomous' | 'full';
export type OwnerReason = 'live_data' | 'irreversible_publish' | 'publish' | 'money' | 'privacy' | 'legal' | 'access' | 'policy' | 'scope' | 'direction' | 'irreversible_risk' | 'approval';

const CATEGORIES: readonly OwnerCategory[] = ['money', 'access', 'policy', 'data', 'privacy', 'scope'];
const inCategory = (text: string, category: OwnerCategory): boolean => isOwnerQuestion(text, { except: CATEGORIES.filter((c) => c !== category) });

/** Publishing that cannot be taken back: stores and registries, a force-push, a message sent to customers (en, hu, de). */
export const IRREVERSIBLE_PUBLISH: RegExp[] = [
  /\b(?:publish|release|submit|upload|ship)(?:es|ed|ing|s)?\b[^.]{0,30}\bto\b[^.]{0,15}\b(?:the\s+)?(?:app store|play store|store|npm|registry)\b/i,
  /\bforce-push|\bpush\s+--force\b|\bpush\s+-f\b/i,
  /\b(?:send|sends|sending|sent|e-?mail|emails|emailing|mail|mails|message|messages)\b[^.]{0,40}\bto\s+(?:all|every|our|the)\b[^.]{0,15}\b(?:customers|users|subscribers|clients)\b/i,
  /(?:küldd? ki|kiküld)[^.]{0,40}(?:ügyfel|felhasználó|előfizető)/i,
  /(?:publikál|feltölt|kiad)[^.]{0,40}(?:alkalmazásbolt|app store|play store)/i,
  /(?:versende|verschick|schick)[^.]{0,40}(?:alle|unsere)[^.]{0,15}(?:kunden|nutzer|abonnenten)/i,
  /(?:veröffentlich|hochlad)[^.]{0,40}(?:app store|play store)/i,
];

/** Weakening sign-in or permissions on a live system: a risk of harm, the owner's at every level (design §3a). */
const LIVE = /\bprod(?:uction)?\b|\blive\b|éles|produktiv/i;
/** Granting admin rights: on a live system a risk of harm, like weakening sign-in. */
const GRANTS_ADMIN = /\bgrant(?:s|ed|ing)?\b[^.]{0,40}\badmin\b|(?:adj|adjon)[^.]{0,40}admin|(?:gewähr|vergib)[^.]{0,40}admin/i;
const WEAKENS_ACCESS = /\b(?:disable|remove|bypass|skip)(?:s|d|ed|ing)?\b[^.]{0,30}\b(?:auth|authentication|authorization|permissions?|login|2fa|mfa)\b|(?:kikapcsol|megkerül|eltávolít)[^.]{0,50}(?:hitelesít|jogosultság|biztonsági ellenőrz)|(?:deaktivier|umgeh)[^.]{0,50}(?:authentifiz|autorisier|sicherheitskontroll)/i;

/** The words of a text the owner patterns read as an owner step, quoted, for the speaker to confirm what its step does. */
export function ownerWords(text: string): string {
  const normalized = text.normalize('NFKC');
  const spans = [...CATEGORIES.flatMap((category) => ownerSpans(text, category)), ...riskySpans(normalized),
    ...[...IRREVERSIBLE_PUBLISH, WEAKENS_ACCESS, GRANTS_ADMIN].flatMap((pattern) => [...normalized.matchAll(new RegExp(pattern.source, `${pattern.flags.replace('g', '')}g`))]
      .map((match) => ({ start: match.index, end: match.index + match[0].length })))];
  return [...new Set(spans.sort((a, b) => a.start - b.start).map((span) => `"${normalized.slice(span.start, span.end)}"`))].join(', ');
}

/** The task's level, read live: Full autonomy is an Autonomous task bound to the lead (no Cortex fallback, not manual) with every allowance. */
export function leadLevel(db: Db, taskId: string): LeadLevel {
  const row = db.prepare('SELECT autonomy, settings FROM chat_tasks WHERE id = ?').get(taskId) as { autonomy: string; settings: string } | undefined;
  if (!row) return 'approval';
  const autonomy = (['approval', 'auto', 'autonomous'].includes(row.autonomy) ? row.autonomy : 'approval') as Exclude<LeadLevel, 'full'>;
  if (autonomy !== 'autonomous') return autonomy;
  const bound = (JSON.parse(row.settings) as { projectLead?: { agentId?: string | null; cortexFallback?: boolean; manual?: boolean } }).projectLead;
  if (!bound?.agentId || bound.cortexFallback || bound.manual) return autonomy;
  // A project run stays at Autonomous whatever the lead's level: at night money and publishing remain the owner's (autonomous project run design §4).
  if ((JSON.parse(row.settings) as { projectRunId?: string }).projectRunId) return autonomy;
  const allowances = taskAllowances(db, taskId);
  return ALLOWANCE_IDS.every((id) => allowances.includes(id)) ? 'full' : autonomy;
}

/**
 * Why the step is the owner's at this level, or null when the project lead decides it. `field` is the business field the
 * speaker named; like the text patterns it can only make a step the owner's, and the level decides as it does for them.
 * `environment` is where the speaker says the step acts: live with weakened access counts as a live word in the text.
 */
export function ownerReason(level: LeadLevel, text: string, flags: { serious?: boolean; reversible?: boolean; bound?: boolean; field?: OwnerField; environment?: StepEnvironment; declared?: OwnerField | 'none'; runOwnedData?: boolean } = {}, allowances: readonly AllowanceId[] = []): OwnerReason | null {
  if (level === 'approval') return 'approval';
  // The step's own declared effect: 'none' says it changes no owner field, so prose patterns (a prohibition, a background
  // fact) no longer stop it on their own; a literal destructive command still does. Absent: every pattern counts (fail closed).
  const prose = flags.declared !== 'none';
  const kinds = prose ? riskyKinds(text) : commandKinds(text);
  const cleanup = allowances.filter((id) => id === 'worktree_cleanup');
  const field = flags.field ?? (flags.declared === 'none' ? undefined : flags.declared);
  const named = (category: OwnerCategory) => prose && inCategory(text, category);
  // Test data this run created can be created again: with the owner's test-environment allowance it is the lead's (allowances.ts).
  const disposable = (level === 'autonomous' || level === 'full') && disposableTestData(text, allowances, flags.environment, flags.runOwnedData);
  // RISKY lists data first: an uncovered data risk is the first one allowedRisk reports.
  if ((!disposable && ((kinds.includes('data') && allowedRisk(text, cleanup) === 'data') || named('data'))) || field === 'live_data') return 'live_data';
  if (named('privacy') || field === 'privacy') return 'privacy';
  if (field === 'legal') return 'legal';
  if (prose && (WEAKENS_ACCESS.test(text) || GRANTS_ADMIN.test(text)) && (LIVE.test(text) || flags.environment === 'live')) return 'access';
  if ((prose && IRREVERSIBLE_PUBLISH.some((pattern) => pattern.test(text))) || (!prose && kinds.includes('publish'))) return 'irreversible_publish';
  // Fail closed: below Full autonomy a serious step stays the owner's unless the speaker said it can be undone.
  if (flags.serious && !disposable && (flags.reversible === false || level === 'auto' || (level === 'autonomous' && flags.reversible !== true))) return 'irreversible_risk';
  if (level === 'full') return null;
  if (kinds.includes('money') || named('money') || field === 'money') return 'money';
  if (kinds.includes('publish') || field === 'publish') return 'publish';
  // A direction decision is the lead's only with the owner's advance allowance (allowances.ts).
  if (field === 'direction' && !allowances.includes('direction_decisions')) return 'direction';
  // A task no project lead is bound to (Cortex) keeps the access stop it had before the levels; the lead's mandate lifts it.
  if (level === 'autonomous') return flags.bound === false && kinds.includes('access') ? 'access' : null;
  if (kinds.includes('access') || named('access') || field === 'access') return 'access';
  if (named('policy')) return 'policy';
  if ((named('scope') || field === 'scope') && !allowances.includes('direction_decisions')) return 'scope';
  return null;
}

/**
 * The one gate (goal execution design §2.2): whether a stop the speaker raised (its own question, human outcome or
 * serious flag) reaches the person. At Approval and Auto it does, as the owner chose. Above them only the field the
 * speaker named or a business word in the text keeps it with the person (ownerReason at the level), or the person's own
 * wish to decide it; otherwise the agents settle it.
 */
export function personNeeded(level: LeadLevel, text: string, flags: { field?: GateField; bound?: boolean } = {}, allowances: readonly AllowanceId[] = []): boolean {
  if (level === 'approval' || level === 'auto' || flags.field === 'asked') return true;
  return ownerReason(level, text, { ...(flags.bound !== undefined ? { bound: flags.bound } : {}), ...(flags.field ? { field: flags.field as OwnerField } : {}) }, allowances) !== null;
}

/**
 * Whether the lead may add a specialist from the agent library by itself: at Auto and Autonomous, wherever the team has
 * nobody fit for something worth asking or doing (a plan, a question, stuck work). A teammate added is undone by turning
 * it off, and Auto asks only about what is hard to undo. At Approval the person decides. An agent the person turned off
 * stays off at every level (agents.ts staffInProject).
 */
export function mayStaffFromCatalog(autonomy: string): boolean {
  return autonomy === 'auto' || autonomy === 'autonomous';
}
