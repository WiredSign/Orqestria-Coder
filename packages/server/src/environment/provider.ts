/**
 * The development environment's provider boundary (spec "Helyi fejlesztői környezet", section 2):
 * Orqestria asks a provider for the machine's state and to install or repair it. Nix on macOS and
 * Nix on Linux (the Windows app's own WSL distribution) are the providers; Docker or a remote
 * environment plug in here without changing callers.
 * Building a project's tools and running its services come in later steps of the spec.
 */

/** ready: tools can be provided. missing: an install brings it. needs_repair: installed, a repair
 * fixes it. leftover: something from earlier is in the way and is never removed automatically.
 * busy: an install or repair Orqestria started still runs (it may outlive a restart of the
 * runtime). unsupported: not on this machine. */
export type EnvironmentPhase = 'ready' | 'missing' | 'needs_repair' | 'leftover' | 'busy' | 'unsupported';

export type EnvironmentReason =
  | 'volume_unmounted'
  | 'daemon_unreachable'
  | 'locked_volume'
  | 'previous_install'
  | 'incomplete'
  | 'too_old'
  | 'platform';

export interface EnvironmentStatus {
  /** The provider's id ('nix'), or null when this machine has none. */
  provider: string | null;
  phase: EnvironmentPhase;
  reason: EnvironmentReason | null;
  /** The installed version, when one answers. */
  version: string | null;
  /** Whether installing or repairing asks the person for the operating system's approval. */
  approval: boolean;
}

/** The person closed the operating system's approval prompt: nothing was changed. */
export class EnvironmentDeclined extends Error {
  constructor() {
    super('declined');
    this.name = 'EnvironmentDeclined';
  }
}

export type EnvironmentFailureCode = 'checksum' | 'network' | 'disk' | 'installer' | 'timeout' | 'locked_volume' | 'not_now' | 'unsupported_machine' | 'unprepared';

/** A known way an install or repair fails; the service turns the code into the person's words. */
export class EnvironmentFailure extends Error {
  readonly code: EnvironmentFailureCode;
  constructor(code: EnvironmentFailureCode, detail?: string) {
    super(detail ?? code);
    this.name = 'EnvironmentFailure';
    this.code = code;
  }
}

export interface EnvironmentProvider {
  readonly id: string;
  /** Reads the machine every time; never changes anything. */
  status(): Promise<EnvironmentStatus>;
  /** Install, behind one OS approval where `status().approval` says so. Throws EnvironmentDeclined or EnvironmentFailure. */
  install(log: (line: string) => void, signal: AbortSignal): Promise<void>;
  /** Repair, behind one OS approval where `status().approval` says so. Throws EnvironmentDeclined or EnvironmentFailure. */
  repair(log: (line: string) => void, signal: AbortSignal): Promise<void>;
}
