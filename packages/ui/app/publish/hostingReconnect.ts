/**
 * The Orqestria server panel on the Publish page (plan steps A1 and A3): connect this computer to
 * the orqestria.com account once, see the licence's free server places and the project's own
 * server, connect a project to one of the licence's servers, and publish a version to the
 * project's server or to a new one (hostingFlow.ts). Reconnecting starts no release; taking a
 * server from another project asks first, and a copied folder is told to take its own link. After
 * the person went to buy a place, coming back to the window looks at the servers again.
 *
 * Layout: the title with the free places beside it, one muted lead line, the servers as rows of one
 * list (address, state, action), and the panel's actions last. Confirming this computer is a
 * sequence, so it reads as numbered steps.
 */
import { getLocale, m } from '@orqestria/i18n';
import { ApiError, type HostingProjectView, type HostingTargetView, type OrqestriaClient } from '../../src/client/api';
import { h } from '../../src/dom';
import { HostingReleaseFlow } from './hostingFlow';

const LINK_REL = 'noopener noreferrer'; // i18n-ignore: a link attribute
const LICENCE_BUY_URL = 'https://orqestria.com/price'; // i18n-ignore: an address

const STATE_TEXT: Record<HostingTargetView['state'], () => string> = {
  reserved: () => m.publish_hosting_state_reserved(),
  provisioning: () => m.publish_hosting_state_provisioning(),
  live: () => m.publish_hosting_state_live(),
  stopped: () => m.publish_hosting_state_stopped(),
  archived: () => m.publish_hosting_state_archived(),
  unknown: () => m.publish_hosting_state_unknown(),
};

/** The dot colour of `.pub-state` that repeats each server state's word. */
const STATE_DOT: Record<HostingTargetView['state'], string> = {
  reserved: 'ready', // i18n-ignore: a style hook
  provisioning: 'updating', // i18n-ignore: a style hook
  live: 'live', // i18n-ignore: a style hook
  stopped: 'needs_attention', // i18n-ignore: a style hook
  archived: 'archived', // i18n-ignore: a style hook
  unknown: 'unknown', // i18n-ignore: a style hook
};

const nameOf = (target: HostingTargetView): string => target.hostname ?? m.publish_hosting_unnamed();
const count = (value: number): string => new Intl.NumberFormat(getLocale()).format(value);
const reasonOf = (error: unknown): string | undefined => (error instanceof ApiError ? (error.details as { reason?: string } | null)?.reason : undefined);
const messageOf = (error: unknown): string => (error instanceof Error && error.message ? error.message : m.publish_hosting_failed());
const lead = (...text: string[]): HTMLElement => h('p', { class: 'pub-hosting__lead' }, text.join(' '));
const problemLine = (text: string): HTMLElement => h('p', { role: 'alert', class: 'pub-problem' }, text);
const actions = (...items: Node[]): HTMLElement => h('div', { class: 'pub-hosting__actions' }, ...items);

/** An alert that takes no room until it has something to say. */
function quietAlert(): HTMLElement {
  const alert = h('p', { role: 'alert', class: 'pub-problem' });
  alert.hidden = true;
  return alert;
}

function say(alert: HTMLElement, text: string): void {
  alert.textContent = text;
  alert.hidden = text === '';
}

export class HostingPanel {
  readonly el = h('section', { class: 'pub-panel pub-hosting', 'aria-labelledby': 'pub-hosting-title' });
  private readonly client: OrqestriaClient;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly openLicence: ((after?: () => void) => void) | undefined;
  private projectId: string | null = null;
  private generation = 0;
  private flow: HostingReleaseFlow | null = null;
  /** The panel offered to buy a place: coming back to the window looks again. */
  private buying = false;
  /** An action that needs a confirmed device key runs right after the person confirms this computer. */
  private afterConfirm: (() => void) | null = null;

  constructor(d: { client: OrqestriaClient; wait?: (ms: number) => Promise<void>; openLicence?: (after?: () => void) => void }) {
    this.client = d.client;
    this.wait = d.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.openLicence = d.openLicence;
    window.addEventListener('focus', () => {
      if (this.buying && this.el.isConnected && !this.flow) {
        this.buying = false;
        this.reload();
      }
    });
  }

