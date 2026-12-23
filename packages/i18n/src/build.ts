/**
 * Compiles messages/<namespace>/<locale>.json into src/paraglide: one typed function per message
 * (m.task_save()), rendered in the current locale or the one passed as { locale }.
 *
 * Offline on purpose: inlang settings usually load the message-format plugin from a CDN, here it
 * comes from npm (settings.json lists no modules). Files are written to a temporary name and
 * renamed, so the compiles that several packages' pretest hooks start at once never leave a torn
 * file behind.
 *
 * The compile takes seconds and every start, test run and typecheck asks for it, so the command
 * line and ensureMessages() skip it while nothing it depends on has changed (freshness.ts):
 *   node src/build.ts [--silent] [--force]      --force, or ORQESTRIA_I18N_FORCE=1, always compiles
 */
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import type { compileProject as CompileProject } from '@inlang/paraglide-js';
import type { InlangPlugin } from '@inlang/sdk';
import { ensureCompiled, findInstalledVersion, readStamp, type EnsureResult, type FreshnessConfig } from './freshness.ts';

const ROOT = join(import.meta.dirname, '..');
const PROJECT = join(ROOT, 'project.inlang');
export const OUTDIR = join(ROOT, 'src/paraglide');

/** What compiles the messages: a release install without them keeps the compiled output as it is. */
const COMPILER_PACKAGES = ['@inlang/paraglide-js', '@inlang/plugin-message-format', '@inlang/sdk'];

/**
 * Everything the output is made with; their installed versions are part of the freshness fingerprint.
 * TypeScript is there because emitTsDeclarations has it generate the .d.ts files (half the output),
 * and TypeScript 5 and 7 emit differently.
 */
const FINGERPRINTED_PACKAGES = [...COMPILER_PACKAGES, 'typescript'];

const COMPILER_OPTIONS: NonNullable<Parameters<typeof CompileProject>[0]['compilerOptions']> = {
  // custom-saved (index.ts) reads the language picked on the System page; detection never saves.
  strategy: ['custom-saved', 'preferredLanguage', 'baseLocale'],
  // One file per language: with the default, one per message, a page in development asks Vite for thousands of files.
  outputStructure: 'locale-modules',
  emitTsDeclarations: true,
  emitReadme: false,
  emitGitIgnore: false,
  emitPrettierIgnore: false,
};

/** Where every message is exported once, whatever the languages. */
const INDEX = 'messages/_index.js';

function countMessages(index: string | undefined): number {
  return index?.match(/^export const /gm)?.length ?? 0;
}

let tmpCounter = 0;

function writeAtomically(file: string, content: string): void {
  fs.mkdirSync(dirname(file), { recursive: true });
  // Unchanged files are left alone so Vite's watcher does not reload for nothing.
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) return;
  const tmp = `${file}.tmp-${process.pid}-${++tmpCounter}`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

function listFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

/** Compiles the catalogs into OUTDIR and returns how many messages they hold. Always compiles; see ensureMessages. */
export async function compileMessages(): Promise<number> {
  const [{ loadProjectFromDirectory }, { compileProject }, { default: messageFormat }] = await Promise.all([
    import('@inlang/sdk'),
    import('@inlang/paraglide-js'),
    import('@inlang/plugin-message-format'),
  ]);
  const project = await loadProjectFromDirectory({ path: PROJECT, fs, providePlugins: [messageFormat as InlangPlugin] });
  try {
    const errors = await project.errors.get();
    if (errors.length) throw new Error(`The inlang project has errors:\n${errors.map((e) => `- ${e.message}`).join('\n')}`);
    const output = await compileProject({ project, compilerOptions: COMPILER_OPTIONS });
    const count = countMessages(output[INDEX]);
    // A plugin that failed to load compiles "successfully" with no messages at all.
    if (count === 0) throw new Error('No messages were compiled: check project.inlang/settings.json and messages/');
    const written = new Set<string>();
    for (const [file, content] of Object.entries(output)) {
      const target = join(OUTDIR, file);
      writeAtomically(target, content);
      written.add(target);
    }
    for (const file of listFiles(OUTDIR)) {
      if (!written.has(file) && !file.includes('.tmp-')) fs.rmSync(file, { force: true });
    }
    return count;
  } finally {
    await project.close();
  }
}

/** Everything that decides what compileMessages() writes: the catalogs, the project settings, the compiler and its options, these scripts. */
export function freshnessConfig(): FreshnessConfig {
  return {
    messagesDir: join(ROOT, 'messages'),
    files: {
      'project.inlang/settings.json': join(PROJECT, 'settings.json'),
      'src/build.ts': join(ROOT, 'src/build.ts'),
      'src/freshness.ts': join(ROOT, 'src/freshness.ts'),
    },
    versions: Object.fromEntries(FINGERPRINTED_PACKAGES.map((name) => [name, findInstalledVersion(name, ROOT)])),
    options: COMPILER_OPTIONS,
    outDir: OUTDIR,
  };
}

/** True for `--force` or ORQESTRIA_I18N_FORCE=1: compile even if the output looks fresh. */
export function forceRequested(argv: readonly string[], env: NodeJS.ProcessEnv): boolean {
  return argv.includes('--force') || /^(1|true|yes)$/i.test(env.ORQESTRIA_I18N_FORCE ?? '');
}

/**
 * Whether the compiler is there: the three packages that compile. TypeScript is not asked for, so an install that has the
 * compiler but lacks it fails loudly in the compile instead of quietly serving output that may be out of date.
 */
export function compilerInstalled(versions: Record<string, string | undefined>): boolean {
  return COMPILER_PACKAGES.every((name) => versions[name] !== undefined);
}

/**
 * Makes sure OUTDIR holds the current messages, compiling only if the catalogs, the project
 * settings, the compiler or these scripts changed since the last compile, or the output is
 * incomplete. Safe to call from several processes at once.
 */
export async function ensureMessages(options: { force?: boolean } = {}): Promise<EnsureResult> {
  const config = freshnessConfig();
  // A release install ships the compiled messages without the catalogs or the compiler: nothing to refresh.
  if (!compilerInstalled(config.versions) && fs.existsSync(join(OUTDIR, 'messages.js'))) {
    return { compiled: false, count: readStamp(OUTDIR)?.count ?? countCompiled() };
  }
  return ensureCompiled(config, compileMessages, { force: options.force || forceRequested([], process.env) });
}

function countCompiled(): number {
  const index = join(OUTDIR, INDEX);
  return fs.existsSync(index) ? countMessages(fs.readFileSync(index, 'utf8')) : 0;
}

if (import.meta.main) {
  try {
    const result = await ensureMessages({ force: forceRequested(process.argv, process.env) });
    if (!process.argv.includes('--silent')) {
      console.log(result.compiled ? `[i18n] compiled ${result.count} messages` : `[i18n] up to date (${result.count} messages)`);
    }
  } catch (error) {
    // A release install (npm ci --omit=dev) ships the compiled output without the compiler.
    const missingCompiler = (error as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND';
    if (missingCompiler && fs.existsSync(join(OUTDIR, 'messages.js'))) process.exit(0);
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
