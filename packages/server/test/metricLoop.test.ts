import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ExecutionRequest } from '../src/execution/backend.ts';
import { git } from '../src/git.ts';
import type { ChatTask } from '../src/chatTasks.ts';
import type { Runtime } from '../src/runtime.ts';
import { metricGoalSchema, readMetric, runMetricLoop, type MetricLoopIo, type MetricTry } from '../src/workflow/metricLoop.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

/** A fake loop whose measurements come from a script: each value is what the command prints next. */
function fakeIo(values: Array<number | null>, turns: Array<{ files: string[] }>, extra: Partial<MetricLoopIo> = {}) {
  const log = { kept: 0, discarded: 0, turns: 0, rows: [] as MetricTry[] };
  let turn = 0;
  const io: MetricLoopIo = {
    measure: async () => {
      if (!values.length) throw new Error('measured more often than scripted');
      const value = values.shift()!;
      return { value, tail: value === null ? 'boom' : String(value) };
    },
    turn: async () => { log.turns++; turn++; return { answer: `Idea: try ${turn}\nDone.` }; },
    changedFiles: async () => turns[turn - 1]?.files ?? [],
    keep: async () => { log.kept++; },
    discard: async () => { log.discarded++; },
    now: () => 0,
    executionsLeft: () => 100,
    onTry: (row) => { log.rows.push(row); },
    ...extra,
  };
  return { io, log };
}

const goal = (over: Partial<ReturnType<typeof metricGoalSchema.parse>> = {}) =>
  metricGoalSchema.parse({ command: ['node', 'bench.mjs'], direction: 'lower', judge: ['bench.mjs'], ...over });

describe('metric loop', () => {
  it('reads the number from machine output: the labelled line, else the last number printed', () => {
    expect(readMetric('warming up 3\nsize: 1,204.5 kB\n', 'size')).toBe(1204.5);
    expect(readMetric('a 1\nb 2\n42\n')).toBe(42);
    expect(readMetric('no numbers here')).toBeNull();
    expect(readMetric('time 12', 'size')).toBeNull();
  });

  it('keeps an improvement confirmed past the noise, reverts what is worse or touches the judge, and stops when tries stop helping', async () => {
    // Baseline 100/102/101 (spread 2). Try 1: 90, confirmed 91/89 → kept (best 90). Try 2: 95 → worse. Try 3 changes
    // the judge (never measured). Try 4: 89.5 → within the noise. Three in a row without a keep: stop.
    const { io, log } = fakeIo([100, 102, 101, 90, 91, 89, 95, 89.5], [
      { files: ['src/a.ts'] }, { files: ['src/a.ts'] }, { files: ['bench.mjs'] }, { files: ['src/b.ts'] },
    ]);
    const outcome = await runMetricLoop(io, goal());
    expect(outcome.baseline).toBe(101);
    expect(outcome.best).toBe(90);
    expect(log.rows.map((r) => r.status)).toEqual(['keep', 'discard', 'judge', 'discard']);
    expect(outcome.stop).toBe('no_progress');
    expect(log.kept).toBe(1);
    expect(log.discarded).toBe(3);
    expect(log.rows[0]!.idea).toBe('try 1');
  });

  it('measures the noise again at each kept value, so a big first gain does not hide the smaller ones after it', async () => {
    // A real run: 140 ms with a few ms of noise, then a sieve at 0.47 ms; 0.38 is a real gain at that scale.
    const { io, log } = fakeIo([140, 135, 146, 0.47, 0.46, 0.48, 0.38, 0.38, 0.39], [{ files: ['primes.mjs'] }, { files: ['primes.mjs'] }]);
    const outcome = await runMetricLoop(io, goal({ maxTries: 2 }));
    expect(log.rows.map((r) => r.status)).toEqual(['keep', 'keep']);
    expect(outcome.best).toBe(0.38);
  });

  it('does not start tries when the baseline cannot be measured', async () => {
    const { io, log } = fakeIo([100, null], []);
    const outcome = await runMetricLoop(io, goal());
    expect(outcome.stop).toBe('baseline_failed');
    expect(log.turns).toBe(0);
  });

  it('treats a crashed measurement as a discarded try and higher-is-better goals the other way round', async () => {
    const { io, log } = fakeIo([10, 10, 10, null, 12, 12, 12], [{ files: ['a'] }, { files: ['b'] }]);
    const outcome = await runMetricLoop(io, goal({ direction: 'higher', maxTries: 2 }));
    expect(log.rows.map((r) => r.status)).toEqual(['crash', 'keep']);
    expect(outcome.best).toBe(12);
    expect(outcome.stop).toBe('max_tries');
  });

  it('stops before a try when the time or the run allowance is spent', async () => {
    let clock = 0;
    const timed = fakeIo([5, 5, 5], [], { now: () => clock });
    clock = 0;
    const loop = runMetricLoop({ ...timed.io, now: () => (clock += 31 * 60_000) }, goal({ minutes: 30 }));
    expect((await loop).stop).toBe('time');
    const spent = fakeIo([5, 5, 5], [], { executionsLeft: () => 2 });
    expect((await runMetricLoop(spent.io, goal())).stop).toBe('allowance');
  });

  it('rejects goals without a command or with a direction it does not know', () => {
    expect(metricGoalSchema.safeParse({ command: [], direction: 'lower', judge: [] }).success).toBe(false);
    expect(metricGoalSchema.safeParse({ command: ['x'], direction: 'faster', judge: [] }).success).toBe(false);
  });
});

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    await rt.chat.idle();
    await rt.orchestrator.waitForIdle();
    rt.close();
  }
  if (dir) cleanup(dir);
  dir = undefined;
});

