/**
 * The card of a run stopped on failing tests names what fails, read from the check's own output, and how often the
 * work was sent back over all its runs (2026-12-14: "1 fix round" after 22 tries, and the protection's refusals shown
 * as if they were the cause).
 */
import { describe, expect, it } from 'vitest';
import { blockReason, checkOutput, failingLines } from '../src/blockReasons.ts';
import { sameFailure } from '../src/baseCheck.ts';

describe('failingLines', () => {
  it('takes the failing lines of a typecheck', () => {
    const out = '> typecheck\n> tsc --noEmit\nsrc/chat/rounds.ts(3,10): error TS2305: Module "../finance/toolProvenance.ts" has no exported member \'recordFinanceRoundSources\'.\n\nnpm ERR! code 2';
    expect(failingLines(out)).toEqual([`src/chat/rounds.ts(3,10): error TS2305: Module "../finance/toolProvenance.ts" has no exported member 'recordFinanceRoundSources'.`]);
  });

  it('takes the failing tests of a Python suite and of a vitest run, at most three, without colour codes', () => {
    const pytest = 'collected 12 items\n\ntests/test_ledger.py ..F.\n\nFAILED tests/test_ledger.py::test_totals_row - AssertionError: assert 10 == 12\n1 failed, 11 passed';
    expect(failingLines(pytest)).toEqual(['FAILED tests/test_ledger.py::test_totals_row - AssertionError: assert 10 == 12']);
    const vitest = ' \u001b[31m×\u001b[39m blocks LaunchServices 12ms\n × binds 0.0.0.0 4ms\n × third 1ms\n × fourth 1ms\n ✓ passes 2ms';
    expect(failingLines(vitest)).toEqual(['× blocks LaunchServices 12ms', '× binds 0.0.0.0 4ms', '× third 1ms']);
  });

  it('takes the last line of an output that marks no failure, and nothing from an empty one', () => {
    expect(failingLines('starting\nChromium: Permission denied (1100)\n')).toEqual(['Chromium: Permission denied (1100)']);
    expect(failingLines('  \n')).toEqual([]);
  });
});

describe('the reason of a run stopped on failing tests', () => {
  it('names the tries over all runs and what fails before what the protection refused', () => {
    const text = blockReason({ code: 'tests_rounds', rounds: 1, tries: 22, failing: ['× binds 0.0.0.0'], blocked: ['see ~/.ssh'] });
    expect(text).toContain('22');
    expect(text).not.toContain('after 1 fix round');
    expect(text.indexOf('binds 0.0.0.0')).toBeLessThan(text.indexOf('~/.ssh'));
  });
});

describe('a failure the base does not have', () => {
  // 2026-12-15: a lead waited a day for a test machine, taking the failing tests for the default branch's.
  it('is said to be the work\'s own, so nobody takes it for the default branch\'s', () => {
    expect(blockReason({ code: 'tests_rounds', rounds: 3, failing: ['× opens no URL'], ownFailure: true })).toContain('The default branch passes this check');
    expect(blockReason({ code: 'tests_rounds', rounds: 3, failing: ['× opens no URL'] })).not.toContain('default branch');
  });
});

describe('the output of the last command in a check report', () => {
  it('is what follows the last header, after a typecheck that ran first', () => {
    const report = 'remark\n\n$ npm run typecheck\nexit 0 in 4306 ms\n\nall typed\n\n$ npm run test\nexit 1 in 185904 ms\n\n FAIL test/a.test.ts > binds\nnpm error code 1';
    expect(checkOutput(report)).toBe(' FAIL test/a.test.ts > binds\nnpm error code 1');
    expect(failingLines(checkOutput(report))).toEqual(['FAIL test/a.test.ts > binds']);
  });
});

describe('sameFailure', () => {
  it('weighs the failing lines, not the noise around them (temporary folders, warnings)', () => {
    const task = ' FAIL test/sandbox.test.ts > binds 0.0.0.0\nError: connect ECONNREFUSED 192.168.1.115:56898\n/tmp/agent-temp/run-aSxKan/build: replacing existing signature';
    const base = ' FAIL test/sandbox.test.ts > binds 0.0.0.0\nError: connect ECONNREFUSED 192.168.1.115:61022\n/tmp/agent-temp/run-Qw7pLm/build: replacing existing signature';
    expect(sameFailure(task, base, { task: '/w/task', base: '/w/base' })).toBe(true);
    expect(sameFailure(' FAIL test/other.test.ts > totals', base, { task: '/w/task', base: '/w/base' })).toBe(false);
    // Colour codes differ by terminal, not by failure.
    expect(sameFailure('\u001b[41m FAIL \u001b[49m test/sandbox.test.ts > binds', '\u001b[41m FAIL \u001b[49m test/sandbox.test.ts > binds', { task: '/w/task', base: '/w/base' })).toBe(true);
  });
});

