/**
 * The launch recipe (spec "The recipe"): how a project is prepared and started by "Open project".
 *
 * Pure model and rules, no processes: the shape (zod, strict), the refusal of destructive
 * database commands, the {port} placeholders and the order the recipe sources are tried in.
 *
 * Safety rules that hold for every source (the repo file, `settings.launch` and detection):
 * - every command is an argv list, never a shell string, and runs in the target folder;
 * - destructive database commands are refused with the reason;
 * - the repo file comes from the task's branch, so an agent may have written it: the steps and
 *   services that differ from the default branch's file are reported in `changedByBranch`.
 */
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { m, type LocalizedString } from '@orqestria/i18n';
import { z } from 'zod';
import { DomainError } from '../errors.ts';
import { environmentSchema, type EnvironmentRequirements } from '../environment/requirements.ts';

export interface RecipeStep { id: string; label?: string; run: string[]; when?: 'always' | 'migrations' | `changed:${string}` | `missing:${string}` }
/** `device`: set by the plan for a phone service (launch/androidDevice.ts), never by a recipe. */
export interface ReadyCheck { http?: string; port?: boolean; log?: string; window?: boolean; device?: boolean }
/** A mobile app: the package its steps build and the app's id, installed and started on a virtual phone Orqestria runs. */
export interface RecipeDevice { platform: 'android'; app: string; id: string }
/** `run` is empty for a `device` service: Orqestria runs the phone. */
export interface RecipeService { id: string; label?: string; run: string[]; kind?: 'web' | 'app' | 'queue' | 'scheduler' | 'other'; ready?: ReadyCheck; device?: RecipeDevice }
export interface RecipeTarget { name: string; url: string }
export interface RecipeDatabase { migrations: string; taskStrategy?: 'copy' | 'initialize'; connection?: 'sqlite' | 'mysql' | 'pgsql'; path?: string; pendingCheck?: { run: string[]; pattern: string } }
export interface Recipe { url?: string; mainPort?: number; env: Record<string, string>; steps: RecipeStep[]; services: RecipeService[]; database?: RecipeDatabase; taskMode?: { blankEnv: string[] }; targets: RecipeTarget[]; readyTimeoutSeconds?: number;
  /** The tools and services the project needs, in neutral terms (environment/requirements.ts). */
  environment?: EnvironmentRequirements }
export type RecipeSource = 'repo' | 'settings' | 'detected';
/**
 * `changedByBranch` is only filled for the `'repo'` source, and is a flat list of ids that differ
 * from the default branch's recipe file. It holds the id of every step and service that is new or
 * changed, and the pseudo-ids `env`, `taskMode`, `database` and `url` when that whole section of
 * the recipe is new, changed or removed (the section holds environment overrides, the keys blanked
 * in task mode, the pending-migrations command and the address that opens, all of which a branch
 * controls). When the default branch has no valid recipe file, every step and service counts, and
 * so does each of those sections that the branch recipe has.
 */
export interface ResolvedRecipe { recipe: Recipe; source: RecipeSource; changedByBranch: string[] }

export const RECIPE_FILE = '.orqestria/launch.json';

/**
 * The recipe's format as agents are told it: the chat's recipe rule and the agent's own try
 * (launch/agentTry.ts) give the same description. Model input, so English, not in the catalogs.
 */
