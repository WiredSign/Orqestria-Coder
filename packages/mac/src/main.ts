// Orqestria — https://orqestria.com/ | AGPL-3.0-only. See LICENSING.md for section 7 terms.
import { parseShellActivity, type ShellActivity } from './shellActivity.ts';
/**
 * Orqestria as a Mac app (docs/superpowers/specs/2026-10-19-mac-app-design.md): one copy at a time,
 * the bundled runtime on the app's own Node as a child process (runtimeProcess.ts), its page in the
 * app's window, and a menu bar icon that keeps Orqestria running when the window closes. Quitting,
 * restarting into an update (selfUpdate.ts) and opening a downloaded test build ask first while
 * agents work. The window opens at once on the start screen (assets/splash.html), shows a page of
 * its own while an Orqestria it showed is gone (statusPage.ts), and the app keeps a log a tester can
 * send (logFile.ts).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerSaveBlocker, session, shell, Tray } from 'electron';
import { appMenu } from './appMenu.ts';
import { isOrqestriaWithToken } from './existingRuntime.ts';
import { createKeepAwake } from './keepAwake.ts';
import { allowVoicePermission, allowPermission, isAllowedDownload, isOwnPage, isReleaseNotes, navigationAction, windowOpenAction } from './guards.ts';
import { LogFile } from './logFile.ts';
import { readLoginEnv } from './loginEnv.ts';
import { choosePort } from './portChoice.ts';
import { quitPrompt } from './quitGuard.ts';
import { appImagePath, canReplaceAppImage, installAppImage, keepRunnable, stageAppImage, verifySha256 } from './linuxUpdate.ts';
import { LocalRuntimeHost, openWslExternalUrl, openWslProjectInExplorer, openWslProviderSignIn, WindowsPrerequisiteError, WindowsRuntimeHost, type RuntimeHost } from './runtimeHost.ts';
import { createRuntimeRecovery } from './runtimeRecovery.ts';
import { buildProblemReport, cleanNote, ProblemLog, readLogTail, sendProblemReport, type ProblemReport } from './problemReport.ts';
import { fetchStatuses, fixedIn, ReportedProblems } from './reportStatus.ts';
import { parseShellState } from './shellState.ts';
import { ErrorReports, readSavedConsent, saveConsent, type ErrorReportConsent } from './errorReports.ts';
import { stoppedPage } from './statusPage.ts';
import { shellTexts, type ShellTexts } from './texts.ts';
import { trayMenu } from './trayMenu.ts';
import { downloadUpdate, oneAtATime } from './updateDownload.ts';
import { aboutPanel, parseUpdateState, type ShellUpdate, type UpdateTarget } from './updateState.ts';
import { checkOwnVersion, noticeOnce } from './ownUpdate.ts';
import { appBundle, canReplace, signingTeam, stageUpdate, swapAfterExit } from './selfUpdate.ts';
import { bindCatalogLinks, catalogNavigationScript } from './catalogLink.ts';
import { windowChromeOptions } from './windowConfig.ts';
import { playStartSound } from './startSound.ts';
import { startBrowserTunnel } from './browserTunnel.ts';
import { WindowsChrome, windowsProfileDir } from './windowsChrome.ts';
import { installWslElevated, restartWindows, verifyDownloadedWindowsInstaller, VIRTUALIZATION_GUIDE_URL, WslDistroConflictError } from './wslDistro.ts';

/** The system's notification settings; Linux desktops have no address for them. */
const NOTIFICATION_SETTINGS = process.platform === 'win32'
  ? 'ms-settings:notifications' // i18n-ignore: Windows URI
  : process.platform === 'darwin' ? 'x-apple.systempreferences:com.apple.Notifications-Settings.extension' : null; // i18n-ignore: macOS URI
const PRODUCT = 'Orqestria';
/** The start screen's background (packages/ui/assets/splash.css): what shows between it and the page. */
const SPLASH_BACKGROUND = '#f9f8ff';
/** Notices still on screen or in the Notification Center: kept, so a click on one still reaches the app. */
const KEEP_NOTICES = 20;

let window: BrowserWindow | null = null;
let tray: Tray | null = null;
let runtime: RuntimeHost | null = null;
let recoverRuntime: (() => Promise<boolean>) | null = null;
let port = 0;
let attached = false;
let quitting = false;
let language = 'en';
let log: LogFile | null = null;
/** What the runtime last said about updates. */
let runtimeUpdate: ShellUpdate | null = null;
/** The app's own version on orqestria.com, while the runtime it shows does not look (ownUpdate.ts). */
let ownUpdate: ShellUpdate | null = null;
/** What the menus offer: the runtime's word, or the app's own while the runtime does not look (a developer's `npm start`). */
const update = (): ShellUpdate | null => (runtimeUpdate && !runtimeUpdate.enabled ? ownUpdate : runtimeUpdate);
/** How often the app looks for itself, as the runtime does (packages/server/src/updates.ts). */
const OWN_CHECK_MS = 60 * 60_000;
/** Fixed reports are asked about less often: their answer changes with a release at most. */
const REPORTS_CHECK_MS = 6 * 60 * 60_000;
const notices: Notification[] = [];
/**
 * How the app may replace itself: the signed Mac app's bundle and team (selfUpdate.ts), or the Linux
 * app's own AppImage file (linuxUpdate.ts); null for a test build or an AppImage it cannot write.
 */
let replaceable: { kind: 'bundle'; bundle: string; team: string } | { kind: 'appImage'; path: string } | null = null;
/** A new version copied beside the app, installed by Restart now or when the app quits. */
let staged: { version: string; path: string } | null = null;

/** Whose machine this is, so that a problem report carries neither the home folder nor the account name. */
const person = { home: homedir(), user: (() => { try { return userInfo().username; } catch { return ''; } })() };
/** What the app noticed going wrong since it started, for Report a Problem (problemReport.ts). */
const problems = new ProblemLog(person);
/**
 * Each noticed problem also goes to the developers while the person lets errors be reported (errorReports.ts).
 * Only a built app reports: a source checkout's shell is a developer's, as the runtime's learning upload is.
 */
