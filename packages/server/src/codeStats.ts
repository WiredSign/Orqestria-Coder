/**
 * What each project's code is made of, for its card on the Dashboard: the languages of the
 * files committed at HEAD by size, as GitHub's language bar counts them (vendored, built and
 * documentation folders left out, data and prose formats not counted); the frameworks and tools
 * its manifests and files give away; and how the commits of its local branches spread over time.
 *
 * Read-only and committed state only: git reads trees, blobs and the log, never the working tree,
 * so no filter, textconv or external diff of the repository runs. The tree part is kept per HEAD
 * commit; the log part is read on every call (it changes with the clock, and it is cheap).
 *
 * Language, framework and tool names are product names: they stay as they are in every language.
 */
import { RUNTIME_EMAILS } from './commitIdentity.ts';
import { git } from './git.ts';
import { inPool } from './gitView.ts';
import type { Project } from './projects.ts';

export interface LanguageSize {
  name: string;
  /** GitHub's colour for the language (linguist). */
  color: string;
  bytes: number;
}

export interface RepoStats {
  /** Files committed at HEAD. */
  files: number;
  /** Lines in the files that count as code; null when the tree is too big to count them. */
  lines: number | null;
  /** Largest first. */
  languages: LanguageSize[];
  /** Frameworks and tools, in STACK order. */
  stack: string[];
  /** Commits on the local branches. */
  commits: number;
  /** Of those, made by Orqestria's agents (commitIdentity.ts). */
  aiCommits: number;
  /** Other authors, by name and email. */
  people: number;
  branches: number;
  firstCommitAt: string | null;
  lastCommitAt: string | null;
  /** Commits per committer day (YYYY-MM-DD) over the last ACTIVITY_DAYS days; days without one left out. */
  activity: Record<string, number>;
}

export interface CodeStats {
  projectId: string;
  name: string;
  /** null when the folder is not a git repository or nothing is committed in it. */
  repo: RepoStats | null;
}

/** Enough for the Dashboard's 26-week grid, whatever weekday it starts on. */
export const ACTIVITY_DAYS = 26 * 7 + 7;
/** Above this many files the line count would read every blob of a big tree; it is left out. */
const MAX_FILES_FOR_LINES = 50_000;
const MAX_MANIFESTS = 40;
const MAX_MANIFEST_BYTES = 512 * 1024;
const BIG_OUTPUT = 64 * 1024 * 1024;
const TIMEOUT = 30_000;

/** Programming and markup languages with GitHub's colours; the longest matching extension wins. */
const LANGUAGES: Array<[name: string, color: string, extensions: string[]]> = [
  ['TypeScript', '#3178c6', ['.ts', '.tsx', '.mts', '.cts']],
  ['JavaScript', '#f1e05a', ['.js', '.jsx', '.mjs', '.cjs']],
  ['PHP', '#4f5d95', ['.php']],
  ['Blade', '#f7523f', ['.blade.php']],
  ['HTML', '#e34c26', ['.html', '.htm']],
  ['CSS', '#663399', ['.css']],
  ['SCSS', '#c6538c', ['.scss']],
  ['Sass', '#a53b70', ['.sass']],
  ['Less', '#1d365d', ['.less']],
  ['Vue', '#41b883', ['.vue']],
  ['Svelte', '#ff3e00', ['.svelte']],
  ['Astro', '#ff5a03', ['.astro']],
  ['Twig', '#c1d026', ['.twig']],
  ['Python', '#3572a5', ['.py']],
  ['Jupyter Notebook', '#da5b0b', ['.ipynb']],
  ['Java', '#b07219', ['.java']],
  ['Kotlin', '#a97bff', ['.kt', '.kts']],
  ['Swift', '#f05138', ['.swift']],
  ['Go', '#00add8', ['.go']],
  ['Rust', '#dea584', ['.rs']],
  ['Ruby', '#701516', ['.rb']],
  ['C', '#555555', ['.c', '.h']],
  ['C++', '#f34b7d', ['.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx']],
  ['C#', '#178600', ['.cs']],
  ['Dart', '#00b4ab', ['.dart']],
  ['Scala', '#c22d40', ['.scala']],
  ['Elixir', '#6e4a7e', ['.ex', '.exs']],
  ['Haskell', '#5e5086', ['.hs']],
  ['Lua', '#000080', ['.lua']],
  ['Perl', '#0298c3', ['.pl', '.pm']],
  ['R', '#198ce7', ['.r']],
  ['Shell', '#89e051', ['.sh', '.bash', '.zsh']],
  ['PowerShell', '#012456', ['.ps1', '.psm1']],
  ['SQL', '#e38c00', ['.sql']],
  ['Solidity', '#aa6746', ['.sol']],
  ['HCL', '#844fba', ['.tf', '.hcl']],
  ['Zig', '#ec915c', ['.zig']],
];
const BY_EXTENSION = new Map(LANGUAGES.flatMap(([name, color, extensions]) => extensions.map((ext) => [ext, { name, color }] as const)));
const DOCKERFILE = { name: 'Dockerfile', color: '#384d54' };
const MAKEFILE = { name: 'Makefile', color: '#427819' };

