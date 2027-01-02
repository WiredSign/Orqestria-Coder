/**
 * The Roadmap's deterministic coverage of a change (the check behind the reviewers' reading): every
 * changed product file has a part (claimed by the change set, a source of a live part, or exempted with
 * a reason the reviewers see), a deleted source file makes its part change, and a route, page, table or
 * setting the change adds is named somewhere in the Roadmap, except the defaults a framework brings with a new
 * settings template. Pure functions over what Git reports; it
 * proves that nothing is left without a place, not that a part's words are right.
 */
import type { StageInput } from './maintenance.ts';

export interface ChangedFile { path: string; status: 'added' | 'modified' | 'deleted' }
export interface CoverageItem { id: string; title: string; description: string; route: string | null; criteria: string[]; codePaths: string[] }
export interface Surface { kind: 'route' | 'page' | 'table' | 'setting'; path: string; name: string }
export type CoverageGap =
  | { kind: 'unowned'; path: string }
  | { kind: 'deleted_source'; path: string; itemId: string; title: string }
  | { kind: 'surface'; path: string; surface: Surface };

/** Files that are no product behaviour of their own: tests, lock files, docs, CI, tooling, Orqestria's own folder. */
const NOT_PRODUCT = [
  /(^|\/)(test|tests|__tests__|__mocks__|spec|e2e|cypress|playwright)\//i,
  /\.(test|spec)\.[cm]?[jt]sx?$/i,
  /Test\.php$/,
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|composer\.lock|Cargo\.lock|poetry\.lock|Gemfile\.lock|go\.sum|uv\.lock)$/,
  /\.(md|mdx|txt|rst)$/i,
  /(^|\/)(docs|\.github|\.circleci|\.vscode|\.idea|\.husky|\.orqestria|\.claude)\//,
  /(^|\/)(\.gitlab-ci\.yml|bitbucket-pipelines\.yml|\.gitignore|\.gitattributes|\.editorconfig|\.nvmrc|\.npmrc|\.prettierrc[^/]*|\.prettierignore|\.eslintrc[^/]*|\.eslintignore|eslint\.config\.[^/]+|tsconfig[^/]*\.json|vitest\.config\.[^/]+|jest\.config\.[^/]+|playwright\.config\.[^/]+|phpunit\.xml(\.dist)?|\.env\.(example|sample|dist)|LICENSE[^/]*)$/i,
];

export function isProduct(path: string): boolean {
  return !NOT_PRODUCT.some((pattern) => pattern.test(path));
}

const SETTINGS_FILE = /(^|\/)\.env\.(example|sample|dist)$/;

