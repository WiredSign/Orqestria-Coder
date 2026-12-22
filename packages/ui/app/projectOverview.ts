import { getLocale, m } from '@orqestria/i18n';
import { ApiError, type ProjectOverview } from '../src/client/api';
import { h, icon, normalizeText } from '../src/dom';
import { renderAvatar } from '../src/render/card';
import { renderMarkdown } from '../src/markdown';

type Options = {
  load: () => Promise<ProjectOverview[]>;
  onSelect: (id: string) => void | Promise<void>;
  onCreate: () => void;
  /** Pauses (true) or resumes (false) the whole project. */
  setPaused: (id: string, paused: boolean) => Promise<unknown>;
  /** Opens the project folder in Finder or File Explorer. */
  openFolder?: (id: string) => Promise<unknown>;
};

function monogram(name: string): string {
  const words = name.trim().split(/[\s_-]+/u).filter(Boolean);
  return (words.length > 1 ? words.slice(0, 2).map((word) => Array.from(word)[0]).join('') : Array.from(words[0] ?? '').slice(0, 2).join('')).toLocaleUpperCase(getLocale());
}

export class ProjectOverviewPage {
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private items: ProjectOverview[] = [];
  private query = '';
  private grid = h('div', {class: 'projects-grid'});
  private status = h('div', {class: 'projects-status', role: 'status'});
  private signature = '';
  private active = false;
  constructor(private root: HTMLElement, private options: Options) {}

  async show(): Promise<void> {
    this.hide();
    this.active = true;
    const generation = this.generation;
    this.signature = '';
    this.items = [];
    this.grid = h('div', {class: 'projects-grid'});
    this.status = h('div', {class: 'projects-status', role: 'status'}, m.common_loading());
    const search = h('input', {type: 'search', value: this.query, placeholder: m.projects_search(), 'aria-label': m.projects_search()});
    search.addEventListener('input', () => { this.query = search.value; this.draw(); });
    this.root.replaceChildren(
      h('header', {class: 'projects-topbar'},
        h('div', {class: 'cai-brand'},
          h('a', {href: '#/projects', class: 'cai-brand__home', 'aria-label': m.projects_title()},
            h('img', {class: 'cai-brand__mark', src: '/brand/orqestria-mark.png', width: 32, height: 32, alt: ''}),
            h('img', {class: 'cai-brand__name', src: '/brand/orqestria-logo.png', width: 138, height: 36, alt: 'Orqestria'}))),
        h('a', {href: '#/hub', class: 'cai-button'}, icon('bx-bot'), m.shell_nav_hub())),
      h('section', {class: 'projects-content'},
        h('div', {class: 'projects-heading'}, h('div', {}, h('h1', {}, m.projects_title()), h('p', {}, m.projects_subtitle())),
          h('label', {class: 'projects-search'}, icon('bx-search'), search)),
        this.status, this.grid));
    this.draw();
    await this.refresh(generation);
  }

  hide(): void {
    this.active = false;
    this.generation++;
    clearTimeout(this.timer);
  }

  private async refresh(generation: number): Promise<void> {
    try {
      const items = await this.options.load();
      if (!this.active || generation !== this.generation) return;
      this.status.replaceChildren(); this.status.setAttribute('role', 'status');
      const signature = JSON.stringify(items);
      this.items = items;
      if (signature !== this.signature) { this.signature = signature; this.draw(); }
    } catch (error) {
      if (!this.active || generation !== this.generation) return;
      const retry = h('button', {type: 'button', class: 'cai-button', 'data-retry': true}, m.common_retry());
      retry.addEventListener('click', () => { clearTimeout(this.timer); retry.disabled = true; void this.refresh(generation); });
      this.status.setAttribute('role', 'alert');
      this.status.replaceChildren(h('span', {}, error instanceof ApiError && error.status === 404
        ? m.projects_runtime_outdated() : m.projects_load_error()), retry);
    } finally {
      if (this.active && generation === this.generation) {
        clearTimeout(this.timer);
        // Often enough that a card's working agents and pause state follow the runs closely.
        this.timer = setTimeout(() => void this.refresh(generation), 10_000);
      }
    }
  }

  private draw(): void {
    const query = normalizeText(this.query);
    const filtered = this.items.filter((item) => normalizeText(item.name).includes(query));
    const create = h('button', {type: 'button', class: 'project-card project-card--create'},
      h('span', {class: 'project-create-art', 'aria-hidden': 'true'}),
      h('span', {}, m.projects_create()));
    create.addEventListener('click', this.options.onCreate);
    this.grid.replaceChildren(...filtered.map((item) => this.card(item)), create);
    if (!filtered.length && this.items.length) this.grid.prepend(h('p', {class: 'projects-empty'}, m.projects_no_matches()));
  }

