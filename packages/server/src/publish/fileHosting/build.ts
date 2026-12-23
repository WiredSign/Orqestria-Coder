/** Frozen static output from the approved source export. Project code never runs beside host credentials. */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, relative, sep, dirname, extname } from 'node:path';
import { m } from '@orqestria/i18n';
import { isolateAgentCommand, isolatedAgentEnvironment, runProcess } from '@orqestria/providers';
import { DomainError } from '../../errors.ts';
import { runtimeCodePaths } from '../../layout.ts';

export interface FileBuildRecipe { root: string; outputDir: string; command: string[] | null; packageManager: 'npm' | null }
export interface StaticFile { path: string; content: string; sha256: string; bytes: number }
export const MAX_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_SITE_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 10_000;
const denied = /^(?:\.env(?:\..*)?|\.git|\.ssh|\.aws|node_modules|vendor|\.npmrc|\.yarnrc.*|id_(?:rsa|ed25519|ecdsa).*|.*\.(?:pem|key|p12|pfx|sqlite3?|db)|(?:credentials|secrets)(?:\..*)?)$/i;
const publicExtensions = new Set(['.html','.htm','.css','.js','.mjs','.json','.txt','.xml','.svg','.png','.jpg','.jpeg','.gif','.webp','.avif','.ico','.woff','.woff2','.ttf','.otf','.eot','.wasm','.mp4','.webm','.mp3','.ogg','.wav','.pdf','.webmanifest']);
const unsafe = () => new DomainError('validation_error', m.srv_files_source_unsafe());
const failed = () => new DomainError('validation_error', m.srv_files_build_failed());
export const fileHash = (contents: Buffer | string): string => createHash('sha256').update(contents).digest('hex');
export function safeFilePath(path: string): boolean {
  return path.length > 0 && path.length <= 512 && !path.startsWith('/') && !/[\\\x00-\x1f\x7f]/.test(path)
    && path.split('/').every(part => !!part && part !== '.' && part !== '..' && !denied.test(part));
}
function childPath(base: string, path: string): string {
  if (path !== '.' && !safeFilePath(path)) throw unsafe();
  const result = resolve(base, path); if (result !== base && !result.startsWith(base + sep)) throw unsafe(); return result;
}
async function checkedDirectory(base: string, path: string): Promise<string> {
  const result = childPath(base, path); let cursor = base;
  if (!(await lstat(cursor)).isDirectory() || (await lstat(cursor)).isSymbolicLink()) throw unsafe();
  for (const part of relative(base, result).split(sep).filter(Boolean)) {
    cursor = join(cursor, part); const stat = await lstat(cursor); if (!stat.isDirectory() || stat.isSymbolicLink()) throw unsafe();
  }
  return result;
}
async function collect(root: string, publicOnly: boolean): Promise<StaticFile[]> {
  const files: StaticFile[] = []; let bytes = 0;
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) throw unsafe();
      if (denied.test(entry.name)) continue;
      const path = join(dir, entry.name); const name = relative(root, path).split(sep).join('/');
      if (!safeFilePath(name)) throw unsafe();
      if (entry.isDirectory()) { if (!publicOnly || !entry.name.startsWith('.')) await walk(path); continue; }
      if (publicOnly && (entry.name.startsWith('.') || !publicExtensions.has(extname(entry.name).toLowerCase()) || /^(?:package(?:-lock)?\.json|tsconfig.*\.json)$/i.test(entry.name))) continue;
      const stat = await lstat(path); if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES || files.length >= MAX_FILES) throw unsafe();
      // Do not follow a file replaced by a link between enumeration and opening it.
      const handle = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let data: Buffer;
      try {
        const opened = await handle.stat(); if (!opened.isFile() || opened.nlink !== 1 || opened.size > MAX_FILE_BYTES) throw unsafe();
        const chunks: Buffer[] = []; let count = 0;
        for (;;) {
          const buffer = Buffer.alloc(Math.min(64 * 1024,MAX_FILE_BYTES - count + 1));
          const result = await handle.read(buffer,0,buffer.length,count); if (!result.bytesRead) break;
          count += result.bytesRead; if(count > MAX_FILE_BYTES) throw unsafe(); chunks.push(buffer.subarray(0,result.bytesRead));
        }
        data = Buffer.concat(chunks,count);
      }
      finally { await handle.close(); }
      bytes += data.length; if (bytes > MAX_SITE_BYTES || data.length > MAX_FILE_BYTES) throw unsafe();
      if (publicOnly && /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|(?:^|\n)(?:AWS_SECRET_ACCESS_KEY|ORQESTRIA_OWNER_TOKEN|DATABASE_URL)\s*=/.test(data.toString('utf8'))) throw unsafe();
      files.push({ path: name, content: data.toString('base64'), sha256: fileHash(data), bytes: data.length });
    }
  };
  await walk(root); return files.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
