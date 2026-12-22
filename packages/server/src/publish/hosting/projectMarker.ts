/**
 * The project marker `.orqestria/project.json` (spec "Fiók, eszköz és marker"): the opaque hosting
 * project id and the schema version, nothing else. It may be committed to Git. It names which VPS a
 * folder belongs to; it never authorizes anything and never carries an address or a credential, so a
 * marker with any other field is not ours and is ignored.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';

export const MARKER_FILE = '.orqestria/project.json';
const SCHEMA_VERSION = 1;
const marker = z.object({ projectId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), schemaVersion: z.literal(SCHEMA_VERSION) }).strict();

export function readMarker(repoPath: string): { projectId: string } | null {
  try {
    const parsed = marker.safeParse(JSON.parse(readFileSync(join(repoPath, MARKER_FILE), 'utf8')));
    return parsed.success ? { projectId: parsed.data.projectId } : null;
  } catch {
    return null;
  }
}

export function writeMarker(repoPath: string, projectId: string): void {
  const file = join(repoPath, MARKER_FILE);
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ projectId, schemaVersion: SCHEMA_VERSION }, null, 2)}\n`);
  renameSync(temp, file);
}

export function newHostingProjectId(): string {
  return `prj_${randomBytes(10).toString('hex')}`;
}
