import { getLocale, m } from '@orqestria/i18n';
import type { WorkItemLinks } from '../../../server/src/workItemLinks';
import { chatHref, errorTicketHref, roadmapHref, securityFindingHref } from '../../app/appLinks';
import { gitItemHref } from '../../app/gitLinks';
import { h, icon } from '../dom';

/** Native links keep keyboard navigation and the board's existing click/drag exclusions. */
export function renderWorkItemLinks(workItemId: string, links: WorkItemLinks): HTMLElement[] {
  const result: HTMLElement[] = [];
  const add = (kind: string, href: string, iconName: string, label: string, title = label) => {
    result.push(h('a', { class: `chip chip--link chip--${kind}`, href, title, 'aria-label': title }, icon(iconName), h('span', {}, label)));
  };
  if (links.chatConversationId) add('chat', chatHref(links.chatConversationId), 'bx-chat', m.board_chat_chip());
  const group = (kind: string, label: string, iconName: string, entries: Array<{ href: string; title: string }>) => {
    if (entries.length === 1) add(kind, entries[0]!.href, iconName, label, entries[0]!.title);
    else if (entries.length > 1) result.push(h('details', { class: 'chip-documents' },
      h('summary', { class: `chip chip--link chip--${kind}` }, icon(iconName), h('span', {}, label), icon('bx-chevron-down')),
      h('div', { class: 'chip-documents__list' }, ...entries.map(entry => h('a', { href: entry.href }, entry.title)))));
  };
  group('roadmap', m.board_roadmap_chip(), 'bx-sitemap', links.roadmap.map(part => ({ href: roadmapHref(part.id), title: part.title })));
  if (links.git) add('git', gitItemHref(workItemId), 'bx-git-branch', m.task_tab_git());
  if (links.documents.length) {
    const label = m.board_knowledge_chip({ count: new Intl.NumberFormat(getLocale()).format(links.documents.length) });
    result.push(h('button', { type: 'button', class: 'chip chip--link chip--knowledge', 'data-task-section': 'knowledge', 'data-work-item-id': workItemId },
      icon('bx-book-content'), h('span', {}, label)));
  }
  group('sentry', m.shell_nav_errors(), 'bx-error-alt', links.errors.map(ticket => ({ href: errorTicketHref(ticket.id), title: m.board_error_chip({ number: String(ticket.number) }) })));
  group('security', m.board_security_chip(), 'bx-shield-quarter', links.security.map(finding => ({ href: securityFindingHref(finding.id), title: finding.title })));
  return result;
}
