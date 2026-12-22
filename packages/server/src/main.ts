/**
 * Starts the Orqestria runtime on 127.0.0.1.
 *
 *   npm start -w @orqestria/server
 *   ORQESTRIA_HOME=~/.orqestria ORQESTRIA_PORT=4317 ORQESTRIA_UI_ORIGIN=http://localhost:5178
 *
 * The API token is written to $ORQESTRIA_HOME/token (mode 0600).
 */
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { loadOrCreateToken } from './auth.ts';
import { syncContext7AtStart } from './context7Startup.ts';
import { seedMissingDefaultTeam } from './defaultTeam.ts';
import { resolveConfig } from './config.ts';
import { createHttpServer } from './http.ts';
import { openInFileManager } from './folderAccess.ts';
import { syncImagesAtStart } from './images/agy.ts';
import { forgetRunVariables } from './images/tools.ts';
import { macNotifierFor } from './macNotifier.ts';
import { layout } from './layout.ts';
import { assertAllowedLocation } from './paths.ts';
import { createRuntime } from './runtime.ts';
import { acquireRuntimeLock } from './runtimeLock.ts';
import { shellNotifier, takeShell } from './shellNotifier.ts';
import { upgradeTeamSkillRules } from './teamSkillUpgrade.ts';

// Started from an agy run's shell, the server would hand that run's image token to every CLI it runs.
forgetRunVariables();

// One runtime per data folder: a second one (another app copy, or the app beside `npm start`) stops
// here, before it opens the database (runtimeLock.ts).
const { home, forbiddenRoots } = resolveConfig(process.env);
assertAllowedLocation(home, forbiddenRoots, m.srv_core_location_data_directory());
mkdirSync(home, { recursive: true, mode: 0o700 });
const lock = acquireRuntimeLock(home);
if (!lock.ok) {
  console.error(m.srv_core_runtime_locked({ pid: String(lock.heldBy) }));
  process.exit(3);
}
process.on('exit', () => lock.release());

const builtUi = layout.uiDir;
const uiDir = process.env.ORQESTRIA_UI_DIR ?? (existsSync(join(builtUi, 'app', 'index.html')) ? builtUi : undefined);
// Inside the desktop app (shellNotifier.ts): read once and taken out of the environment the agents inherit.
const shell = takeShell(process.env);
// Only the server posts to the OS Notification Center (a one-off command or a test never does), under Orqestria's logo:
// inside the Mac app through IPC, inside the Windows WSL runtime over stdout JSON lines, otherwise through macNotifier.
const send = process.send?.bind(process);
const toShell = (message: unknown) => {
  if (shell === 'windows') {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  } else if (process.connected) {
    send?.(message);
  }
};
const runtime = createRuntime({}, {
  setup: {
    shell,
    ...(shell === 'windows'
      ? {
        openTerminal: async (file: string) => { toShell({ type: 'open-sign-in', scriptPath: file }); },
        openBrowser: async (url: string) => { toShell({ type: 'open-external', url }); },
      }
      : {}),
  },
  ...(shell === 'windows'
    ? { openFolder: (path: string) => openInFileManager(path, { toWindowsShell: (p) => toShell({ type: 'open-folder', path: p }) }) }
    : {}),
  macNotifier: (home) => ((shell === 'windows' || (shell && send)) ? shellNotifier(toShell) : macNotifierFor({ platform: process.platform, home, uiDir })),
});
const token = loadOrCreateToken(runtime.config.tokenPath);
const allowedOrigins = (process.env.ORQESTRIA_UI_ORIGIN ?? 'http://localhost:5178').split(',').map((o) => o.trim()).filter(Boolean);
const server = createHttpServer(runtime, { token, allowedOrigins, ...(uiDir ? { uiDir } : {}) });

// Begun before the server answers: no environment service starts before what a crashed runtime left is stopped.
const servicesRecovered = runtime.environmentServices.recover().catch((error: unknown) => console.error('environment service recovery failed', error));

