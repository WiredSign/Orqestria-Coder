/** A catalog URL selects a preview; it grants neither filesystem nor installation authority. */
export interface CatalogSelection { package: string; version: string }
export interface RepositoryProjectSelection { repository: string }

// SemVer 2.0: numeric pre-release identifiers cannot contain leading zeroes.
const NUMBER = '(?:0|[1-9][0-9]*)';
const PRE = '(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)';
const SEMVER = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-${PRE}(?:\\.${PRE})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?![\\s\\S])`);
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/;

export function parseCatalogLink(value: string): CatalogSelection | null {
  if (value.length > 512 || !value.startsWith('orqestria://catalog/install?') || /[\x00-\x20\x7f]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'orqestria:' || url.hostname !== 'catalog' || url.pathname !== '/install' || url.username || url.password || url.port || url.hash) return null;
    const keys = [...url.searchParams.keys()];
    if (keys.length !== 2 || !keys.includes('package') || !keys.includes('version')) return null;
    const slug = url.searchParams.get('package') ?? '';
    const version = url.searchParams.get('version') ?? '';
    // A raw + in a URI query is a space; require encodeURIComponent on the sender.
    if (!SLUG.test(slug) || version.length > 100 || !SEMVER.test(version)) return null;
    return { package: slug, version };
  } catch {
    return null;
  }
}

/** Only a curated repository identifier may cross the OS URL boundary. */
export function parseRepositoryProjectLink(value: string): RepositoryProjectSelection | null {
  if (value.length > 512 || !value.startsWith('orqestria://catalog/project?') || /[\x00-\x20\x7f]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'orqestria:' || url.hostname !== 'catalog' || url.pathname !== '/project' || url.username || url.password || url.port || url.hash) return null;
    const keys = [...url.searchParams.keys()];
    const repository = url.searchParams.get('repository') ?? '';
    return keys.length === 1 && keys[0] === 'repository' && SLUG.test(repository) ? { repository } : null;
  } catch {
    return null;
  }
}

function parseSelection(value: string): CatalogSelection | RepositoryProjectSelection | null {
  return parseCatalogLink(value) ?? parseRepositoryProjectLink(value);
}

/** Reopen a dismissed preview even when the same validated selection is clicked again. */
export function catalogNavigationScript(hash: string): string {
  const target = JSON.stringify(hash);
  return `if (location.hash === ${target}) window.dispatchEvent(new HashChangeEvent('hashchange')); else location.hash = ${target}`; // i18n-ignore: JavaScript for a trusted internal route
}

interface CatalogEvents {
  on(event: 'open-url', listener: (event: { preventDefault(): void }, url: string) => void): unknown;
  on(event: 'second-instance', listener: (event: unknown, argv: string[]) => void): unknown;
}

/** Bind before app.whenReady(), since macOS delivers cold open-url events while starting. */
export function bindCatalogLinks(app: CatalogEvents, argv: readonly string[], open: (hash: string) => void, show: () => void): { ready(): void; pause(): void } {
  let available = false;
  let pending: CatalogSelection | RepositoryProjectSelection | null = null;
  const flush = () => {
    if (!available || !pending) return;
    const next = pending;
    pending = null;
    open('repository' in next
      ? `#/catalog?repository=${encodeURIComponent(next.repository)}`
      : `#/catalog?package=${encodeURIComponent(next.package)}&version=${encodeURIComponent(next.version)}`);
  };
  const receive = (url: string) => {
    const selection = parseSelection(url);
    if (!selection) return;
    pending = selection;
    show();
    flush();
  };
  for (const value of argv) receive(value);
  app.on('open-url', (event, url) => { event.preventDefault(); receive(url); });
  app.on('second-instance', (_event, args) => {
    const selected = args.findLast((value) => parseSelection(value) !== null);
    if (selected) receive(selected);
    else show();
  });
  return { ready() { available = true; flush(); }, pause() { available = false; } };
}
