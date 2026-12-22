import { getLocale, m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderProjectLeadPanel } from '../app/projectLead';
import { nextMorning, renderProjectRun } from '../app/projectRun';
import type { OrqestriaClient, ProjectLeadView, ProjectRunView } from '../src/client/api';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const lead: ProjectLeadView = {
  policy: { agentId: 'a0', autonomy: 'autonomous', instructions: '', revision: 1 },
  configured: true, available: true, defaultAgentId: 'a0', defaultInstructions: '',
};
const none: ProjectRunView = { run: null, progress: null };
afterEach(() => document.body.replaceChildren());

function client(view: ProjectRunView, extra: Partial<OrqestriaClient> = {}) {
  return {
    projectRun: vi.fn(async () => view),
    startProjectRun: vi.fn(async () => ({ ...view.run!, status: 'active' })),
    stopProjectRun: vi.fn(async () => ({ ...view.run!, status: 'stopped', stoppedReason: 'person' })),
    mcp: vi.fn(async () => ({ snapshots: {}, assignments: [{ serverName: 'media-studio' }, { serverName: 'media-studio' }, { serverName: 'github' }] })),
    ...extra,
  } as unknown as OrqestriaClient;
}
async function mount(view: ProjectRunView, state: ProjectLeadView = lead, extra: Partial<OrqestriaClient> = {}) {
  const c = client(view, extra);
  const root = document.body.appendChild(document.createElement('div'));
  await renderProjectRun(root, { client: c, projectId: 'p1', lead: state });
  return { root, c };
}

describe('the project run on the lead panel', () => {
  it('is not offered at the approval level or without an available lead', async () => {
    expect((await mount(none, { ...lead, policy: { ...lead.policy, autonomy: 'approval' } })).root.querySelector('[data-action="open-project-run"]')).toBeNull();
    expect((await mount(none, { ...lead, available: false })).root.querySelector('[data-action="open-project-run"]')).toBeNull();
  });

  it('defaults to the next 07:00, 200 runs and the assigned servers as possible paid ones', async () => {
    const { root } = await mount(none);
    root.querySelector<HTMLButtonElement>('[data-action="open-project-run"]')!.click();
    await tick();
    const deadline = root.querySelector<HTMLInputElement>('[data-run-deadline]')!;
    const at = nextMorning(new Date());
    expect(new Date(deadline.value).getTime()).toBe(at.getTime());
    expect(at.getHours()).toBe(7);
    expect(at.getTime()).toBeGreaterThan(Date.now());
    expect(root.querySelector<HTMLInputElement>('[data-run-budget]')!.value).toBe('200');
    expect([...root.querySelectorAll<HTMLInputElement>('[data-run-paid]')].map((box) => box.value)).toEqual(['media-studio', 'github']);
    expect(root.textContent).toContain(m.project_lead_run_never());
  });

  it('starts with the ticked paid servers and their limits', async () => {
    const { root, c } = await mount(none);
    root.querySelector<HTMLButtonElement>('[data-action="open-project-run"]')!.click();
    await tick();
    root.querySelector<HTMLInputElement>('[data-run-paid][value="media-studio"]')!.checked = true;
    root.querySelector<HTMLInputElement>('[data-run-cap="media-studio"]')!.value = '30';
    root.querySelector<HTMLButtonElement>('[data-action="start-project-run"]')!.click();
    await tick();
    expect(c.startProjectRun).toHaveBeenCalledWith('p1', expect.objectContaining({ budget: 200, paidServers: ['media-studio'], paidCaps: { 'media-studio': 30 }, deadline: expect.stringMatching(/Z$/) }));
  });

  it('shows a running run with its progress and stops it', async () => {
    const view: ProjectRunView = {
      run: { id: 'r', status: 'active', deadline: new Date(Date.now() + 3_600_000).toISOString(), budget: 200, spent: 12, paidServers: [], paidCaps: {}, paidCalls: {} } as unknown as ProjectRunView['run'],
      progress: { total: 9, verified: 4, ownerOnly: { total: 1, confirmed: 0 }, withoutCriteria: [], state: 'open' },
    };
    const { root, c } = await mount(view);
    expect(root.querySelector('[data-run-status]')!.textContent).toContain('4');
    expect(root.querySelector('[data-run-status]')!.textContent).toContain('9');
    root.querySelector<HTMLButtonElement>('[data-action="stop-project-run"]')!.click();
    await tick();
    expect(c.stopProjectRun).toHaveBeenCalledWith('p1');
  });

  it('says how many scope parts have no criteria yet', async () => {
    const view: ProjectRunView = {
      run: { id: 'r', status: 'active', deadline: new Date(Date.now() + 3_600_000).toISOString(), budget: 200, spent: 0, paidServers: [], paidCaps: {}, paidCalls: {} } as unknown as ProjectRunView['run'],
      progress: { total: 0, verified: 0, ownerOnly: { total: 0, confirmed: 0 }, withoutCriteria: ['a', 'b'], state: 'open' },
    };
    const { root } = await mount(view);
    expect(root.textContent).toContain(m.project_lead_run_without_criteria({ count: '2' }));
  });

  it('dates a finished run by when it stopped, not by its planned end', async () => {
    const view: ProjectRunView = {
      run: { id: 'r', status: 'stopped', stoppedReason: 'person', deadline: '2026-11-06T06:00:00.000Z', stoppedAt: '2026-11-05T01:00:00.000Z', budget: 200, spent: 3, paidServers: [], paidCaps: {}, paidCalls: {} } as unknown as ProjectRunView['run'],
      progress: { total: 2, verified: 1, ownerOnly: { total: 0, confirmed: 0 }, withoutCriteria: [], state: 'open' },
    };
    const { root } = await mount(view);
    const format = (value: string) => new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
    expect(root.querySelector('[data-run-status]')!.textContent).toContain(format('2026-11-05T01:00:00.000Z'));
    expect(root.querySelector('[data-run-status]')!.textContent).not.toContain(format('2026-11-06T06:00:00.000Z'));
  });

  it('sits in the project lead panel, on the lead page and on the Roadmap', async () => {
    for (const mandate of [false, true]) {
      const root = document.body.appendChild(document.createElement('div'));
      const c = { ...client(none), projectLead: async () => lead, projectAgents: async () => [] } as unknown as OrqestriaClient;
      await renderProjectLeadPanel(root, { client: c, projectId: 'p1', mandate });
      await tick();
      expect(root.querySelector('.project-run [data-action="open-project-run"]')).not.toBeNull();
    }
  });
});
