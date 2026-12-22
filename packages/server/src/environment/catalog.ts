/**
 * The tools Orqestria knows how to probe, by their neutral name: which programs belong to the
 * tool, how a program says its version, and how PHP lists its extensions. Any other name is simply
 * a program of that name, found by name, without a version. No source or provider is named here.
 */
import { satisfies, type ToolRequirement } from './requirements.ts';
import type { ToolFound } from './source.ts';

export interface ToolEntry {
  /** The first is the one probed; the others come with it (npm with node). */
  binaries: string[];
  version?: { args: string[]; pattern: RegExp };
  extensions?: { args: string[] };
}

export const TOOL_CATALOG: Record<string, ToolEntry> = {
  node: { binaries: ['node', 'npm', 'npx', 'corepack'], version: { args: ['--version'], pattern: /v?(\d+\.\d+\.\d+)/ } },
  php: { binaries: ['php'], version: { args: ['-v'], pattern: /PHP (\d+\.\d+\.\d+)/ }, extensions: { args: ['-m'] } },
  composer: { binaries: ['composer'], version: { args: ['--version', '--no-ansi'], pattern: /Composer (?:version )?(\d+\.\d+\.\d+)/ } },
  python: { binaries: ['python3', 'pip3'], version: { args: ['--version'], pattern: /Python (\d+\.\d+\.\d+)/ } },
  valkey: { binaries: ['valkey-server', 'valkey-cli'], version: { args: ['--version'], pattern: /v=(\d+\.\d+\.\d+)/ } },
  redis: { binaries: ['redis-server', 'redis-cli'], version: { args: ['--version'], pattern: /v=(\d+\.\d+\.\d+)/ } },
  git: { binaries: ['git'], version: { args: ['--version'], pattern: /git version (\d+\.\d+(?:\.\d+)?)/ } },
};

export function entryOf(name: string): ToolEntry {
  return TOOL_CATALOG[name] ?? { binaries: [name] };
}

export type ProbeRun = (binary: string, args: string[], timeoutMs: number) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>;

/**
 * Whether the program at `primary` satisfies `need`, by real probes: its version, then its
 * extensions. `locate` finds the tool's other programs (npm beside node). Any source uses this.
 */
export async function probeTool(need: ToolRequirement, source: string, primary: string, run: ProbeRun, locate: (binary: string) => string | null): Promise<ToolFound> {
  const entry = entryOf(need.name);
  let version: string | null = null;
  if (entry.version) {
    const answer = await run(primary, entry.version.args, 10_000);
    version = answer.exitCode === 0 ? (entry.version.pattern.exec(`${answer.stdout}\n${answer.stderr}`)?.[1] ?? null) : null;
    if (!version) return { miss: 'not_found' };
  }
  if (need.version && (!version || !satisfies(version, need.version))) return { miss: 'version' };
  if (need.extensions?.length) {
    if (!entry.extensions) return { miss: 'extension' };
    const listed = await run(primary, entry.extensions.args, 10_000);
    const have = extensionsIn(listed.stdout);
    if (listed.exitCode !== 0 || !need.extensions.every((extension) => have.has(extension.toLowerCase()))) return { miss: 'extension' };
  }
  const [first, ...companions] = entry.binaries;
  const binaries: Record<string, string> = { [first!]: primary };
  for (const companion of companions) {
    const path = locate(companion);
    if (path) binaries[companion] = path;
  }
  return { name: need.name, source, version, binaries };
}

/** The programs in a tool's output of extensions (`php -m`), lower-cased, without its section headers. */
export function extensionsIn(output: string): Set<string> {
  return new Set(output.split('\n').map((line) => line.trim().toLowerCase()).filter((line) => line && !line.startsWith('[')));
}
