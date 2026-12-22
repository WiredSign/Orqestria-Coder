import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gradeFixture, loadGoldenTasks, type GoldenTask } from '../../../scripts/goldenTasks.ts';
import { scratchDir } from './helpers.ts';

const GOLDEN = resolve(import.meta.dirname, '../../../bench/golden');
const tasks = loadGoldenTasks(GOLDEN);
/** The programs a grader calls (machine text, its own commands); a task whose program is missing is skipped by name, never counted as a pass. */
const PROGRAMS = ['php', 'sqlite3', 'python3', 'docker', 'curl', 'node'];
const present = (program: string) => {
  try { execFileSync(program === 'docker' ? 'docker' : 'sh', program === 'docker' ? ['info'] : ['-c', `command -v ${program}`], { stdio: 'ignore', timeout: 20_000 }); return true; } catch { return false; }
};
const missing = new Map(PROGRAMS.map((program) => [program, !present(program)]));
const missingFor = (task: GoldenTask) => PROGRAMS.filter((program) => missing.get(program) && new RegExp(`\\b${program}\\b`).test(readFileSync(task.grade, 'utf8'))); // keyword-ok: program names in the grader's own shell commands
const runnable = tasks.filter((task) => missingFor(task).length === 0);

/** A fresh copy of the fixture as its own Git repository, the way the bench hands it to a project. */
function copy(task: GoldenTask, withSolution: boolean): string {
  const dir = join(scratchDir(), task.id);
  mkdirSync(dir, { recursive: true });
  cpSync(task.fixture, dir, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-q', '-b', 'main'); git('add', '-A'); git('-c', 'user.name=bench', '-c', 'user.email=bench@localhost', 'commit', '-qm', 'fixture');
  if (withSolution) git('apply', '--whitespace=nowarn', join(GOLDEN, task.id, 'solution.patch'));
  return dir;
}

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

describe('golden tasks', () => {
  it('every golden task loads and has a grader', () => {
    expect(tasks.map((task) => task.id)).toEqual(['g01', 'g02', 'g03', 'g04', 'g05', 'g06', 'g07', 'g08', 'g09', 'g10', 'g11', 'g12', 'g13', 'g14']);
    expect(new Set(tasks.map((task) => task.field)).size).toBe(14);
    // g11–g14 span two roles each and say the parts can go to different teammates (the one-thread measurement).
    for (const task of tasks.filter((task) => ['g11', 'g12', 'g13', 'g14'].includes(task.id))) expect(task.description).toContain('different teammates');
    for (const task of tasks) {
      expect(task.acceptance.length).toBeGreaterThan(0);
      expect(statSync(task.grade).isFile()).toBe(true);
      expect(statSync(join(GOLDEN, task.id, 'solution.patch')).isFile()).toBe(true);
      expect(task.timeoutMin).toBeGreaterThan(0);
    }
    // The fixture's own tests, where Orqestria would not find them by itself; never the grader.
    expect(tasks.find((task) => task.id === 'g05')?.testCommand).toEqual(['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-t', '.']);
  });

  it('refuses a duplicate id', () => {
    const dir = scratchDir();
    for (const id of ['a', 'b']) cpSync(join(GOLDEN, 'g04'), join(dir, id), { recursive: true });
    expect(() => loadGoldenTasks(dir)).toThrow(/g04/);
  });

  it('the grader is not inside the fixture', () => {
    for (const task of tasks) {
      const lines = readFileSync(task.grade, 'utf8').split('\n').map((line) => line.trim()).filter((line) => line.length >= 24);
      for (const file of files(task.fixture)) {
        expect(file.endsWith('grade.sh'), file).toBe(false);
        const text = readFileSync(file, 'utf8');
        for (const line of lines) expect(text.includes(line), `${file} quotes ${task.id}/grade.sh: ${line}`).toBe(false);
      }
    }
  });

  it.each(tasks.map((task) => [task.id, task] as const))('every grader fails on its untouched fixture (%s)', async (id, task) => {
    if (!runnable.includes(task)) { console.warn(`golden ${id}: skipped, missing ${missingFor(task).join(', ')}`); return; }
    const result = await gradeFixture(task, copy(task, false));
    expect(result.pass, result.output).toBe(false);
  }, 300_000);

  it.each(tasks.map((task) => [task.id, task] as const))('every grader passes on its reference solution (%s)', async (id, task) => {
    if (!runnable.includes(task)) { console.warn(`golden ${id}: skipped, missing ${missingFor(task).join(', ')}`); return; }
    const result = await gradeFixture(task, copy(task, true));
    expect(result.pass, result.output).toBe(true);
  }, 300_000);
});
