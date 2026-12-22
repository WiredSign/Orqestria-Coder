import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskModal } from '../app/taskModal';
import type { Attachment, OrqestriaClient, Preview, RunDetail, ServerCard, WorkItemDetail } from '../src/client/api';
import { locales } from '../src/index';

const tick = () => new Promise((r) => setTimeout(r, 0));

function card(): ServerCard {
  return {
    id: 'w1', title: 'Settings page', type: 'task', priority: 'medium', state: 'validating', phase: null, parent: null, lead: null, reviewers: [],
    commentCount: 0, subtasks: [], workingAgent: null, reviewVerdict: null, dependsOn: [], runState: 'active', blockedReason: null, pendingApprovalId: null, progress: null,
  };
}
function item(): WorkItemDetail {
  return {
    id: 'w1', projectId: 'p1', parentId: null, type: 'subtask', title: 'Settings page', description: '', acceptance: [], priority: 'medium', state: 'validating', template: null,
    preferredLeadAgentId: null, allocationMode: 'auto', manualReviewerIds: [], approvalPhases: [], source: 'user', version: 1,
    createdAt: '2026-10-19T00:00:00Z', updatedAt: '2026-10-19T00:00:00Z', createdBy: 'user',
  };
}
function run(phases: string[]): RunDetail {
  return { id: 'r1', state: 'active', template: 'small', phases, currentPhaseIndex: 2, blockedReason: null, executionCount: 3, attempts: [] } as unknown as RunDetail;
}
const file = (id: string, name: string): Attachment => ({ id, projectId: 'p1', name, mime: 'image/png', size: 2048, kind: 'image', textChars: 0, createdBy: 'orchestrator', createdAt: '2026-10-19T00:00:00Z' });
const shot = (id: string, title: string, path: string, viewport: 'desktop' | 'mobile', extra: Partial<Preview['shots'][number]> = {}) =>
  ({ attachment: file(id, `${title} (${viewport}).png`), position: 0, title, path, viewport, url: `http://localhost:5173${path}`, status: 200, error: null, ...extra });

const LATEST: Preview = {
  id: 'a2', runId: 'r1', workItemId: 'w1', createdAt: '2026-10-19T00:10:00Z',
  report: 'Preview of http://localhost:5173/ (npm run dev, detected from package.json).\nScreens named by the lead.\n\n✓ Settings page — /settings (desktop, mobile)\n✗ Reports — /reports: Timeout 30000ms exceeded\n\n2 screenshots in 9.1 s.',
  shots: [shot('s1', 'Settings page', '/settings', 'desktop'), shot('s2', 'Settings page', '/settings', 'mobile', { error: 'could not click text=Dark mode' })],
};
const EARLIER: Preview = { id: 'a1', runId: 'r1', workItemId: 'w1', createdAt: '2026-10-19T00:01:00Z', report: 'Preview of http://localhost:5173/.\n\n1 screenshot in 3.0 s.', shots: [shot('s0', 'Settings page', '/settings', 'desktop')] };

function setup(options: { phases: string[]; previews: Preview[] }) {
  const client = {
    workItem: vi.fn(async () => item()),
    run: vi.fn(async () => run(options.phases)),
    browserWaits: vi.fn(async () => [] as unknown[]),
    team: vi.fn(async () => []),
    stale: vi.fn(async () => []),
    conversation: vi.fn(async () => []),
    workItemAttachments: vi.fn(async () => []),
    previews: vi.fn(async () => options.previews),
    attachmentUrl: vi.fn(async (id: string) => `blob:${id}`),
  };
  const modal = new TaskModal({ client: client as unknown as OrqestriaClient, messages: locales.en, card: () => card() });
  const dialog = () => document.querySelector('dialog.task-modal') as HTMLDialogElement;
  return { modal, client, dialog };
}

const tab = (d: ParentNode) => d.querySelector('#td-tab-screenshots') as HTMLButtonElement;

afterEach(() => document.querySelectorAll('dialog').forEach((d) => d.remove()));