const consentPath = () => join(app.getPath('userData'), 'error-reports.json');
let consent: ErrorReportConsent | null = null;
let consentRead = false;
async function errorReportConsent(): Promise<ErrorReportConsent | null> {
  if (!consentRead) { consent = readSavedConsent(consentPath()); consentRead = true; }
  const t = token();
  if (!t || !port) return consent;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/shell/state`, { headers: { Authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(3000) }); // i18n-ignore: an HTTP header
    const state = parseShellState(res.ok, await res.json().catch(() => null));
    if (state) {
      // An older runtime does not say: that is no answer, and nothing is sent.
      consent = state.errorReports;
      if (consent) saveConsent(consentPath(), consent);
    }
  } catch {
    // The runtime cannot answer (it is starting, or it failed): the last answer holds.
  }
  return consent;
}
const errorReports = new ErrorReports({
  consent: errorReportConsent,
  meta: () => ({ version: app.getVersion(), platform: process.platform, arch: process.arch, os: process.getSystemVersion(), locale: language }),
  ...(process.env.ORQESTRIA_ERROR_REPORT_URL ? { url: process.env.ORQESTRIA_ERROR_REPORT_URL } : {}),
});
/** Keeps a problem for Report a Problem and, while the person allows it, reports it at once. */
function noteProblem(p: { source: 'page' | 'shell' | 'runtime'; code: string; message: string }): void {
  const problem = problems.record(p);
  if (app.isPackaged || process.env.ORQESTRIA_ERROR_REPORT_URL) void errorReports.noted(problem);
}
/** The reports this machine sent, to tell the person when the developers fixed one (reportStatus.ts). */
let reported: ReportedProblems | null = null;
const reportedProblems = () => (reported ??= new ReportedProblems(join(app.getPath('userData'), 'reported-problems.json')));
/** Asks whether the problems this machine reported are fixed, and tells the person once about each fix. */
async function lookForFixedReports(): Promise<void> {
  const reported = reportedProblems();
  const statuses = await fetchStatuses(reported.pending(), process.env.ORQESTRIA_PROBLEM_REPORT_URL ? { url: `${process.env.ORQESTRIA_PROBLEM_REPORT_URL}/status` } : {});
  for (const fix of reported.settle(statuses)) {
    const { version, update: canUpdate } = fixedIn(fix.version ?? '', app.getVersion(), update()?.available ?? null);
    const t = texts();
    log?.write(`problem report ${fix.reference} fixed in ${version}`); // i18n-ignore: the log
    notify({ title: t.reportFixedTitle, body: canUpdate ? t.reportFixedUpdate(version) : t.reportFixedBody(version) }, canUpdate ? () => void checkForUpdates() : showWindow);
  }
}
let reportWindow: BrowserWindow | null = null;
let reportClosed: Promise<void> = Promise.resolve();
/** The report the open window shows: exactly what Send seals and sends. */
let pendingReport: ProblemReport | null = null;

/** What the update bar in the window shows while the app updates itself (packages/ui/app/updateBanner.ts). */
type UpdateProgress = { phase: 'downloading'; version: string; percent: number | null } | { phase: 'verifying' | 'ready' | 'failed' | 'restarting'; version: string };
function tellProgress(progress: UpdateProgress): void {
  if (window && !window.isDestroyed()) window.webContents.send('update-progress', progress);
}

// Bound before readiness: macOS can send a catalog URL before the runtime or window exists.
const catalogLinks = bindCatalogLinks(app, process.argv, (hash) => {
  if (window && !window.webContents.isLoadingMainFrame() && isOwnPage(window.webContents.getURL(), port)) {
    void window.webContents.executeJavaScript(catalogNavigationScript(hash)).catch(() => load(`${ownPage()}${hash}`));
  } else load(`${ownPage()}${hash}`);
}, showWindow);

function texts(): ShellTexts {
  return shellTexts(language);
}

/** The commit this app was built from (scripts/build.ts writes it next to the version); null outside a build. */
function appCommit(): string | null {
  try {
    const { commit } = JSON.parse(readFileSync(join(app.getAppPath(), 'package.json'), 'utf8')) as { commit?: unknown };
    return typeof commit === 'string' ? commit : null;
  } catch {
    return null;
  }
}

function token(): string | null {
  return runtime?.cachedToken() ?? null;
}

let activity: ShellActivity | null = null;
const keepAwake = createKeepAwake(powerSaveBlocker);
let activityRefresh: Promise<void> | null = null;
function refreshActivity(): Promise<void> {
  if (activityRefresh) return activityRefresh;
  activityRefresh = (async () => {
    const t = token();
    try {
      const res = await fetch(`${ownPage()}api/shell/activity`, { headers: { 'Accept-Language': language, ...(t ? { Authorization: `Bearer ${t}` } : {}) }, signal: AbortSignal.timeout(3000) }); // i18n-ignore: HTTP headers
      activity = res.ok ? parseShellActivity(await res.json()) : null;
    } catch { activity = null; }
    finally { activityRefresh = null; }
    keepAwake.update(activity?.running.length ?? 0, activity?.remote?.keepAwake ?? false);
  })();
  return activityRefresh;
}

async function disconnectRemoteSessions(): Promise<void> {
  const t = token();
  try {
    await fetch(`${ownPage()}api/remote/disconnect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: `Bearer ${t}` } : {}) }, // i18n-ignore: HTTP headers
      body: '{}',
      signal: AbortSignal.timeout(5000),
    });
  } catch { /* Runtime may have stopped. */ }
  await refreshActivity();
  refreshMenus();
}

function openShellRoute(hash: string): void {
  showWindow();
  if (!window) return;
  if (isOwnPage(window.webContents.getURL(), port)) void window.webContents.executeJavaScript(`location.hash = ${JSON.stringify(hash)}`).catch(() => undefined);
  else load(`${ownPage()}${hash}`);
}

async function showBrowserSession(id: string): Promise<void> {
  const t = token();
  try {
    const res = await fetch(`${ownPage()}api/browser/sessions/${encodeURIComponent(id)}/show`, { method: 'POST', headers: t ? { Authorization: `Bearer ${t}` } : {}, signal: AbortSignal.timeout(5000) }); // i18n-ignore: HTTP header
    if (res.ok) return;
  } catch { /* The session may have ended since the menu opened. */ }
  await ask({ type: 'info', message: texts().activity.unavailable, buttons: [texts().cancel] });
  await refreshActivity();
  refreshMenus();
}

