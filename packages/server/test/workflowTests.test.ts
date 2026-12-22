import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { m } from '@orqestria/i18n';
import type { Agent } from '../src/agents.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { git } from '../src/git.ts';
import type { StepSettings } from '../src/workflow/steps.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];

afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });

/** Default script: write phases change a file, reviewers approve, documents echo the phase. */
const cooperative = (overrides: Partial<Record<'lead', ScriptFn>> = {}): ScriptFn => async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (overrides.lead) return overrides.lead(req);
  if (req.mode === 'workspace_write') {
    writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase} by ${req.agent.name}\n`);
    return { answer: 'LEAD-SELF-SUMMARY: changed files' };
  }
  return { answer: `# ${req.phase} document\n\nContent for ${req.phase}.` };
};

async function setup(script: ScriptFn, settings: Record<string, unknown> = {}, files: Record<string, string> = {}, deps: Parameters<typeof makeRuntime>[2] = {}) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const rt = makeRuntime(dir, {}, { backend, arenaProtocol: 'fixture', ...deps });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  if (Object.keys(files).length) {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), content);
    }
    await git(repo, ['add', '-A']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'project files']);
  }
  const project = await rt.projects.register({ repoPath: repo, settings }, 'test');
  const team: Array<Partial<Agent> & { name: string; provider: Agent['provider'] }> = [
    { name: 'Leo', role: 'Lead developer', provider: 'claude-code' },
    { name: 'Maya', role: 'Code reviewer', provider: 'codex' },
    { name: 'Nova', role: 'QA reviewer', provider: 'antigravity' },
  ];
  for (const a of team) rt.agents.create({ role: 'Engineer', ...a, preferredModel: null, fallbackModels: [] } as never, 'test');
  return { rt, backend, project };
}

/** A test command (argv) that runs `code` in node: one that always fails, and one that passes once `fixed.txt` exists. */
const node = (code: string): string[] => [process.execPath, '-e', code];
const FAILS = node('process.exit(1)');
const PASSES_ONCE_FIXED = node('process.exit(require("fs").existsSync("fixed.txt") ? 0 : 1)');

/** A copy of the built-in `small` workflow with these steps, and a work item that starts it. */
function customItem(rt: Runtime, projectId: string, steps: StepSettings[], policy: { reviewRounds?: number } = {}) {
  const custom = rt.workflows.create({ fromKey: 'small' }, 'u');
  rt.workflows.save(custom.key, { ...custom, steps }, custom.version, 'u');
  return rt.workItems.create({ projectId, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'], template: custom.key, ...(policy.reviewRounds ? { runPolicy: policy } : {}) }, 'u');
}

const reopened = (rt: Runtime, projectId: string) =>
  rt.events.readAfter({ projectId, limit: 5000 }).filter((e) => e.type === 'run.phase_reopened').map((e) => e.payload.phase);

/** The report of the run's first test attempt. */
function firstReport(rt: Runtime, runId: string, phase: string): string {
  const attempt = rt.orchestrator.attempts(runId).find((a) => a.phase === phase)!;
  return rt.orchestrator.artifact(attempt.artifactId!).content;
}

describe('project browser-test route facts', () => {
  it.each([false, true])('keeps test failure, exit and checked command unchanged beside the saved setting (%s)', async (desktopApps) => {
    const output = 'Chromium: MachPortRendezvousServer Permission denied (1100)';
    // The change brings the failure: the commit the work started from passes.
    const command = node(`if (require('fs').existsSync('implementation.txt')) { console.error(${JSON.stringify(output)}); process.exit(7) }`);
    const { rt, project } = await setup(cooperative(), { testCommand: command });
    if (desktopApps) rt.boardSettings.save(project.id, { desktopApps: true }, 'person');
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 1 } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedDetail?.code).toBe('tests_rounds');
    // The card names what failed, from the check's own output.
    if (!desktopApps) expect(run.blockedDetail).toMatchObject({ failing: [expect.stringContaining('Permission denied')] });
    const check = rt.events.readAfter({ projectId: project.id, limit: 5000 }).find(event => event.type === 'tests.finished')!;
    expect(check.payload).toMatchObject({
      result: 'failed', command, passed: false, skipped: false,
      processResult: { exitCode: 7, timedOut: false },
      browserTestRoute: { kind: 'browser_test_route', projectDesktopAppsAllowed: desktopApps, requiredSuiteSubstituted: false },
    });
    const report = firstReport(rt, run.id, 'testing');
    expect(report).toContain('exit 7');
    expect(report).toContain(output);
    expect(report).not.toContain('browser_test_route');
    expect(rt.boardSettings.get(project.id).options.desktopApps).toBe(desktopApps);
  });
});

const NO_AFFECTED = 'No affected-tests command is set for this project (settings.testCommandAffected), so the standard test command was selected.';

describe('Test steps: which tests run', () => {
  it('lets the reviewer assess scoped mutation evidence after one lead turn', async () => {
    const { rt, backend, project } = await setup(cooperative({ lead: request => {
      if (request.mode === 'workspace_write') {
        mkdirSync(join(request.cwd, 'packages/storage'), { recursive: true });
        writeFileSync(join(request.cwd, 'packages/storage/quota.js'), 'export const canStore = (size, enabled) => {\n  if (enabled === false) return false;\n  return size <= 100;\n};\n');
      }
      return { answer: 'The storage capability is implemented; the selected command checks the UI package.' };
    } }), { testCommandAffected: [process.execPath, 'packages/ui/view.test.js'], testCommand: [process.execPath, 'packages/ui/view.test.js'] }, {
      'packages/ui/view.test.js': "import assert from 'node:assert/strict';\nassert.equal('Panel'.toLowerCase(), 'panel');\n",
    });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { scope: 'affected' } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(backend.calls.filter(call => call.role === 'lead' && call.phase === 'implementation')).toHaveLength(1);
    const reviews = backend.calls.filter(call => call.role === 'reviewer' && call.phase === 'implementation');
    expect(reviews.length).toBeGreaterThan(0);
    expect(reviews.every(call => call.prompt.includes('packages/storage/quota.js') && call.prompt.includes('packages/ui/view.test.js'))).toBe(true);
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    const attempt = rt.orchestrator.attempts(rt.orchestrator.latestRun(item.id)!.id).find(entry => entry.phase === 'implementation')!;
    expect(attempt.selection.mutationProbe).toMatchObject({ killed: 0, probed: 2 });
  }, 30_000);

  it('tells the developer about the selected check instead of requiring the full suite', async () => {
    const prompts: string[] = [];
    const { rt, project } = await setup(cooperative({ lead: req => {
      prompts.push(req.prompt);
      if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), 'change\n');
      return { answer: 'done' };
    } }), { testCommand: node('console.log("full-check")'), testCommandAffected: node('console.log("affected-check")') });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { scope: 'affected' } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(prompts[0]).toContain('affected-check');
    expect(prompts[0]).not.toContain('full-check');
  });

  it('runs the affected-tests command when the step asks for it', async () => {
    const { rt, project } = await setup(cooperative(), { testCommand: FAILS, testCommandAffected: node('console.log("affected")') });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { scope: 'affected' } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    // The project's own command fails, so the run only finishes when the affected one is the one that ran.
    expect(run.state).toBe('completed');
    const report = firstReport(rt, run.id, 'testing');
    expect(report).toContain('affected');
    expect(report).toContain('exit 0');
    expect(report).not.toContain(NO_AFFECTED);
  });

  it('runs all tests and says so when no affected command is set', async () => {
    const { rt, project } = await setup(cooperative(), { testCommand: node('console.log("everything")') });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { scope: 'affected' } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('completed');
    const report = firstReport(rt, run.id, 'testing');
    expect(report.startsWith(NO_AFFECTED)).toBe(true);
    expect(report).toContain('everything');
  });

  it('runs all tests, with no remark, when the step asks for all of them', async () => {
    const { rt, project } = await setup(cooperative(), { testCommand: node('console.log("everything")'), testCommandAffected: node('console.log("affected")') });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { scope: 'all' } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const report = firstReport(rt, rt.orchestrator.latestRun(item.id)!.id, 'testing');
    expect(report.startsWith('$ ')).toBe(true);
    expect(report).toContain('everything');
    expect(report).not.toContain('affected');
  });

  it('passes a suite that makes its own Git repository and talks to the server it starts', async () => {
    const suite = "const fs=require('node:fs');const net=require('node:net');" +
      "fs.mkdirSync(require('node:os').tmpdir()+'/fixture/.git',{recursive:true});" +
      "const s=net.createServer((c)=>c.end('pong')).listen(0,'127.0.0.1',()=>{net.connect(s.address().port,'127.0.0.1').on('data',(d)=>{console.log('own server '+d);process.exit(0)}).on('error',(e)=>{console.log(e.code);process.exit(1)})});";
    const { rt, project } = await setup(cooperative(), { testCommand: node(suite) });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { scope: 'all' } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(firstReport(rt, run.id, 'testing')).toContain('own server pong');
    expect(run.state).toBe('completed');
  }, 60_000);

  it('does not claim tests ran when the project has no test command at all', async () => {
    const { rt, project } = await setup(cooperative());
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { scope: 'affected' } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('completed');
    expect(firstReport(rt, run.id, 'testing')).toBe(NO_TESTS);
  });
});

