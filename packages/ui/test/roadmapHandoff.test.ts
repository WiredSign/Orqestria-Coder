import { describe, expect, it, vi } from 'vitest';
import { renderHandoff } from '../app/hubHandoff';
import type { OrqestriaClient, TaskHandoff } from '../src/client/api';

const line = (criterion: string, state: 'proven' | 'waiting' | 'failed' | 'open', reason: string | null = null) =>
  ({ path: 'Ügyfelek › Jegyzetek', criterion, state, reason });

const base: TaskHandoff = {
  kind: 'handoff', title: 'Jegyzetek', summary: '', end: { state: 'merged', branch: 'main' }, live: null, steps: [], moreSteps: 0, screens: [], tests: [], tryout: null,
  reviewers: [], limits: [], workItemId: null, gitItemId: null, commit: null, tokens: null, people: [],
  roadmap: [
    line('A jegyzet megmarad', 'proven'),
    line('A jegyzet törölhető', 'failed', 'the text "Törölve" is not on the page'),
    line('A jegyzet szerkeszthető', 'waiting'),
    line('A jegyzet kereshető', 'open'),
  ],
};

const render = (note: TaskHandoff) =>
  renderHandoff(note, 'm1', [], { client: {} as OrqestriaClient, projectId: null, portrait: () => document.createElement('span'), openWorkItem: vi.fn() });

describe('the hand-off and the Roadmap', () => {
  it('lists what needs attention first, with the state as a mark and words only where they add something', () => {
    const card = render(base);
    const lines = [...card.querySelectorAll('.hub-handoff__roadmap li')].map((li) => [
      li.getAttribute('data-state'),
      li.querySelector('.hub-handoff__criterion')!.textContent,
      li.querySelector('.hub-handoff__why')?.textContent ?? null,
      li.querySelector('i')!.getAttribute('aria-label'),
    ]);
    expect(lines).toEqual([
      ['failed', 'A jegyzet törölhető', 'Not proven: the text "Törölve" is not on the page', 'Not proven: the text "Törölve" is not on the page'],
      ['waiting', 'A jegyzet szerkeszthető', 'Waiting for the check after the merge', 'Waiting for the check after the merge'],
      ['open', 'A jegyzet kereshető', null, 'No check yet'],
      ['proven', 'A jegyzet megmarad', null, 'Proven on the merged code'],
    ]);
    const title = card.querySelector('.hub-handoff__roadmap')!.closest('.hub-handoff__section')!.querySelector('.hub-handoff__section-title')!;
    expect(title.textContent).toContain('Roadmap: Ügyfelek › Jegyzetek');
    expect(title.querySelector('.hub-handoff__tally')!.textContent).toBe('1 / 4 proven');
  });

  it('counts the parts in the title when the work served several, and names each on its line', () => {
    const card = render({ ...base, roadmap: [line('A jegyzet megmarad', 'proven'), { ...line('Az irat letölthető', 'open'), path: 'Iratok › Letöltés' }] });
    const title = card.querySelector('.hub-handoff__roadmap')!.closest('.hub-handoff__section')!.querySelector('.hub-handoff__section-title')!;
    expect(title.firstChild!.textContent).toBe('Roadmap: 2 parts');
    expect([...card.querySelectorAll('.hub-handoff__roadmap li')].map((li) => li.getAttribute('title'))).toEqual(['Iratok › Letöltés', 'Ügyfelek › Jegyzetek']);
  });

  it('shows a long list in part, and the rest on a click', () => {
    const roadmap = Array.from({ length: 14 }, (_, i) => line(`Feltétel ${i + 1}`, 'open'));
    const card = render({ ...base, roadmap });
    const shown = () => [...card.querySelectorAll<HTMLElement>('.hub-handoff__roadmap li')].filter((li) => !li.hidden).length;
    expect(shown()).toBe(5);
    const more = card.querySelector<HTMLButtonElement>('.hub-handoff__roadmap-more')!;
    expect(more.textContent).toBe('Show 9 more');
    more.click();
    expect(shown()).toBe(14);
    expect(card.querySelector('.hub-handoff__roadmap-more')).toBeNull();
  });
});
