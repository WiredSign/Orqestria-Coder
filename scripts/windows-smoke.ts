/**
 * The Windows smoke test (design spec §10; the `smoke` job of .github/workflows/windows.yml). It
 * drives the real server through its HTTP API, as the UI would, on a fresh Windows machine:
 *
 *   node --disable-warning=ExperimentalWarning scripts/windows-smoke.ts                    (CI)
 *   node --disable-warning=ExperimentalWarning scripts/windows-smoke.ts --i-understand-this-installs-clis
 *
 *   1. starts `orqestria start` with its data folder at %USERPROFILE%\orq-smoke (temp folders are
 *      forbidden), then runs `orqestria doctor`;
 *   2. GET /api/setup: the platform is win32 and Git is found;
 *   3. installs Claude Code, Codex and Antigravity with their official installers (POST
 *      /api/setup/install, polled to `succeeded`, retried once), then each probe reports the CLI
 *      installed with a version, and the log records where each binary is. Nothing signs in and no
 *      model is called;
 *   4. creates a new project under %USERPROFILE%\orq-smoke-projects (POST /api/setup/project);
 *   5. restarts the server with fake `claude`, `codex` and `agy` first on PATH
 *      (scripts/windows-smoke/fakes, behind npm-style .cmd shims): one work item runs to Done in its
 *      worktree, one is cancelled while its agent runs, and one whose agent writes into the
 *      checkout stops at the run guard's approval;
 *   6. no fake process is left (tasklist), and worktree reconcile reports nothing missing.
 *
 * It stops at the first failure with a non-zero exit, naming the step and printing the tail of the
 * server log. Logs go to .scratch/windows-smoke/logs (the CI job keeps them).
 *
 * It installs the real CLIs into the profile it runs in and deletes %USERPROFILE%\orq-smoke and
 * %USERPROFILE%\orq-smoke-projects first, so it is meant for a CI runner that is thrown away. On
 * Windows it refuses to run unless CI is set (GitHub Actions sets it) or it is given
 * --i-understand-this-installs-clis. `--off-windows` runs steps 1, 2, 4, 5 and 6 on macOS or Linux, in
 * .scratch/windows-smoke/profile, to try the script itself: it installs nothing and skips the
 * run guard item (the guard acts on Windows only).
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { windowsPowerShellEnv } from '../packages/providers/src/index.ts';
import { writeFakeCli } from '../packages/providers/test/fakeCli.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WINDOWS = process.platform === 'win32';
const OFF_WINDOWS = process.argv.includes('--off-windows');
if (!WINDOWS && !OFF_WINDOWS) {
  console.error('The Windows smoke test runs on Windows (use --off-windows to try it here without installs or the run guard).');
  process.exit(2);
}
if (WINDOWS && !process.env.CI && !process.argv.includes('--i-understand-this-installs-clis')) {
  console.error([
    'The Windows smoke test installs Claude Code, Codex and Antigravity into this Windows profile and deletes',
    '%USERPROFILE%\\orq-smoke and %USERPROFILE%\\orq-smoke-projects. It is meant for a CI runner that is thrown away.',
    'To run it here anyway: node --disable-warning=ExperimentalWarning scripts/windows-smoke.ts --i-understand-this-installs-clis',
  ].join('\n'));
  process.exit(2);
}

const WORK = join(ROOT, '.scratch', 'windows-smoke');
const LOGS = join(WORK, 'logs');
const FAKE_SOURCES = join(ROOT, 'scripts', 'windows-smoke', 'fakes');
const FAKES = join(WORK, 'fakes');
const STATE = join(WORK, 'state');
const PROFILE = WINDOWS ? homedir() : join(WORK, 'profile');
const HOME = join(PROFILE, 'orq-smoke');
const PROJECTS = join(PROFILE, 'orq-smoke-projects');
const SYSTEM32 = join(process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:\\Windows', 'System32');

const CLIS = ['claude-code', 'codex', 'antigravity'] as const;
type Cli = (typeof CLIS)[number];
const FAKE_NAME: Record<Cli, string> = { 'claude-code': 'claude', codex: 'codex', antigravity: 'agy' };
/** fake.js: the version every fake reports, and the file a SMOKE-WRITE-CHECKOUT lead writes. */
const FAKE_VERSION = '0.0.0-orqestria-smoke';
const CHECKOUT_FILE = 'written-by-smoke-agent.txt';