export const RECIPE_FORMAT_FOR_AGENTS: readonly string[] = [
  'The recipe is what the person\'s Open button starts: the project\'s own application as its users get it, every screen and its navigation, the way the project\'s own start command runs it. Never point it at a harness, mock server or demo page made for one feature, one try or one review; try data goes into the application\'s own data (a step, a task database), not into a separate program.', // i18n-ignore: model input
  'Strict JSON schema of the recipe object (no unknown keys):', // i18n-ignore: model input
  '- `url` (optional): HTTP(S) URL opened in the browser, e.g. `"http://127.0.0.1:{port}"`. Placeholders `{port}` (main app port) and `{port:<id>}` (extra port, e.g. `{port:vite}`) are expanded in `url`, `env`, `steps[].run`, and `services[].run`.', // i18n-ignore: model input
  '- `mainPort` (optional): preferred port (1..65535) for the main checkout.', // i18n-ignore: model input
  '- `env` (optional): `Record<string, string>` of single-line environment variable overrides for every setup step and service, in both task previews and main-checkout Open. Empty values are preserved. Main Open does not rewrite the checkout\'s `.env`; task database isolation and `taskMode.blankEnv` still take precedence in task mode.', // i18n-ignore: model input
  '- `environment` (optional): the development tools and services the project needs, prepared by Orqestria outside the sandbox (only the gap is installed): `{"tools": [{"name": "node", "version": "24"}, {"name": "php", "version": ">=8.3", "extensions": ["redis"]}, {"name": "composer"}], "services": [{"id": "cache", "type": "valkey"}]}`. `name` is the neutral program name, `version` a range taken from the project\'s own files (package.json engines, composer.json), `extensions` only for PHP, optional `hints` per source (e.g. `{"nix": "ffmpeg-full"}`) only when the package name differs. `services[].type` is `valkey` (Redis-compatible), only when the project uses Redis. Project dependencies (npm, Composer, pip packages) are not tools: install them with a step.', // i18n-ignore: model input
  '- `steps` (optional): array of preparation steps `{"id": string, "label"?: string, "run": string[], "when"?: "always" | "migrations" | "changed:<relative-path>" | "missing:<relative-path>"}`. `missing:<path>` runs only while that path is not there: use it for what a fresh checkout lacks before the app can start (an app key generated into `.env`, a local database file). Orqestria itself installs a dependency folder that is not there and creates a missing `.env` from the project\'s template (`.env.example`) before the steps, so these steps run after both; write what the app needs here instead of only doing it in your own folder. Every `run` is an argv array of tokens (never a single shell string), `id` matches `^[a-z][a-z0-9-]{0,30}$` (never `env`, `taskMode`, `database`, `url`, and unique across `steps` + `services`). Never use destructive database commands (`migrate:fresh`, `migrate:reset`, `migrate:rollback`, `migrate:refresh`, `db:wipe`, `db:drop`, `db:reset`, `prisma migrate reset`).', // i18n-ignore: model input
  '- `services` (optional): array of long-running processes `{"id": string, "label"?: string, "run": string[], "kind"?: "web" | "app" | "queue" | "scheduler" | "other", "ready"?: {"http"?: string, "port"?: boolean, "log"?: string, "window"?: boolean}}` (or `"device"` in place of `run`, below). A web service must listen on 127.0.0.1 at `{port}` and answer below HTTP 500.', // i18n-ignore: model input
  '- A mobile app (Android) has a service with `"device": {"platform": "android", "app": string, "id": string}` and no `run`: `app` is the package (.apk) its `steps` build, inside the folder (for example `app/build/outputs/apk/debug/app-debug.apk` after `./gradlew assembleDebug`), and `id` its application id (`com.example.tides`). Orqestria starts a virtual phone from the Android SDK, installs the package and starts the app; runs of the project then see and drive the phone with the app_* tools.', // i18n-ignore: model input
  '- A project whose application is a native program that opens a window on this computer (a game, a desktop or simulator app) has a service of kind `app`: run its executable itself (for example `build/Game.app/Contents/MacOS/Game`, never `open`, which hands it to another process), after `steps` that build it. It is ready when its window is on screen, and runs of the project then see and drive it with the app_* tools.', // i18n-ignore: model input
  '- A program installed on this computer rather than in the folder (a game engine or its editor, a 3D or audio tool, an IDE) is started by its executable\'s name alone (for example `UnrealEditor`, `Unity`, `Godot`, `blender`), never by its path on this computer: Orqestria finds it in the installed apps on every computer the project opens on, or the person shows it once.', // i18n-ignore: model input
  '- `database` (optional): `{"migrations": "<relative-folder>", "connection"?: "sqlite" | "mysql" | "pgsql", "path"?: string, "taskStrategy"?: "copy" | "initialize", "pendingCheck"?: {"run": string[], "pattern": string}}`.', // i18n-ignore: model input
  '- `database.taskStrategy` selects a task’s isolated database preparation (main checkout unchanged): `copy` (default) copies the source; `initialize` allocates a new empty private database without reading or changing the source. Choose `initialize` when the recipe’s steps or app can create its schema/data; use existing steps/services for migrations, synthetic fixtures and verification. Existing task data is always retained and reused, never reset. In initialize mode, steps with `when: "migrations"` run on every task start even with no new migration files, so make them safely repeatable. If an implicit source copy cannot exist, inspect the project and choose the appropriate taskStrategy instead of creating or editing the source database.', // i18n-ignore: model input
  '- `taskMode` (optional): `{"blankEnv": string[]}`.', // i18n-ignore: model input
  '- `targets` (optional): `[{"name": string, "url": string}]` for remote URLs.', // i18n-ignore: model input
  '- `readyTimeoutSeconds` (optional): 5..600.', // i18n-ignore: model input
];

