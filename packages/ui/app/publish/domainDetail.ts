/**
 * A domain's detail (Task 10, spec §4.3, design §9.5) at `#/publish/domains/<bindingId>`, and the
 * domains of an environment at `#/publish/domains/target/<targetId>` (the card's Manage Domain).
 *
 * The detail shows the domain, its primary address and the www handling, the registrar and the DNS
 * host, the linked environment, the ownership, DNS and HTTPS states on lines of their own (acceptance
 * 10), the last check, and the expiry with its source (RDAP) or **Not known**; auto-renew of a domain
 * registered elsewhere is always **Not known** (M2-7). A change that runs, or one that failed, is said
 * with a link to its run.
 *
 * Its actions:
 * - **Check Again** asks the server to check (and look the domain up) again;
 * - **View DNS Plan** opens the whole DNS table in place, the email records as lines that stay;
 * - **Make Primary** makes another domain of the environment its primary (no plan), or, on the primary
 *   apex, turns which of the apex and its www is the address (**Make www.pelda.hu Primary**): once the
 *   domain is connected that is a redirect plan, shown here and approved with a click;
 * - **Disconnect…** asks first (`confirmAction`): it only removes the domain from this Vercel project,
 *   it does not cancel the registration and it does not change the domain's DNS records (Review Focus
 *   5). Approving it makes the disconnect plan, approves exactly that plan and starts it; a plan that is
 *   blocked says why in the dialog and nothing is approved.
 *
 * `domain.binding_changed` of the domain reads it again and draws it in place.
 */
import { getLocale, m } from '@orqestria/i18n';
import { ApiError, type OrqestriaClient, type ServerEvent } from '../../src/client/api';
import { h, icon } from '../../src/dom';
import { confirmAction, type ConfirmControls } from '../../src/render/confirmDialog';
import { renderDnsTable } from './dnsTable';
import { renderDomainStates } from './domainFlow';
import { envName, renderPlanPanel } from './overview';
import { renderPlanSummary } from './planSummary';
import { bindingStateText, editsPublishSetup, momentText, reasonText } from './texts';
import type { DeploymentPlan, DomainBindingView, Environment, PublishOverview, TargetView } from './types';

export interface DomainDetailDeps {
  client: OrqestriaClient;
  go: (hash: string) => void;
}

/** An event's burst is read once. */
const RELOAD_MS = 200;

const errorText = (error: unknown): string => (error instanceof ApiError || error instanceof Error ? error.message : String(error));
const reasonOf = (error: unknown): unknown =>
  error instanceof ApiError && typeof error.details === 'object' && error.details !== null ? (error.details as { reason?: unknown }).reason : undefined;
const runLink = (runId: string): string => `#/publish/runs/${encodeURIComponent(runId)}`;
const setupLink = (bindingId: string): string => `#/publish/domains/${encodeURIComponent(bindingId)}/setup`;

/** A date of the registrar's (the expiry), in the page's language. */
function dateText(iso: string): string | null {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleDateString(getLocale(), { dateStyle: 'medium' });
}

/** How the apex and its www answer (M2-5), or that a subdomain is connected alone. */
export function wwwText(binding: DomainBindingView): string {
  if (binding.kind !== 'apex') return m.publish_domain_www_none();
  const [apex, www] = [binding.hosts[0] ?? binding.host, binding.hosts[1] ?? `www.${binding.host}`];
  // The apex stays with the current host for its mail (R24): it does not redirect, whatever Vercel is set to do.
  if (binding.apexMail === 'kept') return m.publish_domain_www_apex_kept({ apex, www });
  return binding.wwwMode === 'to_www' ? m.publish_domain_www_to_www({ apex, www }) : m.publish_domain_www_to_apex({ apex, www });
}

/** The state of a domain in a word, as a small badge with its tone (the word says what the colour does). */
export function domainBadge(binding: DomainBindingView): HTMLElement {
  const state = bindingStateText(binding);
  return h('span', { class: 'pub-domain-badge', 'data-tone': state.tone }, state.text);
}

