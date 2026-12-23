/**
 * The Publish page (design §9.1): `#/publish` is the overview of the project's environments,
 * `#/publish/setup/<env>` the wizard and `#/publish/runs/<runId>` a run. A domain (M2) has its own:
 * `#/publish/domains/new/<targetId>[/<name>]` connects one, `#/publish/domains/<bindingId>/setup` goes on
 * with it, `#/publish/domains/<bindingId>` is its detail and `#/publish/domains/target/<targetId>` the
 * domains of an environment. main.ts registers it like the other pages, shows it with `show()` and
 * passes it the project stream's events while it is shown (`onEvent`), as the Git page gets them:
 * `publish.*` and `domain.binding_changed`.
 */
import { m } from '@orqestria/i18n';
import { ApiError, type GoLiveStatus, type OrqestriaClient, type ProviderId, type ServerEvent } from '../../src/client/api';
import { h } from '../../src/dom';
import { documentHref } from '../appLinks';
import { DomainDetail, renderDomainList } from './domainDetail';
import { DomainFlow } from './domainFlow';
import type { ProjectStatus } from '../projectStatus/types';
import { publishPresence } from '../../src/client/publishPresence';
import { envName, renderOverview, renderPlanPanel, updateOverviewStatus } from './overview';
import { renderPlanSummary } from './planSummary';
import { RunView, type StreamStatus } from './runView';
import { openTargetSettings } from './targetSettings';
import type { TargetView } from './types';
import { PublishWizard } from './wizard';
import { AgentSetupRequestView } from './agentRequest';
import { McpSetupRequestView } from './mcpRequest';
import { HostingPanel } from './hostingReconnect';
import { openAddDialog } from '../mcpInstall';
import { MCP_CLIS } from '../mcpClis';

export interface PublishPageDeps {
  client: OrqestriaClient;
  /** Goes to a hash of the page (`#/publish/setup/live`); the page is then shown again for it. */
  go: (hash: string) => void;
  /** Hands a failed run to the AI team (the Agent Hub), as the launch dialog's "Fix with agent". */
  onFixWithTeam?: (prompt: string) => void;
  /** Sets the page's subtitle once a run says what it is (a publish, or a domain change). */
  setSubtitle?: (text: string) => void;
  /** Opens the licence window so the person can enter a licence code from the Orqestria server panel. */
  openLicence?: (after?: () => void) => void;
}

/** Where the page is: the overview, a wizard of an environment, a run, or a domain (M2). */
export type PublishRoute = { kind: 'overview' } | { kind: 'orqestria' } | { kind: 'setup'; env: 'live' | 'test'; component?: string } | { kind: 'run'; runId: string }
  | { kind: 'plan'; planId: string }
  | { kind: 'request'; requestId: string }
  | { kind: 'mcp-request'; requestId: string }
  | { kind: 'domain-new'; targetId: string; name: string | null } | { kind: 'domain-setup'; bindingId: string }
  | { kind: 'domain'; bindingId: string } | { kind: 'domains'; targetId: string };

const decode = (part: string): string => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};

/**
 * What follows `#/publish/` (`setup/live`, `runs/<id>`, `domains/…`), as a route; anything else is
 * the overview. `orqestria` is the overview with the Orqestria server's release open (the host picker).
 */
export function publishRoute(sub: string | null): PublishRoute {
  const [head, second, third, fourth] = (sub ?? '').split('/');
  if (head === 'orqestria' && second === undefined) return { kind: 'orqestria' };
  if (head === 'setup' && (second === 'live' || second === 'test') && !fourth && (!third || /^[a-z0-9][a-z0-9-]{0,39}$/.test(third))) return { kind: 'setup', env: second, ...(third ? { component: third } : {}) };
  if (head === 'runs' && second) return { kind: 'run', runId: decode(second) };
  if (head === 'plans' && second) return { kind: 'plan', planId: decode(second) };
  if (head === 'requests' && second && !third && /^[\w-]+$/.test(second)) return { kind: 'request', requestId: second };
  if (head === 'mcp-requests' && second && !third && /^[\w-]+$/.test(second)) return { kind: 'mcp-request', requestId: second };
  if (head === 'domains' && second) {
    if (second === 'new' && third) return { kind: 'domain-new', targetId: decode(third), name: fourth ? decode(fourth) : null };
    if (second === 'target' && third) return { kind: 'domains', targetId: decode(third) };
    if (third === 'setup') return { kind: 'domain-setup', bindingId: decode(second) };
    return { kind: 'domain', bindingId: decode(second) };
  }
  return { kind: 'overview' };
}

