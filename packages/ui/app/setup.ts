/**
 * The first-launch setup assistant: one question per screen, in the manner of Apple's Setup
 * Assistant (docs/superpowers/specs/2026-10-19-onboarding-design.md, mockup B). It connects the
 * person's subscriptions (installs and signs in the CLIs), creates or adds the first project,
 * seeds the team and hands over to the Agent Hub.
 */
import {
  ApiError, type OrqestriaClient, type SetupCompletion, type SetupCreatedProject, type SetupFolderInfo, type SetupInstallJob,
  type SetupProjectInput, type SetupProviderId, type SetupProviderState, type SetupSignIn, type SetupState, type SetupWelcome,
} from '../src/client/api';
import { getLocale, m } from '@orqestria/i18n';
import { h } from '../src/dom';
import { renderAvatar } from '../src/render/card';
import { baseName } from '../src/paths';
import { chooseProjectLocation, openFolderPicker, type PickedFolder } from './folderPicker';
import { createProjectTeamSelector, type ProjectTeamSelector } from './projectTeamPicker';
import { createProjectLeadCreation } from './projectLead';
import { createProjectFoundationPicker, type ProjectFoundationPicker } from './projectFoundationPicker';
import { templateName } from './projectSkills';

export interface SetupFinish {
  /** The project to select; null keeps the current one. */
  projectId: string | null;
  /** Text to put in the Agent Hub composer for the person to send. */
  draft: string | null;
}

export interface SetupOptions {
  client: OrqestriaClient;
  state: SetupState | SetupWelcome;
  onFinish: (result: SetupFinish) => void;
  onLater: () => void;
  /** Host navigation to the shared project chooser after provider setup is saved. */
  onProjectStart?: () => void;
  /** Runs as the free community edition: the welcome says so. */
  community?: boolean;
}

type Step = 'welcome' | 'subs' | 'install' | 'signin' | 'project' | 'ready';

interface Footer {
  back: boolean;
  primary: { label: string; disabled?: boolean; onClick: () => void } | null;
  secondary?: { label: string; onClick: () => void } | null;
}

const INSTALL_POLL_MS = 500;
const SIGN_IN_POLL_MS = 2_000;
const SIGN_IN_LIMIT_MS = 10 * 60_000;
const GIT_POLL_MS = 5_000;

/** The coordinator's name and a command: the same in every language. */
const CORTEX = 'Cortex'; // i18n-ignore: a name
const APT_GIT = 'sudo apt install git'; // i18n-ignore: a shell command
const GIT_DOWNLOAD_WINDOWS = 'https://git-scm.com/download/win'; // i18n-ignore: an address
const NEW_TAB_REL = 'noopener noreferrer'; // i18n-ignore: a rel value

const PLAN_TEXT: Record<SetupProviderId, () => string> = {
  'claude-code': m.setup_plan_claude,
  codex: m.setup_plan_chatgpt,
  antigravity: m.setup_plan_google,
};

// ---------------------------------------------------------------- inline line icons

type Shape = [tag: 'path' | 'circle' | 'rect' | 'line', attrs: Record<string, string | number>];
const SVG_NS = 'http://www.w3.org/2000/svg';

function svg(viewBox: string, cls: string, shapes: Shape[]): SVGSVGElement {
  const root = document.createElementNS(SVG_NS, 'svg');
  root.setAttribute('viewBox', viewBox);
  root.setAttribute('class', cls);
  root.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of shapes) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    root.appendChild(node);
  }
  return root;
}

export const GLYPHS = {
  stack: (): SVGSVGElement => svg('0 0 48 48', 'setup-glyph', [['rect', { x: 8, y: 17, width: 32, height: 23, rx: 5 }], ['path', { d: 'M12 11.5h24' }], ['path', { d: 'M16 6h16' }]]),
  download: (): SVGSVGElement => svg('0 0 48 48', 'setup-glyph', [['circle', { cx: 24, cy: 24, r: 18 }], ['path', { d: 'M24 14v19' }], ['path', { d: 'M16.5 26l7.5 7.5 7.5-7.5' }]]),
  person: (): SVGSVGElement => svg('0 0 48 48', 'setup-glyph', [['circle', { cx: 24, cy: 24, r: 18 }], ['circle', { cx: 24, cy: 20, r: 6 }], ['path', { d: 'M12.8 36.4c2.6-4.6 6.5-6.9 11.2-6.9s8.6 2.3 11.2 6.9' }]]),
  folder: (): SVGSVGElement => svg('0 0 48 48', 'setup-glyph', [['path', { d: 'M6 15a4 4 0 0 1 4-4h8.5l4 4H38a4 4 0 0 1 4 4v16a4 4 0 0 1-4 4H10a4 4 0 0 1-4-4z' }]]),
  shield: (cls = 'setup-glyph'): SVGSVGElement => svg('0 0 48 48', cls, [['path', { d: 'M24 5l15 5.5v11.5c0 9.5-6.4 16.8-15 21-8.6-4.2-15-11.5-15-21V10.5z' }], ['path', { d: 'M17.5 24.5l4.6 4.6 8.4-9' }]]),
  tick: (): SVGSVGElement => svg('0 0 12 12', 'setup-tick', [['path', { d: 'M2.5 6.2l2.3 2.3 4.7-5' }]]),
  spinner: (): SVGSVGElement => svg('0 0 16 16', 'setup-spinner', Array.from({ length: 12 }, (_, k): Shape => ['line', { x1: 8, y1: 1.6, x2: 8, y2: 4.6, transform: `rotate(${k * 30} 8 8)`, opacity: (0.25 + 0.75 * (k / 11)).toFixed(2) }])),
  disclosure: (): SVGSVGElement => svg('0 0 10 10', 'setup-disclosure__arrow', [['path', { d: 'M2 0l6 5-6 5z' }]]),
};

// ---------------------------------------------------------------- selection

/** Signed-in subscriptions start checked; with none, the installed ones; with nothing installed, all. */
/** The same folder name the server makes from a project name (setupProject.ts projectSlug). */
export function projectSlug(name: string): string {
  const slug = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'project';
}

/**
 * A location as the runtime's platform writes it, without a trailing slash, or `~`. The runtime
 * reads either slash on Windows; the folder is shown the way Windows writes it.
 */
