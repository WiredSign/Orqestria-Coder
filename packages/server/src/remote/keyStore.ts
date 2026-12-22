/**
 * Protected storage for this computer's Ed25519 Remote Control device key (`<d>.<x>`).
 * Uses macOS Keychain (`Orqestria Remote Control`) via `/usr/bin/security -i` on stdin (never argv),
 * and an owner-only `0600` file in `secrets/` on Linux / WSL. Separate from `Orqestria Hosting`
 * so revoking or resetting Remote Control never disturbs VPS hosting keys.
 */
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runProcess } from '@orqestria/providers';
import { isEd25519Secret } from '@orqestria/remote-protocol';

export interface RemoteKeyStore {
  read(): Promise<string | null>;
  write(secret: string): Promise<void>;
  remove(): Promise<void>;
}

export class RemoteKeyStoreUnavailable extends Error {}

const SERVICE = 'Orqestria Remote Control';
const NOT_FOUND = 44;

export function macKeychainStore(home: string, run: typeof runProcess = runProcess): RemoteKeyStore {
  const account = `remote-${createHash('sha256').update(home).digest('hex').slice(0, 16)}`;
  const options = { cwd: homedir(), env: { HOME: homedir(), PATH: '/usr/bin:/bin' }, timeoutMs: 10_000, cleanupGroupOnExit: true };
  const ok = (r: Awaited<ReturnType<typeof runProcess>>) => r.exitCode === 0 && !r.signal && !r.timedOut && !r.cancelled;
  return {
    async read() {
      const result = await run('/usr/bin/security', ['find-generic-password', '-s', SERVICE, '-a', account, '-w'], { ...options, maxBytes: 4096 });
      if (result.exitCode === NOT_FOUND) return null;
      if (!ok(result)) throw new RemoteKeyStoreUnavailable(`security exited ${String(result.exitCode)}`); // i18n-ignore: internal diagnostic
      const secret = result.stdout.trim();
      return isEd25519Secret(secret) ? secret : null;
    },
    async write(secret) {
      if (!isEd25519Secret(secret)) throw new RemoteKeyStoreUnavailable('invalid remote device secret'); // i18n-ignore: internal diagnostic
      const input = `add-generic-password -U -a '${account}' -s '${SERVICE}' -w '${secret}'\n`;
      const result = await run('/usr/bin/security', ['-i'], { ...options, maxBytes: 0, input });
      if (!ok(result)) throw new RemoteKeyStoreUnavailable(`security exited ${String(result.exitCode)}`); // i18n-ignore: internal diagnostic
    },
    async remove() {
      await run('/usr/bin/security', ['delete-generic-password', '-s', SERVICE, '-a', account], { ...options, maxBytes: 4096 });
    },
  };
}

export function secretFileStore(dir: string): RemoteKeyStore {
  const file = join(dir, 'remote-device.key');
  return {
    async read() {
      try {
        const secret = readFileSync(file, 'utf8').trim();
        return isEd25519Secret(secret) ? secret : null;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw new RemoteKeyStoreUnavailable((error as Error).message);
      }
    },
    async write(secret) {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(file, secret, { mode: 0o600 });
        chmodSync(file, 0o600);
      } catch (error) {
        throw new RemoteKeyStoreUnavailable((error as Error).message);
      }
    },
    async remove() {
      rmSync(file, { force: true });
    },
  };
}

export function remoteKeyStore(home: string, secretsDir: string, platform: NodeJS.Platform = process.platform): RemoteKeyStore {
  return platform === 'darwin' ? macKeychainStore(home) : secretFileStore(secretsDir);
}
