/**
 * Sidebar project switcher — ContentTrail's workspace selector (sidebar.blade.php 90-210 and
 * initSidebarWorkspaceSearch 741-860) renamed to Projects (decision D3). Bootstrap's dropdown
 * and the POST form per workspace are replaced by a self-contained component with callbacks.
 * Additions: labelled search input, aria-current on the active project, arrow-key navigation,
 * live running/blocked status instead of the member count.
 */
import { getLocale } from '@orqestria/i18n';
import { h, icon, normalizeText } from '../dom';
import type { Messages } from '../i18n';
import type { Project } from '../types';

/** ContentTrail shows the search box from six workspaces upwards. */
export const SEARCH_THRESHOLD = 6;

export interface ProjectSwitcherOptions {
  projects: Project[];
  activeId: string;
  messages: Messages;
  onSelect: (projectId: string) => void;
  onCreate?: () => void;
}

let switcherCounter = 0;

export class ProjectSwitcher {
  readonly el: HTMLElement;
  private readonly button: HTMLButtonElement;
  private readonly menu: HTMLElement;
  private readonly menuId: string;
  private searchInput: HTMLInputElement | null = null;
  private clearButton: HTMLButtonElement | null = null;
  private list: HTMLUListElement | null = null;
  private emptyEl: HTMLElement | null = null;
  private options: ProjectSwitcherOptions;
  private readonly onDocumentPointer = (ev: Event) => {
    if (!this.el.contains(ev.target as Node)) this.close(false);
  };

  constructor(options: ProjectSwitcherOptions) {
    this.options = options;
    this.menuId = `project-switcher-menu-${++switcherCounter}`;
    this.button = h('button', {
      type: 'button',
      class: 'project-switcher__button',
      'aria-expanded': 'false',
      'aria-controls': this.menuId,
      'aria-haspopup': 'true',
    });
    this.menu = h('div', { class: 'project-switcher__menu', id: this.menuId, hidden: true });
    this.el = h('div', { class: 'project-switcher' }, this.button, this.menu);

    this.button.addEventListener('click', () => (this.isOpen ? this.close() : this.open()));
    this.button.addEventListener('keydown', (ev) => {
      if (ev.key === 'ArrowDown' && !this.isOpen) {
        ev.preventDefault();
        this.open();
      }
    });
    this.menu.addEventListener('keydown', (ev) => this.onMenuKeydown(ev));
    this.render();
  }

  get isOpen(): boolean {
    return this.button.getAttribute('aria-expanded') === 'true';
  }

  update(options: Partial<ProjectSwitcherOptions>): void {
    this.options = { ...this.options, ...options };
    this.render();
  }

  open(): void {
    this.menu.hidden = false;
    this.button.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', this.onDocumentPointer);
    (this.searchInput ?? this.visibleItems()[0])?.focus();
  }

  close(returnFocus = true): void {
    if (!this.isOpen) return;
    this.menu.hidden = true;
    this.button.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', this.onDocumentPointer);
    this.resetSearch();
    if (returnFocus) this.button.focus();
  }

  destroy(): void {
    document.removeEventListener('pointerdown', this.onDocumentPointer);
    this.el.remove();
  }

