/**
 * The other way round (Roadmap design §9): the Roadmap parts a work item builds, as the work item modal
 * shows them under its title: a soft band in the Roadmap's colour, the path as a breadcrumb (the part
 * itself strongest), each opening the Roadmap.
 */
import { m } from '@orqestria/i18n';
import { h, icon } from '../../src/dom';

function renderCrumbs(segments: string[]): HTMLElement[] {
  return segments.flatMap((title, i) => [
    ...(i ? [h('span', { class: 'td-roadmap__sep', 'aria-hidden': 'true' }, ' › ')] : []),
    h('span', { class: i === segments.length - 1 ? 'td-roadmap__part' : 'td-roadmap__parent' }, title),
  ]);
}

function renderLinkButton(
  part: { itemId: string; path: string[] },
  displaySegments: string[],
  onOpen: (itemId: string) => void,
): HTMLButtonElement {
  const path = part.path.join(' › ');
  const label = m.roadmap_work_item_open({ path });
  const button = h(
    'button',
    { type: 'button', class: 'td-roadmap__link', title: label, 'aria-label': label },
    ...renderCrumbs(displaySegments),
    icon('bx-right-arrow-alt', 'td-roadmap__go'),
  );
  button.addEventListener('click', () => onOpen(part.itemId));
  return button;
}

function sharedPrefix(paths: string[][]): string[] {
  const first = paths[0];
  if (!first) return [];
  let len = first.length;
  for (let i = 1; i < paths.length; i++) {
    const cur = paths[i];
    if (!cur) continue;
    len = Math.min(len, cur.length);
    for (let j = 0; j < len; j++) {
      if (cur[j] !== first[j]) {
        len = j;
        break;
      }
    }
  }
  return first.slice(0, Math.max(1, len));
}

export function renderWorkItemParts(parts: Array<{ itemId: string; path: string[] }>, onOpen: (itemId: string) => void): HTMLElement | null {
  if (!parts.length) return null;
  const seen = new Set<string>();
  const unique = parts.filter((part) => {
    if (seen.has(part.itemId)) return false;
    seen.add(part.itemId);
    return true;
  });

  const groups = new Map<string, Array<{ itemId: string; path: string[] }>>();
  for (const part of unique) {
    const root = part.path[0] ?? part.itemId;
    const list = groups.get(root);
    if (list) list.push(part);
    else groups.set(root, [part]);
  }

  const rows: HTMLElement[] = [];
  for (const group of groups.values()) {
    const only = group[0];
    if (group.length === 1 && only) {
      rows.push(renderLinkButton(only, only.path, onOpen));
      continue;
    }
    const prefix = sharedPrefix(group.map(part => part.path));
    const prefixLabel = prefix.join(' › ');
    const toggleLabel = m.roadmap_toggle({ title: prefixLabel });
    const summary = h(
      'button',
      {
        type: 'button',
        class: 'td-roadmap__summary',
        title: toggleLabel,
        'aria-label': toggleLabel,
        'aria-expanded': 'false',
      },
      h('span', { class: 'td-roadmap__summary-path' }, ...renderCrumbs(prefix)),
      h(
        'span',
        { class: 'td-roadmap__summary-right' },
        h('span', { class: 'td-roadmap__count' }, m.roadmap_archived_count({ count: group.length })),
        icon('bx-chevron-down', 'td-roadmap__chevron'),
      ),
    );
    const children = h(
      'div',
      { class: 'td-roadmap__children' },
      ...group.map((part) => {
        const rel = part.path.length > prefix.length
          ? part.path.slice(prefix.length)
          : [part.path[part.path.length - 1] ?? ''];
        return renderLinkButton(part, rel, onOpen);
      }),
    );
    const groupEl = h('div', { class: 'td-roadmap__group' }, summary, children);
    summary.addEventListener('click', () => {
      const open = groupEl.classList.toggle('is-open');
      summary.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    rows.push(groupEl);
  }

  const isMulti = unique.length > 1;
  return h('div', { class: isMulti ? 'td-roadmap td-roadmap--tree' : 'td-roadmap' },
    h('span', { class: 'td-roadmap__mark', 'aria-hidden': 'true' }, icon('bx-sitemap')),
    h('span', { class: 'td-roadmap__label' }, m.roadmap_work_item_label()),
    h('div', { class: 'td-roadmap__links' }, ...rows));
}
