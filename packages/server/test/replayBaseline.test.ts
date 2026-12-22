/**
 * The harness replay of the coffee runs (scripts/replayBaseline.ts) still runs, and the metrics say
 * what the spine's parts did with run 0's two shapes of trouble and with the finish runs 6 and 7
 * reached: the completion gate, the merge's tests and a merge the person finished from the board.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, scratchDir } from './helpers.ts';

const SCRIPTS = join(import.meta.dirname, '..', '..', '..', 'scripts');
const node = (...args: string[]) => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], { encoding: 'utf8' });
let dir: string | undefined;
afterEach(() => { if (dir) cleanup(dir); dir = undefined; });

describe('the harness replay', () => {
  it('ends the stuck loop at the person without a restart and settles the decided question from the record', () => {
    dir = scratchDir();
    const out = node(join(SCRIPTS, 'replayBaseline.ts'), dir);
    expect(out).toContain('Stuck loop: awaiting_unblock');
    expect(out).toContain('Decided question: done');
    // Today's loop (2026-11-03): a closer the description names but no seat held; seated at start, no hand-off.
    expect(out).toContain('Named closer: done');
    const closer = node(join(SCRIPTS, 'runMetrics.ts'), join(dir, 'home'), 'Named closer');
    expect(closer).toContain('| Owner hand-offs | 0 |');
    // A Dynamic item (the hub's default) has no stall-skipped restart; the recovery ladder lets one repair through, then the
    // second way of the same class on the same cause is the person's (recovery autonomy design §5).
    const stuck = node(join(SCRIPTS, 'runMetrics.ts'), join(dir, 'home'), 'Stuck loop');
    expect(stuck).toContain('| Restarts skipped (stalled) | 0 |');
    expect(stuck).toContain('| Ways forward chosen | 1 (0 assumed) |');
    expect(stuck).toContain('| Owner hand-offs | 1 |');
    const decided = node(join(SCRIPTS, 'runMetrics.ts'), join(dir, 'home'), 'Decided question');
    expect(decided).toContain('| Ways forward chosen | 0 (0 assumed) |');
    expect(decided).toContain('| Decisions recorded | 1 |');
    expect(decided).toContain('| Acceptance criteria proven | 6 of 6 (100%) |');
    // A seat that asks for changes with only a note once, then approves (a required Dynamic reviewer must approve, 0.5.1517);
    // the merge's tests find the build output the worktree's tests ran with (without it: tests_failed, the task failed).
    // Then the worktree's cleanup moves the ignored build output to the preserved files and the task is done.
    expect(out).toContain('Finish line: done');
    const finish = node(join(SCRIPTS, 'runMetrics.ts'), join(dir, 'home'), 'Finish line');
    expect(finish).toContain('| Work items merged | 1 |');
    expect(finish).toContain('| Merged items with green tests | 1 of 1 (100%) |');
    expect(finish).toContain('| Acceptance criteria proven | 6 of 6 (100%) |');
    // The task's own merge meets the person's unsaved work; the person merges from the board and the task leaves failed as merged
    // (without that: failed, 0 merged). Its cleanup releases the recovery branch the failed merge kept, whose merge holds nothing main lacks.
    expect(out).toContain('Board merge: done; the task merge had failed, the person merged from the board');
    const board = node(join(SCRIPTS, 'runMetrics.ts'), join(dir, 'home'), 'Board merge');
    expect(board).toContain('| Work items merged | 1 |');
    expect(board).toContain('| Merged items with green tests | 1 of 1 (100%) |');
  }, 240_000);
});
