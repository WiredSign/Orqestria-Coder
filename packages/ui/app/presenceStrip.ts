import { m } from '@orqestria/i18n';
import { h } from '../src/dom';
import { renderAvatar } from '../src/render/card';
import type { AgentRef } from '../src/types';

export interface PresenceEntry {
  agent: AgentRef;
  cardId: string;
  title: string | null;
}

/** The topbar's working agents: each names its task and opens it. */
export function presenceButtons(entries: PresenceEntry[], open: (cardId: string) => void): HTMLElement[] {
  return entries.map(({ agent, cardId, title }) => {
    const label = title ? m.shell_presence_agent({ name: agent.name, task: title }) : `${agent.name} ${m.board_is_working()}`;
    const button = h('button', { type: 'button', class: 'presence-strip__agent', title: label, 'aria-label': label }, renderAvatar(agent, ''));
    button.addEventListener('click', () => open(cardId));
    return button;
  });
}