  /** Shows the panel for the project; `release` opens the release at once, as the host picker asks. */
  async show(projectId: string, options: { release?: boolean } = {}): Promise<void> {
    // The page reads itself again now and then, and the host picker may open the release again: a
    // release under way for this project goes on, and is followed again if the page was away.
    if (this.flow && projectId === this.projectId) {
      this.flow.resume();
      return;
    }
    this.flow?.stop();
    this.flow = null;
    this.projectId = projectId;
    const generation = ++this.generation;
    this.draw([h('p', { class: 'pub-hosting__lead', role: 'status' }, m.publish_hosting_loading())]);
    try {
      const view = await this.client.hostingView(projectId);
      if (generation !== this.generation) return;
      this.render(view);
      if (options.release) this.openFromPicker(view);
    } catch (error) {
      if (generation !== this.generation) return;
      this.draw([problemLine(messageOf(error)), actions(this.retryButton(() => void this.show(projectId)))]);
    }
  }

  /** The title, with the free places beside it when the licence has any, then the content. */
  private draw(content: Node[], aside?: Node): void {
    const head = h('div', { class: 'pub-hosting__head' }, h('h2', { id: 'pub-hosting-title' }, m.publish_hosting_title()), ...(aside ? [aside] : []));
    this.el.replaceChildren(head, ...content);
  }

  private reload(): void {
    if (this.projectId) void this.show(this.projectId);
  }

  /** The page is out of view: a release under way is not looked at until it is shown again. */
  pause(): void {
    this.flow?.pause();
  }

  /** The release the host picker asked for: to the project's server, else to a new one while a place is free. */
  private openFromPicker(view: HostingProjectView): void {
    this.el.scrollIntoView?.({ block: 'start' });
    if (!view.overview || view.project.copyOf) return;
    const own = view.project.targets[0];
    if (own) {
      if (!this.locked(view, own)) this.startRelease(view, own);
    } else if (view.overview.quota.available > 0 && !this.locked(view)) {
      this.startRelease(view, null);
    }
  }

  /** Starts a release; if this computer is not yet confirmed, asks for confirmation first and then continues. */
  private startRelease(view: HostingProjectView, target: HostingTargetView | null): void {
    if (view.device.state !== 'registered') {
      this.afterConfirm = () => this.release(target);
      void this.startConnect();
      return;
    }
    this.release(target);
  }

  /** Whether a payment or admin lock on the licence or the server stops a release now. */
  private locked(view: HostingProjectView, target?: HostingTargetView): boolean {
    return Boolean(view.overview?.paymentLock || view.overview?.adminLock || target?.paymentLock || target?.adminLock);
  }

  /** Publishes the current version to the server, or to a new one. */
  private release(target: HostingTargetView | null): void {
    if (!this.projectId) return;
    this.flow?.stop();
    const flow = new HostingReleaseFlow({
      client: this.client, projectId: this.projectId, target, wait: this.wait,
      done: () => {
        if (this.flow !== flow) return;
        this.flow = null;
        this.reload();
      },
    });
    this.flow = flow;
    this.draw([flow.el]);
    void flow.start();
  }

  private render(view: HostingProjectView): void {
    if (!view.licenceId) {
      const buy = h('a', { class: 'cai-button cai-button--dark', href: LICENCE_BUY_URL, target: '_blank', rel: LINK_REL }, m.publish_hosting_buy_licence());
      buy.addEventListener('click', () => { this.buying = true; });
      const enter = this.openLicence ? [this.enterLicenceButton()] : [];
      return this.draw([lead(m.publish_hosting_no_licence()), lead(m.publish_hosting_specs()), actions(buy, ...enter)]);
    }
    if (view.device.state === 'store_unavailable') return this.draw([problemLine(m.publish_hosting_store_unavailable())]);
    if (view.device.state === 'pending' && view.device.challenge) return this.pending(view.device.fingerprint ?? '', view.device.challenge.accountUrl);
    if (view.device.state === 'registered' && !view.overview) {
      // A connected computer that cannot read its servers now is never offered a new connection:
      // that would replace a key that works.
      return this.draw([problemLine(view.problem?.message ?? m.publish_hosting_failed()), actions(this.retryButton(() => this.reload()))]);
    }
    const problem = view.problem ? [problemLine(view.problem.message)] : [];
    if (!view.overview) {
      return this.draw([...problem, lead(m.publish_hosting_connect_body()), lead(m.publish_hosting_specs()), actions(this.connectButton())]);
    }

    const { quota } = view.overview;
    const places = quota.entitled === 0
      ? undefined
      : h('span', { class: 'pub-hosting__places' }, m.publish_hosting_places({ available: count(quota.available), entitled: count(quota.entitled) }));
    const specs = lead(m.publish_hosting_specs());
    // Buying is the only way on without a place, so it is the primary action then. After a visit to
    // the shop, coming back to the window reads the servers again.
    const buy = quota.available === 0 ? [actions(this.buyLink(quota.entitled === 0))] : [];

    if (view.project.copyOf) {
      const separate = this.action(m.publish_hosting_separate(), () => this.client.hostingSeparate(this.projectId!));
      return this.draw([...problem, problemLine(m.publish_hosting_copy({ name: view.project.copyOf })), specs, actions(separate), ...buy], places);
    }
    if (view.project.targets.length > 0) {
      return this.draw([...problem, specs, this.list(view.project.targets.map((target) => this.row(target, this.releaseButton(view, target)))), ...buy], places);
    }
    // A free place takes a new server for this project: that is the way on, before reconnecting another.
    const fresh = quota.available > 0 && !this.locked(view) ? [actions(this.newServerButton(view))] : [];
    const others = view.overview.targets;
    if (others.length === 0) {
      return this.draw([...problem, lead(quota.entitled === 0 ? m.publish_hosting_no_places() : m.publish_hosting_project_none()), specs, ...fresh, ...buy], places);
    }
    const rows = others.map((target) => {
      // A takeover is a question for the person, not a failure: it opens under the server it is about.
      const question = h('div', { role: 'status', class: 'pub-hosting__question' });
      question.hidden = true;
      const alert = quietAlert();
      return this.row(target, this.reconnectButton(view, target, alert, question), question, alert);
    });
    return this.draw([...problem, lead(m.publish_hosting_project_none(), m.publish_hosting_choose()), specs, this.list(rows), ...fresh, ...buy], places);
  }