export function validBuildRecipe(recipe: FileBuildRecipe): boolean {
  if ((recipe.root !== '.' && !safeFilePath(recipe.root)) || (recipe.outputDir !== '.' && !safeFilePath(recipe.outputDir))) return false;
  return recipe.command === null || (recipe.packageManager === 'npm' && recipe.command.length === 3 && recipe.command[0] === 'npm'
    && recipe.command[1] === 'run' && /^[a-zA-Z0-9:_-]{1,80}$/.test(recipe.command[2] ?? '') && recipe.outputDir !== '.');
}
/** The person's sign-ins and registry settings under their home: a confined project command reads none of them. */
export const OWNER_CREDENTIAL_FILES = ['.npmrc','.netrc','.git-credentials','.gitconfig','.yarnrc','.yarnrc.yml','.codex/auth.json','.codex/config.toml',
  '.claude.json','.claude/.credentials.json','.gemini/oauth_creds.json','.gemini/settings.json','.gemini/antigravity-cli/settings.json',
  '.gemini/antigravity-cli/antigravity-oauth-token','.config/gh/hosts.yml','.docker/config.json','.kube/config'];
interface BuildInput { source: string; home: string; recipe: FileBuildRecipe; signal?: AbortSignal; onSpawn?: (pid: number) => void }
interface BuildDependencies { isolate?: typeof isolateAgentCommand; run?: typeof runProcess }
export async function buildStaticFiles(input: BuildInput, deps: BuildDependencies = {}): Promise<StaticFile[]> {
  if (!validBuildRecipe(input.recipe)) throw unsafe();
  const source = await checkedDirectory(resolve(input.source), input.recipe.root);
  if (!input.recipe.command) {
    const files = await collect(await checkedDirectory(source, input.recipe.outputDir), true);
    if (!files.some(file => file.path === 'index.html')) throw unsafe(); return files;
  }
  const sourceFiles = await collect(source, false);
  const lock = sourceFiles.find(file => file.path === 'package-lock.json' || file.path === 'npm-shrinkwrap.json');
  const manifest = sourceFiles.find(file => file.path === 'package.json');
  if (!lock || !manifest) throw failed();
  let pkg: { scripts?: Record<string, unknown> }; try { pkg = JSON.parse(Buffer.from(manifest.content, 'base64').toString()); } catch { throw failed(); }
  if (typeof pkg.scripts?.[input.recipe.command[2]!] !== 'string') throw failed();
  const parent = join(input.home, 'agent-work'); await mkdir(parent, { recursive: true, mode: 0o700 });
  const workspace = await mkdtemp(join(parent, 'file-build-'));
  let frozen: string | undefined;
  try {
    for (const file of sourceFiles) { const destination = join(workspace, file.path); await mkdir(dirname(destination), { recursive: true }); await writeFile(destination, Buffer.from(file.content, 'base64'), { mode: 0o600 }); }
    const commands = [['npm','ci','--ignore-scripts','--no-audit','--no-fund'], input.recipe.command];
    for (const [binary, ...args] of commands) {
      const owner = process.env.HOME ?? homedir();
      const command = await (deps.isolate ?? isolateAgentCommand)({ binary: binary!, args, cwd: workspace, runtimeHome: input.home,
        denyReadDirs: [join(input.home, 'secrets'), join(input.home, 'publish')],
        denyReadFiles: OWNER_CREDENTIAL_FILES.map(path => join(owner,path)),
        env: isolatedAgentEnvironment(process.env),
        protectedWritePaths: runtimeCodePaths(), allowedLoopbackPorts: [] });
      if (!command.ok) throw new DomainError('forbidden', m.srv_ssh_isolation_required());
      try {
        const env = { ...command.env, npm_config_cache: join(workspace, '.build-cache'), npm_config_userconfig: join(workspace, '.empty-npmrc') };
        const result = await (deps.run ?? runProcess)(command.binary, command.args, { cwd: workspace, env, signal: input.signal,
          timeoutMs: 10 * 60_000, maxBytes: 32_000, cleanupGroupOnExit: true, onSpawn: input.onSpawn });
        if (result.exitCode !== 0 || result.timedOut || result.cancelled) throw failed();
      } finally { await command.cleanup?.(); }
    }
    // Freeze outside the child process's writable/readable workspace before trusted output collection.
    const freezeParent = join(input.home,'publish','file-build-freeze'); await mkdir(freezeParent,{recursive:true,mode:0o700});
    frozen = join(freezeParent,workspace.split(sep).at(-1)!); await rename(workspace,frozen);
    const files = await collect(await checkedDirectory(frozen, input.recipe.outputDir), true);
    if (!files.some(file => file.path === 'index.html')) throw unsafe(); return files;
  } finally { await rm(workspace, { recursive: true, force: true }); if(frozen) await rm(frozen,{recursive:true,force:true}); }
}
