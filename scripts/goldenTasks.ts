// The golden task set of the single-loop measurement (docs/superpowers/specs/2026-11-24-single-loop-core-design.hu.md).
// Each task is a small repository (fixture/), what the agents are told (task.json) and a hidden grader (grade.sh)
// that only the bench runs, on the project's main, after the run. The agents never see the grader.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface GoldenTask {
  id: string;
  field: string;
  title: string;
  description: string;
  acceptance: string[];
  /** Absolute path of the fixture repository's files. */
  fixture: string;
  /** Absolute path of the hidden grader. */
  grade: string;
  timeoutMin: number;
  /** The fixture's own test command, set as the project's (never the grader); without it Orqestria detects one. */
  testCommand?: string[];
}

const GRADE_LIMIT_MS = 5 * 60_000;
const OUTPUT_LIMIT = 20_000;

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === 'string' && entry.trim() !== '');
}

/** Every task directory under `dir`, sorted by id; a missing file, a malformed task.json or a repeated id throws. */
export function loadGoldenTasks(dir: string): GoldenTask[] {
  const root = resolve(dir);
  const tasks = readdirSync(root).filter((name) => statSync(join(root, name)).isDirectory()).sort().map((name): GoldenTask => {
    const base = join(root, name);
    for (const file of ['task.json', 'grade.sh', 'fixture']) {
      if (!existsSync(join(base, file))) throw new Error(`golden task ${name}: ${file} is missing`);
    }
    const raw = JSON.parse(readFileSync(join(base, 'task.json'), 'utf8')) as Record<string, unknown>;
    const { id, field, title, description, acceptance, timeoutMin, testCommand } = raw;
    if (typeof id !== 'string' || typeof field !== 'string' || typeof title !== 'string' || typeof description !== 'string'
      || !strings(acceptance) || typeof timeoutMin !== 'number' || !(timeoutMin > 0)) {
      throw new Error(`golden task ${name}: task.json needs id, field, title, description, acceptance and timeoutMin`);
    }
    if (testCommand !== undefined && !strings(testCommand)) throw new Error(`golden task ${name}: testCommand is a list of words`);
    return { id, field, title, description, acceptance, fixture: join(base, 'fixture'), grade: join(base, 'grade.sh'), timeoutMin, ...(testCommand ? { testCommand } : {}) };
  });
  const seen = new Set<string>();
  for (const task of tasks) {
    if (seen.has(task.id)) throw new Error(`golden task id ${task.id} appears twice`);
    seen.add(task.id);
  }
  return tasks;
}

/** Runs the task's hidden grader in `repoDir` within five minutes; only exit code 0 passes. */
export function gradeFixture(task: GoldenTask, repoDir: string): Promise<{ pass: boolean; output: string }> {
  return new Promise((done) => {
    let output = '';
    const child = spawn('bash', [task.grade], { cwd: repoDir, env: { ...process.env, GOLDEN_TASK: task.id }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const keep = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-OUTPUT_LIMIT); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    // The grader may start servers or containers of its own: the whole process group goes at the limit.
    const timer = setTimeout(() => { output += '\n[grader stopped at its five-minute limit]'; try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ } }, GRADE_LIMIT_MS);
    child.on('error', (error) => { clearTimeout(timer); done({ pass: false, output: `${output}\n${error.message}` }); });
    child.on('close', (code) => { clearTimeout(timer); done({ pass: code === 0, output }); });
  });
}
