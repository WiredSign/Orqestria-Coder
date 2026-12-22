/**
 * What the update button does (Mac app design, "Installing"). In a browser it opens the download
 * page. Inside the Mac app the shell's bridge decides: a signed app installs the update itself, an
 * unsigned test build downloads the new dmg.
 */
import type { UpdateState } from '../src/client/api';

/** What the desktop app's shell puts on `window.orqestriaShell` for its own window. */
export interface ShellBridge {
  canInstallUpdates(): boolean;
  installUpdate(): void;
  downloadUpdate(url: string): void;
  /** The window has no title bar; its buttons sit at the top of the sidebar (macWindow.ts). */
  hiddenTitleBar?: boolean;
  desktopPlatform?: 'darwin' | 'win32' | 'linux';
  desktopArch?: 'x64' | 'arm64';
  /** Restores the local connection without reloading the page or replaying requests. */
  recoverRuntime?(): Promise<boolean>;
  /** The signed Mac app installs a downloaded update by restarting (packages/mac/src/selfUpdate.ts). */
  restartToUpdate?(): void;
  /** How far the app's own update got, for the update bar. */
  onUpdateProgress?(listener: (progress: unknown) => void): void;
  /** Report a Problem (packages/mac/src/problemReport.ts): what went wrong, and the window that sends the report. */
  recordProblem?(problem: { code: string; message: string }): void;
  reportProblem?(): void;
}

/** What the Mac app says while it updates itself (packages/mac/src/main.ts `tellProgress`). */
export type UpdateProgress =
  | { phase: 'downloading'; version: string; percent: number | null }
  | { phase: 'verifying' | 'ready' | 'failed' | 'restarting'; version: string };

const PHASES = new Set(['downloading', 'verifying', 'ready', 'failed', 'restarting']);

/** The shell's message, when it is one; anything else is ignored. */
export function asUpdateProgress(value: unknown): UpdateProgress | null {
  if (typeof value !== 'object' || value === null) return null;
  const { phase, version, percent } = value as { phase?: unknown; version?: unknown; percent?: unknown };
  if (typeof phase !== 'string' || !PHASES.has(phase) || typeof version !== 'string') return null;
  if (phase !== 'downloading') return { phase: phase as Exclude<UpdateProgress['phase'], 'downloading'>, version };
  const known = typeof percent === 'number' && Number.isFinite(percent) ? Math.min(100, Math.max(0, Math.round(percent))) : null;
  return { phase, version, percent: known };
}

declare global {
  interface Window {
    orqestriaShell?: ShellBridge;
  }
}

export interface UpdateAction {
  kind: 'update' | 'download';
  run(state: UpdateState): void;
}

export function shellBridge(): ShellBridge | undefined {
  return typeof window === 'undefined' ? undefined : window.orqestriaShell;
}

function shellDownloadUrl(shell: ShellBridge, latest: NonNullable<UpdateState['latest']>): string {
  if (shell.desktopPlatform === 'linux') return latest.linux?.[shell.desktopArch === 'arm64' ? 'arm64' : 'x64']?.appImage ?? latest.download;
  if (shell.desktopPlatform === 'win32') {
    const arch = shell.desktopArch === 'arm64' ? 'arm64' : 'x64';
    return latest.windows?.[arch]?.installer ?? latest.windows?.x64?.installer ?? latest.windows?.arm64?.installer ?? latest.download;
  }
  return latest.mac?.dmg ?? latest.windows?.x64?.installer ?? latest.windows?.arm64?.installer ?? latest.download;
}

export function updateAction(shell: ShellBridge | undefined, open: (url: string) => void = (url) => void window.open(url, '_blank', 'noopener')): UpdateAction {
  if (!shell) return { kind: 'download', run: (state) => state.latest && open(state.latest.download) };
  if (shell.canInstallUpdates()) return { kind: 'update', run: () => shell.installUpdate() };
  return { kind: 'download', run: (state) => state.latest && shell.downloadUpdate(shellDownloadUrl(shell, state.latest)) };
}

/** The button's text for an action. */
export function actionLabel(action: UpdateAction, m: { update_action_update(): string; update_action_download(): string }): string {
  return action.kind === 'update' ? m.update_action_update() : m.update_action_download();
}
