/**
 * Which host a project fits (design §7): the analysis's requirements against a provider's
 * capabilities, and the fixed order in which the wizard recommends a host. Everything here is a
 * typed code (`needs_server_process`, `static_site`); the UI gives the codes their texts.
 *
 * The limits themselves (runtimes, workers, cron, disk, web sockets) come from the adapter's
 * `capabilities()`, where `features.serverProcess`, `.persistentDisk`, `.workers`, `.cron` and
 * `.websockets` mean "can run it" and a feature that is missing counts as "cannot". Two facts about
 * a provider are not limits and live here: which frameworks it builds into its own functions, and
 * that it only deploys from git.
 */
import type { Capabilities } from '../adapters/contract.ts';
import type { PlanNotice, ProviderKind } from '../types.ts';
import type { Certainty, ProjectAnalysis } from './types.ts';

export type Compatibility = { state: 'compatible' } | { state: 'warnings'; codes: string[] } | { state: 'incompatible'; codes: string[] };

export type RecommendationReason = 'static_site' | 'supported_framework' | 'needs_server_process' | 'needs_background_worker' | 'needs_cron'
  | 'needs_database' | 'php_app' | 'needs_persistent_disk' | 'no_git_remote' | 'plain_file_site' | 'general_purpose';

/** Frameworks a provider turns into its own functions, so the app needs no server process of the person's. */
const BUILT_INTO_FUNCTIONS: Partial<Record<ProviderKind, ReadonlySet<string>>> = {
  vercel: new Set(['next', 'nuxt', 'astro', 'sveltekit', 'remix']),
};
/** Providers that take the code from a git remote, not from an upload. */
const NEEDS_GIT_REMOTE: ReadonlySet<ProviderKind> = new Set([]);

const RANK: Record<Certainty, number> = { unknown: 0, guess: 1, sure: 2 };
const surer = (a: Certainty, b: Certainty): Certainty => (RANK[a] >= RANK[b] ? a : b);

const isNonEmpty = (field: { value: unknown[] | null }): boolean => (field.value?.length ?? 0) > 0;
/** Files that must outlive a release: files the analysis names, and a SQLite database, which is a file. */
const needsDisk = (a: ProjectAnalysis): boolean => isNonEmpty(a.persistentFiles) || a.database.value?.kind === 'sqlite';
const diskCertainty = (a: ProjectAnalysis): Certainty => surer(isNonEmpty(a.persistentFiles) ? a.persistentFiles.certainty : 'unknown', a.database.value?.kind === 'sqlite' ? a.database.certainty : 'unknown');
const builtIntoFunctions = (provider: ProviderKind, a: ProjectAnalysis): boolean =>
  a.framework.value !== null && (BUILT_INTO_FUNCTIONS[provider]?.has(a.framework.value) ?? false);

/** A requirement of the project that a provider does not meet. `hard` ones make it incompatible when they are certain; a soft one is only ever a warning. */
interface Unmet { code: string; certainty: Certainty; hard: boolean }

/** What the project needs that the provider cannot give, in a fixed order. */
function unmetRequirements(a: ProjectAnalysis, provider: ProviderKind, caps: Capabilities): Unmet[] {
  const unmet: Unmet[] = [];
  const can = (feature: string): boolean => caps.features[feature] === true;
  const runtime = a.runtime.value;
  const runtimeFits = runtime === null || caps.runtimes.includes(runtime);

  if (a.needsServerProcess.value === true && !can('serverProcess') && !builtIntoFunctions(provider, a)) {
    // A node app can often be adapted to run as a function: that is soft. A runtime the provider does not have cannot.
    unmet.push({ code: 'needs_server_process', certainty: a.needsServerProcess.certainty, hard: !runtimeFits });
  } else if (!runtimeFits) {
    unmet.push({ code: 'unsupported_runtime', certainty: a.runtime.certainty, hard: true });
  }
  if (needsDisk(a) && !can('persistentDisk')) unmet.push({ code: 'needs_persistent_disk', certainty: diskCertainty(a), hard: true });
  if (isNonEmpty(a.workers) && !can('workers')) unmet.push({ code: 'needs_background_worker', certainty: a.workers.certainty, hard: true });
  if (isNonEmpty(a.cron) && !can('cron')) unmet.push({ code: 'needs_cron', certainty: a.cron.certainty, hard: true });
  if (a.websockets.value === true && !can('websockets')) unmet.push({ code: 'needs_websockets', certainty: a.websockets.certainty, hard: true });
  return unmet;
}

/** Only a requirement the analysis is sure of makes a target incompatible; a guessed one is a warning with the same code. */
const blocks = (r: Unmet): boolean => r.hard && r.certainty === 'sure';

/**
 * Whether the project fits the provider. `incompatible` needs a requirement that is both hard and
 * sure; the `codes` then list every unmet requirement, in a fixed order. Anything else unmet is a
 * `warnings` state with its codes.
 */
