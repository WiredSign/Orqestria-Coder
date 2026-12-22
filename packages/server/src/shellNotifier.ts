/**
 * Inside the Mac app (Mac app design) the runtime is the shell's child process: the shell sets
 * ORQESTRIA_SHELL=mac and listens on the child's IPC channel. Notices go there, so they come from the
 * app itself with its name and icon, instead of from the separate notifier app (macNotifier.ts) that a
 * runtime started from a terminal builds.
 */
import type { MacNotifier } from './macNotifier.ts';

/** The desktop app the runtime runs in: the Mac app, the Windows app (runtime in WSL) or the Linux app. */
export type ShellKind = 'mac' | 'windows' | 'linux';

export function insideShell(env: NodeJS.ProcessEnv): ShellKind | null {
  if (env.ORQESTRIA_SHELL === 'mac') return 'mac';
  if (env.ORQESTRIA_SHELL === 'windows') return 'windows';
  if (env.ORQESTRIA_SHELL === 'linux') return 'linux';
  return null;
}

/**
 * Reads ORQESTRIA_SHELL once and takes it out of the environment: the agents, test runs and launched
 * services this runtime starts inherit its environment, and none of them is inside the app.
 */
export function takeShell(env: NodeJS.ProcessEnv): ShellKind | null {
  const shell = insideShell(env);
  delete env.ORQESTRIA_SHELL;
  return shell;
}

export function shellNotifier(send: (message: unknown) => void): MacNotifier {
  return {
    post: async (n) => {
      send({ type: 'notice', title: n.title, ...(n.subtitle ? { subtitle: n.subtitle } : {}), body: n.body });
      return 'shell';
    },
    // The app's first notice makes macOS ask whether Orqestria may notify.
    allow: async () => {
      send({ type: 'notice-allow' });
      return 'shell';
    },
    // System Settings › Notifications: the shell opens it for its own app.
    openSettings: async () => {
      send({ type: 'notice-settings' });
    },
  };
}