server.listen(runtime.config.port, runtime.config.host, async () => {
  console.log(`Orqestria runtime listening on http://${runtime.config.host}:${runtime.config.port}`);
  console.log(`data: ${runtime.config.home}`);
  console.log(`token: ${runtime.config.tokenPath}`);
  console.log(`agent backend: ${runtime.backend.name}`);
  console.log(uiDir ? `UI: http://${runtime.config.host}:${runtime.config.port}/` : 'UI: not built (npm run build -w @orqestria/ui), use the dev server');
  // The engine gate decides from the last probe of each CLI; one that was not probed yet counts as usable,
  // so nothing waits for this. Only the server does it: a one-off command (cli.ts) has no run to gate.
  if (runtime.backend.name === 'cli') runtime.providers.get().catch(() => {});
  runtime.expert.recover();
  const { requeued, orphansStopped } = runtime.orchestrator.recover();
  if (requeued.length) console.log(`recovered ${requeued.length} interrupted phase attempt(s)`);
  void orphansStopped.then((ids) => {
    if (ids.length) console.log(`stopped ${ids.length} agent CLI process(es) left running by the previous runtime`);
  }, (error) => console.error('stopping agent CLIs left by the previous runtime failed', error));
  // "Open project" services the previous runtime started are stopped; nothing is left running unowned.
  await servicesRecovered;
  runtime.keepEnvironmentsTidy();
  try {
    await runtime.launch.recover();
  } catch (error) {
    console.error('launch recovery failed', error);
  }
  // Publish runs the previous runtime left unfinished go on, or wait for the person's decision (design §5.4).
  try {
    const { resumed, needsDecision } = runtime.power.state().enabled ? await runtime.publish.recover() : { resumed: 0, needsDecision: 0 };
    if (resumed || needsDecision) console.log(`publish: ${resumed} interrupted run(s) resumed, ${needsDecision} waiting for a decision`);
  } catch (error) {
    console.error('publish recovery failed', error);
  }
  // Task supervision starts only after old CLI processes and durable external operations were reconciled.
  await orphansStopped;
  // Reconcile orphan processes even while off; the admission gate prevents any reply from resuming.
  runtime.chat.recover();
  if (!runtime.power.state().enabled) {
    await runtime.chat.idle();
    await runtime.power.set(false);
  }
  if (runtime.power.state().enabled) await runtime.moodboardAi.recover();
  // A person's task message left unanswered (before answers existed, or while the runtime was down) gets its answer.
  if (runtime.power.state().enabled) runtime.taskReplies.recover();
  // The domains Publish watches are checked until they work (M2-11): the loop stops with runtime.close().
  try {
    if (runtime.power.state().enabled) runtime.publish.watchDomains();
  } catch (error) {
    console.error('publish domain checks could not start', error);
  }
  // Merged work goes live by each project's rules from here on (go-live design §5); after the recovery, so a resumed run holds its target first.
  try {
    runtime.goLive.start();
  } catch (error) {
    console.error('go-live could not start', error);
  }
  // Skill discovery only reads SKILL.md files; new or changed skills stay untrusted until reviewed.
  // Then, once each, the upgrades that need the shipped skills found: new default team members, the
  // default team's newer skill rules, and one copy of a skill a shipped one replaced.
  void runtime.skills.discover('system').then(
    (report) => {
      console.log(`skills: ${report.added} new, ${report.changed} changed, ${report.missing} missing, ${report.trustRevoked} need review again`);
      try {
        const { added, upgraded } = seedMissingDefaultTeam(runtime, 'system');
        if (added.length) console.log(`default team: added ${added.map((a) => a.name).join(', ')}`);
        if (upgraded.length) console.log(`default team: ${upgraded.length} agent(s) moved to the new engines`);
        const rules = upgradeTeamSkillRules(runtime, 'system');
        if (rules.length) console.log(`default team: ${rules.length} skill rule(s) brought up to date`);
        const off = runtime.skills.turnOffReplacedLinks('system');
        if (off.length) console.log(`skills: ${off.length} fetched copy(ies) of a skill that now ships turned off`);
      } catch (error) {
        console.error('skill upgrade failed', error);
      }
    },
    (error: unknown) => console.error('skill discovery failed', error),
  );
  // The lock-owning server alone polls deployment targets; CLI/MCP runtimes share the saved settings.
  if (runtime.power.state().enabled) runtime.projectStatus.start();
  if (runtime.power.state().enabled) runtime.sentry.startPolling();
  if (runtime.power.state().enabled) runtime.security.startPolling();
  // Cortex on Telegram listens in the lock-owning server only, so one process fetches its updates.
  if (runtime.power.state().enabled) runtime.telegram.start();
  runtime.remote.start();
  runtime.phone.start();
  runtime.maintenance.start();
  runtime.boardSettings.start();
  runtime.scheduledTasks.start();
  runtime.orchestrator.startFollowups();
  runtime.attachments.start();
  runtime.load.start();
  // Newer versions on orqestria.com: a release looks, a source checkout does not (updates.ts).
  runtime.updates.start();
  // The licence: its state every minute, and the status file on orqestria.com with the update check's rhythm.
  runtime.licence.start();
  // Probing the real CLIs only makes sense when agents run on them (not with the scripted backend).
  if (runtime.power.state().enabled && runtime.backend.name === 'cli') {
    runtime.quota.start();
    runtime.cliUpdates.start();
    runtime.diskWatch.start();
  }
  // Likewise the hub's ideas, which a CLI prepares in the background every 30 minutes.
  if (runtime.backend.name === 'cli') { runtime.hubSuggestions.start(); runtime.projectReview.start(); }
  // Context7 in Antigravity, set up (or taken back) once when what Orqestria recorded there is not what the
  // settings say: in the background, only when agents run on the real CLIs and only for the default data folder.
  void syncContext7AtStart(runtime);
  // The image tool's bridge in Antigravity, the same way (both wait their turn in the installs' queue).
  void syncImagesAtStart(runtime);
  const integrity = runtime.maintenance.lastIntegrity();
  if (integrity && integrity.result !== 'ok') console.error(`database integrity check failed: ${integrity.result}`);
});

let stopping = false;
function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  // First and synchronously: "Open project" services get SIGTERM even if the exit below comes from
  // the 5 s fallback, which skips runtime.close(). The stop is idempotent, so close() repeats it harmlessly.
  runtime.launch.stop();
  console.log(`${signal} received, shutting down`);
  server.close(() => {
    runtime.close();
    process.exit(0);
  });
  server.closeAllConnections();
  setTimeout(() => process.exit(1), 5000).unref();
}
// Windows never sends SIGTERM: Ctrl+C is SIGINT and Ctrl+Break is SIGBREAK. Node raises SIGBREAK on
// Windows only, so on macOS and Linux the third registration never fires.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) process.on(signal, () => shutdown(signal));
// The app that started this runtime is gone (quit, crashed or killed): nothing is left to show it.
if (shell && send) process.on('disconnect', () => shutdown('disconnect'));