/** The name of the port `{port}` stands for. */
const APP_PORT = 'app';
/** `{port}` is the app's port, `{port:<id>}` a port of its own (for example `{port:vite}`). */
const PORT_PLACEHOLDER = /\{port(?::([a-z][a-z0-9-]{0,30}))?\}/g;

const MIN_READY_TIMEOUT_SECONDS = 5;
const MAX_READY_TIMEOUT_SECONDS = 600;

// --- Destructive commands -------------------------------------------------------------------

const ARTISAN_DESTRUCTIVE = ['migrate:fresh', 'migrate:reset', 'migrate:rollback', 'migrate:refresh', 'db:wipe'];
const RAILS_DESTRUCTIVE = new Set([
  'db:drop', 'db:drop:all', 'db:reset', 'db:schema:load', 'db:structure:load', 'db:setup', 'db:migrate:reset', 'db:purge', 'db:truncate_all',
  // The rollback equivalents (artisan migrate:rollback).
  'db:rollback', 'db:migrate:redo', 'db:migrate:down',
]);

/**
 * The command of `commands` an artisan token names, or null. artisan (Symfony's console) runs a
 * command from any abbreviation of each colon-separated part, ignoring case, so `migrate:fr`,
 * `mi:fresh` and `db:w` all name `migrate:fresh` or `db:wipe`: every part of the token must begin
 * the matching part of the command, with as many parts on both sides. An option (`--queue=m:f`)
 * is never a command.
 */
function artisanCommand(token: string, commands: readonly string[]): string | null {
  if (token.startsWith('-')) return null;
  const parts = token.toLowerCase().split(':');
  return commands.find((command) => {
    const words = command.split(':');
    return words.length === parts.length && words.every((word, index) => word.startsWith(parts[index]!));
  }) ?? null;
}

/**
 * The destructive rails task a token names, or null: one of the list, or one of them for a single
 * database of a multi-database app (`db:drop:primary`, `db:rollback:animals`), which Rails defines
 * for every database the app configures.
 */
function railsDestructive(token: string): string | null {
  return [...RAILS_DESTRUCTIVE].find((command) => token === command || (token.startsWith(`${command}:`) && /^[\w-]+$/.test(token.slice(command.length + 1)))) ?? null;
}

/**
 * Whether the words of a prisma command hold `first` and, somewhere after it, `second`. Flags and
 * their values may sit anywhere (`prisma migrate --schema x.prisma reset`), so the words are the
 * tokens that are not flags, and a flag's value may be taken for one, which errs on the side of
 * finding the command.
 */
function prismaSays(rest: string[]): (first: string, second: string) => boolean {
  const words = rest.filter((token) => !token.startsWith('-'));
  return (first, second) => {
    const at = words.indexOf(first);
    return at >= 0 && words.indexOf(second, at + 1) >= 0;
  };
}

/**
 * The program name of an argv token: `./vendor/bin/Prisma.cmd` and `prisma@5.22.0` are `prisma`.
 * The version is cut after the first character, so a scoped `@scope/pkg@1` is `pkg` and a lone
 * `@scope` stays as it is.
 */
function programName(token: string): string {
  return basename(token).replace(/^(.+?)@.*$/, '$1').toLowerCase().replace(/\.(?:m?js|cjs|php|sh|cmd|bat|exe)$/, '');
}

/**
 * What `check` finds after a program name in a command, or null: in the argv list, then in each
 * token that holds a command line of its own (`sh -c "..."`), read as words. This guards against
 * accidents; it is not a sandbox.
 */
