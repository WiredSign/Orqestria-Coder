/**
 * The package of a release for an Orqestria server (plan step A2): one canonical JSON document
 * with the release's settings and the files of its commit, in the shape the SSH runner's upload
 * takes them, sorted by path. Its SHA-256 is the release digest, so the app that approved it, the
 * runner that received it and orqestria.com that took the receipt all check the same bytes, and
 * the settings the runner installs with are part of what was approved.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson } from '../approvals.ts';
import type { SshSourceFile } from '../ssh/connection.ts';

export const PACKAGE_FORMAT = 'orqestria-release-1';

/** The SSH runner takes 64 MB of files; base64 makes them a third larger. */
export const PACKAGE_MAX_BYTES = 96 * 1024 * 1024;

export interface ReleaseSettings {
  port: number;
  healthPath: string;
}

export interface ReleasePackage {
  format: typeof PACKAGE_FORMAT;
  settings: ReleaseSettings;
  files: SshSourceFile[];
}

/** A path the health check may ask for: the SSH runner's own rule. */
const HEALTH_PATH = /^\/(?!\/)[^\x00-\x20\\]{0,499}$/;

const schema = z.object({
  format: z.literal(PACKAGE_FORMAT),
  settings: z.object({ port: z.number().int().min(1).max(65535), healthPath: z.string().regex(HEALTH_PATH) }).strict(),
  files: z.array(z.object({ path: z.string().min(1).max(1000), content: z.string(), executable: z.boolean() }).strict()).min(1).max(20_000),
}).strict();

export function isHealthPath(value: string): boolean {
  return HEALTH_PATH.test(value);
}

/** The bytes of a package: the same settings and files always give the same bytes. */
export function packageBytes(settings: ReleaseSettings, files: SshSourceFile[]): Buffer {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return Buffer.from(canonicalJson({ format: PACKAGE_FORMAT, settings, files: sorted }), 'utf8');
}

/** `sha256:` and the 64 hex digits of the bytes. */
export function digestOf(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** The package these bytes hold, or null when they are not one. */
export function readPackage(bytes: Uint8Array): ReleasePackage | null {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    return null;
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