/** The events the page passes on: publishing's, a domain's, and automatic go-live's switch. */
const isPageEvent = (type: string): boolean => type.startsWith('publish.') || type === 'domain.binding_changed' || type === 'golive.switched'; // i18n-ignore: event types

/** A publish event reloads the overview after this long, so a burst of step events loads it once. */
const RELOAD_MS = 300;
/** A live site is looked up at its host at most this often while the page is used. */
const PRESENCE_MS = 5 * 60_000;
const pages = new WeakMap<HTMLElement, PublishPage>();

const messageOf = (error: unknown): string => (error instanceof ApiError && error.message ? error.message : m.publish_load_failed());

export class PublishPage {
  private readonly root: HTMLElement;
  private readonly d: PublishPageDeps;
  private projectId: string | null = null;
  private route: PublishRoute = { kind: 'overview' };
  private visible = false;
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;
  /** Counts the loads, so an answer that arrives after a newer load started is dropped. */
  private loads = 0;
  private wizard: PublishWizard | null = null;
  private runView: RunView | null = null;
  private domainFlow: DomainFlow | null = null;
  private domainDetail: DomainDetail | null = null;
  private agentRequest: AgentSetupRequestView | null = null;
  private mcpRequest: McpSetupRequestView | null = null;
  private supabaseInstaller: HTMLDialogElement | null = null;
  private supabaseGeneration = 0;
  private supabaseOpening = false;
  private stream: StreamStatus = 'open';
  /** A plan is on the page instead of the cards: events do not redraw the overview under it. */
  private readonly presenceAskedAt = new Map<string, number>();
  private planOpen = false;
  private statusTimer: ReturnType<typeof setTimeout> | undefined;
  private statusGeneration = 0;
  private statusReading = false;
  private statusSnapshot: ProjectStatus | null = null;
  /** Orqestria servers under the environments, when the client offers them. */
  private hostingPanel: HostingPanel | null = null;
  /** The next overview opens the Orqestria server's release (#/publish/orqestria). */
  private openRelease = false;
  private statusFailed = false;
  private readonly statusVisibility = () => {
    clearTimeout(this.statusTimer);
    if (document.visibilityState !== 'hidden') this.pollStatus();
  };

  private stopStatusPolling(): void {
    clearTimeout(this.statusTimer); this.statusTimer = undefined;
    this.statusGeneration++; this.statusReading = false;
  }
  private statusVisible(): boolean {
    return this.visible && this.root.isConnected && this.route.kind === 'overview' && !this.planOpen && document.visibilityState !== 'hidden';
  }
  private scheduleStatusPoll(): void {
    clearTimeout(this.statusTimer);
    if (this.statusVisible()) this.statusTimer = setTimeout(() => this.pollStatus(), 15_000);
  }
  private pollStatus(): void {
    if (!this.statusVisible() || !this.projectId) return;
    // Age the cached readings even if the next runtime read is still pending.
    updateOverviewStatus(this.root, this.statusSnapshot, this.statusFailed);
    if (!this.statusReading && this.d.client.projectStatus) {
      this.statusReading = true;
      const generation = this.statusGeneration;
      void this.d.client.projectStatus(this.projectId).then((snapshot) => {
        if (generation !== this.statusGeneration || !this.statusVisible()) return;
        this.statusSnapshot = snapshot; this.statusFailed = false;
        updateOverviewStatus(this.root, snapshot);
      }).catch(() => {
        if (generation !== this.statusGeneration || !this.statusVisible()) return;
        this.statusFailed = true; updateOverviewStatus(this.root, this.statusSnapshot, true);
      }).finally(() => { if (generation === this.statusGeneration) this.statusReading = false; });
    }
    this.scheduleStatusPoll();
  }