  private render(): void {
    const { projects, activeId, messages } = this.options;
    const active = projects.find((p) => p.id === activeId) ?? projects[0];

    this.button.replaceChildren();
    // The name comes from the visible text, with a hidden prefix for context (WCAG 2.5.3 label in name).
    this.button.removeAttribute('aria-label');
    if (active) {
      this.button.append(
        h('span', { class: 'visually-hidden' }, `${messages.projects.switcherLabel}: `),
        projectIcon(active),
        h('span', { class: 'project-switcher__text' },
          h('span', { class: 'project-switcher__name', title: active.name }, active.name),
          statusLine(active, messages)),
        icon('bx-chevron-down', 'project-switcher__chevron'),
      );
    }

    this.menu.replaceChildren();
    this.searchInput = null;
    this.clearButton = null;
    const searchable = projects.length >= SEARCH_THRESHOLD;
    if (searchable) {
      this.searchInput = h('input', {
        type: 'text',
        autocomplete: 'off',
        placeholder: messages.projects.search,
        'aria-label': messages.projects.search,
      });
      this.clearButton = h('button', { type: 'button', class: 'project-switcher__clear', 'aria-label': messages.projects.clearSearch, hidden: true }, icon('bx-x'));
      this.searchInput.addEventListener('input', () => this.filter());
      this.searchInput.addEventListener('keydown', (ev) => this.onSearchKeydown(ev));
      this.clearButton.addEventListener('click', () => {
        this.resetSearch();
        this.searchInput?.focus();
      });
      this.menu.append(
        h('div', { class: 'project-switcher__search' }, icon('bx-search'), this.searchInput, this.clearButton),
        h('div', { class: 'project-switcher__divider' }),
      );
    }

    this.list = h('ul', { class: `project-switcher__list${searchable ? ' is-scrollable' : ''}` });
    for (const project of projects) {
      const isActive = project.id === active?.id;
      const item = h('button', {
        type: 'button',
        class: 'project-switcher__item',
        'data-project-id': project.id,
        'data-project-name': project.name,
        'aria-current': isActive ? 'true' : null,
      },
        projectIcon(project, true),
        h('span', { class: 'project-switcher__item-name' }, project.name),
        isActive ? icon('bx-check') : null,
      );
      item.addEventListener('click', () => this.select(project.id));
      this.list.appendChild(h('li', {}, item));
    }
    this.emptyEl = h('div', { class: 'project-switcher__empty', hidden: true }, icon('bx-search-alt-2'), h('span', {}, messages.projects.noMatches));
    this.menu.append(this.list, this.emptyEl);

    if (this.options.onCreate) {
      const createButton = h('button', { type: 'button' }, icon('bx-plus'), h('span', {}, messages.projects.newProject));
      createButton.addEventListener('click', () => {
        this.close();
        this.options.onCreate?.();
      });
      this.menu.appendChild(h('div', { class: 'project-switcher__new' }, createButton));
    }
  }

  private select(projectId: string): void {
    this.close();
    if (projectId !== this.options.activeId) this.options.onSelect(projectId);
  }

  private items(): HTMLButtonElement[] {
    return Array.from(this.menu.querySelectorAll<HTMLButtonElement>('.project-switcher__item'));
  }

  private visibleItems(): HTMLButtonElement[] {
    return this.items().filter((item) => !item.closest('li')?.hidden);
  }

  private filter(): void {
    const query = normalizeText(this.searchInput?.value ?? '');
    let matches = 0;
    for (const item of this.items()) {
      const hit = !query || normalizeText(item.dataset.projectName ?? '').includes(query);
      const li = item.closest('li');
      if (li) li.hidden = !hit;
      if (hit) matches++;
    }
    if (this.emptyEl) this.emptyEl.hidden = matches > 0;
    if (this.clearButton) this.clearButton.hidden = !(this.searchInput?.value.trim());
  }

  private resetSearch(): void {
    if (!this.searchInput) return;
    this.searchInput.value = '';
    this.filter();
  }

  private onSearchKeydown(ev: KeyboardEvent): void {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      if (this.searchInput?.value) this.resetSearch();
      else this.close();
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      const first = this.visibleItems()[0];
      if (first?.dataset.projectId) this.select(first.dataset.projectId);
    } else if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      this.visibleItems()[0]?.focus();
    }
  }

  private onMenuKeydown(ev: KeyboardEvent): void {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      this.close();
      return;
    }
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
    const items = this.visibleItems();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (index === -1) return;
    ev.preventDefault();
    const next = ev.key === 'ArrowDown' ? index + 1 : index - 1;
    if (next < 0) (this.searchInput ?? items[items.length - 1])?.focus();
    else items[next % items.length]?.focus();
  }
}

function projectIcon(project: Project, small = false): HTMLElement {
  const el = h('span', { class: `project-icon${small ? ' project-icon--sm' : ''}`, 'aria-hidden': 'true' });
  if (project.iconUrl) el.appendChild(h('img', { src: project.iconUrl, alt: '' }));
  else {
    el.classList.add('project-icon--folder');
    const words = project.name.trim().split(/[\s_-]+/u).filter(Boolean);
    const monogram = (words.length > 1 ? words.slice(0, 2).map(word => Array.from(word)[0]).join('') : Array.from(words[0] ?? '').slice(0, 2).join('')).toLocaleUpperCase(getLocale());
    el.appendChild(h('span', { class: 'project-icon__monogram' }, monogram));
  }
  return el;
}

function statusLine(project: Project, messages: Messages): HTMLElement {
  const line = h('span', { class: 'project-switcher__status' });
  const running = project.runningCount ?? 0;
  const blocked = project.blockedCount ?? 0;
  if (running) line.appendChild(h('span', { class: 'is-running' }, messages.projects.running(running)));
  if (blocked) line.appendChild(h('span', { class: 'is-blocked' }, messages.projects.blocked(blocked)));
  if (!running && !blocked) line.textContent = messages.projects.idle;
  return line;
}
