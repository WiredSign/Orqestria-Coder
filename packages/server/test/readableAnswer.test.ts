import { describe, expect, it } from 'vitest';
import { readableAnswer } from '../src/workflow/reviews.ts';
import { reuseDecisionMode } from '../src/workflow/reuse.ts';

describe('readableAnswer', () => {
  it('shows the prose of an answer that is a JSON object, not its braces', () => {
    const answer = JSON.stringify({
      mode: 'extend',
      reason: 'The existing routes and navigation can be extended with the ordering flow.',
      candidates: [{ id: 'c1', action: 'extend', reason: 'The customer contact page already lists the orders.' }],
      limitations: 'Only the first two hundred files were read.',
    }, null, 2);
    const text = readableAnswer(answer);
    expect(text).not.toContain('{');
    expect(text).not.toContain('"');
    expect(text).toContain('The existing routes and navigation can be extended with the ordering flow.');
    expect(text).toContain('- The customer contact page already lists the orders.');
    expect(text).toContain('Only the first two hundred files were read.');
  });

  it('reads a fenced JSON answer from a different field the same way', () => {
    const text = readableAnswer('```json\n{"verdict":"ok","summary":"The survey questions cover every consent case.","notes":["Question four repeats question two."]}\n```');
    expect(text).toBe('The survey questions cover every consent case.\n\n- Question four repeats question two.');
  });

  it('renders a named internal classification as prose', () => {
    const answer = '```orqestria-roadmap-classification\n' + JSON.stringify({
      kind: 'new', title: 'Community library service', parentId: null,
      description: 'Readers can borrow and return books from the shared collection.',
      acceptance: ['A book can have only one active loan at a time.'],
    }) + '\n```';
    expect(readableAnswer(answer)).toBe('Community library service\n\nReaders can borrow and return books from the shared collection.\n\n- A book can have only one active loan at a time.');
  });

  it('keeps the human report while removing decision and test protocol blocks', () => {
    const report = 'The consent survey is ready.\n\nThe export retains accented characters.';
    const answer = report + '\n\n```orqestria-decisions\n[{"questionId":"storage","choice":"Local files"}]\n```'
      + '\n\n```orqestria-checks\n[{"kind":"command","argv":["npm","test"]}]\n```\n<!-- GOAL_COMPLETE -->';
    expect(readableAnswer(answer)).toBe(report);
  });

  it('leaves prose answers, and prose around a code block, as they are', () => {
    expect(readableAnswer('Done: the migration adds the orders table.')).toBe('Done: the migration adds the orders table.');
    const mixed = 'Config used:\n```json\n{"port": 8080}\n```';
    expect(readableAnswer(mixed)).toBe(mixed);
  });
});

describe('reuseDecisionMode', () => {
  it('reads the decision a lead made about existing code', () => {
    expect(reuseDecisionMode('```json\n{"mode":"extend","reason":"The booking calendar already stores the slots.","candidates":[]}\n```')).toBe('extend');
    expect(reuseDecisionMode('{"mode":"new","reason":"No invoice model exists in the repository yet.","candidates":[]}')).toBe('new');
  });

  it('is empty for prose and for other JSON with a mode', () => {
    expect(reuseDecisionMode('Done: the survey page is translated.')).toBeNull();
    expect(reuseDecisionMode('{"mode":"dark","theme":"night"}')).toBeNull();
  });
});
