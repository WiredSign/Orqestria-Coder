/** Review one immutable public setup proposal. Applying is owner-only and never publishes. */
import { getLocale, m } from '@orqestria/i18n';
import { ApiError, type OrqestriaClient, type ServerEvent } from '../../src/client/api';
import type { PublishSetupInput, PublishSetupRequest } from '../../src/client/agentHosting';
import { h } from '../../src/dom';
import { isPublishRoute, publishSetupHref } from '../../src/publishLinks';
import { providerName } from './texts';
import '../../src/agentTools.css';

interface RequestDeps { client: OrqestriaClient; go: (hash: string) => void }
const isFtp = (input: PublishSetupInput): boolean => input.provider === 'sftp' && input.settings?.protocol === 'ftp';
const setupUrl = (request: PublishSetupRequest): string | null => request.continueUrl === publishSetupHref(request.input.environment, request.input.component) && isPublishRoute(request.continueUrl) ? request.continueUrl : null;
const expired = (request: PublishSetupRequest): boolean => !Number.isFinite(Date.parse(request.expiresAt)) || Date.parse(request.expiresAt) <= Date.now();

/** Only known public fields are displayed; future/unknown credential or policy fields stay out. */
function settings(input: PublishSetupInput): HTMLElement {
  const fields = h('dl', { class: 'pub-agent-request__fields' });
  const row = (label: string, value: string | number) => fields.append(h('dt', {}, label), h('dd', {}, String(value)));
  row(m.pub_agent_request_provider(), providerName(input.provider));
  row(m.pub_agent_request_environment(), input.environment === 'live' ? m.publish_env_live() : m.publish_env_test());
  row(m.pub_agent_request_component(), input.component);
  if (input.provider === 'ssh_docker' && input.settings) {
    row(m.publish_ssh_host(), input.settings.host); row(m.publish_ssh_port(), input.settings.port); row(m.publish_ssh_username(), input.settings.username);
  } else if (input.provider === 'sftp' && input.settings) {
    row(m.publish_files_protocol(), input.settings.protocol === 'ftp' ? m.publish_files_ftp() : input.settings.protocol === 'ftps' ? m.publish_files_ftps() : 'SFTP'); // i18n-ignore: protocol name
    row(m.publish_files_host(), input.settings.host); row(m.publish_files_port(), input.settings.port); row(m.publish_files_username(), input.settings.username);
    row(m.publish_files_auth(), input.settings.auth === 'key' ? m.publish_files_auth_key() : m.publish_files_auth_password());
  } else if (input.provider === 'vercel' && input.settings) row(m.pub_agent_request_project_name(), input.settings.projectName);
  else if (input.provider === 'do_app' && input.settings) {
    const choice = input.settings;
    row(m.pub_do_app_name(), choice.appName); row(m.pub_do_region(), choice.region); row(m.pub_do_size(), choice.instanceSize);
    row(m.pub_do_registry(), choice.registryName); row(m.pub_do_registry_region(), choice.registryRegion); row(m.pub_do_registry_tier(), choice.registryTier);
    row(m.pub_agent_request_registry_action(), choice.createRegistry ? m.pub_do_registry_new() : m.pub_agent_request_registry_reuse());
    row(m.pub_do_database(), choice.database.mode === 'development' ? m.pub_do_database_dev() : choice.database.mode === 'existing' ? m.pub_agent_request_database_existing() : m.pub_do_database_none());
    if (choice.database.name || choice.database.id || choice.database.engine) row(m.pub_do_database(), [choice.database.name, choice.database.id, choice.database.engine].filter(Boolean).join(' · '));
  }
  return fields;
}

