import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';

/**
 * Local API token. Any process on the machine can reach 127.0.0.1, and a web page can try to via
 * DNS rebinding; the token (file mode 0600, readable only by the user) plus the Host/Origin checks
 * in http.ts keep the API to the user's own UI and tools.
 */
export function loadOrCreateToken(path: string): string {
  if (existsSync(path)) {
    const token = readFileSync(path, 'utf8').trim();
    if (/^[a-f0-9]{64}$/.test(token)) {
      chmodSync(path, 0o600);
      return token;
    }
  }
  const token = randomBytes(32).toString('hex');
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return token;
}

export function tokenMatches(expected: string, header: string | undefined): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice(7).trim());
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want);
}

/** Replacement breaks any pre-existing hard link instead of updating the old inode. */
export function rotateOwnerToken(path: string): string {
  const token = randomBytes(32).toString('hex');
  const temporary = `${path}.${randomBytes(12).toString('hex')}.new`;
  try {
    writeFileSync(temporary, `${token}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
  return token;
}
