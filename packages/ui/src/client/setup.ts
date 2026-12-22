/** The first-launch setup assistant's types, as the runtime's /api/setup routes send them. Re-exported by ./api. */
export type SetupProviderId = 'claude-code' | 'codex' | 'antigravity';

export interface SetupProviderState {
  id: SetupProviderId;
  subscription: 'Claude' | 'ChatGPT' | 'Google AI'; // i18n-ignore: product names in a type
  tool: 'Claude Code' | 'Codex' | 'Antigravity';
  binary: string;
  installCommand: string;
  signInArgs: string[];
  signInCommand: string;
  signInHost: string;
  installed: boolean;
  version: string | null;
  signedIn: boolean;
  authState?: 'logged_in' | 'logged_out' | 'unknown' | 'error';
  plan: string | null;
}

export interface SetupWelcome {
  completedAt: string | null;
  hasProjects: boolean;
  platform: string;
}

export interface SetupState extends SetupWelcome {
  dataDir: string;
  canOpenTerminal: boolean;
  /** Inside the Mac app, which brings its own Node. */
  shell: 'mac' | null;
  node: string;
  git: { found: boolean; version: string | null; ok: boolean };
  projectsDir: string;
  templates: Array<{ id: string; name: string }>;
  providers: SetupProviderState[];
}

export type EnvironmentPhase = 'ready' | 'missing' | 'needs_repair' | 'leftover' | 'busy' | 'unsupported';
export type EnvironmentReason = 'volume_unmounted' | 'daemon_unreachable' | 'locked_volume' | 'previous_install' | 'incomplete' | 'too_old' | 'platform';

export interface EnvironmentStatus {
  provider: string | null;
  phase: EnvironmentPhase;
  reason: EnvironmentReason | null;
  version: string | null;
  /** Whether installing or repairing asks for the operating system's approval (a password prompt). */
  approval: boolean;
}

export interface EnvironmentJob {
  action: 'install' | 'repair';
  state: 'running' | 'done' | 'declined' | 'failed';
  lines: string[];
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface SetupInstallJob {
  provider: SetupProviderId;
  state: 'running' | 'succeeded' | 'failed';
  lines: string[];
  exitCode: number | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface SetupSignIn {
  opened: boolean;
  command: string;
  host: string;
}

export interface SetupFolderInfo {
  path: string;
  exists: boolean;
  empty: boolean;
  isGit: boolean;
  branch: string | null;
  commits: number | null;
  registeredProjectId: string | null;
  insideRepository: string | null;
  blocked: string | null;
  templates: Array<{ id: string; name: string }>;
  firstCommitFiles: number | null;
  tooLarge: boolean;
}

export interface SetupChosenFolder {
  /** False when no dialog could be opened (not a Mac): use the page's own folder browser. */
  opened: boolean;
  /** Null when the person cancelled. */
  path: string | null;
  empty: boolean;
}