  private card(item: ProjectOverview): HTMLElement {
    const number = new Intl.NumberFormat(getLocale());
    const count = (value: number) => number.format(value);
    const date = new Date(item.updatedAt);
    const updated = Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat(getLocale(), {dateStyle: 'medium', timeStyle: 'short'}).format(date);
    const progress = item.progressPercent !== undefined
      ? item.progressPercent
      : item.totalCount > 0 ? Math.min(item.doneCount < item.totalCount ? 99 : 100, Math.max(0, Math.floor((100 * item.doneCount) / item.totalCount + 1e-9))) : null;
    const open = h('button', {type: 'button', class: 'project-card__open', 'data-project-id': item.id}, item.name);
    open.addEventListener('click', async () => {
      open.disabled = true;
      try { await this.options.onSelect(item.id); }
      catch { if (this.active) { this.status.setAttribute('role', 'alert'); this.status.textContent = m.projects_open_error(); } }
      finally { open.disabled = false; }
    });
    const working = new Set(item.paused ? [] : item.runningAgentIds);
    // Working agents first, so their pulse is among the faces shown.
    const agents = [...item.agents].sort((a, b) => Number(working.has(b.id)) - Number(working.has(a.id)));
    const avatars = h('div', {class: 'project-card__agents'});
    for (const agent of agents.slice(0, 4)) {
      avatars.append(working.has(agent.id)
        ? renderAvatar(agent, m.projects_agent_running({name: agent.name}), 'agent-running')
        : renderAvatar(agent, agent.name));
    }
    const remaining = agents.length - 4;
    if (remaining > 0) {
      const label = m.projects_more_agents({count: count(remaining)});
      const portrait = renderAvatar(agents[4]!, label);
      portrait.setAttribute('aria-hidden', 'true');
      avatars.append(h('span', {class: 'project-card__more', title: label, 'aria-label': label},
        portrait, h('span', {class: 'project-card__more-count', 'aria-hidden': 'true'}, `+${count(remaining)}`)));
    }
    if (!item.agents.length) avatars.append(h('span', {class: 'project-card__no-agents'}, m.projects_no_agents()));
    const goal = item.goal ? (renderMarkdown(item.goal).textContent ?? '').trim() : '';
    const completion = m.projects_completion({done: count(item.doneCount), total: count(item.totalCount)});
    const running = working.size > 0;
    const pauseLabel = item.paused ? m.projects_resume() : m.projects_pause();
    const pause = h('button', {type: 'button', class: 'project-card__pause', 'aria-label': pauseLabel, title: pauseLabel, 'aria-pressed': String(item.paused)},
      icon(item.paused ? 'bx-play' : 'bx-pause'));
    pause.addEventListener('click', async () => {
      pause.disabled = true;
      try {
        await this.options.setPaused(item.id, !item.paused);
        await this.refresh(this.generation);
      } catch {
        if (this.active) { this.status.setAttribute('role', 'alert'); this.status.textContent = m.projects_pause_error(); }
      } finally { pause.disabled = false; }
    });
    const state = item.paused ? m.projects_paused() : running ? m.projects_running()
      : progress === null ? '' : progress === 100 ? m.projects_complete() : m.projects_in_progress();
    const folderLabel = m.projects_open_folder();
    const folderBtn = h('button', {type: 'button', class: 'project-folder', 'data-open-folder': item.id, 'aria-label': folderLabel, title: folderLabel},
      h('span', {class: 'project-folder__front', 'aria-hidden': 'true'}, monogram(item.name)));
    folderBtn.addEventListener('click', async () => {
      folderBtn.disabled = true;
      try { await this.options.openFolder?.(item.id); }
      catch { if (this.active) { this.status.setAttribute('role', 'alert'); this.status.textContent = m.projects_open_folder_error(); } }
      finally { folderBtn.disabled = false; }
    });
    return h('article', {class: `project-card${item.paused ? ' project-card--paused' : running ? ' project-card--running' : ''}`},
      pause,
      h('div', {class: 'project-card__header'}, folderBtn,
        h('div', {class: 'project-card__identity'}, h('h2', {}, open),
          h('p', {}, m.projects_updated({date: updated})),
          h('p', {class: item.blockedCount ? 'project-card__blocked' : ''}, m.projects_blocked({count: count(item.blockedCount)})))),
      h('p', {class: 'project-card__goal', title: goal || undefined}, goal || m.projects_no_goal()),
      h('div', {class: 'project-card__progress'},
        h('div', {class: 'project-card__progress-label'}, h('span', {}, m.projects_progress()),
          h('strong', {}, progress === null ? item.totalCount > 0 ? m.roadmap_chip_unassessed() : m.projects_no_tasks() : new Intl.NumberFormat(getLocale(), {style: 'percent', maximumFractionDigits: 0}).format(progress / 100))),
        progress === null ? null : h('div', {class: 'project-card__track', role: 'progressbar', 'aria-label': m.projects_progress(), 'aria-valuenow': progress, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuetext': completion, title: completion},
          h('span', {style: `width: ${progress}%`}))), // i18n-ignore: numeric CSS width
      h('div', {class: 'project-card__footer'}, avatars,
        h('span', {class: 'project-card__state'}, state)));
  }
}