  constructor(root: HTMLElement, deps: PublishPageDeps) {
    this.root = root;
    this.d = deps;
    pages.set(root, this);
  }

  /** The page shown in `root`, if one was made for it. */
  static of(root: HTMLElement): PublishPage | undefined {
    return pages.get(root);
  }

  async show(projectId: string | null, sub: string | null): Promise<void> {
    this.stopStatusPolling();
    document.removeEventListener('visibilitychange', this.statusVisibility);
    document.addEventListener('visibilitychange', this.statusVisibility);
    this.visible = true;
    this.projectId = projectId;
    this.route = publishRoute(sub);
    // The host picker's way to an Orqestria server: the overview, with its release opened once.
    if (this.route.kind === 'orqestria') {
      this.route = { kind: 'overview' };
      this.openRelease = true;
      // Once read, the address is the plain Publish page's: coming back to it opens nothing again.
      history.replaceState(history.state, '', '#/publish');
    }
    if (!projectId) {
      this.leave();
      this.root.replaceChildren(h('div', { class: 'cai-empty-state' }, h('h2', {}, m.publish_no_project_title()), h('p', {}, m.publish_no_project_text())));
      return;
    }
    const route = this.route;
    this.planOpen = false;
    this.agentRequest?.hide();
    this.mcpRequest?.hide();
    if (route.kind === 'mcp-request') {
      this.leave();
      this.mcpRequest ??= new McpSetupRequestView({ client: this.d.client, go: this.d.go });
      this.root.replaceChildren(this.mcpRequest.el);
      await this.mcpRequest.show(projectId, route.requestId);
      return;
    }
    if (route.kind === 'request') {
      this.leave();
      this.agentRequest ??= new AgentSetupRequestView({ client: this.d.client, go: this.d.go });
      this.root.replaceChildren(this.agentRequest.el);
      await this.agentRequest.show(projectId, route.requestId);
      return;
    }
    if (route.kind === 'plan') {
      this.leave(); this.planOpen = true;
      await this.existingPlan(projectId, route.planId);
      return;
    }
    if (route.kind === 'run') {
      this.wizard?.hide();
      this.domainFlow?.hide();
      this.domainDetail?.hide();
      this.runView ??= new RunView({
        client: this.d.client, go: this.d.go, projectId: () => this.projectId,
        ...(this.d.onFixWithTeam ? { onFixWithTeam: this.d.onFixWithTeam } : {}),
        ...(this.d.setSubtitle ? { setSubtitle: this.d.setSubtitle } : {}),
      });
      this.runView.setStreamStatus(this.stream);
      if (this.runView.el.parentElement !== this.root) this.root.replaceChildren(this.runView.el);
      await this.runView.show(route.runId);
      return;
    }
    if (route.kind === 'setup') {
      this.runView?.hide();
      this.domainFlow?.hide();
      this.domainDetail?.hide();
      this.wizard ??= new PublishWizard({ client: this.d.client, go: this.d.go, ...(this.d.onFixWithTeam ? { onFixWithTeam: this.d.onFixWithTeam } : {}) });
      if (this.wizard.el.parentElement !== this.root) this.root.replaceChildren(this.wizard.el);
      await this.wizard.show(projectId, route.env, route.component);
      return;
    }
    if (route.kind === 'domain-new' || route.kind === 'domain-setup') {
      this.wizard?.hide();
      this.runView?.hide();
      this.domainDetail?.hide();
      this.domainFlow ??= new DomainFlow({ client: this.d.client, go: this.d.go });
      if (this.domainFlow.el.parentElement !== this.root) this.root.replaceChildren(this.domainFlow.el);
      if (route.kind === 'domain-new') await this.domainFlow.showNew(projectId, route.targetId, route.name);
      else await this.domainFlow.showBinding(projectId, route.bindingId);
      return;
    }
    if (route.kind === 'domain') {
      this.wizard?.hide();
      this.runView?.hide();
      this.domainFlow?.hide();
      this.domainDetail ??= new DomainDetail({ client: this.d.client, go: this.d.go });
      if (this.domainDetail.el.parentElement !== this.root) this.root.replaceChildren(this.domainDetail.el);
      await this.domainDetail.show(projectId, route.bindingId);
      return;
    }
    this.leave();
    await this.loadOverview();
  }

