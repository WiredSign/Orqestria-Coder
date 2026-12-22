/**
 * Path rules that differ between Windows and POSIX. `platform` defaults to the running one and is
 * injectable, so the Windows rules are tested on any machine.
 */

/**
 * Whether two paths name the same place. On Windows case does not matter, `/` and `\` are the
 * same, and a trailing separator is ignored (`git worktree list` prints `C:/…` where Orqestria
 * stores `C:\…`). POSIX compares exactly, as before.
 */
export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') return a === b;
  const normal = (p: string) => p.replace(/\//g, '\\').replace(/(?<=.)\\+$/, '').toLowerCase();
  return normal(a) === normal(b);
}

/** True for an absolute path of either platform: `/x`, `C:\x`, `C:/x` or `\\server\share`. */
export function isAbsoluteAny(p: string): boolean {
  return /^(?:[\\/]|[A-Za-z]:[\\/])/.test(p);
}