// ------------------------------------------------------------------ output

function log(message: string): void {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${message}`;
  console.log(line);
  appendFileSync(join(LOGS, 'smoke.log'), `${line}\n`);
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Polls until `probe` returns something other than null or undefined. */
async function waitFor<T>(what: string, probe: () => Promise<T | null | undefined> | T | null | undefined, timeoutMs: number, intervalMs = 1000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null && value !== undefined) return value;
    if (Date.now() > until) throw new Error(`timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${what}`);
    await sleep(intervalMs);
  }
}

/** Windows paths compared as Windows does: case and slash direction do not matter. */
const norm = (path: string) => (WINDOWS ? path.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() : path.replace(/\/+$/, ''));
const inside = (path: string, folder: string) => norm(path).startsWith(`${norm(folder)}${WINDOWS ? '\\' : '/'}`);

// ------------------------------------------------------------------ the server and its API

let server: ChildProcess | null = null;
let serverLog = '';
let serverStarts = 0;
let port = 0;
let token = '';

async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer().once('error', fail).listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address() as { port: number };
      probe.close(() => done(free));
    });
  });
}

async function startServer(env: NodeJS.ProcessEnv): Promise<void> {
  serverStarts += 1;
  // A fresh port each time: the one a killed server listened on may not be free again at once on Windows.
  port = await freePort();
  serverLog = join(LOGS, `server-${serverStarts}.log`);
  const out = openSync(serverLog, 'a');
  const child = spawn(process.execPath, [join(ROOT, 'bin', 'orqestria.mjs'), 'start', '--home', HOME, '--port', String(port)], {
    cwd: ROOT, env, stdio: ['ignore', out, out], windowsHide: true,
  });
  closeSync(out);
  server = child;
  await waitFor('the server to answer /api/health', async () => {
    if (child.exitCode !== null) throw new Error(`the server exited with ${child.exitCode} before it was ready`);
    return fetch(`http://127.0.0.1:${port}/api/health`).then((r) => (r.ok ? true : null), () => null);
  }, 120_000, 500);
  token = readFileSync(join(HOME, 'token'), 'utf8').trim();
  log(`server ${serverStarts} up on port ${port} (pid ${child.pid}), log ${serverLog}`);
}

/** Ends the server. On Windows that is TerminateProcess: a crash, which a person closing the console window also causes. */
async function stopServer(): Promise<void> {
  const child = server;
  server = null;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((done) => child.once('exit', done));
  child.kill();
  await exited;
}

