/**
 * Production analysis (design §7): what a plain folder, the export of one commit, says about how it
 * can be published. It reads that folder only, through `folder.ts`, which lists no `.env` file (only
 * `.env.example` and `.env.sample`) and no symbolic link, and reads nothing it did not list. Every
 * read in this file goes through that guard; the helpers it takes from other modules are pure (they
 * get text, not a path). From the example files it takes names, and the few values that decide a
 * field; no value reaches a result.
 *
 * Reused, not rewritten: `detectStack` (codeStats.ts) names the frameworks from the paths and the
 * manifests, which works on any list of paths, so it runs on this folder's files; the launch
 * detector's text helpers (`queueCommandFromComposerJson`, `schedulesJobsIn`) tell a Laravel app's
 * queue worker and scheduler; `hasFrontEndDevServer` (preview.ts) tells a front end with a dev
 * server. Not reused: `codeStats` reads git trees, so its walk is not called, `detectRecipe` and
 * `detectCommand` read files by path (and follow links), and a dev command is no start command.
 *
 * Every field says how sure it is, and the evidence names the file that gave the value. A value
 * found in a file the project owns is `sure`, a value inferred from the stack or a convention is a
 * `guess`, and a field nothing speaks to is `unknown` with a null value. A field derived from the
 * runtime is never surer than the runtime, and a command is never surer than its package manager. A
 * null value that is `sure` or a `guess` means "nothing to do here" or "none seen" (a static site has
 * no start command), so a consumer tests the value, never the field.
 */
import { detectStack, manifestNames } from '../../codeStats.ts';
import { queueCommandFromComposerJson, schedulesJobsIn } from '../../launch/detect.ts';
import { hasFrontEndDevServer } from '../../preview.ts';
import type { SourceRevision } from '../types.ts';
import { classifyEnv } from './envClass.ts';
import { type EnvLine, envNamesInCode, exampleLines, type Folder, isObject, listFiles, openFolder } from './folder.ts';
import type { Certainty, EnvName, Field, PackageKind, ProjectAnalysis } from './types.ts';

type Runtime = 'static' | 'node' | 'php' | 'python' | 'other';
type JsManager = 'npm' | 'pnpm' | 'yarn' | 'bun';
type DatabaseKind = 'postgres' | 'mysql' | 'sqlite' | 'other';
type PackageManager = NonNullable<ProjectAnalysis['packageManager']['value']>;
type Manifest = Parameters<typeof detectStack>[1][number];

// --- Fields -----------------------------------------------------------------------------------

function field<T>(value: T | null, certainty: Certainty, evidence: string[] = []): Field<T> {
  return { value, source: 'detected', certainty, evidence };
}
const sure = <T>(value: T | null, evidence?: string[]): Field<T> => field(value, 'sure', evidence);
const guess = <T>(value: T | null, evidence?: string[]): Field<T> => field(value, 'guess', evidence);
const notFound = <T>(): Field<T> => field<T>(null, 'unknown');
/** Known to be nothing: no start command for a static site. */
const none = <T>(evidence?: string[]): Field<T> => field<T>(null, 'sure', evidence);

const unique = <T>(items: T[]): T[] => [...new Set(items)];

const RANK: Record<Certainty, number> = { unknown: 0, guess: 1, sure: 2 };
/** A field is never surer than what it was derived from. */
function capped<T>(f: Field<T>, max: Certainty): Field<T> {
  return RANK[f.certainty] <= RANK[max] ? f : { ...f, certainty: max };
}

/** Every name once, in the order found. One in an uncommented example line is required; one only commented out or read in code is optional. */
function envNamesOf(lines: EnvLine[], codeNames: string[], framework: string | null): EnvName[] {
  const required = new Map<string, boolean>();
  for (const line of lines) required.set(line.name, (required.get(line.name) ?? false) || !line.commented);
  for (const name of codeNames) if (!required.has(name)) required.set(name, false);
  // Monitoring is optional. Only verified integration preparation may create its runtime token.
  return [...required].map(([name, isRequired]) => ({ name, required: name === 'ORQESTRIA_METRICS_TOKEN' ? false : isRequired, ...classifyEnv(name, framework) }));
}

// --- Frameworks --------------------------------------------------------------------------------

interface Framework {
  id: string;
  /** The name `detectStack` gives it. */
  stack?: string;
  /** npm packages that give it away, for the ones `detectStack` does not list. */
  deps?: string[];
  /** The file that gives it away, as `detectStack` looks for it (to name it as evidence). */
  files?: RegExp;
  runtime: Runtime;
  /** The folder its build writes, and the config file (with the key in it) that can move it. */
  output?: { dir: string; certainty: Certainty; config?: RegExp; key?: 'outDir' | 'distDir' };
  /** The port its production server listens on when nothing says otherwise. */
  port?: number;
  /** Its production start command when the project has no `start` script. */
  start?: string[];
}