const NO_TESTS = 'No automated tests were found in this project, and settings.testCommand is not set, so nothing was run.';
const PASSING_SCRIPT = JSON.stringify({ scripts: { test: 'node -e "console.log(42 + \' tests passed\')"' } });
const UNSAFE_LARAVEL = {
  artisan: '#!/usr/bin/env php\n',
  'composer.json': '{}',
  'phpunit.xml': '<phpunit><php><!-- <env name="DB_DATABASE" value=":memory:"/> --></php></phpunit>\n',
  'tests/Feature/RegistrationTest.php': '<?php\nclass RegistrationTest { use RefreshDatabase; }\n',
};

/**
 * A suite that resets the database its configuration names (`database`), in a project whose
 * application uses the PostgreSQL database `shop`. The "PHPUnit" it runs prints the database
 * environment it was started with.
 */
const namedSuite = (database: string): Record<string, string> => ({
  'package.json': JSON.stringify({ scripts: { test: 'node vendor/bin/phpunit' } }),
  'vendor/bin/phpunit': 'console.log(`database ${process.env.DB_CONNECTION}/${process.env.DB_DATABASE} host=${process.env.DB_HOST}:${process.env.DB_PORT} url=[${process.env.DB_URL}]`);\n',
  'phpunit.xml': `<phpunit><php><env name="DB_CONNECTION" value="pgsql"/><env name="DB_DATABASE" value="${database}"/></php></phpunit>\n`,
  'tests/Feature/OrderTest.php': '<?php\nclass OrderTest { use RefreshDatabase; }\n',
  '.env': 'DB_CONNECTION=pgsql\nDB_DATABASE=shop\n',
});

/** The tests.finished events of the project, oldest first. */
const finished = (rt: Runtime, projectId: string) =>
  rt.events.readAfter({ projectId, limit: 5000 }).filter((e) => e.type === 'tests.finished').map((e) => e.payload);