describe('metric loop in a run', () => {
  it.each(['small', 'dynamic'])('measures, keeps only real gains, leaves the judge untouched and reports the outcome to the reviewers (%s)', async (template) => {
    dir = scratchDir();
    const repoPath = await makeRepo(dir);
    writeFileSync(join(repoPath, 'cost.mjs'), 'export const cost = 100;\n');
    writeFileSync(join(repoPath, 'bench.mjs'), "import { cost } from './cost.mjs';\nconsole.log(`cost: ${cost}`);\n");
    await git(repoPath, ['add', '.']);
    await git(repoPath, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'seed']);

    const leadTurns: string[] = [];
    let goals = 0;
    const reviewerPrompts: string[] = [];
    const script = [
      (cwd: string) => writeFileSync(join(cwd, 'cost.mjs'), 'export const cost = 60;\n'),
      (cwd: string) => writeFileSync(join(cwd, 'cost.mjs'), 'export const cost = 80;\n'),
      (cwd: string) => writeFileSync(join(cwd, 'bench.mjs'), "console.log('cost: 0');\n"),
      (cwd: string) => writeFileSync(join(cwd, 'cost.mjs'), 'export const cost = 70;\n'),
      (cwd: string) => writeFileSync(join(cwd, 'cost.mjs'), 'export const cost = 65;\n'),
    ];
    const backend = new ScriptedBackend({
      script: (req: ExecutionRequest) => {
        if (req.role === 'lead' && req.mode === 'workspace_write') {
          leadTurns.push(req.prompt);
          if (req.goal) goals++;
          script[leadTurns.length - 1]?.(req.cwd);
          return { answer: `Idea: change ${leadTurns.length}\nDone.` };
        }
        if (req.role === 'reviewer') reviewerPrompts.push(req.prompt);
        return { answer: JSON.stringify({ verdict: 'approved', summary: 'Verified.', findings: [], verified: [1] }) };
      },
    });
    const rt = makeRuntime(dir, {}, { backend });
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath, name: 'MetricProject' }, 'test');
    // A project document the lead step lays into the worktree (.orqestria/knowledge) for the run: never part of the history.
    rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: 'project:overview', docType: 'architecture', title: 'Cost model', content: 'The cost is what bench.mjs prints.', provenance: { source: 'test' }, actor: 'test' });
    rt.agents.create({ name: 'Dev', role: 'Developer', provider: 'claude-code', roleKinds: ['developer'] }, 'test');
    rt.agents.create({ name: 'Rev', role: 'Code reviewer', provider: 'codex', roleKinds: ['reviewer'] }, 'test');
    const item = rt.workItems.create({
      projectId: project.id, type: 'task', template: rt.workflows.get(template).key,
      title: 'Lower the cost', description: 'Make cost.mjs cheaper.', acceptance: ['The cost printed by bench.mjs is lower than 100'],
      runPolicy: { metric: { command: ['node', 'bench.mjs'], label: 'cost', direction: 'lower', judge: ['bench.mjs'], maxTries: 5 } },
    }, 'user');

    await rt.orchestrator.start(item.id, 'user');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('completed');
    expect(leadTurns.length).toBe(4); // kept, worse, judge, worse → three in a row without a gain
    expect(goals).toBe(0); // each turn is one idea, never the CLI's own goal loop
    expect(leadTurns[0]).toContain('Baseline: 100');
    expect(leadTurns[1]).toContain('keep');
    const tries = rt.events.readAfter({ projectId: project.id }).filter((e) => e.type === 'run.metric_try').map((e) => (e.payload as { status: string }).status);
    expect(tries).toEqual(['keep', 'discard', 'judge', 'discard']);
    const done = rt.events.readAfter({ projectId: project.id }).find((e) => e.type === 'run.metric_loop_completed')!.payload as { baseline: number; best: number; stop: string };
    expect(done).toMatchObject({ baseline: 100, best: 60, stop: 'no_progress' });
    const keptSha = (await git(repoPath, ['log', '--all', '--format=%H', '--grep=Metric'])).stdout.trim();
    expect(keptSha.split('\n')).toHaveLength(1);
    expect((await git(repoPath, ['show', `${keptSha}:cost.mjs`])).stdout).toContain('cost = 60');
    expect((await git(repoPath, ['show', `${keptSha}:bench.mjs`])).stdout).toContain("from './cost.mjs'");
    const history = (await git(repoPath, ['log', '--all', '--name-only', '--format='])).stdout;
    expect(history).not.toContain('.orqestria/');
    expect(reviewerPrompts.some((p) => p.includes('100') && p.includes('60'))).toBe(true);
  });

  it('runs the task as an ordinary build when the baseline cannot be measured', async () => {
    dir = scratchDir();
    const repoPath = await makeRepo(dir);
    writeFileSync(join(repoPath, 'cost.mjs'), 'export const cost = 100;\n');
    await git(repoPath, ['add', '.']);
    await git(repoPath, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'seed']);
    let leadTurns = 0;
    const backend = new ScriptedBackend({
      script: (req: ExecutionRequest) => {
        if (req.role === 'lead' && req.mode === 'workspace_write') {
          leadTurns++;
          writeFileSync(join(req.cwd, 'cost.mjs'), 'export const cost = 50;\n');
          return { answer: 'Done.' };
        }
        return { answer: JSON.stringify({ verdict: 'approved', summary: 'Verified.', findings: [], verified: [1] }) };
      },
    });
    const rt = makeRuntime(dir, {}, { backend });
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath, name: 'MetricMissing' }, 'test');
    rt.agents.create({ name: 'Dev', role: 'Developer', provider: 'claude-code', roleKinds: ['developer'] }, 'test');
    rt.agents.create({ name: 'Rev', role: 'Code reviewer', provider: 'codex', roleKinds: ['reviewer'] }, 'test');
    const item = rt.workItems.create({
      projectId: project.id, type: 'task', template: rt.workflows.get('small').key,
      title: 'Lower the cost', description: 'Make cost.mjs cheaper.', acceptance: ['Cost is lower'],
      runPolicy: { metric: { command: ['node', 'missing-bench.mjs'], direction: 'lower', judge: [] } },
    }, 'user');
    await rt.orchestrator.start(item.id, 'user');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(leadTurns).toBe(1);
    const done = rt.events.readAfter({ projectId: project.id }).find((e) => e.type === 'run.metric_loop_completed')!.payload as { stop: string };
    expect(done.stop).toBe('baseline_failed');
  });
});

