/**
 * Agent pictures a person uploads in the agent editor. A picture is stored once, under a name made
 * from its content, and served at /avatars/<name> without the token, like the built-in portraits:
 * an <img> cannot send one. The type comes from the file's first bytes, never from a header, so
 * only PNG, JPEG and WebP pictures are ever stored or served.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { DomainError } from './errors.ts';

/** Largest agent picture accepted; the editor crops and shrinks a picture well below it before uploading. */
export const MAX_AVATAR_BYTES = 2 * 1024 * 1024;

const TYPES = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' } as const;
type Extension = keyof typeof TYPES;

/** The only names /avatars/ answers to: what save() writes. */
const STORED_NAME = /^[0-9a-f]{32}\.(png|jpg|webp)$/;

function extensionOf(bytes: Buffer): Extension | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

export class AvatarStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  /** Stores the picture and returns the URL an agent's avatarUrl points at. */
  async save(bytes: Buffer): Promise<{ url: string }> {
    const ext = extensionOf(bytes);
    if (!ext) throw new DomainError('validation_error', m.srv_core_avatar_not_a_picture());
    const name = `${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}.${ext}`;
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await writeFile(join(this.root, name), bytes, { mode: 0o600 });
    return { url: `/avatars/${name}` };
  }

  /** A stored picture by its file name, or null for any other name. */
  async read(name: string): Promise<{ bytes: Buffer; mime: string } | null> {
    if (!STORED_NAME.test(name)) return null;
    try {
      return { bytes: await readFile(join(this.root, name)), mime: TYPES[name.split('.')[1] as Extension] };
    } catch {
      return null;
    }
  }
}