describe('Test steps: the command found in the project', () => {
  it('runs the package.json test script when the project sets no command', async () => {
    const { rt, project } = await setup(cooperative(), {}, { 'package.json': PASSING_SCRIPT });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('completed');
    const report = firstReport(rt, run.id, 'testing');
    expect(report).toContain('$ npm run test');
    expect(report).toContain('42 tests passed');
    expect(rt.orchestrator.attempts(run.id).find((a) => a.phase === 'testing')!.outcome).toBe('tests passed');
    expect(finished(rt, project.id)).toEqual([expect.objectContaining({ passed: true, skipped: false, result: 'passed', command: ['npm', 'run', 'test'] })]);
    expect(rt.conversation.timeline(item.id).filter((e) => e.kind === 'milestone').map((e) => e.title)).toContain('Tests passed (npm run test)');
  });

  it('says plainly that nothing ran when the project has no tests', async () => {
    const { rt, project } = await setup(cooperative(), { preview: false }, { 'package.json': JSON.stringify({ scripts: { dev: 'next dev' } }) });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('completed');
    expect(firstReport(rt, run.id, 'testing')).toBe(NO_TESTS);
    expect(rt.orchestrator.attempts(run.id).find((a) => a.phase === 'testing')!.outcome).toBe('no automated tests');
    expect(finished(rt, project.id)).toEqual([expect.objectContaining({ passed: true, skipped: true, result: 'none', command: null })]);
    expect(rt.conversation.timeline(item.id).filter((e) => e.kind === 'milestone').map((e) => e.title)).toContain('Automatic test step did not run: no command detected');
  });

  it('blocks an unsafe default suite without asking agents to remove coverage or rewrite the project', async () => {
    let writes = 0;
    const { rt, project } = await setup(cooperative({ lead: req => {
      if (req.mode === 'workspace_write') { writes++; writeFileSync(join(req.cwd, 'implementation.txt'), 'change'); }
      return { answer: 'done' };
    } }), {}, UNSAFE_LARAVEL);
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedReason).toContain('php artisan test may reset or delete database data');
    expect(writes).toBeGreaterThan(0);
    expect(rt.orchestrator.attempts(run.id).filter(attempt => attempt.phase === 'implementation')).toHaveLength(1);
    expect(reopened(rt, project.id)).toEqual([]);
    expect(finished(rt, project.id).map(event => event.result)).toEqual(['unsafe']);
    expect(readFileSync(join(rt.worktrees.forWorkItem(item.id)!.path, 'phpunit.xml'), 'utf8')).toBe(UNSAFE_LARAVEL['phpunit.xml']);
  });

  it('names the database a resetting suite uses, and runs on it once a person approved it', async () => {
    const { rt, project } = await setup(cooperative(), {}, namedSuite('shop_test'));
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const blocked = rt.orchestrator.latestRun(item.id)!;
    expect(blocked.state).toBe('blocked');
    expect(blocked.blockedDetail).toEqual({ code: 'tests_database', command: 'npm run test', connection: 'pgsql', database: 'shop_test' });
    expect(blocked.blockedReason).toContain('resets the pgsql database shop_test');
    expect(rt.boardSettings.get(project.id).tests).toMatchObject({ database: null, detected: { kind: 'unsafe', database: { connection: 'pgsql', database: 'shop_test' } } });

    // Only what the tests name can be approved, and never the database the application itself uses.
    expect(() => rt.boardSettings.approveTestDatabase(project.id, { connection: 'pgsql', database: 'elsewhere' }, 'person')).toThrow(/do not name/);
    expect(() => rt.boardSettings.approveTestDatabase(project.id, { connection: 'mysql', database: 'shop_test' }, 'person')).toThrow(/do not name/);
    expect(rt.projects.get(project.id).settings.testDatabase).toBeUndefined();

    const saved = rt.boardSettings.approveTestDatabase(project.id, { connection: 'pgsql', database: 'shop_test' }, 'person');
    expect(saved.tests).toMatchObject({ database: { connection: 'pgsql', database: 'shop_test' }, detected: { kind: 'command' } });
    expect(rt.projects.get(project.id).settings.testDatabase).toMatchObject({ connection: 'pgsql', database: 'shop_test', approvedBy: 'person' });
    expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).filter((e) => e.type === 'project.board_settings_changed').at(-1)!.payload)
      .toEqual({ changes: { testDatabase: { from: null, to: { connection: 'pgsql', database: 'shop_test' } } } });
    rt.orchestrator.resumeForTestDatabase(project.id, 'person');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('completed');
    expect(finished(rt, project.id).map(event => event.result)).toEqual(['unsafe', 'passed']);
    // The run was pinned to the approved database, whatever else the environment said.
    const reports = rt.orchestrator.attempts(run.id).filter((a) => a.phase === 'testing').map((a) => rt.orchestrator.artifact(a.artifactId!).content);
    expect(reports.at(-1)).toContain('database pgsql/shop_test host=127.0.0.1:5432 url=[undefined]');

    // Withdrawn: the next run of the suite is not run again.
    expect(rt.boardSettings.withdrawTestDatabase(project.id, 'person').tests).toMatchObject({ database: null, detected: { kind: 'unsafe' } });
    expect(rt.projects.get(project.id).settings.testDatabase).toBeUndefined();
  });

  it('refuses to approve the database the application itself uses', async () => {
    // The tests of this project are configured on the application's own database.
    const { rt, project } = await setup(cooperative(), {}, namedSuite('shop'));
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.blockedDetail).toMatchObject({ code: 'tests_database', database: 'shop' });
    expect(() => rt.boardSettings.approveTestDatabase(project.id, { connection: 'pgsql', database: 'shop' }, 'person')).toThrow(/database this project itself uses/);
    expect(() => rt.boardSettings.approveTestDatabase(project.id, { connection: 'pgsql', database: 'SHOP' }, 'person')).toThrow();
    expect(rt.projects.get(project.id).settings.testDatabase).toBeUndefined();
    rt.orchestrator.resumeForTestDatabase(project.id, 'person');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('blocked');
    expect(finished(rt, project.id).map(event => event.result)).toEqual(['unsafe']);
  });

  it('runs nothing when the project switched its tests off, and says so', async () => {
    const { rt, project } = await setup(cooperative(), { testCommand: false }, { 'package.json': JSON.stringify({ scripts: { test: 'exit 1' } }) });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('completed');
    expect(rt.orchestrator.attempts(run.id).find((a) => a.phase === 'testing')!.outcome).toBe('tests switched off');
    expect(finished(rt, project.id)).toEqual([expect.objectContaining({ result: 'off', command: null })]);
  });

  it('repairs a missing local test runner without changing the required command or asking a coordinator', async () => {
    let leads = 0;
    const command = ['./tools/check'];
    const { rt, backend, project } = await setup(cooperative({ lead: req => {
      if (req.mode === 'workspace_write') {
        writeFileSync(join(req.cwd, 'app.txt'), `revision ${++leads}`);
        if (leads === 2) {
          mkdirSync(join(req.cwd, 'tools'), { recursive: true });
          writeFileSync(join(req.cwd, 'tools/check'), '#!/bin/sh\nprintf "contract verified\\n"\n');
          chmodSync(join(req.cwd, 'tools/check'), 0o755);
        }
      }
      return { answer: 'done' };
    } }), { testCommand: command });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    const repairs = backend.calls.filter(call => call.role === 'lead' && call.mode === 'workspace_write');
    expect(repairs).toHaveLength(2);
    expect(repairs[1]!.agent.id).toBe(repairs[0]!.agent.id);
    expect(repairs[1]!.prompt).toContain('CURRENT HOST VERIFICATION');
    expect(repairs[1]!.prompt).toContain('The command could not start here');
    expect(finished(rt, project.id).map(event => ({ result: event.result, command: event.command }))).toEqual([
      { result: 'not_started', command }, { result: 'passed', command },
    ]);
    expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).filter(event => event.type === 'run.blocked')).toEqual([]);
  });

  it('bounds unchanged missing-runner failures and never counts them as passed tests', async () => {
    const { rt, backend, project } = await setup(cooperative(), { testCommand: ['orqestria-no-such-test-runner', 'run'] });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(rt.orchestrator.attempts(run.id).map((a) => a.phase)).toEqual(['implementation', 'testing', 'implementation', 'testing', 'implementation', 'testing']);
    expect(firstReport(rt, run.id, 'testing')).toContain('The command could not start here');
    expect(finished(rt, project.id)).toEqual(Array.from({ length: 3 }, () => expect.objectContaining({ passed: false, result: 'not_started', command: ['orqestria-no-such-test-runner', 'run'] })));
    expect(backend.calls.filter(call => call.role === 'lead' && call.mode === 'workspace_write').at(-1)!.prompt).toContain('SAME RESULT AS THE LAST ROUND');
    expect(rt.workItems.get(item.id).state).not.toBe('done');
  });

  it('blocks without sending the work back when the test command does not finish in time: no test failed', async () => {
    // A suite longer than the gate allows (a whole monorepo's): stopped at the limit, with no failing test to fix.
    const { rt, backend, project } = await setup(cooperative(), { testCommand: node('setTimeout(() => {}, 60000)') }, {}, { testTimeoutMs: 500 });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedDetail).toMatchObject({ code: 'check_unavailable', reason: 'timed_out' });
    expect(run.blockedReason).toContain('did not finish');
    expect(run.blockedReason).not.toContain('fix rounds');
    // The developer was not asked to fix what did not fail.
    expect(rt.orchestrator.attempts(run.id).map((a) => a.phase)).toEqual(['implementation', 'testing']);
    expect(backend.calls.filter((c) => c.role === 'lead' && c.phase === 'implementation')).toHaveLength(1);
    expect(rt.orchestrator.attempts(run.id).find((a) => a.phase === 'testing')!.outcome).toBe('tests did not finish in time');
    expect(firstReport(rt, run.id, 'testing')).toContain('(timed out)');
    expect(finished(rt, project.id)).toEqual([expect.objectContaining({ passed: false, result: 'timed_out' })]);
    expect(rt.workItems.get(item.id).state).not.toBe('done');
  });

  it('runs a check that timed out on a busy machine once more before it stops, as a person reruns a test the load slowed', async () => {
    // The first run hangs (the machine is busy); the second finds its mark and passes.
    const { rt, project } = await setup(cooperative(), { testCommand: node('const fs=require("fs");if(fs.existsSync("once.txt"))process.exit(0);fs.writeFileSync("once.txt","x");setTimeout(()=>{},60000)') }, {}, { testTimeoutMs: 500, machineBusy: () => true });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.blockedDetail?.code).not.toBe('check_unavailable');
    expect(finished(rt, project.id).map((event) => event.result)).toEqual(['timed_out', 'passed']);
  });

  it('stops a check that timed out on an idle machine: the suite itself is too slow', async () => {
    const { rt, project } = await setup(cooperative(), { testCommand: node('setTimeout(() => {}, 60000)') }, {}, { testTimeoutMs: 500, machineBusy: () => false });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.blockedDetail).toMatchObject({ code: 'check_unavailable', reason: 'timed_out' });
    expect(finished(rt, project.id)).toHaveLength(1);
  });

  it('lets an independent reviewer stand in for a check that cannot run here, once the project lead says so', async () => {
    // The suite would leave a mark if it ran; it never finishes here.
    const { rt, project } = await setup(cooperative(), { testCommand: node('require("fs").writeFileSync("ran.txt","x");setTimeout(()=>{},60000)') }, {}, { testTimeoutMs: 500 });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.blockedDetail).toMatchObject({ code: 'check_unavailable' });
    rt.orchestrator.resume(item.id, 'orqestria:project-owner', undefined, { recoveryAdvice: 'A reviewer verifies the route instead', standIn: { criteria: [0], verification: 'Read the health route and its test, and call it' } });
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('completed');
    expect(finished(rt, project.id).at(-1)).toMatchObject({ result: 'stood_in', passed: true });
    expect(rt.orchestrator.attempts(run.id).filter((a) => a.phase === 'testing').at(-1)!.outcome).toBe('tests stood in by an independent review');
  });

  it('refuses a stand-in for a check that ran and failed: that is the code’s to fix', async () => {
    const { rt, project } = await setup(cooperative(), { testCommand: FAILS });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 1 } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.blockedDetail).toMatchObject({ code: 'tests_rounds' });
    expect(() => rt.orchestrator.resume(item.id, 'orqestria:project-owner', undefined, { standIn: { criteria: [0], verification: 'Read it' } })).toThrow();
  });

  it('runs the project’s own command as typed over the one it finds', async () => {
    const { rt, project } = await setup(cooperative(), { testCommand: node('console.log("own command")') }, { 'package.json': JSON.stringify({ scripts: { test: 'exit 1' } }) });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('completed');
    expect(firstReport(rt, run.id, 'testing')).toContain('own command');
  });

  it('tells the developer how the task is checked', async () => {
    const prompts: string[] = [];
    const { rt, project } = await setup(cooperative({
      lead: (req) => {
        if (req.mode === 'workspace_write') prompts.push(req.prompt);
        writeFileSync(join(req.cwd, `${req.phase}.txt`), 'x\n');
        return { answer: 'done' };
      },
    }), {}, UNSAFE_LARAVEL);
    const item = customItem(rt, project.id, [{ type: 'implementation', tdd: true }, { type: 'testing' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(prompts[0]).toContain('is not run here because it resets the database it connects to');
    expect(prompts[0]).not.toContain('Work test first');
  });
});

describe('Test steps: where failing tests go back to', () => {
  /** Fixes the failure whichever code step is asked to, so the run can finish. */
  const fixesWhenToldTheTestsFailed = (only?: string): ScriptFn => {
    let written = 0;
    return cooperative({
      lead: (req) => {
        if (req.mode !== 'workspace_write') return { answer: `# ${req.phase}\n\nDone.` };
        if (req.prompt.includes('[major] tests') && (!only || req.phase === only)) writeFileSync(join(req.cwd, 'fixed.txt'), 'ok\n');
        else writeFileSync(join(req.cwd, `${req.phase}-${written++}.txt`), 'x\n');
        return { answer: 'done' };
      },
    });
  };

  it('goes back to implementation, never to documentation', async () => {
    const { rt, project } = await setup(fixesWhenToldTheTestsFailed(), { testCommand: PASSES_ONCE_FIXED });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'documentation' }, { type: 'regression' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    // Documentation sits between the code and the tests, and was the phase that failing tests used to reopen.
    expect(reopened(rt, project.id)).toEqual(['implementation']);
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('completed');
    expect(rt.orchestrator.attempts(run.id).map((a) => `${a.phase}:${a.state}`)).toEqual([
      'implementation:complete', 'documentation:complete', 'regression:failed',
      'implementation:complete', 'documentation:complete', 'regression:complete',
    ]);
  });

  it('goes back to the chosen code step', async () => {
    const { rt, project } = await setup(fixesWhenToldTheTestsFailed('fix'), { testCommand: PASSES_ONCE_FIXED });
    const item = customItem(rt, project.id, [{ type: 'fix' }, { type: 'implementation' }, { type: 'testing', tests: { onFail: 'fix' } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    // Implementation is the latest code step, so only the choice sends the run to Fix.
    expect(reopened(rt, project.id)).toEqual(['fix']);
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
  });

  it('goes back to the latest code step when the step says latest', async () => {
    const { rt, project } = await setup(fixesWhenToldTheTestsFailed('implementation'), { testCommand: PASSES_ONCE_FIXED });
    const item = customItem(rt, project.id, [{ type: 'fix' }, { type: 'implementation' }, { type: 'testing', tests: { onFail: 'latest' } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(reopened(rt, project.id)).toEqual(['implementation']);
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
  });
});

describe('Test steps: the tests the developer names for its change', () => {
  const PASSES = node('process.exit(0)');
  /** A lead that says which tests cover its change, and the prompts it got. */
  const naming = (argv: string[] | null) => {
    const prompts: string[] = [];
    return { prompts, script: cooperative({ lead: (req) => {
      if (req.phase === 'implementation') prompts.push(req.prompt);
      const block = argv ? `\n\n\`\`\`orqestria-affected-tests\n${JSON.stringify({ argv, covers: 'The health route' })}\n\`\`\`` : '';
      return { answer: `LEAD-SELF-SUMMARY: changed files${block}` };
    } }) };
  };

  it('does not let a developer-selected no-op replace a failing project check', async () => {
    const lead = naming(PASSES);
    // Fast feedback from the author cannot override the project's failing verification.
    const { rt, project } = await setup(lead.script, { testCommand: FAILS });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 1 } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(lead.prompts[0]).toContain('orqestria-affected-tests');
    expect(run.state).toBe('blocked');
    expect(run.blockedDetail).toMatchObject({ code: 'tests_rounds' });
    expect(finished(rt, project.id).some(event => event.result === 'failed' && JSON.stringify(event.command) === JSON.stringify(FAILS))).toBe(true);
    expect(rt.workItems.get(item.id).evidence.filter(entry => entry.kind === 'test')).toEqual([]);
  });

  it('still fails on the named tests when they fail: the host judges by its own run', async () => {
    const lead = naming(FAILS);
    const { rt, project } = await setup(lead.script, { testCommand: PASSES });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 1 } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.blockedDetail).toMatchObject({ code: 'tests_rounds' });
    expect(finished(rt, project.id).every((e) => JSON.stringify(e.command) === JSON.stringify(FAILS))).toBe(true);
  });

  it('reuses an unchanged project check when the developer names the same command', async () => {
    const command = node('console.log("project-check")');
    const lead = naming(command);
    const { rt, project } = await setup(lead.script, { testCommand: command });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]);
    let executions = 0;
    const realRunProgram = (rt.orchestrator as unknown as { runProgram: (...args: unknown[]) => Promise<unknown> }).runProgram;
    Object.defineProperty(rt.orchestrator, 'runProgram', { value: async (...args: unknown[]) => {
      if (args[0] === process.execPath) executions++;
      return realRunProgram(...args);
    } });
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(executions).toBe(1);
    expect(finished(rt, project.id)).toEqual([expect.objectContaining({ command, scope: 'all', result: 'passed' })]);
  });

  it('runs a newly required typecheck instead of reusing an older green receipt', async () => {
    let requireTypecheck: (() => void) | undefined;
    const base = cooperative();
    const { rt, project } = await setup(async req => {
      if (req.role === 'reviewer') requireTypecheck?.();
      return base(req);
    }, { testCommand: PASSES, typecheckCommand: false });
    requireTypecheck = () => {
      rt.projects.update(project.id, { settings: { ...rt.projects.get(project.id).settings, typecheckCommand: FAILS } }, 'u');
      requireTypecheck = undefined;
    };
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 1 } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedDetail).toMatchObject({ code: 'tests_rounds' });
    expect(firstReport(rt, run.id, 'testing')).toContain('exit 1');
  });

  it('retries the same author check once on a busy machine, then runs project verification', async () => {
    const author = node('const fs=require("fs");if(fs.existsSync(".author-retry-marker"))console.log("author-green");else{fs.writeFileSync(".author-retry-marker","");setTimeout(()=>{},60000)}');
    const projectCommand = node('console.log("project-green")');
    const lead = naming(author);
    const { rt, project } = await setup(lead.script, { testCommand: projectCommand }, { '.gitignore': '.author-retry-marker\n' }, { testTimeoutMs: 500, machineBusy: () => true });
    const work = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]);
    const commands: string[][] = [];
    const realRunProgram = (rt.orchestrator as unknown as { runProgram: (binary: string, args: string[], options: unknown) => Promise<unknown> }).runProgram;
    Object.defineProperty(rt.orchestrator, 'runProgram', { value: async (binary: string, args: string[], options: unknown) => {
      commands.push([binary, ...args]);
      return realRunProgram(binary, args, options);
    } });
    await rt.orchestrator.start(work.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(work.id)!.state).toBe('completed');
    expect(commands.filter(command => JSON.stringify(command) === JSON.stringify(author))).toHaveLength(2);
    expect(commands.filter(command => JSON.stringify(command) === JSON.stringify(projectCommand))).toHaveLength(1);
    expect(finished(rt, project.id)).toEqual([
      expect.objectContaining({ command: author, result: 'timed_out', retrying: true }),
      expect.objectContaining({ command: projectCommand, result: 'passed' }),
    ]);
  });

  it('runs the whole suite where the step asks for all tests, or where the person set the affected command', async () => {
    for (const [steps, settings] of [
      [[{ type: 'implementation' }, { type: 'testing', tests: { scope: 'all' } }], { testCommand: PASSES }],
      [[{ type: 'implementation' }, { type: 'testing' }], { testCommand: FAILS, testCommandAffected: PASSES }],
    ] as const) {
      const lead = naming(FAILS);
      const { rt, project } = await setup(lead.script, settings as Record<string, unknown>);
      const item = customItem(rt, project.id, steps as unknown as StepSettings[]);
      await rt.orchestrator.start(item.id, 'u');
      await rt.orchestrator.waitForIdle();
      // Not offered, and not used: the person's command or the full check wins.
      expect(lead.prompts[0]).not.toContain('orqestria-affected-tests');
      expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
      for (const rt2 of runtimes.splice(0)) rt2.close();
    }
  });
});

