/**
 * Credentials by reference (ENGINEERING.md "Security invariants": secret references, not
 * plaintext). Values live in files under $ORQESTRIA_HOME/secrets (directory 0700, files 0600);
 * the database and the API only ever see `file:<id>` references. Same protection level as the
 * API token file. A store given a cipher (secretCipher.ts) also encrypts what it writes, and still
 * reads the plain files written before.
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SecretCipher } from './secretCipher.ts';

const REF = /^file:([0-9a-f-]{36})$/;

export class SecretStore {
  private readonly dir: string;
  private readonly cipher: SecretCipher | null;

  constructor(dir: string, o: { cipher?: SecretCipher } = {}) {
    this.dir = dir;
    this.cipher = o.cipher ?? null;
  }

  put(value: string): string {
    const stored = this.cipher ? this.cipher.seal(value) : value;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    const id = randomUUID();
    writeFileSync(join(this.dir, id), stored, { mode: 0o600, flag: 'wx' });
    return `file:${id}`;
  }

  get(ref: string | null | undefined): string | null {
    const id = ref ? REF.exec(ref)?.[1] : undefined;
    if (!id) return null;
    let text: string;
    try {
      text = readFileSync(join(this.dir, id), 'utf8');
    } catch {
      return null;
    }
    if (!SecretCipher.isSealed(text)) return text;
    return this.cipher ? this.cipher.open(text) : null;
  }

  delete(ref: string | null | undefined): void {
    const id = ref ? REF.exec(ref)?.[1] : undefined;
    if (id) rmSync(join(this.dir, id), { force: true });
  }
}
