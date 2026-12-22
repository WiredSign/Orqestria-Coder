import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, posix, resolve, win32 } from 'node:path';
import { m } from '@orqestria/i18n';
import { DomainError } from './errors.ts';

/**
 * True when `child` is `parent` itself or inside it (both already resolved). On win32 case does
 * not matter and `/` and `\` are the same; `platform` is injectable so that is tested anywhere.
 */
export function isInside(child: string, parent: string, platform: NodeJS.Platform = process.platform): boolean {
  const rules = platform === 'win32' ? win32 : posix;
  const rel = rules.relative(parent, child);
  // `..` as a whole first segment leaves the parent; a name that merely starts with two dots (`..cache`) does not.
  return rel === '' || (!rules.isAbsolute(rel) && rel.split(rules.sep)[0] !== '..');
}

export async function realDirectory(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new DomainError('validation_error', m.srv_core_path_not_absolute(), { path });
  let real: string;
  try {
    real = await realpath(resolve(path));
  } catch {
    throw new DomainError('validation_error', m.srv_core_path_missing(), { path });
  }
  const info = await stat(real);
  if (!info.isDirectory()) throw new DomainError('validation_error', m.srv_core_path_not_directory(), { path });
  return real;
}

/**
 * Rejects paths in temp dirs and other forbidden roots (see RuntimeConfig.forbiddenRoots). `what`
 * is the sentence's subject in the current language (m.srv_core_location_…() during a request).
 */
export function assertAllowedLocation(path: string, forbiddenRoots: string[], what: string): void {
  for (const root of forbiddenRoots) {
    if (isInside(path, root)) {
      throw new DomainError('forbidden_path', m.srv_core_location_forbidden({ what, root }), { path, root });
    }
  }
}
