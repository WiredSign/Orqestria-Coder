/**
 * Signing a CLI in from wherever Orqestria finds it signed out: the hub's card under a failed reply,
 * the topbar's CLI panel, the Dashboard and System. One flow per CLI, shared by every view, opens
 * the CLI's own sign-in (Terminal and the browser, as the setup assistant does) and watches for it
 * to finish. Orqestria never sees what is typed there.
 */
import { m } from '@orqestria/i18n';
import type { OrqestriaClient, SetupProviderId, SetupProviderState, SetupSignIn } from '../src/client/api';
import { h, icon } from '../src/dom';

const POLL_MS = 2_000;
const LIMIT_MS = 10 * 60_000;

const SETUP_PROVIDERS: ReadonlySet<string> = new Set<SetupProviderId>(['claude-code', 'codex', 'antigravity']);
export const isSetupProvider = (provider: string | null | undefined): provider is SetupProviderId => !!provider && SETUP_PROVIDERS.has(provider);

export type SignInFlow =
  | { state: 'opening' }
  | { state: 'waiting'; result: SetupSignIn; startedAt: number; checkError?: boolean }
  /** at: when it was seen; a failure after it needs a sign-in again. */
  | { state: 'signed_in'; at: number }
  | { state: 'expired' }
  | { state: 'error'; error: string };

export class CliSignIns {
  private readonly flows = new Map<SetupProviderId, SignInFlow>();
  private readonly timers = new Map<SetupProviderId, ReturnType<typeof setTimeout>>();
  private readonly listeners = new Set<(provider: SetupProviderId) => void>();

  constructor(readonly client: OrqestriaClient) {}

  flow(provider: SetupProviderId): SignInFlow | null {
    return this.flows.get(provider) ?? null;
  }