/** In the order they win: a meta-framework, then the back-end frameworks (a Laravel app builds its assets with Vite), then the bundlers, then plain Node servers. */
const FRAMEWORKS: Framework[] = [
  { id: 'next', stack: 'Next.js', runtime: 'node', output: { dir: '.next', certainty: 'sure', config: /^next\.config\./, key: 'distDir' }, port: 3000, start: ['npx', 'next', 'start'] },
  { id: 'nuxt', stack: 'Nuxt', runtime: 'node', output: { dir: '.output', certainty: 'sure' }, port: 3000, start: ['node', '.output/server/index.mjs'] },
  { id: 'astro', stack: 'Astro', runtime: 'static', output: { dir: 'dist', certainty: 'sure', config: /^astro\.config\./, key: 'outDir' } },
  { id: 'sveltekit', deps: ['@sveltejs/kit'], runtime: 'node', output: { dir: 'build', certainty: 'guess' }, port: 3000 },
  { id: 'remix', deps: ['@remix-run/node', '@remix-run/react', '@remix-run/serve'], runtime: 'node', output: { dir: 'build', certainty: 'guess' }, port: 3000 },
  { id: 'laravel', stack: 'Laravel', files: /^artisan$/, runtime: 'php' },
  { id: 'symfony', stack: 'Symfony', runtime: 'php' },
  { id: 'wordpress', stack: 'WordPress', files: /(?:^|\/)wp-config(?:-sample)?\.php$/, runtime: 'php' },
  { id: 'django', stack: 'Django', runtime: 'python' },
  { id: 'flask', stack: 'Flask', runtime: 'python' },
  { id: 'fastapi', stack: 'FastAPI', runtime: 'python' },
  { id: 'rails', stack: 'Ruby on Rails', runtime: 'other' },
  { id: 'gatsby', deps: ['gatsby'], runtime: 'static', output: { dir: 'public', certainty: 'sure' } },
  { id: 'docusaurus', deps: ['@docusaurus/core'], runtime: 'static', output: { dir: 'build', certainty: 'sure' } },
  { id: 'eleventy', deps: ['@11ty/eleventy'], runtime: 'static', output: { dir: '_site', certainty: 'sure' } },
  { id: 'angular', stack: 'Angular', files: /(?:^|\/)angular\.json$/, runtime: 'static', output: { dir: 'dist', certainty: 'guess' } },
  { id: 'cra', deps: ['react-scripts'], runtime: 'static', output: { dir: 'build', certainty: 'sure' } },
  { id: 'vue-cli', deps: ['@vue/cli-service'], runtime: 'static', output: { dir: 'dist', certainty: 'sure' } },
  { id: 'vite', stack: 'Vite', runtime: 'static', output: { dir: 'dist', certainty: 'sure', config: /^vite\.config\./, key: 'outDir' } },
  { id: 'nestjs', stack: 'NestJS', runtime: 'node', port: 3000 },
  { id: 'fastify', stack: 'Fastify', runtime: 'node' },
  { id: 'hono', stack: 'Hono', runtime: 'node' },
  { id: 'express', stack: 'Express', runtime: 'node' },
];
/** The server frameworks `detectStack` names, and the npm package whose presence in `dependencies` makes each a production one. */
const SERVER_PACKAGES = new Map([['Express', 'express'], ['Fastify', 'fastify'], ['NestJS', '@nestjs/core'], ['Hono', 'hono']]);
/** The framework rows that are a plain Node server (the rest of the node rows are meta-frameworks with their own server). */
const SERVER_ROWS = new Set(['nestjs', 'fastify', 'hono', 'express']);
const PYTHON_MANIFESTS = ['requirements.txt', 'pyproject.toml', 'Pipfile'];
const ASTRO_SERVER = /\boutput\s*:\s*['"](?:server|hybrid)['"]/;

function manifestsOf(app: Folder): Array<Manifest & { path: string }> {
  const manifests: Array<Manifest & { path: string }> = [];
  const add = (ecosystem: Manifest['ecosystem'], path: string): void => {
    const text = app.text(path);
    if (text !== null) manifests.push({ ecosystem, text, path });
  };
  add('npm', 'package.json');
  add('composer', 'composer.json');
  for (const file of app.files) if (/^requirements[^/]*\.txt$/.test(file)) add('python', file);
  add('python', 'pyproject.toml');
  add('python', 'Pipfile');
  add('gem', 'Gemfile');
  add('pub', 'pubspec.yaml');
  return manifests;
}

/** The names in a manifest's dependency lists (npm or composer). */
function depsOf(app: Folder, ecosystem: 'npm' | 'composer'): Set<string> {
  const text = app.text(ecosystem === 'npm' ? 'package.json' : 'composer.json');
  const names = text === null ? null : manifestNames(ecosystem, text);
  return names instanceof Set ? names : new Set();
}

function scriptsOf(app: Folder): Record<string, string> {
  const scripts = app.json('package.json')?.scripts;
  if (!isObject(scripts)) return {};
  return Object.fromEntries(Object.entries(scripts).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

/** How strongly the project says it runs a server of its own. */
type ServerSignal = 'strong' | 'weak' | 'none';

interface Detected {
  row: Framework | null;
  runtime: Runtime | null;
  runtimeCertainty: Certainty;
  /** The files that gave the framework (or, without one, the runtime). */
  runtimeEvidence: string[];
  serverSignal: ServerSignal;
}

function prodDepsOf(app: Folder): Set<string> {
  const pkg = app.json('package.json');
  return new Set(['dependencies', 'optionalDependencies'].flatMap((group) => {
    const deps = pkg?.[group];
    return isObject(deps) ? Object.keys(deps) : [];
  }));
}

/** Whether something in the project runs the server: a start script, or a server file that listens or imports the framework. */
function serverBacked(app: Folder, scripts: Record<string, string>, packages: string[]): boolean {
  if (scripts.start !== undefined) return true;
  const entry = entryOf(app, scripts);
  return entry !== null && (/\blisten\s*\(/.test(entry.text) || packages.some((name) => entry.text.includes(`'${name}'`) || entry.text.includes(`"${name}"`)));
}

function detectFramework(app: Folder, scripts: Record<string, string>): Detected {
  const manifests = manifestsOf(app);
  // `detectStack` once per manifest and once for the paths, so each match can name the file it came from.
  const fileNames = new Set(detectStack(app.files, []));
  const byManifest = manifests.map(({ path, ecosystem, text }) => ({ path, names: new Set(detectStack([], [{ ecosystem, text }])) }));
  const deps = depsOf(app, 'npm');
  const evidenceOf = (row: Framework): string[] => {
    const found = byManifest
      .filter(({ path, names }) => (row.stack !== undefined && names.has(row.stack)) || (path === 'package.json' && (row.deps ?? []).some((d) => deps.has(d))))
      .map(({ path }) => app.at(path));
    const file = row.files !== undefined && row.stack !== undefined && fileNames.has(row.stack) ? app.files.find((f) => row.files!.test(f)) : undefined;
    return file === undefined ? found : [...found, app.at(file)];
  };
  const row = FRAMEWORKS.find((r) => evidenceOf(r).length > 0) ?? null;

  if (row) {
    const serverPackages = unique(byManifest.flatMap(({ names }) => [...names])).filter((name) => SERVER_PACKAGES.has(name)).map((name) => SERVER_PACKAGES.get(name)!);
    // A server framework counts only as a production dependency that something runs; in devDependencies it is a mock or a test server.
    const prod = prodDepsOf(app);
    const serverStrong = serverPackages.some((name) => prod.has(name)) && serverBacked(app, scripts, serverPackages);
    const astroServer = row.id === 'astro' && app.files.some((f) => /^astro\.config\./.test(f) && ASTRO_SERVER.test(app.text(f) ?? ''));
    let runtime = row.runtime;
    let certainty: Certainty = 'sure';
    let serverSignal: ServerSignal = 'strong';
    if (row.runtime === 'static') {
      serverSignal = 'none';
      if (serverStrong || astroServer) {
        runtime = 'node';
        serverSignal = 'strong';
      } else if (serverPackages.length > 0) {
        certainty = 'guess'; // A server framework nothing runs: probably a static site, but not a sure one.
      }
    } else if (SERVER_ROWS.has(row.id)) {
      serverSignal = serverStrong ? 'strong' : 'weak';
      certainty = serverStrong ? 'sure' : 'guess';
    }
    return { row, runtime, runtimeCertainty: certainty, runtimeEvidence: evidenceOf(row), serverSignal };
  }
  const found = (runtime: Runtime, certainty: Certainty, files: string[]): Detected => ({
    row: null, runtime, runtimeCertainty: certainty, runtimeEvidence: files.filter((f) => app.has(f)).map((f) => app.at(f)), serverSignal: scripts.start !== undefined ? 'strong' : 'none',
  });
  if (app.has('package.json')) {
    // A front end with a dev server and a build script, and no server of its own, is a static site.
    if (scripts.build !== undefined && scripts.start === undefined && hasFrontEndDevServer(app.json('package.json') ?? {})) return found('static', 'guess', ['package.json']);
    return found('node', scripts.start !== undefined ? 'sure' : 'guess', ['package.json']);
  }
  if (app.has('composer.json')) return found('php', 'guess', ['composer.json']);
  if (PYTHON_MANIFESTS.some((f) => app.has(f))) return found('python', 'sure', PYTHON_MANIFESTS);
  if (app.has('Gemfile')) return found('other', 'guess', ['Gemfile']);
  if (app.has('index.html')) return found('static', 'sure', ['index.html']);
  return { row: null, runtime: null, runtimeCertainty: 'unknown', runtimeEvidence: [], serverSignal: 'none' };
}

// --- Monorepos ---------------------------------------------------------------------------------

interface Workspace { file: string; packages: string[] }

function pnpmPackages(text: string): string[] {
  const globs: string[] = [];
  let inList = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^packages\s*:/.test(line)) {
      inList = true;
    } else if (inList) {
      const item = /^\s+-\s*['"]?([^'"#]+?)['"]?\s*(?:#.*)?$/.exec(line);
      if (item) globs.push(item[1]!.trim());
      else if (/^\S/.test(line)) inList = false;
    }
  }
  return globs;
}

function globToRegExp(glob: string): RegExp {
  const pattern = glob.replace(/^\.\//, '').replace(/\/+$/, '').split('**').map((part) => part.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*');
  return new RegExp(`^${pattern}$`);
}

/** The workspace packages, from pnpm-workspace.yaml, `workspaces` in package.json, or the usual folders of a Turborepo or Nx repo. */
function findWorkspace(repo: Folder): Workspace | null {
  let file: string | null = null;
  let globs: string[] = [];
  const pnpm = repo.text('pnpm-workspace.yaml');
  const workspaces = repo.json('package.json')?.workspaces;
  const listed = Array.isArray(workspaces) ? workspaces : isObject(workspaces) && Array.isArray(workspaces.packages) ? workspaces.packages : null;
  if (pnpm !== null) {
    file = 'pnpm-workspace.yaml';
    globs = pnpmPackages(pnpm);
  } else if (listed !== null) {
    file = 'package.json';
    globs = listed.filter((g): g is string => typeof g === 'string');
  } else {
    file = ['turbo.json', 'nx.json'].find((marker) => repo.has(marker)) ?? null;
    globs = ['apps/*', 'packages/*'];
  }
  if (file === null) return null;
  const include = globs.filter((g) => !g.startsWith('!')).map(globToRegExp);
  const exclude = globs.filter((g) => g.startsWith('!')).map((g) => globToRegExp(g.slice(1)));
  const packages = repo.files
    .filter((f) => f.endsWith('/package.json'))
    .map((f) => f.slice(0, -'/package.json'.length))
    .filter((dir) => include.some((re) => re.test(dir)) && !exclude.some((re) => re.test(dir)));
  return { file, packages: packages.sort() };
}

/** Packages that make an app for a computer or a phone: never one the web serves. */
const DESKTOP_DEPS = ['electron', '@tauri-apps/api', '@tauri-apps/cli'];
const MOBILE_DEPS = ['expo', 'react-native'];
/** Test runners that drive a browser: a package with one and nothing to run is a test suite. */
const BROWSER_TEST_DEPS = ['@playwright/test', 'playwright', 'playwright-core', 'cypress', 'puppeteer', 'webdriverio'];
const TEST_FOLDER = /^(?:e2e|tests?|testing|.+[-_.](?:e2e|tests?))$/i;
const PUBLISHABLE: ReadonlySet<PackageKind> = new Set<PackageKind>(['website', 'web_app', 'server']);

/** A package of this kind is an app the web serves, one a person can publish. */
export const isPublishable = (kind: PackageKind | undefined): boolean => kind !== undefined && PUBLISHABLE.has(kind);

/**
 * What a workspace package is. A desktop app comes first (one built with Vite is no website), then a
 * folder named for tests, then an app of a known framework (a Next.js app that shares code with a
 * mobile app is a web app), then a mobile app (Expo's `start` runs no server), then a start script.
 * A package with none of these is a test suite when it has a browser test runner, else shared code.
 */
function packageKindOf(pkg: Folder, dir: string): PackageKind {
  const manifest = pkg.json('package.json');
  const deps = new Set(['dependencies', 'devDependencies', 'optionalDependencies'].flatMap((group) => {
    const listed = manifest?.[group];
    return isObject(listed) ? Object.keys(listed) : [];
  }));
  const uses = (names: string[]): boolean => names.some((name) => deps.has(name));
  if (uses(DESKTOP_DEPS)) return 'desktop';
  if (TEST_FOLDER.test(dir.slice(dir.lastIndexOf('/') + 1))) return 'tests';
  const scripts = scriptsOf(pkg);
  const d = detectFramework(pkg, scripts);
  if (d.row !== null) return d.runtime === 'static' ? 'website' : SERVER_ROWS.has(d.row.id) ? 'server' : 'web_app';
  if (uses(MOBILE_DEPS)) return 'mobile';
  if (scripts.start !== undefined) return 'server';
  return uses(BROWSER_TEST_DEPS) ? 'tests' : 'library';
}

// --- What a part calls itself ------------------------------------------------------------------

/** Where a website's or web app's start page sits in its folder, in the order they are looked at. */
const START_PAGES = ['index.html', 'public/index.html', 'app/index.html', 'src/index.html'];
/** A title is at most this long; a longer one is cut at a word. */
const MAX_TITLE = 80;
/** The titles a template comes with (Vite's, Create React App's, an editor's blank page): they name nothing. */
const TEMPLATE_TITLE = /^(?:document|untitled|home|index|react app|vite app|vite \+ .*|create next app|vue app|svelte app|astro|welcome to astro)$/i;
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: ' ' };

/** `text` at most `max` characters, cut at a word with an ellipsis when it is longer (and never in the middle of a surrogate pair). */
export function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const room = text.slice(0, max - 1);
  const space = room.lastIndexOf(' ');
  let cut = space > 0 ? room.slice(0, space) : room;
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

/** A title as a person reads it: entities decoded, on one line, cut at a word; null for an empty one, a template's, or one a build fills in (`%VITE_APP_TITLE%`, `{{ title }}`). */
function plainTitle(raw: string): string | null {
  const text = raw.replace(/&(amp|lt|gt|quot|apos|#39|nbsp);/g, (_match, name: string) => ENTITIES[name] ?? '').replace(/\s+/g, ' ').trim();
  if (text === '' || /[%{}$<>]/.test(text) || TEMPLATE_TITLE.test(text)) return null;
  return cutAtWord(text, MAX_TITLE);
}

const TITLE_TAG = /<title\b[^>]*>([^<]*)<\/title>/i;
const SCRIPT_EXTENSIONS = ['tsx', 'jsx', 'ts', 'js'];
/** Where a Next.js app keeps its metadata (the App Router's root layout) and its pages' `<head>` (the Pages Router's `_document` and `_app`). */
const NEXT_LAYOUTS = ['app/layout', 'src/app/layout'].flatMap((file) => SCRIPT_EXTENSIONS.map((ext) => `${file}.${ext}`));
const NEXT_PAGES = ['pages/_document', 'pages/_app', 'src/pages/_document', 'src/pages/_app'].flatMap((file) => SCRIPT_EXTENSIONS.map((ext) => `${file}.${ext}`));
/** A string literal in quotes, with no quote, backslash or line break in it: anything else would have to be worked out. */
const STRING_LITERAL = /^(['"])([^'"\\\r\n]*)\1/;

/** The index just past the string, template literal or comment that starts at `at`; `at` itself when none starts there; -1 when it never ends. */
function skipText(text: string, at: number): number {
  const ch = text[at];
  if (ch === '/' && text[at + 1] === '/') {
    const end = text.indexOf('\n', at);
    return end === -1 ? text.length : end;
  }
  if (ch === '/' && text[at + 1] === '*') {
    const end = text.indexOf('*/', at + 2);
    return end === -1 ? -1 : end + 2;
  }
  if (ch !== "'" && ch !== '"' && ch !== '`') return at;
  for (let i = at + 1; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === ch) return i + 1;
  }
  return -1;
}

/**
 * Where the value of `key` starts in the object literal whose `{` is at `open`: the key must be the object's own (at its top
 * level, not in an object, array or call inside it), as a plain name followed by `:`. Strings, template literals and comments
 * are skipped as text, and the scan ends at the object's own closing brace. Null when the object has no such key.
 */
function ownKeyValue(text: string, open: number, key: string): number | null {
  const name = new RegExp(`${key}\\s*:\\s*`, 'y');
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const past = skipText(text, i);
    if (past === -1) return null;
    if (past !== i) {
      i = past - 1;
      continue;
    }
    const ch = text[i]!;
    if (ch === '{' || ch === '[' || ch === '(') depth += 1;
    else if (ch === '}' || ch === ']' || ch === ')') {
      depth -= 1;
      if (depth <= 0) return null;
    } else if (depth === 1 && !/[\w$.]/.test(text[i - 1] ?? '')) {
      name.lastIndex = i;
      if (name.test(text)) return name.lastIndex;
    }
  }
  return null;
}

/**
 * The static title of a Next.js layout's `metadata` object, read as text and never run: the object's own `title` (not
 * `openGraph.title` or `twitter.title`), when it is a string literal (`title: 'Acme'`) or an object whose own `default` is one
 * (`title: { template: '%s | Acme', default: 'Acme' }`). A template literal, an expression or a `generateMetadata` gives none.
 */
function nextMetadataTitle(text: string): string | null {
  const start = /\bmetadata\s*(?::\s*[\w.]+\s*)?=\s*\{/.exec(text);
  if (start === null) return null;
  const at = ownKeyValue(text, start.index + start[0].length - 1, 'title');
  if (at === null) return null;
  const literal = STRING_LITERAL.exec(text.slice(at));
  if (literal) return literal[2]!;
  if (text[at] !== '{') return null;
  const fallback = ownKeyValue(text, at, 'default');
  return fallback === null ? null : (STRING_LITERAL.exec(text.slice(fallback))?.[2] ?? null);
}

/** Whether a package is a Next.js app: it depends on `next`. */
function usesNext(manifest: Record<string, unknown> | null): boolean {
  return ['dependencies', 'devDependencies'].some((group) => {
    const listed = manifest?.[group];
    return isObject(listed) && Object.hasOwn(listed, 'next');
  });
}

/**
 * The name a website or web app gives itself: the `<title>` of its start page; for a Next.js app, else the static title of
 * its root layout's metadata or a `<title>` its `_document` or `_app` writes out; else `productName` or `displayName` of its
 * package.json. Every candidate is cleaned the same way (`plainTitle`).
 */
function partTitleOf(pkg: Folder): string | null {
  const first = (candidates: Array<string | null>): string | null => {
    for (const candidate of candidates) {
      const title = candidate === null ? null : plainTitle(candidate);
      if (title !== null) return title;
    }
    return null;
  };
  const tagIn = (file: string): string | null => TITLE_TAG.exec(pkg.text(file) ?? '')?.[1] ?? null;
  const page = first(START_PAGES.map(tagIn));
  if (page !== null) return page;
  const manifest = pkg.json('package.json');
  if (usesNext(manifest)) {
    const next = first([...NEXT_LAYOUTS.map((file) => nextMetadataTitle(pkg.text(file) ?? '')), ...NEXT_PAGES.map(tagIn)]);
    if (next !== null) return next;
  }
  for (const key of ['productName', 'displayName']) {
    const value = manifest?.[key];
    const title = typeof value === 'string' ? plainTitle(value) : null;
    if (title !== null) return title;
  }
  return null;
}

/**
 * The names the websites and web apps of a workspace give themselves, by package: empty when no part names itself, and left out
 * for a project that is not a workspace. Empty, not left out: an analysis without it was made before parts were named, and the
 * service makes such a one again (service/analysis.ts, `outdated`).
 */
function partTitlesOf(repo: Folder, kinds: Record<string, PackageKind>): { partTitles?: Record<string, string> } {
  const titles = Object.entries(kinds).flatMap(([pkg, kind]): Array<[string, string]> => {
    if (kind !== 'website' && kind !== 'web_app') return [];
    const title = partTitleOf(repo.sub(pkg));
    return title === null ? [] : [[pkg, title]];
  });
  if (Object.keys(kinds).length === 0) return {};
  return { partTitles: Object.fromEntries(titles.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) };
}

/** Where the commands run: the export's root, or the one publishable package of a monorepo. With several, `path` is null and the person is asked. */
function chooseRoot(repo: Folder, workspace: Workspace | null, kinds: Record<string, PackageKind>, chosen?: string): { path: string | null; root: Field<string> } {
  // The person's choice of package (the wizard's `project.component`), taken only as the workspace lists it.
  if (workspace !== null && chosen !== undefined && workspace.packages.includes(chosen)) {
    return { path: chosen, root: { value: chosen, source: 'user', certainty: 'sure', evidence: [workspace.file] } };
  }
  if (workspace === null) return { path: '.', root: sure('.', repo.has('package.json') ? ['package.json'] : []) };
  const deployable = workspace.packages.filter((dir) => isPublishable(kinds[dir]));
  const only = deployable[0];
  if (deployable.length === 0) return { path: '.', root: guess('.', [workspace.file]) };
  if (deployable.length === 1 && only !== undefined) return { path: only, root: guess(only, [workspace.file, `${only}/package.json`]) };
  return { path: null, root: field<string>(null, 'unknown', [workspace.file, ...deployable.map((dir) => `${dir}/package.json`)]) };
}

// --- Package manager and commands --------------------------------------------------------------

const LOCKFILES: Array<[file: string, manager: JsManager]> = [
  ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lockb', 'bun'], ['bun.lock', 'bun'], ['package-lock.json', 'npm'], ['npm-shrinkwrap.json', 'npm'],
];

/** The JavaScript package manager: the lock file (the app's, then the export's) in the order `detectCommand` picks, then `packageManager` in package.json, else npm as a guess. */
function jsManagerOf(app: Folder, repo: Folder): { id: JsManager; certainty: Certainty; evidence: string[] } | null {
  const folders = app === repo ? [repo] : [app, repo];
  for (const folder of folders) {
    for (const [file, id] of LOCKFILES) if (folder.has(file)) return { id, certainty: 'sure', evidence: [folder.at(file)] };
  }
  for (const folder of folders) {
    const declared = /^(npm|pnpm|yarn|bun)@/.exec(String(folder.json('package.json')?.packageManager ?? ''));
    if (declared) return { id: declared[1] as JsManager, certainty: 'sure', evidence: [folder.at('package.json')] };
  }
  const withManifest = folders.find((folder) => folder.has('package.json'));
  return withManifest ? { id: 'npm', certainty: 'guess', evidence: [withManifest.at('package.json')] } : null;
}

function packageManagerOf(app: Folder, repo: Folder, runtime: Runtime | null): Field<PackageManager> {
  if (runtime === 'php' && app.has('composer.json')) return sure('composer', [app.at(app.has('composer.lock') ? 'composer.lock' : 'composer.json')]);
  const manager = jsManagerOf(app, repo);
  if (manager) return field(manager.id, manager.certainty, manager.evidence);
  return runtime === 'static' ? none() : notFound();
}

const runScript = (manager: JsManager, script: string): string[] => [manager, 'run', script];
const startCommand = (manager: JsManager): string[] => (manager === 'bun' ? ['bun', 'run', 'start'] : [manager, 'start']);

function buildOf(app: Folder, repo: Folder, runtime: Runtime | null, scripts: Record<string, string>): Field<string[]> {
  if (runtime === null) return notFound();
  const manager = jsManagerOf(app, repo);
  if (scripts.build !== undefined && manager) return field(runScript(manager.id, 'build'), manager.certainty, [app.at('package.json')]);
  // No package.json: nothing to build (plain files, or PHP and Python, whose install is the host's step).
  if (!app.has('package.json')) return none();
  return guess<string[]>(null, [app.at('package.json')]);
}

/** The Procfile's processes by name (`web`, `worker`, `clock`), or null without one. */
function procfileOf(app: Folder): Map<string, string> | null {
  const text = app.text('Procfile');
  if (text === null) return null;
  const processes = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Za-z][\w-]*):\s*(.+?)\s*$/.exec(line);
    if (match) processes.set(match[1]!, match[2]!);
  }
  return processes;
}

/** A command as an argv list, when it is plain words (no shell operator, quote or variable). */
function plainArgv(command: string): string[] | null {
  const words = command.split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every((word) => /^[\w@%+=:,./-]+$/.test(word)) && !words[0]!.includes('=') ? words : null;
}

interface Entry { path: string; text: string }

const ENTRY_CANDIDATES = ['server.js', 'index.js', 'app.js', 'main.js', 'src/server.js', 'src/index.js', 'src/app.js', 'server.ts', 'src/server.ts', 'src/index.ts', 'src/main.ts'];

/** The server file: the one the start script runs, else `main`, else a conventional name. */
function entryOf(app: Folder, scripts: Record<string, string>): Entry | null {
  const fromScript = (scripts.start ?? '').split(/\s+/).find((word) => /^(?:\.\/)?[\w./-]+\.[cm]?[jt]s$/.test(word));
  const main = app.json('package.json')?.main;
  const candidates = [fromScript, typeof main === 'string' ? main : undefined, ...ENTRY_CANDIDATES].filter((c): c is string => c !== undefined).map((c) => c.replace(/^\.\//, ''));
  for (const path of candidates) {
    const text = app.text(path);
    if (text !== null) return { path, text };
  }
  return null;
}

function startOf(app: Folder, repo: Folder, d: Detected, scripts: Record<string, string>, entry: Entry | null, procfile: Map<string, string> | null): Field<string[]> {
  if (d.runtime === null) return notFound();
  if (d.runtime === 'static' || d.runtime === 'php') return none();
  const manager = jsManagerOf(app, repo);
  if (scripts.start !== undefined && manager) return field(startCommand(manager.id), manager.certainty, [app.at('package.json')]);
  const web = procfile?.get('web');
  const fromProcfile = web === undefined ? null : plainArgv(web);
  if (fromProcfile) return sure(fromProcfile, [app.at('Procfile')]);
  if (d.row?.start) return guess(d.row.start, [app.at('package.json')]);
  if (entry && d.runtime === 'node') return guess(['node', entry.path], [app.at(entry.path)]);
  return notFound();
}

/** Only literal TCP ports in the final image stage are evidence for its listening port. */
function dockerExposedPort(text: string | null): { present: boolean; port: number | null } {
  const ports = new Set<number>(); let present = false; let invalid = false;
  for (const line of (text ?? '').replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    if (/^\s*FROM\s/i.test(line)) { ports.clear(); present = false; invalid = false; }
    const expose = /^\s*EXPOSE\s+(.+)$/i.exec(line);
    if (!expose) continue;
    present = true;
    for (const token of expose[1]!.trim().split(/\s+/)) {
      const literal = /^(\d+)(?:\/(tcp|udp))?$/i.exec(token);
      if (!literal || Number(literal[1]) < 1 || Number(literal[1]) > 65535) { invalid = true; continue; }
      if (literal[2]?.toLowerCase() !== 'udp') ports.add(Number(literal[1]));
    }
  }
  return { present, port: !invalid && ports.size === 1 ? [...ports][0]! : null };
}

function portOf(app: Folder, d: Detected, scripts: Record<string, string>, entry: Entry | null, lines: EnvLine[]): Field<number> {
  const exposed = dockerExposedPort(app.text('Dockerfile'));
  if (exposed.present) return field(exposed.port, exposed.port === null ? 'unknown' : 'sure', [app.at('Dockerfile')]);
  if (d.runtime === null) return notFound();
  if (d.runtime !== 'node') return d.runtime === 'static' || d.runtime === 'php' ? none() : notFound();
  const found: Array<{ port: number; certainty: Certainty; file: string }> = [];
  const add = (match: RegExpExecArray | null, certainty: Certainty, file: string): void => {
    const port = Number(match?.[1]);
    if (match && port >= 1 && port <= 65535) found.push({ port, certainty, file });
  };
  const start = scripts.start ?? '';
  add(/\bPORT=(\d{2,5})\b/.exec(start) ?? /--port[ =](\d{2,5})\b/.exec(start) ?? /(?:^|\s)-p[ =]?(\d{2,5})\b/.exec(start), 'sure', app.at('package.json'));
  const example = lines.find((line) => line.name === 'PORT' && !line.commented);
  if (example) add(/^(\d{2,5})$/.exec(example.value), 'guess', example.file);
  if (entry) {
    const text = entry.text;
    add(/\bPORT\b[^\n;]*?(?:\|\||\?\?)\s*['"]?(\d{2,5})\b/.exec(text) ?? /\.listen\(\s*(\d{2,5})\b/.exec(text) ?? /\b(?:const|let|var)\s+(?:PORT|port)\s*=\s*(\d{2,5})\b/.exec(text), 'guess', app.at(entry.path));
  }
  const first = found[0];
  if (!first) return d.row?.port ? guess(d.row.port, [app.at('package.json')]) : notFound();
  // Two sources that disagree leave the first one standing as a guess, for the agent pass to settle.
  const agree = found.every((f) => f.port === first.port);
  return field(first.port, agree ? first.certainty : 'guess', unique(found.map((f) => f.file)));
}

function outputOf(app: Folder, d: Detected): Field<string> {
  if (d.runtime === null) return notFound();
  const output = d.row?.output;
  if (output) {
    const config = output.config ? app.files.find((f) => !f.includes('/') && output.config!.test(f)) : undefined;
    const text = config === undefined ? null : app.text(config);
    if (config !== undefined && text !== null && output.key && new RegExp(`\\b${output.key}\\b`).test(text)) {
      // The config moves the folder: a literal says where to, anything computed leaves the default as a guess.
      const literal = new RegExp(`\\b${output.key}\\s*:\\s*['"\`]([^'"\`]+)['"\`]`).exec(text);
      return literal ? sure(literal[1]!, [app.at(config)]) : guess(output.dir, [app.at(config)]);
    }
    return field(output.dir, output.certainty, [app.at('package.json')]);
  }
  if (d.runtime === 'static') return app.has('package.json') ? notFound() : sure('.', [app.at('index.html')]);
  // A server app publishes its source, not an output folder.
  return none();
}

function needsServerOf(d: Detected): Field<boolean> {
  const evidence = [...d.runtimeEvidence];
  switch (d.runtime) {
    case null: return notFound();
    case 'static': return field(false, d.runtimeCertainty, evidence);
    // A Node project with no framework, start script or server dependency may be a library: the agent pass can settle it.
    case 'node': return d.serverSignal === 'strong' ? field(true, d.runtimeCertainty, evidence) : d.serverSignal === 'weak' ? guess(true, evidence) : notFound();
    default: return field(true, d.runtimeCertainty, evidence);
  }
}

// --- Runtime version ---------------------------------------------------------------------------

const EXACT_VERSION = /^v?(\d+(?:\.\d+){0,2})$/;

function versionField(raw: string, file: string): Field<string> {
  const exact = EXACT_VERSION.exec(raw);
  return exact ? sure(exact[1]!, [file]) : guess(raw, [file]);
}

function runtimeVersionOf(app: Folder, repo: Folder, runtime: Runtime | null): Field<string> {
  const folders = app === repo ? [repo] : [app, repo];
  if (runtime === 'php') {
    const composer = app.json('composer.json');
    const config = isObject(composer?.config) ? composer.config : null;
    const platform = isObject(config?.platform) ? config.platform.php : undefined;
    const required = isObject(composer?.require) ? composer.require.php : undefined;
    if (typeof platform === 'string') return versionField(platform, app.at('composer.json'));
    return typeof required === 'string' ? versionField(required, app.at('composer.json')) : notFound();
  }
  if (runtime === 'python') {
    for (const folder of folders) {
      const pinned = folder.text('.python-version')?.trim().split('\n')[0]?.trim();
      if (pinned) return versionField(pinned, folder.at('.python-version'));
      const runtimeTxt = /^python-(\S+)/.exec(folder.text('runtime.txt')?.trim() ?? '');
      if (runtimeTxt) return versionField(runtimeTxt[1]!, folder.at('runtime.txt'));
    }
    return notFound();
  }
  if (!folders.some((folder) => folder.has('package.json'))) return notFound();
  for (const folder of folders) {
    for (const file of ['.nvmrc', '.node-version']) {
      const pinned = folder.text(file)?.trim().split('\n')[0]?.trim();
      if (pinned) return versionField(pinned, folder.at(file));
    }
    const tool = /^\s*(?:nodejs|node)\s+(\S+)/m.exec(folder.text('.tool-versions') ?? '');
    if (tool) return versionField(tool[1]!, folder.at('.tool-versions'));
  }
  for (const folder of folders) {
    const engines = folder.json('package.json')?.engines;
    if (isObject(engines) && typeof engines.node === 'string') return versionField(engines.node, folder.at('package.json'));
  }
  return notFound();
}

// --- Jobs, files on disk, database, sockets, health ---------------------------------------------

/** Laravel's queue worker and scheduler as the detector writes them, and the schedule cron runs the scheduler on. The agent pass offers them by an id. */
export const LARAVEL_QUEUE_WORKER: readonly string[] = ['php', 'artisan', 'queue:work'];
export const LARAVEL_SCHEDULER: readonly string[] = ['php', 'artisan', 'schedule:run'];
export const EVERY_MINUTE = '* * * * *';

/** The Laravel queue worker (from composer.json's scripts, else the queue connection) and scheduler (from the schedule file). */
function laravelJobs(app: Folder, lines: EnvLine[]): { workers: Field<string[]>; cron: Field<string[]> } {
  const composer = app.json('composer.json');
  const composerQueue = /queue:(?:work|listen)/.test(JSON.stringify(composer?.scripts ?? {}));
  const connection = lines.find((line) => line.name === 'QUEUE_CONNECTION' && !line.commented);
  let workers: Field<string[]> = guess<string[]>([]);
  if (composerQueue) {
    workers = sure([(queueCommandFromComposerJson(composer) ?? LARAVEL_QUEUE_WORKER).join(' ')], [app.at('composer.json')]);
  } else if (connection && !['', 'sync', 'null'].includes(connection.value)) {
    workers = guess([LARAVEL_QUEUE_WORKER.join(' ')], [connection.file]);
  }
  const scheduleFile = schedulesJobsIn(app.text('routes/console.php'), null) ? 'routes/console.php' : schedulesJobsIn(null, app.text('app/Console/Kernel.php')) ? 'app/Console/Kernel.php' : null;
  const cron = scheduleFile === null ? guess<string[]>([]) : sure([`${EVERY_MINUTE} ${LARAVEL_SCHEDULER.join(' ')}`], [app.at(scheduleFile)]);
  return { workers, cron };
}

const WORKER_PROCESS = /^worker/;
const CRON_PROCESS = /^(?:clock|cron|scheduler)/;
const WORKER_SCRIPT = /^(?:start:)?(?:worker|queue)s?(?::|$)/;
const CRON_SCRIPT = /^(?:start:)?(?:cron|scheduler)(?::|$)/;

/** Workers and scheduled jobs from the Procfile (sure) and from npm script names (a guess). */
function genericJobs(app: Folder, repo: Folder, scripts: Record<string, string>, procfile: Map<string, string> | null): { workers: Field<string[]>; cron: Field<string[]> } {
  const manager = jsManagerOf(app, repo)?.id ?? 'npm';
  const collect = (processName: RegExp, script: RegExp): Field<string[]> => {
    const fromProcfile = [...(procfile ?? [])].filter(([name]) => processName.test(name)).map(([, command]) => command);
    const fromScripts = Object.keys(scripts).filter((name) => script.test(name)).map((name) => runScript(manager, name).join(' '));
    if (fromProcfile.length > 0) return sure([...fromProcfile, ...fromScripts], fromScripts.length > 0 ? [app.at('Procfile'), app.at('package.json')] : [app.at('Procfile')]);
    return guess(fromScripts, fromScripts.length > 0 ? [app.at('package.json')] : []);
  };
  return { workers: collect(WORKER_PROCESS, WORKER_SCRIPT), cron: collect(CRON_PROCESS, CRON_SCRIPT) };
}

function jobsOf(app: Folder, repo: Folder, d: Detected, scripts: Record<string, string>, lines: EnvLine[]): { workers: Field<string[]>; cron: Field<string[]> } {
  if (d.runtime === null) return { workers: notFound(), cron: notFound() };
  if (d.runtime === 'static') return { workers: sure<string[]>([]), cron: sure<string[]>([]) };
  if (d.row?.id === 'laravel') return laravelJobs(app, lines);
  return genericJobs(app, repo, scripts, procfileOf(app));
}

function kindOfName(name: string): DatabaseKind {
  const lower = name.toLowerCase();
  if (['mysql', 'mysql2', 'mariadb'].includes(lower)) return 'mysql';
  if (['pgsql', 'postgres', 'postgresql'].includes(lower)) return 'postgres';
  if (['sqlite', 'sqlite3', 'file'].includes(lower)) return 'sqlite';
  return 'other';
}

const DATABASE_DEPS: Array<[kind: DatabaseKind, packages: string[]]> = [
  ['postgres', ['pg', 'postgres', '@neondatabase/serverless', '@vercel/postgres']],
  ['mysql', ['mysql', 'mysql2']],
  ['sqlite', ['better-sqlite3', 'sqlite3']],
  ['other', ['mongodb', 'mongoose']],
];

/** The database kind, from the example file's `DB_CONNECTION` or the scheme of `DATABASE_URL`, then the Prisma schema, then the dependencies. Never the connection text. */
function databaseOf(app: Folder, runtime: Runtime | null, lines: EnvLine[], envNames: EnvName[]): { database: Field<{ kind: DatabaseKind; envNames: string[] }>; sqliteFile: string | null } {
  if (runtime === null) return { database: notFound(), sqliteFile: null };
  if (runtime === 'static') return { database: none(), sqliteFile: null };
  const derived = envNames.filter((env) => env.class === 'derived' && !env.name.startsWith('REDIS_')).map((env) => env.name);
  const result = (kind: DatabaseKind, certainty: Certainty, evidence: string[], sqliteFile: string | null = null) => ({ database: field({ kind, envNames: derived }, certainty, evidence), sqliteFile });
  const connection = lines.find((line) => line.name === 'DB_CONNECTION' && !line.commented && line.value !== '');
  if (connection) return result(kindOfName(connection.value), 'sure', [connection.file], null);
  const url = lines.find((line) => line.name === 'DATABASE_URL' && !line.commented);
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url?.value ?? '');
  if (url && scheme) {
    const kind = kindOfName(scheme[1]!.split('+')[0]!);
    const relative = kind === 'sqlite' ? /^file:(?:\/\/)?(.+)$/i.exec(url.value)?.[1]?.replace(/^\.\//, '') ?? null : null;
    // Prisma reads a relative SQLite path from the folder of its schema file.
    const file = relative !== null && !relative.startsWith('/') && app.has('prisma/schema.prisma') ? `prisma/${relative}` : relative;
    return result(kind, 'sure', [url.file], file);
  }
  const prisma = /datasource\s+\w+\s*\{[^}]*provider\s*=\s*"(\w+)"/.exec(app.text('prisma/schema.prisma') ?? '');
  if (prisma) return result(kindOfName(prisma[1]!), 'sure', [app.at('prisma/schema.prisma')]);
  const deps = depsOf(app, 'npm');
  const dep = DATABASE_DEPS.find(([, packages]) => packages.some((p) => deps.has(p)));
  if (dep) return result(dep[0], 'guess', [app.at('package.json')]);
  return { database: guess<{ kind: DatabaseKind; envNames: string[] }>(null), sqliteFile: null };
}

const DATA_ROOTS = new Set(['public', 'storage', 'media', 'static']);
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|php|py|rb|go|rs|java|kt|cs|vue|svelte|astro|json|mdx?)$/;

function persistentFilesOf(app: Folder, d: Detected, database: Field<{ kind: DatabaseKind }>, sqliteFile: string | null): Field<string[]> {
  if (d.runtime === null) return notFound();
  if (d.runtime === 'static') return sure<string[]>([]);
  const found = new Map<string, string[]>();
  const add = (path: string, evidence: string): void => void found.set(path, unique([...(found.get(path) ?? []), evidence]));
  if (d.row?.id === 'laravel') {
    add('storage/app', app.at('artisan'));
    if (database.value?.kind === 'sqlite' && sqliteFile === null) add('database/database.sqlite', app.at('artisan'));
  }
  if (sqliteFile !== null) add(sqliteFile, app.at('.env.example'));
  const uploadFolders = new Map<string, string[]>();
  for (const file of app.files) {
    const uploads = /^((?:[\w-]+\/){0,3}uploads?)\//.exec(file);
    if (uploads) uploadFolders.set(uploads[1]!, [...(uploadFolders.get(uploads[1]!) ?? []), file]);
    if (/\.(?:sqlite3?|db)$/.test(file)) add(file, app.at(file));
  }
  for (const [folder, files] of uploadFolders) {
    // A folder of that name is data when it sits under a data root, or holds something that is not source code (a route or a handler named "upload" is not).
    const underDataRoot = folder.split('/').slice(0, -1).some((segment) => DATA_ROOTS.has(segment));
    const evidence = underDataRoot ? files[0] : files.find((file) => !SOURCE_FILE.test(file));
    if (evidence !== undefined) add(folder, app.at(evidence));
  }
  return guess([...found.keys()], unique([...found.values()].flat()));
}

const WEBSOCKET_DEPS = {
  npm: ['ws', 'socket.io', '@fastify/websocket', '@nestjs/websockets', 'express-ws', 'uWebSockets.js'],
  composer: ['laravel/reverb', 'beyondcode/laravel-websockets', 'cboden/ratchet'],
};

function websocketsOf(app: Folder, runtime: Runtime | null): Field<boolean> {
  if (runtime === null) return notFound();
  if (runtime === 'static') return sure(false);
  for (const ecosystem of ['npm', 'composer'] as const) {
    const deps = depsOf(app, ecosystem);
    if (WEBSOCKET_DEPS[ecosystem].some((p) => deps.has(p))) return sure(true, [app.at(ecosystem === 'npm' ? 'package.json' : 'composer.json')]);
  }
  return guess(false);
}

const NEXT_HEALTH = /^(?:src\/)?(?:app\/api\/(health|healthz|ping|status)\/route\.[jt]sx?|pages\/api\/(health|healthz|ping|status)\.[jt]sx?)$/;
const ROUTE_HEALTH = /\.(?:get|all|use)\(\s*['"`](\/(?:healthz?|health[-_]?check|ping|status|ready|readyz|livez|up))['"`]/;

function healthOf(app: Folder, d: Detected, entry: Entry | null): Field<string> {
  if (d.runtime === null) return notFound();
  if (d.runtime === 'static') return guess('/');
  const laravel = /\bhealth\s*:\s*['"]([^'"]+)['"]/.exec(app.text('bootstrap/app.php') ?? '');
  if (laravel) return sure(laravel[1]!, [app.at('bootstrap/app.php')]);
  const next = app.files.map((f) => ({ file: f, match: NEXT_HEALTH.exec(f) })).find((candidate) => candidate.match !== null);
  if (next?.match) return sure(`/api/${next.match[1] ?? next.match[2]}`, [app.at(next.file)]);
  const route = ROUTE_HEALTH.exec(entry?.text ?? '');
  if (entry && route) return sure(route[1]!, [app.at(entry.path)]);
  return notFound();
}

const CONFIG_FILE = /^(?:Dockerfile(?:\.[\w.-]+)?|(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml|vercel\.json|Procfile|\.do\/app\.yaml)$/;

function existingConfigOf(folders: Folder[]): string[] {
  return unique(folders.flatMap((folder) => folder.files.filter((f) => CONFIG_FILE.test(f)).map((f) => folder.at(f)))).sort();
}

const FRAMEWORK_CONFIG = /^(?:next|nuxt|astro|vite|svelte|remix|gatsby)\.config\.[cm]?[jt]s$/;

// --- Putting it together -----------------------------------------------------------------------

/**
 * The analysis of the commit exported into `dir`. It reads files of that folder only (design §7,
 * "Inputs"), never throws for what it finds in them, and never reads a `.env`. In a workspace,
 * `options.root` is the package the person chose, exactly as the workspace lists it (`apps/web`):
 * the analysis is then that package's, with `root` as the person's answer. A root the workspace does
 * not list is not taken. Either way the workspace's websites and web apps are named by what they call
 * themselves (`partTitles`), for the package question.
 */
export function detectProduction(dir: string, revision: SourceRevision, options: { root?: string } = {}): ProjectAnalysis {
  const repo = openFolder(dir, '', listFiles(dir));
  const workspace = findWorkspace(repo);
  const packages = workspace?.packages ?? [];
  const packageKinds = Object.fromEntries(packages.map((pkg) => [pkg, packageKindOf(repo.sub(pkg), pkg)]));
  const choice = chooseRoot(repo, workspace, packageKinds, options.root);
  const titles = partTitlesOf(repo, packageKinds);
  if (choice.path === null) return { ...unresolved(repo, revision, packages, packageKinds, choice.root), ...titles };
  const app = choice.path === '.' ? repo : repo.sub(choice.path);
  const scripts = scriptsOf(app);
  const d = detectFramework(app, scripts);
  const runtime = d.runtime;
  const lines = exampleLines(app, repo);
  const entry = runtime === 'node' ? entryOf(app, scripts) : null;
  const procfile = procfileOf(app);

  const codeNames = [
    ...(entry ? envNamesInCode(entry.text) : []),
    ...app.files.filter((f) => FRAMEWORK_CONFIG.test(f)).flatMap((f) => envNamesInCode(app.text(f) ?? '')),
    ...(d.row?.id === 'laravel' ? app.files.filter((f) => /^config\/[^/]+\.php$/.test(f)).flatMap((f) => envNamesInCode(app.text(f) ?? '')) : []),
  ];
  const envNames = envNamesOf(lines, codeNames, d.row?.id ?? null);
  const { database, sqliteFile } = databaseOf(app, runtime, lines, envNames);
  const jobs = jobsOf(app, repo, d, scripts, lines);
  const cap = <T>(f: Field<T>): Field<T> => capped(f, d.runtimeCertainty);

  return {
    commitSha: revision.sha,
    runtime: runtime === null ? notFound() : field(runtime, d.runtimeCertainty, [...d.runtimeEvidence]),
    runtimeVersion: runtimeVersionOf(app, repo, runtime),
    framework: d.row ? sure(d.row.id, [...d.runtimeEvidence]) : runtime === 'static' && !app.has('package.json') ? none() : notFound(),
    packageManager: packageManagerOf(app, repo, runtime),
    root: choice.root,
    packages,
    packageKinds,
    ...titles,
    build: cap(buildOf(app, repo, runtime, scripts)),
    start: cap(startOf(app, repo, d, scripts, entry, procfile)),
    port: cap(portOf(app, d, scripts, entry, lines)),
    outputDir: cap(outputOf(app, d)),
    needsServerProcess: needsServerOf(d),
    workers: cap(jobs.workers),
    cron: cap(jobs.cron),
    persistentFiles: cap(persistentFilesOf(app, d, database, sqliteFile)),
    database: cap(database),
    websockets: cap(websocketsOf(app, runtime)),
    envNames,
    healthPath: cap(healthOf(app, d, entry)),
    existingConfig: existingConfigOf(app === repo ? [repo] : [repo, app]),
  };
}

/** A monorepo with several publishable packages: nothing about the app is known until the person picks one. */
function unresolved(repo: Folder, revision: SourceRevision, packages: string[], packageKinds: Record<string, PackageKind>, root: Field<string>): ProjectAnalysis {
  const manager = jsManagerOf(repo, repo);
  return {
    commitSha: revision.sha, runtime: notFound(), runtimeVersion: notFound(), framework: notFound(),
    packageManager: manager ? field(manager.id, manager.certainty, manager.evidence) : notFound(),
    root, packages, packageKinds, build: notFound(), start: notFound(), port: notFound(), outputDir: notFound(), needsServerProcess: notFound(),
    workers: notFound(), cron: notFound(), persistentFiles: notFound(), database: notFound(), websockets: notFound(),
    envNames: envNamesOf(exampleLines(repo, repo), [], null), healthPath: notFound(), existingConfig: existingConfigOf([repo]),
  };
}

// --- The plain summary -------------------------------------------------------------------------

export interface SummaryCode { code: string; params?: Record<string, string> }

/**
 * The one-sentence summary as typed codes, in reading order; the UI gives each its text. A guessed
 * item carries `certainty: 'guess'` (the UI adds "please check"), an item nothing speaks to is a
 * `not_found` code, and a monorepo that has not been narrowed down is a `choose_package` code.
 */
export function summaryCodes(a: ProjectAnalysis): SummaryCode[] {
  const codes: SummaryCode[] = [];
  const add = (code: string, params: Record<string, string> = {}, certainty: Certainty = 'sure'): void => {
    const all = certainty === 'guess' ? { ...params, certainty } : params;
    codes.push(Object.keys(all).length > 0 ? { code, params: all } : { code });
  };
  if (a.root.value === null && a.packages.length > 1) {
    const kinds = a.packageKinds;
    const apps = kinds === undefined ? a.packages : a.packages.filter((pkg) => isPublishable(kinds[pkg]));
    return [{ code: 'choose_package', params: { count: String(apps.length) } }];
  }
  if (a.runtime.value === null) return [{ code: 'app_unknown' }];

  add(`app_${a.runtime.value}`, a.framework.value ? { framework: a.framework.value } : {}, a.runtime.certainty);
  if (a.needsServerProcess.value === true) add('needs_server_process', {}, a.needsServerProcess.certainty);
  if (a.database.value) add('needs_database', { kind: a.database.value.kind }, a.database.certainty);
  if ((a.persistentFiles.value?.length ?? 0) > 0) add('needs_file_storage', {}, a.persistentFiles.certainty);
  if ((a.workers.value?.length ?? 0) > 0) add('needs_background_worker', {}, a.workers.certainty);
  if ((a.cron.value?.length ?? 0) > 0) add('needs_cron', {}, a.cron.certainty);
  if (a.websockets.value === true) add('uses_websockets', {}, a.websockets.certainty);
  if (a.runtime.value === 'node' && a.needsServerProcess.value === true && a.start.certainty === 'unknown') add('not_found', { field: 'start' });
  if (a.runtime.value === 'static' && a.outputDir.certainty === 'unknown') add('not_found', { field: 'output_dir' });
  return codes;
}
