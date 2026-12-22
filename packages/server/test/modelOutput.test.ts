/** A model's block that only runs long is shortened to fit; anything else wrong with it still fails (owner, 2026-11-06). */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { parseModelOutput } from '../src/workflow/modelOutput.ts';

const schema = z.object({ title: z.string().min(3).max(10), items: z.array(z.object({ note: z.string().max(5) })).max(2), mode: z.enum(['a', 'b']) });

describe('parseModelOutput', () => {
  it('shortens over-long text at its limit and keeps the rest', () => {
    const parsed = parseModelOutput(schema, { title: 'A very long title indeed', items: [{ note: 'abcdefgh' }], mode: 'a' });
    expect(parsed.success && parsed.data).toEqual({ title: 'A very lo…', items: [{ note: 'abcd…' }], mode: 'a' });
  });

  it('still refuses what shortening cannot fix', () => {
    expect(parseModelOutput(schema, { title: 'A very long title indeed', items: [], mode: 'c' }).success).toBe(false);
    expect(parseModelOutput(schema, { title: 'ok', items: [], mode: 'a' }).success).toBe(false);
    expect(parseModelOutput(schema, { title: 'fine', items: [{ note: 'a' }, { note: 'b' }, { note: 'c' }], mode: 'a' }).success).toBe(false);
  });
});
