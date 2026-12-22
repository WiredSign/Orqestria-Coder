import { describe, expect, it, vi } from 'vitest';
import { BaseChecks, sameFailure } from '../src/baseCheck.ts';

const folders = { task: '/w/tasks/abc', base: '/w/p/_base-check-1' };

describe('sameFailure', () => {
  it('reads the same failure from another folder and with other timings as the base’s', () => {
    const task = 'FAILED tests/test_totals.py::test_vat - assert 27 == 26\n/w/tasks/abc/src/totals.py:12: AssertionError\n1 failed in 0.84s';
    const base = 'FAILED tests/test_totals.py::test_vat - assert 27 == 26\n/w/p/_base-check-1/src/totals.py:12: AssertionError\n1 failed in 1.02s';
    expect(sameFailure(task, base, folders)).toBe(true);
  });

  it('keeps a failure the base does not have as the task’s', () => {
    const base = '--- FAIL: TestInvoice (0.00s)';
    expect(sameFailure(`${base}\n--- FAIL: TestRefund (0.00s)`, base, folders)).toBe(false);
  });

  it('a base run that fails is asked again next time and leaves no unhandled rejection', async () => {
    const checks = new BaseChecks({ worktreeRoot: '/nonexistent', home: '/nonexistent', timeoutMs: 1000, runProgram: (async () => { throw new Error('unused'); }) as never });
    const run = vi.spyOn(checks as unknown as { run(): Promise<unknown> }, 'run').mockRejectedValue(new Error('ENOTEMPTY: directory not empty'));
    const input = { projectId: 'p', repoPath: '/nonexistent', baseSha: 'abc', argv: ['npm', 'test'], taskDir: '/t', output: 'FAIL x' };
    await expect(checks.compare(input)).resolves.toBeNull();
    await expect(checks.compare(input)).resolves.toBeNull();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('proves nothing from a failure with no output', () => {
    expect(sameFailure('\n', '\n', folders)).toBe(false);
  });
});
