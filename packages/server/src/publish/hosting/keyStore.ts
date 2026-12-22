/**
 * Where this installation's hosting device key lives. On macOS it is the login Keychain, reached
 * through `/usr/bin/security` with the secret on stdin, never in a process argument. Elsewhere (Linux,
 * the WSL runtime on Windows) there is no system store the runtime can reach, so the key is a file
 * only this user can read, next to the licence itself. A Keychain that cannot be read or written
 * (locked, refused) is reported as unavailable; the key is then never kept anywhere else.
 */
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runProcess } from '@orqestria/providers';
import { isDeviceSecret } from './keys.ts';

export interface HostingKeyStore {
  /** The kept secret, or null when there is none. Throws KeyStoreUnavailable when the store cannot be read. */
  read(): Promise<string | null>;
  /** Throws KeyStoreUnavailable when the store cannot keep it. */
  write(secret: string): Promise<void>;
  remove(): Promise<void>;
}

export class KeyStoreUnavailable extends Error {}

const SERVICE = 'Orqestria Hosting';
/** `security` exits with this when the item does not exist. */
const NOT_FOUND = 44;

/** One Keychain item per Orqestria home, so a second home on the same Mac keeps its own key. */
export function macKeychainStore(home: string, run: typeof runProcess = runProcess): HostingKeyStore {
  const account = `device-${createHash('sha256').update(home).digest('hex').slice(0, 16)}`;
  const options = { cwd: homedir(), env: { HOME: homedir(), PATH: '/usr/bin:/bin' }, timeoutMs: 10_000, cleanupGroupOnExit: true };
  const ok = (r: Awaited<ReturnType<typeof runProcess>>) => r.exitCode === 0 && !r.signal && !r.timedOut && !r.cancelled;
  return {
    async read() {
      const result = await run('/usr/bin/security', ['find-generic-password', '-s', SERVICE, '-a', account, '-w'], { ...options, maxBytes: 4096 });
      if (result.exitCode === NOT_FOUND) return null;
      if (!ok(result)) throw new KeyStoreUnavailable(`security exited ${String(result.exitCode)}`);
      const secret = result.stdout.trim();
      return isDeviceSecret(secret) ? secret : null;
    },
    async write(secret) {
      if (!isDeviceSecret(secret)) throw new KeyStoreUnavailable('not a device secret');
      const input = `add-generic-password -U -a '${account}' -s '${SERVICE}' -w '${secret}'\n`;
      const result = await run('/usr/bin/security', ['-i'], { ...options, maxBytes: 0, input });
      if (!ok(result)) throw new KeyStoreUnavailable(`security exited ${String(result.exitCode)}`);
    },
    async remove() {
      await run('/usr/bin/security', ['delete-generic-password', '-s', SERVICE, '-a', account], { ...options, maxBytes: 4096 });
    },
  };
}

/** A file only this user can read, in the runtime's secrets folder. */
export function secretFileStore(dir: string): HostingKeyStore {
  const file = join(dir, 'hosting-device.key');
  return {
    async read() {
      try {
        const secret = readFileSync(file, 'utf8').trim();
        return isDeviceSecret(secret) ? secret : null;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw new KeyStoreUnavailable((error as Error).message);
      }
    },
    async write(secret) {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(file, secret, { mode: 0o600 });
        chmodSync(file, 0o600);
      } catch (error) {
        throw new KeyStoreUnavailable((error as Error).message);
      }
    },
    async remove() {
      rmSync(file, { force: true });
    },
  };
}

export function hostingKeyStore(home: string, secretsDir: string, platform: NodeJS.Platform = process.platform): HostingKeyStore {
  return platform === 'darwin' ? macKeychainStore(home) : secretFileStore(secretsDir);
}
