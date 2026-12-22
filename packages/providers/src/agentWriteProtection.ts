/** Files later consumed by trusted Antigravity probes must not be planted by an agent. */
import { realpath } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

export interface AgentWriteProtection {
  /** Subpaths protect an existing directory or file, and a file not created yet. */
  paths: string[];
  /** Ancestors remain usable but cannot be renamed/replaced to defeat a path rule. */
  ancestors: string[];
}

async function canonical(path: string): Promise<string> {
  try { return await realpath(path); }
  catch {
    const parent = dirname(path);
    return parent === path ? path : join(await canonical(parent), basename(path));
  }
}

/** Include missing PATH candidates: planting an earlier executable must not shadow the real one. */
function programPaths(program: string, path: string, cwd: string): string[] {
  if (isAbsolute(program)) return [program];
  if (program.includes('/')) return [resolve(cwd, program)];
  return path.split(delimiter).filter(Boolean).map((dir) => resolve(cwd, dir, program));
}

/**
 * Apply for every provider, including before SSH is enabled: another provider must not poison a
 * later host `agy models`. Only config and executable paths are protected; the native OAuth file
 * and session/cache folders stay writable. Source and release modules are supplied by the host.
 */
export async function agentWriteProtection(input: {
  home: string; cwd: string; path: string; binary: string; protectedPaths?: string[]; protectConfig?: boolean;
}): Promise<AgentWriteProtection> {
  const paths = new Set<string>();
  const candidates = [
    ...(input.protectConfig === false ? [] : [join(input.home, '.gemini', 'config'),
      join(input.home, '.gemini', 'antigravity-cli', 'settings.json')]),
    process.execPath,
    ...programPaths('agy', input.path, input.cwd),
    ...programPaths(input.binary, input.path, input.cwd),
    ...(input.protectedPaths ?? []),
  ];
  for (const candidate of candidates) {
    const path = resolve(candidate);
    paths.add(path);
    paths.add(await canonical(path));
  }
  const ancestors = new Set<string>();
  for (const path of paths) {
    for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) ancestors.add(parent);
  }
  return { paths: [...paths].sort(), ancestors: [...ancestors].sort() };
}

/** Write-denials only: reads and native authentication refresh retain their normal boundaries. */
export function macAgentWriteProtectionRules(protection: AgentWriteProtection): string[] {
  return [
    ...protection.paths.map((path) => `(deny file-write* (subpath ${JSON.stringify(path)}))`),
    ...protection.ancestors.map((path) => `(deny file-write-unlink (literal ${JSON.stringify(path)}))`),
  ];
}