function findInCommand<T>(argv: string[], check: (program: string, rest: string[]) => T | null): T | null {
  for (let i = 0; i < argv.length; i += 1) {
    const found = check(programName(argv[i]!), argv.slice(i + 1));
    if (found !== null) return found;
  }
  for (const token of argv) {
    if (!/\s/.test(token)) continue;
    const words = token.split(/\s+/).map((word) => word.replace(/^['"`(;&|]+|['"`);&|]+$/g, '')).filter(Boolean);
    const found = findInCommand(words, check);
    if (found !== null) return found;
  }
  return null;
}

function destructiveFor(program: string, rest: string[]): string | null {
  if (program === 'artisan') {
    // Any token, not only the command's: refusing too much is the safe side.
    for (const token of rest) {
      const command = artisanCommand(token, ARTISAN_DESTRUCTIVE);
      // An abbreviation is named with the command it stands for.
      if (command) return command === token ? `artisan ${command}` : `artisan ${token} (${command})`;
    }
    return null;
  }
  if (program === 'rails' || program === 'rake') {
    const command = rest.find((token) => railsDestructive(token) !== null);
    return command ? `${program} ${command}` : null;
  }
  if (program === 'prisma') {
    // This over-refuses (`prisma migrate dev --name reset`), which is the safe side.
    const says = prismaSays(rest);
    if (says('migrate', 'reset')) return 'prisma migrate reset';
    if (says('db', 'push') && rest.some((token) => token === '--force-reset' || token.startsWith('--force-reset='))) return 'prisma db push --force-reset';
  }
  return null;
}

/**
 * Why a command is refused, or null when it is fine. It looks at the tokens after each program
 * name, so `php artisan migrate:fresh`, `./vendor/bin/sail artisan db:wipe` and
 * `npx prisma migrate reset` are all caught, and so is an abbreviation artisan accepts
 * (`php artisan mi:fr`), and a command line inside a word (`sh -c "..."`).
 */
export function destructiveReason(argv: string[]): LocalizedString | null {
  const found = findInCommand(argv, destructiveFor);
  return found === null ? null : m.srv_launch_recipe_destructive({ command: found });
}

// --- Programs kept in Orqestria's folder ----------------------------------------------------

/**
 * Why a command is refused for running something kept in `.orqestria/`, or null. That folder holds
 * Orqestria's settings for the project (the recipe itself), never the project's application, so a
 * step or service that runs or builds a program from it starts something other than the app the
 * person's Open shows (a one-feature preview an agent wrote for a try). The paths are machine text.
 */
function orqestriaFolderReason(argv: string[]): LocalizedString | null {
  const found = argv.find((token) => token.split(/[=:]/).some((part) => { // keyword-ok: argv paths are machine text
    const segments = part.split(/[\\/]+/).filter((segment) => segment !== '' && segment !== '.');
    return segments.length > 1 && segments[0] === '.orqestria';
  }));
  return found === undefined ? null : m.srv_launch_recipe_orqestria_folder({ path: found });
}

// --- Commands that migrate ------------------------------------------------------------------

/** The artisan commands that change the schema and are not refused: `migrate` and the table it keeps. */
const ARTISAN_MIGRATE = ['migrate', 'migrate:install'];
/** `db:migrate` (`:up` too) and `db:prepare`, also for one database of a multi-database app; `db:migrate:status` only reads. */
const RAILS_MIGRATE = /^db:(?:migrate|prepare)(?::[\w-]+)*$/;

function migratesFor(program: string, rest: string[]): true | null {
  if (program === 'artisan') {
    // The command is the first word that is not an option; the words after it are its arguments.
    const command = rest.find((token) => !token.startsWith('-'));
    return command !== undefined && artisanCommand(command, ARTISAN_MIGRATE) !== null ? true : null;
  }
  if (program === 'rails' || program === 'rake') {
    return rest.some((token) => RAILS_MIGRATE.test(token) && !token.startsWith('db:migrate:status')) ? true : null;
  }
  if (program === 'prisma') {
    const says = prismaSays(rest);
    return ['deploy', 'dev', 'resolve'].some((word) => says('migrate', word)) || says('db', 'push') || says('db', 'execute') ? true : null;
  }
  return null;
}

/**
 * Whether a command changes a database's schema: `artisan migrate`, `rails db:migrate`,
 * `prisma migrate deploy` and the like, found as `destructiveReason` finds its commands. Task mode
 * keeps such a step off unless the task has its own database copy, whatever its `when` says,
 * because a review never changes the shared database's schema (plan.ts).
 */
export function migratesSchema(argv: string[]): boolean {
  return findInCommand(argv, migratesFor) !== null;
}

// --- Shape ----------------------------------------------------------------------------------
// The custom issue texts are functions, so they render when a recipe is checked, in the language
// of the request that checks it. zod's own texts (types, sizes, unknown keys) stay as zod words them.

function isHttpUrl(text: string): boolean {
  try {
    const url = new URL(text.replace(PORT_PLACEHOLDER, '8080'));
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.username === '' && url.password === '';
  } catch {
    return false;
  }
}

/**
 * A ready check's address the supervisor can ask: a path on the service's own address (`/up`,
 * `health`) or a whole http(s) address, `{port}` placeholders allowed. Checked when the recipe is
 * saved, so a check that can never pass is not first found when the app starts.
 */
function isReadyAddress(text: string): boolean {
  try {
    const url = new URL(text.replace(PORT_PLACEHOLDER, '8080'), 'http://localhost:8080');
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.username === '' && url.password === '';
  } catch {
    return false;
  }
}

/** A path inside the folder it is read from: not absolute, no `..`. */
function isInsideFolder(path: string): boolean {
  return !path.startsWith('/') && !/^[A-Za-z]:/.test(path) && !path.includes('\0') && !path.split(/[\\/]+/).includes('..');
}

function isRegExp(text: string): boolean {
  try {
    new RegExp(text);
    return true;
  } catch {
    return false;
  }
}

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** `changedByBranch` names these recipe sections by pseudo-id, so no step or service may use one. */
const SECTION_IDS = ['env', 'taskMode', 'database', 'url', 'environment'] as const;
type SectionId = (typeof SECTION_IDS)[number];

const id = z.string()
  .regex(/^[a-z][a-z0-9-]{0,30}$/, { error: () => m.srv_launch_recipe_id_format() })
  .refine((value) => !(SECTION_IDS as readonly string[]).includes(value), { error: () => m.srv_launch_recipe_id_reserved() });
const label = z.string().min(1).max(120);
const envKey = z.string().max(200).regex(ENV_KEY, { error: () => m.srv_launch_recipe_env_key() });
const envValue = z.string().max(8192).refine((value) => !/[\r\n\0]/.test(value), { error: () => m.srv_launch_recipe_single_line() });
const httpUrl = z.string().max(2048).refine(isHttpUrl, { error: () => m.srv_launch_recipe_http_url() });
const insideFolder = z.string().min(1).max(1024).refine(isInsideFolder, { error: () => m.srv_launch_recipe_inside_folder() });

// A NUL byte cannot be passed to a program (spawn throws), and nothing a person writes has one.
const argvToken = z.string().min(1).max(4096).refine((token) => !token.includes('\0'), { error: () => m.srv_launch_recipe_no_nul() });
const run = z.array(argvToken, { error: () => m.srv_launch_recipe_argv() })
  .min(1, { error: () => m.srv_launch_recipe_argv_empty() })
  .max(200)
  .superRefine((argv, ctx) => {
    const reason = destructiveReason(argv) ?? orqestriaFolderReason(argv);
    if (reason) ctx.addIssue({ code: 'custom', message: reason });
  });

const when = z.union([
  z.literal('always'),
  z.literal('migrations'),
  // The template only checks the shape; the file path after `changed:` is checked by the refinement.
  z.templateLiteral(['changed:', z.string().min(1)]).refine((value) => value.length <= 1024 && isInsideFolder(value.slice('changed:'.length)), { error: () => m.srv_launch_recipe_when_changed() }),
  // What a fresh checkout lacks (a key in `.env`, a local database file): runs while the path is not there.
  z.templateLiteral(['missing:', z.string().min(1)]).refine((value) => value.length <= 1024 && isInsideFolder(value.slice('missing:'.length)), { error: () => m.srv_launch_recipe_when_missing() }),
]);

const step = z.object({
  id,
  label: label.optional(),
  run,
  when: when.optional(),
}).strict();

const readyCheck = z.object({
  http: z.string().min(1).max(2048).refine(isReadyAddress, { error: () => m.srv_launch_recipe_ready_http({ placeholder: '{port}' }) }).optional(),
  port: z.boolean().optional(),
  log: z.string().min(1).max(500).refine(isRegExp, { error: () => m.srv_launch_recipe_regexp() }).optional(),
  window: z.boolean().optional(),
}).strict();

const device = z.object({
  platform: z.literal('android'),
  app: insideFolder,
  id: z.string().regex(/^[A-Za-z][\w]*(\.[A-Za-z][\w]*)+$/, { error: () => m.srv_launch_recipe_device_id() }), // keyword-ok: Android package names are machine text
}).strict();

const service = z.object({
  id,
  label: label.optional(),
  run: run.optional(),
  kind: z.enum(['web', 'app', 'queue', 'scheduler', 'other']).optional(),
  ready: readyCheck.optional(),
  device: device.optional(),
}).strict()
  .refine((value) => (value.device === undefined) !== (value.run === undefined), { error: () => m.srv_launch_recipe_device_or_run() })
  // A phone is the project's app on a phone: kind `app`, and Orqestria runs it, so it has no command.
  .transform(({ run: argv, kind, ...rest }) => ({ ...rest, run: argv ?? [], kind: rest.device ? 'app' as const : kind ?? 'other' }));

const target = z.object({ name: label, url: httpUrl }).strict();

const database = z.object({
  migrations: insideFolder,
  taskStrategy: z.enum(['copy', 'initialize']).optional(),
  connection: z.enum(['sqlite', 'mysql', 'pgsql']).optional(),
  path: z.string().min(1).max(1024).optional(),
  pendingCheck: z.object({
    run,
    pattern: z.string().min(1).max(500).refine(isRegExp, { error: () => m.srv_launch_recipe_regexp() }),
  }).strict().optional(),
}).strict();

const recipeSchema = z.object({
  url: httpUrl.optional(),
  mainPort: z.number().int().min(1).max(65535).optional(),
  env: z.record(envKey, envValue).default({}),
  steps: z.array(step).max(50).default([]),
  services: z.array(service).max(50).default([]),
  database: database.optional(),
  taskMode: z.object({ blankEnv: z.array(envKey).max(200).default([]) }).strict().optional(),
  environment: environmentSchema.optional(),
  targets: z.array(target).max(50).default([]),
  readyTimeoutSeconds: z.number().transform((seconds) => Math.min(MAX_READY_TIMEOUT_SECONDS, Math.max(MIN_READY_TIMEOUT_SECONDS, Math.round(seconds)))).optional(),
}).strict().superRefine((recipe, ctx) => {
  // Steps and services share one list of ids, because `changedByBranch` and the Plan name them by id.
  const seen = new Set<string>();
  const check = (key: 'steps' | 'services', items: Array<{ id: string }>): void => {
    items.forEach((item, index) => {
      if (seen.has(item.id)) ctx.addIssue({ code: 'custom', path: [key, index, 'id'], message: m.srv_launch_recipe_duplicate_id({ id: item.id }) });
      seen.add(item.id);
    });
  };
  check('steps', recipe.steps);
  check('services', recipe.services);
});

/**
 * Validates a recipe and fills the defaults, or throws a `validation_error` with the issues.
 * `invalid` words the message for the source the recipe came from, around the issues.
 */
function parseFrom(raw: unknown, invalid: (issues: string) => LocalizedString): Recipe {
  const result = recipeSchema.safeParse(raw);
  if (result.success) return result.data;
  const issues = result.error.issues.map((issue) => {
    const path = issue.path.join('.');
    // zod words a bad record key "Invalid key in record"; the reason is in the key's own issues.
    // `on: 'key'` tells it apart from an issue about the value, which has the same path.
    if (issue.code === 'invalid_key') return { path, message: issue.issues.map((inner) => inner.message).join('; ') || issue.message, on: 'key' as const };
    return { path, message: issue.message };
  });
  const shown = issues.slice(0, 4).map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message)).join('; ');
  const listed = issues.length > 4 ? m.srv_launch_recipe_more_issues({ issues: shown, count: issues.length - 4 }) : shown;
  throw new DomainError('validation_error', invalid(listed), { issues });
}

/** Validates a recipe from any source and fills the defaults. Throws a `validation_error` with the issues. */
export function parseRecipe(raw: unknown): Recipe {
  return parseFrom(raw, (issues) => m.srv_launch_recipe_invalid({ issues }));
}

// --- Ports ----------------------------------------------------------------------------------

/**
 * Every text the recipe holds, wherever it sits, in order. Ports are listed and filled in over all
 * of them, not over a list of fields, so a field the recipe gains later is covered as well.
 */
function textsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(textsOf);
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(textsOf);
  return [];
}