export class AgentSetupRequestView {
  readonly el = h('section', { class: 'pub-panel pub-agent-request' });
  private projectId: string | null = null;
  private requestId: string | null = null;
  private view: PublishSetupRequest | null = null;
  private generation = 0;
  private active = false;
  private busy = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly d: RequestDeps) {}
  async show(projectId: string, requestId: string): Promise<void> {
    this.hide(); this.active = true; this.projectId = projectId; this.requestId = requestId;
    await this.load();
  }
  hide(): void { this.active = false; this.generation++; this.busy = false; clearTimeout(this.timer); }
  onEvent(event: ServerEvent): void {
    if (!this.active || this.busy || event.projectId !== this.projectId || event.payload.id !== this.requestId) return;
    clearTimeout(this.timer); this.timer = setTimeout(() => void this.load(), 200);
  }
  private valid(view: PublishSetupRequest): boolean {
    return view.projectId === this.projectId && view.id === this.requestId && /^[a-f0-9]{64}$/.test(view.requestHash);
  }
  private button(label: string, action: () => void, primary = false): HTMLButtonElement {
    const button = h('button', { type: 'button', class: `cai-button${primary ? ' cai-button--primary' : ''}` }, label);
    button.addEventListener('click', action); return button;
  }
  private async load(): Promise<void> {
    if (!this.active || this.busy || !this.projectId || !this.requestId) return;
    const generation = ++this.generation;
    this.el.replaceChildren(h('p', { role: 'status' }, m.pub_agent_request_loading()));
    try {
      const view = await this.d.client.publishSetupRequest(this.projectId, this.requestId);
      if (!this.active || generation !== this.generation) return;
      if (!this.valid(view)) { this.unavailable(); return; }
      this.view = view; this.render();
    } catch (error) {
      if (this.active && generation === this.generation) this.el.replaceChildren(
        h('p', { class: 'pub-problem', role: 'alert' }, error instanceof ApiError ? error.message : m.pub_agent_request_failed()),
        this.button(m.common_retry(), () => void this.load()), this.button(m.pub_agent_request_back(), () => this.d.go('#/publish')));
    }
  }
  private unavailable(): void {
    this.view = null;
    this.el.replaceChildren(h('p', { class: 'pub-problem', role: 'alert' }, m.pub_agent_request_unavailable()), this.button(m.pub_agent_request_back(), () => this.d.go('#/publish')));
  }
  private render(): void {
    const view = this.view;
    if (!view || !this.active) return;
    if (view.status === 'expired' || view.status === 'stale' || view.status === 'pending' && expired(view)) { this.unavailable(); return; }
    const heading = h('h2', { tabindex: '-1' }, m.pub_agent_request_title());
    const actions = h('div', { class: 'pub-agent-request__actions' });
    this.el.replaceChildren(heading, h('p', {}, m.pub_agent_request_body()), settings(view.input));
    if (view.status === 'pending') {
      const time = new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(view.expiresAt));
      this.el.append(h('p', { class: 'pub-ssh-note' }, m.pub_agent_request_expires({ time })),
        h('p', {}, m.pub_agent_request_owner_steps()), h('p', {}, m.pub_agent_request_no_publish()));
      let consent = false;
      const apply = this.button(m.pub_agent_request_apply(), () => { if (!isFtp(view.input) || consent) void this.perform('apply', consent); }, true);
      if (isFtp(view.input)) {
        const checkbox = h('input', { type: 'checkbox' });
        checkbox.addEventListener('change', () => { consent = checkbox.checked; apply.disabled = !consent; });
        this.el.append(h('label', { class: 'pub-agent-request__check' }, checkbox, h('span', {}, m.publish_files_plain_confirm())));
        apply.disabled = true;
      }
      actions.append(apply, this.button(m.pub_agent_request_reject(), () => void this.perform('reject', false)));
    } else {
      const text = view.status === 'applied' ? m.pub_agent_request_applied() : view.status === 'rejected' ? m.pub_agent_request_rejected() : view.status === 'applying' ? m.pub_agent_request_applying_state() : m.pub_agent_request_attention();
      this.el.append(h('p', { role: 'status' }, text));
      const next = setupUrl(view);
      if (next && view.status !== 'rejected') actions.append(this.button(m.pub_agent_request_continue(), () => this.d.go(next), true));
      if (view.status === 'applying') actions.append(this.button(m.pub_agent_request_check(), () => void this.load()));
    }
    actions.append(this.button(m.pub_agent_request_back(), () => this.d.go('#/publish')));
    this.el.append(actions); heading.focus({ preventScroll: true });
  }
  private async perform(action: 'apply' | 'reject', ftpConsent: boolean): Promise<void> {
    const view = this.view;
    if (!this.active || this.busy || !view || view.status !== 'pending') return;
    if (expired(view)) { this.unavailable(); return; }
    const generation = this.generation;
    const current = () => this.active && generation === this.generation && this.view?.id === view.id;
    this.busy = true;
    for (const control of this.el.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input')) control.disabled = true; // i18n-ignore: CSS selector
    this.el.append(h('p', { role: 'status' }, m.pub_agent_request_applying()));
    try {
      const result = action === 'reject'
        ? await this.d.client.rejectPublishSetupRequest(view.projectId, view.id, view.requestHash)
        : isFtp(view.input) && ftpConsent
          ? await this.d.client.applyPublishSetupRequest(view.projectId, view.id, view.requestHash, { allowPlainFtp: true })
          : await this.d.client.applyPublishSetupRequest(view.projectId, view.id, view.requestHash);
      if (!current()) return;
      this.busy = false;
      if (!this.valid(result) || result.requestHash !== view.requestHash) { this.unavailable(); return; }
      this.view = result; this.render();
    } catch {
      if (current()) { this.busy = false; await this.load(); }
    } finally { if (current()) this.busy = false; }
  }
}
