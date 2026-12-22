import { m } from '@orqestria/i18n';
import type { RoadmapMaintenanceConflict } from '../../src/client/api';
import { h } from '../../src/dom';

/** The alert stays until a reviewed repair applies; opening a task never reapplies stale edits. */
export function renderMaintenanceConflicts(conflicts: RoadmapMaintenanceConflict[], openWorkItem: (id: string) => void): HTMLElement | null {
  if (!conflicts.length) return null;
  const rows = conflicts.map((conflict) => {
    const open = h('button', { type: 'button', class: 'rm-link', 'aria-label': m.roadmap_maintenance_open({ title: conflict.title }) }, conflict.title);
    open.addEventListener('click', () => openWorkItem(conflict.workItemId));
    return h('li', {}, open, conflict.reason ? h('p', { class: 'rm-maintenance__reason' }, conflict.reason) : null);
  });
  return h('section', { class: 'rm-maintenance', role: 'alert' },
    h('p', { class: 'rm-maintenance__title' }, m.roadmap_maintenance_title()),
    h('ul', { class: 'rm-maintenance__list' }, ...rows),
    h('p', { class: 'rm-maintenance__help' }, m.roadmap_maintenance_help()));
}
