import { specialistRole } from '../src/specialistLabels';
/**
 * The topbar search, ported from ContentTrail's global search (topbar.blade.php "Global Search",
 * window.triggerGlobalSearch and window.renderGlobalSearchResults; GlobalSearchController): one
 * bar over every page and, from the second character, a dropdown under it with the results
 * grouped by kind. Each row has its picture (an agent's portrait, Cortex's mark, a document's own
 * knowledge graph, else the kind's icon), a title, a subtitle and, for some kinds, a second action
 * on the right, as in ContentTrail.
 *
 * The runtime finds the work items, conversations and documents of the active project, the skills
 * and the AI team (GET /api/search); the menu items are matched here, from the sidebar. Beyond
 * ContentTrail: the arrow keys and Enter pick a result, Escape closes the list, and Ctrl/⌘ K
 * jumps to the bar from anywhere.
 */
import { m } from '@orqestria/i18n';
import { ApiError, type KnowledgeGraph, type OrqestriaClient, type SearchResults } from '../src/client/api';
import { h, icon, initial, normalizeText } from '../src/dom';
import type { Messages } from '../src/i18n';
import { relativeTime } from './dashboard';
import { DOC_TYPES } from './knowledge';
import { drawDocumentThumbnail } from './knowledgeGraph';

export const MIN_QUERY = 2;
const DEBOUNCE_MS = 300;
/** The knowledge map behind the document thumbnails is read once a minute at most. */
const GRAPH_TTL_MS = 60_000;

export interface MenuEntry {
  title: string;
  href: string;
  icon: string;
}

export type SearchTarget =
  | { kind: 'menu'; href: string }
  | { kind: 'work_item'; id: string }
  | { kind: 'conversation'; id: string }
  | { kind: 'document'; id: string; graph?: boolean }
  | { kind: 'skill'; id: string; edit?: boolean }
  | { kind: 'agent'; id: string; edit?: boolean };

export interface GlobalSearchOptions {
  client: Pick<OrqestriaClient, 'search' | 'knowledgeGraph'>;
  messages: Pick<Messages, 'types' | 'states'>;
  /** The project whose work items, conversations and documents are searched. */
  projectId: () => string | null;
  menus: () => MenuEntry[];
  onOpen: (target: SearchTarget) => void;
  debounceMs?: number;
}

interface Row {
  title: string;
  subtitle: string;
  thumb: () => HTMLElement;
  target: SearchTarget;
  action?: { label: string; icon: string; target: SearchTarget };
}

interface Group {
  label: string;
  rows: Row[];
}

/** The board's column colours, so a work item shows where it stands. */
const STATE_COLOR: Record<string, string> = {
  backlog: '#64748b', ready: '#3b82f6', running: '#f97316', waiting_approval: '#f97316', paused: '#f97316',
  validating: '#8b5cf6', blocked: '#ef4444', failed: '#ef4444', review: '#0ea5e9', done: '#22c55e', deployed: '#14b8a6', cancelled: '#94a3b8',
};
const TYPE_ICON: Record<string, string> = { epic: 'bx-layer', task: 'bx-task', subtask: 'bx-subdirectory-right', bug: 'bx-bug', spike: 'bx-bulb' };
/** knowledge.css .kb-icon and its tones. */
const DOC_TONE: Record<string, string> = { adr: '#8b5cf6', bug: '#e11d48', spike: '#d97706', note: '#0284c7' };
/** Where a skill was found: a CLI's own folder (by its name), or one of Orqestria's places. */
function skillOrigin(origin: string): string | undefined {
  const names: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex', shared: '~/.agents', antigravity: 'Antigravity' };
  const places: Record<string, () => string> = {
    configured: m.search_origin_configured, project: m.search_origin_project, manual: m.search_origin_manual, import: m.search_origin_import,
  };
  return names[origin] ?? places[origin]?.();
}

/** Cortex, the Agent Hub's own assistant, answers a conversation without an agent. */
const CORTEX = 'Cortex'; // i18n-ignore: a name

/** The sidebar's links, which are the app's menu (ContentTrail lists its menus by hand). */
export function readMenus(nav: ParentNode): MenuEntry[] {
  return [...nav.querySelectorAll<HTMLAnchorElement>('a[href^="#/"]')].map((a) => ({
    // The label, not a count pill next to it.
    title: (a.querySelector('span') ?? a).textContent?.trim() ?? '',
    href: a.getAttribute('href')!,
    icon: [...(a.querySelector('i')?.classList ?? [])].find((c) => c.startsWith('bx-')) ?? 'bx-link',
  })).filter((menu) => menu.title);
}