  hide(): void {
    this.stopStatusPolling();
    document.removeEventListener('visibilitychange', this.statusVisibility);
    this.visible = false;
    clearTimeout(this.reloadTimer);
    this.leave();
  }

  /** The stream's state (main.ts): a run on screen is read every 10 s while it reconnects. */
  setStreamStatus(status: StreamStatus): void {
    this.stream = status;
    this.runView?.setStreamStatus(status);
  }

  /** What the page showed besides the overview stops (its polling, its timers). */
  private leave(): void {
    this.hostingPanel?.pause();
    this.supabaseGeneration++; this.supabaseOpening = false;
    this.supabaseInstaller?.close(); this.supabaseInstaller = null;
    this.mcpRequest?.hide();
    this.agentRequest?.hide();
    this.wizard?.hide();
    this.runView?.hide();
    this.domainFlow?.hide();
    this.domainDetail?.hide();
  }

  private async openSupabase(): Promise<void> {
    const projectId = this.projectId;
    if (!projectId || this.supabaseOpening || this.supabaseInstaller) return;
    const generation = this.supabaseGeneration;
    const live = () => this.visible && this.projectId === projectId && this.route.kind === 'overview' && generation === this.supabaseGeneration;
    this.supabaseOpening = true;
    this.root.querySelector('.pub-supabase [role="alert"]')?.remove();
    try {
      const { snapshots } = await this.d.client.mcp(projectId);
      if (!live()) return;
      const unavailable: Partial<Record<ProviderId, 'not_installed' | 'not_signed_in' | 'check_failed'>> = {};
      for (const provider of MCP_CLIS) if (snapshots[provider].cli !== 'ok') unavailable[provider] = snapshots[provider].cli;
      this.supabaseInstaller = openAddDialog({ client: this.d.client, projectId, initialPreset: 'supabase',
        providersOk: MCP_CLIS.filter(provider => snapshots[provider].cli === 'ok'), unavailable,
        onDone: () => { if (generation === this.supabaseGeneration) this.supabaseInstaller = null; } });
    } catch (error) {
      if (live()) this.root.querySelector('.pub-supabase')?.append(h('p', { role: 'alert', class: 'pub-problem' }, messageOf(error)));
    } finally { if (generation === this.supabaseGeneration) this.supabaseOpening = false; }
  }

