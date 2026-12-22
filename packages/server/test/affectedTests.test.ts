import { describe, expect, it } from 'vitest';
import { AFFECTED_TESTS_FENCE, extractAffectedTests } from '../src/workflow/affectedTests.ts';

const fence = (value: unknown) => '```' + AFFECTED_TESTS_FENCE + '\n' + (typeof value === 'string' ? value : JSON.stringify(value)) + '\n```';

describe('the tests a developer names for its change', () => {
  it('reads the last block as an argument list with what it covers', () => {
    expect(extractAffectedTests(`Done.\n${fence({ argv: ['pytest', 'tests/test_invoice.py'], covers: 'Invoice totals' })}`))
      .toEqual({ argv: ['pytest', 'tests/test_invoice.py'], covers: 'Invoice totals' });
    expect(extractAffectedTests(`${fence({ argv: ['a'] })}\n${fence({ argv: ['go', 'test', './billing/...'] })}`)).toEqual({ argv: ['go', 'test', './billing/...'], covers: '' });
  });

  it('names nothing when the block is missing, broken or names no usable command', () => {
    expect(extractAffectedTests('No block here.')).toBeNull();
    expect(extractAffectedTests(fence('{"argv": ["npm", "test"'))).toBeNull();
    expect(extractAffectedTests(fence({ argv: [] }))).toBeNull();
    expect(extractAffectedTests(fence({ argv: 'npm test' }))).toBeNull();
    expect(extractAffectedTests(fence({ argv: ['npm', ''] }))).toBeNull();
    expect(extractAffectedTests(fence({ argv: Array.from({ length: 51 }, () => 'x') }))).toBeNull();
  });
});