/**
 * The ports to allocate: `app` first, then every `{port:<id>}` the recipe uses (in any of its
 * texts: url, env values, commands, ready checks) once, in the order they are first seen.
 */
export function portNames(recipe: Recipe): string[] {
  const names = new Set<string>([APP_PORT]);
  for (const text of textsOf(recipe)) {
    for (const match of text.matchAll(PORT_PLACEHOLDER)) names.add(match[1] ?? APP_PORT);
  }
  return [...names];
}

/** The recipe with `{port}` and `{port:<id>}` filled in every text it holds (see `expandPorts`). */
export function expandRecipe(recipe: Recipe, ports: Record<string, number>): Recipe {
  const fill = (value: unknown): unknown => {
    if (typeof value === 'string') return expandPorts(value, ports);
    if (Array.isArray(value)) return value.map(fill);
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, fill(inner)]));
    return value;
  };
  return fill(recipe) as Recipe;
}

/** The port `php artisan serve` listens on when it is not told another. */
export const ARTISAN_SERVE_PORT = 8000;

/**
 * The app port of the person's own checkout (main mode): the recipe's `mainPort`, then the explicit
 * port of its loopback app URL, else 8000 when a
 * service serves with artisan, which listens there unless told otherwise. Else none: main mode then
 * gets a free port of its own, so an unrelated program on 8000 is not taken for the app.
 */
