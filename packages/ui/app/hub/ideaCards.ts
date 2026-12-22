import { m } from '@orqestria/i18n';
import type { HubIdea } from '../../src/client/api';
import { h, icon } from '../../src/dom';

/** An idea's text comes from a model: it only ever becomes text nodes. */
export function ideaCard(idea: HubIdea, use: () => void): HTMLElement {
  const card = h('button', { type: 'button', class: 'hub-action' },
    h('span', { class: 'hub-action__head' },
      h('span', { class: 'hub-action__icon' }, icon(idea.icon)),
      h('span', { class: 'hub-action__kind' }, idea.kind === 'extends_feature' && idea.feature ? m.hub_ideas_extends({ feature: idea.feature }) : m.hub_ideas_new_feature())),
    h('span', { class: 'hub-action__title' }, idea.title),
    h('span', { class: 'hub-action__text' }, idea.why));
  card.addEventListener('click', use);
  return card;
}

/** Decorative placeholders share the real cards' layout; the header announces loading once. */
export function ideaSkeleton(): HTMLElement {
  const bar = (kind: string) => h('span', { class: `hub-idea-skeleton__bar hub-idea-skeleton__bar--${kind}` });
  return h('div', { class: 'hub-idea-skeleton', 'aria-hidden': 'true' },
    bar('icon'),
    h('span', { class: 'hub-idea-skeleton__lines' }, bar('title'), bar('title-short')),
    h('span', { class: 'hub-idea-skeleton__lines' }, bar('text'), bar('text'), bar('text-short')));
}