/** Vendored and built folders, GitHub's documentation folders and minified files: not the project's own code. */
const EXCLUDED = [
  /(?:^|\/)(?:node_modules|vendor|bower_components|jspm_packages|third[_-]?party|Pods|Carthage|\.yarn|dist|coverage)\//,
  // Framework build output, when it got committed.
  /(?:^|\/)(?:\.next|\.nuxt|\.svelte-kit|\.output|\.angular|\.turbo|\.vercel|\.expo|\.parcel-cache|\.cache)\//,
  /(?:^|\/)public\/(?:build|hot)\//,
  /^(?:docs?|Documentation)\//,
  /\.min\.(?:js|css)$/,
];

const excluded = (path: string) => EXCLUDED.some((re) => re.test(path));

/** The language a committed file counts as, or null for anything else (data, prose, images). */
export function languageOf(path: string): { name: string; color: string } | null {
  if (excluded(path)) return null;
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (base === 'Dockerfile' || base.startsWith('Dockerfile.')) return DOCKERFILE;
  if (base === 'Makefile' || base === 'GNUmakefile') return MAKEFILE;
  const lower = base.toLowerCase();
  // "view.blade.php" tries ".blade.php" before ".php".
  for (let dot = lower.indexOf('.'); dot !== -1; dot = lower.indexOf('.', dot + 1)) {
    const language = BY_EXTENSION.get(lower.slice(dot));
    if (language) return language;
  }
  return null;
}

type Ecosystem = 'npm' | 'composer' | 'python' | 'gem' | 'pub';

/** Frameworks and tools in the order they are listed, and what gives each away. */
const STACK: Array<{ name: string; files?: RegExp } & Partial<Record<Ecosystem, string[]>>> = [
  { name: 'Angular', npm: ['@angular/core'], files: /(?:^|\/)angular\.json$/ },
  { name: 'React', npm: ['react'] },
  { name: 'Next.js', npm: ['next'] },
  { name: 'Vue', npm: ['vue'] },
  { name: 'Nuxt', npm: ['nuxt'] },
  { name: 'Svelte', npm: ['svelte'] },
  { name: 'Astro', npm: ['astro'] },
  { name: 'React Native', npm: ['react-native'] },
  { name: 'Ionic', npm: ['@ionic/angular', '@ionic/react', '@ionic/vue', '@ionic/core'] },
  { name: 'Electron', npm: ['electron'] },
  { name: 'Laravel', composer: ['laravel/framework'], files: /^artisan$/ },
  { name: 'Livewire', composer: ['livewire/livewire'] },
  { name: 'Filament', composer: ['filament/filament'] },
  { name: 'Symfony', composer: ['symfony/framework-bundle'] },
  { name: 'WordPress', files: /(?:^|\/)wp-config(?:-sample)?\.php$/ },
  { name: 'Django', python: ['django'] },
  { name: 'Flask', python: ['flask'] },
  { name: 'FastAPI', python: ['fastapi'] },
  { name: 'Ruby on Rails', gem: ['rails'] },
  { name: 'Flutter', pub: ['flutter'] },
  { name: 'NestJS', npm: ['@nestjs/core'] },
  { name: 'Express', npm: ['express'] },
  { name: 'Fastify', npm: ['fastify'] },
  { name: 'Hono', npm: ['hono'] },
  { name: 'Tailwind CSS', npm: ['tailwindcss'] },
  { name: 'Bootstrap', npm: ['bootstrap'] },
  { name: 'Prisma', npm: ['prisma', '@prisma/client'] },
  { name: 'Drizzle', npm: ['drizzle-orm'] },
  { name: 'TypeORM', npm: ['typeorm'] },
  { name: 'Vite', npm: ['vite'] },
  { name: 'webpack', npm: ['webpack'] },
  { name: 'Vitest', npm: ['vitest'] },
  { name: 'Jest', npm: ['jest'] },
  { name: 'Playwright', npm: ['@playwright/test', 'playwright'] },
  { name: 'Cypress', npm: ['cypress'] },
  { name: 'PHPUnit', composer: ['phpunit/phpunit'] },
  { name: 'Pest', composer: ['pestphp/pest'] },
  { name: 'pytest', python: ['pytest'] },
  { name: 'Docker', files: /(?:^|\/)(?:Dockerfile(?:\.[^/]*)?|(?:docker-)?compose(?:\.[^/]+)?\.ya?ml)$/ },
  { name: 'GitHub Actions', files: /^\.github\/workflows\/[^/]+\.ya?ml$/ },
  { name: 'GitLab CI', files: /^\.gitlab-ci\.yml$/ },
];