  private enterLicenceButton(): HTMLButtonElement {
    const button = h('button', { type: 'button', class: 'cai-button' }, m.publish_hosting_enter_licence());
    button.addEventListener('click', () => this.openLicence?.(() => this.reload()));
    return button;
  }

  /**
   * Buying places goes through a link orqestria.com makes for this licence, used once: the button
   * asks for it, then the link opens the purchase on orqestria.com. Coming back reads the servers again.
   */
  private buyLink(primary: boolean): HTMLElement {
    const style = primary ? 'cai-button cai-button--dark' : 'cai-button';
    const ask = h('button', { type: 'button', class: style }, m.publish_hosting_buy());
    const alert = quietAlert();
    const holder = h('div', { class: 'pub-hosting__buy' }, ask, alert);
    ask.addEventListener('click', async () => {
      ask.disabled = true;
      try {
        const { checkoutUrl } = await this.client.hostingCheckout();
        const link = h('a', { class: style, href: checkoutUrl, target: '_blank', rel: LINK_REL }, m.publish_hosting_buy_continue()) as HTMLAnchorElement;
        link.addEventListener('click', () => { this.buying = true; });
        holder.replaceChildren(link);
        link.focus();
      } catch (error) {
        ask.disabled = false;
        say(alert, messageOf(error));
      }
    });
    return holder;
  }

  private releaseButton(view: HostingProjectView, target: HostingTargetView): HTMLButtonElement {
    const button = h('button', { type: 'button', class: 'cai-button cai-button--dark', 'aria-label': m.publish_hosting_release_label({ name: nameOf(target) }) }, m.publish_hosting_release_here());
    // A lock is shown beside the server's state; while it holds, nothing new is published.
    button.disabled = this.locked(view, target);
    button.addEventListener('click', () => this.startRelease(view, target));
    return button;
  }

  private newServerButton(view: HostingProjectView): HTMLButtonElement {
    const button = h('button', { type: 'button', class: 'cai-button cai-button--dark' }, m.publish_hosting_release_new());
    button.addEventListener('click', () => this.startRelease(view, null));
    return button;
  }

  private list(rows: HTMLElement[]): HTMLElement {
    return h('ul', { class: 'pub-hosting__list' }, ...rows);
  }

  /** One server: its address (a link once it is live), its state, and what can be done with it. */
  private row(target: HostingTargetView, action?: Node, ...below: Node[]): HTMLElement {
    const name = target.hostname && target.state === 'live'
      ? h('a', { class: 'pub-hosting__name', href: `https://${target.hostname}`, target: '_blank', rel: LINK_REL }, target.hostname)
      : h('span', { class: 'pub-hosting__name' }, nameOf(target));
    const pause = target.paymentLock ? m.publish_hosting_payment_paused() : target.adminLock ? m.publish_hosting_admin_paused() : null;
    const state = h('span', { class: 'pub-state', 'data-state': pause ? 'needs_attention' : STATE_DOT[target.state] }, STATE_TEXT[target.state]());
    const facts = h('div', { class: 'pub-hosting__facts' }, state, ...(pause ? [h('span', { class: 'pub-hosting__pause' }, pause)] : []));
    return h('li', { class: 'pub-hosting__server' },
      h('div', { class: 'pub-hosting__server-main' }, name, facts), ...(action ? [action] : []), ...below);
  }