export function matchMenus(menus: MenuEntry[], query: string): MenuEntry[] {
  const words = normalizeText(query).split(/\s+/).filter(Boolean);
  return menus.filter((menu) => words.every((w) => normalizeText(menu.title).includes(w)));
}

/** The dropdown's groups, in ContentTrail's order: the project's records first, the menu last. */
export function buildGroups(results: SearchResults | null, menus: MenuEntry[], o: Pick<GlobalSearchOptions, 'messages'>, thumbs: Thumbs): Group[] {
  const groups: Group[] = [];
  const add = (label: string, rows: Row[]) => {
    if (rows.length) groups.push({ label, rows });
  };
  if (results) {
    add(m.search_group_work_items(), results.workItems.map((w) => ({
      title: w.title,
      subtitle: w.snippet ?? `${o.messages.types[w.type as keyof Messages['types']] ?? w.type} · ${o.messages.states[w.state as keyof Messages['states']] ?? w.state}`,
      thumb: () => tile(TYPE_ICON[w.type] ?? 'bx-task', STATE_COLOR[w.state] ?? '#64748b'),
      target: { kind: 'work_item', id: w.id },
    })));
    add(m.search_group_conversations(), results.conversations.map((c) => ({
      title: c.title,
      subtitle: c.snippet ?? `${c.agent?.name ?? CORTEX} · ${c.running ? m.search_answering_now() : relativeTime(c.updatedAt)}`,
      thumb: () => (c.agent ? portrait(c.agent.name, c.agent.avatarUrl) : h('span', { class: 'gsearch-thumb gsearch-thumb--cortex' })),
      target: { kind: 'conversation', id: c.id },
    })));
    add(m.search_group_knowledge(), results.documents.map((d) => ({
      title: d.title,
      subtitle: d.snippet ?? `${DOC_TYPES[d.docType]?.label ?? d.docType} · ${d.status}`,
      thumb: () => thumbs.document(d.id, d.docType),
      target: { kind: 'document', id: d.id },
      action: { label: m.search_action_graph(), icon: 'bx-network-chart', target: { kind: 'document', id: d.id, graph: true } },
    })));
    add(m.search_group_skills(), results.skills.map((s) => ({
      title: s.title,
      // The origin first: the same skill can come from more than one CLI's folder.
      subtitle: [skillOrigin(s.origin) ?? s.origin, s.description].filter(Boolean).join(' · '),
      thumb: () => tile('bx-extension', '#059669'),
      target: { kind: 'skill', id: s.id },
      action: { label: m.common_edit(), icon: 'bx-edit', target: { kind: 'skill', id: s.id, edit: true } },
    })));
    add(m.search_group_team(), results.agents.map((a) => ({
      title: a.title,
      subtitle: a.active ? specialistRole({ name: a.title, role: a.role }) : m.search_agent_inactive({ role: specialistRole({ name: a.title, role: a.role }) }),
      thumb: () => portrait(a.title, a.avatarUrl),
      // As in ContentTrail, an agent opens a chat with it; an inactive one cannot chat, so it opens to edit.
      target: { kind: 'agent', id: a.id, edit: !a.active },
      ...(a.active ? { action: { label: m.common_edit(), icon: 'bx-edit', target: { kind: 'agent', id: a.id, edit: true } } satisfies Row['action'] } : {}),
    })));
  }
  add(m.search_group_menu(), menus.map((menu) => ({ title: menu.title, subtitle: m.search_menu_subtitle(), thumb: () => tile(menu.icon), target: { kind: 'menu', href: menu.href } })));
  return groups;
}

/** ContentTrail's 32px icon square; tinted with the given colour when there is one. */
function tile(iconName: string, color?: string): HTMLElement {
  return h('span', { class: 'gsearch-thumb gsearch-thumb--icon', style: color ? `--gsearch-tint: ${color}` : null }, icon(iconName));
}

function portrait(name: string, avatarUrl: string | null): HTMLElement {
  const box = h('span', { class: 'gsearch-thumb gsearch-thumb--face' });
  if (!avatarUrl) {
    box.textContent = initial(name);
    return box;
  }
  const img = h('img', { src: avatarUrl, alt: '', loading: 'lazy' });
  img.addEventListener('error', () => {
    box.textContent = initial(name);
  }, { once: true });
  box.appendChild(img);
  return box;
}

