/**
 * Context7 in Antigravity, at the server's start: once, in the background, when what Orqestria
 * recorded there is not what the settings say (Context7Service.needsAntigravitySync). What the sync
 * comes to is kept as the Antigravity state, which the Context7 tile shows; syncAntigravity never throws.
 *
 * Only for Orqestria's own data folder, the default one. A run on another folder (a branch under test,
 * a scratch home) has its own database and settings but shares the person's real `~/.gemini`: its
 * start must not write grants and a server into it, which the real database then takes for the
 * person's own. The same gate holds for a Context7 save that changes nothing (a page asking again
 * when it opens); a sync for a change the person makes with a click (the Context7 route) always runs.
 */
import { resolve } from 'node:path';
import { defaultHome } from './config.ts';
import type { Context7Service } from './context7.ts';

/** What the start looks at; a Runtime has all of it. */
export interface Context7StartupRuntime {
  backend: { name: string };
  config: { home: string };
  context7: Pick<Context7Service, 'needsAntigravitySync' | 'syncAntigravity'>;
}

/**
 * Whether this server may change the person's real Antigravity without being asked to: its agents run
 * on the real CLIs (the scripted backend never touches them), and its data folder is Orqestria's
 * default one. `defaultHome` is the folder to take for that one (tests give their own).
 */
export function unaskedSyncAllowed(runtime: Pick<Context7StartupRuntime, 'backend' | 'config'>, options: { defaultHome?: string } = {}): boolean {
  if (runtime.backend.name !== 'cli') return false;
  return resolve(runtime.config.home) === resolve(options.defaultHome ?? defaultHome());
}

/**
 * Starts the sync when it is due and allowed, and returns it (null when there is nothing to do).
 * Only a failure is said in the log: a machine without Antigravity (`not_installed`) is no error.
 */
export function syncContext7AtStart(runtime: Context7StartupRuntime, options: { defaultHome?: string } = {}): Promise<void> | null {
  if (!unaskedSyncAllowed(runtime, options)) return null;
  if (!runtime.context7.needsAntigravitySync()) return null;
  return runtime.context7.syncAntigravity('system').then((agy) => {
    if (agy.state === 'failed') console.error(`Context7 in Antigravity: ${agy.error ?? ''}`);
  });
}
