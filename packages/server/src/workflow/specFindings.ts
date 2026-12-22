/**
 * Who wrote the brief behind a spec-caused finding (handoff lessons design, step 1). The reviewer names
 * the gap and quotes the brief; the quote counts only when it is really in what the work was given (the
 * task's text, a stage document at the run's base commit, an earlier round's finding), so a made-up
 * quote teaches nobody. Where the quote was found names the author; a missing point is the task brief's.
 */
import type { BriefKind, Finding, SpecGap } from './reviews.ts';

/** What the work was handed, each part with whoever wrote it (null: a person, who is not taught). */
export interface SpecInputs {
  task: { text: string; author: string | null };
  documents: Array<{ path: string; content: string; author: string | null }>;
  findings: Array<{ text: string; author: string }>;
}

/** Shorter than this, a quote can match almost any text, so it points at no sentence. */
const MIN_QUOTE_CHARS = 12;

const collapse = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The spec-caused findings with their source, or uncertain when the quote is not in the inputs; others unchanged. */
export function verifySpecFindings<F extends Finding>(findings: F[], inputs: SpecInputs): F[] {
  return findings.map((finding) => (finding.cause === 'spec' ? verified(finding, inputs) : finding));
}

function verified<F extends Finding>(finding: F, inputs: SpecInputs): F {
  const { specSource: _ignored, ...rest } = finding;
  const quote = collapse(finding.specQuote ?? '');
  const gap: SpecGap = finding.specGap ?? (quote ? 'ambiguous' : 'missing');
  const uncertain = { ...rest, cause: 'uncertain' } as F;
  if (gap === 'missing' && !quote) {
    return { ...rest, specGap: gap, ...(inputs.task.author ? { specSource: { kind: 'task_spec' as BriefKind, author: inputs.task.author } } : {}) } as F;
  }
  if (quote.length < MIN_QUOTE_CHARS) return uncertain;
  const source = sourceOf(quote, inputs);
  if (!source) return uncertain;
  return { ...rest, specGap: gap, ...(source.author ? { specSource: { kind: source.kind, author: source.author, ...(source.path ? { path: source.path } : {}) } } : {}) } as F;
}

function sourceOf(quote: string, inputs: SpecInputs): { kind: BriefKind; author: string | null; path?: string } | null {
  if (collapse(inputs.task.text).includes(quote)) return { kind: 'task_spec', author: inputs.task.author };
  const document = inputs.documents.find((doc) => collapse(doc.content).includes(quote));
  if (document) return { kind: 'document', author: document.author, path: document.path };
  const earlier = inputs.findings.find((entry) => collapse(entry.text).includes(quote));
  return earlier ? { kind: 'finding', author: earlier.author } : null;
}