  /** Calls `listener` with the CLI whose sign-in moved on; the result stops it. */
  subscribe(listener: (provider: SetupProviderId) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start(provider: SetupProviderId): Promise<void> {
    this.stop(provider);
    this.set(provider, { state: 'opening' });
    try {
      const result = await this.client.setupSignIn(provider);
      this.set(provider, { state: 'waiting', result, startedAt: Date.now() });
      this.poll(provider);
    } catch (error) {
      this.set(provider, { state: 'error', error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Opens the CLI's sign-in in Terminal again, for a window that was closed. */
  reopen(provider: SetupProviderId): void {
    void this.client.setupSignIn(provider).catch(() => undefined);
  }

  cancel(provider: SetupProviderId): void {
    this.stop(provider);
    this.forget(provider);
  }

  /** Drops what the CLI's sign-in did, so the views start from what the runtime says again. */
  forget(provider: SetupProviderId): void {
    if (!this.flows.delete(provider)) return;
    this.emit(provider);
  }

  /** Checks the existing session; never starts another sign-in. */
  async check(provider: SetupProviderId, refresh = true): Promise<SetupProviderState | null> {
    const flow = this.flows.get(provider);
    if (flow?.state === 'waiting') this.stop(provider);
    const probed = await this.client.setupProbe(provider).catch(() => null);
    if (flow?.state !== 'waiting' || this.flows.get(provider) !== flow) return probed;
    if (probed?.signedIn && probed.authState !== 'error') this.set(provider, { state: 'signed_in', at: Date.now() });
    else {
      const checkError = !probed || probed.authState === 'error';
      if (refresh || checkError !== !!flow.checkError) this.set(provider, { ...flow, checkError });
      this.poll(provider);
    }
    return probed;
  }

  private set(provider: SetupProviderId, flow: SignInFlow): void {
    this.flows.set(provider, flow);
    this.emit(provider);
  }

  private emit(provider: SetupProviderId): void {
    for (const listener of [...this.listeners]) listener(provider);
  }

  private poll(provider: SetupProviderId): void {
    this.timers.set(provider, setTimeout(async () => {
      this.timers.delete(provider);
      const flow = this.flows.get(provider);
      if (flow?.state !== 'waiting') return;
      if (Date.now() - flow.startedAt > LIMIT_MS) return this.set(provider, { state: 'expired' });
      await this.check(provider, false);
    }, POLL_MS));
  }

  private stop(provider: SetupProviderId): void {
    clearTimeout(this.timers.get(provider));
    this.timers.delete(provider);
  }
}

const shared = new WeakMap<OrqestriaClient, CliSignIns>();

/** The sign-ins of the page: every view of one client shares them. */
export function cliSignIns(client: OrqestriaClient): CliSignIns {
  let signIns = shared.get(client);
  if (!signIns) shared.set(client, (signIns = new CliSignIns(client)));
  return signIns;
}

/** Draws `el`'s contents, and again each time the CLI's sign-in moves on while `el` is on the page. */
export function drawLive(signIns: CliSignIns, provider: SetupProviderId, el: HTMLElement, draw: () => Node[]): HTMLElement {
  el.replaceChildren(...draw());
  const stop = signIns.subscribe((changed) => {
    if (changed !== provider) return;
    // Drawn again by its view meanwhile: this copy is gone for good.
    if (!el.isConnected) return void stop();
    el.replaceChildren(...draw());
  });
  return el;
}

/** A text with values in it shown as code: the command, the host. */
export function withCode(text: string, ...codes: string[]): Array<Node | string> {
  let parts: Array<Node | string> = [text];
  for (const code of codes) {
    parts = parts.flatMap((part): Array<Node | string> => {
      if (typeof part !== 'string') return [part];
      const at = part.indexOf(code);
      return at < 0 ? [part] : [part.slice(0, at), h('code', {}, code), part.slice(at + code.length)];
    });
  }
  return parts;
}

/** Terminal Again, Copy Command and Cancel while a sign-in waits for the person. */
export function waitingActions(signIns: CliSignIns, provider: SetupProviderId, result: SetupSignIn, labels: { again: string; copy: string; copied: string; cancel: string }, linkClass: string): HTMLElement[] {
  const acts: HTMLElement[] = [];
  const flow = signIns.flow(provider);
  if (flow?.state === 'waiting' && flow.checkError) {
    const check = h('button', { type: 'button', class: linkClass }, icon('bx-refresh'), m.setup_check_again());
    check.addEventListener('click', () => { check.disabled = true; void signIns.check(provider); });
    acts.push(check);
  }
  if (result.opened) {
    const reopen = h('button', { type: 'button', class: linkClass }, icon('bx-terminal'), labels.again);
    reopen.addEventListener('click', () => signIns.reopen(provider));
    acts.push(reopen);
  }
  const copy = h('button', { type: 'button', class: linkClass }, icon('bx-copy'), labels.copy);
  copy.addEventListener('click', () => {
    void navigator.clipboard?.writeText(result.command).then(() => copy.replaceChildren(icon('bx-check'), labels.copied)).catch(() => undefined);
  });
  const cancel = h('button', { type: 'button', class: `${linkClass} cli-signin__cancel` }, labels.cancel);
  cancel.addEventListener('click', () => signIns.cancel(provider));
  acts.push(copy, cancel);
  return acts;
}

/**
 * The sign-in of a CLI that is not signed in, as a small block for the topbar panel, the Dashboard
 * and System: a button, then what to do in Terminal and the browser, then that it is done.
 * `onSignedIn` runs once the CLI is signed in, for the view to read the runtime's state again.
 */
export function signInControl(signIns: CliSignIns, provider: SetupProviderId, options: { onSignedIn?: () => void; onCheckFailed?: () => void; recheck?: HTMLElement } = {}): HTMLElement {
  let wasSignedIn = signIns.flow(provider)?.state === 'signed_in';
  const initial = signIns.flow(provider);
  let wasCheckFailed = initial?.state === 'waiting' && !!initial.checkError;
  const draw = (): Node[] => {
    const flow = signIns.flow(provider);
    const checkFailed = flow?.state === 'waiting' && !!flow.checkError;
    if (checkFailed && !wasCheckFailed) queueMicrotask(() => options.onCheckFailed?.());
    wasCheckFailed = checkFailed;
    if (flow?.state === 'signed_in') {
      if (!wasSignedIn) {
        wasSignedIn = true;
        queueMicrotask(() => options.onSignedIn?.());
      }
      return [h('p', { class: 'cli-signin__done', role: 'status' }, icon('bxs-check-circle'), m.setup_status_signed_in())];
    }
    wasSignedIn = false;
    if (flow?.state === 'waiting') {
      const { command, host, opened } = flow.result;
      return [
        ...(flow.checkError ? [h('p', { class: 'cli-signin__error', role: 'alert' }, m.setup_auth_check_failed_note())] : []),
        h('p', { class: 'cli-signin__text', role: 'status' },
          h('span', { class: 'cli-signin__spinner', 'aria-hidden': 'true' }),
          ...withCode(opened ? m.setup_signin_terminal({ command, host }) : m.setup_signin_manual({ command, host }), command, host)),
        h('div', { class: 'cli-signin__acts' }, ...waitingActions(signIns, provider, flow.result,
          { again: m.setup_open_terminal_again(), copy: m.setup_copy_command(), copied: m.setup_copied(), cancel: m.setup_cancel() }, 'cli-signin__link')),
      ];
    }
    const opening = flow?.state === 'opening';
    const start = h('button', { type: 'button', class: 'cli-signin__button' }, icon(opening ? 'bx-loader-alt' : 'bx-log-in', opening ? 'bx-spin' : ''), opening ? m.setup_signin_opening() : m.setup_sign_in());
    start.disabled = opening;
    start.addEventListener('click', () => void signIns.start(provider));
    return [
      ...(options.recheck ? [options.recheck] : []),
      ...(flow?.state === 'expired' ? [h('p', { class: 'cli-signin__note', role: 'status' }, m.setup_signin_expired())] : []),
      ...(flow?.state === 'error' ? [h('p', { class: 'cli-signin__error', role: 'alert' }, flow.error)] : []),
      start,
    ];
  };
  return drawLive(signIns, provider, h('div', { class: 'cli-signin', 'data-cli-signin': provider }), draw);
}

/**
 * A CLI whose sign-in check failed: the retry, and the sign-in itself, since the check may have failed
 * only for want of a login. While a sign-in waits, its own Check Again is the one shown.
 */
export function failedCheckControl(signIns: CliSignIns, provider: SetupProviderId, onResolved: () => void): HTMLElement {
  return signInControl(signIns, provider, { onSignedIn: onResolved, onCheckFailed: onResolved, recheck: authCheckControl(signIns, provider, onResolved) });
}

/** Retry an authentication check without opening the CLI's login flow. */
export function authCheckControl(signIns: CliSignIns, provider: SetupProviderId, onChecked: () => void): HTMLElement {
  const error = h('p', { class: 'cli-signin__error', role: 'alert', hidden: true });
  const button = h('button', { type: 'button', class: 'cli-signin__button' }, icon('bx-refresh'), m.setup_check_again());
  button.addEventListener('click', async () => {
    button.disabled = true;
    error.hidden = true;
    const result = await signIns.check(provider);
    button.disabled = false;
    if (!result || result.authState === 'error') {
      error.textContent = m.setup_auth_check_failed_note();
      error.hidden = false;
    } else onChecked();
  });
  return h('div', { class: 'cli-signin' }, error, button);
}

const INSTALL_POLL_MS = 1_500;

/**
 * The install of a CLI that is not on this machine, as the setup assistant runs it: a button, the
 * installer's progress, then the CLI checked again. Used where Orqestria shows a CLI as not installed
 * (Dashboard, System), so a lost or never-installed CLI comes back without the setup assistant.
 * `onInstalled` runs once the install finished, for the view to read the runtime's state again.
 */
export function installControl(signIns: CliSignIns, provider: SetupProviderId, onInstalled: () => void): HTMLElement {
  const { client } = signIns;
  const el = h('div', { class: 'cli-signin', 'data-cli-install': provider });
  const show = (state: 'idle' | 'running' | 'failed', error?: string) => {
    if (state === 'running') {
      el.replaceChildren(h('p', { class: 'cli-signin__text', role: 'status' }, h('span', { class: 'cli-signin__spinner', 'aria-hidden': 'true' }), m.setup_installing()));
      return;
    }
    const start = h('button', { type: 'button', class: 'cli-signin__button' }, icon('bx-download'), state === 'failed' ? m.setup_try_again() : m.setup_install());
    start.addEventListener('click', () => void run());
    el.replaceChildren(...(state === 'failed' ? [h('p', { class: 'cli-signin__error', role: 'alert' }, error || m.setup_install_failed())] : []), start);
  };
  const poll = (): void => {
    setTimeout(async () => {
      if (!el.isConnected) return;
      const job = await client.setupInstallJob(provider).catch(() => null);
      if (job?.state === 'running') return poll();
      if (job?.state === 'succeeded') {
        await client.setupProbe(provider).catch(() => null);
        onInstalled();
        return;
      }
      show('failed', job?.error ?? undefined);
    }, INSTALL_POLL_MS);
  };
  const run = async () => {
    show('running');
    try {
      await client.setupInstall(provider);
      poll();
    } catch (error) {
      show('failed', error instanceof Error ? error.message : String(error));
    }
  };
  show('idle');
  // An install started elsewhere (the setup assistant, another view) is followed, not started again.
  void client.setupInstallJob(provider).then((job) => { if (job?.state === 'running' && el.isConnected) { show('running'); poll(); } }, () => undefined);
  return el;
}