describe('Test steps: the same failure again', () => {
  // As a machine-bound test (a port, a system service): every try ends on the same lines, timings aside.
  const sameLine = node(`const fs=require("fs");if(fs.existsSync("implementation.txt")){console.error("× binds the local port " + Date.now() % 1000 + "ms");process.exit(1)}`);
  const otherLine = (name: string) => node(`const fs=require("fs");if(fs.existsSync("implementation.txt")){console.error("× case ${name}");process.exit(1)}`);
  const blockedTwice = async (first: string[], second: string[]) => {
    const { rt, project } = await setup(cooperative({ lead: (req) => {
      if (req.phase === 'implementation') writeFileSync(join(req.cwd, 'implementation.txt'), 'x\n');
      return { answer: 'LEAD-SELF-SUMMARY: changed files' };
    } }), { testCommand: first });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 1 } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.blockedDetail).toMatchObject({ code: 'tests_rounds' });
    expect(rt.orchestrator.testsFailedAgain(rt.orchestrator.latestRun(item.id)!.id)).toBe(false);
    rt.projects.update(project.id, { settings: { ...project.settings, testCommand: second } }, 'test');
    rt.orchestrator.resume(item.id, 'u', undefined, { restart: true });
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.blockedDetail).toMatchObject({ code: 'tests_rounds' });
    return rt.orchestrator.testsFailedAgain(run.id);
  };

  it('is known when the item stops twice in a row on the same failing lines', async () => {
    expect(await blockedTwice(sameLine, sameLine)).toBe(true);
  });

  it('can still end with open points while it waits on a task agents opened for an obstacle, not on one a person made', async () => {
    const { rt, project } = await setup(cooperative({ lead: (req) => {
      if (req.phase === 'implementation') writeFileSync(join(req.cwd, 'implementation.txt'), 'x\n');
      return { answer: 'LEAD-SELF-SUMMARY: changed files' };
    } }), { testCommand: sameLine });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 1 } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.mayLeaveOpen(item.id)).toBe(true);
    // As recovery waited on a task it opened for the obstacle: what that task would solve is the open point.
    const obstacle = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Restore the test machine', source: 'agent' }, 'test');
    rt.workItems.addDependency(item.id, obstacle.id);
    expect(rt.orchestrator.mayLeaveOpen(item.id)).toBe(true);
    // Work a person put before it still holds it.
    const own = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Agree the API', source: 'user' }, 'test');
    rt.workItems.addDependency(item.id, own.id);
    expect(rt.orchestrator.mayLeaveOpen(item.id)).toBe(false);
  });

  it('is not when the second stop fails on something else', async () => {
    expect(await blockedTwice(otherLine('totals'), otherLine('dates'))).toBe(false);
  });
});

