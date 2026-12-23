/**
 * build.ts wires the freshness check to the real catalogs, the real compiler and the real output.
 * The decisions themselves are covered in freshness.test.ts; here: the right inputs are
 * fingerprinted, --force and the environment switch work, and the command line behaves.
 * The command-line tests run the real compiler, so they take a few seconds each.
 */
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OUTDIR, compilerInstalled, forceRequested, freshnessConfig } from '../src/build.ts';
import { readStamp, stampPath } from '../src/freshness.ts';

const ROOT = join(import.meta.dirname, '..');
const BUILD = join(ROOT, 'src', 'build.ts');
const ARGS = ['--disable-warning=ExperimentalWarning', BUILD];
const env = () => ({ ...process.env, ORQESTRIA_I18N_FORCE: '' });

const cli = (args: string[] = []) => spawnSync(process.execPath, [...ARGS, ...args], { encoding: 'utf8', env: env() });

function cliAsync(args: string[] = []): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...ARGS, ...args], { env: env() });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('what the fingerprint covers', () => {
  const config = freshnessConfig();
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { devDependencies: Record<string, string> };

  it('is the catalogs, the project settings, both build scripts and the output folder', () => {
    expect(config.outDir).toBe(OUTDIR);
    expect(config.messagesDir).toBe(join(ROOT, 'messages'));
    expect(Object.keys(config.files).sort()).toEqual(['project.inlang/settings.json', 'src/build.ts', 'src/freshness.ts']);
    for (const file of Object.values(config.files)) expect(existsSync(file), file).toBe(true);
  });

  it('is the installed compiler, the message-format plugin, the SDK and TypeScript (which emits the .d.ts files)', () => {
    expect(Object.keys(config.versions).sort()).toEqual(['@inlang/paraglide-js', '@inlang/plugin-message-format', '@inlang/sdk', 'typescript']);
    for (const version of Object.values(config.versions)) expect(version).toMatch(/^\d+\.\d+\.\d+/);
    expect(config.versions['@inlang/paraglide-js']).toBe(pkg.devDependencies['@inlang/paraglide-js']);
    expect(config.versions['@inlang/plugin-message-format']).toBe(pkg.devDependencies['@inlang/plugin-message-format']);
  });

  it('is the compiler options the compile passes', () => {
    expect(config.options).toMatchObject({ strategy: ['custom-saved', 'preferredLanguage', 'baseLocale'], emitTsDeclarations: true });
  });
});

describe('compilerInstalled', () => {
  const three = { '@inlang/paraglide-js': '2.29.0', '@inlang/plugin-message-format': '4.5.4', '@inlang/sdk': '4.0.4' };

  it('asks for the compiler, the plugin and the SDK, and not for TypeScript', () => {
    expect(compilerInstalled({ ...three, typescript: '7.0.2' })).toBe(true);
    expect(compilerInstalled({ ...three, typescript: undefined })).toBe(true);
    expect(compilerInstalled({})).toBe(false);
    for (const name of Object.keys(three)) expect(compilerInstalled({ ...three, [name]: undefined }), name).toBe(false);
  });

  it('is true here', () => {
    expect(compilerInstalled(freshnessConfig().versions)).toBe(true);
  });
});

describe('forceRequested', () => {
  it('is the --force flag or ORQESTRIA_I18N_FORCE', () => {
    expect(forceRequested(['--force'], {})).toBe(true);
    expect(forceRequested(['--silent', '--force'], {})).toBe(true);
    expect(forceRequested([], { ORQESTRIA_I18N_FORCE: '1' })).toBe(true);
    expect(forceRequested([], { ORQESTRIA_I18N_FORCE: 'true' })).toBe(true);
    expect(forceRequested(['--silent'], {})).toBe(false);
    expect(forceRequested([], {})).toBe(false);
    for (const off of ['', '0', 'false', 'no']) expect(forceRequested([], { ORQESTRIA_I18N_FORCE: off }), off).toBe(false);
  });
});

describe('a release install', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('ships the compiled messages without the catalogs or the compiler, and the compile step leaves them alone', () => {
    const root = mkdtempSync(join(tmpdir(), 'orq-i18n-release-'));
    roots.push(root);
    mkdirSync(join(root, 'src', 'paraglide', 'messages'), { recursive: true });
    for (const file of ['build.ts', 'freshness.ts']) copyFileSync(join(ROOT, 'src', file), join(root, 'src', file));
    for (const file of ['messages.js', 'messages/en.js', 'messages/hu.js', 'messages/de.js']) writeFileSync(join(root, 'src', 'paraglide', file), '// compiled');
    writeFileSync(join(root, 'src', 'paraglide', 'messages', '_index.js'), 'export const common_save = () => 1;\nexport const common_close = () => 2;\n');
    const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'src', 'build.ts')], { encoding: 'utf8', env: env() });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toMatch(/^\[i18n\] up to date \(2 messages\)\r?\n$/);
    // No record, no lock: the folder may be read-only.
    expect(readdirSync(join(root, 'src')).sort()).toEqual(['build.ts', 'freshness.ts', 'paraglide']);
  });
});

describe('the command line', () => {
  it('says so when nothing changed, compiles on --force and keeps quiet with --silent', () => {
    expect(cli().status).toBe(0);
    const again = cli();
    expect(again.status).toBe(0);
    expect(again.stdout).toMatch(/^\[i18n\] up to date \(\d+ messages\)\r?\n$/);
    expect(cli(['--silent']).stdout).toBe('');
    const forced = cli(['--force']);
    expect(forced.status).toBe(0);
    expect(forced.stdout).toMatch(/^\[i18n\] compiled \d+ messages\r?\n$/);
    expect(cli().stdout).toMatch(/up to date/);
  }, 180_000);

  it('writes one file per language, so a page in development does not ask for every message on its own', () => {
    expect(cli().status).toBe(0);
    const { locales } = JSON.parse(readFileSync(join(ROOT, 'project.inlang', 'settings.json'), 'utf8')) as { locales: string[] };
    expect(readdirSync(join(OUTDIR, 'messages')).filter((file) => file.endsWith('.js')).sort()).toEqual(['_index.js', ...locales.map((locale) => `${locale}.js`)].sort());
    // The count is of messages, not of files.
    expect(readStamp(OUTDIR)?.count).toBeGreaterThan(1000);
  }, 180_000);

  it('compiles once when two runs start together, and leaves complete, fresh output', async () => {
    rmSync(stampPath(OUTDIR), { force: true });
    const runs = await Promise.all([cliAsync(), cliAsync()]);
    expect(runs.map((run) => run.code), runs.map((run) => run.stderr).join()).toEqual([0, 0]);
    const said = runs.map((run) => run.stdout.trim());
    expect(said.filter((line) => /^\[i18n\] compiled \d+ messages$/.test(line))).toHaveLength(1);
    expect(said.filter((line) => /^\[i18n\] up to date \(\d+ messages\)$/.test(line))).toHaveLength(1);
    expect(readStamp(OUTDIR)).toBeDefined();
    expect(existsSync(`${OUTDIR}.lock`)).toBe(false);
    expect(existsSync(join(OUTDIR, 'messages.js'))).toBe(true);
    expect(cli().stdout).toMatch(/up to date/);
  }, 180_000);
});