  /** The project stream's events while the page is shown: a publish or domain event of the project loads the overview again. */
  onEvent(event: ServerEvent): void {
    if (!this.visible || !this.projectId || event.projectId !== this.projectId || !isPageEvent(event.type)) return;
    // A run on screen gets every event of the project, its log lines included.
    if (this.route.kind === 'run') this.runView?.onEvent(event);
    if (this.route.kind === 'request') this.agentRequest?.onEvent(event);
    // The log lines come one event each; they change nothing anywhere else.
    if (event.type === 'publish.log') return; // i18n-ignore: an event type
    if (this.route.kind === 'setup') this.wizard?.onEvent(event);
    if (this.route.kind === 'domain-new' || this.route.kind === 'domain-setup') this.domainFlow?.onEvent(event);
    if (this.route.kind === 'domain') this.domainDetail?.onEvent(event);
    if ((this.route.kind === 'overview' || this.route.kind === 'domains') && !this.planOpen) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = setTimeout(() => void this.loadOverview(), RELOAD_MS);
    }
  }

  /** Publish New Version, Roll Back… and Take Offline…: the plan in the page, approved and started from there. */
  private async openPlan(target: TargetView, kind: 'publish' | 'rollback' | 'take_down'): Promise<void> {
    const runId = target.lastPublish?.runId ?? target.lastRun?.id ?? null;
    // A second click while the first one's plan is made (a double click) makes no second plan.
    if (this.planOpen || (kind === 'rollback' && !runId)) return;
    this.planOpen = true;
    this.stopStatusPolling();
    await renderPlanPanel(this.root, {
      client: this.d.client,
      target,
      environment: target.environment,
      kind,
      make: () => (kind === 'rollback' ? this.d.client.createPublishRollbackPlan(runId!) : this.d.client.createPublishPlan(target.id, kind)),
      go: this.d.go,
      onCancel: () => {
        this.planOpen = false;
        void this.loadOverview();
      },
    });
  }

  /** A plan proposed by an agent is reviewed by its exact id and hash, without creating or running another plan. */
  private async existingPlan(projectId: string, planId: string): Promise<void> {
    const generation = ++this.loads;
    const live = () => this.visible && this.loads === generation && this.projectId === projectId && this.route.kind === 'plan' && this.route.planId === planId;
    this.root.replaceChildren(h('p', { role: 'status' }, m.common_loading()));
    try {
      const [plan, overview] = await Promise.all([this.d.client.publishPlan(planId), this.d.client.publishOverview(projectId)]);
      if (!live()) return;
      const target = overview.targets.find((item) => item.id === plan.targetId);
      if (!target || !['awaiting_approval', 'approved'].includes(plan.state) || new Date(plan.expiresAt).getTime() <= Date.now()) {
        this.root.replaceChildren(h('p', { class: 'pub-problem', role: 'alert' }, m.publish_ssh_plan_unavailable())); return;
      }
      const operational = plan.kind === 'bootstrap' || plan.kind === 'settings';
      const takeDown = plan.kind === 'take_down';
      const title = takeDown ? m.publish_plan_panel_take_down({ environment: envName(target.environment) }) : operational ? m.publish_ssh_run_operation_title() : m.publish_q_plan_title();
      this.d.setSubtitle?.(title);
      const heading = h('h2', { id: 'pub-existing-plan-title', tabindex: '-1' }, title);
      let approved = plan.state === 'approved';
      this.root.replaceChildren(h('section', { class: 'pub-panel', 'aria-labelledby': heading.id }, heading, renderPlanSummary(plan, {
        primaryLabel: takeDown ? m.publish_approve_take_down() : operational ? m.publish_ssh_plan_approve() : target.environment === 'live' ? m.publish_approve_live() : m.publish_approve_test(),
        account: target.account?.name, environment: target.environment, provider: target.provider,
        onCancel: () => this.d.go('#/publish'),
        onBlockerAction: () => this.d.go(`#/publish/setup/${target.environment}`),
        onApprove: async () => {
          if (!live()) return;
          if (!approved) { await this.d.client.approvePublishPlan(plan.id, plan.planHash); approved = true; }
          if (!live()) return;
          const run = await this.d.client.startPublishRun(plan.id, plan.planHash);
          if (live()) this.d.go(`#/publish/runs/${encodeURIComponent(run.id)}`);
        },
      })));
      heading.focus();
    } catch (error) { if (live()) this.root.replaceChildren(h('p', { class: 'pub-problem', role: 'alert' }, messageOf(error))); }
  }

  /** Asks the hosts, behind the page, whether the live sites are still there; one that is gone draws the page again. */
  private checkPresence(targets: readonly TargetView[]): void {
    for (const target of targets) {
      if (!target.liveRelease || target.activeRun || Date.now() - (this.presenceAskedAt.get(target.id) ?? 0) < PRESENCE_MS) continue;
      this.presenceAskedAt.set(target.id, Date.now());
      void publishPresence(this.d.client, target.id).then(({ offline }) => {
        if (offline && this.visible && this.route.kind === 'overview' && !this.planOpen) return this.loadOverview();
        // A host that cannot be asked now leaves the page as it is; the next visit asks again.
      }).catch(() => undefined);
    }
  }

  private async loadOverview(): Promise<void> {
    const projectId = this.projectId;
    if (!projectId) return;
    const load = ++this.loads;
    this.stopStatusPolling();
    const route = this.route;
    try {
      // Automatic go-live's status rides along; a page that cannot read it shows Publish as it was.
      const [overview, goLive, status, connections] = await Promise.all([
        this.d.client.publishOverview(projectId),
        this.d.client.goLiveStatus(projectId).catch((): GoLiveStatus | null => null),
        (this.d.client.projectStatus?.(projectId) ?? Promise.resolve(null)).catch(() => null),
        (this.d.client.mcp?.(projectId) ?? Promise.resolve(null)).catch(() => null),
      ]);
      if (load !== this.loads || !this.visible || projectId !== this.projectId || this.planOpen) return;
      // The domains of an environment (Manage Domain): the same overview, as a list.
      if (route.kind === 'domains') {
        const focused = this.root.querySelector('#pub-domains-title') === null;
        this.root.replaceChildren(renderDomainList(overview, route.targetId, this.d.go));
        if (focused) this.root.querySelector<HTMLElement>('#pub-domains-title')?.focus();
        return;
      }
      this.root.replaceChildren(renderOverview(overview, {
        go: this.d.go,
        ...(connections && Object.values(connections.snapshots).some(snapshot => snapshot.servers.some(server =>
          server.host === 'mcp.supabase.com' && server.status !== 'off' && server.status !== 'not_configured'
          && server.inProject !== 'off'
          && (server.inProject === 'this' || connections.assignments.some(assignment =>
            assignment.projectId === projectId && assignment.provider === snapshot.provider && assignment.serverName === server.name)),
        )) ? { supabase: () => this.openSupabase() } : {}),
        publish: (target) => void this.openPlan(target, 'publish'),
        rollBack: (target) => void this.openPlan(target, 'rollback'),
        takeDown: (target) => void this.openPlan(target, 'take_down'),
        settings: (target) => {
          openTargetSettings({ client: this.d.client, target, onChanged: () => void this.loadOverview(), ...(goLive ? { goLive: { projectId, status: goLive } } : {}) });
        },
        goLive: async (on) => {
          try {
            await this.d.client.setGoLive(projectId, on);
          } catch (error) {
            this.root.prepend(h('p', { class: 'cai-error pub-error', role: 'alert' }, messageOf(error)));
            return;
          }
          await this.loadOverview();
        },
        rules: (documentId) => this.d.go(documentHref(documentId)),
      }, goLive, status));
      if (typeof this.d.client.hostingView === 'function') {
        this.hostingPanel ??= new HostingPanel({ client: this.d.client, ...(this.d.openLicence ? { openLicence: this.d.openLicence } : {}) });
        this.root.append(this.hostingPanel.el);
        void this.hostingPanel.show(projectId, { release: this.openRelease });
        this.openRelease = false;
      }
      this.statusSnapshot = status; this.statusFailed = false;
      this.scheduleStatusPoll();
      this.checkPresence(overview.targets);
    } catch (error) {
      if (load !== this.loads) return;
      this.root.replaceChildren(h('p', { class: 'cai-error pub-error', role: 'alert' }, messageOf(error)));
    }
  }
}

/** Shows the Publish page in `root`, made on first use. */
export async function renderPublishPage(root: HTMLElement, d: PublishPageDeps & { projectId: string | null; sub: string | null }): Promise<void> {
  const page = PublishPage.of(root) ?? new PublishPage(root, d);
  await page.show(d.projectId, d.sub);
}