describe('Test steps: a failure the default branch already has', () => {
  // As a broken import on main fails every task's typecheck: the base commit carries `broken.txt`.
  const brokenOnBase = (extra = '') => node(`const fs=require("fs");if(fs.existsSync("broken.txt")){console.error("src/chat/rounds.ts(7,10): error TS2305: Module has no exported member 'recordSources'.");${extra}process.exit(2)}process.exit(0)`);
  const run = async (command: string[]) => {
    const prompts: Array<{ cwd: string; prompt: string }> = [];
    const { rt, project } = await setup(cooperative({ lead: (req) => {
      if (req.phase === 'implementation') { prompts.push({ cwd: req.cwd, prompt: req.prompt }); writeFileSync(join(req.cwd, 'implementation.txt'), 'docs\n'); }
      return { answer: 'LEAD-SELF-SUMMARY: changed files' };
    } }), { testCommand: command }, { 'broken.txt': 'x\n' });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 1 } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    // The repair task it opens starts by itself: only this item's own rounds count here.
    const own = rt.worktrees.forWorkItem(item.id)?.path;
    return { rt, project, item, leadPrompts: prompts.filter((p) => p.cwd === own).map((p) => p.prompt), run: rt.orchestrator.latestRun(item.id)! };
  };

  it('tells the developer once that its base fails the same way, then goes on and opens one repair task for the default branch', async () => {
    const { rt, project, item, leadPrompts, run: latest } = await run(brokenOnBase());
    expect(latest.blockedDetail?.code).not.toBe('tests_rounds');
    // The work, and one round told the failure is the base's: a task whose work is that fix still gets to do it.
    expect(leadPrompts).toHaveLength(2);
    expect(leadPrompts[1]).toContain('If making it pass is not part of this task, change nothing for it');
    const testing = rt.orchestrator.attempts(latest.id).findLast((a) => a.phase === 'testing')!;
    expect(testing).toMatchObject({ state: 'complete', outcome: 'the check fails on the default branch too; this change did not cause it' });
    expect(rt.orchestrator.artifact(testing.artifactId!).content).toContain('error TS2305');
    const repairs = rt.workItems.list(project.id).filter((other) => other.id !== item.id);
    expect(repairs).toHaveLength(1);
    expect(repairs[0]!.description).toContain('error TS2305');
  });

  it('compares with the base also when the protection refused the suite something: the same failure there is the base’s', async () => {
    const leadPrompts: string[] = [];
    const { rt, project } = await setup(cooperative({ lead: (req) => {
      if (req.phase === 'implementation') { leadPrompts.push(req.prompt); writeFileSync(join(req.cwd, 'implementation.txt'), 'docs\n'); }
      return { answer: 'LEAD-SELF-SUMMARY: changed files' };
    } }), { testCommand: brokenOnBase() }, { 'broken.txt': 'x\n' });
    const realRunProgram = (rt.orchestrator as unknown as { runProgram: (binary: string, args: string[], options: unknown) => Promise<{ exitCode: number | null }> }).runProgram;
    // Every run of the suite, the base's too, is refused the same read, as the isolated runner reports it.
    Object.defineProperty(rt.orchestrator, 'runProgram', { value: async (binary: string, args: string[], options: unknown) => {
      const result = await realRunProgram(binary, args, options);
      return result.exitCode ? { ...result, blocked: ['see ~/.ssh'] } : result;
    } });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 1 } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const latest = rt.orchestrator.latestRun(item.id)!;
    expect(latest.blockedDetail?.code).not.toBe('tests_rounds');
    // Told once that the failure is the base's, then the check counts as the base's: no further fix rounds.
    expect(leadPrompts.some((prompt) => prompt.includes('If making it pass is not part of this task, change nothing for it'))).toBe(true);
    const testing = rt.orchestrator.attempts(latest.id).findLast((a) => a.phase === 'testing')!;
    expect(testing).toMatchObject({ state: 'complete', outcome: 'the check fails on the default branch too; this change did not cause it' });
    expect(rt.workItems.list(project.id).filter((other) => other.id !== item.id)).toHaveLength(1);
  });

  it('asks the default branch as it is now when the commit the work started from fails before the same check', async () => {
    // Orqestria Finance 2026-12-15: a task's start commit failed an earlier step (a compile the default branch has fixed
    // since), so it never reached the two tests the task failed; the default branch, which fails exactly those, was not asked.
    const failing = node('const fs=require("fs");if(fs.existsSync("early.txt")){console.error("compile failed: early step");process.exit(2)}if(fs.existsSync("broken.txt")){console.error("src/chat/rounds.ts(7,10): error TS2305: Module has no exported member \'recordSources\'.");process.exit(2)}process.exit(0)');
    const prompts: Array<{ cwd: string; prompt: string }> = [];
    let repo = '';
    const commit = (args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd: repo });
    const { rt, project } = await setup(cooperative({ lead: (req) => {
      if (req.phase === 'implementation') {
        prompts.push({ cwd: req.cwd, prompt: req.prompt });
        // The work fixes the early step in its own folder; meanwhile the default branch fixes it too.
        rmSync(join(req.cwd, 'early.txt'), { force: true });
        writeFileSync(join(req.cwd, 'implementation.txt'), 'docs\n');
        if (existsSync(join(repo, 'early.txt'))) { commit(['rm', '-q', 'early.txt']); commit(['commit', '-q', '-m', 'fix the early step']); }
      }
      return { answer: 'LEAD-SELF-SUMMARY: changed files' };
    } }), { testCommand: failing }, { 'broken.txt': 'x\n', 'early.txt': 'x\n' });
    repo = project.repoPath;
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 1 } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const latest = rt.orchestrator.latestRun(item.id)!;
    expect(latest.blockedDetail?.code).not.toBe('tests_rounds');
    const testing = rt.orchestrator.attempts(latest.id).findLast((a) => a.phase === 'testing')!;
    expect(testing).toMatchObject({ state: 'complete', outcome: 'the check fails on the default branch too; this change did not cause it' });
    const own = rt.worktrees.forWorkItem(item.id)?.path;
    expect(prompts.filter((p) => p.cwd === own)[1]?.prompt).toContain('If making it pass is not part of this task, change nothing for it');
  });

  it('still sends back a failure the change added on top of the inherited one', async () => {
    const { leadPrompts, run: latest } = await run(brokenOnBase('if(fs.existsSync("implementation.txt"))console.error("src/docs.ts(1,1): error TS1005: the change broke this.");'));
    expect(latest.blockedDetail).toMatchObject({ code: 'tests_rounds' });
    expect(leadPrompts).toHaveLength(2);
    expect(leadPrompts[1]).not.toContain('If making it pass is not part of this task');
  });

  it('starts the repair task by itself and holds it to the check: the failure is its to fix', async () => {
    const { rt, project, item } = await run(brokenOnBase());
    const repair = rt.workItems.list(project.id).find((other) => other.id !== item.id)!;
    const testing = rt.orchestrator.attempts(rt.orchestrator.latestRun(repair.id)!.id).find((a) => a.phase === 'testing')!;
    expect(testing).toMatchObject({ state: 'failed', outcome: 'tests failed' });
  });
});

describe('Test steps: what this machine cannot run', () => {
  // The owner (2026-12-16): tests this machine refuses (a sandbox inside the sandbox) brought a card in every round. Once
  // such a failure was left open on the project, the same failure later goes on as that open point by itself.
  it('remembers a failure the protection caused once it was left open, and lets the next work go on with it', async () => {
    const leadPrompts: string[] = [];
    const refusedSuite = node('const fs=require("fs");if(fs.existsSync("implementation.txt")){console.error("FAIL test/isolation.test.ts > starts the model in its own sandbox\\nError: sandbox_apply: Operation not permitted");process.exit(1)}process.exit(0)');
    const { rt, project } = await setup(cooperative({ lead: (req) => {
      if (req.phase === 'implementation') { leadPrompts.push(req.prompt); writeFileSync(join(req.cwd, 'implementation.txt'), `round ${leadPrompts.length}\n`); }
      return { answer: 'LEAD-SELF-SUMMARY: changed files' };
    } }), { testCommand: refusedSuite });
    const realRunProgram = (rt.orchestrator as unknown as { runProgram: (binary: string, args: string[], options: unknown) => Promise<{ exitCode: number | null }> }).runProgram;
    Object.defineProperty(rt.orchestrator, 'runProgram', { value: async (binary: string, args: string[], options: unknown) => {
      const result = await realRunProgram(binary, args, options);
      return result.exitCode ? { ...result, blocked: ['spawn /usr/bin/sandbox-exec'] } : result;
    } });
    const first = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 1 } }]);
    await rt.orchestrator.start(first.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(first.id)?.blockedDetail).toMatchObject({ code: 'tests_rounds', blocked: ['spawn /usr/bin/sandbox-exec'] });
    // The person (or autonomy) leaves it open: the work is done apart from what this machine refuses.
    expect(rt.orchestrator.continueWithOpenPoints(first.id, 'person')).toMatchObject({ gate: 'tests' });
    await rt.orchestrator.waitForIdle();
    const before = leadPrompts.length;
    const second = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 1 } }]);
    await rt.orchestrator.start(second.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(second.id)!;
    expect(run.blockedDetail?.code).not.toBe('tests_rounds');
    // No fix round for it: one implementation, and the check went on with the open point.
    expect(leadPrompts.length - before).toBe(1);
    expect(rt.orchestrator.attempts(run.id).findLast((a) => a.phase === 'testing')).toMatchObject({ state: 'complete' });
    expect(rt.orchestrator.getRun(run.id).openPoints?.some((point) => point.gate === 'tests')).toBe(true);
  });

  // 2026-12-16: once refused system services were named too, every npm run's routine lookups (launch services, DNS
  // configuration) stood beside an ordinary failing test as a possible machine cause, and the work waited for access.
  it('does not put a failing test down to the system services every run is refused', async () => {
    const suite = node('const fs=require("fs");if(fs.existsSync("implementation.txt")){console.error("FAIL test/totals.test.ts > adds the month");process.exit(1)}process.exit(0)');
    const { rt, project } = await setup(cooperative({ lead: (req) => {
      if (req.phase === 'implementation') writeFileSync(join(req.cwd, 'implementation.txt'), 'changed\n');
      return { answer: 'LEAD-SELF-SUMMARY: changed files' };
    } }), { testCommand: suite });
    const realRunProgram = (rt.orchestrator as unknown as { runProgram: (binary: string, args: string[], options: unknown) => Promise<{ exitCode: number | null }> }).runProgram;
    Object.defineProperty(rt.orchestrator, 'runProgram', { value: async (binary: string, args: string[], options: unknown) => {
      const result = await realRunProgram(binary, args, options);
      return result.exitCode ? { ...result, blocked: ['mach-lookup com.apple.coreservices.launchservicesd', 'mach-lookup com.apple.SystemConfiguration.DNSConfiguration'] } : result;
    } });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 1 } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const detail = rt.orchestrator.latestRun(item.id)?.blockedDetail;
    expect(detail).toMatchObject({ code: 'tests_rounds' });
    expect(detail).not.toHaveProperty('blocked');
  });

  it('still sends back a failure that is new, even with the protection refusing the same thing', async () => {
    let later = false;
    const suite = node('const fs=require("fs");const n=fs.existsSync("implementation.txt")?fs.readFileSync("implementation.txt","utf8").trim():"";if(n){console.error(n==="later"?"FAIL test/totals.test.ts > adds the month":"FAIL test/isolation.test.ts > starts the model in its own sandbox");process.exit(1)}process.exit(0)');
    const { rt, project } = await setup(cooperative({ lead: (req) => {
      if (req.phase === 'implementation') writeFileSync(join(req.cwd, 'implementation.txt'), later ? 'later\n' : 'first\n');
      return { answer: 'LEAD-SELF-SUMMARY: changed files' };
    } }), { testCommand: suite });
    const realRunProgram = (rt.orchestrator as unknown as { runProgram: (binary: string, args: string[], options: unknown) => Promise<{ exitCode: number | null }> }).runProgram;
    Object.defineProperty(rt.orchestrator, 'runProgram', { value: async (binary: string, args: string[], options: unknown) => {
      const result = await realRunProgram(binary, args, options);
      return result.exitCode ? { ...result, blocked: ['spawn /usr/bin/sandbox-exec'] } : result;
    } });
    const first = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 1 } }]);
    await rt.orchestrator.start(first.id, 'u');
    await rt.orchestrator.waitForIdle();
    rt.orchestrator.continueWithOpenPoints(first.id, 'person');
    await rt.orchestrator.waitForIdle();
    later = true;
    const second = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 1 } }]);
    await rt.orchestrator.start(second.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(second.id)?.blockedDetail).toMatchObject({ code: 'tests_rounds' });
  });
});