/** Draws each document's own graph (ContentTrail's .topbar-graph-thumb), from one read of the map. */
export class Thumbs {
  private readonly client: Pick<OrqestriaClient, 'knowledgeGraph'>;
  private readonly projectId: () => string | null;
  private graph: { projectId: string; at: number; promise: Promise<KnowledgeGraph | null> } | null = null;

  constructor(client: Pick<OrqestriaClient, 'knowledgeGraph'>, projectId: () => string | null) {
    this.client = client;
    this.projectId = projectId;
  }

  /** The document type's icon, as in the Knowledge Base list, until its own graph is drawn. */
  document(documentId: string, docType: string): HTMLElement {
    const t = DOC_TYPES[docType] ?? DOC_TYPES.note!;
    const placeholder = tile(t.icon, DOC_TONE[t.tone ?? ''] ?? '#6366f1');
    const graph = this.read();
    if (!graph) return placeholder;
    void graph.then((g) => {
      const canvas = h('canvas', { width: 64, height: 64 });
      if (!g || !placeholder.isConnected || !drawDocumentThumbnail(canvas, g, documentId)) return;
      placeholder.replaceWith(h('span', { class: 'gsearch-thumb gsearch-thumb--graph' }, canvas));
    });
    return placeholder;
  }

  private read(): Promise<KnowledgeGraph | null> | null {
    const projectId = this.projectId();
    if (!projectId) return null;
    if (!this.graph || this.graph.projectId !== projectId || Date.now() - this.graph.at > GRAPH_TTL_MS) {
      this.graph = { projectId, at: Date.now(), promise: this.client.knowledgeGraph(projectId).catch(() => null) };
    }
    return this.graph.promise;
  }
}

let instances = 0;

export class GlobalSearch {
  readonly el: HTMLElement;
  readonly input: HTMLInputElement;
  private readonly o: GlobalSearchOptions;
  private readonly dropdown: HTMLElement;
  private readonly listbox: HTMLElement;
  private readonly prefix: string;
  private readonly thumbs: Thumbs;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Each search is numbered; an answer to an older one is dropped. */
  private sequence = 0;
  private options: Array<{ el: HTMLElement; row: Row }> = [];
  private active = -1;

  constructor(options: GlobalSearchOptions) {
    this.o = options;
    this.prefix = `gsearch-${++instances}`;
    this.thumbs = new Thumbs(options.client, options.projectId);
    this.input = h('input', {
      type: 'text',
      class: 'gsearch-input',
      placeholder: m.search_placeholder(),
      autocomplete: 'off',
      spellcheck: 'false',
      role: 'combobox',
      'aria-label': m.search_label(),
      'aria-autocomplete': 'list',
      'aria-expanded': 'false',
      'aria-controls': `${this.prefix}-list`,
      'aria-keyshortcuts': 'Control+K Meta+K',
    });
    this.listbox = h('div', { id: `${this.prefix}-list`, class: 'gsearch-list', role: 'listbox', 'aria-label': m.search_results_label() });
    this.dropdown = h('div', { class: 'gsearch-dropdown', hidden: true }, this.listbox);
    this.el = h('div', { class: 'cai-search gsearch' }, icon('bx-search', 'gsearch-icon'), this.input, this.dropdown);

    this.input.addEventListener('input', () => this.schedule());
    this.input.addEventListener('keydown', (event) => this.onKey(event));
    this.input.addEventListener('focus', () => {
      if (this.input.value.trim().length >= MIN_QUERY && this.listbox.childElementCount) this.setOpen(true);
    });
    // A click in the list must not take the focus from the bar before it lands.
    this.dropdown.addEventListener('mousedown', (event) => event.preventDefault());
    this.el.addEventListener('focusout', (event) => {
      if (!this.el.contains(event.relatedTarget as Node | null)) this.setOpen(false);
    });
  }