/** Which ecosystem a manifest file belongs to, by its name. */
function manifestOf(path: string): Ecosystem | null {
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (base === 'package.json') return 'npm';
  if (base === 'composer.json') return 'composer';
  if (/^requirements[^/]*\.txt$/.test(base) || base === 'pyproject.toml' || base === 'Pipfile') return 'python';
  if (base === 'Gemfile') return 'gem';
  if (base === 'pubspec.yaml') return 'pub';
  return null;
}

/** The package names a manifest depends on (npm, composer), or its text in lower case to look names up in. */
export function manifestNames(ecosystem: Ecosystem, text: string): Set<string> | string {
  if (ecosystem === 'npm' || ecosystem === 'composer') {
    try {
      const json = JSON.parse(text) as Record<string, unknown>;
      const groups = ecosystem === 'npm' ? ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] : ['require', 'require-dev'];
      return new Set(groups.flatMap((g) => (json[g] && typeof json[g] === 'object' ? Object.keys(json[g] as object) : [])));
    } catch {
      return new Set();
    }
  }
  return text.toLowerCase();
}

/** A package name standing on its own in a requirements file, a pyproject, a Gemfile or a pubspec. */
function mentions(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s"'\\[,])${escaped}(?:$|[\\s"'<>=~!\\[\\];:,])`, 'm').test(text);
}

/** The frameworks and tools that the files and the manifests' contents give away, in STACK order. */
export function detectStack(paths: string[], manifests: Array<{ ecosystem: Ecosystem; text: string }>): string[] {
  const parsed = manifests.map((mf) => ({ ecosystem: mf.ecosystem, names: manifestNames(mf.ecosystem, mf.text) }));
  return STACK.filter((tool) => {
    if (tool.files && paths.some((p) => !excluded(p) && tool.files!.test(p))) return true;
    return parsed.some(({ ecosystem, names }) => (tool[ecosystem] ?? []).some((pkg) => (typeof names === 'string' ? mentions(names, pkg) : names.has(pkg))));
  }).map((tool) => tool.name);
}

interface TreeEntry {
  mode: string;
  object: string;
  size: number;
  path: string;
}

/** `git ls-tree -r -l -z` records: "<mode> <type> <object> <size>\t<path>", blobs only. */
export function parseTree(text: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (const record of text.split('\0')) {
    const match = /^(\d+) blob ([0-9a-f]+) +(\d+)\t(.+)$/s.exec(record);
    if (match) entries.push({ mode: match[1]!, object: match[2]!, size: Number(match[3]), path: match[4]! });
  }
  return entries;
}

/** `git diff --numstat -z` records: "<added>\t<deleted>\t<path>"; binary files ("-") are left out. */
export function parseNumstat(text: string): Map<string, number> {
  const lines = new Map<string, number>();
  for (const record of text.split('\0')) {
    const match = /^(\d+)\t\d+\t(.+)$/s.exec(record);
    if (match) lines.set(match[2]!, Number(match[1]));
  }
  return lines;
}

type TreeStats = Pick<RepoStats, 'files' | 'lines' | 'languages' | 'stack'>;

/** Tree stats per repository folder, for the HEAD commit they were read at. */
const treeCache = new Map<string, { head: string; stats: TreeStats }>();

const EMPTY_TREE: Record<string, string> = {
  sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
};