export function compatibility(a: ProjectAnalysis, provider: ProviderKind, caps: Capabilities, ctx: { hasGitRemote: boolean }): Compatibility {
  const unmet = unmetRequirements(a, provider, caps);
  if (NEEDS_GIT_REMOTE.has(provider) && !ctx.hasGitRemote) unmet.push({ code: 'no_git_remote', certainty: 'sure', hard: true });
  const codes = unmet.map((r) => r.code);
  if (unmet.some(blocks)) return { state: 'incompatible', codes };
  if (unmet.length > 0) return { state: 'warnings', codes };
  return { state: 'compatible' };
}

/** A lock file in the evidence of the package manager: the dependencies are pinned. */
const LOCKFILE = /(?:^|\/)(?:pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|composer\.lock)$/;

/**
 * The blockers and warnings the analysis gives a plan for this provider (design §7). Blockers: a
 * server process to run and no start command to run it with, and each hard requirement the
 * analysis is sure of that the provider cannot meet. Warnings: no health route, dependencies that
 * are not pinned by a lock file, a runtime version that is not pinned, and a `please_check` for
 * every other unmet requirement (a guessed one, or one the provider may adapt to).
 */
export function analysisNotices(a: ProjectAnalysis, provider: ProviderKind, caps: Capabilities): { blockers: PlanNotice[]; warnings: PlanNotice[] } {
  const blockers: PlanNotice[] = [];
  const warnings: PlanNotice[] = [];
  const runsServer = caps.features.serverProcess === true && !builtIntoFunctions(provider, a);
  if (a.needsServerProcess.value === true && runsServer && a.start.value === null && a.start.certainty === 'unknown') blockers.push({ code: 'no_start_command' });

  if (a.runtime.value !== null && a.healthPath.value === null) warnings.push({ code: 'health_path_missing' });
  if (a.packageManager.value !== null && !a.packageManager.evidence.some((file) => LOCKFILE.test(file))) warnings.push({ code: 'no_lockfile' });
  const buildsOnly = a.runtime.value === 'static' && a.packageManager.value === null;
  if (a.runtime.value !== null && !buildsOnly && a.runtimeVersion.certainty !== 'sure') warnings.push({ code: 'runtime_unpinned' });

  for (const r of unmetRequirements(a, provider, caps)) {
    if (blocks(r)) blockers.push({ code: 'incompatible', params: { reason: r.code } });
    else warnings.push({ code: 'please_check', params: { reason: r.code } });
  }
  return { blockers, warnings };
}

/**
 * The host to suggest first, or null when none of the available ones fits. The order is the
 * design's, and the first rule that applies wins:
 * 1. a static site, or a framework Vercel builds itself, with no workers, cron, disk or web sockets: Vercel;
 * 2. a server process, workers, cron or a managed database, with a git remote: App Platform
 *    (not PHP, which goes to rule 3, and not a project with files on disk: App Platform's disk is
 *    wiped on every release);
 * 3. everything else, and PHP: SSH + Docker;
 * 4. a static site when the person already has file hosting: SFTP.
 */
export function recommend(
  a: ProjectAnalysis,
  available: ProviderKind[],
  ctx: { hasGitRemote: boolean; hasHosting: boolean },
): { provider: ProviderKind; reason: RecommendationReason } | null {
  const has = (provider: ProviderKind): boolean => available.includes(provider);
  const staticSite = a.runtime.value === 'static';
  const php = a.runtime.value === 'php';
  const hasWorkers = isNonEmpty(a.workers);
  const hasCron = isNonEmpty(a.cron);
  const diskNeeded = needsDisk(a);
  const managedDatabase = a.database.value?.kind === 'postgres' || a.database.value?.kind === 'mysql';
  const needsServer = a.needsServerProcess.value === true;
  const hasSockets = a.websockets.value === true;

  if (has('vercel') && (staticSite || builtIntoFunctions('vercel', a)) && !hasWorkers && !hasCron && !diskNeeded && !hasSockets) {
    return { provider: 'vercel', reason: staticSite ? 'static_site' : 'supported_framework' };
  }

  const heavyReason = needsServer ? 'needs_server_process' : hasWorkers ? 'needs_background_worker' : hasCron ? 'needs_cron' : managedDatabase ? 'needs_database' : null;
  if (has('do_app') && heavyReason !== null && !php && !diskNeeded) return { provider: 'do_app', reason: heavyReason };

  if (has('ssh_docker')) {
    if (php) return { provider: 'ssh_docker', reason: 'php_app' };
    if (diskNeeded) return { provider: 'ssh_docker', reason: 'needs_persistent_disk' };
    if (heavyReason !== null) return { provider: 'ssh_docker', reason: ctx.hasGitRemote ? heavyReason : 'no_git_remote' };
    return { provider: 'ssh_docker', reason: staticSite ? 'static_site' : 'general_purpose' };
  }

  if (has('sftp') && staticSite && ctx.hasHosting) return { provider: 'sftp', reason: 'plain_file_site' };
  return null;
}