export function mainPortOf(recipe: Recipe): number | undefined {
  if (recipe.mainPort !== undefined) return recipe.mainPort;
  if (recipe.url) {
    try {
      const url = new URL(recipe.url);
      if (['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.port) return Number(url.port); // keyword-ok: parsed URL protocol and loopback hostname, not prose.
    } catch { /* A port placeholder is resolved only after allocation. */ }
  }
  const servesWithArtisan = recipe.services.some(({ run }) => run.some((token, at) => (
    programName(token) === 'artisan' && run.slice(at + 1).find((word) => !word.startsWith('-')) === 'serve'
  )));
  return servesWithArtisan ? ARTISAN_SERVE_PORT : undefined;
}

/** Keep fixed loopback app/readiness addresses aligned with the person's chosen main port. */
export function withMainPort(recipe: Recipe, port: number): Recipe {
  const result = { ...recipe, mainPort: port };
  if (!recipe.url) return result;
  try {
    const app = new URL(recipe.url);
    if (!['http:', 'https:'].includes(app.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(app.hostname)) return result; // keyword-ok: parsed URL protocol and loopback hostname, not prose.
    const origin = app.origin;
    app.port = String(port);
    result.url = app.href;
    result.services = recipe.services.map((service) => {
      if (!service.ready?.http) return service;
      try {
        const ready = new URL(service.ready.http);
        if (ready.origin !== origin) return service;
        ready.port = String(port);
        return { ...service, ready: { ...service.ready, http: ready.href } };
      } catch { return service; } // Relative paths and port placeholders are expanded by the plan.
    });
  } catch { /* Port placeholders are expanded by the plan. */ }
  return result;
}

/** The project setting that holds the port the person chose for their own checkout. */
export const PORT_SETTING = 'launchPort';

/** The person's chosen main port from the project settings, when it is a usable one. */
export function personPortOf(settings: Record<string, unknown>): number | undefined {
  const port = settings[PORT_SETTING];
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

/** Replaces `{port}` and `{port:<id>}`. A name with no port in `ports` is left as written. */
export function expandPorts(text: string, ports: Record<string, number>): string {
  return text.replace(PORT_PLACEHOLDER, (whole, name: string | undefined) => {
    const port = ports[name ?? APP_PORT];
    return port === undefined ? whole : String(port);
  });
}

// --- Resolution -----------------------------------------------------------------------------

function parseJson(text: string, file: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // The parser's own message quotes the text, and the file may be anything a branch committed.
    throw new DomainError('validation_error', m.srv_launch_recipe_not_json({ file }), { issues: [{ path: '', message: m.srv_launch_recipe_not_json_issue() }] });
  }
}

function readRepoFile(dir: string): string | null {
  try {
    return readFileSync(join(dir, RECIPE_FILE), 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw new DomainError('validation_error', m.srv_launch_recipe_unreadable({ file: RECIPE_FILE, code: code ?? m.srv_launch_unknown_error() }), {
      issues: [{ path: '', message: m.srv_launch_recipe_unreadable_issue() }],
    });
  }
}

/** JSON with the keys sorted at every level, so key order alone is never a difference. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v
  ));
}

/** A thing a branch can change in the recipe; `json` is undefined for a section the recipe lacks. */
interface Comparable { key: string; id: string; json: string | undefined }

/** The steps, the services, then the sections `env`, `taskMode`, `database`, `url` and `environment`. */
function comparablesOf(recipe: Recipe): Comparable[] {
  // An empty env is the default, so it is the same as none.
  const sections: Record<SectionId, unknown> = {
    env: Object.keys(recipe.env).length > 0 ? recipe.env : undefined,
    taskMode: recipe.taskMode,
    database: recipe.database,
    url: recipe.url,
    environment: recipe.environment,
  };
  return [
    ...recipe.steps.map((s) => ({ key: `step:${s.id}`, id: s.id, json: canonical(s) })),
    ...recipe.services.map((s) => ({ key: `service:${s.id}`, id: s.id, json: canonical(s) })),
    ...SECTION_IDS.map((sectionId) => ({ key: `section:${sectionId}`, id: sectionId, json: sections[sectionId] === undefined ? undefined : canonical(sections[sectionId]) })),
  ];
}

/**
 * The ids that differ from the default branch's file (see `ResolvedRecipe`). A section absent on
 * one side and present on the other differs, so a branch that drops `taskMode` is listed. When the
 * file is missing or not a valid recipe there is nothing to compare with, and everything the
 * branch recipe has counts.
 */
function changedAgainst(recipe: Recipe, defaultBranchFile: string | null): string[] {
  const mine = comparablesOf(recipe);
  let base: Recipe | null = null;
  if (defaultBranchFile !== null) {
    try {
      base = parseFrom(JSON.parse(defaultBranchFile), (issues) => m.srv_launch_recipe_invalid_default_branch({ issues }));
    } catch {
      base = null;
    }
  }
  if (!base) return mine.filter((item) => item.json !== undefined).map((item) => item.id);
  const before = new Map(comparablesOf(base).map((item): [string, string | undefined] => [item.key, item.json]));
  return mine.filter((item) => item.json !== before.get(item.key)).map((item) => item.id);
}

/**
 * The recipe for a folder: its `.orqestria/launch.json`, else `settings.launch`, else detection.
 * A source that is there but invalid throws, rather than falling through to the next one: the
 * person should hear that the file they wrote is wrong. Every source goes through the same parser,
 * so the destructive-command refusal holds for a detected recipe too.
 */
export function resolveRecipe(input: {
  dir: string;
  settings: Record<string, unknown>;
  defaultBranchFile: string | null;
  detect: (dir: string) => Recipe | null;
}): ResolvedRecipe | null {
  const file = readRepoFile(input.dir);
  if (file !== null) {
    const recipe = parseFrom(parseJson(file, RECIPE_FILE), (issues) => m.srv_launch_recipe_invalid_named({ name: RECIPE_FILE, issues }));
    return { recipe, source: 'repo', changedByBranch: changedAgainst(recipe, input.defaultBranchFile) };
  }
  const configured = input.settings.launch;
  if (configured !== undefined && configured !== null) {
    return { recipe: parseFrom(configured, (issues) => m.srv_launch_recipe_invalid_named({ name: 'settings.launch', issues })), source: 'settings', changedByBranch: [] };
  }
  const detected = input.detect(input.dir);
  if (detected) return { recipe: parseFrom(detected, (issues) => m.srv_launch_recipe_invalid_detected({ issues })), source: 'detected', changedByBranch: [] };
  return null;
}
