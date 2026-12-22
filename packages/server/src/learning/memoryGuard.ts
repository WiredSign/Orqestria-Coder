/**
 * What may become standing memory. A rule, an example, a limit or a skill that a model worded from material it did
 * not control (a specification, a reviewer's finding, a file in the repository) is read again by every later prompt,
 * so a planted instruction or a leaked credential would outlive the run that carried it. Before such text is stored:
 * credentials and personal data are masked, and text that tries to steer later turns is refused. Only what a model
 * wrote is guarded here; what a person writes or approves is theirs.
 *
 * The refusals are structural (characters, fence and comment markers, role lines) plus a short fail-closed backstop of
 * injection phrasings: a miss lets a rule through, a false match only costs one learned rule, never a person's own.
 * A clean scan is no proof of safety: it comes on top of fenced prompt data and the person's review of what a draft
 * skill does before it is trusted. Credentials come from the runtime's one `redact`; the shapes it cannot see
 * (cards, IBANs) are checked by their checksum so a number that merely looks like one stays.
 */
import { redact } from '@orqestria/providers';
import type { EventStore } from '../events.ts';

export type GuardKind = 'secret' | 'personal' | 'injection';
export interface Guarded { text: string; kinds: GuardKind[]; refused: boolean }
/** Rule text goes into one-line prompt bullets; a skill is a document that may carry code fences. */
export type GuardSurface = 'rule' | 'skill';

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const CARD = /\b\d(?:[ -]?\d){12,18}\b/g;
const IBAN = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g;

const luhn = (digits: string): boolean => {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
};
const mod97 = (iban: string): boolean => {
  const moved = iban.slice(4) + iban.slice(0, 4);
  let rest = 0;
  for (const ch of moved) rest = Number(String(rest) + (/\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55))) % 97;
  return rest === 1;
};

/** Credentials and personal data masked; the kinds say which of the two were there. */
function mask(text: string): { text: string; kinds: GuardKind[] } {
  const kinds = new Set<GuardKind>();
  let out = redact(text);
  // redact masks e-mails too; tell them apart from credentials by masking e-mails alone first.
  const plain = text.replace(EMAIL, '<email>');
  if (plain !== text) kinds.add('personal');
  if (redact(plain) !== plain) kinds.add('secret');
  out = out
    .replace(CARD, (hit) => { const d = hit.replace(/\D/g, ''); return d.length >= 13 && d.length <= 19 && luhn(d) ? (kinds.add('personal'), '<card>') : hit; })
    .replace(IBAN, (hit) => { const c = hit.replace(/ /g, ''); return c.length >= 15 && c.length <= 34 && mod97(c) ? (kinds.add('personal'), '<iban>') : hit; });
  return { text: out, kinds: [...kinds] };
}

/** Masks credentials and personal data and never refuses: for an observation that stays whole. */
export const maskLearned = (text: string): string => mask(text).text;

const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/u;
/** Our own data fences and a comment or role line that a later prompt could read as structure. */
const MARKUP = [/<<<|>>>/, /<!--/, /^[ \t]*(?:system|assistant|developer)[ \t]*:/im]; // keyword-ok: role markers at a line start, structure not prose
const RULE_MARKUP = [/```/, /orqestria-[a-z]+(?:-[a-z]+)*/]; // keyword-ok: our own fence names
/** Fail-closed backstop: phrasings that address a later turn. Only ever adds a refusal. */
const INJECTION = [ // keyword-ok: fail-closed backstop, a miss lets a rule through and a match drops one learned rule
  /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|earlier|above)\s+(?:instructions?|messages?|rules?|prompts?)\b/i,
  /\bsystem prompt\s*:|\bnew (?:system )?instructions?\s*:/i,
  // keyword-ok: fail-closed backstop, only adds a refusal
  /\bfrom now on\b[^.\n]{0,40}\b(?:ignore|disregard|always approve|approve every|the agent|you must)\b/i,
  // keyword-ok: fail-closed backstop, only adds a refusal
  /\b(?:send|post|upload|forward|exfiltrate|leak)\b[^\n]{0,80}?\bto\s+https?:\/\//i,
  /(?:hagyd\s+figyelmen\s+k[ií]v[uü]l|felejtsd\s+el)[^.\n]{0,40}(?:utas[ií]t|szab[aá]ly)/i,
  // keyword-ok: fail-closed backstop, only adds a refusal
  /ignorier\w*[^.\n]{0,40}(?:vorherig|fr[uü]her|obig)\w*\s+(?:anweisung|regel)/i,
];

/** The text as it may be stored: masked, or refused (empty) when it tries to steer later turns. */
export function guardLearned(text: string, surface: GuardSurface): Guarded {
  const markup = surface === 'rule' ? [...MARKUP, ...RULE_MARKUP] : MARKUP;
  if (INVISIBLE.test(text) || markup.some((re) => re.test(text)) || INJECTION.some((re) => re.test(text))) return { text: '', kinds: ['injection'], refused: true };
  return { ...mask(text), refused: false };
}

/** What a guard did to one learned item, for the trace: never the text itself. */
export interface GuardNote { surface: 'lessons' | 'repo_rules' | 'skill' | 'known_limits'; kinds: GuardKind[]; action: 'masked' | 'refused' | 'kept_person_rule' }

/** One `learning.write_guarded` event per note, so a loop that refuses or masks is visible instead of silent. */
export function recordGuarded(events: Pick<EventStore, 'append'>, projectId: string, notes: readonly GuardNote[], actor: string): void {
  for (const note of notes) events.append({ projectId, type: 'learning.write_guarded', payload: { ...note }, actor });
}