async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'X-Orqestria-Actor': 'smoke', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  const json = text ? JSON.parse(text) : null;
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${JSON.stringify(json?.error ?? json)}`);
  return json as T;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

// ------------------------------------------------------------------ processes

/** The program tasklist (ps off Windows) lists under this id, or null when it lists none. */
function listedAs(pid: number): string | null {
  if (!WINDOWS) {
    const ps = spawnSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8' });
    return ps.status === 0 ? ps.stdout.trim() : null;
  }
  const out = execFileSync(join(SYSTEM32, 'tasklist.exe'), ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
  // "node.exe","1234","Console","1","45,000 K"; or an INFO line when there is none.
  for (const line of out.split(/\r?\n/)) {
    const cells = line.replace(/^"|"$/g, '').split('","');
    if (cells[1] === String(pid)) return cells[0]!;
  }
  return null;
}

const listed = (pid: number) => listedAs(pid) !== null;

/** The command line of every running process: Win32_Process through CIM on Windows, ps elsewhere. */
function commandLines(): Map<number, string> {
  if (!WINDOWS) {
    const out = execFileSync('ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf8' });
    return new Map(out.split('\n').map((line) => /^\s*(\d+)\s+(.*)$/.exec(line)).flatMap((m) => (m ? [[Number(m[1]), m[2]!] as const] : [])));
  }
  // No double quote in the script: Windows PowerShell 5.1 reads quotes inside -Command its own way.
  const script = 'Get-CimInstance Win32_Process | ForEach-Object { [string]$_.ProcessId + [char]9 + $_.CommandLine }';
  // Without the module path PowerShell 7 (the CI step's shell) passes on, as Orqestria starts it.
  const out = execFileSync(join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, env: windowsPowerShellEnv(), maxBuffer: 64 * 1024 * 1024,
  });
  return new Map(out.split(/\r?\n/).map((line) => /^(\d+)\t(.*)$/.exec(line.trim())).flatMap((m) => (m ? [[Number(m[1]), m[2]!] as const] : [])));
}

/** A command line that runs something from the fakes' folder: a fake, or the helper a slow one starts. */
const namesFakes = (command: string) => norm(command).includes(norm(FAKES));

function fakeProcesses(): Array<{ pid: number; command: string }> {
  return [...commandLines()].filter(([, command]) => namesFakes(command)).map(([pid, command]) => ({ pid, command }));
}

/**
 * After a failure: ends, by pid, every process whose command line names the fakes' folder, so a
 * slow fake's helper (detached on Windows, fake.js) does not outlive the job on the runner.
 */
function stopFakes(): void {
  try {
    for (const { pid } of fakeProcesses()) {
      try {
        process.kill(pid);
      } catch {
        // already gone
      }
    }
  } catch {
    // no process listing: nothing more to do
  }
}

/**
 * Fake processes still running: every recorded id that tasklist still lists, unless the command
 * line under that id now names another program (Windows gave the id to it since), and any process
 * whose command line names the fakes' folder.
 */
function leftovers(pids: number[]): string[] {
  const commands = commandLines();
  const left = new Map<number, string>();
  for (const pid of pids) {
    if (!listed(pid)) continue;
    const command = commands.get(pid);
    if (command && !namesFakes(command)) continue;
    left.set(pid, command ?? '');
  }
  for (const [pid, command] of commands) if (namesFakes(command)) left.set(pid, command);
  return [...left].map(([pid, command]) => `${pid} ${command}`.trim());
}

// ------------------------------------------------------------------ the fakes' records

interface Call { cli: string; pid: number; role: 'lead' | 'reviewer'; phase: string; title: string; via: string; cwd: string; args: string[] }

function records<T>(prefix: string): T[] {
  if (!existsSync(STATE)) return [];
  return readdirSync(STATE).filter((name) => name.startsWith(`${prefix}-`) && name.endsWith('.json')).map((name) => JSON.parse(readFileSync(join(STATE, name), 'utf8')) as T);
}

function prepareFakes(): void {
  rmSync(FAKES, { recursive: true, force: true });
  rmSync(STATE, { recursive: true, force: true });
  mkdirSync(FAKES, { recursive: true });
  mkdirSync(STATE, { recursive: true });
  for (const file of ['fake.js', 'helper.js']) copyFileSync(join(FAKE_SOURCES, file), join(FAKES, file));
  // Each CLI as npm installs one: on Windows a .cmd shim that the process layer unwraps to `node <script>`.
  for (const name of Object.values(FAKE_NAME)) writeFakeCli(FAKES, name, readFileSync(join(FAKE_SOURCES, `${name}.js`), 'utf8'));
}

/** The environment with the fakes' folder first on PATH (on Windows the variable is usually `Path`). */
function withFakesFirst(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  const key = Object.keys(copy).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  copy[key] = `${FAKES}${delimiter}${copy[key] ?? ''}`;
  return copy;
}

// ------------------------------------------------------------------ work items

const SETTLED = ['done', 'failed', 'blocked', 'waiting_approval', 'paused', 'cancelled'];

async function createItem(projectId: string, title: string): Promise<{ id: string; title: string }> {
  return api('POST', `/api/projects/${projectId}/work-items`, { type: 'subtask', title, acceptance: ['The smoke fake leaves a file in the worktree'] });
}

/** Where a run stands, for a failure message. */
async function describeRun(itemId: string): Promise<string> {
  const run = await api('GET', `/api/work-items/${itemId}/run`).catch((e: Error) => ({ error: e.message }));
  if (!run || 'error' in run) return JSON.stringify(run);
  const attempts = (run.attempts as Array<Record<string, unknown>>).map((a) => `${a.phase}#${a.attempt}:${a.state}${a.outcome ? ` (${a.outcome})` : ''}`);
  const executions = (run.executions as Array<Record<string, unknown>>).map((e) => `${e.role}/${e.provider}:${e.state}${e.errorClass ? ` ${e.errorClass}` : ''}`);
  return `run ${run.state}${run.blockedReason ? ` (${run.blockedReason})` : ''}; attempts ${attempts.join(', ')}; executions ${executions.join(', ')}`;
}

