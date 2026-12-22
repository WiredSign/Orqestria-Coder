/**
 * Paths in the page. The runtime reports and takes paths in its own platform's style (`/Users/me`
 * on macOS and Linux, `C:\Users\me` or `\\server\share` on Windows) and the page does not know
 * which, so a path is read by how it starts. A path that starts with `/` is POSIX, where a
 * backslash is an ordinary character of a folder name; every other path splits at both slashes.
 */

/** True for an absolute path of either style: `/x`, `C:\x`, `C:/x` or `\\server\share`. */
export function isAbsolutePath(p: string): boolean {
  return /^(?:[\\/]|[A-Za-z]:[\\/])/.test(p);
}

/**
 * The root of a path and the folder names below it, in order. The root of a POSIX path is `/`; of
 * a drive path the drive with a backslash (`C:\`, whichever slash the path used); of a network
 * share the server and share (`\\server\share\`). A relative path has the root `''`.
 */
export function pathParts(p: string): { root: string; parts: string[] } {
  const share = /^\\\\([^\\/]+)[\\/]+([^\\/]+)/.exec(p);
  const drive = /^([A-Za-z]:)(?=[\\/]|$)/.exec(p);
  let root = '';
  let rest = p;
  if (share) {
    root = `\\\\${share[1]}\\${share[2]}\\`;
    rest = p.slice(share[0].length);
  } else if (drive) {
    root = `${drive[1]}\\`;
    rest = p.slice(drive[1]!.length);
  } else if (p.startsWith('/')) {
    root = '/';
  }
  const parts = rest.split(root === '/' ? /\/+/ : /[\\/]+/).filter(Boolean);
  return { root, parts };
}

/** The name of the folder a path points at: its last part. A drive or a share is named by itself, `/` by nothing. */
export function baseName(p: string): string {
  const { root, parts } = pathParts(p);
  return parts.at(-1) ?? /^[A-Za-z]:/.exec(root)?.[0] ?? /^\\\\[^\\]+\\([^\\]+)/.exec(root)?.[1] ?? '';
}