describe('Screenshots tab (Preview phase)', () => {
  it('stays away from runs that take no pictures', async () => {
    const { modal, dialog } = setup({ phases: ['implementation', 'testing', 'documentation'], previews: [] });
    await modal.open('w1');
    await tick();
    expect(tab(dialog()).hidden).toBe(true);
  });

  it('shows the latest pictures with what they show, where and at which size, and what could not be taken', async () => {
    const { modal, client, dialog } = setup({ phases: ['implementation', 'testing', 'preview', 'documentation'], previews: [LATEST, EARLIER] });
    await modal.open('w1');
    await tick();
    const d = dialog();
    expect(tab(d).hidden).toBe(false);
    expect(tab(d).querySelector('.td-tab__badge')!.textContent).toBe('2');
    tab(d).click();
    await tick();
    await tick();
    expect(client.previews).toHaveBeenCalledWith('w1');
    const latest = d.querySelector('.td-shots__preview')!;
    expect(latest.querySelector('.td-shots__label')!.textContent).toBe('Latest preview');
    expect(latest.querySelector('.td-shots__count')!.textContent).toBe('2 screenshots');
    expect([...latest.querySelectorAll('.td-shot')].map((f) => [
      f.querySelector('.td-shot__title')!.textContent, f.querySelector('.td-shot__path')!.textContent, f.querySelector('.td-shot__size')!.textContent, f.querySelector('.td-shot__warning')?.textContent ?? null,
    ])).toEqual([['Settings page', '/settings', 'Desktop', null], ['Settings page', '/settings', 'Phone', 'could not click text=Dark mode']]);
    expect((latest.querySelector('.td-shot__img') as HTMLImageElement).src).toBe('blob:s1');
    expect([...latest.querySelectorAll('.td-shots__problems li')].map((li) => li.textContent)).toEqual(['Reports — /reports: Timeout 30000ms exceeded']);
    expect(latest.querySelector('.td-shots__report pre')!.textContent).toContain('2 screenshots in 9.1 s.');
    // The preview before the revision folds away.
    expect(d.querySelector('.td-shots__earlier > summary')!.textContent).toBe('Earlier previews (1)');

    // A click opens the picture full size.
    (latest.querySelector('.td-shot__open') as HTMLButtonElement).click();
    await tick();
    const lightbox = document.querySelector('dialog.cai-lightbox')!;
    expect(lightbox.querySelector('.cai-lightbox__name')!.textContent).toBe('Settings page (desktop).png');
    expect(lightbox.querySelector('.cai-lightbox__count')!.textContent).toBe('1 / 2');
    (lightbox.querySelector('[aria-label="Next"]') as HTMLButtonElement).click();
    await tick();
    expect(lightbox.querySelector('.cai-lightbox__name')!.textContent).toBe('Settings page (mobile).png');
    expect(lightbox.querySelector('.cai-lightbox__count')!.textContent).toBe('2 / 2');
  });

  it('says why there are no pictures when the dev server did not start', async () => {
    const failed: Preview = { ...LATEST, shots: [], report: 'Preview of the dev server (npm run dev).\n\nNo screenshots: The dev server stopped (exit 1) before it answered.\n\nLast output of the dev server:\nError: Cannot find module vite' };
    const { modal, dialog } = setup({ phases: ['implementation', 'testing', 'preview', 'documentation'], previews: [failed] });
    await modal.open('w1', 'screenshots');
    await tick();
    await tick();
    const d = dialog();
    expect(tab(d).querySelector<HTMLElement>('.td-tab__badge')!.hidden).toBe(true);
    expect(d.querySelector('.td-shots__grid')).toBeNull();
    expect([...d.querySelectorAll('.td-shots__problems li')].map((li) => li.textContent)).toEqual(['No screenshots: The dev server stopped (exit 1) before it answered.']);
  });

  it('waits for the first preview with a hint', async () => {
    const { modal, dialog } = setup({ phases: ['implementation', 'testing', 'preview', 'documentation'], previews: [] });
    await modal.open('w1', 'screenshots');
    await tick();
    expect(dialog().querySelector('.td-shots__empty-title')!.textContent).toBe('No screenshots yet');
  });
});
