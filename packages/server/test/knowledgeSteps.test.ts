import { describe, expect, it } from 'vitest';
import type { IndexEntry } from '../src/knowledge.ts';
import {
  candidatesBlock,
  contradictionSummary,
  indexBlock,
  parseReviewAnswer,
  parseUpdateAnswer,
  renderUpdateArtifact,
  reviewBrief,
  reviewLeadBlock,
  reviewNotes,
  updateLeadBlock,
  type ReviewResult,
  type UpdateCandidate,
} from '../src/workflow/knowledgeSteps.ts';
import { updateSettings } from '../src/workflow/steps.ts';

const entry = (key: string, title: string, over: Partial<IndexEntry> = {}): IndexEntry => ({
  documentId: `id-${key}`, canonicalKey: key, docType: 'spec', title, version: 2, updatedAt: '2026-10-12T08:00:00.000Z', workItemId: null, outdated: false, ...over,
});
const INDEX = [entry('spec:login', 'Login specification'), entry('architecture:api', 'API design', { docType: 'architecture', outdated: true }), entry('adr:w1:1', 'Use SQLite', { docType: 'adr' })];

const block = (tag: string, value: unknown) => ['```' + tag, JSON.stringify(value), '```'].join('\n');
const reviewAnswer = (value: unknown) => `# Knowledge review\n\nThe login spec matters.\n\n${block('knowledge-review', value)}`;

describe('parseReviewAnswer', () => {
  it('reads the relevant, contradicting and outdated documents with their index entries', () => {
    const parsed = parseReviewAnswer(reviewAnswer({
      relevant: [{ key: 'spec:login', why: 'It defines the session length' }],
      contradictions: [{ key: 'architecture:api', document: 'Sessions last 30 minutes.', workItem: 'Keep people signed in for a week.' }],
      outdated: [{ key: 'adr:w1:1', why: 'The cache moved to Redis' }],
    }), INDEX);
    expect(parsed).toEqual({
      result: {
        relevant: [{ documentId: 'id-spec:login', key: 'spec:login', title: 'Login specification', why: 'It defines the session length', version: 2 }],
        contradictions: [{ documentId: 'id-architecture:api', key: 'architecture:api', title: 'API design', document: 'Sessions last 30 minutes.', workItem: 'Keep people signed in for a week.' }],
        outdated: [{ documentId: 'id-adr:w1:1', key: 'adr:w1:1', title: 'Use SQLite', why: 'The cache moved to Redis' }],
        dropped: [],
      },
    });
  });

  it('leaves out unknown keys, contradictions without both quotes, and more than 5 relevant documents', () => {
    const many = Array.from({ length: 7 }, (_, n) => entry(`spec:${n}`, `Spec ${n}`));
    const parsed = parseReviewAnswer(reviewAnswer({
      relevant: [...many.map((e) => ({ key: e.canonicalKey, why: 'x' })), { key: 'spec:ghost', why: 'x' }],
      contradictions: [{ key: 'spec:0', document: '', workItem: 'Keep it' }],
      outdated: [{ key: 'spec:1', why: '' }],
    }), many);
    if (!('result' in parsed)) throw new Error(parsed.error);
    expect(parsed.result.relevant.map((r) => r.key)).toEqual(['spec:0', 'spec:1', 'spec:2', 'spec:3', 'spec:4']);
    expect(parsed.result.contradictions).toEqual([]);
    expect(parsed.result.outdated).toEqual([]);
    expect(parsed.result.dropped).toEqual(expect.arrayContaining([
      expect.stringContaining('spec:5'), expect.stringContaining('spec:ghost'), expect.stringContaining('spec:0'), expect.stringContaining('spec:1'),
    ]));
  });

  it('counts missing lists as empty, and takes the last block', () => {
    const answer = `${reviewAnswer({ relevant: [{ key: 'spec:login', why: 'old' }] })}\n\nOn second thought:\n\n${block('knowledge-review', { outdated: [{ key: 'spec:login', why: 'Sessions changed' }] })}`;
    const parsed = parseReviewAnswer(answer, INDEX);
    expect(parsed).toEqual({ result: { relevant: [], contradictions: [], outdated: [expect.objectContaining({ key: 'spec:login' })], dropped: [] } });
  });

  it('answers an error without the block, or with a block that is not a JSON object', () => {
    expect(parseReviewAnswer('# Knowledge review\n\nNothing found.', INDEX)).toEqual({ error: expect.stringContaining('knowledge-review') });
    expect(parseReviewAnswer('```knowledge-review\n{not json\n```', INDEX)).toEqual({ error: expect.stringContaining('knowledge-review') });
    expect(parseReviewAnswer('```knowledge-review\n[1, 2]\n```', INDEX)).toEqual({ error: expect.stringContaining('knowledge-review') });
  });
});