/** Whether a file's additions are read for surfaces: product code and the settings template. */
export function scansForSurfaces(path: string): boolean {
  return isProduct(path) || SETTINGS_FILE.test(path);
}
const ROUTE_LINES = [
  /Route::(?:get|post|put|patch|delete|any|match|resource|apiResource|view)\(\s*['"]([^'"]+)['"]/g,
  /\b(?:app|router|server|api|routes?)\.(?:get|post|put|patch|delete|all|route)\(\s*['"`](\/[^'"`]*)['"`]/g,
  /@(?:app|router|bp|blueprint|api)\.(?:route|get|post|put|patch|delete)\(\s*['"](\/[^'"]*)['"]/g,
];
const TABLE_LINES = [
  /Schema::create\(\s*['"](\w+)['"]/g,
  /\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?[`"[]?(\w+)/gi,
  /\bcreateTable\(\s*['"](\w+)['"]/g,
  /^\s*model\s+(\w+)\s*\{/g,
];
const MIGRATION_FILE = /(^|\/)(migrations?|database\/migrations)\/|\.prisma$/;

/** The path's static start: "/orders/{id}/ship" → "/orders"; nothing for the root alone. */
function staticRoute(segments: string[]): string | null {
  const kept: string[] = [];
  for (const segment of segments) {
    if (!segment || /^\(.*\)$/.test(segment)) continue;
    if (/^[{:[<*]/.test(segment)) break;
    kept.push(segment);
  }
  return kept.length ? `/${kept.join('/')}` : null;
}

function pageRoute(path: string): string | null {
  const next = /(?:^|\/)app\/(?:(.+)\/)?page\.(?:tsx|jsx|ts|js|mdx)$/.exec(path);
  if (next) return staticRoute((next[1] ?? '').split('/'));
  const svelte = /(?:^|\/)src\/routes\/(?:(.+)\/)?\+page\.svelte$/.exec(path);
  if (svelte) return staticRoute((svelte[1] ?? '').split('/'));
  const pages = /(?:^|\/)pages\/(.+)\.(?:tsx|jsx|ts|js|vue)$/.exec(path);
  if (pages) {
    const segments = pages[1]!.split('/').filter((s) => s !== 'index');
    if (segments[0]?.startsWith('_') || segments[0] === 'api') return null;
    return staticRoute(segments);
  }
  return null;
}

/** What a changed file adds that a person would use: from its added lines, and for a new file its path. */
export function surfacesOf(path: string, addedLines: string[], isNew: boolean): Surface[] {
  const out: Surface[] = [];
  const add = (kind: Surface['kind'], name: string | null) => {
    if (name && !out.some((s) => s.kind === kind && s.name === name)) out.push({ kind, path, name });
  };
  if (SETTINGS_FILE.test(path)) {
    for (const line of addedLines) add('setting', /^\s*([A-Z][A-Z0-9_]*)\s*=/.exec(line)?.[1] ?? null);
    return out;
  }
  if (isNew) add('page', pageRoute(path));
  for (const line of addedLines) {
    for (const pattern of ROUTE_LINES) for (const match of line.matchAll(pattern)) add('route', staticRoute(match[1]!.split('/')));
    if (MIGRATION_FILE.test(path)) for (const pattern of TABLE_LINES) for (const match of line.matchAll(pattern)) add('table', match[1]!);
  }
  return out;
}

/** Whether the Roadmap's words name a surface: its path, or its last word in singular or plural. */
function named(surface: Surface, texts: string): boolean {
  const name = surface.name.toLowerCase();
  if (texts.includes(name) || texts.includes(name.replace(/_/g, ' '))) return true;
  const word = name.split(/[/_]/).filter(Boolean).at(-1) ?? '';
  const stem = word.length > 4 && word.endsWith('es') ? word.slice(0, -2) : word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : word;
  return stem.length >= 3 && new RegExp(`(^|[^a-z0-9])${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(texts);
}

/** What a list of source entries claims: each file it names, and every file under a folder entry ending in "/". */
export function claimsOf(entries: Iterable<string>): (path: string) => boolean {
  const files = new Set<string>(), folders: string[] = [];
  for (const entry of entries) {
    if (entry.endsWith('/')) folders.push(entry);
    else files.add(entry);
  }
  return (path) => files.has(path) || folders.some((folder) => path.startsWith(folder));
}

export function coverageGaps(input: { changed: ChangedFile[]; added: Record<string, string[]>; value: StageInput; items: CoverageItem[] }): CoverageGap[] {
  const { changed, added, value, items } = input;
  const exempt = claimsOf((value.exempt ?? []).map((e) => e.path));
  const claimed = claimsOf(value.changes.flatMap((c) => c.sourcePaths));
  const owned = claimsOf(items.flatMap((item) => item.codePaths));
  const changedParts = new Set(value.changes.flatMap((c) => (c.op === 'update' || c.op === 'archive' ? [c.itemId] : [])));
  const texts = [
    ...items.flatMap((item) => [item.title, item.description, item.route ?? '', ...item.criteria]),
    ...value.changes.flatMap((c) => (c.op === 'add' ? [c.title, c.description, c.route ?? '', ...c.criteria] : c.op === 'update' ? [c.title ?? '', c.description ?? '', c.route ?? '', ...(c.criteria ?? [])] : [])),
  ].join('\n').toLowerCase();
  // A settings template the change creates starts a framework in its folder: the settings it lists and the tables of
  // the migrations added with it are the framework's defaults, which no person decides. A later addition is a decision.
  const starters = changed.flatMap((file) => (file.status === 'added' && SETTINGS_FILE.test(file.path) ? [file.path.slice(0, file.path.lastIndexOf('/') + 1)] : []));
  const isDefault = (file: ChangedFile, surface: Surface) => (surface.kind === 'setting' || surface.kind === 'table') && file.status === 'added' && starters.some((folder) => file.path.startsWith(folder));
  const gaps: CoverageGap[] = [];
  for (const file of changed) {
    if (file.status === 'deleted') {
      for (const item of items) if (item.codePaths.includes(file.path) && !changedParts.has(item.id)) gaps.push({ kind: 'deleted_source', path: file.path, itemId: item.id, title: item.title });
      continue;
    }
    if (exempt(file.path)) continue;
    if (isProduct(file.path) && !claimed(file.path) && !owned(file.path)) gaps.push({ kind: 'unowned', path: file.path });
    if (!scansForSurfaces(file.path)) continue;
    // A new page file the set places under a part has its place, whatever language the Roadmap is written in: a
    // Hungarian part never contains the English name a page file carries (resources/js/pages/users/Index.vue). A
    // route, table or setting is still named in the Roadmap's words (a criterion, a description or the part's route).
    const placed = file.status === 'added' && claimed(file.path);
    for (const surface of surfacesOf(file.path, added[file.path] ?? [], file.status === 'added')) {
      if (!isDefault(file, surface) && !(placed && surface.kind === 'page') && !named(surface, texts)) gaps.push({ kind: 'surface', path: file.path, surface });
    }
  }
  return gaps;
}