describe('Test steps: fix attempts', () => {
  const alwaysFailing = async (steps: StepSettings[], policy: { reviewRounds?: number } = {}, settings: Record<string, unknown> = {}) => {
    const { rt, project } = await setup(cooperative(), { testCommand: FAILS, ...settings });
    const item = customItem(rt, project.id, steps, policy);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    return { run, attempts: rt.orchestrator.attempts(run.id).map((a) => `${a.phase}:${a.state}`) };
  };

  it('stops after the step’s fix attempts, which win over the Board setting', async () => {
    const { run, attempts } = await alwaysFailing([{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 1 } }]);
    // The reason goes with its code, so the task modal says it in the page's language.
    expect(run).toMatchObject({ state: 'blocked', blockedReason: 'Tests still fail after 1 fix rounds', blockedDetail: { code: 'tests_rounds', rounds: 1 } });
    // Two failures, both in this one run: its rounds say it, no count over runs is added.
    expect(run.blockedDetail).not.toHaveProperty('tries');
    // The code, one fix round, and the tests failing after each: the Board default of 3 rounds would make it more.
    // The item sets no review rounds here, so the step’s value is the one in force.
    expect(attempts).toEqual(['implementation:complete', 'testing:failed', 'implementation:complete', 'testing:failed']);
  });

  it('names what the protection refused the failing suite, to the developer and in the block, so the cause can be the machine', async () => {
    const leadPrompts: string[] = [];
    // The change brings the failure: the commit the work started from passes, so the refusals stay the recovery's to weigh.
    const { rt, project } = await setup(cooperative({ lead: (req) => {
      if (req.phase === 'implementation') { leadPrompts.push(req.prompt); writeFileSync(join(req.cwd, 'implementation.txt'), 'x\n'); }
      return { answer: 'LEAD-SELF-SUMMARY: changed files' };
    } }), { testCommand: node(`if (require('fs').existsSync('implementation.txt')) process.exit(1)`) });
    const realRunProgram = (rt.orchestrator as unknown as { runProgram: (binary: string, args: string[], options: unknown) => Promise<{ exitCode: number | null; stderr: string }> }).runProgram;
    // As the isolated runner reports a failed run (providerProbe.ts): the list, and its line in the output.
    Object.defineProperty(rt.orchestrator, 'runProgram', { value: async (binary: string, args: string[], options: unknown) => {
      const result = await realRunProgram(binary, args, options);
      return result.exitCode === 1 ? { ...result, blocked: ['write ~/Library/Caches/electron'], stderr: `${result.stderr}\n${m.srv_ssh_isolation_blocked({ list: 'write ~/Library/Caches/electron' })}` } : result;
    } });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 1 } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run).toMatchObject({ state: 'blocked', blockedDetail: { code: 'tests_rounds', rounds: 1, blocked: ['write ~/Library/Caches/electron'] } });
    expect(run.blockedReason).toContain('write ~/Library/Caches/electron');
    expect(leadPrompts[1]).toContain('write ~/Library/Caches/electron');
  });

  // A browser the protection would not let start is the project's setting, the person's to change: asked once, never a fix round.
  it('asks to allow desktop apps when the protection refused a browser its system services, and goes on when they are allowed', async () => {
    const leadPrompts: string[] = [];
    const { rt, project } = await setup(cooperative({ lead: (req) => { if (req.phase === 'implementation') leadPrompts.push(req.prompt); return { answer: 'LEAD-SELF-SUMMARY: changed files' }; } }), { testCommand: FAILS });
    const realRunProgram = (rt.orchestrator as unknown as { runProgram: (binary: string, args: string[], options: { desktopApps?: boolean }) => Promise<{ exitCode: number | null; stderr: string }> }).runProgram;
    const refused = ['mach-lookup com.apple.windowserver.active', 'mach-lookup org.chromium.Chromium.MachPortRendezvousServer.4242'];
    let allowedRuns = 0;
    Object.defineProperty(rt.orchestrator, 'runProgram', { value: async (binary: string, args: string[], options: { desktopApps?: boolean }) => {
      if (binary === process.execPath && options.desktopApps) { allowedRuns++; return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1, timedOut: false, cancelled: false }; }
      const result = await realRunProgram(binary, args, options);
      return result.exitCode === 1 ? { ...result, blocked: refused } : result;
    } });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 3 } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)).toMatchObject({ state: 'blocked', blockedDetail: { code: 'tests_desktop_apps', refused } });
    expect(leadPrompts).toHaveLength(1);
    rt.boardSettings.save(project.id, { desktopApps: true }, 'person');
    rt.orchestrator.resumeForDesktopApps(project.id, 'person');
    await rt.orchestrator.waitForIdle();
    expect(allowedRuns).toBeGreaterThan(0);
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('keeps a failure a fix round when desktop apps are allowed already, or when nothing a browser needs was refused', async () => {
    const { rt, project } = await setup(cooperative({ lead: () => ({ answer: 'LEAD-SELF-SUMMARY: changed files' }) }), { testCommand: FAILS });
    const realRunProgram = (rt.orchestrator as unknown as { runProgram: (binary: string, args: string[], options: unknown) => Promise<{ exitCode: number | null; stderr: string }> }).runProgram;
    Object.defineProperty(rt.orchestrator, 'runProgram', { value: async (binary: string, args: string[], options: unknown) => {
      const result = await realRunProgram(binary, args, options);
      return result.exitCode === 1 ? { ...result, blocked: ['mach-lookup com.apple.windowserver.active'] } : result;
    } });
    rt.boardSettings.save(project.id, { desktopApps: true }, 'person');
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 1 } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.blockedDetail).toMatchObject({ code: 'tests_rounds' });
  });

  it('tells the developer when the check ended exactly as before, and stops at the third identical result', async () => {
    const leadPrompts: string[] = [];
    const { rt, project } = await setup(cooperative({ lead: (req) => { if (req.phase === 'implementation') leadPrompts.push(req.prompt); return { answer: 'LEAD-SELF-SUMMARY: changed files' }; } }), { testCommand: FAILS });
    // Five rounds allowed: the identical result ends it sooner.
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 5 } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run).toMatchObject({ state: 'blocked', blockedDetail: { code: 'tests_rounds', rounds: 2 } });
    // The work, a fix, and one more fix told that its predecessor changed nothing.
    expect(leadPrompts).toHaveLength(3);
    expect(leadPrompts[1]).not.toContain('SAME RESULT AS THE LAST ROUND');
    expect(leadPrompts[2]).toContain('SAME RESULT AS THE LAST ROUND');
  });

  it('gives the way forward chosen after the rounds ran out to the developer, not to the tests', async () => {
    const leadPrompts: string[] = [];
    const { rt, project } = await setup(cooperative({ lead: (req) => { if (req.phase === 'implementation') leadPrompts.push(req.prompt); return { answer: 'LEAD-SELF-SUMMARY: changed files' }; } }), { testCommand: FAILS });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 1 } }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.blockedDetail).toMatchObject({ code: 'tests_rounds' });
    const before = leadPrompts.length;
    rt.orchestrator.resume(item.id, 'orqestria:project-owner', undefined, { recoveryAdvice: 'Load the ledger fixture before the totals are compared' });
    await rt.orchestrator.waitForIdle();
    // The advice reached a developer run; before, the tests simply ran again on unchanged work.
    expect(leadPrompts.length).toBeGreaterThan(before);
    expect(leadPrompts[before]).toContain('Load the ledger fixture before the totals are compared');
  });

  it('lets the item’s review rounds win over the step’s fix attempts', async () => {
    const { run, attempts } = await alwaysFailing([{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: 1 } }], { reviewRounds: 2 });
    expect(run.blockedReason).toMatch(/^Tests still fail after 2 fix rounds/);
    // The code and two fix rounds: the step’s one round would have stopped after the first.
    expect(attempts.filter((a) => a === 'implementation:complete')).toHaveLength(3);
  });

  it('falls back to the item’s review rounds when the step sets no fix attempts', async () => {
    const { run, attempts } = await alwaysFailing([{ type: 'implementation' }, { type: 'testing', tests: { fixAttempts: null } }], { reviewRounds: 2 });
    expect(run.blockedReason).toMatch(/^Tests still fail after 2 fix rounds/);
    expect(attempts.filter((a) => a === 'implementation:complete')).toHaveLength(3);
  });
});


