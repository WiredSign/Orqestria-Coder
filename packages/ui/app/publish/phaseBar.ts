/**
 * The wizard's progress (spec §3.0): six phases in order, as a short row of marks over the
 * conversation. A phase that is done is a check, the current one its name in a pill, each to come a
 * dot. Every name is in the list for a screen reader and shows on hover; the current one carries
 * `aria-current="step"`, and a phase that is done says "done". No question counts.
 */
import { m } from '@orqestria/i18n';
import { h, icon } from '../../src/dom';
import { phaseText } from './texts';
import type { DraftView } from './types';

export function renderPhaseBar(phases: DraftView['phases']): HTMLElement {
  return h('ol', { class: 'pub-phases', 'aria-label': m.publish_phases_label() },
    ...phases.map(({ phase, state }) => h('li', { class: 'pub-phases__item', 'data-state': state, 'aria-current': state === 'current' ? 'step' : null, title: phaseText(phase) },
      h('span', { class: 'pub-phases__mark', 'aria-hidden': 'true' }, state === 'done' ? icon('bx-check') : null),
      h('span', { class: 'pub-phases__name' }, phaseText(phase)),
      state === 'done' ? h('span', { class: 'visually-hidden' }, ` ${m.publish_phase_done()}`) : null)));
}
