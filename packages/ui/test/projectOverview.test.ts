import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectOverviewPage } from '../app/projectOverview';
import { ApiError, type ProjectOverview } from '../src/client/api';

const sample = (patch: Partial<ProjectOverview> = {}): ProjectOverview => ({
  id: 'p1', name: 'Orqestria', goal: 'Build **real** things', updatedAt: '2026-11-01T10:42:00Z',
  totalCount: 4, doneCount: 3, blockedCount: 1, paused: false, runningAgentIds: [],
  agents: Array.from({length: 7}, (_, i) => ({id: `a${i}`, name: `Agent ${i}`, avatarUrl: `/a${i}.png`, provider: 'codex'})), ...patch,
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const pages: ProjectOverviewPage[] = [];
afterEach(() => { pages.forEach((page) => page.hide()); pages.length = 0; document.body.replaceChildren(); });
function setup(load = vi.fn(async () => [sample()]), setPaused = vi.fn(async () => {}), openFolder = vi.fn(async () => {})) {
  const root = document.createElement('div'); document.body.append(root);
  const onSelect = vi.fn(), onCreate = vi.fn();
  const page = new ProjectOverviewPage(root, {load, onSelect, onCreate, setPaused, openFolder}); pages.push(page);
  return {root, page, onSelect, onCreate, setPaused, openFolder};
}
describe('project overview page', () => {
  it('renders real completion, folder metadata, four faces plus remainder and opens the selected project', async () => {
    const {page, root, onSelect, onCreate, openFolder} = setup(); await page.show();
    expect(root.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('75');
    expect(root.querySelectorAll('.project-card .avatar')).toHaveLength(5);
    expect(root.querySelector('.project-card__more img')?.getAttribute('src')).toBe('/a4.png');
    expect(root.querySelector('.project-card__more')?.textContent).toBe('+3');
    expect(root.textContent).toContain('Blocked tasks: 1');
    expect(root.querySelector('.project-card__goal')?.textContent).toBe('Build real things');
    const folderBtn = root.querySelector<HTMLButtonElement>('[data-open-folder="p1"]')!;
    expect(folderBtn.getAttribute('aria-label')).toBe('Open project folder');
    folderBtn.click();
    expect(openFolder).toHaveBeenCalledWith('p1');
    expect(onSelect).not.toHaveBeenCalled();
    root.querySelector<HTMLButtonElement>('[data-project-id="p1"]')!.click();
    expect(onSelect).toHaveBeenCalledWith('p1');
    root.querySelector<HTMLButtonElement>('.project-card--create')!.click(); expect(onCreate).toHaveBeenCalledOnce();
  });
  it('shows truthful empty data and no extra avatar bubble for four or fewer agents', async () => {
    const {page, root} = setup(vi.fn(async () => [sample({totalCount: 0, doneCount: 0, agents: [], goal: null})])); await page.show();
    expect(root.textContent).toContain('No tasks yet'); expect(root.textContent).toContain('No goal yet');
    expect(root.querySelector('[role="progressbar"]')).toBeNull(); expect(root.querySelector('.project-card__more')).toBeNull();
  });
  it('does not call rounded 100 percent complete while tasks remain', async () => {
    const {page, root} = setup(vi.fn(async () => [sample({totalCount: 1000, doneCount: 999})])); await page.show();
    expect(root.querySelector('.project-card__state')?.textContent).toBe('In progress');
  });
  it('uses the unified progressPercent and floors fractional percentages consistently with Roadmap', async () => {
    const {page, root} = setup(vi.fn(async () => [sample({totalCount: 79, doneCount: 3, progressPercent: 3})])); await page.show();
    expect(root.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('3');
    expect(root.querySelector('.project-card__progress-label strong')?.textContent).toBe('3%');
  });
  it('distinguishes unassessed progress from a project with no tasks', async () => {
    const {page, root} = setup(vi.fn(async () => [sample({totalCount: 1, doneCount: 0, progressPercent: null, runningAgentIds: ['a0']})])); await page.show();
    expect(root.querySelector('.project-card__progress-label strong')?.textContent).toBe('Not assessed');
    expect(root.textContent).not.toContain('No tasks yet');
  });
  it('renders four or fewer agents without a remainder and escapes project content', async () => {
    const item = sample({name: '<script>bad</script>', agents: sample().agents.slice(0, 4)});
    const {page, root} = setup(vi.fn(async () => [item])); await page.show();
    expect(root.querySelectorAll('.avatar')).toHaveLength(4);
    expect(root.querySelector('.project-card__more')).toBeNull();
    expect(root.querySelector('script')).toBeNull();
  });
  it('keeps the extra count visible if the fifth portrait fails to load', async () => {
    const {page, root} = setup(); await page.show();
    root.querySelector('.project-card__more img')!.dispatchEvent(new Event('error'));
    expect(root.querySelector('.project-card__more-count')?.textContent).toBe('+3');
    expect(root.querySelector('.project-card__more')?.getAttribute('aria-label')).toBe('3 more agents');
  });
  it('filters names accent-insensitively and always keeps create available', async () => {
    const {page, root} = setup(vi.fn(async () => [sample({name: 'Ügyfélportál'})])); await page.show();
    const input = root.querySelector<HTMLInputElement>('input')!;
    input.value = 'ugyfel'; input.dispatchEvent(new Event('input')); expect(root.querySelectorAll('[data-project-id]')).toHaveLength(1);
    input.value = 'missing'; input.dispatchEvent(new Event('input')); expect(root.querySelectorAll('[data-project-id]')).toHaveLength(0);
    expect(root.querySelector('.project-card--create')).not.toBeNull();
  });
  it('shows only the create card for an empty project list', async () => {
    const {page, root, onCreate} = setup(vi.fn(async () => [])); await page.show();
    expect(root.querySelectorAll('.project-card')).toHaveLength(1);
    expect(root.querySelector('.projects-empty')).toBeNull();
    expect(root.querySelector('[role="alert"]')).toBeNull();
    root.querySelector<HTMLButtonElement>('.project-card--create')!.click();
    expect(onCreate).toHaveBeenCalledOnce();
  });
  it('keeps create available while loading and after failure without claiming the list is empty', async () => {
    let reject!: (error: Error) => void;
    const {page, root, onCreate} = setup(vi.fn(() => new Promise<ProjectOverview[]>((_resolve, fail) => {reject = fail;})));
    const pending = page.show();
    expect(root.querySelector('.project-card--create')).not.toBeNull();
    expect(root.querySelector('.projects-empty')).toBeNull();
    reject(new Error('offline')); await pending;
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Projects could not be loaded.');
    root.querySelector<HTMLButtonElement>('.project-card--create')!.click();
    expect(onCreate).toHaveBeenCalledOnce();
    expect(root.querySelector('.projects-empty')).toBeNull();
  });
  it('explains an older runtime while keeping the create card and retry', async () => {
    const {page, root} = setup(vi.fn().mockRejectedValue(new ApiError(404, 'not_found', 'No such route', null)));
    await page.show();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('The running Orqestria server does not support this view yet.');
    expect(root.querySelector('.project-card--create')).not.toBeNull();
    expect(root.querySelector('[data-retry]')).not.toBeNull();
  });
  it('exposes failed loading with retry and ignores results after hiding', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue([sample()]);
    const {page, root} = setup(load); await page.show();
    expect(root.querySelector('[role="alert"]')).not.toBeNull();
    root.querySelector<HTMLButtonElement>('[data-retry]')!.click(); await tick();
    expect(root.querySelectorAll('[data-project-id]')).toHaveLength(1);
    let resolve!: (items: ProjectOverview[]) => void;
    load.mockImplementationOnce(() => new Promise<ProjectOverview[]>((r) => {resolve = r;}));
    const pending = page.show(); page.hide(); resolve([sample({name: 'Stale'})]); await pending;
    expect(root.textContent).not.toContain('Stale');
  });
  it('pauses a project from its card, greys it out and offers resume', async () => {
    const load = vi.fn().mockResolvedValueOnce([sample({runningAgentIds: ['a0']})]).mockResolvedValue([sample({paused: true})]);
    const {page, root, setPaused} = setup(load); await page.show();
    const toggle = root.querySelector<HTMLButtonElement>('.project-card__pause')!;
    expect(toggle.getAttribute('aria-label')).toBe('Pause project');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    toggle.click(); await tick(); await tick();
    expect(setPaused).toHaveBeenCalledWith('p1', true);
    const card = root.querySelector('.project-card')!;
    expect(card.classList.contains('project-card--paused')).toBe(true);
    expect(root.querySelector('.project-card__state')?.textContent).toBe('Paused');
    expect(root.querySelector('.project-card__pause')?.getAttribute('aria-label')).toBe('Resume project');
    expect(root.querySelector('.project-card__pause')?.getAttribute('aria-pressed')).toBe('true');
    expect(root.querySelector('.agent-running')).toBeNull();
  });
  it('marks working agents first and the progress bar as running', async () => {
    const {page, root} = setup(vi.fn(async () => [sample({runningAgentIds: ['a6']})])); await page.show();
    const first = root.querySelector('.project-card__agents .avatar')!;
    expect(first.getAttribute('data-agent-id')).toBe('a6');
    expect(first.classList.contains('agent-running')).toBe(true);
    expect(first.getAttribute('title')).toBe('Agent 6 is working');
    expect(root.querySelector('.project-card')?.classList.contains('project-card--running')).toBe(true);
    expect(root.querySelector('.project-card__state')?.textContent).toBe('Agents working');
  });
  it('reports a failed pause without changing the card', async () => {
    const {page, root} = setup(undefined, vi.fn().mockRejectedValue(new Error('offline'))); await page.show();
    root.querySelector<HTMLButtonElement>('.project-card__pause')!.click(); await tick(); await tick();
    expect(root.querySelector('[role="alert"]')?.textContent).toBe("The project's running state could not be changed.");
    expect(root.querySelector('.project-card--paused')).toBeNull();
  });
  it('reports a failed folder open without selecting the project', async () => {
    const {page, root, onSelect} = setup(undefined, undefined, vi.fn().mockRejectedValue(new Error('offline'))); await page.show();
    root.querySelector<HTMLButtonElement>('[data-open-folder="p1"]')!.click(); await tick();
    expect(root.querySelector('[role="alert"]')?.textContent).toBe('The project folder could not be opened.');
    expect(onSelect).not.toHaveBeenCalled();
  });
});