  private retryButton(run: () => void): HTMLButtonElement {
    const retry = h('button', { type: 'button', class: 'cai-button' }, m.common_retry());
    retry.addEventListener('click', run);
    return retry;
  }

  private async startConnect(alert?: HTMLElement, button?: HTMLButtonElement): Promise<void> {
    if (button) button.disabled = true;
    try {
      const request = await this.client.hostingConnect();
      this.pending(request.fingerprint, request.accountUrl);
    } catch (error) {
      if (button) button.disabled = false;
      if (alert) {
        if (!alert.isConnected) button?.parentElement?.before(alert);
        say(alert, messageOf(error));
      } else {
        this.draw([problemLine(messageOf(error)), actions(this.retryButton(() => this.reload()))]);
      }
    }
  }

  private connectButton(): HTMLButtonElement {
    const connect = h('button', { type: 'button', class: 'cai-button cai-button--dark' }, m.publish_hosting_connect());
    const alert = quietAlert();
    connect.addEventListener('click', () => void this.startConnect(alert, connect));
    return connect;
  }

  /** Confirming this computer: open the licence, compare the key, type the code shown there. */
  private pending(fingerprint: string, accountUrl: string): void {
    const input = h('input', {
      id: 'pub-hosting-code', class: 'pub-input pub-hosting__code-input', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '9',
      'aria-label': m.publish_hosting_code_label(),
    }) as HTMLInputElement;
    const alert = quietAlert();
    const confirm = h('button', { type: 'submit', class: 'cai-button cai-button--dark' }, m.publish_hosting_confirm());
    const form = h('form', { class: 'pub-hosting__code' }, input, confirm) as HTMLFormElement;
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      confirm.disabled = true;
      try {
        await this.client.hostingConfirm(input.value.trim());
        const next = this.afterConfirm;
        this.afterConfirm = null;
        if (next) next();
        else this.reload();
      } catch (error) {
        confirm.disabled = false;
        say(alert, messageOf(error));
      }
    });
    confirm.addEventListener('click', (event) => {
      event.preventDefault();
      form.dispatchEvent(new Event('submit', { cancelable: true }));
    });
    const restart = this.connectButton();
    restart.className = 'cai-button';
    restart.textContent = m.publish_hosting_restart();
    this.draw([
      h('ol', { class: 'pub-hosting__steps' },
        h('li', {}, h('div', {}, h('p', {}, m.publish_hosting_step_open()),
          h('a', { class: 'cai-button', href: accountUrl, target: '_blank', rel: LINK_REL }, m.publish_hosting_open_account()))),
        h('li', {}, h('div', {}, h('p', {}, m.publish_hosting_step_key()), h('code', { class: 'pub-hosting__key' }, fingerprint))),
        h('li', {}, h('div', {}, h('p', {}, m.publish_hosting_step_code()), form, alert)),
      ),
      actions(restart),
    ]);
  }

  private reconnectButton(view: HostingProjectView, target: HostingTargetView, alert: HTMLElement, question: HTMLElement): HTMLButtonElement {
    const name = nameOf(target);
    const button = h('button', { type: 'button', class: 'cai-button', 'aria-label': m.publish_hosting_reconnect_label({ name }) }, m.publish_hosting_reconnect());
    const runReconnect = async () => {
      button.disabled = true;
      try {
        await this.client.hostingReconnect(this.projectId!, target.targetId, false);
        this.reload();
      } catch (error) {
        button.disabled = false;
        if (reasonOf(error) !== 'confirmation_required') {
          say(alert, messageOf(error));
          return;
        }
        const takeOver = this.action(m.publish_hosting_takeover_confirm(), () => this.client.hostingReconnect(this.projectId!, target.targetId, true));
        say(alert, '');
        question.replaceChildren(h('p', {}, m.publish_hosting_takeover({ name })), takeOver);
        question.hidden = false;
      }
    };
    button.addEventListener('click', () => {
      if (view.device.state !== 'registered') {
        this.afterConfirm = () => void runReconnect();
        void this.startConnect(alert, button);
        return;
      }
      void runReconnect();
    });
    return button;
  }

  /** A button that runs one request, then shows the panel again (or the request's error). */
  private action(label: string, run: () => Promise<unknown>): HTMLButtonElement {
    const button = h('button', { type: 'button', class: 'cai-button' }, label);
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await run();
        this.reload();
      } catch (error) {
        button.disabled = false;
        button.after(problemLine(messageOf(error)));
      }
    });
    return button;
  }
}
