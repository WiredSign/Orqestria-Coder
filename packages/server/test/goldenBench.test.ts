import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultBenchDir, estimateBench, readRows, renderReport, runBench, type BenchOptions, type BenchRow } from '../../../scripts/goldenBench.ts';
import { defaultHome } from '../src/config.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRuntime, scratchDir } from './helpers.ts';

const ROOT = resolve(import.meta.dirname, '../../..');
const runtimes: Runtime[] = [];
afterEach(() => { for (const rt of runtimes.splice(0)) { try { rt.close(); } catch { /* closed by the bench */ } } });

const LEDGER_PATCH = 'diff --git a/ledger.csv b/ledger.csv\nnew file mode 100644\n--- /dev/null\n+++ b/ledger.csv\n@@ -0,0 +1 @@\n+entry,amount\n';
/** Two golden tasks of a field far from the real set: a ledger export whose hidden check wants ledger.csv. */
function goldenDir(grade = '#!/usr/bin/env bash\ngrep -q "entry" ledger.csv\n'): string {
  const dir = scratchDir();
  for (const id of ['ta', 'tb']) {
    mkdirSync(join(dir, id, 'fixture'), { recursive: true });
    writeFileSync(join(dir, id, 'fixture', 'README.md'), `# Ledger ${id}\n`);
    writeFileSync(join(dir, id, 'task.json'), JSON.stringify({ id, field: `ledger-${id}`, title: `Export the ledger (${id})`, description: 'Write the ledger as CSV.', acceptance: ['ledger.csv lists every entry'], timeoutMin: 5 }));
    writeFileSync(join(dir, id, 'grade.sh'), id === 'ta' ? grade : '#!/usr/bin/env bash\ngrep -q "entry" ledger.csv\n');
    writeFileSync(join(dir, id, 'solution.patch'), LEDGER_PATCH);
  }
  return dir;
}

const approve = JSON.stringify({ verdict: 'approved', summary: 'ledger.csv lists every entry', findings: [], verified: [1] });
const reject = JSON.stringify({ verdict: 'changes_requested', summary: 'No ledger', verified: [], findings: [{ severity: 'major', criterion: 1, location: 'ledger.csv', evidence: 'ledger.csv is missing', fix: 'Write ledger.csv' }] });
/** A scripted team: the lead writes ledger.csv when `fix` says so, and says it is done either way. */
const team = (fix: boolean): ScriptFn => (req) => {
  if (req.role === 'reviewer') return { answer: approve };
  if (fix && req.mode === 'workspace_write') writeFileSync(join(req.cwd, 'ledger.csv'), 'entry,amount\nrent,100\n');
  return { answer: 'The ledger export is done.' };
};

type Scripted = ScriptFn | 'crash' | 'hang' | 'stops';
function options(dir: string, golden: string, script: (task: string, variant: string) => Scripted, extra: Partial<BenchOptions> = {}, backends?: Map<string, ScriptedBackend>): BenchOptions {
  return {
    dir, goldenDir: golden, variants: ['before', 'after'], repeat: 1,
    runtime: (config, task, variant) => {
      const chosen = script(task.id, variant);
      if (chosen === 'crash') throw new Error('scripted crash while starting the runtime');
      const backend = new ScriptedBackend({ script: chosen === 'hang' ? () => new Promise(() => undefined)
        // A CLI that ends when its run is stopped, as the real ones do.
        : chosen === 'stops' ? (req) => new Promise((done) => { req.signal.addEventListener('abort', () => done({ answer: 'stopped' })); })
          : chosen });
      backends?.set(`${task.id}-${variant}`, backend);
      const fixtureDir = join(config.home, '..', `${task.id}-${variant}-fixture`);
      mkdirSync(fixtureDir, { recursive: true });
      const rt = makeRuntime(fixtureDir, config, { backend });
      runtimes.push(rt);
      return rt;
    },
    ...extra,
  };
}

