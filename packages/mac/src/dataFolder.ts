/**
 * Which data folder the runtime will use, worked out the same way (packages/server/src/config.ts
 * `defaultHome`): ORQESTRIA_HOME when set, else ~/.orqestria, or ~/.codersai while only that one
 * holds a token. The shell needs it before the runtime starts: the token it shows the window, the
 * port it remembers, and whether an Orqestria already running is this one.
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function dataFolder(env: NodeJS.ProcessEnv, home: string): string {
  if (env.ORQESTRIA_HOME) return resolve(env.ORQESTRIA_HOME);
  const current = join(home, '.orqestria');
  const legacy = join(home, '.codersai');
  return (!existsSync(current) || !existsSync(join(current, 'token'))) && existsSync(legacy) ? legacy : current;
}