async function readTree(repoPath: string, head: string): Promise<TreeStats> {
  const listing = await git(repoPath, ['ls-tree', '-r', '-l', '-z', head], { timeoutMs: TIMEOUT, maxBytes: BIG_OUTPUT });
  // Symbolic links point elsewhere; their target text is not code.
  const entries = parseTree(listing.stdout).filter((e) => e.mode !== '120000');
  const sizes = new Map<string, LanguageSize>();
  const counted = new Set<string>();
  for (const entry of entries) {
    const language = languageOf(entry.path);
    if (!language) continue;
    counted.add(entry.path);
    const total = sizes.get(language.name) ?? { ...language, bytes: 0 };
    total.bytes += entry.size;
    sizes.set(language.name, total);
  }

  let lines: number | null = null;
  if (entries.length <= MAX_FILES_FOR_LINES && !listing.truncated) {
    const format = (await git(repoPath, ['rev-parse', '--show-object-format'], { allowFailure: true })).stdout.trim() || 'sha1';
    const empty = EMPTY_TREE[format];
    if (empty) {
      const numstat = await git(repoPath, ['diff', '--numstat', '-z', '--no-renames', '--no-textconv', '--no-ext-diff', empty, head], { timeoutMs: TIMEOUT, maxBytes: BIG_OUTPUT, allowFailure: true });
      if (numstat.exitCode === 0 && !numstat.truncated) {
        lines = 0;
        for (const [path, n] of parseNumstat(numstat.stdout)) if (counted.has(path)) lines += n;
      }
    }
  }

  const manifests: Array<{ ecosystem: Ecosystem; text: string }> = [];
  for (const entry of entries) {
    if (manifests.length >= MAX_MANIFESTS) break;
    const ecosystem = manifestOf(entry.path);
    if (!ecosystem || excluded(entry.path) || entry.size > MAX_MANIFEST_BYTES) continue;
    const blob = await git(repoPath, ['cat-file', 'blob', entry.object], { allowFailure: true });
    if (blob.exitCode === 0) manifests.push({ ecosystem, text: blob.stdout });
  }

  return {
    files: entries.length,
    lines,
    languages: [...sizes.values()].sort((a, b) => b.bytes - a.bytes),
    stack: detectStack(entries.map((e) => e.path), manifests),
  };
}

/** `git shortlog -s -e` lines: "  12\tName <email>". */
export function parseAuthors(text: string): { ai: number; people: number } {
  let ai = 0;
  let people = 0;
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\t.*<([^>]*)>\s*$/.exec(line);
    if (!match) continue;
    if (RUNTIME_EMAILS.has(match[2]!.toLowerCase())) ai += Number(match[1]);
    else people += 1;
  }
  return { ai, people };
}

async function readHistory(repoPath: string, now: number): Promise<Omit<RepoStats, keyof TreeStats>> {
  const run = async (args: string[]) => (await git(repoPath, args, { timeoutMs: TIMEOUT, maxBytes: BIG_OUTPUT, allowFailure: true })).stdout;
  const since = new Date(now - ACTIVITY_DAYS * 86_400_000).toISOString().slice(0, 10);
  const [count, authors, branches, days, last, roots] = await Promise.all([
    run(['rev-list', '--count', '--branches']),
    run(['shortlog', '-s', '-e', '--branches']),
    run(['for-each-ref', '--format=%(refname)', 'refs/heads']),
    run(['log', '--branches', `--since=${since}`, '--format=%cs']),
    run(['log', '--branches', '-1', '--format=%cI']),
    run(['rev-list', '--max-parents=0', '--branches']),
  ]);
  const activity: Record<string, number> = {};
  for (const day of days.split('\n').filter(Boolean)) activity[day] = (activity[day] ?? 0) + 1;
  const rootIds = roots.split('\n').filter(Boolean).slice(0, 20);
  const firsts = rootIds.length ? (await run(['log', '--no-walk', '--format=%cI', ...rootIds])).split('\n').filter(Boolean) : [];
  const { ai, people } = parseAuthors(authors);
  return {
    commits: Number(count.trim()) || 0,
    aiCommits: ai,
    people,
    branches: branches.split('\n').filter(Boolean).length,
    firstCommitAt: firsts.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null,
    lastCommitAt: last.trim() || null,
    activity,
  };
}

async function repoStats(repoPath: string, now: number): Promise<RepoStats | null> {
  // A project is a repository root (projects.ts); a folder that lost its .git must not read a repository around it.
  const prefix = await git(repoPath, ['rev-parse', '--show-prefix'], { allowFailure: true });
  if (prefix.exitCode !== 0 || prefix.stdout.trim() !== '') return null;
  const head = await git(repoPath, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'], { allowFailure: true });
  const sha = head.exitCode === 0 ? head.stdout.trim() : '';
  if (!sha) return null;
  let tree = treeCache.get(repoPath);
  if (tree?.head !== sha) {
    tree = { head: sha, stats: await readTree(repoPath, sha) };
    treeCache.set(repoPath, tree);
  }
  return { ...tree.stats, ...(await readHistory(repoPath, now)) };
}

/** Code stats for each project, three repositories at a time; a repository git cannot read is null. */
export async function codeStats(projects: Project[], now = Date.now()): Promise<CodeStats[]> {
  return inPool(projects, 3, async (p) => ({
    projectId: p.id,
    name: p.name,
    repo: await repoStats(p.repoPath, now).catch(() => null),
  }));
}
