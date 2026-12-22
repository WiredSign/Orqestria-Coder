/** Git configuration consumed later by the host must remain immutable to every agent. */
import { stat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { runProcess } from './process.ts';

const INCLUDE = '^include(if\\..+)?\\.path$';
const LIMIT = 512;
/** A checkout's file list grows with the project (and with generated files): a megabyte is under 20,000 names. */
const LISTING_BYTES = 64 * 1024 * 1024;

/**
 * Config origins and all include targets, including inactive conditions and missing files.
 * Only key names and include paths are read; other configuration values are never collected.
 * null means inspection failed, so the caller must refuse the agent launch.
 */
export async function gitConfigWritePaths(cwd: string, home: string): Promise<string[] | null> {
  const env = { ...process.env, HOME: home, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' };
  const paths = new Set<string>();
  const pendingFiles: string[] = [];
  const readFiles = new Set<string>();
  const scopes = [cwd]; const seenScopes = new Set<string>();
  const query = (at: string, args: string[], maxBytes = 1024 * 1024) => runProcess('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd: at, env, timeoutMs: 20_000, maxBytes });
  const add = (path: string) => {
    const absolute = resolve(path);
    if (!paths.has(absolute)) { paths.add(absolute); pendingFiles.push(absolute); }
    if (paths.size > LIMIT) throw new Error('git_config_limit');
  };
  const originPath = (origin: string, base: string) => {
    if (!origin.startsWith('file:')) {
      if (origin === 'command line:' || origin === 'standard input:') return null;
      throw new Error('git_config_origin');
    }
    const path = origin.slice(5);
    if (!path || /[\r\n]/.test(path)) throw new Error('git_config_origin');
    return resolve(base, path);
  };
  const pairs = (value: string) => {
    if (!value) return [];
    const fields = value.split('\0');
    if (fields.pop() !== '' || fields.length % 2 !== 0) throw new Error('git_config_records');
    const out: Array<[string, string]> = [];
    for (let i = 0; i < fields.length; i += 2) out.push([fields[i]!, fields[i + 1]!]);
    return out;
  };
  const includeTargets = (value: string, base: string) => {
    for (const [origin, record] of pairs(value)) {
      const separator = record.indexOf('\n');
      if (separator < 0 || !/^include(?:if\..+)?\.path$/is.test(record.slice(0, separator))) throw new Error('git_config_include');
      const target = record.slice(separator + 1);
      if (!target || target.length > 4096 || /[\r\n]/.test(target)) throw new Error('git_config_include');
      const source = originPath(origin, base);
      if (target.startsWith('~/')) add(resolve(home, target.slice(2)));
      else if (target.startsWith('~') || target.startsWith('%(')) throw new Error('git_config_include');
      else if (isAbsolute(target)) add(target);
      else if (source) add(resolve(dirname(source), target));
      else throw new Error('git_config_include');
    }
  };
  try {
    while (scopes.length > 0) {
      const scope = scopes.shift()!;
      const top = await query(scope, ['rev-parse', '--show-toplevel']);
      if (top.timedOut || top.truncated) return null;
      const base = top.exitCode === 0 ? top.stdout.replace(/\r?\n$/, '') : scope;
      const key = await realpath(base).catch(() => resolve(base));
      if (seenScopes.has(key)) continue;
      seenScopes.add(key); if (seenScopes.size > LIMIT) return null;
      const origins = await query(base, ['config', '--show-origin', '-z', '--name-only', '--list']);
      if (origins.exitCode !== 0 || origins.timedOut || origins.truncated) return null;
      for (const [origin] of pairs(origins.stdout)) { const path = originPath(origin, base); if (path) add(path); }
      const includes = await query(base, ['config', '--show-origin', '-z', '--get-regexp', INCLUDE]);
      if (![0, 1].includes(includes.exitCode ?? -1) || includes.timedOut || includes.truncated) return null;
      includeTargets(includes.stdout, base);
      if (top.exitCode !== 0) continue;
      const files = await query(base, ['ls-files', '--stage', '--others', '--exclude-standard', '--full-name', '-z'], LISTING_BYTES);
      if (files.exitCode !== 0 || files.timedOut || files.truncated) return null;
      for (const entry of files.stdout.split('\0').filter(Boolean)) {
        const nested = /^160000 [a-f0-9]+ [0-3]\t(.+)$/s.exec(entry)?.[1]
          ?? (!/^\d{6} /.test(entry) && entry.endsWith('/') ? entry.slice(0, -1) : undefined);
        if (!nested) continue;
        const child = resolve(base, nested); const rel = relative(base, child);
        if (!rel || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) return null;
        if (await stat(join(child, '.git')).catch(() => null)) scopes.push(child);
      }
    }
    while (pendingFiles.length > 0) {
      const path = pendingFiles.shift()!;
      if (readFiles.has(path)) continue;
      readFiles.add(path);
      let info;
      try { info = await stat(path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
      // A second hardlink could mutate the same config through an unprotected workspace name.
      if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) return null;
      const includes = await query(cwd, ['config', '--file', path, '--no-includes', '--show-origin', '-z', '--get-regexp', INCLUDE]);
      if (![0, 1].includes(includes.exitCode ?? -1) || includes.timedOut || includes.truncated) return null;
      includeTargets(includes.stdout, cwd);
    }
    return [...paths];
  } catch { return null; }
}
