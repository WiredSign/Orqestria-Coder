/**
 * The tabs Start & open opened (app/pendingTab.ts), followed until their environment answers. The
 * Open project button owns this registry, so it outlives the dialogs: a tab started from a dialog
 * that was closed, or replaced by another one, still goes to the app.
 *
 * - Each tab is kept by its environment's id, with the project it belongs to.
 * - Running: the tab loads the app's address (closed when there is none). Failed or stopped, or the
 *   environment is gone: the tab is closed. A tab still waiting after 15 minutes is closed too.
 * - `launch.progress` and `launch.state_changed` settle a tab at once; a running state without an
 *   address asks the overview for it. While any tab waits, the overview of its project is also
 *   asked every 3 s, which covers the events that no longer arrive after a project switch.
 */
import type { EnvironmentView, OrqestriaClient, ServerEvent } from '../src/client/api';
import type { PendingTab } from './pendingTab';

export interface PendingTabsOptions {
  client: Pick<OrqestriaClient, 'launchOverview'>;
  /** How often the overview is asked while a tab waits. */
  pollMs?: number;
  /** How long a tab may wait for its environment. */
  timeoutMs?: number;
}

const POLL_MS = 3_000;
const TIMEOUT_MS = 15 * 60_000;

interface Entry {
  projectId: string;
  tab: PendingTab;
  since: number;
}

export class PendingTabs {
  private readonly d: Required<PendingTabsOptions>;
  private readonly entries = new Map<string, Entry>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private polling = false;
  /** Asked for while a poll was on its way: poll again right after it. */
  private again = false;

  constructor(o: PendingTabsOptions) {
    this.d = { client: o.client, pollMs: o.pollMs ?? POLL_MS, timeoutMs: o.timeoutMs ?? TIMEOUT_MS };
  }

  /** Tabs still waiting. */
  get size(): number {
    return this.entries.size;
  }

  /** Follows the tab Start opened for this environment (a tab already kept for it is closed). */
  add(projectId: string, environmentId: string, tab: PendingTab): void {
    this.entries.get(environmentId)?.tab.close();
    this.entries.set(environmentId, { projectId, tab, since: Date.now() });
    this.schedule();
  }

  onEvent(event: ServerEvent): void {
    if (this.entries.size === 0) return;
    const payload = event.payload ?? {};
    if (event.type === 'launch.progress') {
      const env = payload.environment as Partial<EnvironmentView> | undefined;
      if (env && typeof env.id === 'string' && typeof env.state === 'string') this.settle(env.id, env.state, env.url ?? null);
      return;
    }
    if (event.type === 'launch.state_changed') {
      const { environmentId, state } = payload;
      if (typeof environmentId !== 'string' || !this.entries.has(environmentId)) return;
      // The address does not come with this event: the overview has it.
      if (state === 'running') void this.poll();
      else if (typeof state === 'string') this.settle(environmentId, state, null);
    }
  }

  private settle(environmentId: string, state: string, url: string | null): void {
    const entry = this.entries.get(environmentId);
    if (!entry || (state !== 'running' && state !== 'failed' && state !== 'stopped')) return;
    this.entries.delete(environmentId);
    if (state === 'running' && url) entry.tab.navigate(url);
    else entry.tab.close();
  }

  private schedule(): void {
    if (this.timer !== undefined || this.polling || this.entries.size === 0) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.poll();
    }, this.d.pollMs);
  }

  private async poll(): Promise<void> {
    if (this.polling) {
      this.again = true;
      return;
    }
    clearTimeout(this.timer);
    this.timer = undefined;
    this.polling = true;
    const started = Date.now();
    try {
      const projects = new Set([...this.entries.values()].map((entry) => entry.projectId));
      for (const projectId of projects) {
        let environments: EnvironmentView[];
        try {
          ({ environments } = await this.d.client.launchOverview(projectId));
        } catch {
          continue; // asked again at the next poll
        }
        for (const [id, entry] of this.entries) {
          // A tab kept after this overview was asked for may be newer than what it says.
          if (entry.projectId !== projectId || entry.since > started) continue;
          const env = environments.find((candidate) => candidate.id === id);
          if (env) this.settle(id, env.state, env.url);
          else this.settle(id, 'stopped', null); // the environment is gone
        }
      }
      const now = Date.now();
      for (const [id, entry] of this.entries) {
        if (now - entry.since < this.d.timeoutMs) continue;
        this.entries.delete(id);
        entry.tab.close();
      }
    } finally {
      this.polling = false;
      if (this.again) {
        this.again = false;
        void this.poll();
      } else {
        this.schedule();
      }
    }
  }
}