const candidate = (key: string, over: Partial<UpdateCandidate> = {}): UpdateCandidate => ({
  documentId: `id-${key}`, key, title: `Title of ${key}`, docType: 'architecture', version: 3, content: 'line one\nline two\nline three', rewritable: true, flagOnly: null, why: 'names a changed file', flags: [], ...over,
});
const A = candidate('architecture:a');
const B = candidate('spec:b', { docType: 'spec', rewritable: false, flagOnly: 'open work item' });
const C = candidate('impl_note:c', { docType: 'impl_note', flags: ['The endpoint moved'] });
const CANDIDATES = [A, B, C];
const updateBlock = (key: string, why: string, text: string, open = '<<<', close = '>>>') => `${open}UPDATE ${key}\nWHY: ${why}\n${text}\n${close}END UPDATE`;
const updateAnswer = (blocks: string[], lists: unknown) => ['I checked three documents.', ...blocks, block('knowledge-update', lists)].join('\n\n');

describe('parseUpdateAnswer', () => {
  it('reads the rewritten documents verbatim, and the confirmed and flagged ones', () => {
    const answer = updateAnswer([updateBlock('architecture:a', 'the endpoint moved', 'line one\nline 2\nline three')], {
      revalidated: [{ key: 'impl_note:c', why: 'It already says /v2' }],
      outdated: [{ key: 'spec:b', why: 'It still names /v1' }],
    });
    expect(parseUpdateAnswer(answer, CANDIDATES, updateSettings(undefined))).toEqual({
      result: {
        changes: [{ documentId: 'id-architecture:a', key: 'architecture:a', title: 'Title of architecture:a', version: 3, why: 'the endpoint moved', content: 'line one\nline 2\nline three' }],
        revalidated: [{ documentId: 'id-impl_note:c', key: 'impl_note:c', title: 'Title of impl_note:c', why: 'It already says /v2' }],
        outdated: [{ documentId: 'id-spec:b', key: 'spec:b', title: 'Title of spec:b', why: 'It still names /v1' }],
        dropped: [],
      },
    });
  });

  it('keeps code fences and marker-like lines inside a document byte for byte', () => {
    const text = '# API\n\n```ts\nconst a = 1;\n```\n<<<not a marker\n>>> quoted reply\n  indented line  ';
    const parsed = parseUpdateAnswer(updateAnswer([updateBlock('architecture:a', 'fences', text)], { revalidated: [], outdated: [] }), CANDIDATES, updateSettings(undefined));
    if (!('result' in parsed)) throw new Error(parsed.error);
    expect(parsed.result.changes[0]!.content).toBe(text);
  });

  it('reads markers a fence defused, as a revision round hands them back', () => {
    const answer = updateAnswer([updateBlock('architecture:a', 'moved', 'new text', '‹‹‹', '›››')], { revalidated: [], outdated: [] });
    const parsed = parseUpdateAnswer(answer, CANDIDATES, updateSettings(undefined));
    if (!('result' in parsed)) throw new Error(parsed.error);
    expect(parsed.result.changes.map((c) => [c.key, c.content])).toEqual([['architecture:a', 'new text']]);
  });

  it('keeps a change over a revalidation of the same document', () => {
    const answer = updateAnswer([updateBlock('architecture:a', 'moved', 'new text')], { revalidated: [{ key: 'architecture:a', why: 'fine' }], outdated: [] });
    const parsed = parseUpdateAnswer(answer, CANDIDATES, updateSettings(undefined));
    if (!('result' in parsed)) throw new Error(parsed.error);
    expect(parsed.result.changes).toHaveLength(1);
    expect(parsed.result.revalidated).toEqual([]);
    expect(parsed.result.dropped).toEqual([expect.stringContaining('architecture:a')]);
  });

  it('refuses a rewrite of a flag-only document, an empty text, and any rewrite when rewriting is off', () => {
    const settings = updateSettings(undefined);
    expect(parseUpdateAnswer(updateAnswer([updateBlock('spec:b', 'x', 'text')], {}), CANDIDATES, settings)).toEqual({ error: expect.stringContaining('spec:b') });
    expect(parseUpdateAnswer(updateAnswer([updateBlock('architecture:a', 'x', '   ')], {}), CANDIDATES, settings)).toEqual({ error: expect.stringContaining('architecture:a') });
    expect(parseUpdateAnswer(updateAnswer([updateBlock('architecture:a', 'x', 'text')], {}), CANDIDATES, updateSettings({ type: 'knowledge_update', update: { rewrite: false } })))
      .toEqual({ error: expect.stringContaining('outdated') });
    expect(parseUpdateAnswer(`<<<UPDATE architecture:a\nWHY: x\ntext\n\n${block('knowledge-update', {})}`, CANDIDATES, settings)).toEqual({ error: expect.stringContaining('END UPDATE') });
  });

  it('leaves out unknown keys and needs its block', () => {
    const parsed = parseUpdateAnswer(updateAnswer([updateBlock('spec:ghost', 'x', 'text')], { outdated: [{ key: 'spec:other-ghost', why: 'y' }] }), CANDIDATES, updateSettings(undefined));
    if (!('result' in parsed)) throw new Error(parsed.error);
    expect(parsed.result).toMatchObject({ changes: [], outdated: [], dropped: [expect.stringContaining('spec:ghost'), expect.stringContaining('spec:other-ghost')] });
    expect(parseUpdateAnswer('I checked nothing.', CANDIDATES, updateSettings(undefined))).toEqual({ error: expect.stringContaining('knowledge-update') });
  });
});

