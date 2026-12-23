/**
 * Runs a project command that may write only inside its working folder and reaches no network: the test
 * user of an app that keeps its data in that folder is made with it (roadmap/login.ts). A folder is
 * throwaway only when nothing outside it can change, a hosted or the person's own database included.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isolateAgentCommand, probeAgentIsolation, runProcess } from '@orqestria/providers';
import { OWNER_CREDENTIAL_FILES } from '../publish/fileHosting/build.ts';
import { runtimeCodePaths } from '../layout.ts';

export interface ConfinedRun { available(): Promise<boolean>; run: typeof runProcess }

export function confinedRun(home: string): ConfinedRun {
  return {
    available: async () => (await probeAgentIsolation()).supported,
    run: async (binary, args, options) => {
      const given = options.env ?? {};
      // The launch's own values (ports, the app's data folder) pass; the rest of the environment is filtered.
      const additions = Object.fromEntries(Object.entries(given).filter((entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== process.env[entry[0]]));
      const command = await isolateAgentCommand({
        binary, args, cwd: options.cwd, runtimeHome: home, env: given, additions, offline: true,
        denyReadDirs: [join(home, 'secrets'), join(home, 'publish')], denyReadFiles: OWNER_CREDENTIAL_FILES.map((path) => join(homedir(), path)),
        protectedWritePaths: runtimeCodePaths(), allowedLoopbackPorts: [],
      });
      if (!command.ok) throw new Error(`the command could not be confined: ${command.reason}`);
      try {
        return await runProcess(command.binary, command.args, { ...options, env: command.env, cleanupGroupOnExit: true });
      } finally {
        await command.cleanup?.();
      }
    },
  };
}