describe('golden bench', () => {
  it('records pass and fail from the hidden grader, not from the run status', async () => {
    const dir = scratchDir();
    const rows = await runBench(options(dir, goldenDir(), (task) => team(task === 'ta'), { variants: ['before'] }));
    expect(rows.find((row) => row.task === 'ta')).toMatchObject({ outcome: 'pass', merged: true });
    // The run of tb ends without the fix; only the grader decides that it failed.
    expect(rows.find((row) => row.task === 'tb')).toMatchObject({ outcome: 'fail' });
    expect(rows.every((row) => row.executions > 0 && row.runId)).toBe(true);
    expect(readRows(dir)).toEqual(rows);
  }, 240_000);

  it('refuses a false-green task before any run', async () => {
    const dir = scratchDir();
    await expect(runBench(options(dir, goldenDir('#!/usr/bin/env bash\nexit 0\n'), () => team(true)))).rejects.toThrow(/ta.*untouched/);
    expect(existsSync(join(dir, 'homes'))).toBe(false);
  }, 240_000);

  it('grades a run only after chat has dealt with its block', async () => {
    const dir = scratchDir();
    const backends = new Map<string, ScriptedBackend>();
    // The reviewer never approves: the run blocks on its review rounds, and recovery takes the block.
    // The diagnosis takes its time, as a real CLI does: the bench must wait for it before it grades and closes.
    let answered = 0;
    const stuck: ScriptFn = async (req) => {
      if (req.phase === 'chat') { await new Promise((done) => setTimeout(done, 3_000)); answered++; return { answer: 'The export needs a person.' }; }
      return req.role === 'reviewer' ? { answer: reject } : { answer: 'Tried the export.' };
    };
    const rows = await runBench(options(dir, goldenDir(), () => stuck, { tasks: ['tb'] }, backends));
    const diagnosed = (variant: string) => backends.get(`tb-${variant}`)!.calls.filter((call) => call.phase === 'chat').length;
    expect(diagnosed('before')).toBeGreaterThan(0);
    expect(diagnosed('after')).toBeGreaterThan(0);
    expect(answered).toBe(diagnosed('before') + diagnosed('after'));
    expect(rows.map((row) => row.outcome)).toEqual(['fail', 'fail']);
  }, 240_000);

  it('a crashed run is a harness_error and the bench continues', async () => {
    const dir = scratchDir();
    const rows = await runBench(options(dir, goldenDir(), (task) => (task === 'ta' ? 'crash' : team(true)), { variants: ['after'] }));
    expect(rows.map((row) => [row.task, row.outcome])).toEqual([['ta', 'harness_error'], ['tb', 'pass']]);
    expect(rows[0]!.error).toMatch(/scripted crash/);
  }, 240_000);

  it.each(['hang', 'stops'] as const)('a run past its time limit is a timeout, counts at its limit, and the bench continues (%s)', async (kind) => {
    const dir = scratchDir();
    const rows = await runBench(options(dir, goldenDir(), (task) => (task === 'ta' ? kind : team(true)), { variants: ['before'], timeoutMs: (task) => (task.id === 'ta' ? 3_000 : 120_000) }));
    expect(rows.map((row) => [row.task, row.outcome])).toEqual([['ta', 'timeout'], ['tb', 'pass']]);
    expect(rows[0]!.wallMs).toBe(3_000);
    expect(rows[0]!.error).toMatch(/time limit/);
  }, 240_000);

  it('report lists flips, and a timeout is a flip against a pass', () => {
    const row = (task: string, variant: BenchRow['variant'], outcome: BenchRow['outcome']): BenchRow => ({ task, variant, repeat: 1, outcome, merged: outcome === 'pass', wallMs: 60_000,
      executions: 3, tokens: 0, costUsd: null, personQuestions: 0, blockCodes: [], runId: 'r', home: `/h/${task}-${variant}` });
    const report = renderReport([row('ta', 'before', 'pass'), row('ta', 'after', 'fail'), row('tb', 'before', 'pass'), row('tb', 'after', 'pass'),
      row('tc', 'before', 'pass'), row('tc', 'after', 'timeout'), row('td', 'before', 'harness_error'), row('td', 'after', 'pass')]);
    const flips = report.slice(report.indexOf('## Flips'));
    expect(flips).toMatch(/ta.*before: pass.*after: fail/);
    expect(flips).toMatch(/tc.*before: pass.*after: timeout/);
    expect(flips).not.toMatch(/\btb\b|\btd\b/);
    expect(report).toMatch(/partial/i);
  });

  it('writes the report of a run', async () => {
    const dir = scratchDir();
    const rows = await runBench(options(dir, goldenDir(), (task, variant) => team(task === 'tb' || variant === 'before')));
    expect(readFileSync(join(dir, 'report.md'), 'utf8')).toBe(renderReport(rows));
    expect(renderReport(rows)).toMatch(/ta.*before: pass.*after: fail/);
  }, 240_000);

  it('every run has its own home, and the default folder is outside the source tree', async () => {
    const dir = scratchDir();
    const rows: BenchRow[] = await runBench(options(dir, goldenDir(), () => team(true)));
    const homes = rows.map((row) => row.home);
    expect(new Set(homes).size).toBe(rows.length);
    for (const home of homes) {
      expect(home.startsWith(join(dir, 'homes'))).toBe(true);
      expect(resolve(home)).not.toBe(resolve(defaultHome()));
    }
    // Agents must not find the hidden graders by walking up from their worktree.
    expect(resolve(defaultBenchDir()).startsWith(ROOT)).toBe(false);
  }, 240_000);

  it('stops starting runs before the cost limit', async () => {
    const dir = scratchDir();
    // Every lead run reports $30: after the first run, a second would pass a $50 limit.
    const pricey: ScriptFn = (req) => {
      if (req.role === 'reviewer') return { answer: approve };
      if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, 'ledger.csv'), 'entry,amount\n');
      return { answer: 'Done.', usage: { costUsd: 30 } };
    };
    const rows = await runBench(options(dir, goldenDir(), () => pricey, { variants: ['before'], maxUsd: 50 }));
    expect(rows.map((row) => row.task)).toEqual(['ta']);
    expect(rows[0]!.costUsd).toBeGreaterThanOrEqual(30);
    expect(readFileSync(join(dir, 'report.md'), 'utf8')).toMatch(/cost limit of \$50.*1 run not started/);
  }, 240_000);

  it('estimate starts nothing', () => {
    const dir = join(scratchDir(), 'bench');
    const estimate = estimateBench({ dir, goldenDir: goldenDir(), variants: ['before', 'after'], repeat: 2, dbPath: join(scratchDir(), 'missing.db') });
    expect(estimate.runs).toBe(8);
    expect(estimate.perRunUsd).toBeNull();
    expect(existsSync(dir)).toBe(false);
  });
});