  /** Ctrl/⌘ K anywhere puts the cursor in the bar. */
  bindShortcut(target: Pick<Document, 'addEventListener'> = document): void {
    target.addEventListener('keydown', (event) => {
      const e = event as KeyboardEvent;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        this.input.focus();
        this.input.select();
      }
    });
  }

  close(): void {
    clearTimeout(this.timer);
    this.sequence++;
    this.setOpen(false);
  }

  private schedule(): void {
    clearTimeout(this.timer);
    const query = this.input.value.trim();
    if (query.length < MIN_QUERY) {
      this.sequence++;
      this.setOpen(false);
      this.listbox.replaceChildren();
      this.options = [];
      return;
    }
    // As in ContentTrail, the list opens on the spinner at once and fills when the typing stops.
    this.renderLoading();
    this.setOpen(true);
    this.timer = setTimeout(() => void this.run(query), this.o.debounceMs ?? DEBOUNCE_MS);
  }

  private async run(query: string): Promise<void> {
    const ticket = ++this.sequence;
    const menus = matchMenus(this.o.menus(), query);
    let results: SearchResults | null = null;
    let failure: string | null = null;
    try {
      results = await this.o.client.search(query, this.o.projectId());
    } catch (error) {
      // A runtime started before the search was added answers its route with "No such route".
      failure = error instanceof ApiError && error.status === 404 && error.code === 'not_found'
        ? m.search_restart_runtime()
        : m.search_unreachable();
    }
    if (ticket !== this.sequence) return;
    this.render(buildGroups(results, menus, this.o, this.thumbs), query, failure);
    if (document.activeElement === this.input) this.setOpen(true);
  }

  private renderLoading(): void {
    this.options = [];
    this.setActive(-1);
    this.listbox.replaceChildren(h('div', { class: 'gsearch-status', role: 'status' }, h('span', { class: 'gsearch-spinner', 'aria-hidden': 'true' }), h('span', { class: 'visually-hidden' }, m.search_searching())));
  }

  private render(groups: Group[], query: string, failure: string | null): void {
    this.options = [];
    const nodes: HTMLElement[] = [];
    if (failure) nodes.push(h('div', { class: 'gsearch-status gsearch-status--error', role: 'alert' }, failure));
    if (!groups.length && !failure) nodes.push(h('div', { class: 'gsearch-status', role: 'status' }, m.search_no_results({ query })));
    groups.forEach((group, g) => {
      const headingId = `${this.prefix}-g${g}`;
      const section = h('div', { class: 'gsearch-group', role: 'group', 'aria-labelledby': headingId }, h('div', { class: 'gsearch-heading', id: headingId }, group.label));
      for (const row of group.rows) {
        const index = this.options.length;
        const option = h('div', { class: 'gsearch-option', role: 'option', id: `${this.prefix}-o${index}`, 'aria-selected': 'false' },
          row.thumb(),
          h('span', { class: 'gsearch-copy' }, h('span', { class: 'gsearch-title' }, row.title), h('span', { class: 'gsearch-subtitle' }, row.subtitle)));
        option.addEventListener('click', () => this.open(row.target));
        option.addEventListener('mousemove', () => {
          if (this.active !== index) this.setActive(index);
        });
        if (row.action) {
          const { action } = row;
          const button = h('button', { type: 'button', class: 'gsearch-action', tabindex: '-1', 'aria-label': `${action.label}: ${row.title}` }, icon(action.icon), action.label);
          button.addEventListener('click', (event) => {
            event.stopPropagation();
            this.open(action.target);
          });
          option.appendChild(button);
        }
        this.options.push({ el: option, row });
        section.appendChild(option);
      }
      nodes.push(section);
    });
    this.listbox.replaceChildren(...nodes);
    this.setActive(-1);
  }

  private onKey(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      if (this.dropdown.hidden) this.input.blur();
      else this.close();
      event.preventDefault();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!this.options.length) return;
      event.preventDefault();
      this.setOpen(true);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = this.active < 0 ? (step > 0 ? 0 : this.options.length - 1) : (this.active + step + this.options.length) % this.options.length;
      this.setActive(next);
      return;
    }
    if (event.key === 'Enter') {
      const pick = this.options[this.active] ?? (this.options.length && !this.dropdown.hidden ? this.options[0] : undefined);
      if (!pick) return;
      event.preventDefault();
      this.open(pick.row.target);
    }
  }

  private open(target: SearchTarget): void {
    this.close();
    this.input.value = '';
    this.listbox.replaceChildren();
    this.options = [];
    this.input.blur();
    this.o.onOpen(target);
  }

  private setActive(index: number): void {
    this.options[this.active]?.el.setAttribute('aria-selected', 'false');
    this.active = index;
    const current = this.options[index];
    if (current) {
      current.el.setAttribute('aria-selected', 'true');
      this.input.setAttribute('aria-activedescendant', current.el.id);
      current.el.scrollIntoView?.({ block: 'nearest' });
    } else this.input.removeAttribute('aria-activedescendant');
  }

  private setOpen(open: boolean): void {
    this.dropdown.hidden = !open;
    this.input.setAttribute('aria-expanded', String(open));
    if (!open) this.setActive(-1);
  }
}
