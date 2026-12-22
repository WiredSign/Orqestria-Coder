/**
 * The card under an Agent Hub reply that proposed parts for the Roadmap (Roadmap design C12): each
 * idea with why, and "Felveszem ötletként" or "Elvetem"; a decided idea says what became of it. An
 * accepted idea becomes an idea in the plan, outside the release, so nothing starts and no bar moves.
 */
import { m } from '@orqestria/i18n';
import type { ChatMessage, OrqestriaClient, RoadmapIdeaProposal } from '../src/client/api';
import { h, icon } from '../src/dom';

export interface RoadmapIdeasDeps {
  client: OrqestriaClient;
  projectId: string;
  /** The message with its ideas' new state. */
  onChange: (message: ChatMessage) => void;
  openRoadmap: () => void;
}

export function renderRoadmapIdeas(message: ChatMessage, deps: RoadmapIdeasDeps): HTMLElement | null {
  const ideas = message.roadmapIdeas ?? [];
  if (!ideas.length) return null;
  let current = ideas.map((x) => ({ ...x }));
  const decided = (idea: RoadmapIdeaProposal, status: RoadmapIdeaProposal['status']) => {
    current = current.map((x) => (x.id === idea.id ? { ...x, status } : x));
    deps.onChange({ ...message, roadmapIdeas: current });
  };
  const pending = current.filter((x) => x.status === 'pending');
  const batchError = h('span', { class: 'cai-error', role: 'alert' });
  const batch = pending.length > 1
    ? h('button', { type: 'button', class: 'cai-button cai-button--small', 'data-action': 'accept-all-roadmap-ideas' }, m.roadmap_idea_accept_all())
    : null;
  if (batch) {
    batch.addEventListener('click', async () => {
      batch.disabled = true;
      batchError.textContent = '';
      try {
        for (const item of current.filter((x) => x.status === 'pending')) {
          await deps.client.acceptRoadmapIdea(deps.projectId, item.id);
          current = current.map((x) => (x.id === item.id ? { ...x, status: 'applied' } : x));
        }
        deps.onChange({ ...message, roadmapIdeas: current });
      } catch (err) {
        batch.disabled = false;
        batchError.textContent = err instanceof Error ? err.message : String(err);
      }
    });
  }
  const rows = current.map((idea) => {
    const row = h('li', { class: 'hub-roadmap-idea' },
      h('span', { class: 'hub-roadmap-idea__title' }, idea.title),
      idea.description ? h('span', { class: 'hub-roadmap-idea__description' }, idea.description) : null,
      idea.reason ? h('span', { class: 'hub-roadmap-idea__reason' }, idea.reason) : null);
    if (idea.status === 'pending') {
      const error = h('span', { class: 'cai-error', role: 'alert' });
      const accept = h('button', { type: 'button', class: 'cai-button cai-button--primary' }, m.hub_roadmap_idea_accept());
      const dismiss = h('button', { type: 'button', class: 'cai-button' }, m.hub_roadmap_idea_dismiss());
      const act = (run: () => Promise<unknown>, status: RoadmapIdeaProposal['status']) => async () => {
        accept.disabled = dismiss.disabled = true;
        try {
          await run();
          decided(idea, status);
        } catch (err) {
          accept.disabled = dismiss.disabled = false;
          error.textContent = err instanceof Error ? err.message : String(err);
        }
      };
      accept.addEventListener('click', act(() => deps.client.acceptRoadmapIdea(deps.projectId, idea.id), 'applied'));
      dismiss.addEventListener('click', act(() => deps.client.dismissRoadmapIdea(deps.projectId, idea.id), 'dismissed'));
      row.append(h('span', { class: 'hub-roadmap-idea__actions' }, accept, dismiss, error));
    } else if (idea.status === 'applied') {
      const open = h('button', { type: 'button', class: 'rm-link' }, m.hub_roadmap_open());
      open.addEventListener('click', deps.openRoadmap);
      row.append(h('span', { class: 'hub-roadmap-idea__state' }, icon('bx-check'), m.hub_roadmap_idea_added(), ' ', open));
    } else row.append(h('span', { class: 'hub-roadmap-idea__state is-dismissed' }, m.hub_roadmap_idea_dismissed()));
    return row;
  });
  return h('div', { class: 'hub-agent hub-roadmap-ideas' },
    h('div', { class: 'hub-roadmap-ideas__title' }, icon('bx-sitemap'), m.hub_roadmap_ideas_title(), batch, batch ? batchError : null),
    h('ul', { class: 'hub-roadmap-ideas__list' }, ...rows));
}
