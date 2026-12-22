/** Approved source only; project scripts execute in Docker build containers, never on the owner host. */
import { constants } from 'node:fs';
import { access, chmod, lstat, mkdir, mkdtemp, open, opendir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { runProcess, type RunOptions } from '@orqestria/providers';
import { m } from '@orqestria/i18n';
import { DomainError } from '../../errors.ts';
import type { ProjectAnalysis } from '../analysis/types.ts';
import type { Json } from '../types.ts';
import type { DoImageBuilder } from './types.ts';

interface Recipe { kind: 'static' | 'node' | 'dockerfile'; root: string; outputDir: string; build: string[] | null; start: string[] | null; nodeVersion: string; port: number; dockerfile: string | null }
interface LocalDocker { binary: string; host: string; pluginDir?: string }
interface Dependencies { run?: typeof runProcess; localDocker?: () => Promise<LocalDocker | null>; environment?: NodeJS.ProcessEnv }
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_SOURCE_BYTES = 128 * 1024 * 1024;
const MAX_FILES = 10_000;
const publicExtensions = new Set(['.html', '.htm', '.css', '.js', '.mjs', '.json', '.txt', '.xml', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.wasm', '.mp4', '.webm', '.mp3', '.ogg', '.wav', '.pdf', '.webmanifest']);
const sourceMetadata = /^(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|(?:tsconfig|jsconfig).*\.json|(?:readme|license|changelog)(?:\..*)?|.*\.config\.[cm]?js|server\.[cm]?js)$/i;
import { isPrivateSourcePart } from '../../sourceExclusions.ts';
const privateContents = /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|(?:^|\n|[{,])\s*["']?(?:AWS_SECRET_ACCESS_KEY|DO_TOKEN|DIGITALOCEAN_ACCESS_TOKEN|ORQESTRIA_(?:OWNER_)?TOKEN|SSH_PRIVATE_KEY|DATABASE_URL)["']?\s*[:=]/;
const unsafe = () => new DomainError('validation_error', m.srv_do_source_unsafe());
const failed = () => new DomainError('validation_error', m.srv_do_build_failed());
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function pathSafe(value: unknown, dot = false): value is string {
  return typeof value === 'string' && ((dot && value === '.') || (value.length > 0 && value.length <= 1024 && !value.startsWith('/') && !/[\\\x00-\x1f\x7f]/u.test(value)
    && value.split('/').every(part => !!part && part !== '.' && part !== '..' && Buffer.byteLength(part) <= 255 && !isPrivateSourcePart(part))));
}
function npmScript(value: unknown): value is string[] { return Array.isArray(value) && value.length === 3 && value[0] === 'npm' && value[1] === 'run' && /^[A-Za-z0-9:_-]{1,80}$/.test(String(value[2])); }
function nodeStart(value: unknown): value is string[] {
  return npmScript(value) || (Array.isArray(value) && value.length === 2 && ((value[0] === 'npm' && value[1] === 'start') || (value[0] === 'node' && pathSafe(value[1]) && /\.[cm]?js$/.test(value[1]))));
}
function nodeVersion(value: string | null): string | null {
  if (value === null || value === '' || value === '*' || value === 'lts/*') return '24';
  const version = /^(?:v|\^|~|>=\s*)?(22|24|26)(?:\.\d+|\.x){0,2}$/.exec(value.trim());
  return version?.[1] ?? null;
}
export function validDoBuildRecipe(value: unknown): value is Record<string, Json> {
  if (!object(value) || Object.keys(value).sort().join(',') !== 'build,dockerfile,kind,nodeVersion,outputDir,port,root,start'
    || !['static', 'node', 'dockerfile'].includes(String(value.kind)) || !pathSafe(value.root, true) || !pathSafe(value.outputDir, true)
    || typeof value.nodeVersion !== 'string' || !['22', '24', '26'].includes(value.nodeVersion) || !Number.isInteger(value.port) || Number(value.port) < 1 || Number(value.port) > 65535) return false;
  if (value.kind === 'dockerfile') return pathSafe(value.dockerfile) && value.build === null && value.start === null;
  if (value.dockerfile !== null || (value.build !== null && !npmScript(value.build))) return false;
  return value.kind === 'static' ? value.start === null && (value.build === null || value.outputDir !== '.') : nodeStart(value.start);
}
export function doBuildRecipe(analysis: ProjectAnalysis): Record<string, Json> | null {
  const root = analysis.root.value ?? '.';
  if (!pathSafe(root, true)) return null;
  const version = nodeVersion(analysis.runtimeVersion.value);
  const dockerfile = analysis.existingConfig.find(path => posix.dirname(path) === root && /^Dockerfile(?:\.[A-Za-z0-9_.-]+)?$/.test(posix.basename(path)));
  const base: Recipe = { kind: 'static', root, outputDir: analysis.outputDir.value ?? '.', build: null, start: null, nodeVersion: version ?? '24', port: analysis.port.value ?? 8080, dockerfile: null };
  // Static App Platform extraction needs a known directory. Generate it rather than guessing a custom image layout.
  if (analysis.runtime.value !== 'static' && dockerfile) {
    const recipe = { ...base, kind: 'dockerfile', dockerfile: posix.basename(dockerfile) };
    return validDoBuildRecipe(recipe) ? recipe as Record<string, Json> : null;
  }
  if (analysis.runtime.value !== 'static' && analysis.runtime.value !== 'node') return null;
  const build = analysis.build.value?.length ? analysis.build.value : null;
  if (build !== null && (analysis.packageManager.value !== 'npm' || !npmScript(build) || version === null)) return null;
  if (analysis.runtime.value === 'node' && (analysis.packageManager.value !== 'npm' || version === null || !nodeStart(analysis.start.value))) return null;
  const recipe = { ...base, kind: analysis.runtime.value, build, start: analysis.runtime.value === 'node' ? analysis.start.value : null };
  return validDoBuildRecipe(recipe) ? recipe as Record<string, Json> : null;
}
function assertActive(signal: AbortSignal): void { if (signal.aborted) throw failed(); }
function validTag(value: string): boolean {
  return value.length <= 512 && /^registry\.digitalocean\.com\/[a-z0-9][a-z0-9-]{0,62}\/[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(value)
    && value.slice(0, value.lastIndexOf(':')).split('/').every(part => part !== '.' && part !== '..' && part !== '');
}
function cleanConfig(value: unknown): { auths: { 'registry.digitalocean.com': { auth: string } } } {
  if (!object(value) || Object.keys(value).join(',') !== 'auths' || !object(value.auths) || Object.keys(value.auths).join(',') !== 'registry.digitalocean.com') throw unsafe();
  const entry = value.auths['registry.digitalocean.com'];
  if (!object(entry) || Object.keys(entry).join(',') !== 'auth' || typeof entry.auth !== 'string' || entry.auth.length > 64 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(entry.auth)) throw unsafe();
  const bytes = Buffer.from(entry.auth, 'base64'); const decoded = bytes.toString('utf8');
  if (bytes.toString('base64').replace(/=+$/, '') !== entry.auth.replace(/=+$/, '') || !/^[^:\r\n\0]+:[^\r\n\0]+$/.test(decoded)) throw unsafe();
  return { auths: { 'registry.digitalocean.com': { auth: entry.auth } } };
}
function contained(root: string, path: string): boolean { const tail = relative(root, path); return tail === '' || (!isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep)); }
async function checkedRoot(source: string, recipe: Recipe): Promise<string> {
  const sourcePath = resolve(source); const info = await lstat(sourcePath); if (!info.isDirectory() || info.isSymbolicLink()) throw unsafe();
  const base = await realpath(sourcePath); let path = base;
  for (const part of recipe.root === '.' ? [] : recipe.root.split('/')) {
    path = join(path, part); const info = await lstat(path); if (!info.isDirectory() || info.isSymbolicLink()) throw unsafe();
  }
  if (!contained(base, path)) throw unsafe(); return path;
}
async function copySource(source: string, destination: string, signal: AbortSignal, publicOnly: boolean): Promise<void> {
  let count = 0; let bytes = 0; let entries = 0;
  const visit = async (sourceDir: string, destinationDir: string, depth: number): Promise<void> => {
    if (depth > 40) throw unsafe();
    for await (const entry of await opendir(sourceDir)) {
      assertActive(signal); if (++entries > 20_000) throw unsafe();
      if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) throw unsafe();
      if (isPrivateSourcePart(entry.name)) continue;
      if (!pathSafe(entry.name)) throw unsafe();
      if (publicOnly && (entry.name.startsWith('.') || (entry.isFile() && (!publicExtensions.has(extname(entry.name).toLowerCase()) || sourceMetadata.test(entry.name))))) continue;
      const from = join(sourceDir, entry.name); const to = join(destinationDir, entry.name);
      const info = await lstat(from); if (info.isSymbolicLink()) throw unsafe();
      if (info.isDirectory()) { await mkdir(to, { mode: 0o700 }); await visit(from, to, depth + 1); continue; }
      if (!info.isFile() || info.nlink !== 1 || info.size > MAX_FILE_BYTES || ++count > MAX_FILES) throw unsafe();
      const handle = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let contents: Buffer;
      try {
        const opened = await handle.stat(); if (!opened.isFile() || opened.nlink !== 1 || opened.size > MAX_FILE_BYTES) throw unsafe();
        const chunks: Buffer[] = []; let size = 0;
        for (;;) {
          assertActive(signal); const chunk = Buffer.alloc(Math.min(64 * 1024, MAX_FILE_BYTES - size + 1));
          const read = await handle.read(chunk, 0, chunk.length, size); if (!read.bytesRead) break;
          size += read.bytesRead; if (size > MAX_FILE_BYTES) throw unsafe(); chunks.push(chunk.subarray(0, read.bytesRead));
        }
        contents = Buffer.concat(chunks, size);
      } finally { await handle.close(); }
      bytes += contents.length; if (bytes > MAX_SOURCE_BYTES || privateContents.test(contents.toString('utf8'))) throw unsafe();
      await writeFile(to, contents, { mode: info.mode & 0o111 ? 0o755 : 0o644, flag: 'wx' });
    }
  };
  await visit(source, destination, 0);
}
function dockerfile(recipe: Recipe): string {
  const lines: string[] = [];
  if (recipe.kind === 'node' || recipe.build) {
    lines.push(`FROM node:${recipe.nodeVersion}-bookworm-slim AS application`, 'WORKDIR /app', 'COPY . .', 'RUN ["npm","ci","--no-audit","--no-fund"]');
    if (recipe.build) lines.push(`RUN ${JSON.stringify(recipe.build)}`);
  }
  if (recipe.kind === 'static') {
    lines.push('FROM nginx:stable-alpine');
    if (recipe.build) lines.push(`COPY --from=application ${JSON.stringify(['/app/' + recipe.outputDir, '/usr/share/nginx/html'])}`);
    else lines.push(`COPY ${JSON.stringify([recipe.outputDir === '.' ? '.' : recipe.outputDir + '/', '/usr/share/nginx/html/'])}`);
  } else {
    lines.push('ENV NODE_ENV=production', `ENV PORT=${recipe.port}`, 'ENV HOST=0.0.0.0', `EXPOSE ${recipe.port}`, `CMD ${JSON.stringify(recipe.start)}`);
  }
  return lines.join('\n') + '\n';
}
async function checkPackage(context: string, recipe: Recipe): Promise<void> {
  if (recipe.kind === 'dockerfile') { if (!(await lstat(join(context, recipe.dockerfile!))).isFile()) throw unsafe(); return; }
  if (recipe.kind === 'node' || recipe.build) {
    const lock = await Promise.all(['package-lock.json', 'npm-shrinkwrap.json'].map(name => lstat(join(context, name)).then(info => info.isFile(), () => false)));
    if (!lock.some(Boolean)) throw unsafe();
    let pkg: unknown; try { pkg = JSON.parse(await readFile(join(context, 'package.json'), 'utf8')); } catch { throw unsafe(); }
    if (!object(pkg)) throw unsafe(); const scripts = object(pkg.scripts) ? pkg.scripts : {};
    for (const command of [recipe.build, recipe.start]) {
      if (!command || command[0] !== 'npm') continue;
      const script = command[1] === 'start' ? 'start' : command[2]!;
      if (typeof scripts[script] !== 'string' || !scripts[script]) throw unsafe();
    }
    if (recipe.start?.[0] === 'node' && !recipe.build && !(await lstat(join(context, recipe.start[1]!))).isFile()) throw unsafe();
  } else if (!(await lstat(join(context, recipe.outputDir, 'index.html'))).isFile()) throw unsafe();
}
async function findLocalDocker(): Promise<LocalDocker | null> {
  const candidates = process.platform === 'win32' ? ['C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe']
    : ['/usr/local/bin/docker', '/opt/homebrew/bin/docker', '/usr/bin/docker', '/Applications/Docker.app/Contents/Resources/bin/docker'];
  let binary: string | undefined;
  for (const candidate of candidates) if (await access(candidate, constants.X_OK).then(() => true, () => false)) { binary = await realpath(candidate); break; }
  if (!binary) return null;
  // Only known installation paths; never load ~/.docker/config.json or user-installed plugins.
  const plugins = process.platform === 'win32' ? ['C:\\Program Files\\Docker\\Docker\\resources\\cli-plugins\\docker-buildx.exe']
    : ['/Applications/Docker.app/Contents/Resources/cli-plugins/docker-buildx', '/opt/homebrew/lib/docker/cli-plugins/docker-buildx', '/usr/local/lib/docker/cli-plugins/docker-buildx', '/usr/local/libexec/docker/cli-plugins/docker-buildx', '/usr/lib/docker/cli-plugins/docker-buildx', '/usr/libexec/docker/cli-plugins/docker-buildx'];
  let pluginDir: string | undefined;
  for (const candidate of plugins) {
    try { await access(candidate, constants.X_OK); const plugin = await realpath(candidate); if ((await lstat(plugin)).isFile()) { pluginDir = dirname(plugin); break; } } catch { /* Try the next fixed installation path. */ }
  }
  if (process.platform === 'win32') return { binary, host: 'npipe:////./pipe/docker_engine', pluginDir };
  if (!['darwin', 'linux'].includes(process.platform)) return null;
  const sockets = [join(homedir(), '.docker', 'run', 'docker.sock'), '/var/run/docker.sock', ...(process.platform === 'linux' && process.getuid ? [`/run/user/${process.getuid()}/docker.sock`] : [])];
  for (const socket of sockets) {
    try { const path = await realpath(socket); if ((await lstat(path)).isSocket()) return { binary, host: `unix://${path}`, pluginDir }; } catch { /* This fixed local daemon is unavailable. */ }
  }
  return null;
}

export class NativeDoImageBuilder implements DoImageBuilder {
  private readonly run: typeof runProcess;
  private readonly localDocker: () => Promise<LocalDocker | null>;
  private readonly environment: NodeJS.ProcessEnv;
  constructor(options: Dependencies = {}) { this.run = options.run ?? runProcess; this.localDocker = options.localDocker ?? findLocalDocker; this.environment = options.environment ?? process.env; }
  private env(home: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, DOCKER_BUILDKIT: '1', DOCKER_CONFIG: join(home, 'docker') };
    for (const name of ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SystemRoot', 'WINDIR']) if (this.environment[name] !== undefined) env[name] = this.environment[name];
    return env;
  }
  private async command(docker: LocalDocker, root: string, config: Record<string, unknown>, args: string[], options: Omit<RunOptions, 'cwd' | 'env'>): Promise<string> {
    const configDir = join(root, 'docker'); await mkdir(configDir, { mode: 0o700 }); await chmod(configDir, 0o700);
    const generatedConfig = args[0] === 'build' && docker.pluginDir ? { ...config, cliPluginsExtraDirs: [docker.pluginDir] } : config;
    await writeFile(join(configDir, 'config.json'), JSON.stringify(generatedConfig), { mode: 0o600, flag: 'wx' });
    const response = await this.run(docker.binary, ['--config', configDir, '--host', docker.host, ...args], { ...options, cwd: root, env: this.env(root), maxBytes: 32_000, cleanupGroupOnExit: true });
    if (response.exitCode !== 0 || response.cancelled || response.timedOut) throw failed(); return response.stdout;
  }
  async available(): Promise<boolean> {
    let root: string | undefined;
    try {
      const docker = await this.localDocker(); if (!docker) return false;
      root = await mkdtemp(join(tmpdir(), 'orq-docker-check-'));
      const result = await this.command(docker, root, { auths: {} }, ['version', '--format', '{{.Server.Os}}/{{.Server.Arch}}'], { timeoutMs: 10_000 });
      return /^linux\/(?:amd64|arm64)\s*$/.test(result);
    } catch { return false; } finally { if (root) await rm(root, { recursive: true, force: true }); }
  }
  async build(input: Parameters<DoImageBuilder['build']>[0]): Promise<{ imageId: string }> {
    assertActive(input.signal); if (!validDoBuildRecipe(input.recipe) || !validTag(input.tag)) throw unsafe();
    const recipe = input.recipe as unknown as Recipe; const source = await checkedRoot(input.source, recipe);
    const work = await realpath(input.workDir); if (contained(source, work)) throw unsafe();
    const docker = await this.localDocker(); if (!docker) throw failed();
    const root = await mkdtemp(join(work, 'do-build-'));
    try {
      const context = join(root, 'context'); await mkdir(context, { mode: 0o700 }); await copySource(source, context, input.signal, recipe.kind === 'static' && !recipe.build); await checkPackage(context, recipe); assertActive(input.signal);
      const file = recipe.kind === 'dockerfile' ? join(context, recipe.dockerfile!) : join(root, 'recipe.Dockerfile');
      if (recipe.kind !== 'dockerfile') await writeFile(file, dockerfile(recipe), { mode: 0o600, flag: 'wx' });
      const iid = join(root, 'image.id');
      await this.command(docker, root, { auths: {} }, ['build', '--platform', 'linux/amd64', '--pull', '--network', 'default', '--progress', 'plain', '--iidfile', iid, '--tag', input.tag, '--file', file, context],
        { timeoutMs: 20 * 60_000, signal: input.signal, onSpawn: input.recordProcess });
      assertActive(input.signal); const info = await lstat(iid); if (!info.isFile() || info.isSymbolicLink() || info.size > 256) throw failed();
      const imageId = (await readFile(iid, 'utf8')).trim(); if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) throw failed(); return { imageId };
    } catch (failure) { if (failure instanceof DomainError) throw failure; throw failed(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
  async push(input: Parameters<DoImageBuilder['push']>[0]): Promise<void> {
    assertActive(input.signal); if (!validTag(input.tag) || !/^sha256:[a-f0-9]{64}$/.test(input.imageId)) throw unsafe(); const config = cleanConfig(input.dockerConfig);
    const docker = await this.localDocker(); if (!docker) throw failed();
    const root = await mkdtemp(join(await realpath(input.workDir), 'do-push-'));
    try {
      const inspection = join(root, 'inspect'); await mkdir(inspection, { mode: 0o700 });
      const imageId = await this.command(docker, inspection, { auths: {} }, ['image', 'inspect', '--format', '{{.Id}}', input.tag],
        { timeoutMs: 10_000, signal: input.signal, onSpawn: input.recordProcess });
      assertActive(input.signal); if (imageId.trim() !== input.imageId) throw failed();
      // Credentials only exist after the tag is confirmed to reference the approved image.
      const upload = join(root, 'upload'); await mkdir(upload, { mode: 0o700 });
      await this.command(docker, upload, config, ['push', input.tag], { timeoutMs: 20 * 60_000, signal: input.signal, onSpawn: input.recordProcess }); assertActive(input.signal);
    } catch (failure) { if (failure instanceof DomainError) throw failure; throw failed(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}