export class DomainDetail {
  readonly el: HTMLElement;
  private readonly d: DomainDetailDeps;
  private readonly body: HTMLElement;
  private readonly polite: HTMLElement;
  private readonly assertive: HTMLElement;
  private projectId: string | null = null;
  private binding: DomainBindingView | null = null;
  private environment: Environment = 'live';
  /** The domain's environment as the overview has it: its account (for the plans), its domain run, its address. */
  private target: TargetView | null = null;
  private visible = false;
  private busy = false;
  private loads = 0;
  private showPlan = false;
  /** A plan (Make Primary's redirect) is on the page instead of the domain: events do not draw over it. */
  private planOpen = false;
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(deps: DomainDetailDeps) {
    this.d = deps;
    this.body = h('div', { class: 'pub-detail__body' });
    this.polite = h('div', { class: 'visually-hidden', role: 'status', 'aria-live': 'polite' });
    this.assertive = h('div', { class: 'pub-run__assertive', role: 'alert', 'aria-live': 'assertive' });
    this.el = h('section', { class: 'pub-detail', 'aria-label': m.publish_domain_detail_label() }, this.assertive, this.body, this.polite);
  }

  async show(projectId: string, bindingId: string): Promise<void> {
    const fresh = this.binding?.id !== bindingId || this.projectId !== projectId;
    this.visible = true;
    this.projectId = projectId;
    this.planOpen = false;
    if (fresh) {
      this.binding = null;
      this.showPlan = false;
      this.assertive.replaceChildren();
      this.body.replaceChildren(h('p', { class: 'pub-working', role: 'status' }, h('span', { class: 'pub-spinner', 'aria-hidden': 'true' }), m.common_loading()));
    }
    const load = ++this.loads;
    try {
      const [binding, overview] = await Promise.all([
        this.d.client.domainBinding(bindingId),
        this.d.client.publishOverview(projectId).catch(() => null),
      ]);
      if (load !== this.loads || !this.visible) return;
      this.binding = binding;
      this.target = overview?.targets.find((target) => target.id === binding.targetId) ?? null;
      this.environment = this.target?.environment ?? 'live';
      this.render(true);
    } catch (error) {
      if (load !== this.loads) return;
      this.assertive.replaceChildren(h('p', { class: 'pub-problem' }, errorText(error)));
    }
  }

  hide(): void {
    this.visible = false;
    clearTimeout(this.reloadTimer);
  }

