/**
 * The machine as a tool source: the person's own programs on the PATH and in the usual tool
 * folders, used when a real probe shows their version and extensions fit. It only runs those
 * probes; it never installs, copies or changes anything (spec section 6.0).
 */
import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { runProcess } from '@orqestria/providers';
import { entryOf, probeTool } from './catalog.ts';
import type { CommandResult } from './nixDarwin.ts';
import type { ToolRequirement } from './requirements.ts';
import type { Offer, ToolFound, ToolSource } from './source.ts';

/** Programs that, in /usr/bin on a Mac without the Command Line Tools, only open Apple's installer. */
const MAC_TOOL_STUBS = new Set(['git', 'python3', 'pip3', 'make', 'clang', 'clang++', 'cc', 'c++', 'gcc', 'g++', 'ld', 'swift']);

export interface HostSourceDeps {
  dirs: string[];
  run: (binary: string, args: string[], timeoutMs: number) => Promise<CommandResult>;
  platform: NodeJS.Platform;
  /** Where macOS keeps its stub programs. */
  systemDir: string;
  /** Whether the Command Line Tools are installed (`xcode-select -p`). */
  commandLineTools: () => Promise<boolean>;
}

const defaultRun: HostSourceDeps['run'] = async (binary, args, timeoutMs) => {
  try {
    const result = await runProcess(binary, args, { cwd: '/', timeoutMs });
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    return { exitCode: null, stdout: '', stderr: (error as Error).message };
  }
};

/**
 * The folders to look in: the PATH, then the usual tool folders, each once. Orqestria's own
 * environment folders and the app's bundled runtime are left out: they are not the person's tools.
 */
export function hostDirs(env: NodeJS.ProcessEnv = process.env, exclude: string[] = []): string[] {
  const home = env.HOME ?? homedir();
  const candidates = [...(env.PATH ?? '').split(delimiter), '/opt/homebrew/bin', '/usr/local/bin', join(home, '.local', 'bin')];
  const skip = [...exclude.map((dir) => resolve(dir)), ...(process.execPath.includes('.app/Contents/') ? [dirname(process.execPath)] : [])];
  const seen = new Set<string>();
  return candidates.filter((dir) => {
    // A relative entry (`.`, `bin`) would mean the runtime's own folder, not the person's tools.
    if (!dir || !isAbsolute(dir)) return false;
    const full = resolve(dir);
    if (seen.has(full) || skip.some((root) => full === root || full.startsWith(`${root}/`))) return false;
    seen.add(full);
    return true;
  });
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export class HostSource implements ToolSource {
  readonly id = 'host';
  private readonly deps: HostSourceDeps;

  constructor(deps: Partial<HostSourceDeps> = {}) {
    this.deps = {
      dirs: hostDirs(), run: defaultRun, platform: process.platform, systemDir: '/usr/bin',
      commandLineTools: async () => (await defaultRun('xcode-select', ['-p'], 10_000)).exitCode === 0,
      ...deps,
    };
  }

  private locate(binary: string, first?: string): string | null {
    for (const dir of first ? [first, ...this.deps.dirs] : this.deps.dirs) {
      const path = join(dir, binary);
      if (executable(path)) return path;
    }
    return null;
  }

  private async stub(path: string, binary: string): Promise<boolean> {
    return this.deps.platform === 'darwin' && dirname(path) === resolve(this.deps.systemDir) && MAC_TOOL_STUBS.has(binary) && !(await this.deps.commandLineTools());
  }

  async find(need: ToolRequirement): Promise<ToolFound> {
    const [first] = entryOf(need.name).binaries;
    const primary = this.locate(first!);
    if (!primary || (await this.stub(primary, first!))) return { miss: 'not_found' };
    return probeTool(need, this.id, primary, this.deps.run, (binary) => this.locate(binary, dirname(primary)));
  }

  async offer(_needs: ToolRequirement[]): Promise<Offer | null> {
    return null;
  }

  async supply(_needs: ToolRequirement[], _log: (line: string) => void, _signal: AbortSignal): Promise<void> {
    throw new Error('the machine source never installs'); // i18n-ignore: an internal invariant, never shown
  }
}
