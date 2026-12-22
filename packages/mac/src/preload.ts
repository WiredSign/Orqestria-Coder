/**
 * What the shell offers its own window (packages/ui/app/updateActions.ts `ShellBridge`). An unsigned
 * test build cannot replace itself, so it only downloads the new dmg; the signed app and the Linux
 * app installs updates itself (selfUpdate.ts, linuxUpdate.ts) and tells the window how far it got.
 */
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('orqestriaShell', {
  canInstallUpdates: () => ipcRenderer.sendSync('can-install-updates') === true,
  installUpdate: () => ipcRenderer.send('install-update'),
  restartToUpdate: () => ipcRenderer.send('restart-to-update'),
  onUpdateProgress: (listener: (progress: unknown) => void) => {
    ipcRenderer.on('update-progress', (_event, progress: unknown) => listener(progress));
  },
  downloadUpdate: (url: string) => ipcRenderer.send('download-update', url),
  recoverRuntime: (): Promise<boolean> => ipcRenderer.invoke('recover-runtime'),
  // Report a Problem (problemReport.ts): what the page noticed, and the window that sends the report.
  recordProblem: (problem: { code: string; message: string }) => ipcRenderer.send('problem-record', problem),
  reportProblem: () => ipcRenderer.send('problem-report-open'),
  // The window has no title bar on macOS: the page makes room for its buttons (packages/ui/app/macWindow.ts).
  ...(typeof process !== 'undefined' && (process.platform === 'win32' || process.platform === 'linux')
    ? {
        hiddenTitleBar: false,
        desktopPlatform: process.platform,
        desktopArch: process.arch === 'arm64' ? ('arm64' as const) : ('x64' as const),
      }
    : {
        hiddenTitleBar: true,
        desktopPlatform: 'darwin' as const,
        desktopArch: typeof process !== 'undefined' && process.arch === 'arm64' ? ('arm64' as const) : ('x64' as const),
      }),
});
