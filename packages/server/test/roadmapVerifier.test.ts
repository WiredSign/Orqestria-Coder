/**
 * Roadmap checks on the default branch (Roadmap design §7.3, C22): after a merge the task's checks run
 * again at the merge commit and only those results count; "Ellenőrizzük most" has a read-only agent
 * write the missing checks and runs them. Open project and the runners are replaced here.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { git, gitText } from '../src/git.ts';
import type { PreviewStart } from '../src/launch/service.ts';
import type { CheckOutcome } from '../src/roadmap/checks.ts';
import { roadmapSnapshot } from '../src/roadmap/snapshot.ts';
import { partsUnder, servedParts } from '../src/roadmap/runPrompt.ts';
import type { CheckDef } from '../src/roadmap/types.ts';
import { RoadmapVerifier } from '../src/roadmap/verifier.ts';
import type { Runtime } from '../src/runtime.ts';
import type { CheckRunners } from '../src/tryout.ts';
import { cleanup, makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';
import { completedRoadmapIntegration, savePendingChecks } from './roadmapFixtures.ts';

let dir: string;
let rt: Runtime;
let verifier: RoadmapVerifier | undefined;

afterEach(async () => {
  await verifier?.idle();
  verifier = undefined;
  rt?.close();
  if (dir) cleanup(dir);
});

const passed: CheckOutcome = { result: 'passed', log: ['1. click "Mentés": ok'], failedStep: null, reason: null, pictures: [] };
const failed = (reason: string): CheckOutcome => ({ result: 'failed', log: [`2. ${reason}`], failedStep: 1, reason, pictures: [] });

async function setup(options: { script?: ScriptFn; outcome?: (def: CheckDef, call: number) => CheckOutcome | Promise<CheckOutcome> } = {}) {
  dir = scratchDir();
  const started: string[] = [];
  const released: string[] = [];
  const launch = {
    startForCheck: vi.fn(async (_p: string, key: string, cwd: string): Promise<PreviewStart> => {
      started.push(cwd);
      expect(rt.workItems.get(key).archivedAt).not.toBeNull();
      return { state: 'running', environmentId: 'env-check', url: 'http://app', dbCopy: true, env: {} };
    }),
    release: vi.fn(async (id: string) => {
      released.push(id);
    }),
  };
  let calls = 0;
  const run = async (def: CheckDef) => (options.outcome ?? (() => passed))(def, calls++);
  const runners: CheckRunners = { browser: run, api: run, test: run, command: run };
  rt = makeRuntime(dir, {}, {
    backend: new ScriptedBackend({ script: options.script ?? (() => ({ answer: '' })) }),
    roadmapChecks: { launch: () => launch, runners, prepareTests: async () => undefined },
  });
  verifier = rt.roadmapVerifier;
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo, name: 'Notes' }, 't');
  const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Jegyzetek', committed: true }, 't');
  const criterion = rt.roadmap.addCriterion(project.id, part.id, 'A jegyzet újratöltés után is megvan', 't');
  const head = await gitText(repo, ['rev-parse', 'HEAD']);
  return { project, part, criterion, repo, head, launch, started, released };
}

const browserCheck = (criterionId: string): CheckDef => ({ criterionId, kind: 'browser', steps: [{ goto: '/' }, { click: 'Mentés' }, { expectText: 'Mentve' }] });

describe('after a merge', () => {
  it.each([true, false])('retains a check workspace with generated data (ignored: %s)', async ignored => {
    const { project, criterion, repo, started } = await setup({ outcome: () => {
      const cwd = started.at(-1)!;
      mkdirSync(join(cwd, '.test-artifacts'), { recursive: true });
      // Plain sentinel bytes, not a database: the red test must not destroy an actual database.
      writeFileSync(join(cwd, '.test-artifacts', 'retention-sentinel.bin'), 'retained test data');
      return passed;
    } });
    if (ignored) {
      writeFileSync(join(repo, '.gitignore'), '.test-artifacts/\n');
      await git(repo, ['add', '.gitignore']);
      await git(repo, ['commit', '-qm', 'Ignore generated check outputs']);
    }
    const head = await gitText(repo, ['rev-parse', 'HEAD']);
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Preserve check outputs' }, 't');
    savePendingChecks(rt, project.id, item.id, [browserCheck(criterion.id)], head);
    verifier!.afterMerge(completedRoadmapIntegration(rt, project.id, item.id, head));
    await verifier!.idle();
    expect(existsSync(started[0]!)).toBe(true);
    expect(readFileSync(join(started[0]!, '.test-artifacts', 'retention-sentinel.bin'), 'utf8')).toBe('retained test data');
    expect(rt.events.readAfter({ after: 0, limit: 10000 }).filter(event => event.type === 'roadmap.check_workspace_retained')).toEqual([
      expect.objectContaining({ projectId: project.id, payload: expect.objectContaining({ path: started[0], commit: head }) }),
    ]);
  });

  it.each(['passed', 'failed'] as const)('records the whole merged batch and reports %s when a peer check has that result', async (result) => {
    const { project, part, criterion, head } = await setup({ outcome: def => {
      const outcome = def.kind === 'command' && def.argv[1] === 'wasm' && result === 'failed' ? failed('The WebAssembly target failed') : passed;
      return { ...outcome, execution: {
        runner: 'project_verification', state: 'completed', argv: def.kind === 'command' ? def.argv : [],
        exitCode: outcome.result === 'passed' ? 0 : 1, signal: null, timedOut: false, cancelled: false, durationMs: 20,
      } };
    } });
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Build both compiler targets' }, 't');
    const defs: CheckDef[] = ['native', 'wasm'].map(target => ({ criterionId: criterion.id, kind: 'command', argv: ['compiler', target] }));
    const checks = savePendingChecks(rt, project.id, item.id, defs, head);
    rt.roadmapEvidence.freshness.invalidateParts(project.id, [part.id]);
    verifier!.afterMerge(completedRoadmapIntegration(rt, project.id, item.id, head));
    await verifier!.idle();

    const receipts = rt.roadmapEvidence.verifications(project.id).filter(entry => entry.stage === 'default' && !entry.invalidatedAt);
    expect(receipts).toHaveLength(2);
    expect(receipts.map(entry => entry.checkId).sort()).toEqual(checks.map(check => check.id).sort());
    expect(receipts.every(entry => entry.evidence.commit === head)).toBe(true);
    expect(receipts.every(entry => entry.evidence.execution?.runner === 'project_verification')).toBe(true);
    expect(rt.roadmapEvidence.currentChecks(project.id).map(check => check.id)).toEqual(checks.map(check => check.id));
    expect(roadmapSnapshot(rt, project.id).progress.criteria[criterion.id]!.state).toBe(result === 'passed' ? 'verified' : 'failed');
    expect(roadmapSnapshot(rt, project.id).progress.total.percent).toBe(result === 'passed' ? 100 : 0);
  });

  it("reruns the task's checks at the merge commit; only those passes count", async () => {
    const { project, part, criterion, repo, head, started, released } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Notes stay' }, 't');
    const [check] = savePendingChecks(rt, project.id, item.id, [browserCheck(criterion.id)], head);
    rt.roadmapEvidence.record(project.id, { criterionId: criterion.id, checkId: null, kind: 'browser', result: 'passed', stage: 'branch', evidence: { log: [], pictures: [], failedStep: null, reason: null, commit: null, workItemId: item.id }, by: 'orchestrator' });
    expect(roadmapSnapshot(rt, project.id).progress.items[part.id]!.percent).toBe(0);

    expect(rt.roadmapEvidence.currentChecks(project.id)).toEqual([]);
    verifier!.afterMerge(completedRoadmapIntegration(rt, project.id, item.id, head));
    await verifier!.idle();

    const counted = rt.roadmapEvidence.verifications(project.id).filter((v) => v.stage === 'default');
    expect(counted.map((v) => [v.result, v.evidence.commit])).toEqual([['passed', head]]);
    expect(rt.roadmapEvidence.currentChecks(project.id).map((k) => k.id)).toEqual([check!.id]);
    expect(roadmapSnapshot(rt, project.id).progress.items[part.id]).toEqual(expect.objectContaining({ percent: 100, chip: 'verified' }));
    expect(released).toEqual(['env-check']);
    // The temporary worktree is gone.
    expect((await git(repo, ['worktree', 'list'])).stdout).not.toContain(started[0]!);
  });

  it('runs a command check in the merged folder without starting an app, and counts its pass', async () => {
    const ran: CheckDef[] = [];
    const { project, part, criterion, head, launch } = await setup({ outcome: (def) => { ran.push(def); return passed; } });
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Totals' }, 't');
    const command: CheckDef = { criterionId: criterion.id, kind: 'command', argv: ['python', '-m', 'invoices', 'total', 'sample.csv'], expectStdout: 'Total: 42' };
    savePendingChecks(rt, project.id, item.id, [command], head);
    verifier!.afterMerge(completedRoadmapIntegration(rt, project.id, item.id, head));
    await verifier!.idle();
    expect(ran).toEqual([command]);
    expect(launch.startForCheck).not.toHaveBeenCalled();
    expect(rt.roadmapEvidence.verifications(project.id).map((v) => [v.kind, v.result, v.stage])).toEqual([['command', 'passed', 'default']]);
    expect(roadmapSnapshot(rt, project.id).progress.items[part.id]).toEqual(expect.objectContaining({ percent: 100, chip: 'verified' }));
  });

  it('a merge into another branch counts nothing', async () => {
    const { project, criterion, head, launch } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Notes stay' }, 't');
    savePendingChecks(rt, project.id, item.id, [browserCheck(criterion.id)], head);
    const integration = completedRoadmapIntegration(rt, project.id, item.id, head);
    verifier!.afterMerge({ ...integration, targetBranch: 'release/1.0' });
    verifier!.afterMerge({ ...integration, state: 'tests_failed' });
    await verifier!.idle();
    expect(launch.startForCheck).not.toHaveBeenCalled();
    expect(rt.roadmapEvidence.verifications(project.id)).toEqual([]);
  });

  it('a failed rerun leaves the criterion failed, with the reason', async () => {
    const { project, criterion, head } = await setup({ outcome: () => failed('the text "Mentve" is not on the page') });
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Notes stay' }, 't');
    savePendingChecks(rt, project.id, item.id, [browserCheck(criterion.id)], head);
    verifier!.afterMerge(completedRoadmapIntegration(rt, project.id, item.id, head));
    await verifier!.idle();
    expect(roadmapSnapshot(rt, project.id).progress.criteria[criterion.id]).toEqual(expect.objectContaining({ state: 'failed', evidence: expect.objectContaining({ reason: 'the text "Mentve" is not on the page' }) }));
  });

  it('does not promote checks from a task run superseded before the merge', async () => {
    const { project, criterion, head } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Notes stay' }, 't');
    savePendingChecks(rt, project.id, item.id, [browserCheck(criterion.id)], head);
    savePendingChecks(rt, project.id, item.id, [], head); // A newer run did not author any checks.
    verifier!.afterMerge(completedRoadmapIntegration(rt, project.id, item.id, head));
    await verifier!.idle();
    expect(rt.roadmapEvidence.currentChecks(project.id)).toEqual([]);
    expect(rt.roadmapEvidence.verifications(project.id)).toEqual([]);
  });

  it('does not promote a pending check whose code is outside the merged branch', async () => {
    const { project, criterion, repo, head } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Notes stay' }, 't');
    await git(repo, ['switch', '-c', 'unmerged']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'unmerged code']);
    const unmerged = await gitText(repo, ['rev-parse', 'HEAD']);
    await git(repo, ['switch', 'main']);
    savePendingChecks(rt, project.id, item.id, [browserCheck(criterion.id)], unmerged);
    verifier!.afterMerge(completedRoadmapIntegration(rt, project.id, item.id, head));
    await verifier!.idle();
    expect(rt.roadmapEvidence.currentChecks(project.id)).toEqual([]);
    expect(rt.roadmapEvidence.verifications(project.id)).toEqual([]);
  });

  it('a late notification for an older integration cannot replace newer checks or proof', async () => {
    const { project, criterion, head } = await setup();
    const first = rt.workItems.create({ projectId: project.id, type: 'task', title: 'First' }, 't');
    const second = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Second' }, 't');
    savePendingChecks(rt, project.id, first.id, [browserCheck(criterion.id)], head);
    const [latest] = savePendingChecks(rt, project.id, second.id, [browserCheck(criterion.id)], head);
    const older = completedRoadmapIntegration(rt, project.id, first.id, head);
    const newer = completedRoadmapIntegration(rt, project.id, second.id, head);
    verifier!.afterMerge(newer);
    verifier!.afterMerge(older);
    await verifier!.idle();
    expect(rt.roadmapEvidence.currentChecks(project.id).map((k) => k.id)).toEqual([latest!.id]);
    expect(rt.roadmapEvidence.verifications(project.id).map((v) => v.evidence.workItemId)).toEqual([second.id]);
  });

  it.each(['before the first check starts', 'while the first check runs'])('proves both merged tasks when the next merge lands %s', async (timing) => {
    let advance: () => Promise<void> = async () => undefined;
    let firstCriterion = '';
    let advanced = false;
    const { project, criterion, repo, head } = await setup({ outcome: async (def) => {
      if (timing === 'while the first check runs' && def.criterionId === firstCriterion && !advanced) {
        advanced = true;
        await advance();
      }
      return passed;
    } });
    firstCriterion = criterion.id;
    const secondPart = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Other part', committed: true }, 't');
    const secondCriterion = rt.roadmap.addCriterion(project.id, secondPart.id, 'Other behavior works', 't');
    const first = rt.workItems.create({ projectId: project.id, type: 'task', title: 'First' }, 't');
    const second = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Second' }, 't');
    savePendingChecks(rt, project.id, first.id, [browserCheck(criterion.id)], head);
    const firstMerge = completedRoadmapIntegration(rt, project.id, first.id, head);
    let latestHead = head;
    advance = async () => {
      await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'second merged task']);
      latestHead = await gitText(repo, ['rev-parse', 'HEAD']);
      savePendingChecks(rt, project.id, second.id, [browserCheck(secondCriterion.id)], latestHead);
      verifier!.afterMerge(completedRoadmapIntegration(rt, project.id, second.id, latestHead));
    };
    if (timing === 'before the first check starts') await advance();
    verifier!.afterMerge(firstMerge);
    await verifier!.idle();
    const results = rt.roadmapEvidence.verifications(project.id).filter((v) => v.stage === 'default');
    expect(results.map((v) => v.criterionId).sort()).toEqual([criterion.id, secondCriterion.id].sort());
    expect(results.map((v) => v.evidence.commit)).toEqual([latestHead, latestHead]);
    expect(roadmapSnapshot(rt, project.id).progress.total.percent).toBe(100);
  });
});

describe('"Ellenőrizzük most"', () => {
  it('asks again for the criteria an answer left without a check, a bounded number of times, and checks them all', async () => {
    let second!: string;
    let writes = 0;
    const { project, part, criterion } = await setup({
      script: (request) => {
        if (!request.prompt.includes('orqestria-checks')) return { answer: '' };
        writes++;
        const ids = [criterion.id, second].filter(id => request.prompt.includes(`(id: ${id})`));
        // The first answer covers only one criterion, as the observed run did; the next covers the rest.
        const covered = writes === 1 ? ids.slice(0, 1) : ids;
        return { answer: `\`\`\`orqestria-checks\n${JSON.stringify(covered.map(id => ({ criterionId: id, kind: 'command', argv: ['true'] })))}\n\`\`\`` };
      },
    });
    second = rt.roadmap.addCriterion(project.id, part.id, 'A jegyzet törölhető', 't').id;
    verifier!.checkNow(project.id, [part.id], 'person');
    await verifier!.idle();
    expect(writes).toBe(2);
    expect(verifier!.status(project.id).last).toMatchObject({ passed: 2, failed: 0, notRun: [] });
  });

  it('writes the checks of many criteria in small batches, so one long answer cannot lose them all', async () => {
    // Seen live 2026-12-09: agy thought for the whole time limit over fifteen criteria in one answer and gave none.
    const asked: number[] = [];
    const { project, part } = await setup({
      script: (request) => {
        if (!request.prompt.includes('orqestria-checks')) return { answer: '' };
        const ids = [...request.prompt.matchAll(/\(id: ([0-9a-f-]{36})\)/g)].map((m) => m[1]!);
        asked.push(ids.length);
        return { answer: `\`\`\`orqestria-checks\n${JSON.stringify(ids.map(id => ({ criterionId: id, kind: 'command', argv: ['true'] })))}\n\`\`\`` };
      },
    });
    for (let i = 0; i < 6; i++) rt.roadmap.addCriterion(project.id, part.id, `Feltétel ${i}`, 't');
    verifier!.checkNow(project.id, [part.id], 'person');
    await verifier!.idle();
    expect(asked).toEqual([5, 2]);
    expect(verifier!.status(project.id).last).toMatchObject({ passed: 7, failed: 0, notRun: [] });
  });

  it('corrects only the identified missing target without replacing or rerunning its failed peer', async () => {
    let correction: (CheckDef & { checkId: string }) | undefined;
    const ran: string[] = [];
    const { project, part, criterion } = await setup({
      script: () => ({ answer: `\`\`\`orqestria-checks\n${JSON.stringify([correction])}\n\`\`\`` }),
      outcome: (def) => {
        const target = (def as Extract<CheckDef, { kind: 'command' }>).argv[1]!;
        ran.push(target);
        return target === 'native' ? failed('The native compiler reports a type error')
          : target === 'old-wasm' ? { ...failed('The compiler target does not exist'), code: 'target_missing' } : passed;
      },
    });
    const defs: CheckDef[] = ['native', 'old-wasm'].map(target => ({ criterionId: criterion.id, kind: 'command', argv: ['compiler', target] }));
    const [peer, missing] = rt.roadmapEvidence.saveChecks(project.id, defs, 'author', null, { criterionVersions: { [criterion.id]: criterion.version } });
    correction = { checkId: missing!.id, criterionId: criterion.id, kind: 'command', argv: ['compiler', 'wasm'] };

    verifier!.checkNow(project.id, [part.id], 'person');
    await verifier!.idle();

    expect(roadmapSnapshot(rt, project.id).progress.criteria[criterion.id]!.state).toBe('failed');
    const current = rt.roadmapEvidence.currentChecks(project.id);
    expect(current).toHaveLength(2);
    expect(current.find(check => check.id === peer!.id)?.definition).toEqual(defs[0]);
    expect(current.some(check => check.id === missing!.id)).toBe(false);
    expect(rt.roadmapEvidence.verifications(project.id).map(entry => [entry.checkId, entry.result])).toEqual([
      [peer!.id, 'failed'], [current.find(check => check.id !== peer!.id)!.id, 'passed'],
    ]);
    expect(ran).toEqual(['native', 'old-wasm', 'wasm']);
    expect(verifier!.status(project.id).last).toMatchObject({ passed: 1, failed: 1, notRun: [] });
  });

  it('records the whole new batch before settling a token even when a peer passed previously at the same commit', async () => {
    let attempt = 0;
    const { project, part, criterion } = await setup({ outcome: (def) => {
      const first = def.kind === 'command' && def.argv[1] === 'native';
      if (attempt === 0) return first ? { ...passed, result: 'not_run', reason: 'The compiler has not started' } : passed;
      return first ? passed : failed('The WebAssembly compiler now reports a type error');
    } });
    const defs: CheckDef[] = ['native', 'wasm'].map(target => ({ criterionId: criterion.id, kind: 'command', argv: ['compiler', target] }));
    const checks = rt.roadmapEvidence.saveChecks(project.id, defs, 'author', null, { criterionVersions: { [criterion.id]: criterion.version } });
    rt.roadmapEvidence.freshness.onPending = undefined;
    rt.roadmapEvidence.freshness.invalidateParts(project.id, [part.id]);
    const token = rt.roadmapEvidence.freshness.tokens(project.id, [criterion.id])[criterion.id];
    verifier!.checkNow(project.id, [part.id], 'person');
    await verifier!.idle();
    expect(rt.roadmapEvidence.freshness.tokens(project.id, [criterion.id])[criterion.id]).toBe(token);

    attempt++;
    verifier!.checkNow(project.id, [part.id], 'person');
    await verifier!.idle();

    expect(roadmapSnapshot(rt, project.id).progress.criteria[criterion.id]!.state).toBe('failed');
    expect(rt.roadmapEvidence.verifications(project.id).map(entry => [entry.checkId, entry.result])).toEqual([
      [checks[1]!.id, 'passed'], [checks[0]!.id, 'passed'], [checks[1]!.id, 'failed'],
    ]);
    expect(rt.roadmapEvidence.freshness.tokens(project.id, [criterion.id])[criterion.id]).toBeNull();
    expect(verifier!.status(project.id).last).toMatchObject({ passed: 1, failed: 1, notRun: [] });
  });

  it.each(['missing id', 'unrequested id', 'duplicate id', 'different criterion', 'stale id'] as const)('refuses a correction with %s without changing or rerunning its peers', async (invalid) => {
    let answer = () => [] as unknown[];
    const ran: CheckDef[] = [];
    const { project, part, criterion } = await setup({
      script: () => ({ answer: `\`\`\`orqestria-checks\n${JSON.stringify(answer())}\n\`\`\`` }),
      outcome: def => { ran.push(def); return { ...failed('The target does not exist'), code: 'target_missing' }; },
    });
    const definition: CheckDef = { criterionId: criterion.id, kind: 'command', argv: ['compiler', 'old-wasm'] };
    const authored = { criterionVersions: { [criterion.id]: criterion.version } };
    const [original] = rt.roadmapEvidence.saveChecks(project.id, [definition], 'author', null, authored);
    let expected = [original!.id];
    answer = () => {
      const corrected = { checkId: original!.id, ...definition, argv: ['compiler', 'wasm'] };
      if (invalid === 'missing id') return [{ ...definition, argv: corrected.argv }];
      if (invalid === 'unrequested id') return [{ ...corrected, checkId: 'another-check' }];
      if (invalid === 'duplicate id') return [corrected, corrected];
      if (invalid === 'different criterion') return [{ ...corrected, criterionId: 'another-criterion' }];
      expected = rt.roadmapEvidence.saveChecks(project.id, [definition], 'new author', null, authored).map(check => check.id);
      return [corrected];
    };

    verifier!.checkNow(project.id, [part.id], 'person');
    await verifier!.idle();

    expect(ran).toEqual([definition]);
    expect(rt.roadmapEvidence.currentChecks(project.id).map(check => check.id)).toEqual(expected);
    expect(roadmapSnapshot(rt, project.id).progress.total.percent).toBe(0);
  });

  it('has the agent write only the missing checks, runs all of them and records the results', async () => {
    const prompts: string[] = [];
    let criterionId = '';
    const { project, part, criterion } = await setup({
      script: (req) => {
        prompts.push(req.prompt);
        return { answer: `\`\`\`orqestria-checks\n${JSON.stringify([browserCheck(criterionId)])}\n\`\`\`` };
      },
    });
    criterionId = criterion.id;
    const second = rt.roadmap.addCriterion(project.id, part.id, 'A jegyzet törölhető', 't');
    rt.roadmapEvidence.saveChecks(project.id, [{ criterionId: second.id, kind: 'test', file: 'test/notes.test.ts', name: 'deletes' }], 'Leo', null, { criterionVersions: { [second.id]: second.version } });

    expect(verifier!.checkNow(project.id, [part.id], 'gabor')).toEqual({ started: true, itemIds: [part.id] });
    expect(verifier!.checkNow(project.id, [part.id], 'gabor')).toEqual({ started: false, itemIds: [part.id] });
    expect(roadmapSnapshot(rt, project.id).checking.running).toEqual([part.id]);
    await verifier!.idle();

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(`A jegyzet újratöltés után is megvan (id: ${criterion.id})`);
    expect(prompts[0]).not.toContain('A jegyzet törölhető');
    expect(rt.roadmapEvidence.verifications(project.id).map((v) => [v.criterionId, v.stage, v.result]).sort()).toEqual([[criterion.id, 'default', 'passed'], [second.id, 'default', 'passed']].sort());
    expect(roadmapSnapshot(rt, project.id).checking).toEqual({ running: [], last: expect.objectContaining({ passed: 2, failed: 0 }) });
  });

  it('authors and runs missing checks on an allowed provider while the other providers stay paused', async () => {
    const providers: string[] = [];
    let criterionId = '';
    const { project, part, criterion } = await setup({ script: req => {
      providers.push(req.agent.provider);
      return { answer: `\`\`\`orqestria-checks\n${JSON.stringify([browserCheck(criterionId)])}\n\`\`\`` };
    } });
    criterionId = criterion.id;
    rt.monitor.setPaused('claude-code', true, 'person');
    rt.monitor.setPaused('antigravity', true, 'person');
    verifier!.checkNow(project.id, [part.id], 'person');
    await verifier!.idle();
    expect(providers).toEqual(['codex']);
    expect(rt.roadmapEvidence.verifications(project.id)).toEqual([expect.objectContaining({ result: 'passed', stage: 'default' })]);
    expect(rt.monitor.paused('claude-code')).toBe(true);
    expect(rt.monitor.paused('antigravity')).toBe(true);
  });

  it('lets the agent correct a check whose element was missing, once; then the result stands', async () => {
    const answers = [
      (id: string) => [browserCheck(id)],
      (id: string) => [{ ...browserCheck(id), steps: [{ goto: '/' }, { click: 'Save' }, { expectText: 'Saved' }] }],
    ];
    const prompts: string[] = [];
    let criterionId = '';
    const { project, part, criterion } = await setup({
      script: (req) => {
        prompts.push(req.prompt);
        const checkId = rt.roadmapEvidence.currentChecks(rt.projects.list()[0]!.id, [criterionId])[0]?.id;
        return { answer: `\`\`\`orqestria-checks\n${JSON.stringify(answers.shift()!(criterionId).map(check => ({ ...check, ...(checkId ? { checkId } : {}) })))}\n\`\`\`` };
      },
      outcome: (def) => ('click' in (def as Extract<CheckDef, { kind: 'browser' }>).steps[1]! && (def as { steps: Array<{ click?: string }> }).steps[1]!.click === 'Mentés' ? { ...failed('locator.click: Timeout 10000ms exceeded.'), code: 'target_missing' } : passed),
    });
    criterionId = criterion.id;
    verifier!.checkNow(project.id, [part.id], 'gabor');
    await verifier!.idle();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('locator.click: Timeout 10000ms exceeded.');
    expect(rt.roadmapEvidence.verifications(project.id).map((v) => v.result)).toEqual(['passed']);
    expect(rt.roadmapEvidence.currentChecks(project.id).map((k) => (k.definition as { steps: Array<{ click?: string }> }).steps[1]!.click)).toEqual(['Save']);
  });

  it('offers every failed check for correction, deciding by fields and codes, never by the wording of a reason', async () => {
    const cases: CheckOutcome[] = [
      { ...failed('a „Mentés” gomb nincs az oldalon'), code: 'target_missing' },
      failed('the text "Mentve" is not on the page'),
    ];
    for (const [i, outcome] of cases.entries()) {
      if (i > 0) { await verifier!.idle(); rt.close(); cleanup(dir); }
      const prompts: string[] = [];
      let criterionId = '';
      const { project, part, criterion } = await setup({
        script: (req) => {
          prompts.push(req.prompt);
          return { answer: `\`\`\`orqestria-checks\n${JSON.stringify([browserCheck(criterionId)])}\n\`\`\`` };
        },
        outcome: () => outcome,
      });
      criterionId = criterion.id;
      verifier!.checkNow(project.id, [part.id], 'gabor');
      await verifier!.idle();
      expect(prompts).toHaveLength(2);
    }
  });

  it.each(['with a reason', 'without a reason', 'of another kind'] as const)('corrects a failed check its author names as its own mistake only %s', async (variant) => {
    // Seen live 2026-12-09: an agent wrote `node --test test`, which Node 24 reads as a module name; the product was right.
    const ran: string[][] = [];
    let original = '';
    const { project, part, criterion } = await setup({
      script: () => {
        const base = { checkId: original, criterionId: criterion.id };
        const answer = variant === 'of another kind'
          ? [{ ...base, kind: 'test', file: 'test/stock.test.js', name: 'adds', fault: 'check', reason: 'The command named a folder Node reads as a module.' }]
          : [{ ...base, kind: 'command', argv: ['node', '--test', 'test/stock.test.js'], ...(variant === 'with a reason' ? { fault: 'check', reason: 'Node 24 reads a bare folder as a module name.' } : {}) }];
        return { answer: `\`\`\`orqestria-checks\n${JSON.stringify(answer)}\n\`\`\`` };
      },
      outcome: (def) => {
        const argv = (def as Extract<CheckDef, { kind: 'command' }>).argv ?? [];
        ran.push(argv);
        return argv[2] === 'test' ? failed("Error: Cannot find module '/repo/test'") : passed;
      },
    });
    const definition: CheckDef = { criterionId: criterion.id, kind: 'command', argv: ['node', '--test', 'test'] };
    original = rt.roadmapEvidence.saveChecks(project.id, [definition], 'agent', null, { criterionVersions: { [criterion.id]: criterion.version } })[0]!.id;

    verifier!.checkNow(project.id, [part.id], 'person');
    await verifier!.idle();

    const corrected = variant === 'with a reason';
    expect(ran).toEqual(corrected ? [['node', '--test', 'test'], ['node', '--test', 'test/stock.test.js']] : [['node', '--test', 'test']]);
    expect(rt.roadmapEvidence.currentChecks(project.id).some(check => check.id === original)).toBe(!corrected);
    expect(verifier!.status(project.id).last).toMatchObject(corrected ? { passed: 1, failed: 0 } : { passed: 0, failed: 1 });
    const events = rt.events.readAfter({ after: 0, limit: 10_000 }).filter(event => event.type === 'roadmap.check_corrected');
    expect(events.map(event => event.payload)).toEqual(corrected ? [expect.objectContaining({ checkId: original, criterionId: criterion.id, reason: 'Node 24 reads a bare folder as a module name.' })] : []);
  });

  it('refuses a part with nothing to check', async () => {
    const { project } = await setup();
    const idea = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Ötlet', committed: false }, 't');
    expect(() => verifier!.checkNow(project.id, [idea.id], 'gabor')).toThrow();
  });

  it('keeps descendants of ideas out of task prompts and manual checks', async () => {
    const { project, part, criterion } = await setup();
    const idea = rt.roadmap.createItem({ projectId: project.id, parentId: part.id, title: 'Future', committed: false }, 't');
    const future = rt.roadmap.createItem({ projectId: project.id, parentId: idea.id, title: 'Future notes', committed: true }, 't');
    rt.roadmap.addCriterion(project.id, future.id, 'Future behavior', 't');
    const work = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Current notes' }, 't');
    rt.roadmap.link(project.id, part.id, work.id, 't');
    expect(servedParts(rt.roadmap, project.id, work.id).flatMap((p) => p.criteria.map((c) => c.id))).toEqual([criterion.id]);
    expect(partsUnder(rt.roadmap, project.id, new Set([future.id]))).toEqual([]);
    expect(() => verifier!.checkNow(project.id, [future.id], 'person')).toThrow();
  });

  it('does not run a check authored for text edited before the agent answer arrived', async () => {
    let change: () => void = () => undefined;
    let criterionId = '';
    const { project, part, criterion } = await setup({ script: () => {
      change();
      return { answer: `\`\`\`orqestria-checks\n${JSON.stringify([browserCheck(criterionId)])}\n\`\`\`` };
    } });
    criterionId = criterion.id;
    change = () => { rt.roadmap.updateCriterion(project.id, criterion.id, { text: 'Also survives signing in again', expectedVersion: 1 }, 'person'); };
    verifier!.checkNow(project.id, [part.id], 'person');
    await verifier!.idle();
    expect(rt.roadmapEvidence.currentChecks(project.id)).toEqual([]);
    expect(rt.roadmapEvidence.verifications(project.id)).toEqual([]);
    expect(roadmapSnapshot(rt, project.id).progress.total.percent).toBe(0);
  });

  it('does not publish a passing result for a default branch that advanced during the check', async () => {
    let repoPath = '';
    const { project, part, criterion, repo } = await setup({ outcome: async () => {
      await git(repoPath, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'new default code']);
      return passed;
    } });
    repoPath = repo;
    rt.roadmapEvidence.saveChecks(project.id, [browserCheck(criterion.id)], 'Leo', null, { criterionVersions: { [criterion.id]: criterion.version } });
    verifier!.checkNow(project.id, [part.id], 'person');
    await verifier!.idle();
    expect(rt.roadmapEvidence.verifications(project.id)).toEqual([]);
    expect(roadmapSnapshot(rt, project.id).progress.total.percent).toBe(0);
  });
});

describe('the merge', () => {
  it('a completed merge into the default branch tells the check runs', async () => {
    const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
    const { project } = await setup({
      script: async (req) => {
        if (req.role === 'reviewer') return { answer: APPROVE };
        if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase}\n`);
        return { answer: `${req.phase} done\n\n\`\`\`orqestria-roadmap-changes\n${JSON.stringify({ requestId: `marker-${req.phase}`, expectedVersion: rt.roadmap.plan(rt.projects.list()[0]!.id).version, changes: [], reason: 'Only test execution marker files change.' })}\n\`\`\`` };
      },
    });
    for (const [name, provider] of [['Leo', 'claude-code'], ['Maya', 'codex'], ['Nova', 'antigravity']] as const) {
      rt.agents.create({ name, role: name === 'Leo' ? 'Lead developer' : 'Reviewer', provider }, 'test');
    }
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Feature', roadmap: { kind: 'not_product', reason: 'Test execution markers only.' } }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const told = vi.spyOn(rt.roadmapVerifier, 'afterMerge');
    const merged = await rt.integration.integrate(item.id, 'gabor');
    expect(told).toHaveBeenCalledWith(expect.objectContaining({ state: 'completed', workItemId: item.id, mergeSha: merged.mergeSha }));
  }, 60_000);
});

describe('the scripted demo', () => {
  it('leaves criteria unproven instead of inventing checks of an arbitrary app', async () => {
    dir = scratchDir();
    rt = makeRuntime(dir, {}, { roadmapChecks: { launch: () => null, prepareTests: async () => undefined } });
    const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Demo' }, 't');
    const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Jegyzetek', committed: true }, 't');
    const criterion = rt.roadmap.addCriterion(project.id, part.id, 'A jegyzet megmarad', 't');
    rt.roadmapVerifier.checkNow(project.id, [part.id], 't');
    await rt.roadmapVerifier.idle();
    expect(rt.roadmapEvidence.currentChecks(project.id)).toEqual([]);
    expect(rt.roadmapEvidence.verifications(project.id)).toEqual([]);
    expect(roadmapSnapshot(rt, project.id).progress.criteria[criterion.id]!.state).toBe('open');
    expect(rt.roadmapVerifier.status(project.id).last?.notRun.map((entry) => entry.criterionId)).toEqual([criterion.id]);
  });
});
