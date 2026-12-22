/**
 * Encryption at rest for the secret store (secrets.ts): AES-256-GCM with a key that lives outside
 * the secrets folder. On a Mac the key sits in the login Keychain; elsewhere, or while the Keychain
 * cannot be reached, in a key file of its own (0600). A sealed value names the key it was sealed
 * with, so a value sealed with the file key stays readable after the Keychain comes back.
 *
 * Recovery: losing the key loses the sealed values (they must be typed in again); a key is never
 * replaced while one exists, so a Keychain that is only locked never orphans what it sealed.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const PREFIX = 'orqenc1';

/** Where one key comes from. `key(true)` may create it; `key(false)` only reads. */
export interface KeySource {
  readonly id: string;
  key(create: boolean): Buffer | null;
}

export class SecretCipher {
  private readonly sources: KeySource[];
  private readonly cache = new Map<string, Buffer>();

  constructor(sources: KeySource[]) {
    this.sources = sources;
  }

  static isSealed(text: string): boolean {
    return text.startsWith(`${PREFIX}:`);
  }

  seal(value: string): string {
    for (const source of this.sources) {
      const key = this.keyOf(source, true);
      if (!key) continue;
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return [PREFIX, source.id, iv.toString('base64'), cipher.getAuthTag().toString('base64'), body.toString('base64')].join(':');
    }
    throw new Error('no encryption key is available'); // i18n-ignore: an internal failure, the caller reports it
  }

  /** The value, or null when the text is damaged or its key is gone. */
  open(text: string): string | null {
    const [prefix, id, iv, tag, body] = text.split(':');
    const source = this.sources.find((s) => s.id === id);
    if (prefix !== PREFIX || !source || iv === undefined || tag === undefined || body === undefined) return null;
    const key = this.keyOf(source, false);
    if (!key) return null;
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
      decipher.setAuthTag(Buffer.from(tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]).toString('utf8');
    } catch {
      return null;
    }
  }

  private keyOf(source: KeySource, create: boolean): Buffer | null {
    const cached = this.cache.get(source.id);
    if (cached) return cached;
    let key: Buffer | null = null;
    try {
      key = source.key(create);
    } catch {
      key = null;
    }
    if (key?.length === 32) {
      this.cache.set(source.id, key);
      return key;
    }
    return null;
  }
}

const HEX_KEY = /^[0-9a-f]{64}$/;

/** A key in a file of its own, created once with 0600. */
export function fileKeySource(file: string): KeySource {
  return {
    id: 'file',
    key(create) {
      if (existsSync(file)) {
        const hex = readFileSync(file, 'utf8').trim();
        return HEX_KEY.test(hex) ? Buffer.from(hex, 'hex') : null;
      }
      if (!create) return null;
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const hex = randomBytes(32).toString('hex');
      writeFileSync(file, `${hex}\n`, { mode: 0o600, flag: 'wx' });
      return Buffer.from(hex, 'hex');
    },
  };
}

export type SecurityRunner = (args: string[]) => string;

const runSecurity: SecurityRunner = (args) => execFileSync('/usr/bin/security', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 });

/** `security` exits with 44 when the item does not exist; any other failure leaves the Keychain alone. */
const NOT_FOUND = 44;

/** A key in the Mac login Keychain, one per Orqestria data folder (`account`). */
export function keychainKeySource(account: string, run: SecurityRunner = runSecurity): KeySource {
  const service = 'Orqestria secret store'; // i18n-ignore: Keychain item name
  return {
    id: 'keychain',
    key(create) {
      try {
        const hex = run(['find-generic-password', '-s', service, '-a', account, '-w']).trim();
        return HEX_KEY.test(hex) ? Buffer.from(hex, 'hex') : null;
      } catch (error) {
        if (!create || (error as { status?: number }).status !== NOT_FOUND) return null;
      }
      const hex = randomBytes(32).toString('hex');
      // No -U: an item that appeared meanwhile is never overwritten.
      run(['add-generic-password', '-s', service, '-a', account, '-w', hex]);
      return Buffer.from(hex, 'hex');
    },
  };
}

/** The Keychain on a Mac with a key file for when it cannot be reached; the key file elsewhere. */
export function defaultSecretKeys(home: string, platform: NodeJS.Platform = process.platform): KeySource[] {
  const file = fileKeySource(join(home, 'secrets.key'));
  return platform === 'darwin' ? [keychainKeySource(home), file] : [file];
}