async function settle(itemId: string, timeoutMs = 5 * 60_000): Promise<{ state: string }> {
  return waitFor(`work item ${itemId} to settle`, async () => {
    const item = await api('GET', `/api/work-items/${itemId}`);
    return SETTLED.includes(item.state) ? item : null;
  }, timeoutMs);
}

// ------------------------------------------------------------------ steps

let current = { n: 0, title: 'preparing' };

async function step(n: number, title: string, run: () => Promise<void>): Promise<void> {
  current = { n, title };
  log(`Step ${n}: ${title}`);
  await run();
  log(`Step ${n} passed`);
}

async function install(cli: Cli, attempt: number): Promise<{ state: string; lines: string[]; error: unknown }> {
  await api('POST', '/api/setup/install', { provider: cli });
  const job = await waitFor(`the ${cli} installer`, async () => {
    const polled = await api('GET', `/api/setup/install/${cli}`);
    return polled.state === 'running' ? null : polled;
  }, 7 * 60_000, 2000);
  writeFileSync(join(LOGS, `install-${cli}-${attempt}.log`), `${job.lines.join('\n')}\n`);
  return job;
}

const tail = (lines: string[], count: number) => lines.slice(-count).map((line) => `    ${line}`).join('\n');

async function main(): Promise<void> {
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(LOGS, { recursive: true });
  for (const dir of [HOME, PROJECTS]) rmSync(dir, { recursive: true, force: true });
  log(`Orqestria smoke test on ${process.platform} (Node ${process.version}); data folder ${HOME}`);
  let projectId = '';
  let repo = '';
  let repoHead = '';

  await step(1, 'start the server, then doctor', async () => {
    await startServer(process.env);
    const doctor = spawnSync(process.execPath, [join(ROOT, 'bin', 'orqestria.mjs'), 'doctor', '--home', HOME, '--port', String(port)], {
      cwd: ROOT, encoding: 'utf8', windowsHide: true,
    });
    const output = `${doctor.stdout}${doctor.stderr}`;
    writeFileSync(join(LOGS, 'doctor.log'), output);
    console.log(output.trimEnd().split('\n').map((line) => `    ${line}`).join('\n'));
    check(doctor.status === 0, `doctor exited with ${doctor.status}`);
  });

  await step(2, 'GET /api/setup: the platform and Git', async () => {
    const setup = await api('GET', '/api/setup');
    log(`platform ${setup.platform}, Node ${setup.node}, Git ${setup.git.version}, data folder ${setup.dataDir}`);
    check(setup.platform === (WINDOWS ? 'win32' : process.platform), `platform is ${setup.platform}`);
    check(setup.git.found && setup.git.ok, `Git: ${JSON.stringify(setup.git)}`);
    if (WINDOWS) check(setup.dataDir === '~\\orq-smoke', `the data folder shows as ${setup.dataDir}, not ~\\orq-smoke`);
  });

  if (WINDOWS) {
    await step(3, 'install the three CLIs with their official installers', async () => {
      const failures: string[] = [];
      for (const cli of CLIS) {
        let job = await install(cli, 1);
        if (job.state !== 'succeeded') {
          log(`the ${cli} installer ${job.state}: ${JSON.stringify(job.error)}; trying once more. Its output ended with:\n${tail(job.lines, 30)}`);
          job = await install(cli, 2);
        }
        if (job.state !== 'succeeded') {
          // Every CLI is tried, so one run shows each installer's outcome.
          const failure = `the ${cli} installer ${job.state} twice: ${JSON.stringify(job.error)}. Its output ended with:\n${tail(job.lines, 40)}`;
          log(failure);
          failures.push(failure);
          continue;
        }
        const probe = await api('GET', `/api/setup/providers/${cli}`);
        check(probe.installed && probe.version, `after its install the ${cli} probe says ${JSON.stringify(probe)}`);
        log(`${cli} installed: ${probe.version}`);
      }
      check(!failures.length, `${failures.length} of the installers failed:\n${failures.join('\n\n')}`);
      const health: Array<{ provider: string; installed: boolean; binaryPath?: string; version?: string }> = await api('GET', '/api/providers/health?refresh=1');
      for (const cli of CLIS) {
        const found = health.find((h) => h.provider === cli);
        check(found?.installed && found.binaryPath, `${cli} is not found after a fresh probe: ${JSON.stringify(found)}`);
        log(`${cli} binary: ${found.binaryPath} (${found.version})`);
      }
    });
  } else {
    log('Step 3 skipped off Windows: nothing is installed');
  }

  await step(4, 'create a new project', async () => {
    const created = await api('POST', '/api/setup/project', { mode: 'new', name: 'Smoke project', location: PROJECTS, description: 'Made by the Windows smoke test.' });
    projectId = created.project.id;
    repo = created.project.repoPath;
    log(`project ${projectId} at ${repo}`);
    check(inside(repo, PROJECTS), `the project is at ${repo}, not under ${PROJECTS}`);
    check(norm(git(repo, ['rev-parse', '--show-toplevel'])) === norm(repo), `Git's top level is not ${repo}`);
    check(git(repo, ['symbolic-ref', '--short', 'HEAD']) === 'main', 'the branch is not main');
    check(git(repo, ['rev-list', '--count', 'HEAD']) === '1', 'the repository does not have exactly one commit');
    check(git(repo, ['status', '--porcelain']) === '', 'the new repository is not clean');
    check(existsSync(join(repo, 'README.md')), 'README.md is missing');
    repoHead = git(repo, ['rev-parse', 'HEAD']);
    await stopServer();
  });

  await step(5, 'agents on fake CLIs: done, cancelled, stopped by the run guard', async () => {
    prepareFakes();
    await startServer({ ...withFakesFirst(process.env), ORQ_SMOKE_STATE: STATE, ORQ_SMOKE_CHECKOUT: repo });
    const system = await api('GET', '/api/system');
    check(system.backend === 'cli', `the agent backend is ${system.backend}, not the real CLI backend`);
    const health: Array<{ provider: string; binaryPath?: string; version?: string; auth: { state: string } }> = await api('GET', '/api/providers/health?refresh=1');
    for (const cli of CLIS) {
      const found = health.find((h) => h.provider === cli);
      check(found?.binaryPath && inside(found.binaryPath, FAKES), `${cli} resolves to ${found?.binaryPath}, not to the fake`);
      check(found.version?.includes(FAKE_VERSION) && found.auth.state === 'logged_in', `the ${cli} fake probes as ${JSON.stringify(found)}`);
    }
    const completed = await api('POST', '/api/setup/complete');
    const team = completed.team as Array<{ name: string; provider: string }>;
    log(`team: ${team.map((a) => `${a.name} (${a.provider})`).join(', ')}`);
    check(CLIS.every((cli) => team.some((a) => a.provider === cli)), 'the team does not use all three CLIs');

    // One at a time: the run guard stops every write run of a project that overlapped a change.
    const done = await createItem(projectId, 'Smoke: add a note');
    await api('POST', `/api/work-items/${done.id}/start`, {});
    const doneState = await settle(done.id);
    check(doneState.state === 'done', `"${done.title}" ended ${doneState.state}: ${await describeRun(done.id)}`);
    const run = await api('GET', `/api/work-items/${done.id}/run`);
    log(`"${done.title}" done: ${await describeRun(done.id)}`);
    check(run.state === 'completed', `its run is ${run.state}`);
    const wt = await api('GET', `/api/work-items/${done.id}/worktree`);
    check(wt?.exists && inside(wt.worktree.path, join(HOME, 'worktrees')), `its worktree: ${JSON.stringify(wt?.worktree)}`);
    check(wt.ahead >= 2 && wt.changes.length === 0, `its worktree is ${wt.ahead} commits ahead with ${wt.changes.length} uncommitted changes`);
    const written = readdirSync(join(wt.worktree.path, 'smoke'));
    log(`its worktree ${wt.worktree.path} holds smoke/${written.join(', smoke/')}`);
    check(written.length >= 2, 'the agents did not leave their files in the worktree');
    check(git(repo, ['status', '--porcelain']) === '' && git(repo, ['rev-parse', 'HEAD']) === repoHead, 'the checkout changed while the work item ran');
    const calls = records<Call>('call').filter((c) => c.title === done.title);
    check(CLIS.every((cli) => calls.some((c) => c.cli === FAKE_NAME[cli])), `not every CLI ran: ${calls.map((c) => c.cli).join(', ')}`);
    check(calls.some((c) => c.role === 'lead') && calls.some((c) => c.role === 'reviewer'), 'no lead or no reviewer ran');

    const slow = await createItem(projectId, 'Smoke: SMOKE-SLOW, to be cancelled');
    await api('POST', `/api/work-items/${slow.id}/start`, {});
    const agent = await waitFor('the slow agent to start', () => records<{ pid: number; helperPid: number }>('slow')[0], 180_000);
    check((await api('GET', `/api/work-items/${slow.id}`)).state === 'running', 'the slow item is not running');
    // The listings must see both while they run, or their absence after the cancel would prove nothing.
    const running = fakeProcesses();
    check(
      listed(agent.pid) && listed(agent.helperPid) && running.some((p) => p.pid === agent.pid) && running.some((p) => p.pid === agent.helperPid),
      `the process listings do not see the running slow agent ${agent.pid} and its helper ${agent.helperPid}: tasklist ${listedAs(agent.pid)} / ${listedAs(agent.helperPid)}, fakes by command line ${JSON.stringify(running)}`,
    );
    log(`the slow agent runs as ${agent.pid}, its helper as ${agent.helperPid}, both listed; cancelling`);
    await api('POST', `/api/work-items/${slow.id}/cancel`);
    await waitFor('the item to be cancelled', async () => ((await api('GET', `/api/work-items/${slow.id}`)).state === 'cancelled' ? true : null), 30_000);
    await waitFor('its agent run to end', async () => {
      const executions = (await api('GET', `/api/work-items/${slow.id}/run`)).executions as Array<{ finishedAt: string | null }>;
      return executions.length && executions.every((e) => e.finishedAt) ? true : null;
    }, 60_000);
    await waitFor(`the slow agent ${agent.pid} and its helper ${agent.helperPid} to be gone`, () => (![agent.pid, agent.helperPid].some(listed) ? true : null), 30_000);
    log(`"${slow.title}" cancelled; neither process is listed any more: ${await describeRun(slow.id)}`);

    if (WINDOWS) {
      const outside = await createItem(projectId, 'Smoke: SMOKE-WRITE-CHECKOUT, writes outside its worktree');
      await api('POST', `/api/work-items/${outside.id}/start`, {});
      const outsideState = await settle(outside.id);
      check(outsideState.state === 'waiting_approval', `"${outside.title}" ended ${outsideState.state}: ${await describeRun(outside.id)}`);
      const outsideRun = await api('GET', `/api/work-items/${outside.id}/run`);
      const approvals: Array<{ runId: string; summary: string }> = await api('GET', `/api/projects/${projectId}/approvals?state=pending`);
      const approval = approvals.find((a) => a.runId === outsideRun.id);
      check(approval && approval.summary.includes(CHECKOUT_FILE), `no approval names ${CHECKOUT_FILE}: ${JSON.stringify(approvals)}`);
      check(git(repo, ['status', '--porcelain']).includes(CHECKOUT_FILE), `the checkout does not show ${CHECKOUT_FILE}`);
      log(`"${outside.title}" waits for approval: ${approval.summary}`);
    } else {
      log('the run guard item is skipped off Windows (the guard acts on Windows only)');
    }

    // How each CLI got its prompt and, on Windows, its confinement.
    const all = records<Call>('call');
    for (const c of all) log(`  ${c.cli} ${c.role} (${c.phase}, pid ${c.pid}): prompt by ${c.via}`);
    if (WINDOWS) {
      const wrong = all.filter((c) => (c.cli === 'agy' ? c.via === 'stdin' : c.via !== 'stdin'));
      check(!wrong.length, `on Windows Claude Code and Codex read the prompt on stdin, agy does not: ${JSON.stringify(wrong)}`);
      const claudeWrites = all.filter((c) => c.cli === 'claude' && c.args.includes('acceptEdits'));
      check(claudeWrites.length && claudeWrites.every((c) => c.args.join(' ').includes('PowerShell')), 'a Claude Code write run on Windows was not given its shell tools');
      const codexWrites = all.filter((c) => c.cli === 'codex' && c.args.includes('sandbox_mode="workspace-write"'));
      check(codexWrites.length && codexWrites.every((c) => c.args.includes('windows.sandbox="unelevated"')), 'a Codex write run on Windows did not ask for its Windows sandbox');
    }
  });

  await step(6, 'no fake process is left, and reconcile reports nothing missing', async () => {
    const pids = [...records<Call>('call').map((c) => c.pid), ...records<{ helperPid: number }>('slow').map((s) => s.helperPid)];
    // The listings see a process that runs (the server), so finding no fake below means something.
    const serverPid = server!.pid!;
    check(listed(serverPid) && commandLines().get(serverPid)?.includes('orqestria.mjs'), `the process listings do not see the server (${serverPid})`);
    // A probe started a moment ago (the quota poller's) may still be finishing.
    const deadline = Date.now() + 20_000;
    let left = leftovers(pids);
    while (left.length && Date.now() < deadline) {
      await sleep(1000);
      left = leftovers(pids);
    }
    check(!left.length, `fake CLI processes are still running:\n    ${left.join('\n    ')}`);
    log(`none of the ${pids.length} fake processes is listed any more`);
    const reconcile = await api('POST', `/api/projects/${projectId}/worktrees/reconcile`);
    check(reconcile.missing.length === 0 && reconcile.untracked.length === 0, `reconcile: ${JSON.stringify(reconcile)}`);
    log(`reconcile: ${JSON.stringify(reconcile)}`);
    await stopServer();
  });
}

try {
  await main();
  log('The Windows smoke test passed.');
  process.exit(0);
} catch (error) {
  const message = (error as Error).stack ?? String(error);
  console.error(`\nFAILED at step ${current.n} (${current.title}): ${message}`);
  if (serverLog && existsSync(serverLog)) {
    const lines = readFileSync(serverLog, 'utf8').trimEnd().split('\n');
    console.error(`\nLast lines of ${serverLog}:\n${tail(lines, 80)}`);
  }
  await stopServer().catch(() => {});
  stopFakes();
  process.exit(1);
}