function locationPath(location: string, windows: boolean): string {
  const typed = location.trim();
  return (windows ? typed.replace(/\//g, '\\').replace(/\\+$/, '') : typed.replace(/\/+$/, '')) || '~';
}

/** The folder a new project named `name` gets under `location`. */
export function newProjectFolder(location: string, name: string, windows = false): string {
  return `${locationPath(location, windows)}${windows ? '\\' : '/'}${projectSlug(name)}`;
}

/** Under a new project's form: the folder Orqestria will make (or use) and whether a brief is saved. */
export function newProjectNote(form: { name: string; location: string; inPlace: boolean; description: string }, windows = false): string {
  const brief = form.description.trim();
  if (form.inPlace) {
    const location = locationPath(form.location, windows);
    return brief ? m.setup_will_use_brief({ path: location }) : m.setup_will_use({ path: location });
  }
  const where = newProjectFolder(form.location, form.name, windows);
  return brief ? m.setup_will_create_brief({ path: where }) : m.setup_will_create({ path: where });
}

const message = (error: unknown) => (error instanceof ApiError || error instanceof Error ? error.message : String(error));
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A message with one value in it shown as code: a command, a host, a folder. */
function withCode(text: string, code: string): Array<Node | string> {
  const at = text.indexOf(code);
  return at < 0 ? [text] : [text.slice(0, at), h('code', {}, code), text.slice(at + code.length)];
}

const formatNumber = (n: number) => n.toLocaleString(getLocale());
const formatList = (items: string[]) => new Intl.ListFormat(getLocale(), { type: 'conjunction' }).format(items);

function copy(text: string, button: HTMLButtonElement): void {
  void navigator.clipboard?.writeText(text).then(() => { button.textContent = m.setup_copied(); }).catch(() => undefined);
}

export function initialSelection(providers: SetupProviderState[]): Set<SetupProviderId> {
  const signedIn = providers.filter((p) => p.signedIn);
  if (signedIn.length) return new Set(signedIn.map((p) => p.id));
  const installed = providers.filter((p) => p.installed);
  return new Set((installed.length ? installed : providers).map((p) => p.id));
}

// ---------------------------------------------------------------- the assistant

class SetupAssistant {
  readonly element: HTMLElement;
  private readonly o: SetupOptions;
  private details: SetupState | null;
  private selected: Set<SetupProviderId>;
  /** Steps past welcome are reachable only after the actual checks return. */
  private get state(): SetupState {
    if (!this.details) throw new Error('Setup checks have not completed'); // i18n-ignore: programming error
    return this.details;
  }
  private step: Step = 'welcome';
  private readonly history: Step[] = [];
  private readonly main: HTMLElement;
  private readonly foot: HTMLElement;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private closed = false;
  /** Return takes the default button wherever focus is, as in a macOS sheet. */
  private readonly keyHandler = (event: KeyboardEvent) => this.onKey(event);
  // install
  private readonly jobs = new Map<SetupProviderId, SetupInstallJob>();
  private installing: SetupProviderId | null = null;
  private installQueue: SetupProviderId[] = [];
  private showLog = false;
  private gitWaiting = false;
  /** Which run of the Git polling is the current one; a stale chain stops when it wakes up. */
  private gitPoll = 0;
  /** Windows: winget's window could not be opened. */
  private gitFailed = false;
  // sign-in
  private readonly signIns = new Map<SetupProviderId, { result: SetupSignIn; startedAt: number; checkError?: boolean }>();
  private sheet: HTMLElement | null = null;
  // project
  private mode: 'new' | 'existing' = 'new';
  // inPlace: the location is an empty folder the person chose, which becomes the project folder itself.
  private readonly form = { name: '', nameAuto: true, templateId: '', location: '~/Projects', inPlace: false, description: '', folder: '', existingName: '', existingNameAuto: true, existingDescription: '', initGit: true };
  private folderInfo: SetupFolderInfo | null = null;
  private folderCheck = 0;
  private busy = false;
  private projectError: string | null = null;
  private created: SetupCreatedProject | null = null;
  private repositoryCreated: {id: string; name: string} | null = null;
  private repositoryIntent: {payload: string; key: string} | null = null;
  private openedProjectId: string | null = null;
  private readonly teamSelector: ProjectTeamSelector;
  private readonly leadSelector: ReturnType<typeof createProjectLeadCreation>;
  private readonly foundationPicker: ProjectFoundationPicker;
  // ready
  private completion: SetupCompletion | null = null;
  private completionError: string | null = null;

  constructor(options: SetupOptions) {
    this.o = options;
    this.details = 'providers' in options.state ? options.state : null;
    // Windows writes the home folder's path with backslashes; the runtime reads either.
    if (this.windows()) this.form.location = '~\\Projects';
    this.selected = this.details ? initialSelection(this.details.providers) : new Set();
    this.teamSelector = createProjectTeamSelector({
      client: options.client,
      variant: 'setup',
      onChange: () => {
        this.syncTeamContext();
        this.refreshFooter();
      },
    });
    this.leadSelector = createProjectLeadCreation(options.client, !options.state.completedAt);
    this.foundationPicker = createProjectFoundationPicker({client: options.client, onChange: () => {
      if (this.closed || this.step !== 'project') return;
      this.syncTeamContext();
      const note = this.main.querySelector('#setup-path-note');
      if (note) note.textContent = this.newPathNote();
      this.refreshFooter();
    }});
    this.foundationPicker.setActive(false);
    this.main = h('div', { class: 'setup-main' });
    this.foot = h('div', { class: 'setup-foot' });
    this.element = h('div', { class: 'setup', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'setup-title' }, this.main, h('div', { class: 'setup-foot-wrap' }, this.foot));
    document.addEventListener('keydown', this.keyHandler);
    document.documentElement.classList.add('setup-open');
    document.body.appendChild(this.element);
    this.render('intro');
  }

  close(): void {
    this.closed = true;
    this.foundationPicker.dispose();
    document.removeEventListener('keydown', this.keyHandler);
    document.documentElement.classList.remove('setup-open');
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.element.remove();
  }

  // -------------------------------------------------------------- navigation

  private go(step: Step): void {
    if (this.closed || this.busy) return;
    this.history.push(this.step);
    this.leave();
    this.step = step;
    this.render('fwd');
    this.enter();
  }

  private back(): void {
    if (this.closed || this.busy) return;
    const previous = this.history.pop();
    if (!previous) return;
    this.leave();
    this.step = previous;
    this.render('back');
    this.enter();
  }

  /** Polling stops with the screen; a running install is picked up again when the screen opens. */
  private leave(): void {
    ++this.folderCheck;
    this.foundationPicker.setActive(false);
    this.clearTimers();
    // A check that is in flight must not start the polling again on the screen we go to.
    this.gitPoll++;
    if (this.step === 'install') {
      this.installing = null;
      this.installQueue = [];
    }
  }

  /** What a screen starts when it opens: resumed installs, waiting sign-ins, finishing setup. */
  private enter(): void {
    if (this.step === 'install') {
      void this.resumeInstalls();
      if (this.gitWaiting) this.pollGit();
    }
    if (this.step === 'signin') for (const id of this.signIns.keys()) this.pollSignIn(id);
    if (this.step === 'ready') void this.finishSetup();
  }

  private provider(id: SetupProviderId): SetupProviderState {
    return this.state.providers.find((p) => p.id === id)!;
  }

  private chosen(): SetupProviderState[] {
    return this.state.providers.filter((p) => this.selected.has(p.id));
  }

  private updateProvider(next: SetupProviderState): void {
    this.details = { ...this.state, providers: this.state.providers.map((p) => (p.id === next.id ? next : p)) };
  }

  private clearTimers(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  /** setTimeout that the assistant cancels when the screen changes or it closes. */
  protected later(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.closed) fn();
    }, ms);
    this.timers.add(t);
  }

  private needsInstall(): boolean {
    return !this.state.git.ok || this.state.providers.some((p) => this.selected.has(p.id) && !p.installed);
  }

  private onKey(event: KeyboardEvent): void {
    if (event.key === 'Escape' && this.sheet) {
      event.preventDefault();
      this.closeSheet();
      return;
    }
    if (event.key !== 'Enter' || event.isComposing || this.sheet) return;
    const target = event.target as HTMLElement;
    const outside = !this.element.contains(target) && target !== document.body && target !== document.documentElement;
    if (outside || target.closest('textarea, button, a, select, [role="checkbox"]')) return;
    const next = this.element.querySelector<HTMLButtonElement>('#setup-next');
    if (next && !next.disabled) {
      event.preventDefault();
      next.click();
    }
  }

  // -------------------------------------------------------------- rendering

  private render(motion: 'intro' | 'fwd' | 'back' | 'none' = 'none'): void {
    const { pane, footer } = this.screen();
    pane.classList.add('setup-pane');
    if (motion === 'intro') pane.classList.add('setup-pane--intro');
    if (motion === 'fwd') pane.classList.add('setup-pane--fwd');
    if (motion === 'back') pane.classList.add('setup-pane--back');
    this.main.replaceChildren(pane);
    this.renderFooter(footer);
    if (this.step === 'welcome' && motion !== 'none') pane.querySelector<HTMLElement>('#setup-next')?.focus();
    else if (motion === 'fwd' || motion === 'back') {
      this.main.scrollTop = 0;
      pane.querySelector<HTMLElement>('#setup-title')?.focus();
    }
  }

  /** Redraws the current screen in place (state changed, not the step). */
  protected refresh(): void {
    if (this.closed) return;
    const focusedId = (document.activeElement as HTMLElement | null)?.id;
    this.render('none');
    if (focusedId) document.getElementById(focusedId)?.focus();
  }

  private renderFooter(footer: Footer | null): void {
    this.foot.hidden = !footer;
    if (!footer) {
      this.foot.replaceChildren();
      return;
    }
    const back = h('button', { type: 'button', class: 'setup-btn', id: 'setup-back' }, m.setup_back());
    back.disabled = this.busy;
    back.addEventListener('click', () => this.back());
    back.hidden = !footer.back;
    const children: HTMLElement[] = [back, h('span', { class: 'setup-spacer' })];
    if (footer.secondary) {
      const s = h('button', { type: 'button', class: 'setup-btn', id: 'setup-secondary' }, footer.secondary.label);
      s.disabled = this.busy;
      s.addEventListener('click', footer.secondary.onClick);
      children.push(s);
    }
    if (footer.primary) {
      const p = h('button', { type: 'button', class: 'setup-btn setup-btn--blue', id: 'setup-next' }, footer.primary.label);
      p.disabled = footer.primary.disabled === true;
      p.addEventListener('click', footer.primary.onClick);
      children.push(p);
    }
    this.foot.replaceChildren(...children);
  }

  private screen(): { pane: HTMLElement; footer: Footer | null } {
    switch (this.step) {
      case 'welcome': return { pane: this.welcome(), footer: null };
      case 'subs': return this.subscriptions();
      case 'install': return this.install();
      case 'signin': return this.signIn();
      case 'project': return this.project();
      case 'ready': return this.ready();
    }
  }

  private header(glyph: SVGSVGElement | null, title: string, sub: string): Node[] {
    return [
      ...(glyph ? [glyph] : []),
      h('h2', { class: 'setup-title', id: 'setup-title', tabindex: '-1' }, title),
      h('p', { class: 'setup-sub' }, sub),
    ];
  }

  private mac(): boolean {
    return this.o.state.platform === 'darwin';
  }

  private windows(): boolean {
    return this.o.state.platform === 'win32';
  }

  // -------------------------------------------------------------- 1. welcome

  private welcome(): HTMLElement {
    const start = h('button', { type: 'button', class: 'setup-btn setup-btn--blue setup-btn--big', id: 'setup-next' }, m.setup_get_started());
    start.addEventListener('click', async () => {
      if (!this.details) {
        start.disabled = true;
        start.textContent = m.common_loading();
        this.main.querySelector('.setup-error')?.remove();
        try {
          const details = await this.o.client.setupState();
          if (this.closed) return;
          this.details = details;
          this.selected = initialSelection(details.providers);
        } catch (error) {
          if (this.closed) return;
          start.disabled = false;
          start.textContent = m.setup_get_started();
          start.after(h('p', { class: 'setup-error', role: 'alert' }, message(error)));
          return;
        }
      }
      this.go('subs');
    });
    const later = h('button', { type: 'button', class: 'setup-link' }, m.setup_later());
    later.addEventListener('click', () => {
      this.close();
      this.o.onLater();
    });
    return h('div', { class: 'setup-welcome' },
      h('img', { class: 'setup-logo', src: '/brand/icon-512.png', alt: 'Orqestria', width: '128', height: '128' }),
      h('h1', { id: 'setup-title', tabindex: '-1' }, m.setup_welcome_title()),
      h('p', { class: 'setup-welcome__text' }, this.mac() ? m.setup_welcome_text_mac() : this.windows() ? m.setup_welcome_text_windows() : m.setup_welcome_text_other()),
      h('p', { class: 'setup-welcome__works' }, m.setup_welcome_works()),
      ...(this.o.community ? [h('div', { class: 'setup-welcome__edition' }, h('span', { class: 'cai-plan-pill' }, m.licence_badge_free()), h('p', {}, m.setup_welcome_free()))] : []),
      h('div', { class: 'setup-welcome__go' }, start),
      h('div', { class: 'setup-welcome__later' }, later),
    );
  }

  // -------------------------------------------------------------- 2. subscriptions

  private subscriptions(): { pane: HTMLElement; footer: Footer } {
    const rows = this.state.providers.map((p) => {
      const on = this.selected.has(p.id);
      const row = h('button', { type: 'button', class: 'setup-row', role: 'checkbox', 'aria-checked': on ? 'true' : 'false' },
        h('span', { class: 'setup-row__text' }, h('span', { class: 'setup-row__title' }, p.subscription), h('span', { class: 'setup-row__sub' }, PLAN_TEXT[p.id]())),
        h('span', { class: 'setup-row__meta' }, p.signedIn ? m.setup_status_signed_in() : p.installed ? m.setup_status_installed() : ''),
        h('span', { class: `setup-check${on ? ' is-on' : ''}` }, GLYPHS.tick()),
      );
      row.addEventListener('click', () => {
        if (this.selected.has(p.id)) this.selected.delete(p.id);
        else this.selected.add(p.id);
        this.refresh();
      });
      return row;
    });
    const pane = h('div', {},
      ...this.header(GLYPHS.stack(), m.setup_subs_title(), m.setup_subs_text()),
      h('div', { class: 'setup-group', role: 'group', 'aria-label': m.setup_subs_label() }, ...rows),
    );
    return {
      pane,
      footer: { back: true, primary: { label: m.setup_continue(), disabled: this.selected.size === 0, onClick: () => this.go(this.needsInstall() ? 'install' : 'signin') } },
    };
  }

  // -------------------------------------------------------------- 3. install

  /** Selected CLIs still to install: not installed, not running, not failed (a failure waits for Try Again). */
  private pendingInstalls(): SetupProviderId[] {
    return this.chosen().filter((p) => !p.installed && this.jobs.get(p.id)?.state !== 'failed' && this.installing !== p.id).map((p) => p.id);
  }

  private async resumeInstalls(): Promise<void> {
    for (const p of this.chosen().filter((c) => !c.installed)) {
      const job = await this.o.client.setupInstallJob(p.id).catch(() => null);
      if (!job || this.closed) continue;
      this.jobs.set(p.id, job);
      if (job.state === 'running' && !this.installing) {
        this.installing = p.id;
        this.pollInstall(p.id);
      } else if (job.state === 'succeeded') {
        await this.afterInstall(p.id);
      }
    }
    if (this.step === 'install') this.refresh();
  }

  private runInstalls(ids: SetupProviderId[]): void {
    if (this.installing) return;
    this.installQueue = ids;
    void this.nextInstall();
  }

  private async nextInstall(): Promise<void> {
    const id = this.installQueue.shift();
    if (!id) {
      this.installing = null;
      this.refresh();
      return;
    }
    this.installing = id;
    this.refresh();
    try {
      this.jobs.set(id, await this.o.client.setupInstall(id));
      this.refresh();
      this.pollInstall(id);
    } catch (error) {
      this.jobs.set(id, { provider: id, state: 'failed', lines: [], exitCode: null, error: message(error), startedAt: new Date().toISOString(), finishedAt: null });
      this.installing = null;
      void this.nextInstall();
    }
  }

  private pollInstall(id: SetupProviderId): void {
    this.later(INSTALL_POLL_MS, async () => {
      const job = await this.o.client.setupInstallJob(id).catch(() => null);
      if (job) this.jobs.set(id, job);
      if (job?.state === 'running') {
        // In place: redrawing would restart the progress bar and lose the log's scroll and selection.
        const log = this.element.querySelector<HTMLElement>('.setup-log');
        if (log) {
          log.textContent = this.logText();
          log.scrollTop = log.scrollHeight;
        }
        this.pollInstall(id);
        return;
      }
      if (job?.state === 'succeeded') await this.afterInstall(id);
      this.installing = null;
      this.refresh();
      void this.nextInstall();
    });
  }

  private async afterInstall(id: SetupProviderId): Promise<void> {
    const probed = await this.o.client.setupProbe(id).catch(() => null);
    this.updateProvider(probed ?? { ...this.provider(id), installed: true });
  }

  private pollGit(): void {
    const poll = ++this.gitPoll;
    const tick = () => this.later(GIT_POLL_MS, async () => {
      if (poll !== this.gitPoll) return;
      const fresh = await this.o.client.setupState().catch(() => null);
      if (poll !== this.gitPoll) return;
      if (fresh?.git.ok) {
        this.details = { ...this.state, git: fresh.git };
        this.gitWaiting = false;
        this.refresh();
        return;
      }
      tick();
    });
    tick();
  }

  /** Asks the server again whether Git is there now. */
  private async checkGit(): Promise<void> {
    const fresh = await this.o.client.setupState().catch(() => null);
    this.gitFailed = false;
    if (fresh) {
      this.details = { ...this.state, git: fresh.git };
      // Still no Git: the installer's window may be gone or never have opened, so Install… comes back.
      this.gitWaiting = false;
      this.gitPoll++;
    }
    this.refresh();
  }

  /** What the Git row says: Apple's tools, winget, or the package manager, and whether we are waiting. */
  private gitHint(reason: string): string {
    switch (this.state.platform) {
      case 'darwin': return this.gitWaiting ? m.setup_git_waiting() : `${reason}${m.setup_git_mac()}`;
      case 'win32':
        if (this.gitFailed) return m.setup_install_failed();
        return this.gitWaiting ? m.setup_git_windows_waiting() : `${reason}${m.setup_git_windows()}`;
      default: return `${reason}${m.setup_git_linux({ command: APT_GIT })}`;
    }
  }

  private gitRow(): HTMLElement | null {
    const { git, platform } = this.state;
    if (git.ok) return null;
    const mac = platform === 'darwin';
    const windows = platform === 'win32';
    const reason = git.found ? `${m.setup_git_too_old({ version: git.version ?? '' })} ` : '';
    const row = h('div', { class: 'setup-row' }, h('span', { class: 'setup-row__text' }, h('span', { class: 'setup-row__title' }, 'Git'),
      h('span', { class: `setup-row__sub${windows && this.gitFailed ? ' setup-row__sub--error' : ''}` }, this.gitHint(reason))));
    if ((mac || windows) && this.gitWaiting) row.append(h('span', { class: 'setup-row__meta' }, GLYPHS.spinner()));
    else if (mac) {
      const install = h('button', { type: 'button', class: 'setup-btn setup-btn--small' }, m.setup_install_ellipsis());
      install.addEventListener('click', async () => {
        install.disabled = true;
        await this.o.client.setupInstallGit().catch(() => undefined);
        this.gitWaiting = true;
        this.refresh();
        this.pollGit();
      });
      row.append(install);
    } else if (windows) {
      // winget runs in a window of its own; like on a Mac, the page then waits for Git to appear.
      const install = h('button', { type: 'button', class: 'setup-btn setup-btn--small' }, m.setup_install_ellipsis());
      install.addEventListener('click', async () => {
        install.disabled = true;
        const started = await this.o.client.setupInstallGit().then((r) => r.started, () => false);
        this.gitWaiting = started;
        this.gitFailed = !started;
        this.refresh();
        // The request can answer after the person went on; the install screen starts the polling itself when it opens again.
        if (started && this.step === 'install') this.pollGit();
      });
      row.append(install);
    }
    if (!mac) {
      // Where the install needs the person's own hands: the download page or the command, and a re-check.
      const again = h('button', { type: 'button', class: 'setup-btn setup-btn--small' }, m.setup_check_again());
      again.addEventListener('click', () => void this.checkGit());
      let first: HTMLElement;
      if (windows) first = h('a', { class: 'setup-link', href: GIT_DOWNLOAD_WINDOWS, target: '_blank', rel: NEW_TAB_REL }, m.setup_download_page());
      else {
        const copyButton = h('button', { type: 'button', class: 'setup-link' }, m.setup_copy_command());
        copyButton.addEventListener('click', () => copy(APT_GIT, copyButton));
        first = copyButton;
      }
      row.append(h('div', { class: 'setup-more' }, h('div', { class: 'setup-more__acts' }, first, h('span', { class: 'setup-spacer' }), again)));
    }
    return row;
  }

  private installRow(p: SetupProviderState): HTMLElement {
    const job = this.jobs.get(p.id);
    const ran = job !== undefined;
    const text = h('span', { class: 'setup-row__text' }, h('span', { class: 'setup-row__title' }, p.tool));
    const row = h('div', { class: 'setup-row' }, text);
    const command = () => h('code', {}, p.installCommand);
    if (p.installed) {
      text.append(h('span', { class: 'setup-row__sub' }, ran ? m.setup_installed_version({ version: p.version ?? '?' }) : m.setup_already_installed({ version: p.version ?? '?' })));
      row.append(h('span', { class: 'setup-done' }, GLYPHS.tick()));
    } else if (this.installing === p.id) {
      text.append(h('span', { class: 'setup-row__sub' }, command(), h('div', { class: 'setup-bar' }, h('span', {}))));
      row.append(h('span', { class: 'setup-row__meta' }, GLYPHS.spinner()));
    } else if (job?.state === 'failed') {
      text.append(h('span', { class: 'setup-row__sub setup-row__sub--error' }, job.error ?? m.setup_install_failed()));
      const again = h('button', { type: 'button', class: 'setup-btn setup-btn--small' }, m.setup_try_again());
      again.addEventListener('click', () => {
        this.jobs.delete(p.id);
        this.runInstalls([p.id]);
      });
      again.disabled = this.installing !== null;
      const copyButton = h('button', { type: 'button', class: 'setup-link' }, m.setup_copy_command());
      copyButton.addEventListener('click', () => copy(p.installCommand, copyButton));
      row.append(h('div', { class: 'setup-more' }, h('div', { class: 'setup-more__acts' }, copyButton, h('span', { class: 'setup-spacer' }), again)));
    } else {
      text.append(h('span', { class: 'setup-row__sub' }, command()));
      if (this.installQueue.includes(p.id)) row.append(h('span', { class: 'setup-row__meta' }, m.setup_waiting()));
    }
    return row;
  }

  private logText(): string {
    const lines = this.chosen().flatMap((p) => {
      const job = this.jobs.get(p.id);
      return job ? [`$ ${p.installCommand}`, ...job.lines] : [];
    });
    return lines.length ? lines.join('\n') : m.setup_log_empty();
  }

  /** What this machine has, in the words the platform uses for it: This Mac, This PC, This computer. */
  private machineLine(): string {
    const { git, node, shell } = this.state;
    const version = git.version ?? '';
    // Inside the Mac app Node comes with the app, so the note names Git only.
    if (shell === 'mac') return git.found ? m.setup_machine_app_git({ git: version }) : m.setup_machine_app_nogit();
    if (this.mac()) return git.found ? m.setup_machine_mac_git({ node, git: version }) : m.setup_machine_mac_nogit({ node });
    if (this.windows()) return git.found ? m.setup_machine_windows_git({ node, git: version }) : m.setup_machine_windows_nogit({ node });
    return git.found ? m.setup_machine_other_git({ node, git: version }) : m.setup_machine_other_nogit({ node });
  }

  private install(): { pane: HTMLElement; footer: Footer } {
    const rows = [this.gitRow(), ...this.chosen().map((p) => this.installRow(p))].filter((r): r is HTMLElement => r !== null);
    const disclosure = h('div', { class: `setup-disclosure${this.showLog ? ' is-open' : ''}` });
    const toggle = h('button', { type: 'button', 'aria-expanded': this.showLog ? 'true' : 'false' }, GLYPHS.disclosure(), this.showLog ? m.setup_hide_details() : m.setup_show_details());
    toggle.addEventListener('click', () => {
      this.showLog = !this.showLog;
      this.refresh();
    });
    disclosure.append(toggle);
    if (this.showLog) {
      const pre = h('pre', { class: 'setup-log' }, this.logText());
      disclosure.append(pre);
      queueMicrotask(() => { pre.scrollTop = pre.scrollHeight; });
    }
    const { git } = this.state;
    const pane = h('div', {},
      ...this.header(GLYPHS.download(), m.setup_install_title(), m.setup_install_text()),
      h('div', { class: 'setup-group' }, ...rows),
      disclosure,
      h('p', { class: 'setup-note' }, this.machineLine()),
    );
    const pending = this.pendingInstalls();
    let primary: Footer['primary'];
    if (this.installing) primary = { label: m.setup_installing(), disabled: true, onClick: () => undefined };
    else if (pending.length) primary = { label: m.setup_install(), onClick: () => this.runInstalls(pending) };
    else primary = { label: m.setup_continue(), disabled: !git.ok || !this.chosen().some((p) => p.installed), onClick: () => this.go('signin') };
    return { pane, footer: { back: true, primary } };
  }

  // -------------------------------------------------------------- 4. sign in

  private async startSignIn(id: SetupProviderId): Promise<void> {
    try {
      const result = await this.o.client.setupSignIn(id);
      this.signIns.set(id, { result, startedAt: Date.now() });
      this.refresh();
      this.pollSignIn(id);
    } catch (error) {
      this.signIns.delete(id);
      this.refresh();
      this.element.querySelector('.setup-group')?.after(h('p', { class: 'setup-error' }, message(error)));
    }
  }

  private pollSignIn(id: SetupProviderId): void {
    this.later(SIGN_IN_POLL_MS, async () => {
      const waiting = this.signIns.get(id);
      if (!waiting) return;
      if (Date.now() - waiting.startedAt > SIGN_IN_LIMIT_MS) {
        this.signIns.delete(id);
        this.refresh();
        return;
      }
      await this.checkSignIn(id, false);
      if (this.signIns.has(id)) this.pollSignIn(id);
    });
  }

  private async checkSignIn(id: SetupProviderId, refresh = true): Promise<void> {
    const probed = await this.o.client.setupProbe(id).catch(() => null);
    const checkError = !probed || probed.authState === 'error';
    this.updateProvider(probed ?? { ...this.provider(id), signedIn: false, authState: 'error' });
    const waiting = this.signIns.get(id);
    const changed = checkError !== !!waiting?.checkError;
    if (waiting) waiting.checkError = checkError;
    if (probed?.signedIn && !checkError) this.signIns.delete(id);
    if (refresh || changed || probed?.signedIn) this.refresh();
  }

  private checkSignInButton(id: SetupProviderId): HTMLButtonElement {
    const check = h('button', { type: 'button', class: 'setup-btn setup-btn--small' }, m.setup_check_again());
    check.addEventListener('click', () => { check.disabled = true; void this.checkSignIn(id); });
    return check;
  }

  private signInRow(p: SetupProviderState): HTMLElement {
    const text = h('span', { class: 'setup-row__text' }, h('span', { class: 'setup-row__title' }, p.subscription));
    const row = h('div', { class: 'setup-row' }, text);
    const waiting = this.signIns.get(p.id);
    if (!p.installed) {
      text.append(h('span', { class: 'setup-row__sub' }, m.setup_not_installed({ tool: p.tool })));
      const install = h('button', { type: 'button', class: 'setup-btn setup-btn--small' }, m.setup_install_ellipsis());
      install.addEventListener('click', () => this.go('install'));
      row.append(install);
    } else if (p.signedIn && p.authState !== 'error') {
      text.append(h('span', { class: 'setup-row__sub' }, p.plan ? m.setup_signed_in_plan({ subscription: p.subscription, plan: capitalize(p.plan) }) : m.setup_status_signed_in()));
      row.append(h('span', { class: 'setup-done' }, GLYPHS.tick()));
    } else if (waiting) {
      const { command, host, opened } = waiting.result;
      text.append(h('span', { class: 'setup-row__sub', ...(waiting.checkError ? { role: 'alert' } : {}) }, waiting.checkError ? m.setup_auth_check_failed_note() : m.setup_waiting_at({ host })));
      row.append(h('span', { class: 'setup-row__meta' }, GLYPHS.spinner()));
      const windows = this.windows();
      const opening = windows ? m.setup_signin_windows({ command, host }) : m.setup_signin_terminal({ command, host });
      const intro = withCode(opened ? opening : m.setup_signin_manual({ command, host }), command);
      const acts = h('div', { class: 'setup-more__acts' });
      if (waiting.checkError) acts.append(this.checkSignInButton(p.id));
      // A sign-in that could not be opened at all (on Windows: a path cmd.exe cannot be given safely) fails
      // the same way again; the person has the command and Copy.
      if (this.state.canOpenTerminal && (opened || !windows)) {
        const again = h('button', { type: 'button', class: 'setup-link' }, windows ? m.setup_open_window_again() : m.setup_open_terminal_again());
        again.addEventListener('click', () => void this.o.client.setupSignIn(p.id).catch(() => undefined));
        acts.append(again);
      }
      const copyButton = h('button', { type: 'button', class: 'setup-link' }, m.setup_copy_command());
      copyButton.addEventListener('click', () => copy(command, copyButton));
      const cancel = h('button', { type: 'button', class: 'setup-btn setup-btn--small' }, m.setup_cancel());
      cancel.addEventListener('click', () => {
        this.signIns.delete(p.id);
        this.refresh();
      });
      acts.append(copyButton, h('span', { class: 'setup-spacer' }), cancel);
      row.append(h('div', { class: 'setup-more' }, ...intro, acts));
    } else {
      // A check that failed may be a missing login it could not read: signing in stays possible beside the retry.
      const failed = p.authState === 'error';
      text.append(h('span', { class: 'setup-row__sub', ...(failed ? { role: 'alert' } : {}) }, failed ? m.setup_auth_check_failed_note() : m.setup_not_signed_in()));
      const signIn = h('button', { type: 'button', class: 'setup-btn setup-btn--small' }, m.setup_sign_in());
      signIn.addEventListener('click', () => void this.startSignIn(p.id));
      if (failed) row.append(this.checkSignInButton(p.id));
      row.append(signIn);
    }
    return row;
  }

  private openSheet(): void {
    const done = h('button', { type: 'button', class: 'setup-btn setup-btn--blue' }, m.setup_done());
    done.addEventListener('click', () => this.closeSheet());
    const dataDir = this.state.dataDir;
    const host = location.host || 'localhost:4317'; // i18n-ignore: the default address
    const sheet = h('div', { class: 'setup-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'setup-sheet-title' },
      GLYPHS.shield(),
      h('h2', { id: 'setup-sheet-title' }, m.setup_privacy_title()),
      h('p', {}, h('b', {}, this.mac() ? m.setup_privacy_local_lead_mac() : this.windows() ? m.setup_privacy_local_lead_windows() : m.setup_privacy_local_lead_other()), ' ', ...withCode(m.setup_privacy_local_text({ host }), host)),
      h('p', {}, h('b', {}, m.setup_privacy_cli_lead()), ' ', this.windows() ? m.setup_privacy_cli_text_windows() : m.setup_privacy_cli_text()),
      h('p', {}, h('b', {}, m.setup_privacy_login_lead()), ' ', m.setup_privacy_login_text()),
      h('p', {}, h('b', {}, m.setup_privacy_code_lead()), ' ', ...withCode(this.codeText(dataDir), dataDir)),
      // Windows has no sandbox for every CLI: say what protects the project there, and no more.
      this.windows() ? h('p', {}, h('b', {}, m.setup_privacy_windows_lead()), ' ', m.setup_privacy_windows_text()) : null,
      h('div', { class: 'setup-sheet__foot' }, done),
    );
    this.sheet = h('div', { class: 'setup-scrim' }, sheet);
    this.sheet.addEventListener('click', (event) => {
      if (event.target === this.sheet) this.closeSheet();
    });
    this.element.append(this.sheet);
    done.focus();
  }

  private codeText(folder: string): string {
    if (this.mac()) return m.setup_privacy_code_text_mac({ folder });
    return this.windows() ? m.setup_privacy_code_text_windows({ folder }) : m.setup_privacy_code_text_other({ folder });
  }

  private closeSheet(): void {
    this.sheet?.remove();
    this.sheet = null;
    this.element.querySelector<HTMLElement>('#setup-privacy-link')?.focus();
  }

  private signIn(): { pane: HTMLElement; footer: Footer } {
    const learn = h('button', { type: 'button', class: 'setup-link', id: 'setup-privacy-link' }, m.setup_privacy_link());
    learn.addEventListener('click', () => this.openSheet());
    const pane = h('div', {},
      ...this.header(GLYPHS.person(), m.setup_signin_title(), m.setup_signin_text()),
      this.completionError ? h('p', { class: 'setup-error', role: 'alert' }, this.completionError) : null,
      h('div', { class: 'setup-group' }, ...this.chosen().map((p) => this.signInRow(p))),
      h('div', { class: 'setup-privacy' },
        GLYPHS.shield(),
        this.mac() ? m.setup_privacy_short_mac() : this.windows() ? m.setup_privacy_short_windows() : m.setup_privacy_short_other(),
        h('div', {}, learn)),
    );
    return { pane, footer: { back: true, primary: { label: m.setup_continue(), disabled: this.busy || !this.chosen().some((p) => p.signedIn), onClick: () => { if (this.o.onProjectStart) void this.finishProviders(); else this.go('project'); } } } };
  }

  private async finishProviders(): Promise<void> {
    if (this.busy || this.closed || !this.chosen().some(p => p.signedIn)) return;
    this.busy = true;
    this.completionError = null;
    this.refresh();
    try {
      this.completion = await this.completeSelectedProviders();
      if (this.closed) return;
      this.close();
      this.o.onProjectStart?.();
    } catch (error) {
      if (!this.closed) this.completionError = message(error);
    } finally {
      this.busy = false;
      if (!this.closed) this.refresh();
    }
  }

  // -------------------------------------------------------------- 5. project

  private projectInput(): SetupProjectInput {
    const f = this.form;
    const agentIds = this.teamSelector.selectedAgentIds();
    const projectLead = this.leadSelector.value();
    if (this.mode === 'new') {
      return {
        mode: 'new', name: f.name.trim(), location: f.location.trim(),
        ...(f.inPlace ? { inPlace: true } : {}),
        ...(f.description.trim() ? { description: f.description.trim() } : {}),
        ...(f.templateId ? { templateId: f.templateId } : {}),
        ...(agentIds ? { agentIds } : {}),
        ...(projectLead ? { projectLead } : {}),
      };
    }
    return {
      mode: 'existing', path: this.folderInfo?.path ?? f.folder.trim(),
      ...(f.existingName.trim() ? { name: f.existingName.trim() } : {}),
      ...(f.existingDescription.trim() ? { description: f.existingDescription.trim() } : {}),
      ...(this.folderInfo && !this.folderInfo.isGit ? { initGit: f.initGit } : {}),
      ...(agentIds ? { agentIds } : {}),
        ...(projectLead ? { projectLead } : {}),
    };
  }

  private syncTeamContext(): void {
    const f = this.form;
    this.foundationPicker.updateDescription(f.description);
    this.foundationPicker.setActive(this.step === 'project' && this.mode === 'new');
    this.foundationPicker.setBusy(this.busy);
    const foundation = this.mode === 'new' ? this.foundationPicker.selection() : null;
    this.teamSelector.updateContext(
      this.mode === 'new'
        ? { name: f.name, description: f.description, templateIds: f.templateId ? [f.templateId] : [] }
        : { name: f.existingName || (this.folderInfo?.path ? baseName(this.folderInfo.path) : ''), description: f.existingDescription, templateIds: this.folderInfo?.templates.map((t) => t.id) ?? [] },
    );
    const registered = this.mode === 'existing' && Boolean(this.folderInfo?.registeredProjectId);
    this.teamSelector.element.hidden = registered || Boolean(foundation);
    this.leadSelector.element.hidden = registered;
    const kind = this.main.querySelector<HTMLElement>('#setup-kind-row');
    if (kind) kind.hidden = Boolean(foundation);
    const reviewers = this.main.querySelector<HTMLElement>('[data-required-reviewers]');
    if (reviewers) reviewers.hidden = registered || Boolean(foundation);
    this.main.querySelector('.setup-pane')?.classList.toggle('setup-pane--wide', this.step === 'project' && (Boolean(foundation) || !this.teamSelector.isAuto()) && !registered);
  }

  private projectReady(): boolean {
    if (this.busy || this.closed || this.repositoryCreated || this.created || (this.mode === 'new' && this.foundationPicker.pending())) return false;
    if (this.mode === 'new') return this.form.name.trim().length > 0 && this.form.location.trim().length > 0;
    const info = this.folderInfo;
    if (!info?.exists || info.tooLarge || info.blocked || info.insideRepository) return false;
    return info.registeredProjectId !== null || info.isGit || this.form.initGit;
  }

  private async submitProject(): Promise<void> {
    if (!this.projectReady()) return;
    const registered = this.mode === 'existing' ? this.folderInfo?.registeredProjectId : null;
    if (registered) {
      this.openedProjectId = registered;
      this.go('ready');
      return;
    }
    const foundation = this.mode === 'new' ? this.foundationPicker.selection() : null;
    this.busy = true;
    this.projectError = null;
    this.refresh();
    try {
      await this.leadSelector.prepare();
      if (this.closed) return;
      if (foundation) {
        const projectLead = this.leadSelector.value();
        const description = this.form.description.trim();
        const request = {name: this.form.name.trim(), parentPath: this.form.location.trim(), ...(description ? {description} : {}), ...(projectLead ? {projectLead} : {}), ...(foundation.preview.previewId ? {previewId: foundation.preview.previewId} : {})};
        const payload = JSON.stringify([foundation.repository.slug, request]);
        if (!this.repositoryIntent || this.repositoryIntent.payload !== payload) this.repositoryIntent = {payload, key: crypto.randomUUID()};
        const result = await this.o.client.createRepositoryProject(foundation.repository.slug, request, this.repositoryIntent.key);
        this.repositoryCreated = {id: result.projectId, name: request.name};
      } else {
        this.created = await this.o.client.setupCreateProject(this.projectInput());
      }
      if (this.closed) return;
      this.busy = false;
      this.go('ready');
    } catch (error) {
      if (this.closed || this.repositoryCreated || this.created) return;
      this.busy = false;
      this.projectError = message(error);
      this.refresh();
    }
  }

  private async checkFolder(path: string): Promise<void> {
    if (!path.trim() || this.busy || this.closed || this.mode !== 'existing') return;
    const check = ++this.folderCheck;
    this.form.folder = path;
    try {
      const info = await this.o.client.setupFolder(path.trim());
      if (this.closed || this.busy || check !== this.folderCheck || this.mode !== 'existing') return;
      this.folderInfo = info;
      this.form.folder = this.folderInfo.path;
      if ((this.form.existingNameAuto || !this.form.existingName.trim()) && this.folderInfo.exists) {
        this.form.existingName = baseName(this.folderInfo.path);
        this.form.existingNameAuto = true;
      }
      this.projectError = null;
    } catch (error) {
      if (this.closed || this.busy || check !== this.folderCheck || this.mode !== 'existing') return;
      this.folderInfo = null;
      this.projectError = message(error);
    }
    this.refresh();
  }

  private newPathNote(): string {
    if (this.foundationPicker.selection()) return m.foundations_clone_note({path: newProjectFolder(this.form.location, this.form.name, this.windows())});
    return newProjectNote(this.form, this.windows());
  }

  private chooseLocation(): Promise<PickedFolder | null> {
    return chooseProjectLocation(this.o.client, this.form.location.trim() || undefined, this.mac());
  }

  private field(id: string, value: string, onInput: (v: string) => void, extra: Record<string, string> = {}): HTMLInputElement {
    const input = h('input', { class: 'setup-field', id, value, autocomplete: 'off', spellcheck: 'false', ...extra });
    input.value = value;
    input.addEventListener('input', () => onInput(input.value));
    return input;
  }

  private newProjectForm(): HTMLElement {
    const note = h('p', { class: 'setup-note', id: 'setup-path-note' }, this.newPathNote());
    const update = () => {
      this.syncTeamContext();
      note.textContent = this.newPathNote();
      this.refreshFooter();
    };
    const kind = h('select', { class: 'setup-select', id: 'setup-kind' },
      h('option', { value: '' }, m.setup_kind_unsure()),
      ...this.state.templates.map((t) => h('option', { value: t.id }, templateName(t))));
    kind.value = this.form.templateId;
    kind.addEventListener('change', () => {
      this.form.templateId = kind.value;
      this.syncTeamContext();
    });
    const choose = h('button', { type: 'button', class: 'setup-btn setup-btn--small' }, m.setup_choose());
    choose.addEventListener('click', async () => {
      if (this.busy || this.closed) return;
      choose.disabled = true;
      const picked = await this.chooseLocation();
      choose.disabled = false;
      if (!picked || this.busy || this.closed || this.step !== 'project' || this.mode !== 'new') return;
      this.form.location = picked.path;
      this.form.inPlace = picked.empty;
      if (picked.empty && (this.form.nameAuto || !this.form.name.trim())) {
        this.form.name = baseName(picked.path);
        this.form.nameAuto = true;
      }
      this.refresh();
    });
    const description = h('textarea', { id: 'setup-description', placeholder: m.setup_description_placeholder() });
    description.value = this.form.description;
    description.addEventListener('input', () => {
      this.form.description = description.value;
      update();
    });
    return h('div', {},
      h('div', { class: 'setup-group setup-form' },
        h('div', { class: 'setup-row' }, h('label', { for: 'setup-name' }, m.setup_name()), this.field('setup-name', this.form.name, (v) => {
          this.form.name = v;
          this.form.nameAuto = false;
          update();
        }, { placeholder: m.setup_required() })),
        h('div', { class: 'setup-row', id: 'setup-kind-row', hidden: Boolean(this.foundationPicker.selection()) }, h('label', { for: 'setup-kind' }, m.setup_kind()), kind),
        h('div', { class: 'setup-row' }, h('label', { for: 'setup-location' }, m.setup_location()), this.field('setup-location', this.form.location, (v) => {
          // A typed location is where the project folder is made, as before.
          this.form.location = v;
          this.form.inPlace = false;
          update();
        }, { class: 'setup-field setup-field--mono' }), choose),
      ),
      h('div', { class: 'setup-desc' }, h('label', { for: 'setup-description' }, m.setup_description_label()), description),
      this.foundationPicker.element,
      note,
    );
  }

  private folderStatus(): HTMLElement | null {
    const info = this.folderInfo;
    if (!info) return null;
    const line = (mark: HTMLElement, ...body: Array<Node | string>) => h('div', { class: 'setup-status' }, mark, h('span', {}, ...body));
    const warn = () => h('span', { class: 'setup-warn' }, '!');
    const done = () => h('span', { class: 'setup-done' }, GLYPHS.tick());
    if (!info.exists) return line(warn(), m.setup_folder_missing());
    if (info.blocked) return line(warn(), info.blocked);
    if (info.insideRepository) {
      const repo = info.insideRepository;
      const use = h('button', { type: 'button', class: 'setup-btn setup-btn--small' }, m.setup_use_repository());
      use.addEventListener('click', () => void this.checkFolder(repo));
      return line(warn(), m.setup_folder_inside_repo({ path: repo }), h('br', {}), h('span', { class: 'setup-more__acts' }, use));
    }
    if (info.registeredProjectId) return line(done(), m.setup_folder_registered());
    if (info.isGit) {
      const commits = info.commits ?? 0;
      const repo = m.setup_folder_git({ count: commits, label: formatNumber(commits), branch: info.branch ?? '?' });
      const kinds = info.templates.length ? ` ${m.setup_folder_kinds({ kinds: formatList(info.templates.map((t) => templateName(t))) })}` : '';
      return line(done(), `${repo}${kinds}`);
    }
    if (info.tooLarge) return line(warn(), m.setup_folder_too_large());
    const box = h('input', { type: 'checkbox', id: 'setup-init-git' });
    box.checked = this.form.initGit;
    box.addEventListener('change', () => {
      this.form.initGit = box.checked;
      this.refreshFooter();
    });
    return line(warn(),
      m.setup_folder_no_git(),
      h('br', {}),
      h('label', { class: 'setup-cbox', for: 'setup-init-git' }, box, m.setup_init_git()),
      h('br', {}),
      m.setup_first_commit({ count: info.firstCommitFiles ?? 0, label: formatNumber(info.firstCommitFiles ?? 0) }));
  }

  private existingFolderForm(): HTMLElement {
    const folder = this.field('setup-folder', this.form.folder, (v) => {
      ++this.folderCheck;
      this.form.folder = v;
      if (this.folderInfo) {
        // The check was for another folder: nothing may be added until the new one is checked.
        this.folderInfo = null;
        this.element.querySelector('#setup-folder-status')?.replaceChildren();
        this.refreshFooter();
      }
    }, { class: 'setup-field setup-field--mono', placeholder: this.windows() ? '~\\Code\\my-app' : '~/Code/my-app' });
    folder.addEventListener('change', () => void this.checkFolder(folder.value));
    const choose = h('button', { type: 'button', class: 'setup-btn setup-btn--small' }, m.setup_choose());
    choose.addEventListener('click', async () => {
      if (this.busy || this.closed) return;
      const picked = await openFolderPicker(this.o.client, this.folderInfo?.path);
      if (picked && !this.closed && !this.busy && this.mode === 'existing') await this.checkFolder(picked);
    });
    const description = h('textarea', { id: 'setup-existing-description', placeholder: m.setup_existing_description_placeholder() });
    description.value = this.form.existingDescription;
    description.addEventListener('input', () => {
      this.form.existingDescription = description.value;
      this.syncTeamContext();
    });
    return h('div', {},
      h('div', { class: 'setup-group setup-form' },
        h('div', { class: 'setup-row' }, h('label', { for: 'setup-folder' }, m.setup_folder()), folder, choose),
        h('div', { class: 'setup-row' }, h('label', { for: 'setup-existing-name' }, m.setup_name()), this.field('setup-existing-name', this.form.existingName, (v) => {
          this.form.existingName = v;
          this.form.existingNameAuto = false;
          this.syncTeamContext();
        })),
      ),
      h('div', { id: 'setup-folder-status' }, this.folderStatus()),
      h('div', { class: 'setup-desc' }, h('label', { for: 'setup-existing-description' }, m.setup_existing_description_label()), description),
    );
  }

  private projectFooter(): Footer {
    const registered = this.mode === 'existing' && this.folderInfo?.registeredProjectId;
    const label = this.busy ? this.mode === 'new' && this.foundationPicker.selection() ? m.foundations_cloning() : m.setup_creating() : this.mode === 'new' ? m.setup_create_project() : registered ? m.setup_open_project() : m.setup_add_project();
    return {
      back: true,
      primary: { label, disabled: !this.projectReady(), onClick: () => void this.submitProject() },
      secondary: this.state.hasProjects ? { label: m.setup_skip(), onClick: () => this.go('ready') } : null,
    };
  }

  private refreshFooter(): void {
    if (this.step === 'project') this.renderFooter(this.projectFooter());
  }

  private project(): { pane: HTMLElement; footer: Footer } {
    this.syncTeamContext();
    const segment = (mode: 'new' | 'existing', label: string) => {
      const b = h('button', { type: 'button', 'aria-pressed': this.mode === mode ? 'true' : 'false' }, label);
      b.addEventListener('click', () => {
        if (this.busy || this.closed) return;
        this.mode = mode;
        this.projectError = null;
        this.refresh();
      });
      return b;
    };
    const registered = this.mode === 'existing' && Boolean(this.folderInfo?.registeredProjectId);
    const foundation = this.mode === 'new' ? this.foundationPicker.selection() : null;
    const fields = h('fieldset', {class: 'project-creation-fields', disabled: this.busy},
      h('div', { class: 'setup-seg', role: 'group', 'aria-label': m.setup_mode_label() }, segment('new', m.setup_mode_new()), segment('existing', m.setup_mode_existing())),
      this.mode === 'new' ? this.newProjectForm() : this.existingFolderForm(),
      this.teamSelector.element,
      h('p', {class: 'setup-note', 'data-required-reviewers': '', hidden: registered || Boolean(foundation)}, m.foundations_required_reviewers()),
      this.leadSelector.element,
    );
    const pane = h('div', { class: (foundation || !this.teamSelector.isAuto()) && !registered ? 'setup-pane--wide' : '' },
      ...this.header(GLYPHS.folder(), this.state.hasProjects ? m.setup_project_title_add() : m.setup_project_title_first(), m.setup_project_text()),
      fields,
      this.projectError ? h('p', { class: 'setup-error', role: 'alert' }, this.projectError) : null,
    );
    return { pane, footer: this.projectFooter() };
  }

  // -------------------------------------------------------------- 6. ready

  private async completeSelectedProviders(): Promise<SetupCompletion> {
    // Installation and sign-in selection is also the person's choice of which CLIs may work.
    // Pausing is idempotent on retry. Never undo an existing manual pause on a selected CLI.
    for (const provider of this.state.providers) {
      if (!this.selected.has(provider.id)) await this.o.client.pauseProvider(provider.id, true);
    }
    // Which subscriptions the person has: the header shows only those, the System page changes them.
    // Only what the header shows hangs on it, so a runtime that cannot store it does not hold up the setup.
    const stored = this.o.client.updateSettings(Object.fromEntries(this.state.providers.map((p) => [`subscription.${p.id}`, this.selected.has(p.id)])))
      .catch((error: unknown) => console.warn('subscriptions not stored', error)); // i18n-ignore: console line
    const [, completion] = await Promise.all([stored, this.o.client.setupComplete()]);
    return completion;
  }

  private async finishSetup(): Promise<void> {
    if (this.completion) return;
    this.completionError = null;
    try {
      this.completion = await this.completeSelectedProviders();
    } catch (error) {
      this.completionError = message(error);
    }
    this.refresh();
  }

  private draft(): string | null {
    if (!this.created && !this.repositoryCreated && !this.openedProjectId) return null;
    const description = (this.mode === 'new' ? this.form.description : this.form.existingDescription).trim();
    return description
      ? m.setup_draft_brief({ description })
      : m.setup_draft_overview();
  }

  private ready(): { pane: HTMLElement; footer: Footer } {
    const tool = (id: SetupProviderId | null) => (id ? this.provider(id).tool : m.setup_not_connected());
    const createdName = this.created?.project.name ?? this.repositoryCreated?.name;
    const sub = createdName
      ? m.setup_ready_project({ name: createdName })
      : this.openedProjectId ? m.setup_ready_opened() : m.setup_ready_team();
    const c = this.completion;
    const team = c
      ? h('div', { class: 'setup-group' },
        h('div', { class: 'setup-row' },
          h('img', { class: 'setup-logo', src: '/brand/icon-512.png', alt: '' }),
          h('span', { class: 'setup-row__text' }, h('span', { class: 'setup-row__title' }, CORTEX), h('span', { class: 'setup-row__sub' }, m.setup_cortex_role())),
          h('span', { class: 'setup-row__meta' }, tool(c.cortex))),
        ...c.team.map((member) => {
          const avatar = renderAvatar({ id: member.id, name: member.name, avatarUrl: member.avatarUrl }, '', 'setup-ava');
          avatar.setAttribute('aria-hidden', 'true');
          avatar.removeAttribute('title');
          return h('div', { class: 'setup-row' },
            avatar,
            h('span', { class: 'setup-row__text' }, h('span', { class: 'setup-row__title' }, member.name),
              h('span', { class: 'setup-row__sub' }, member.role)),
            h('span', { class: 'setup-row__meta' }, tool(member.provider)));
        }))
      : h('div', { class: 'setup-group' }, h('div', { class: 'setup-row' }, h('span', { class: 'setup-row__text' }, h('span', { class: 'setup-row__sub' }, this.completionError ?? m.setup_team_loading())), this.completionError ? null : h('span', { class: 'setup-row__meta' }, GLYPHS.spinner())));
    const pane = h('div', { class: 'setup-ready' },
      h('img', { class: 'setup-logo', src: '/brand/icon-512.png', alt: '' }),
      h('h2', { class: 'setup-title', id: 'setup-title', tabindex: '-1' }, m.setup_ready_title()),
      h('p', { class: 'setup-sub' }, sub),
      team,
      h('p', { class: 'setup-note' }, m.setup_run_again_note()),
    );
    const primary: Footer['primary'] = this.completionError
      ? { label: m.setup_try_again(), onClick: () => void this.finishSetup() }
      : {
        label: m.setup_open_hub(),
        disabled: !c,
        onClick: () => {
          const result: SetupFinish = { projectId: this.created?.project.id ?? this.repositoryCreated?.id ?? this.openedProjectId, draft: this.draft() };
          this.close();
          this.o.onFinish(result);
        },
      };
    return { pane, footer: { back: false, primary } };
  }
}

export function openSetup(options: SetupOptions): { close(): void; element: HTMLElement } {
  const assistant = new SetupAssistant(options);
  return { close: () => assistant.close(), element: assistant.element };
}
