/** The current project's changes, beside the bell and on the Version Control menu item. */
import { getLocale, m } from '@orqestria/i18n';
import type { GitStatusSummary, OrqestriaClient, ServerEvent } from '../src/client/api';
import { h, icon } from '../src/dom';
import { setNavBadge } from './sidebar';

interface GitStatusOptions {
  client: Pick<OrqestriaClient, 'gitStatus'>;
  nav: HTMLElement;
  open: (workItemId?: string) => void;
}

export class GitStatusButton {
  readonly el: HTMLElement;
  private readonly d: GitStatusOptions;
  private readonly button: HTMLButtonElement;
  private readonly red: HTMLElement;
  private readonly blue: HTMLElement;
  private readonly menu: HTMLElement;
  private projectId: string | null = null;
  private projectName = '';
  private summary: GitStatusSummary | null = null;
  private failed = false;
  private version = 0;
  private pending: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly outside = (event: Event): void => {
    if (!event.composedPath().includes(this.el)) this.close(false);
  };

  constructor(options: GitStatusOptions) {
    this.d = options;
    this.red = h('span', { class: 'notice-bell__badge git-status__badge', 'data-tone': 'red', 'aria-hidden': 'true', hidden: true });
    this.blue = h('span', { class: 'notice-bell__badge git-status__badge', 'data-tone': 'blue', 'aria-hidden': 'true', hidden: true });
    this.button = h('button', { type: 'button', class: 'notice-bell__button', 'aria-haspopup': 'dialog', 'aria-expanded': 'false', 'aria-controls': 'git-status-menu' }, icon('bx-git-branch'), this.red, this.blue);
    this.menu = h('div', { id: 'git-status-menu', class: 'notice-menu git-status__menu', role: 'dialog', tabindex: '-1', 'aria-label': m.git_status_title(), hidden: true });
    this.el = h('div', { class: 'notice-bell git-status', hidden: true }, this.button, this.menu);
    this.button.addEventListener('click', () => {
      if (!this.menu.hidden) { this.close(false); return; }
      this.menu.hidden = false;
      this.button.setAttribute('aria-expanded', 'true');
      document.addEventListener('click', this.outside, true);
      document.addEventListener('focusin', this.outside, true);
      this.menu.focus();
      void this.refresh();
    });
    this.el.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !this.menu.hidden) {
        event.preventDefault();
        this.close(true);
      }
    });
    this.render();
  }

  /** Clear the old project's badges before starting any asynchronous work. */
  setProject(projectId: string | null, name: string): Promise<void> {
    if (projectId !== this.projectId) {
      this.version++;
      this.pending = null;
      clearTimeout(this.timer);
      this.timer = undefined;
      this.close(false);
      this.summary = null;
      this.failed = false;
    }
    this.projectId = projectId;
    this.projectName = name;
    this.el.hidden = projectId === null;
    this.render();
    return this.refresh();
  }

  /** One request per project at a time; late answers cannot overwrite another project's state. */
  refresh(): Promise<void> {
    if (this.projectId === null) return Promise.resolve();
    if (this.pending) return this.pending;
    const projectId = this.projectId;
    const version = this.version;
    this.pending = (async () => {
      try {
        const summary = await this.d.client.gitStatus(projectId);
        if (version !== this.version) return;
        this.summary = summary;
        this.failed = false;
      } catch {
        if (version !== this.version) return;
        this.summary = null;
        this.failed = true;
      } finally {
        if (version === this.version) { this.pending = null; this.render(); }
      }
    })();
    return this.pending;
  }

  onEvent(event: ServerEvent): void {
    if (event.projectId !== this.projectId) return;
    if (!['git.', 'worktree.', 'integration.', 'run.', 'work_item.'].some(prefix => event.type.startsWith(prefix))) return; // i18n-ignore: event types
    // A stream burst schedules one trailing read, including when the current read was still in flight.
    clearTimeout(this.timer);
    const version = this.version;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void (this.pending ?? Promise.resolve()).then(() => { if (version === this.version) void this.refresh(); });
    }, 500);
  }

  private close(focus: boolean): void {
    this.menu.hidden = true;
    this.button.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', this.outside, true);
    document.removeEventListener('focusin', this.outside, true);
    if (focus) this.button.focus();
  }

  private open(workItemId?: string): void {
    this.close(true);
    this.d.open(workItemId);
  }

  private render(): void {
    const format = new Intl.NumberFormat(getLocale());
    const summary = this.summary;
    const branches = summary?.unmergedBranches ?? 0;
    const attention = summary?.attention.length ?? 0;
    for (const [badge, count, label] of [[this.red, attention, m.git_status_attention()], [this.blue, branches, m.git_status_unmerged()]] as const) {
      badge.hidden = count === 0;
      badge.textContent = count > 99 ? `${format.format(99)}+` : format.format(count);
      badge.title = `${label}: ${format.format(count)}`;
    }
    setNavBadge(this.d.nav, branches, m.git_status_unmerged(), 'blue');
    setNavBadge(this.d.nav, attention, m.git_status_attention());
    const label = summary ? m.git_status_counts_label({ branches: summary.unmergedBranches === null ? m.git_status_unknown() : format.format(branches), attention: format.format(attention) })
      : this.failed ? m.git_status_unavailable() : m.git_status_title();
    this.button.title = label;
    this.button.setAttribute('aria-label', label);
    const focused = this.menu.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.action : undefined;
    const contents = h('div', { class: 'git-status__contents' });
    if (summary) {
      if (summary.incomplete) contents.append(h('p', { class: 'git-status__warning', role: 'status' }, icon('bx-info-circle'), m.git_status_incomplete()));
      if (attention > 0 || !summary.incomplete) contents.append(h('p', { class: attention ? 'git-status__warning' : 'git-status__quiet' },
        icon(attention ? 'bx-error' : 'bx-check'), attention ? m.git_status_attention_count({ count: format.format(attention) }) : m.git_status_no_attention()));
      const row = (glyph: string, label: string, hint: string, value: string, kind: string): HTMLElement => h('div', { class: 'git-status__row' },
        icon(glyph), h('div', {}, h('strong', {}, label), h('p', {}, hint)), h('strong', { class: 'git-status__count', 'data-count': kind }, value));
      contents.append(
        row('bx-git-branch', m.git_status_unmerged(), m.git_status_unmerged_hint(), summary.unmergedBranches === null ? '—' : format.format(branches), 'branches'),
        row('bx-file-blank', m.git_status_files(), m.git_status_files_hint(), summary.incomplete ? m.git_status_at_least({ count: format.format(summary.modifiedFiles) }) : format.format(summary.modifiedFiles), 'files'));
      if (attention > 0) {
        const action = h('button', { type: 'button', class: 'cai-button cai-button--dark git-status__action', 'data-action': 'attention' }, m.git_status_open_attention());
        action.addEventListener('click', () => this.open(summary.attention[0]?.workItemId ?? undefined));
        contents.append(action);
      }
    } else {
      contents.append(h('p', { class: 'git-status__quiet', role: 'status' }, this.failed ? m.git_status_unavailable() : m.common_loading()));
      if (this.failed) {
        const retry = h('button', { type: 'button', class: 'cai-button', 'data-action': 'retry' }, m.common_retry());
        retry.addEventListener('click', () => void this.refresh());
        contents.append(retry);
      }
    }
    const all = h('button', { type: 'button', class: 'notice-menu__all', 'data-action': 'all' }, m.git_status_open(), icon('bx-right-arrow-alt'));
    all.addEventListener('click', () => this.open());
    this.menu.replaceChildren(h('div', { class: 'notice-menu__head' }, h('h2', {}, m.git_status_title()), h('p', { class: 'git-status__project' }, this.projectName)),
      contents, h('div', { class: 'notice-menu__foot' }, all));
    if (focused) (this.menu.querySelector<HTMLElement>(`[data-action="${focused}"]`) ?? this.menu).focus();
  }
}
