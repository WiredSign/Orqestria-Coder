/**
 * What the app's window may do. It shows the runtime's page on 127.0.0.1 and nothing else: links go
 * to the person's browser, the page gets only the permissions it uses, and the shell acts only on
 * messages from that page. "Open project" first opens an empty tab and later sends it to the started
 * app (packages/ui/app/pendingTab.ts); inside the app that tab stays hidden and its address opens in
 * the browser.
 */

const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen']);

function parse(url: unknown): URL | null {
  if (typeof url !== 'string') return null;
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** The runtime's own page: http://127.0.0.1:<port>/… */
export function isOwnPage(url: string | undefined, port: number): boolean {
  const u = parse(url);
  return u !== null && u.protocol === 'http:' && u.hostname === '127.0.0.1' && u.port === String(port);
}

/** A new version comes only from orqestria.com's download folder, over https: a dmg on Mac, the processor's own exe on Windows or AppImage on Linux. */
export function isAllowedDownload(
  url: unknown,
  target: { platform?: NodeJS.Platform; arch?: 'x64' | 'arm64' } = { platform: 'darwin' },
): boolean {
  const u = parse(url);
  if (
    u === null ||
    u.protocol !== 'https:' ||
    u.hostname !== 'orqestria.com' ||
    Boolean(u.username) ||
    Boolean(u.password) ||
    !u.pathname.startsWith('/download/')
  ) {
    return false;
  }
  if (target.platform === 'win32') {
    const arch = target.arch ?? 'x64';
    return u.pathname.endsWith(`-${arch}.exe`);
  }
  if (target.platform === 'linux') return u.pathname.endsWith(`-${target.arch ?? 'x64'}.AppImage`);
  return u.pathname.endsWith('.dmg');
}

/** A release's notes page on orqestria.com, opened in the browser before an update. */
export function isReleaseNotes(url: unknown): boolean {
  const u = parse(url);
  return u !== null && u.protocol === 'https:' && u.hostname === 'orqestria.com' && !u.username && !u.password
    && u.pathname.startsWith('/download/') && u.pathname.endsWith('.html');
}

function isExternal(u: URL): boolean {
  return u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:';
}

/** A link or window.open: web and mail addresses open in the browser, "Open project"'s empty tab stays hidden. */
export function windowOpenAction(url: string): 'external' | 'pending' | 'deny' {
  if (url === 'about:blank') return 'pending';
  const u = parse(url);
  return u !== null && isExternal(u) ? 'external' : 'deny';
}

/** The window itself stays on the runtime's page; another web or mail address opens in the browser. */
export function navigationAction(url: string, port: number): 'allow' | 'external' | 'deny' {
  if (isOwnPage(url, port)) return 'allow';
  const u = parse(url);
  return u !== null && isExternal(u) ? 'external' : 'deny';
}

/** Copying to the clipboard and full screen, for the runtime's own page only. */
export function allowPermission(permission: string, url: string | undefined, port: number): boolean {
  return ALLOWED_PERMISSIONS.has(permission) && isOwnPage(url, port);
}

/** Audio only, on the main app frame. Camera and embedded previews remain denied. */
export function allowVoicePermission(input: { ownWindow: boolean; mainFrame: boolean; permission: string; url: string | undefined; port: number; mediaTypes: string[] }): boolean {
  return input.ownWindow && input.mainFrame && input.permission === 'media'
    && isOwnPage(input.url, input.port) && input.mediaTypes.length === 1 && input.mediaTypes[0] === 'audio';
}
