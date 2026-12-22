/** A portable ZIP from one immutable design revision; no shell, archive dependency or absolute paths. */
import { readFile } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import type { DesignBundle } from './types.ts';

export async function designArchive(bundle: DesignBundle): Promise<Buffer> {
  const entries = [...new Map([{ name: 'design.md', path: bundle.markdownPath }, ...bundle.images.map(image => ({ name: image.relativePath, path: image.path }))].map(entry => [entry.name, entry])).values()];
  return fileArchive(entries);
}

/** Known relative entry names and immutable files supplied by the owning service. */
export async function fileArchive(entries: Array<{ name: string; path: string }>): Promise<Buffer> {
  const local: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const bytes = await readFile(entry.path);
    const checksum = crc32(bytes);
    // Stored entries are already compressed images. DOS date is fixed at 1980-01-01 for reproducibility.
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(0x21, 12); header.writeUInt32LE(checksum, 14);
    header.writeUInt32LE(bytes.length, 18); header.writeUInt32LE(bytes.length, 22); header.writeUInt16LE(name.length, 26);
    local.push(header, name, bytes);
    const index = Buffer.alloc(46);
    index.writeUInt32LE(0x02014b50); index.writeUInt16LE(20, 4); index.writeUInt16LE(20, 6); index.writeUInt16LE(0x800, 8);
    index.writeUInt16LE(0x21, 14); index.writeUInt32LE(checksum, 16);
    index.writeUInt32LE(bytes.length, 20); index.writeUInt32LE(bytes.length, 24); index.writeUInt16LE(name.length, 28);
    index.writeUInt32LE(offset, 42); central.push(index, name);
    offset += header.length + name.length + bytes.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
