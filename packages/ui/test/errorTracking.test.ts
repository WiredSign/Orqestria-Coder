import { afterEach, expect, it, vi } from 'vitest';
import { renderErrorsPage } from '../app/errorTracking';
import type { ErrorsView, OrqestriaClient } from '../src/client/api';

afterEach(() => document.body.replaceChildren());

it('reveals and focuses a linked closed error ticket without opening its task', async () => {
  const root = document.body.appendChild(document.createElement('div'));
  const openWorkItem = vi.fn();
  const view = { settings: { enabled: true, sentryInCharge: false }, reporter: { present: true }, tickets: [
    { id: 'err-12', number: 12, status: 'resolved', level: 'error', kind: 'server', type: 'TypeError', message: 'Failure', count: 3, lastSeen: new Date().toISOString(), workItemId: 'w1' },
  ] } as ErrorsView;
  await renderErrorsPage(root, { client: { errors: async () => view } as unknown as OrqestriaClient, projectId: 'p1', openWorkItem, ticketId: 'err-12' });
  const ticket = root.querySelector<HTMLElement>('[data-ticket-id="err-12"]');
  expect(ticket).not.toBeNull();
  expect(ticket!.textContent).toContain('Failure');
  expect(document.activeElement).toBe(ticket);
  expect(openWorkItem).not.toHaveBeenCalled();
});