/** The runtime's language and agent activity; the last language and no agents when it cannot answer. */
async function shellState(): Promise<{ running: number; waiting: number }> {
  const t = token();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/shell/state`, { headers: t ? { Authorization: `Bearer ${t}` } : {}, signal: AbortSignal.timeout(3000) }); // i18n-ignore: an HTTP header
    const state = parseShellState(res.ok, await res.json().catch(() => null));
    if (!state) return { running: 0, waiting: 0 };
    // Null before the person opened a page: the Mac's language stays.
    if (state.locale) language = state.locale;
    return state.agents;
  } catch {
    return { running: 0, waiting: 0 };
  }
}

const isFree = (p: number) => new Promise<boolean>((resolve) => {
  const s = createServer().once('error', () => resolve(false)).listen(p, '127.0.0.1', () => s.close(() => resolve(true)));
});
const freePort = () => new Promise<number>((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const p = (s.address() as { port: number }).port;
    s.close(() => resolve(p));
  });
});

const ownPage = () => `http://127.0.0.1:${port}/`;

function currentUpdateTarget(): UpdateTarget {
  return {
    platform: process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin',
    arch: process.arch === 'arm64' ? 'arm64' : 'x64',
  };
}

/** The runtime's update state (`check` asks orqestria.com now); null when it cannot answer. */
async function runtimeUpdates(check = false): Promise<ShellUpdate | null> {
  const t = token();
  try {
    const res = await fetch(`${ownPage()}api/updates${check ? '/check' : ''}`, { method: check ? 'POST' : 'GET', cache: 'no-store', headers: t ? { Authorization: `Bearer ${t}` } : {}, signal: AbortSignal.timeout(15_000) }); // i18n-ignore: an HTTP header
    const state = parseUpdateState(res.ok, await res.json().catch(() => null), currentUpdateTarget());
    if (state) runtimeUpdate = state;
    return state;
  } catch {
    return null;
  }
}

/** The language, the agents and the update state, then the menus that show them. */
function refreshState(): Promise<void> {
  return Promise.all([shellState(), runtimeUpdates(), refreshActivity()]).then(refreshMenus);
}

/** Settings… (⌘,): the System page, where the updates card is too. */
function openSettings(): void {
  showWindow();
  if (!window) return;
  if (isOwnPage(window.webContents.getURL(), port)) void window.webContents.executeJavaScript("location.hash = '#/system'").catch(() => undefined); // i18n-ignore: a route
  else load(`${ownPage()}#/system`);
}

/** The app asks orqestria.com about its own version (ORQESTRIA_UPDATE_URL points elsewhere for a test). */
async function checkOwn(): Promise<ShellUpdate> {
  const current = app.getVersion();
  const result = await checkOwnVersion({ current, target: currentUpdateTarget(), ...(process.env.ORQESTRIA_UPDATE_URL ? { url: process.env.ORQESTRIA_UPDATE_URL } : {}) });
  ownUpdate = { current, enabled: true, ...result };
  return ownUpdate;
}

/** While the runtime does not look, the app does: the menus offer a newer app, and a notice tells about each version once. */
async function lookForOwnUpdate(): Promise<void> {
  if (!runtimeUpdate || runtimeUpdate.enabled || quitting) return;
  const { available, failed } = await checkOwn();
  log?.write(`own update check: ${failed ? 'failed' : available ? `${available.version} available` : 'up to date'}`); // i18n-ignore: the log
  refreshMenus();
  if (!available || !noticeOnce(join(app.getPath('userData'), 'update.json'), available.version)) return;
  const t = texts();
  notify({ title: t.updateAvailable(available.version), body: t.updateNotice }, () => downloadKnown());
}

/** Rechecks the release and licence coverage; only a runtime that does not look uses the app's own check. */
async function checkLatestUpdate(): Promise<ShellUpdate | null> {
  let state = await runtimeUpdates(true);
  if (state && !state.enabled) state = await checkOwn();
  refreshMenus();
  return state;
}

/** A menu or notice requests a download; its previously displayed version is only a hint. */
function downloadKnown(): void {
  void onDownloadUpdate();
}

/** Check for Updates…: asks now; a known offer goes through the same fresh check as every download. */
async function checkForUpdates(): Promise<void> {
  if (update()?.available) {
    downloadKnown();
    return;
  }
  const state = await checkLatestUpdate();
  const t = texts();
  // The runtime keeps its last good offer after a failed check. It must not be downloaded.
  if (!state || state.failed) {
    await ask({ type: 'warning', message: t.updateUnreachable });
    return;
  }
  if (state?.available?.renew) {
    const { response } = await ask({ type: 'info', message: t.renewAvailable(state.available.version), buttons: [t.renew, t.later], defaultId: 0, cancelId: 1 });
    if (response === 0) void shell.openExternal(state.available.renew);
    return;
  }
  if (state?.available) {
    const { version, notes } = state.available;
    // What's new, when the release came out with notes: read in the browser before downloading, or not.
    const buttons = notes ? [t.download, t.whatsNew, t.later] : [t.download, t.later];
    const { response } = await ask({ type: 'info', message: t.updateAvailable(version), buttons, defaultId: 0, cancelId: buttons.length - 1 });
    // A newer release may have appeared while the dialog was open: recheck at the download boundary.
    if (response === 0) void onDownloadUpdate();
    else if (notes && response === 1) {
      const page = notes[language as keyof typeof notes] ?? notes.en;
      if (isReleaseNotes(page)) void shell.openExternal(page);
    }
    return;
  }
  // No buttons: macOS shows its own OK, in the Mac's language.
  await ask({ type: 'info', message: t.updateLatest, detail: t.version(state.current) });
}

/**
 * Loads a page in the window. Electron rejects a load that a newer one replaced, and one that failed
 * (did-fail-load handles that): neither is an error worth Electron's error box.
 */
function load(url: string): void {
  const t = isOwnPage(url, port) ? token() : null;
  if (window && !window.isDestroyed()) window.loadURL(url, t ? { extraHeaders: `Authorization: Bearer ${t}\r\n` } : {}).catch(() => undefined); // i18n-ignore: HTTP authentication header
}

/** The start screen (assets/splash.html, the app page's own), while the runtime starts. */
function showSplash(): void {
  if (window && !window.isDestroyed()) window.loadFile(join(import.meta.dirname, 'assets', 'splash.html'), { query: { label: texts().loading } }).catch(() => undefined);
}

/** A dialog on the window when it shows (a sheet, which leaves the app free to quit), else on its own. */
function ask(options: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> {
  return window && !window.isDestroyed() && window.isVisible() ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
}

/** An error of the shell's own: OK, or Report a Problem, which opens the report window. `code` is machine text. */
async function askError(code: string, options: { message: string; detail?: string }): Promise<void> {
  noteProblem({ source: 'shell', code, message: options.detail ? `${options.message} — ${options.detail}` : options.message }); // i18n-ignore: the report
  const t = texts();
  const { response } = await ask({ type: 'error', ...options, buttons: [t.ok, t.reportProblem], defaultId: 0, cancelId: 0 });
  if (response === 1) await openProblemReport();
}

/**
 * Report a Problem (problemReport.ts): a small window of the shell's own, so it works also while
 * the runtime does not start. It resolves when the window closes; a second call shows the open one.
 */
function openProblemReport(): Promise<void> {
  if (reportWindow && !reportWindow.isDestroyed()) {
    reportWindow.show();
    reportWindow.focus();
    return reportClosed;
  }
  const parent = window && !window.isDestroyed() && window.isVisible() ? window : undefined;
  const own = new BrowserWindow({
    width: 640, height: 640, minWidth: 480, minHeight: 440, show: false, title: texts().report.title, backgroundColor: '#ffffff',
    ...(parent ? { parent } : {}),
    webPreferences: { preload: join(import.meta.dirname, 'problemReportPreload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  reportWindow = own;
  own.setMenuBarVisibility(false);
  own.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  own.webContents.on('will-navigate', (event) => event.preventDefault());
  own.once('ready-to-show', () => own.show());
  reportClosed = new Promise((resolve) => own.once('closed', () => {
    if (reportWindow === own) reportWindow = null;
    pendingReport = null;
    resolve();
  }));
  own.loadFile(join(import.meta.dirname, 'assets', 'problemReport.html')).catch((err: unknown) => log?.write(`report window failed: ${String(err)}`)); // i18n-ignore: the log
  return reportClosed;
}

const fromReportWindow = (event: { sender: Electron.WebContents }) => Boolean(reportWindow && !reportWindow.isDestroyed() && event.sender === reportWindow.webContents);

/** Shows a notice in the Notification Center; a click brings the window back, or does what `onClick` says. */
function notify(options: Electron.NotificationConstructorOptions, onClick: () => void = showWindow): void {
  const notice = new Notification(options);
  notice.on('click', onClick);
  notices.push(notice);
  if (notices.length > KEEP_NOTICES) notices.shift();
  notice.show();
}

let waiting = false;
/** A navigation failed: the loaded application's in-memory drafts are not replaced by this path. */
async function waitForOrqestria(): Promise<void> {
  if (waiting || !window) return;
  waiting = true;
  catalogLinks.pause();
  log?.write(`not answering on ${port}, waiting`); // i18n-ignore: the log
  load(stoppedPage(language));
  while (!quitting) {
    await new Promise((r) => setTimeout(r, 2000));
    const ok = await recoverRuntime?.();
    if (ok) break;
  }
  waiting = false;
  if (!quitting) { load(ownPage()); catalogLinks.ready(); }
}

function showWindow(): void {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function createWindow(): void {
  // The UI uses a light palette: keep macOS vibrancy on light Aqua glass even when the Mac is in Dark Mode.
  nativeTheme.themeSource = 'light';
  window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: PRODUCT,
    backgroundColor: SPLASH_BACKGROUND,
    // No title bar on macOS: the window's buttons sit in a strip at the top of the sidebar (windowConfig.ts).
    ...windowChromeOptions(process.platform),
    webPreferences: { preload: join(import.meta.dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  // Links that open a new tab (release notes, docs, mail) go to the person's browser or mail app.
  // "Open project" opens an empty tab first and sends it to the started app later: that tab stays
  // hidden, and the address it is sent to opens in the browser instead (guards.ts).
  window.webContents.setWindowOpenHandler(({ url }) => {
    const action = windowOpenAction(url);
    if (action === 'pending') return { action: 'allow', overrideBrowserWindowOptions: { show: false } };
    if (action === 'external') void shell.openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('did-create-window', (tab) => {
    tab.webContents.on('will-navigate', (event, url) => {
      event.preventDefault();
      if (windowOpenAction(url) === 'external') void shell.openExternal(url);
      tab.close();
    });
  });
  // The window itself stays on the runtime's page.
  window.webContents.on('will-navigate', (event, url) => {
    const action = navigationAction(url, port);
    if (action === 'allow') return;
    event.preventDefault();
    if (action === 'external') void shell.openExternal(url);
  });
  // The runtime's page did not load (it stopped, or a developer's `npm start` it showed is gone):
  // not Chromium's error page, but the app's own, until Orqestria answers again. -3 is a load
  // another one replaced.
  window.webContents.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
    if (isMainFrame && code !== -3 && isOwnPage(url, port) && !quitting) void waitForOrqestria();
  });
  window.once('ready-to-show', () => window?.show());
  // The person may have changed the language in Orqestria since: the menu bar follows.
  window.on('focus', () => void refreshState());
  // Closing the window keeps Orqestria and its agents running; the menu bar icon brings it back.
  window.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    window?.hide();
  });
  // The start screen while the runtime starts; the runtime's page, which begins with the same, follows (start).
  showSplash();
  playStartSound(() => new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } }), join(import.meta.dirname, 'assets', 'startSound.html'));
}

/** The menu bar and the menu bar icon's menu, in the language the person uses now. */
function refreshMenus(): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(appMenu(texts(), { devTools: !app.isPackaged, update: update()?.available?.version ?? null, renew: Boolean(update()?.available?.renew), platform: process.platform }, {
    settings: openSettings,
    updates: () => void checkForUpdates(),
    report: () => void openProblemReport(),
  })));
  refreshTray();
}

function refreshTray(): void {
  if (!tray) return;
  // Linux has no start at login for apps that Electron can set.
  tray.setContextMenu(Menu.buildFromTemplate(trayMenu(texts(), { activity, attachedToOther: attached, openAtLogin: process.platform === 'linux' ? null : app.getLoginItemSettings().openAtLogin, version: app.getVersion(), update: update()?.available?.version ?? null, renew: Boolean(update()?.available?.renew) }, {
    open: showWindow,
    task: (projectId, id) => openShellRoute(`#/board/shell/${encodeURIComponent(projectId)}/${encodeURIComponent(id)}`),
    voice: (projectId) => openShellRoute(`#/hub/voice/${encodeURIComponent(projectId)}`),
    browser: (id) => void showBrowserSession(id),
    disconnectRemote: () => void disconnectRemoteSessions(),
    toggleOpenAtLogin: () => {
      app.setLoginItemSettings({ openAtLogin: !app.getLoginItemSettings().openAtLogin });
      refreshMenus();
    },
    showLog: () => {
      if (log) shell.showItemInFolder(log.path);
    },
    reportProblem: () => void openProblemReport(),
    download: downloadKnown,
    quit: () => void quit(),
  })));
}

function createTray(): void {
  const icon = nativeImage.createFromPath(join(import.meta.dirname, 'assets', 'trayTemplate.png'));
  if (process.platform === 'darwin') icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip(PRODUCT);
  // The language may have changed since: ask before the menu opens.
  tray.on('mouse-down', () => void refreshState());
  if (process.platform === 'win32') tray.on('click', showWindow);
  refreshMenus();
}

/** Asks first while agents work; true when the person still wants to go on. */
async function confirmWhileBusy(): Promise<boolean> {
  if (attached) return true;
  // Asked first: the answer also says which language the question is in.
  const agents = await shellState();
  const prompt = quitPrompt(texts(), agents);
  if (!prompt) return true;
  const { response } = await ask({ type: 'warning', message: prompt.message, detail: prompt.detail, buttons: prompt.buttons, defaultId: 1, cancelId: 1 });
  return response === 0;
}

let confirming = false;
async function quit(): Promise<void> {
  // A second Quit while the question shows does not ask it again.
  if (quitting || confirming) return;
  confirming = true;
  try {
    if (!(await confirmWhileBusy())) return;
  } finally {
    confirming = false;
  }
  quitting = true;
  log?.write('quit'); // i18n-ignore: the log
  // A runtime this app did not start (a developer's `npm start`) is left running.
  keepAwake.dispose();
  browserTunnel?.stop();
  await runtime?.stop();
  installStagedOnExit(false);
  app.exit(0);
}

/**
 * Swaps in a staged version: the Mac bundle once this process has exited, the Linux AppImage at
 * once (the running copy keeps its mounted image); `relaunch` opens it again.
 */
function installStagedOnExit(relaunch: boolean): void {
  if (!staged || !replaceable) return;
  log?.write(`installing ${staged.version} after exit`); // i18n-ignore: the log
  if (replaceable.kind === 'bundle') {
    swapAfterExit({ pid: process.pid, bundle: replaceable.bundle, staged: staged.path, relaunch });
    return;
  }
  try {
    installAppImage({ staged: staged.path, appImage: replaceable.path });
  } catch (error) {
    log?.write(`could not install ${staged.version}: ${String(error)}`); // i18n-ignore: the log
  }
  if (relaunch) app.relaunch({ execPath: replaceable.path, args: [] });
}

/** Restart now: the window shows the start screen saying what happens, the runtime stops, the app swaps and opens again. */
async function restartToUpdate(): Promise<void> {
  if (!staged || quitting || !(await confirmWhileBusy())) return;
  quitting = true;
  tellProgress({ phase: 'restarting', version: staged.version });
  const restarting = texts().updateRestarting(staged.version);
  if (window && !window.isDestroyed()) await window.loadFile(join(import.meta.dirname, 'assets', 'splash.html'), { query: { label: restarting, caption: restarting } }).catch(() => undefined);
  browserTunnel?.stop();
  await runtime?.stop();
  installStagedOnExit(true);
  app.exit(0);
}

/**
 * Windows: the token of the app's own channel into the runtime (the browser tunnel). It is made at
 * each launch, handed to the runtime in WSL, and never written to disk.
 */
const hostChannelToken = randomBytes(32).toString('base64url');
let browserTunnel: { stop(): void } | null = null;
const windowsChrome = new WindowsChrome({ env: process.env });

function createRuntimeHost(): RuntimeHost {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (process.platform === 'win32') {
    const wslRes = join(process.resourcesPath, 'wsl');
    let rootfsSha256 = '0'.repeat(64);
    try {
      const manifest = JSON.parse(readFileSync(join(wslRes, 'manifest.json'), 'utf8')) as { rootfsSha256?: unknown };
      if (typeof manifest.rootfsSha256 === 'string') rootfsSha256 = manifest.rootfsSha256;
    } catch {
      // Handled when ensureOrqestriaDistro verifies the manifest hash.
    }
    const host = new WindowsRuntimeHost({
      arch,
      localAppData: process.env.LOCALAPPDATA ?? app.getPath('appData'),
      rootfsTarPath: join(wslRes, 'rootfs.tar'),
      expectedRootfsSha256: rootfsSha256,
      runtimeVersion: app.getVersion(),
      runtimeDir: join(process.resourcesPath, 'runtime'),
      extraEnv: { ORQESTRIA_HOST_MCP_CHANNEL_TOKEN: hostChannelToken, ORQESTRIA_BROWSER_PROFILE_DIR: windowsProfileDir(process.env) },
    });
    wireHostEvents(host);
    return host;
  }
  const host = new LocalRuntimeHost({
    platform: process.platform === 'linux' ? 'linux' : 'darwin',
    arch,
    homeDir: homedir(),
    processEnv: process.env,
  });
  wireHostEvents(host);
  return host;
}

let activeOwnedStart = false;
function wireHostEvents(host: RuntimeHost): void {
  host.on('output', (line: string) => log?.write(line));
  host.on('notice', (message: { type?: string; title?: string; subtitle?: string; body?: string; scriptPath?: string; url?: string; path?: string }) => {
    if (message.type === 'notice') notify({ title: message.title ?? PRODUCT, ...(message.subtitle ? { subtitle: message.subtitle } : {}), body: message.body ?? '' });
    // The app's first notice makes macOS ask whether Orqestria may notify.
    else if (message.type === 'notice-allow') notify({ title: PRODUCT, silent: true });
    else if (message.type === 'notice-settings' && NOTIFICATION_SETTINGS) void shell.openExternal(NOTIFICATION_SETTINGS);
    else if (message.type === 'open-sign-in' && typeof message.scriptPath === 'string' && host.target.desktopPlatform === 'win32') {
      void openWslProviderSignIn(message.scriptPath, {
        distroName: 'Orqestria',
        linuxUser: 'orqestria',
        linuxDataDir: host.dataDir,
      }).catch((err: unknown) => log?.write(`open-sign-in failed: ${String(err)}`)); // i18n-ignore: the log
    } else if (message.type === 'open-external' && typeof message.url === 'string' && host.target.desktopPlatform === 'win32') {
      void openWslExternalUrl(message.url, { openExternal: (u) => shell.openExternal(u) })
        .catch((err: unknown) => log?.write(`open-external failed: ${String(err)}`)); // i18n-ignore: the log
    } else if (message.type === 'open-folder' && typeof message.path === 'string' && host.target.desktopPlatform === 'win32' && host instanceof WindowsRuntimeHost) {
      void openWslProjectInExplorer(message.path, {
        toWindowsPath: (p) => host.toWindowsPath(p),
        openPath: (p) => shell.openPath(p),
      }).catch((err: unknown) => log?.write(`open-folder failed: ${String(err)}`)); // i18n-ignore: the log
    }
  });
  host.on('exit', (code: number | null, signal?: NodeJS.Signals | null) => {
    log?.write(`runtime exited (${code}${signal ? `, ${signal}` : ''})`); // i18n-ignore: the log
    if (activeOwnedStart && runtime === host && !quitting) {
      // A runtime that ended by itself: its exception and stack are the lines that say why (machine text).
      const why = host.output().split('\n').filter((line) => /^\s+at |Error\b|^node:/.test(line)).slice(-30).join('\n'); // keyword-ok: the stack output of Node, machine text
      noteProblem({ source: 'runtime', code: signal ? `runtime_signal_${signal}` : 'runtime_exited', message: `exit ${code}${signal ? ` ${signal}` : ''}\n${why}` }); // i18n-ignore: the report
      void recoverRuntime?.();
    }
  });
}

async function prepareHostWithPrompts(host: RuntimeHost): Promise<boolean> {
  for (;;) {
    try {
      await host.prepare();
      return true;
    } catch (err) {
      if (quitting) return false;
      log?.write(err instanceof Error ? err.message : String(err));
      const t = texts();
      let message = t.startFailed;
      let detail = '';
      let canInstallWsl = false;
      let canShowVirtualizationGuide = false;
      if (err instanceof WslDistroConflictError) {
        message = t.wslConflictMessage;
      } else if (err instanceof WindowsPrerequisiteError) {
        const { issues } = err.result;
        if (issues.includes('arch_mismatch')) message = t.wslArchMismatch;
        else if (issues.includes('unsupported_windows_version')) {
          message = t.wslWindowsVersionMessage;
          detail = t.wslWindowsVersionDetail;
        } else if (issues.includes('insufficient_disk_space')) message = t.wslDiskSpaceMessage;
        else if (issues.includes('reboot_required')) message = t.wslRebootMessage;
        else if (issues.includes('virtualization_disabled')) {
          message = t.wslVirtualizationMessage;
          detail = t.wslVirtualizationDetail;
          canShowVirtualizationGuide = true;
        } else {
          message = t.wslMissingMessage;
          detail = t.wslMissingDetail;
          canInstallWsl = true;
        }
      } else {
        // No message of its own: the reason itself (WSL's or the copy's own words), or the person
        // sees only "could not start" and nobody can tell why.
        detail = (err instanceof Error ? err.message : String(err)).split('\n').slice(-20).join('\n');
      }
      const first = canInstallWsl ? [t.wslInstall] : canShowVirtualizationGuide ? [t.wslVirtualizationGuide] : [];
      const buttons = [...first, t.recheck, t.reportProblem, t.quit];
      noteProblem({ source: 'shell', code: err instanceof Error ? err.name : 'prepare_failed', message: detail ? `${message} — ${detail}` : message }); // i18n-ignore: the report
      const { response } = await ask({ type: 'error', message, ...(detail ? { detail } : {}), buttons, defaultId: 0, cancelId: buttons.length - 1 });
      if (response === buttons.length - 1) {
        quitting = true;
        app.exit(1);
        return false;
      }
      // Reported: the same check runs again, and says again what is still wrong.
      if (buttons[response] === t.reportProblem) {
        await openProblemReport();
        continue;
      }
      if (canShowVirtualizationGuide && response === 0) {
        await shell.openExternal(VIRTUALIZATION_GUIDE_URL).catch((err: unknown) => log?.write(`open guide failed: ${String(err)}`)); // i18n-ignore: the log
      }
      if (canInstallWsl && response === 0) {
        const installed = await installWslElevated();
        log?.write(`wsl install ${installed ? 'finished' : 'declined or failed'}`); // i18n-ignore: the log
        if (installed) {
          const restart = await ask({ type: 'info', message: t.wslInstalledMessage, buttons: [t.restartNow, t.later], defaultId: 0, cancelId: 1 });
          if (restart.response === 0) await restartWindows().catch((err: unknown) => log?.write(`restart failed: ${String(err)}`)); // i18n-ignore: the log
          quitting = true;
          app.exit(0);
          return false;
        }
      }
    }
  }
}

/** One owned child; recovery and first launch share the same RuntimeHost. */
async function startOwnedRuntime(healthTimeoutMs = 30_000): Promise<void> {
  if (quitting || !runtime) return;
  activeOwnedStart = false;
  await runtime.start(port, healthTimeoutMs);
  activeOwnedStart = true;
  if (process.platform === 'win32') {
    // The agents' Chrome runs here; the runtime in WSL reaches it through the tunnel the app opens.
    browserTunnel?.stop();
    browserTunnel = startBrowserTunnel({ runtimePort: port, token: hostChannelToken, chrome: windowsChrome });
  }
  attached = false;
  refreshMenus();
}

async function startRuntime(): Promise<void> {
  for (;;) {
    try {
      await startOwnedRuntime();
      return;
    } catch {
      // Quitting while it started stops it: nothing to say.
      if (quitting) return;
      const t = texts();
      // The runtime's own last lines (its messages are translated); the shell's reason stays internal.
      const detail = (runtime?.output() ?? '').split('\n').slice(-20).join('\n');
      noteProblem({ source: 'shell', code: 'runtime_start_failed', message: `${t.startFailed} — ${detail}` }); // i18n-ignore: the report
      const { response } = await ask({ type: 'error', message: t.startFailed, detail, buttons: [t.tryAgain, t.reportProblem, t.quit], defaultId: 0, cancelId: 2 });
      if (response === 1) {
        await openProblemReport();
        continue;
      }
      if (response !== 0) {
        quitting = true;
        app.exit(1);
        return;
      }
    }
  }
}

/** Rechecks before downloading; the lock covers both the check and transfer, across every entry point. */
const onDownloadUpdate = oneAtATime(async (): Promise<void> => {
  const state = await checkLatestUpdate();
  const t = texts();
  if (!state || state.failed) {
    await ask({ type: 'warning', message: t.updateUnreachable });
    return;
  }
  const available = state.available;
  if (!available) {
    await ask({ type: 'info', message: t.updateLatest, detail: t.version(state.current) });
    return;
  }
  if (available.renew) {
    await shell.openExternal(available.renew);
    return;
  }
  const target = currentUpdateTarget();
  // The renderer's URL and the cached menus cannot authorize the newly returned download URL.
  if (!isAllowedDownload(available.dmg, target)) {
    log?.write(`update ${available.version} refused: ${available.dmg} is not an allowed download`); // i18n-ignore: the log
    await askError('update_url_refused', { message: t.updateFailed });
    return;
  }
  const version = available.version;
  if (staged?.version === version) {
    tellProgress({ phase: 'ready', version });
    return;
  }
  let dmg: string | null = null;
  let shown = -1;
  tellProgress({ phase: 'downloading', version, percent: null });
  try {
    dmg = await downloadUpdate(available.dmg, {
      // The Linux app downloads beside its AppImage: the swap is then a rename on one disk, and /tmp may be small.
      dir: replaceable?.kind === 'appImage' ? dirname(replaceable.path) : replaceable ? app.getPath('temp') : app.getPath('downloads'),
      onProgress: (received, total) => {
        // Whole percents only; without a size the bar moves on its own.
        const percent = total ? Math.floor((received / total) * 100) : 200;
        if (percent === shown) return;
        shown = percent;
        window?.setProgressBar(percent / 100);
        tellProgress({ phase: 'downloading', version, percent: total ? percent : null });
      },
    });
  } catch (error) {
    // Said below, once the Dock no longer shows progress.
    log?.write(`download of ${version} failed: ${String(error)}`); // i18n-ignore: the log
  }
  window?.setProgressBar(-1);
  if (!dmg) {
    tellProgress({ phase: 'failed', version });
    await askError('update_download_failed', { message: t.updateFailed });
    return;
  }
  // Linux has no code signature: the AppImage is used only when its SHA-256 is the feed's.
  if (target.platform === 'linux') {
    tellProgress({ phase: 'verifying', version });
    try {
      if (!available.sha256) throw new Error('no checksum in the feed'); // i18n-ignore: internal
      await verifySha256(dmg, available.sha256);
    } catch (error) {
      log?.write(`check of ${version} failed: ${String(error)}`); // i18n-ignore: the log
      tellProgress({ phase: 'failed', version });
      await askError('update_checksum_failed', { message: t.updateFailed });
      return;
    }
    if (replaceable?.kind === 'appImage') {
      try {
        staged = { version, path: stageAppImage({ downloaded: dmg, appImage: replaceable.path, version }) };
        log?.write(`staged ${version} at ${staged.path}`); // i18n-ignore: the log
        tellProgress({ phase: 'ready', version });
        if (!window?.isVisible()) notify({ title: t.updateReadyTitle(version), body: t.updateRestartDetail }, () => void restartToUpdate());
        return;
      } catch (error) {
        log?.write(`could not stage ${version}: ${String(error)}`); // i18n-ignore: the log
        tellProgress({ phase: 'failed', version });
        try {
          const kept = join(app.getPath('downloads'), basename(dmg));
          renameSync(dmg, kept);
          dmg = kept;
        } catch {
          // It stays where it is.
        }
      }
    }
    // The app cannot replace its file: the checked AppImage waits in Downloads for the person.
    try {
      keepRunnable(dmg);
    } catch {
      // Still there to open; the file manager can make it runnable.
    }
    const { response } = await ask({ type: 'info', message: t.updateSavedMessage(version), detail: t.updateSavedDetail(basename(dmg)), buttons: [t.showInFolder, t.ok], defaultId: 0, cancelId: 1 });
    if (response === 0) shell.showItemInFolder(dmg);
    return;
  }
  // The signed app checks the new one and puts it beside itself; the bar then offers Restart now.
  if (replaceable?.kind === 'bundle' && target.platform === 'darwin') {
    tellProgress({ phase: 'verifying', version });
    try {
      const path = await stageUpdate({ dmg, bundle: replaceable.bundle, version, team: replaceable.team });
      staged = { version, path };
      rmSync(dmg, { force: true });
      log?.write(`staged ${version} at ${path}`); // i18n-ignore: the log
      tellProgress({ phase: 'ready', version });
      if (!window?.isVisible()) notify({ title: t.updateReadyTitle(version), body: t.updateRestartDetail }, () => void restartToUpdate());
      return;
    } catch (error) {
      log?.write(`could not stage ${version}: ${String(error)}`); // i18n-ignore: the log
      tellProgress({ phase: 'failed', version });
      // The dmg is fine to drag by hand: it is moved where the person finds it.
      try {
        const kept = join(app.getPath('downloads'), basename(dmg));
        renameSync(dmg, kept);
        dmg = kept;
      } catch {
        // It stays where it is; opening it still works.
      }
    }
  }
  if (target.platform === 'win32') {
    if (!available.sha256) {
      log?.write(`update ${version} has no checksum in the feed`); // i18n-ignore: the log
      await askError('update_no_checksum', { message: t.updateFailed });
      return;
    }
    try {
      await verifyDownloadedWindowsInstaller({
        downloadUrl: available.dmg,
        arch: target.arch ?? 'x64',
        installerPath: dmg,
        expectedSha256: available.sha256,
      });
    } catch (error) {
      log?.write(`installer check of ${version} failed: ${String(error)}`); // i18n-ignore: the log
      await askError('update_installer_check_failed', { message: t.updateFailed });
      return;
    }
  }
  const { response } = await ask({ type: 'info', message: t.updateReadyMessage, detail: t.updateReadyDetail, buttons: [t.updateQuitOpen, t.cancel], defaultId: 0, cancelId: 1 });
  if (response !== 0 || !(await confirmWhileBusy())) return;
  // The runtime stops first, so the new copy never meets the old one still running.
  quitting = true;
  log?.write(`opening ${dmg}`); // i18n-ignore: the log
  await runtime?.stop();
  await shell.openPath(dmg);
  app.exit(0);
});

async function start(): Promise<void> {
  await app.whenReady();
  if (app.isPackaged) app.setAsDefaultProtocolClient('orqestria');
  language = app.getLocale().slice(0, 2);
  log = new LogFile({ dir: app.getPath('logs') });
  // About Orqestria: "Version 0.5.784 (40e9a27)" and the company.
  app.setAboutPanelOptions(aboutPanel({ version: app.getVersion(), commit: appCommit(), year: new Date().getFullYear() }));
  log.write(`Orqestria ${app.getVersion()} on ${process.platform} ${process.getSystemVersion()} (${process.arch})`); // i18n-ignore: the log

  // Started from the dmg or from Downloads on macOS: offer to move to Applications first, so updates work.
  if (process.platform === 'darwin' && app.isPackaged && !app.isInApplicationsFolder()) {
    const t = texts();
    const { response } = await dialog.showMessageBox({ type: 'question', message: t.moveMessage, detail: t.moveDetail, buttons: [t.move, t.notNow], defaultId: 0, cancelId: 1 });
    if (response === 0) {
      try {
        // Moves, relaunches from Applications and quits this copy.
        if (app.moveToApplicationsFolder()) return;
      } catch {
        // Could not move (permissions): go on from here.
      }
    }
  }

  // The window opens at once, on the start screen, with the menu bar in the OS language until the runtime tells the person's.
  refreshMenus();
  createWindow();

  if (process.platform === 'win32') {
    runtime = createRuntimeHost();
    if (!(await prepareHostWithPrompts(runtime))) return;
    await runtime.refreshToken();
  } else {
    const localHost = new LocalRuntimeHost({ platform: process.platform === 'linux' ? 'linux' : 'darwin', arch: process.arch === 'arm64' ? 'arm64' : 'x64', homeDir: homedir(), processEnv: process.env });
    wireHostEvents(localHost);
    localHost.setLoginEnv(await readLoginEnv());
    runtime = localHost;
  }

  const t = token();
  const choice = await choosePort({ folder: runtime.shellStateDir, isFree, isOurs: (p) => (t ? isOrqestriaWithToken(p, t) : Promise.resolve(false)), freePort });
  port = choice.port;
  attached = choice.attach;
  log.write(attached ? `showing the Orqestria on ${port}` : `starting the runtime on ${port}, data in ${runtime.dataDir}`); // i18n-ignore: the log
  const recovery = createRuntimeRecovery({
    isHealthy: async () => {
      const currentToken = process.platform === 'win32' ? await runtime?.refreshToken() : token();
      return currentToken ? isOrqestriaWithToken(port, currentToken) : false;
    },
    isPortFree: () => isFree(port),
    hasOwnedRuntime: () => runtime?.hasOwnedRuntime() ?? false,
    stopOwned: async () => {
      activeOwnedStart = false;
      await runtime?.stop();
    },
    startOwned: () => startOwnedRuntime(15_000),
    isQuitting: () => quitting,
    log: (line) => log?.write(line),
  });
  // Settings or another navigation can fail while the first child is still starting.
  // That failure must wait for first launch, never stop it as an unresponsive runtime.
  let initialStart: Promise<void> | null = null;
  recoverRuntime = async () => {
    await initialStart;
    return quitting ? false : recovery();
  };

  // Live voice is audio-only, restricted to the main runtime window.
  session.defaultSession.setPermissionRequestHandler((contents, permission, grant, details) => grant(
    allowPermission(permission, details.requestingUrl, port) || allowVoicePermission({
      ownWindow: contents === window?.webContents,
      mainFrame: details.isMainFrame, permission, url: details.requestingUrl, port,
      mediaTypes: 'mediaTypes' in details ? details.mediaTypes ?? [] : [],
    })));
  session.defaultSession.setPermissionCheckHandler((contents, permission, origin, details) =>
    allowPermission(permission, origin, port) || allowVoicePermission({
      ownWindow: contents === window?.webContents,
      mainFrame: details.isMainFrame, permission, url: details.requestingUrl ?? origin, port,
      mediaTypes: details.mediaType ? [details.mediaType] : [],
    }));
  refreshMenus();
  createTray();
  // Only the runtime's own page may request an update. Its URL is validated but never used as the target.
  ipcMain.on('download-update', (event, url: unknown) => {
    if (isOwnPage(event.senderFrame?.url, port) && typeof url === 'string' && isAllowedDownload(url, currentUpdateTarget())) void onDownloadUpdate();
  });
  ipcMain.on('can-install-updates', (event) => {
    event.returnValue = replaceable !== null;
  });
  ipcMain.on('install-update', (event) => {
    if (isOwnPage(event.senderFrame?.url, port)) void onDownloadUpdate();
  });
  ipcMain.on('restart-to-update', (event) => {
    if (isOwnPage(event.senderFrame?.url, port)) void restartToUpdate();
  });
  // Report a Problem: the page notes what went wrong and opens the window; only the window reads and sends.
  ipcMain.on('problem-record', (event, value: unknown) => {
    if (!isOwnPage(event.senderFrame?.url, port) || typeof value !== 'object' || value === null) return;
    const { code, message } = value as { code?: unknown; message?: unknown };
    if (typeof code === 'string' && typeof message === 'string') noteProblem({ source: 'page', code, message });
  });
  ipcMain.on('problem-report-open', (event) => {
    if (isOwnPage(event.senderFrame?.url, port)) void openProblemReport();
  });
  ipcMain.handle('problem-report-load', (event) => {
    if (!fromReportWindow(event)) return null;
    pendingReport = buildProblemReport({
      reference: randomUUID(), version: app.getVersion(), platform: process.platform, osVersion: process.getSystemVersion(),
      arch: process.arch, locale: language, problems: problems.list(), log: log ? readLogTail(log.path) : '', ...person,
    });
    const t = texts().report;
    return { text: pendingReport.text, texts: { ...t, reference: t.reference(pendingReport.reference) } };
  });
  ipcMain.handle('problem-report-send', async (event, note: unknown) => {
    const report = pendingReport;
    if (!fromReportWindow(event) || !report) return { ok: false };
    // The installation id goes along only while the person lets errors be reported, as with automatic reports.
    const allowed = await errorReportConsent();
    const ok = await sendProblemReport({
      reference: report.reference,
      meta: { ...report.meta, os: process.getSystemVersion(), locale: language, installation: allowed?.enabled ? allowed.installationId : null },
      report: report.text,
      note: cleanNote(typeof note === 'string' ? note : '', person),
      ...(process.env.ORQESTRIA_PROBLEM_REPORT_URL ? { url: process.env.ORQESTRIA_PROBLEM_REPORT_URL } : {}),
    });
    if (ok) reportedProblems().add(report.reference, report.meta.version);
    log?.write(`problem report ${report.reference} ${ok ? 'sent' : 'not sent'}`); // i18n-ignore: the log
    return { ok };
  });
  ipcMain.on('problem-report-close', (event) => {
    if (fromReportWindow(event)) reportWindow?.close();
  });
  ipcMain.handle('recover-runtime', (event) => {
    if (event.sender !== window?.webContents || event.senderFrame !== event.sender.mainFrame || !isOwnPage(event.senderFrame?.url, port)) return false;
    return recoverRuntime?.() ?? false;
  });
  app.on('activate', showWindow);
  // ⌘Q and Quit from the Dock go through the same question as the menu bar's Quit, also while it starts.
  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    void quit();
  });

  if (!attached) {
    initialStart = startRuntime();
    await initialStart;
    initialStart = null;
  }
  // Health checks also detect the disappearance of a runtime this app originally attached to.
  // The shared controller bounds starts across every poll and renderer request.
  setInterval(() => { if (!quitting) void recoverRuntime?.(); }, 10_000);
  // A runtime that does not look for updates (a developer's `npm start`): the app looks for itself.
  setTimeout(() => void lookForOwnUpdate(), 10_000);
  setInterval(() => void lookForOwnUpdate(), OWN_CHECK_MS);
  setTimeout(() => void lookForFixedReports(), 30_000);
  setInterval(() => void lookForFixedReports(), REPORTS_CHECK_MS);
  if (quitting) return;
  await refreshState();
  setInterval(() => { if (!quitting) void refreshActivity().then(refreshTray); }, 5000);
  if (process.platform === 'darwin' && app.isPackaged) {
    const bundle = appBundle(process.execPath);
    const team = bundle ? await signingTeam(bundle) : null;
    replaceable = canReplace(bundle, team) ? { kind: 'bundle', bundle: bundle!, team: team! } : null;
    log.write(replaceable ? `updates install in place (team ${team})` : 'updates download the dmg'); // i18n-ignore: the log
  }
  if (process.platform === 'linux' && app.isPackaged) {
    const path = appImagePath(process.env);
    replaceable = canReplaceAppImage(path) ? { kind: 'appImage', path } : null;
    log.write(replaceable ? `updates replace ${path}` : 'updates are saved to Downloads'); // i18n-ignore: the log
  }
  // The runtime's page, which begins with the same start screen.
  load(ownPage());
  catalogLinks.ready();
}

if (!app.requestSingleInstanceLock()) app.quit();
else void start();
