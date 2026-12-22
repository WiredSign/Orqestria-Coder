import { getLocale, m } from '@orqestria/i18n';
import { h } from '../src/dom';
import { renderAvatar } from '../src/render/card';
import type { AgentRef, BoardCard } from '../src/types';

/** Direct assignments on the card, including the agent currently executing it. */
export function cardInvolvesAgent(card: BoardCard, agentId: string): boolean {
  return card.lead?.id === agentId || card.workingAgent?.id === agentId
    || (card.reviewers ?? []).some((agent) => agent.id === agentId);
}

/** Always read the full board so selecting an agent does not remove the other choices. */
export function boardAgents(cards: Iterable<BoardCard>): AgentRef[] {
  const agents = new Map<string, AgentRef>();
  for (const card of cards) {
    for (const agent of [card.lead, ...(card.reviewers ?? []), card.workingAgent]) {
      if (agent) agents.set(agent.id, agent);
    }
  }
  return [...agents.values()].sort((a, b) => a.name.localeCompare(b.name, getLocale()) || a.id.localeCompare(b.id));
}

export class BoardAgentFilter {
  readonly el = h('div', { class: 'board-agent-filter', role: 'group', 'aria-label': m.board_agent_filter_label(), hidden: true });
  private projectId: string | null = null;
  private selected: string | null = null;
  private agents: AgentRef[] = [];
  private visible = false;
  private signature = '';

  constructor(private readonly onChange: (agentId: string | null) => void) {}

  get selectedAgentId(): string | null { return this.selected; }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.el.hidden = !visible || this.agents.length === 0;
  }

  update(projectId: string, cards: Iterable<BoardCard>): void {
    this.agents = boardAgents(cards);
    const previous = this.selected;
    if (this.projectId !== projectId || !this.agents.some((agent) => agent.id === this.selected)) this.selected = null;
    this.projectId = projectId;
    this.render();
    if (previous !== this.selected) this.onChange(this.selected);
  }

  private render(): void {
    this.el.hidden = !this.visible || this.agents.length === 0;
    const signature = JSON.stringify([this.selected, this.agents]);
    if (signature === this.signature) return;
    this.signature = signature;
    const focused = this.el.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).dataset.filterAgent : undefined;
    this.el.replaceChildren(...this.agents.map((agent) => {
      const selected = this.selected === agent.id;
      const label = selected ? m.board_agent_filter_clear({ name: agent.name }) : m.board_agent_filter_show({ name: agent.name });
      const avatar = renderAvatar(agent, '');
      avatar.removeAttribute('title');
      avatar.setAttribute('aria-hidden', 'true');
      const button = h('button', {
        type: 'button', class: 'board-agent-filter__agent', 'data-filter-agent': agent.id,
        'aria-label': label, title: label, 'aria-pressed': String(selected),
        'aria-controls': 'board-root',
      }, avatar);
      button.classList.toggle('is-muted', this.selected !== null && !selected);
      button.addEventListener('click', () => {
        this.selected = this.selected === agent.id ? null : agent.id;
        this.render();
        this.onChange(this.selected);
      });
      return button;
    }));
    if (focused) this.el.querySelector<HTMLButtonElement>(`[data-filter-agent="${CSS.escape(focused)}"]`)?.focus();
  }
}
