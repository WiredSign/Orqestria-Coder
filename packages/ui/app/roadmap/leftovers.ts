/**
 * What several agents left behind, under the strip (Roadmap design §9.1): "{n} branch nincs mergelve ·
 * {k} helyen nem commitolt módosítás", only when there is any, and on a click the list: what each is,
 * whose it is, why it is left over and how old. Its buttons open what exists already (the work item,
 * its conversation, the Version Control page); the Roadmap never merges, commits or deletes (C29).
 */
import { getLocale, m } from '@orqestria/i18n';
import type { LeftoverOwner, LeftoverReason, RoadmapLeftovers, UncommittedPlace, UnmappedFiles, UnmergedBranch } from '../../src/client/api';
import { h } from '../../src/dom';

export interface LeftoversDeps {
  openWorkItem: (id: string) => void;
  openConversation: (id: string) => void;
  openGit: () => void;
}

const OWNER: Record<LeftoverOwner, () => string> = {
  orqestria: () => m.roadmap_owner_orqestria(),
  'claude-code': () => 'Claude Code', // i18n-ignore: a product name
  codex: () => 'Codex', // i18n-ignore: a product name
  person_or_tool: () => m.roadmap_owner_person_or_tool(),
  unknown: () => m.roadmap_owner_unknown(),
};

const REASON: Record<LeftoverReason, () => string> = {
  done: () => m.roadmap_reason_done(),
  cancelled: () => m.roadmap_reason_cancelled(),
  failed: () => m.roadmap_reason_failed(),
  archived: () => m.roadmap_reason_archived(),
  blocked: () => m.roadmap_reason_blocked(),
  no_work_item: () => m.roadmap_reason_no_work_item(),
  other: () => m.roadmap_reason_other(),
};

/** "3 hours ago", in the page's language. */
function ago(iso: string | null): string {
  if (!iso) return '';
  const seconds = (new Date(iso).getTime() - Date.now()) / 1000;
  const format = new Intl.RelativeTimeFormat(getLocale(), { numeric: 'auto' });
  const steps: Array<[Intl.RelativeTimeFormatUnit, number]> = [['day', 86_400], ['hour', 3600], ['minute', 60]];
  for (const [unit, size] of steps) if (Math.abs(seconds) >= size) return format.format(Math.round(seconds / size), unit);
  return format.format(0, 'minute');
}

export function renderLeftovers(strip: HTMLElement, leftovers: RoadmapLeftovers, deps: LeftoversDeps): void {
  strip.querySelector('.rm-leftovers-wrap')?.remove();
  const { branches, uncommitted } = leftovers;
  const unmapped = leftovers.unmapped ?? { files: [], total: 0 };
  if (!branches.length && !uncommitted.length && !unmapped.total) return;
  const summary = [
    branches.length ? m.roadmap_leftovers_branches({ count: branches.length }) : '',
    uncommitted.length ? m.roadmap_leftovers_places({ count: uncommitted.length }) : '',
    unmapped.total ? m.roadmap_leftovers_unmapped({ count: unmapped.total }) : '',
  ].filter(Boolean).join(' · ');
  const toggle = h('button', { type: 'button', class: 'rm-link rm-leftovers__toggle', 'aria-expanded': 'false' }, summary);
  const list = h('div', { class: 'rm-leftovers', hidden: true });
  toggle.addEventListener('click', () => {
    const open = toggle.getAttribute('aria-expanded') !== 'true';
    toggle.setAttribute('aria-expanded', String(open));
    list.hidden = !open;
    if (open && !list.firstChild) list.append(...content(branches, uncommitted, unmapped, deps));
  });
  strip.append(h('div', { class: 'rm-leftovers-wrap' }, toggle, list));
}

function content(branches: UnmergedBranch[], uncommitted: UncommittedPlace[], unmapped: UnmappedFiles, deps: LeftoversDeps): HTMLElement[] {
  const git = () => {
    const b = h('button', { type: 'button', class: 'rm-link' }, m.shell_nav_git());
    b.addEventListener('click', deps.openGit);
    return b;
  };
  const sections: HTMLElement[] = [];
  if (branches.length) {
    sections.push(h('h3', { class: 'rm-leftovers__heading' }, m.roadmap_leftovers_branches_heading()), h('ul', { class: 'rm-leftovers__list' }, ...branches.map((b) => {
      const who = b.agents.length ? b.agents.join(', ') : OWNER[b.owner]();
      const actions = h('span', { class: 'rm-leftovers__actions' });
      if (b.workItem) {
        const open = h('button', { type: 'button', class: 'rm-link' }, m.roadmap_leftovers_work_item());
        const workItemId = b.workItem.id;
        open.addEventListener('click', () => deps.openWorkItem(workItemId));
        actions.append(open);
        if (b.workItem.conversationId) {
          const chat = h('button', { type: 'button', class: 'rm-link' }, m.roadmap_leftovers_conversation());
          const conversationId = b.workItem.conversationId;
          chat.addEventListener('click', () => deps.openConversation(conversationId));
          actions.append(chat);
        }
      }
      actions.append(git());
      return h('li', { class: 'rm-leftovers__row' },
        h('code', { class: 'rm-leftovers__name' }, b.branch),
        h('span', {}, b.workItem ? b.workItem.title : m.roadmap_leftovers_no_work_item()),
        h('span', { class: 'rm-leftovers__meta' }, [m.roadmap_leftovers_by({ who }), REASON[b.reason](), m.roadmap_leftovers_ahead({ count: b.ahead }), m.roadmap_leftovers_last_commit({ when: ago(b.lastCommitAt) })].join(' · ')),
        actions);
    })));
  }
  if (uncommitted.length) {
    sections.push(h('h3', { class: 'rm-leftovers__heading' }, m.roadmap_leftovers_places_heading()), h('ul', { class: 'rm-leftovers__list' }, ...uncommitted.map((u) => {
      const where = u.scope === 'checkout' ? m.roadmap_leftovers_project_folder() : u.path;
      const who = u.workItem ? `${u.workItem.title} (${u.agents.join(', ') || OWNER[u.owner]()})` : OWNER[u.owner]();
      const files = u.incomplete ? m.roadmap_leftovers_files_more({ count: u.files }) : m.roadmap_leftovers_files({ count: u.files });
      return h('li', { class: 'rm-leftovers__row' },
        h('span', { class: 'rm-leftovers__name' }, where),
        h('span', {}, files),
        h('span', { class: 'rm-leftovers__meta' }, [m.roadmap_leftovers_by({ who }), u.newestAt ? m.roadmap_leftovers_changed({ when: ago(u.newestAt) }) : ''].filter(Boolean).join(' · ')),
        h('span', { class: 'rm-leftovers__actions' }, git()));
    })));
  }
  if (unmapped.total) {
    const rows = unmapped.files.map((file) => h('li', { class: 'rm-leftovers__row' }, h('code', { class: 'rm-leftovers__name' }, file)));
    if (unmapped.total > unmapped.files.length) rows.push(h('li', { class: 'rm-leftovers__row' }, h('span', { class: 'rm-leftovers__meta' }, m.roadmap_leftovers_unmapped_more({ count: unmapped.total - unmapped.files.length }))));
    sections.push(h('h3', { class: 'rm-leftovers__heading' }, m.roadmap_leftovers_unmapped_heading()), h('p', { class: 'rm-leftovers__meta' }, m.roadmap_leftovers_unmapped_hint()), h('ul', { class: 'rm-leftovers__list' }, ...rows));
  }
  return sections;
}
