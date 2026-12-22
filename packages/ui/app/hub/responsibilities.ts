import { m } from '@orqestria/i18n';
import { h } from '../../src/dom';
import type { Responsibility } from '../../src/client/api';

/** The plan's professional areas: who answers for each, who checks it independently, and what shows it is right. */
export function responsibilityTable(rows: readonly Responsibility[] | undefined): HTMLElement[] {
  if (!rows?.length) return [];
  const head = [m.hub_task_area(), m.hub_task_area_owner(), m.hub_task_area_reviewer(), m.hub_task_area_evidence()];
  return [
    h('div', { class: 'hub-task__section' }, m.hub_task_areas()),
    h('div', { class: 'hub-task__areas' }, h('table', { 'aria-label': m.hub_task_areas() },
      h('thead', {}, h('tr', {}, ...head.map((label) => h('th', { scope: 'col' }, label)))),
      h('tbody', {}, ...rows.map((row) => h('tr', {}, h('th', { scope: 'row' }, row.area), h('td', {}, row.owner), h('td', {}, row.reviewer), h('td', {}, row.evidence)))))),
  ];
}
