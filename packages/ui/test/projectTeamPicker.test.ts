import { afterEach, expect, it, vi } from 'vitest';
import { createProjectTeamSelector } from '../app/projectTeamPicker';
import type { ServerAgent } from '../src/client/api';
import { settle } from './publishFixtures';

const agent = (id: string, name: string, role: string, active = true): ServerAgent => ({
  id, name, role, active, avatarUrl: null, provider: 'codex', preferredModel: 'astra', fallbackModels: [],
  persona: { primaryObjective: `${name} custom objective` },
});
afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

it('loads the full live team and preserves selected specialists by name when real IDs arrive', async () => {
  let finish!: (agents: ServerAgent[]) => void;
  const team = vi.fn(() => new Promise<ServerAgent[]>(resolve => { finish = resolve; }));
  const selector = createProjectTeamSelector({ client: { team }, initialContext: { name: 'Web app' } });
  document.body.append(selector.element);
  selector.element.querySelector<HTMLInputElement>('#pt-auto-team')!.click();
  selector.element.querySelector<HTMLButtonElement>('[data-team-mode="advanced"]')!.click();
  expect(selector.selectedAgentIds()?.length).toBeGreaterThan(0);

  finish([agent('live-leo', 'Leo', 'Custom backend specialist'), agent('live-jett', 'Jett', 'Custom game specialist', false)]);
  await settle();

  expect(team).toHaveBeenCalledExactlyOnceWith();
  expect(selector.element.querySelectorAll('[data-picker-agent]')).toHaveLength(2);
  expect(selector.element.querySelector('[data-picker-agent="live-leo"]')?.textContent).toContain('Custom backend specialist');
  expect(selector.element.querySelector('[data-picker-agent="live-jett"]')?.textContent).toContain('Jett custom objective');
  expect(selector.selectedAgentIds()).toEqual(['live-leo']);
  selector.element.querySelector<HTMLInputElement>('[data-agent-id="live-jett"]')!.click();
  expect(selector.selectedAgentIds()).toEqual(['live-leo', 'live-jett']);
});

it('keeps an explicitly supplied roster without loading a replacement team', async () => {
  const team = vi.fn(async () => [agent('unexpected', 'Jett', 'Game specialist')]);
  const selector = createProjectTeamSelector({ client: { team }, agents: [agent('chosen-leo', 'Leo', 'Backend specialist')] });
  document.body.append(selector.element);
  selector.element.querySelector<HTMLInputElement>('#pt-auto-team')!.click();
  await settle();
  expect(team).not.toHaveBeenCalled();
  expect(selector.selectedAgentIds()).toEqual(['chosen-leo']);
});