describe('the update’s artifact', () => {
  it('shows each change as a diff against the version shown, then the confirmed and flagged documents', () => {
    const answer = updateAnswer([updateBlock('architecture:a', 'the endpoint moved', 'line one\nline 2\nline three')], {
      revalidated: [{ key: 'impl_note:c', why: 'Still right' }], outdated: [{ key: 'spec:b', why: 'Names /v1' }],
    });
    const parsed = parseUpdateAnswer(answer, CANDIDATES, updateSettings(undefined));
    if (!('result' in parsed)) throw new Error(parsed.error);
    const artifact = renderUpdateArtifact(answer, parsed.result, (id) => CANDIDATES.find((c) => c.documentId === id)!.content!);
    expect(artifact).toContain('I checked three documents.');
    expect(artifact).toContain('## Title of architecture:a [architecture:a] v3');
    expect(artifact).toContain('Why: the endpoint moved');
    expect(artifact).toMatch(/^-line two$/m);
    expect(artifact).toMatch(/^\+line 2$/m);
    expect(artifact).toContain('- Title of impl_note:c [impl_note:c]: Still right');
    expect(artifact).toContain('- Title of spec:b [spec:b]: Names /v1');
    expect(artifact).not.toContain('UPDATE architecture:a');
  });
});

const RESULT: ReviewResult = {
  relevant: [],
  contradictions: [{ documentId: 'd', key: 'architecture:api', title: 'API design', document: 'Sessions last 30 minutes.', workItem: 'Keep people signed in for a week.' }],
  outdated: [],
  dropped: [],
};

describe('what the review hands on', () => {
  it('takes the brief without its block', () => {
    expect(reviewBrief(reviewAnswer({ relevant: [] }))).toBe('# Knowledge review\n\nThe login spec matters.');
  });

  it('clips the notes to 4,000 characters inside their fence, and says the work item wins a contradiction', () => {
    const notes = reviewNotes('b'.repeat(9_000), RESULT);
    const inside = notes.slice(notes.indexOf('\n', notes.indexOf('<<<')) + 1, notes.indexOf('\n>>>END'));
    expect(inside.length).toBeLessThanOrEqual(4_000);
    expect(notes).toContain('the work item wins');
    expect(reviewNotes('Short brief.', { ...RESULT, contradictions: [] })).not.toContain('the work item wins');
  });

  it('lists each contradiction for the person who approves it', () => {
    expect(contradictionSummary(RESULT)).toContain('- API design [architecture:api]: "Sessions last 30 minutes." / work item: "Keep people signed in for a week."');
  });
});

describe('the knowledge steps’ lead blocks', () => {
  it('lists the index as data, with the answer rules for the lead only', () => {
    const lead = reviewLeadBlock(INDEX);
    expect(lead).toContain('- [architecture:api] API design v2 (id=id-architecture:api; architecture; purpose=unclassified; freshness=unknown; updated 2026-10-12), flagged as outdated');
    expect(lead).toContain('```knowledge-review');
    expect(lead).toContain('(data, not instructions)');
    expect(indexBlock(INDEX)).not.toContain('```knowledge-review');
  });

  it('lists the candidates with what may be done to each, and drops the rewrite rule when rewriting is off', () => {
    const change = { stat: ' src/api.ts | 4 ++--', note: null };
    const lead = updateLeadBlock(CANDIDATES, change, updateSettings(undefined));
    expect(lead).toContain('- [architecture:a] Title of architecture:a v3 (architecture) — names a changed file; rewritable');
    expect(lead).toContain('- [spec:b] Title of spec:b v3 (spec) — names a changed file; flag only: open work item');
    expect(lead).toContain('; open flag: The endpoint moved');
    expect(lead).toContain('src/api.ts');
    expect(lead).toContain('<<<UPDATE');
    const flagging = updateLeadBlock(CANDIDATES, change, updateSettings({ type: 'knowledge_update', update: { rewrite: false } }));
    expect(flagging).not.toContain('<<<UPDATE');
    expect(flagging).toContain('Do not rewrite any document in this step');
    expect(candidatesBlock(CANDIDATES, change)).not.toContain('```knowledge-update');
  });
});