  onEvent(event: ServerEvent): void {
    const binding = this.binding;
    if (!this.visible || !binding || event.projectId !== this.projectId) return;
    const p = event.payload;
    const ours = (event.type === 'domain.binding_changed' && p.bindingId === binding.id)
      || (event.type === 'publish.run_state_changed' && typeof p.runId === 'string' && p.runId === binding.activeRunId);
    if (!ours) return;
    clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => void this.reload(), RELOAD_MS);
  }

  private async reload(): Promise<void> {
    const id = this.binding?.id;
    if (!id) return;
    const load = ++this.loads;
    try {
      const binding = await this.d.client.domainBinding(id);
      if (load !== this.loads || !this.visible) return;
      this.binding = binding;
      if (!this.planOpen) this.render(false);
    } catch {
      // The next event, or Check Again, reads it again.
    }
  }

  // ------------------------------------------------------------ drawing

  private render(focusTitle: boolean): void {
    const binding = this.binding;
    if (!binding || !this.visible) return;
    const focused = (document.activeElement as HTMLElement | null)?.dataset.focus;
    const title = h('h2', { id: 'pub-domain-detail-title', tabindex: '-1' }, binding.name);
    const fact = (cls: string, label: string, ...value: Array<Node | string | null>) =>
      h('div', { class: `pub-detail__fact ${cls}` }, h('dt', {}, label), h('dd', {}, ...value));
    const facts = binding.facts;
    const address = binding.tlsState === 'ok' ? h('a', { href: `https://${binding.address}`, target: '_blank', rel: 'noopener noreferrer' }, binding.address) : binding.address; // i18n-ignore: a URL scheme and link attributes
    const expires = facts?.registrar.expiresAt && facts.registrar.source === 'rdap' ? dateText(facts.registrar.expiresAt) : null;
    const dnsHost = facts?.dnsHost.name ?? (facts?.nameservers.length ? facts.nameservers.join(', ') : m.publish_domain_not_known());
    const check = binding.check;
    const lastCheck = check.checkedAt ? momentText(check.checkedAt) : m.publish_domain_detail_never_checked();
    const next = check.nextAt ? h('span', { class: 'pub-muted pub-detail__next' }, ` · ${m.publish_domain_detail_next_check({ time: momentText(check.nextAt) })}`) : null;

    const parts: Array<Node | null> = [
      h('header', { class: 'pub-run__head pub-detail__head' }, h('div', {}, title, h('p', { class: 'pub-muted pub-detail__env' }, envName(this.environment))), domainBadge(binding)),
      ...this.notes(binding),
      h('dl', { class: 'pub-detail__facts' },
        fact('pub-detail__address', m.publish_domain_detail_primary_address(), address,
          binding.primary ? null : h('span', { class: 'pub-muted pub-detail__not-primary' }, ` · ${m.publish_domain_detail_not_primary()}`)),
        fact('pub-detail__www', m.publish_domain_detail_www(), wwwText(binding)),
        fact('pub-detail__registrar', m.publish_domain_registrar(), facts?.registrar.name ?? m.publish_domain_not_known()),
        fact('pub-detail__dns-host', m.publish_domain_dns_host(), dnsHost),
        fact('pub-detail__environment', m.publish_plan_environment(), envName(this.environment)),
        fact('pub-detail__expires', m.publish_domain_detail_expires(), expires ? m.publish_domain_detail_expires_value({ date: expires }) : m.publish_domain_not_known()),
        // A registrar's auto-renew is never reported to Orqestria (M2-7).
        fact('pub-detail__auto-renew', m.publish_domain_detail_auto_renew(), m.publish_domain_not_known()),
        fact('pub-detail__last-check', m.publish_domain_detail_last_check(), lastCheck, next)),
      h('section', { class: 'pub-detail__states', 'aria-labelledby': 'pub-detail-states-title' },
        h('h3', { id: 'pub-detail-states-title' }, m.publish_domain_detail_states()), renderDomainStates(binding)),
      binding.detachedAt === null ? this.actions(binding) : h('div', { class: 'pub-detail__actions' }, this.button(m.shell_back_to_publish(), 'back', () => this.d.go('#/publish'), 'primary')),
      this.showPlan ? h('section', { class: 'pub-detail__plan', id: 'pub-detail-plan' }, renderDnsTable(binding.changes, binding.facts)) : null,
    ];
    this.body.replaceChildren(...parts.filter((part): part is Node => part !== null));
    if (focusTitle) title.focus();
    else if (focused) [...this.body.querySelectorAll<HTMLElement>('[data-focus]')].find((el) => el.dataset.focus === focused)?.focus();
  }

  /** What the person should know first: a change that runs, one that failed, a check that could not run, a watch that ended. */
  private notes(binding: DomainBindingView): HTMLElement[] {
    const notes: HTMLElement[] = [];
    if (binding.detachedAt !== null) notes.push(h('p', { class: 'pub-run__notice' }, m.publish_domain_gone_title({ domain: binding.name })));
    if (binding.activeRunId) {
      // A run that waits for the person says so (Minor 2); one that goes on is a quiet line.
      const run = this.target?.domainRun?.id === binding.activeRunId ? this.target.domainRun : null;
      const said = run?.state === 'needs_decision' ? m.publish_domain_needs_decision() : m.publish_domain_running_note();
      notes.push(h('p', { class: 'pub-card__run', role: 'status', 'data-state': run?.state ?? 'running' }, h('span', {}, said), ' ', h('a', { href: runLink(binding.activeRunId) }, m.publish_card_view_run())));
    } else if (binding.lastChange?.outcome === 'failed') {
      const reason = reasonText(binding.lastChange.reason ?? 'unknown', binding.lastChange.params ?? {}).text;
      notes.push(h('p', { class: 'pub-card__run', 'data-state': 'failed' },
        h('span', {}, `${m.publish_domain_change_failed()} ${reason}`), ' ', binding.lastRunId ? h('a', { href: runLink(binding.lastRunId) }, m.publish_card_view_run()) : null));
    }
    // The apex already answers with Vercel's value while the mail goes through it: the mail is already lost to Vercel (Ruling 25).
    if (binding.apexMail === 'at_vercel' && binding.detachedAt === null) notes.push(h('p', { class: 'pub-problem', role: 'status' }, m.publish_domain_mail_at_vercel({ domain: binding.name })));
    if (binding.check.couldNotCheck) notes.push(h('p', { class: 'pub-muted' }, m.publish_domain_could_not_check_line()));
    else if (binding.check.throughNetwork) notes.push(h('p', { class: 'pub-muted' }, m.publish_domain_checked_through_network()));
    const working = binding.dnsState === 'ok' && binding.tlsState === 'ok';
    // Only once 48 hours have passed (I4): a watch with nothing to check yet has not stopped after two days.
    if (!working && binding.check.watchOver === true && binding.detachedAt === null) notes.push(h('p', { class: 'pub-muted' }, m.publish_domain_watch_over()));
    return notes;
  }

  private button(label: string, focus: string, onClick: () => void, tone: 'plain' | 'primary' = 'plain', iconName?: string): HTMLButtonElement {
    const el = h('button', { type: 'button', class: tone === 'primary' ? 'cai-button cai-button--dark' : 'cai-button', 'data-focus': focus }, iconName ? icon(iconName) : null, label);
    el.disabled = this.busy;
    el.addEventListener('click', onClick);
    return el;
  }

  private actions(binding: DomainBindingView): HTMLElement {
    const items: HTMLElement[] = [];
    const done = binding.attachState === 'attached' && binding.dnsState === 'ok' && binding.tlsState === 'ok';
    // The ownership TXT in place: the next step is to connect the domain again (I4), from its setup.
    const onward = binding.ownershipInPlace ? m.publish_domain_connect_again({ domain: binding.name }) : m.publish_card_continue_setup();
    if (!done && !binding.activeRunId) items.push(this.button(onward, 'setup', () => this.d.go(setupLink(binding.id)), 'primary', 'bx-right-arrow-alt'));
    items.push(this.button(m.publish_action_check_again(), 'check', () => void this.checkAgain(), 'plain', 'bx-refresh'));
    const plan = this.button(this.showPlan ? m.publish_domain_hide_plan() : m.publish_domain_view_plan(), 'plan', () => {
      this.showPlan = !this.showPlan;
      this.render(false);
    }, 'plain', 'bx-table');
    plan.setAttribute('aria-expanded', this.showPlan ? 'true' : 'false');
    plan.setAttribute('aria-controls', 'pub-detail-plan');
    items.push(plan);
    const primary = this.primaryAction(binding);
    if (primary) items.push(primary);
    items.push(this.button(m.publish_domain_disconnect(), 'disconnect', () => void this.disconnect(), 'plain', 'bx-unlink'));
    return h('div', { class: 'pub-detail__actions' }, ...items);
  }

  /**
   * Make Primary (M2-5): another domain of the environment becomes its primary; the primary apex turns
   * which of the apex and its www is the address. A primary subdomain has nothing to turn.
   */
  private primaryAction(binding: DomainBindingView): HTMLButtonElement | null {
    if (!binding.primary) return this.button(m.publish_domain_make_primary(), 'primary', () => void this.makePrimary(binding, undefined), 'plain', 'bx-star');
    if (binding.kind !== 'apex') return null;
    const toWww = binding.wwwMode !== 'to_www';
    const host = toWww ? (binding.hosts[1] ?? `www.${binding.host}`) : (binding.hosts[0] ?? binding.host);
    return this.button(m.publish_domain_make_host_primary({ host }), 'primary', () => void this.makePrimary(binding, toWww ? 'www' : 'apex'), 'plain', 'bx-transfer');
  }

  // ------------------------------------------------------------ doing

  private async checkAgain(): Promise<void> {
    const binding = this.binding;
    if (!binding || this.busy) return;
    this.busy = true;
    this.render(false);
    try {
      this.binding = await this.d.client.checkDomainBinding(binding.id);
      this.assertive.replaceChildren();
      this.polite.replaceChildren(h('p', {}, m.publish_domain_checking_again()));
    } catch (error) {
      this.assertive.replaceChildren(h('p', { class: 'pub-problem' }, errorText(error)));
    } finally {
      this.busy = false;
    }
    this.render(false);
  }

  private async makePrimary(binding: DomainBindingView, primary: 'apex' | 'www' | undefined): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.render(false);
    let plan: DeploymentPlan | null = null;
    try {
      const answer = primary === undefined ? await this.d.client.makeDomainPrimary(binding.id) : await this.d.client.makeDomainPrimary(binding.id, primary);
      this.binding = answer.binding;
      plan = answer.plan;
      this.assertive.replaceChildren();
      // Another domain became the primary; an apex turned before it is connected says so on its www line.
      if (!plan && primary === undefined) this.polite.replaceChildren(h('p', {}, m.publish_domain_made_primary({ domain: answer.binding.name, environment: envName(this.environment) })));
    } catch (error) {
      this.assertive.replaceChildren(h('p', { class: 'pub-problem' }, errorText(error)));
    } finally {
      this.busy = false;
    }
    if (!plan || primary === undefined) return this.render(false);
    // Connected already: the redirect plan that turns it, shown here for approval (a click, Ruling 90).
    const wwwMode = primary === 'www' ? 'to_www' : 'to_apex';
    const host = primary === 'www' ? (binding.hosts[1] ?? `www.${binding.host}`) : (binding.hosts[0] ?? binding.host);
    let first: DeploymentPlan | null = plan;
    this.planOpen = true;
    await renderPlanPanel(this.body, {
      client: this.d.client, target: this.target, environment: this.environment, kind: 'dns',
      title: m.publish_domain_redirect_title({ host }), primaryLabel: m.publish_domain_redirect_approve(), facts: binding.facts,
      // The plan Make Primary answered; one made again (it changed or ran out) is the same redirect.
      make: () => {
        const made = first;
        first = null;
        return made ? Promise.resolve(made) : this.d.client.createDomainPlan(binding.id, 'redirect', wwwMode);
      },
      go: this.d.go,
      onBlockerEdit: () => this.d.go(setupLink(binding.id)),
      onCancel: () => {
        this.planOpen = false;
        this.render(true);
      },
    });
  }

  /**
   * Disconnect… (Ruling 17): the `disconnect` plan is made first and shown in the confirm, under the sentence
   * that it only leaves this Vercel project, cancels no registration and changes no DNS record: what it removes
   * (both hosts of an apex), its warnings, and, for the primary domain, that the address goes back to the host's.
   * The confirm approves exactly that plan and starts it. A plan that changed or ran out meanwhile is made again
   * and shown, never approved by itself; a blocked one turns the confirm off and offers its one action.
   */
  private async disconnect(): Promise<void> {
    const binding = this.binding;
    if (!binding || this.busy) return;
    this.busy = true;
    this.render(false);
    let plan: DeploymentPlan;
    try {
      plan = await this.d.client.createDomainPlan(binding.id, 'disconnect');
      this.assertive.replaceChildren();
    } catch (error) {
      this.assertive.replaceChildren(h('p', { class: 'pub-problem' }, errorText(error)));
      return;
    } finally {
      this.busy = false;
      this.render(false);
    }
    let current = plan;
    let approved: string | null = null;
    let runId: string | null = null;
    let controls: ConfirmControls | null = null;
    const holder = h('div', { class: 'pub-disconnect' });
    const draw = (notice: string | null): void => {
      holder.replaceChildren(...this.disconnectPlan(binding, current, notice, controls));
      controls?.setConfirmDisabled(current.blockers.length > 0);
    };
    const remake = async (notice: string | null): Promise<string | null> => {
      try {
        current = await this.d.client.createDomainPlan(binding.id, 'disconnect');
        draw(notice);
        return null;
      } catch (error) {
        return errorText(error);
      }
    };
    this.remakeDisconnect = remake;
    const done = await confirmAction({
      tone: 'delete', iconName: 'bx-unlink', className: 'pub-disconnect-dialog',
      title: m.publish_domain_disconnect_title({ domain: binding.name }), body: m.publish_domain_disconnect_body({ domain: binding.name }),
      confirmLabel: m.publish_domain_disconnect_confirm(), busyLabel: m.publish_domain_disconnecting(), cancelLabel: m.common_cancel(),
      confirmDisabled: plan.blockers.length > 0,
      content: (given) => {
        controls = given;
        draw(null);
        return holder;
      },
      action: async () => {
        if (approved !== current.id) {
          try {
            await this.d.client.approvePublishPlan(current.id, current.planHash);
          } catch (error) {
            const reason = reasonOf(error);
            if (reason !== 'plan_changed' && reason !== 'plan_expired') return { ok: false, reason: errorText(error) };
            // Made again and shown; the person approves the new one (M1: never by itself).
            const notice = reason === 'plan_expired' ? m.publish_domain_plan_expired() : m.publish_domain_plan_changed();
            return { ok: false, reason: (await remake(notice)) ?? notice };
          }
          approved = current.id;
        }
        try {
          runId = (await this.d.client.startPublishRun(current.id, current.planHash)).id;
          return { ok: true };
        } catch (error) {
          return { ok: false, reason: errorText(error) };
        }
      },
    });
    this.remakeDisconnect = null;
    if (done && runId) this.d.go(runLink(runId));
  }

  /** Makes the disconnect plan in the open dialog again (a blocker's Try Again). */
  private remakeDisconnect: ((notice: string | null) => Promise<string | null>) | null = null;

  /** The disconnect plan as the dialog shows it: the plan summary without buttons of its own, and the primary's address line. */
  private disconnectPlan(binding: DomainBindingView, plan: DeploymentPlan, notice: string | null, controls: ConfirmControls | null): Node[] {
    const nodes: Node[] = [];
    if (binding.primary) {
      const url = this.target?.liveRelease?.url ?? null;
      let address: string | null = null;
      try {
        address = url ? new URL(url).host : null;
      } catch {
        address = null;
      }
      nodes.push(h('p', { class: 'pub-disconnect__primary' }, address ? m.publish_domain_disconnect_primary_note({ address }) : m.publish_domain_disconnect_primary_note_plain()));
    }
    nodes.push(renderPlanSummary(plan, {
      embedded: true, primaryLabel: m.publish_domain_disconnect_confirm(), onApprove: async () => undefined, onCancel: () => undefined,
      account: this.target?.account?.name ?? null, environment: this.environment, facts: binding.facts, notice,
      onBlockerAction: (kind, code) => {
        if (kind === 'retry') return void this.remakeDisconnect?.(null);
        controls?.cancel();
        this.d.go(kind === 'edit' && !editsPublishSetup(code) ? setupLink(binding.id) : `#/publish/setup/${this.environment}`);
      },
    }));
    return nodes;
  }
}

