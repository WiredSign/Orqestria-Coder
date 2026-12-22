/** Serializes the first managed SSH credential with every local CLI launch. */
import { realpathSync, statSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { m } from '@orqestria/i18n';
import { probeAgentIsolation, protectedAgentFilesSafe, type AgentIsolationStatus } from '@orqestria/providers';

export const MANAGED_SSH_MARKER = '.managed-ssh-isolation';

/** Why a run cannot start without a sandbox: native Windows has none (its agents run in WSL), elsewhere it failed. */
export function isolationMissing(reason: string | undefined): ReturnType<typeof m.srv_ssh_isolation_required> {
  return reason === 'unsupported_platform' ? m.srv_ssh_isolation_needs_wsl() : m.srv_ssh_isolation_required();
}
export interface ManagedSshRunLease {
  managed: boolean;
  /** Trusted launcher only: its fail-closed OS wrapper has been constructed, before spawning. */
  markConfined(): void;
  release(): void;
}
export type ManagedSshEnableResult = { ok: true } | { ok: false; reason: 'active_agents' | 'isolation_unavailable' | 'marker_failed' | 'unsafe_links' };

export class ManagedSshAgentGate {
  private unconfined = 0;
  private pending = false;
  private enabling: Promise<ManagedSshEnableResult> | undefined;
  private readonly marker: string;
  private readonly home: string;
  private readonly probe: () => Promise<AgentIsolationStatus>;

  constructor(home: string, probe: () => Promise<AgentIsolationStatus> = probeAgentIsolation) {
    this.home = canonicalHome(home);
    this.marker = join(this.home, MANAGED_SSH_MARKER);
    this.probe = probe;
  }

  isManaged(): boolean {
    if (this.pending) return true;
    try { statSync(this.marker); return true; }
    catch (error) {
      // An unreadable marker is not evidence that secrets are absent.
      return !(error instanceof Error && 'code' in error && error.code === 'ENOENT');
    }
  }

  /** Called before any asynchronous per-run preparation; held until the entire agent group stops. */
  acquireRun(): ManagedSshRunLease {
    const managed = this.isManaged();
    if (!managed) this.unconfined += 1;
    let released = false; let counted = !managed;
    const uncount = () => { if (counted) { this.unconfined -= 1; counted = false; } };
    return { managed, markConfined: () => { if (!released) uncount(); }, release: () => { uncount(); released = true; } };
  }

  /** Called before generating a private key or introducing any managed remote authority. */
  enableManaged(): Promise<ManagedSshEnableResult> {
    if (this.enabling) return this.enabling;
    if (this.unconfined > 0) return Promise.resolve({ ok: false, reason: 'active_agents' });
    // A run that begins while the probe/marker write is pending must already use OS isolation.
    this.pending = true;
    const attempt = this.enable();
    this.enabling = attempt;
    void attempt.finally(() => { this.pending = false; this.enabling = undefined; });
    return attempt;
  }

  private async enable(): Promise<ManagedSshEnableResult> {
    try {
      if (!(await this.probe()).supported) return { ok: false, reason: 'isolation_unavailable' };
      await mkdir(this.home, { recursive: true, mode: 0o700 });
      const entries = await readdir(this.home, { withFileTypes: true });
      const files = entries.filter((entry) => !entry.isDirectory()).map((entry) => join(this.home, entry.name));
      if (!await protectedAgentFilesSafe(['secrets', 'publish', 'backups'].map((dir) => join(this.home, dir)), files)) return { ok: false, reason: 'unsafe_links' };
      try { await writeFile(this.marker, '1\n', { flag: 'wx', mode: 0o600 }); }
      catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) return { ok: false, reason: 'marker_failed' }; }
      return { ok: true };
    } catch { return { ok: false, reason: 'isolation_unavailable' }; }
  }
}

function canonicalHome(home: string): string { try { return realpathSync(home); } catch { return resolve(home); } }

const gates = new Map<string, ManagedSshAgentGate>();
/** The HTTP setup service and all CLI backend instances share one gate per runtime home. */
export function managedSshAgentGate(home: string): ManagedSshAgentGate {
  const path = canonicalHome(home);
  let gate = gates.get(path);
  if (!gate) { gate = new ManagedSshAgentGate(path); gates.set(path, gate); }
  return gate;
}