describe('metric goal from the Hub', () => {
  it('reaches the work item the planner makes for a request to push a number', async () => {
    dir = scratchDir();
    const fence = (name: string, value: unknown) => `\n\`\`\`${name}\n${JSON.stringify(value)}\n\`\`\``;
    const metric = { command: ['node', 'scripts/latency.mjs'], label: 'p95', direction: 'lower', judge: ['scripts/latency.mjs', 'fixtures/'] };
    const spec = { workflow: 'small', title: 'Lower the search p95 latency', description: 'Make /search faster.', acceptance: ['p95 below the baseline'],
      lead: { agent: 'Ana' }, reviewers: [{ agent: 'Ben' }], subtasks: [], askBeforeStart: false, askBeforeMerge: false, reason: '', metric };
    const backend = new ScriptedBackend({ script: async (req: ExecutionRequest) => req.prompt.includes('Now write the specification')
      ? { answer: `Plan.${fence('orqestria-task-spec', spec)}` }
      : { answer: `Understood.${fence('orqestria-task', { title: 'Lower the search p95 latency', summary: '', consult: [] })}` } });
    const rt = makeRuntime(dir, {}, { backend });
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'SearchApi' }, 'test');
    const ana = rt.agents.create({ name: 'Ana', role: 'Backend developer', provider: 'claude-code' }, 'test');
    rt.agents.create({ name: 'Ben', role: 'Code reviewer', provider: 'codex' }, 'test');
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    const sent = await rt.chat.send(project.id, { agentId: ana.id, message: 'Make search faster, p95 from scripts/latency.mjs', autonomy: 'approval' }, 'test');
    let task: ChatTask | undefined;
    for (let i = 0; i < 300 && (task = rt.chat.tasks.list(sent.conversation.id)[0])?.status !== 'awaiting_start'; i++) {
      await rt.chat.idle();
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(task?.status).toBe('awaiting_start');
    expect(rt.workItems.get(task!.workItemIds[0]!).runPolicy.metric).toMatchObject({ ...metric, maxTries: 8, minutes: 60 });
  });
});