describe('Final verification follows executable changes in any phase', () => {
  it.each(['evidence/tests.txt', 'schema/generated.sql'])('repairs verification writing tracked %s before running the check again', async path => {
    let repairs = 0;
    const { rt, project } = await setup(cooperative({ lead: req => {
      if (req.mode === 'workspace_write') {
        repairs++;
        if (repairs === 2) {
          expect(req.prompt).toContain('Keep verification output separate');
          writeFileSync(join(req.cwd, 'check.cjs'), 'console.log("8 checks passed");');
        }
        writeFileSync(join(req.cwd, 'app.js'), 'export const ready = true;');
      }
      return { answer: 'Implemented the original requirements and preserved the observed output.' };
    } }), { testCommand: [process.execPath, 'check.cjs'] }, {
      [path]: 'original observation',
      'check.cjs': `require('fs').appendFileSync(${JSON.stringify(path)}, '\\nnew observation'); console.log('8 checks passed');`,
    });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }, { type: 'regression' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const blocked = rt.orchestrator.latestRun(item.id)!;
    expect(blocked.state).toBe('blocked');
    // Advice from the lead must reach a writing phase; rerunning the dirty check cannot repair it.
    rt.orchestrator.resume(item.id, 'orqestria:chat', undefined, { recoveryAdvice: 'Keep verification output separate; inspect and repair the check without discarding existing output.' });
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(repairs).toBe(2);
    const checks = rt.orchestrator.attempts(blocked.id).filter(a => ['testing', 'regression'].includes(a.phase) && a.state === 'complete');
    expect(checks).toHaveLength(2);
    const cwd = rt.worktrees.forWorkItem(item.id)!.path;
    expect(readFileSync(join(cwd, path), 'utf8')).toBe('original observation\nnew observation');
    expect((await git(cwd, ['diff', 'HEAD', '--'])).stdout).toBe('');
  });

  it('blocks rather than proving source rewritten by a passing test command', async () => {
    const { rt, project } = await setup(cooperative(), { testCommand: node('require("fs").appendFileSync("app.js", " changed during tests")') }, { 'app.js': 'original' });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedReason).toMatch(/source.*changed/i);
    expect(rt.workItems.get(item.id).evidence.filter(e => !e.invalidatedByAttempt && e.kind === 'test')).toEqual([]);
    expect(reopened(rt, project.id)).toEqual([]);
    rt.orchestrator.resume(item.id, 'person');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('blocked');
    expect(readFileSync(join(rt.worktrees.forWorkItem(item.id)!.path, 'app.js'), 'utf8')).toBe('original changed during tests');
  });

  it('refreshes verification revision after a person checkpoints changed source and resumes', async () => {
    const { rt, project } = await setup(cooperative(), { testCommand: node('require("fs").appendFileSync("app.js", " changed")') }, { 'app.js': 'original' });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }, { type: 'regression' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedReason).toMatch(/source.*changed/i);
    const cwd = rt.worktrees.forWorkItem(item.id)!.path;
    await git(cwd, ['add', 'app.js']);
    await git(cwd, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Reviewed manual fix']);
    const head = (await git(cwd, ['rev-parse', 'HEAD'])).stdout.trim();
    rt.projects.update(project.id, { settings: { testCommand: node('process.exit(0)') } }, 'test');
    rt.orchestrator.resume(item.id, 'person');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    const checked = rt.orchestrator.attempts(run.id).filter(a => ['testing', 'regression'].includes(a.phase) && a.state === 'complete');
    expect(checked).toHaveLength(2);
    for (const attempt of checked) expect(attempt.selection.checkedRevision).toBe(head);
  });

  it('keeps final verification through a reviewer-requested repair without replaying completed documentation', async () => {
    let leads = 0, docs = 0;
    let runtime!: Runtime;
    let projectId = '';
    const { rt, project } = await setup(async req => {
      if (req.role === 'reviewer') return { answer: req.phase === 'implementation' && leads === 2
        ? JSON.stringify({ verdict: 'changes_requested', summary: 'The repaired handler still throws.', findings: [{ severity: 'major', location: 'app.js:1', evidence: 'throw new Error("repair incomplete");', fix: 'Remove the unconditional exception from the repaired handler.' }] })
        : APPROVE };
      if (req.mode === 'workspace_write' && req.phase === 'implementation') {
        leads++;
        writeFileSync(join(req.cwd, 'app.js'), leads === 2 ? 'throw new Error("repair incomplete");' : 'export const ready = true;');
        if (leads >= 2) {
          mkdirSync(join(req.cwd, 'tools'), { recursive: true });
          writeFileSync(join(req.cwd, 'tools/check'), '#!/bin/sh\nexit 0\n');
          chmodSync(join(req.cwd, 'tools/check'), 0o755);
        }
      }
      if (req.phase === 'documentation') {
        docs++;
        writeFileSync(join(req.cwd, 'app.js'), 'export const documented = true;');
        runtime.projects.update(projectId, { settings: { testCommand: ['./tools/check'] } }, 'test');
      }
      return { answer: 'done' };
    }, { testCommand: node('process.exit(0)') });
    runtime = rt; projectId = project.id;
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }, { type: 'documentation' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('completed');
    expect(leads).toBe(3);
    expect(docs).toBe(1);
    expect(rt.orchestrator.attempts(run.id).filter(attempt => attempt.phase === 'implementation').slice(1).every(attempt => attempt.selection.finalVerification === true)).toBe(true);
  });

  it('credits the first real review approval after a failed fast check as recovery progress', async () => {
    let leads = 0;
    let runtime!: Runtime;
    let itemId = '';
    const old = '2026-01-01T00:00:00.000Z';
    const { rt, project } = await setup(cooperative({ lead: req => {
      if (req.mode === 'workspace_write') {
        leads++;
        writeFileSync(join(req.cwd, 'app.txt'), `revision ${leads}`);
        if (leads === 1) {
          const run = runtime.orchestrator.latestRun(itemId)!;
          runtime.db.prepare("UPDATE runs SET recovery_state = json_set(recovery_state, '$.ladder', json(?)) WHERE id = ?")
            .run(JSON.stringify({ causes: {}, startedAt: old, progressAt: old }), run.id);
        } else writeFileSync(join(req.cwd, 'prepared.txt'), 'ready');
      }
      return { answer: 'done' };
    } }), { testCommand: node('process.exit(require("fs").existsSync("prepared.txt") ? 0 : 1)') });
    runtime = rt;
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]); itemId = item.id;
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('completed');
    expect(rt.orchestrator.attempts(run.id).some(attempt => attempt.outcome === 'fast gate deferred to testing')).toBe(true);
    const stored = rt.db.prepare('SELECT recovery_state AS state FROM runs WHERE id = ?').get(run.id) as { state: string };
    expect(Date.parse(JSON.parse(stored.state).ladder.progressAt)).toBeGreaterThan(Date.parse(old));
  });

  it('preserves final verification when an unavailable final test is resumed', async () => {
    let docs = 0;
    let runtime!: Runtime;
    let projectId = '';
    const { rt, project } = await setup(cooperative({ lead: req => {
      if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, 'app.js'), req.phase);
      if (req.phase === 'documentation') {
        docs++;
        runtime.projects.update(projectId, { settings: { testCommand: ['/definitely-missing-orqestria-test'] } }, 'test');
      }
      return { answer: 'done' };
    } }), { testCommand: node('process.exit(0)') });
    runtime = rt; projectId = project.id;
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }, { type: 'documentation' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(rt.orchestrator.attempts(run.id).at(-1)!.selection.finalVerification).toBe(true);
    rt.projects.update(project.id, { settings: { testCommand: node('process.exit(0)') } }, 'test');
    rt.orchestrator.resume(item.id, 'person');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(docs).toBe(1);
    expect(rt.orchestrator.attempts(run.id).at(-1)!.selection.finalVerification).toBe(true);
  });

  it('reruns tests after documentation changes executable files, without rerunning documentation', async () => {
    let docCalls = 0;
    const { rt, project } = await setup(cooperative({ lead: req => {
      if (req.phase === 'documentation') {
        docCalls++;
        writeFileSync(join(req.cwd, 'check.cjs'), 'console.log("revised check")');
      } else if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, 'implementation.txt'), 'change');
      return { answer: 'done' };
    } }), { testCommand: [process.execPath, 'check.cjs'] }, { 'check.cjs': 'console.log("original check")' });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }, { type: 'documentation' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state, run.blockedReason ?? '').toBe('completed');
    expect(finished(rt, project.id)).toHaveLength(2);
    expect(docCalls).toBe(1);
    const last = rt.orchestrator.attempts(run.id).filter(a => a.phase === 'testing').at(-1)!;
    expect(rt.orchestrator.artifact(last.artifactId!).content).toContain('revised check');
    expect(rt.orchestrator.artifact(last.artifactId!).commitSha).toBeTruthy();
  });

  it('does not repeat tests for plain documentation changes', async () => {
    const { rt, project } = await setup(cooperative({ lead: req => {
      if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, req.phase === 'documentation' ? 'README.md' : 'app.js'), 'updated');
      return { answer: 'done' };
    } }), { testCommand: node('console.log("passed")') });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }, { type: 'documentation' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.state, rt.orchestrator.latestRun(item.id)!.blockedReason ?? '').toBe('completed');
    expect(finished(rt, project.id)).toHaveLength(1);
  });

  it('hands PRE-REVIEW TEST CHECK evidence to reviewers in classic templates (small, task, bug) without duplicating test execution', async () => {
    const { rt, backend, project } = await setup(cooperative({ lead: req => {
      if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, req.phase === 'documentation' ? 'README.md' : `${req.phase}.js`), 'export const ok = true;\n');
      return { answer: 'done' };
    } }), { testCommand: node('console.log("suite-green-42")') });
    const bugItem = rt.workItems.create({ projectId: project.id, type: 'bug', template: 'bug', title: 'Fix crash' }, 'u');
    let testExecutions = 0;
    const realRunProgram = (rt.orchestrator as unknown as { runProgram: (...args: unknown[]) => Promise<unknown> }).runProgram;
    Object.defineProperty(rt.orchestrator, 'runProgram', {
      value: async (...args: unknown[]) => {
        if (args[0] === process.execPath) testExecutions++;
        return realRunProgram(...args);
      },
    });
    await rt.orchestrator.start(bugItem.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(bugItem.id).state).toBe('done');
    const fixReviewers = backend.calls.filter(c => c.role === 'reviewer' && c.phase === 'fix');
    expect(fixReviewers.length).toBeGreaterThan(0);
    for (const call of fixReviewers) {
      expect(call.prompt).toContain('<<<PRE-REVIEW TEST CHECK');
      expect(call.prompt).toContain('suite-green-42');
    }
    // Executed once before review in `fix`, and reused by `regression` without re-running the test process.
    expect(testExecutions).toBe(1);
  });

  it('catches a failing package.json typecheck script in the Pre-Review Fast Gate with 0 reviewer calls, resumes the lead session, carries forward declared screens, and reuses the green receipt', async () => {
    let leadTurn = 0;
    const { rt, backend, project } = await setup(cooperative({
      lead: (req) => {
        if (req.phase !== 'implementation') return { answer: 'done' };
        leadTurn++;
        if (leadTurn === 1) {
          writeFileSync(join(req.cwd, 'broken.ts'), 'const x: number = "bad";\n');
          return {
            answer: 'Implemented.\n```orqestria-screens\n[{"path":"/dashboard","title":"Dashboard"}]\n```',
            sessionId: 'lead-typecheck-sess-1',
          };
        }
        writeFileSync(join(req.cwd, 'types-fixed.txt'), 'ok\n');
        // Turn 2 in the resumed CLI session only summarizes the compiler fix without repeating the screens fence.
        return { answer: 'Fixed the type error.', sessionId: 'lead-typecheck-sess-1' };
      },
    }), {}, {
      'package.json': JSON.stringify({
        scripts: {
          typecheck: 'node -e "const fs = require(\'fs\'); if (fs.existsSync(\'broken.ts\') && !fs.existsSync(\'types-fixed.txt\')) { console.error(\'TS2322: Type string is not assignable to number\'); process.exit(2); }"',
          test: 'node -e "console.log(\'unit-suite-passed\')"',
        },
      }),
    });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(rt.workItems.get(item.id).state).toBe('done');
    const leadCalls = backend.calls.filter((c) => c.role === 'lead' && c.phase === 'implementation');
    expect(leadCalls).toHaveLength(2);
    expect(leadCalls[1]!.resumeSessionId).toBe('lead-typecheck-sess-1');
    expect(leadCalls[1]!.prompt).toContain('TS2322');
    const reviewerCalls = backend.calls.filter((c) => c.role === 'reviewer' && c.phase === 'implementation');
    // 0 reviewer calls on the broken first attempt, 2 (both configured reviewers) on the fixed second attempt, and no first-round revision framing.
    expect(reviewerCalls).toHaveLength(2);
    for (const call of reviewerCalls) {
      expect(call.prompt).not.toContain('FINDINGS FROM THE PREVIOUS ROUND');
      expect(call.prompt).toContain('"/dashboard"');
    }
  });

  it('does not hold the reviewers responsible for what the test command left in the worktree', async () => {
    // A print run's checker writes its proof sheet beside the work: neither ignored nor anybody's change.
    const { rt, backend, project } = await setup(cooperative(), { testCommand: node('require("fs").writeFileSync("proof-sheet.out", "12 plates checked\\n")') });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(rt.workItems.get(item.id).state).toBe('done');
    const attempts = rt.orchestrator.attempts(rt.orchestrator.latestRun(item.id)!.id).filter((a) => a.phase === 'implementation');
    expect(attempts.map((a) => [a.state, a.outcome])).toEqual([['complete', expect.stringContaining('approved')]]);
    expect(backend.calls.filter((c) => c.role === 'lead' && c.phase === 'implementation')).toHaveLength(1);
    expect(rt.events.readAfter({ projectId: project.id }).filter((e) => e.type === 'worktree.checkpointed' && String(e.payload.message).startsWith('Review changes'))).toEqual([]);
  });

  it('still sends back what a reviewer changed beside the test command\'s leftovers', async () => {
    let touched = false;
    const base = cooperative();
    const { rt, project } = await setup(async (req) => {
      if (req.role !== 'reviewer') return base(req);
      if (!touched && req.phase === 'implementation') { touched = true; writeFileSync(join(req.cwd, 'plate-7-retouched.txt'), 'retouched by the checker\n'); }
      return { answer: APPROVE };
    }, { testCommand: node('require("fs").writeFileSync("proof-sheet.out", "12 plates checked\\n")') });
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }]);
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const attempts = rt.orchestrator.attempts(rt.orchestrator.latestRun(item.id)!.id).filter((a) => a.phase === 'implementation');
    expect(attempts[0]).toMatchObject({ state: 'revision_requested', outcome: expect.stringContaining('reviewers changed the work') });
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('keeps prior reviewer findings and the last reviewed artifact baseline when an intermediate attempt fails the Pre-Review Fast Gate', async () => {
    let leadTurn = 0;
    let reviewerTurn = 0;
    const { rt, backend, project } = await setup(
      async (req) => {
        if (req.role === 'reviewer') {
          reviewerTurn++;
          return {
            answer: reviewerTurn === 1
              ? JSON.stringify({
                  verdict: 'changes_requested',
                  summary: 'Missing guard in feature.ts',
                  findings: [{ severity: 'major', kind: 'fix', cause: 'code', location: 'feature.ts:10', evidence: 'Missing input guard in feature.ts', fix: 'Add input guard' }],
                })
              : APPROVE,
          };
        }
        leadTurn++;
        if (leadTurn === 1) {
          // Attempt 1: tests pass, reviewer requests changes (F1: Missing input guard in feature.ts).
          writeFileSync(join(req.cwd, 'feature.ts'), 'export const v = 1;\n');
          writeFileSync(join(req.cwd, 'test-ok.txt'), 'ok\n');
          return { answer: 'Attempt 1', sessionId: 'lead-sess-1' };
        }
        if (leadTurn === 2) {
          // Attempt 2: addresses F1 in feature.ts, but breaks the test suite -> Fast Gate catches it with 0 reviewer calls.
          writeFileSync(join(req.cwd, 'feature.ts'), 'export const v = 2; // guarded\n');
          writeFileSync(join(req.cwd, 'test-broken.txt'), 'broken\n');
          return { answer: 'Attempt 2', sessionId: 'lead-sess-1' };
        }
        // Attempt 3: fixes the broken test.
        writeFileSync(join(req.cwd, 'test-fixed.txt'), 'fixed\n');
        return { answer: 'Attempt 3', sessionId: 'lead-sess-1' };
      },
      {
        testCommand: node('process.exit(!require("fs").existsSync("test-broken.txt") || require("fs").existsSync("test-fixed.txt") ? 0 : 1)'),
      },
    );
    const item = customItem(rt, project.id, [{ type: 'implementation' }, { type: 'testing' }], { reviewRounds: 3 });
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(rt.workItems.get(item.id).state).toBe('done');
    const reviewerCalls = backend.calls.filter((c) => c.role === 'reviewer' && c.phase === 'implementation');
    // 2 reviewers ran on Attempt 1 and 2 on Attempt 3 (4 total); 0 reviewers ran on broken Attempt 2.
    expect(reviewerCalls).toHaveLength(4);
    // On Attempt 3 (calls 2 and 3), the reviewers still see F1 from Attempt 1 and the diff since Attempt 1 (including feature.ts).
    for (const call of reviewerCalls.slice(2)) {
      expect(call.prompt).toContain('Missing input guard in feature.ts');
      expect(call.prompt).toContain('+export const v = 2; // guarded');
    }
  });
});