/**
 * The domains of an environment (the card's Manage Domain): each with its state, the primary marked,
 * and **Connect a Domain…**. Test keeps its test address (M2-1) and says so instead.
 */
export function renderDomainList(overview: PublishOverview, targetId: string, go: (hash: string) => void): HTMLElement {
  const target = overview.targets.find((candidate) => candidate.id === targetId);
  const environment = target?.environment ?? 'live';
  const domains = (overview.domains ?? []).filter((binding) => binding.targetId === targetId);
  const title = h('h2', { id: 'pub-domains-title', tabindex: '-1' }, m.publish_domains_title({ environment: envName(environment) }));
  if (environment !== 'live') {
    return h('section', { class: 'pub-domains', 'aria-labelledby': 'pub-domains-title' }, title, h('p', { class: 'pub-muted' }, m.publish_domain_live_only_note()));
  }
  const connect = h('button', { type: 'button', class: 'cai-button cai-button--dark' }, icon('bx-plus'), m.publish_domains_connect());
  connect.addEventListener('click', () => go(`#/publish/domains/new/${encodeURIComponent(targetId)}`));
  const list = domains.length
    ? h('ul', { class: 'pub-domains__list', 'aria-label': m.publish_domains_label() }, ...domains.map((binding) => h('li', { class: 'pub-domains__item' },
      h('a', { href: `#/publish/domains/${encodeURIComponent(binding.id)}`, class: 'pub-domains__name' }, binding.name),
      binding.primary ? h('span', { class: 'pub-mark' }, m.publish_domains_primary()) : null,
      h('span', { class: 'pub-spacer' }),
      domainBadge(binding))))
    : h('p', { class: 'pub-muted' }, m.publish_domains_none());
  return h('section', { class: 'pub-domains', 'aria-labelledby': 'pub-domains-title' },
    title, h('p', { class: 'pub-muted' }, m.publish_domains_body()), list, h('div', { class: 'pub-detail__actions' }, connect));
}
