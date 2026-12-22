/**
 * A tool source (spec section 6.0): what it already has, without installing; what it could add for
 * a set of needs and at what cost; and adding exactly that. The machine itself is a source that
 * never installs; Nix, and later Docker or a remote environment, are others.
 */
import type { ToolRequirement } from './requirements.ts';

export interface ToolMatch {
  name: string;
  source: string;
  version: string | null;
  /** Program name → absolute path. */
  binaries: Record<string, string>;
}

export type MissReason = 'not_found' | 'version' | 'extension';
export interface ToolMiss { miss: MissReason }
export type ToolFound = ToolMatch | ToolMiss;

export function isMatch(found: ToolFound): found is ToolMatch {
  return !('miss' in found);
}

export interface Offer {
  source: string;
  /** The names of the needs this offer covers. */
  covers: string[];
  /** Whether the source itself must be installed or repaired first (one OS approval). */
  provider: 'ready' | 'install' | 'repair';
  downloadBytes: number | null;
  /** none: all prebuilt; wrapper: only thin joins; compile: something is built from source here. */
  build: 'none' | 'wrapper' | 'compile';
  /** Names it could look up only once it is installed itself; they never make it install on their own. */
  unverified?: string[];
}

export interface ToolSource {
  readonly id: string;
  /** What it has now; installs nothing. */
  find(need: ToolRequirement): Promise<ToolFound>;
  /** What it could add for these needs, or null when it adds nothing; installs nothing. */
  offer(needs: ToolRequirement[]): Promise<Offer | null>;
  /** Adds exactly these needs; afterwards find() matches them. */
  supply(needs: ToolRequirement[], log: (line: string) => void, signal: AbortSignal): Promise<void>;
  /**
   * Lets go of what this source keeps for Orqestria that none of `inUse` (the programs the kept
   * environments link to) reaches; returns what it let go of. Never deletes a program it did not
   * make for Orqestria. Optional: a source that keeps nothing (the machine) has none.
   */
  collect?(inUse: string[]): Promise<string[]>;
}
