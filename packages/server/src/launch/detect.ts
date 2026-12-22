/**
 * Recipe detection (spec "Detection"): the launch recipe a folder gets when the project has none
 * of its own, read from the files in the folder. It never reads a `.env`.
 *
 * - Laravel (`artisan` and `composer.json`): composer and npm installs, the app key of a fresh `.env`, migrate, `artisan serve`,
 *   the front-end dev script, the queue worker and, when something is scheduled, the scheduler.
 *   Laravel decides everything, so nothing else is looked at.
 * - Otherwise: a Node front end (`detectCommand` from `preview.ts`) and the configurations in
 *   `.claude/launch.json` as services, plus Prisma migrations. A recipe needs a service to start,
 *   so Prisma on its own is nothing.
 *
 * The result goes through `parseRecipe`, like a recipe from any other source, so a destructive
 * command found in the files (for example in `.claude/launch.json`) is refused with its reason
 * instead of being started.
 */
import { readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { detectCommand } from '../preview.ts';
import { ARTISAN_SERVE_PORT, parseRecipe, type Recipe, type RecipeDatabase, type RecipeService, type RecipeStep } from './recipe.ts';

interface Draft {
  url?: string;
  mainPort?: number;
  env: Record<string, string>;
  steps: RecipeStep[];
  services: RecipeService[];
  database?: RecipeDatabase;
}

const APP_URL = 'http://localhost:{port}';

/** What a recipe step or service id looks like (see `recipe.ts`). */
const ID = /^[a-z][a-z0-9-]{0,30}$/;
const MAX_ID_LENGTH = 31;
const MAX_LABEL_LENGTH = 120;
/** Ids the recipe keeps for its sections, compared in lower case because the id is made lower-case. */
const RESERVED_IDS = new Set(['env', 'database', 'taskmode', 'url']);

// --- Reading files --------------------------------------------------------------------------

function readText(dir: string, path: string): string | null {
  try {
    return readFileSync(join(dir, path), 'utf8');
  } catch {
    return null;
  }
}

/** The parsed JSON file, or undefined when it is missing or not JSON. */
function readJson(dir: string, path: string): unknown {
  const text = readText(dir, path);
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasFile(dir: string, path: string): boolean {
  try {
    return statSync(join(dir, path)).isFile();
  } catch {
    return false;
  }
}

function hasFolder(dir: string, path: string): boolean {
  try {
    return statSync(join(dir, path)).isDirectory();
  } catch {
    return false;
  }
}

/** The lines of a PHP file that are not blank or a comment. */
function codeLines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '' && !/^(?:\/\/|#|\/\*|\*)/.test(line));
}

// --- Laravel --------------------------------------------------------------------------------

const QUEUE_COMMAND_IN_TEXT = /\bqueue:(?:listen|work)\b/;
const QUEUE_COMMAND_TOKEN = /^queue:(?:listen|work)$/;
const SHELL_OPERATORS = new Set(['&&', '||', ';', '|', '&']);
/** Letters, digits and the punctuation of paths and options; no quote, `$`, redirection or glob. */
const PLAIN_TOKEN = /^[\w./:=,@%+-]+$/;

/** The parts of a command line between quotes, `"..."` or `'...'`, with `\"` and `\'` read as quotes. */
function quotedParts(text: string): string[] {
  const unescaped = text.replace(/\\(["'])/g, '$1');
  return [...unescaped.matchAll(/"([^"]*)"|'([^']*)'/g)].map((match) => match[1] ?? match[2] ?? '');
}

/**
 * The `artisan queue:listen` or `queue:work` command inside a quoted part, as an argv list: the
 * words between the shell operators around it (`a && php artisan queue:work && b` is the middle
 * one). Null unless every word is plain and one of them is `artisan`, because a command that needs
 * a shell (`FOO=1 php ...`, `$(...)`, a redirection) cannot be run as an argv list.
 */
function queueCommandIn(part: string): string[] | null {
  const words = part.split(/\s+/).filter(Boolean);
  const at = words.findIndex((word) => QUEUE_COMMAND_TOKEN.test(word));
  if (at < 0) return null;
  let start = at;
  while (start > 0 && !SHELL_OPERATORS.has(words[start - 1]!)) start -= 1;
  let end = at + 1;
  while (end < words.length && !SHELL_OPERATORS.has(words[end]!)) end += 1;
  const argv = words.slice(start, end);
  const plain = argv.every((word) => PLAIN_TOKEN.test(word)) && !argv[0]!.includes('=') && argv.some((word) => basename(word) === 'artisan');
  return plain ? argv : null;
}

/**
 * The queue worker the project's own `composer dev` script starts, from the first quoted part that
 * names one. Pure: it takes the parsed composer.json, so a caller that reads files its own way
 * (Publish's analysis, which reads through its folder guard) can use it.
 */
export function queueCommandFromComposerJson(composer: unknown): string[] | null {
  const dev = isObject(composer) && isObject(composer.scripts) ? composer.scripts.dev : undefined;
  const lines = (Array.isArray(dev) ? dev : [dev]).filter((line): line is string => typeof line === 'string');
  for (const line of lines) {
    const part = quotedParts(line).find((candidate) => QUEUE_COMMAND_IN_TEXT.test(candidate));
    if (part !== undefined) return queueCommandIn(part);
  }
  return null;
}

/** Whether the app schedules anything: `Schedule::` in routes/console.php's text, or the older Kernel.php's. Pure, like the function above. */
export function schedulesJobsIn(routes: string | null, kernel: string | null): boolean {
  if (routes !== null && codeLines(routes).some((line) => line.includes('Schedule::'))) return true;
  return kernel !== null && codeLines(kernel).some((line) => line.includes('->schedule(') || line.startsWith('$schedule->'));
}

/** Whether the folder's app schedules anything. */
function schedulesJobs(dir: string): boolean {
  return schedulesJobsIn(readText(dir, 'routes/console.php'), readText(dir, 'app/Console/Kernel.php'));
}

export interface PackageManager { id: 'npm' | 'pnpm' | 'yarn' | 'bun'; install: string[]; lock: string | null }

/** The package manager the lock file belongs to, in the order `detectCommand` picks it. */
export function packageManagerOf(dir: string): PackageManager {
  if (hasFile(dir, 'pnpm-lock.yaml')) return { id: 'pnpm', install: ['pnpm', 'install', '--frozen-lockfile'], lock: 'pnpm-lock.yaml' };
  if (hasFile(dir, 'yarn.lock')) return { id: 'yarn', install: ['yarn', 'install'], lock: 'yarn.lock' };
  const bunLock = ['bun.lockb', 'bun.lock'].find((file) => hasFile(dir, file));
  if (bunLock) return { id: 'bun', install: ['bun', 'install', '--frozen-lockfile'], lock: bunLock };
  if (hasFile(dir, 'package-lock.json')) return { id: 'npm', install: ['npm', 'ci'], lock: 'package-lock.json' };
  return { id: 'npm', install: ['npm', 'install'], lock: null };
}

function installStep(id: string, run: string[], lock: string | null): RecipeStep {
  return { id, run, when: lock ? `changed:${lock}` : 'always' };
}

/** The install step and the dev server for a package.json with a `dev` script, or null without one. */
function frontEndOf(dir: string): { step: RecipeStep; service: RecipeService } | null {
  const pkg = readJson(dir, 'package.json');
  if (!isObject(pkg)) return null;
  const dev = isObject(pkg.scripts) ? pkg.scripts.dev : undefined;
  if (typeof dev !== 'string' || dev.trim() === '') return null;
  const manager = packageManagerOf(dir);
  const step = installStep(manager.id, manager.install, manager.lock);
  const run = [manager.id, 'run', 'dev'];
  const dependencies = [pkg.dependencies, pkg.devDependencies].flatMap((group) => (isObject(group) ? Object.keys(group) : []));
  const vite = /\bvite\b/.test(dev) || dependencies.includes('vite');
  // Only Vite is known to print "ready in"; waiting for it from another tool would never end.
  const service: RecipeService = vite ? { id: 'vite', run, kind: 'other', ready: { log: 'ready in' } } : { id: 'assets', run, kind: 'other' };
  return { step, service };
}

function detectLaravel(dir: string): Draft | null {
  if (!hasFile(dir, 'artisan') || !hasFile(dir, 'composer.json')) return null;
  const steps: RecipeStep[] = [
    installStep('composer', ['composer', 'install', '--no-interaction'], hasFile(dir, 'composer.lock') ? 'composer.lock' : null),
    // A fresh checkout's `.env` comes from its template with an empty key, and Laravel cannot boot without one.
    { id: 'app-key', run: ['php', 'artisan', 'key:generate', '--no-interaction'], when: 'missing:.env' },
  ];
  const services: RecipeService[] = [{ id: 'serve', run: ['php', 'artisan', 'serve', '--port={port}'], kind: 'web', ready: { http: '/' } }];
  const frontEnd = frontEndOf(dir);
  if (frontEnd) {
    steps.push(frontEnd.step);
    services.push(frontEnd.service);
  }
  services.push({ id: 'queue', run: queueCommandFromComposerJson(readJson(dir, 'composer.json')) ?? ['php', 'artisan', 'queue:work'], kind: 'queue' });
  if (schedulesJobs(dir)) services.push({ id: 'scheduler', run: ['php', 'artisan', 'schedule:work'], kind: 'scheduler' });
  const draft: Draft = { url: APP_URL, mainPort: ARTISAN_SERVE_PORT, env: { APP_URL }, steps, services };
  if (hasFolder(dir, 'database/migrations')) {
    steps.push({ id: 'migrate', run: ['php', 'artisan', 'migrate', '--no-interaction'], when: 'migrations' });
    draft.database = { migrations: 'database/migrations', pendingCheck: { run: ['php', 'artisan', 'migrate:status'], pattern: '\\bPending\\b' } };
  }
  return draft;
}

// --- Node, Prisma and .claude/launch.json -----------------------------------------------------

interface LaunchConfiguration { id: string; label: string; run: string[]; port: number | null }

/** The id a configuration's name makes: lower-case letters, digits and dashes, 31 characters at most. */
function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, MAX_ID_LENGTH).replace(/-+$/, '');
}

function launchConfigurationOf(item: unknown): LaunchConfiguration | null {
  if (!isObject(item) || typeof item.name !== 'string' || typeof item.runtimeExecutable !== 'string') return null;
  const id = slugify(item.name);
  const program = item.runtimeExecutable.trim();
  if (!ID.test(id) || RESERVED_IDS.has(id) || program === '') return null;
  const args = item.runtimeArgs ?? [];
  if (!Array.isArray(args) || !args.every((arg): arg is string => typeof arg === 'string' && arg !== '')) return null;
  const port = typeof item.port === 'number' && Number.isInteger(item.port) && item.port >= 1 && item.port <= 65535 ? item.port : null;
  return { id, label: item.name.trim().slice(0, MAX_LABEL_LENGTH), run: [program, ...args], port };
}

/** The usable configurations of `.claude/launch.json`, the first of each id. */
function launchConfigurationsOf(dir: string): LaunchConfiguration[] {
  const file = readJson(dir, '.claude/launch.json');
  const items: unknown[] = isObject(file) && Array.isArray(file.configurations) ? file.configurations : [];
  const configurations: LaunchConfiguration[] = [];
  for (const item of items) {
    const configuration = launchConfigurationOf(item);
    if (configuration && !configurations.some((other) => other.id === configuration.id)) configurations.push(configuration);
  }
  return configurations;
}

/**
 * Adds the configurations as services. The first one's port gives the url, and its service is the
 * web one. A later service whose id is already a step or service is dropped, and so is one that
 * runs the command another service already runs, because starting it twice would only fight over
 * the port.
 */
function addLaunchConfigurations(dir: string, draft: Draft): void {
  const configurations = launchConfigurationsOf(dir);
  const first = configurations[0];
  if (first?.port != null) { draft.url = APP_URL; draft.mainPort = first.port; }
  const taken = new Set([...draft.steps, ...draft.services].map((item) => item.id));
  const commandKey = (run: string[]) => JSON.stringify(run.filter((arg, index, args) => arg !== '--' && arg !== '--port' && args[index - 1] !== '--port' && !arg.startsWith('--port=')));
  const commands = new Set(draft.services.map((service) => commandKey(service.run)));
  for (const configuration of configurations) {
    if (taken.has(configuration.id) || commands.has(commandKey(configuration.run))) continue;
    taken.add(configuration.id);
    commands.add(commandKey(configuration.run));
    const run = configuration === first && configuration.port !== null ? configuration.run.map((arg, index, args) =>
      args[index - 1] === '--port' && arg === String(configuration.port) ? '{port}' : arg === `--port=${configuration.port}` ? '--port={port}' : arg) : configuration.run;
    draft.services.push({ id: configuration.id, label: configuration.label, run, kind: configuration === first && configuration.port !== null ? 'web' : 'other' });
  }
}

function detectGeneric(dir: string): Draft | null {
  const draft: Draft = { env: {}, steps: [], services: [] };
  if (hasFolder(dir, 'prisma/migrations')) {
    draft.steps.push({ id: 'migrate', run: ['npx', 'prisma', 'migrate', 'deploy'], when: 'migrations' });
    draft.database = { migrations: 'prisma/migrations' };
  }
  const command = detectCommand(dir);
  if (command) draft.services.push({ id: 'dev', run: command, kind: 'web' });
  addLaunchConfigurations(dir, draft);
  return draft.services.length > 0 ? draft : null;
}

/**
 * The recipe for a folder from what is in it, or null when nothing in it is known. Throws a
 * `validation_error` when what was found is refused (a destructive command in `.claude/launch.json`).
 */
export function detectRecipe(dir: string): Recipe | null {
  const draft = detectLaravel(dir) ?? detectGeneric(dir);
  return draft ? parseRecipe(draft) : null;
}
