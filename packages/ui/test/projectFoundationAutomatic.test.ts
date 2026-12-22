import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProjectFoundationPicker, type ProjectFoundationPicker } from '../app/projectFoundationPicker';
import type { OrqestriaClient } from '../src/client/api';

const repository = {slug: 'krayin', name: 'Krayin CRM', kind: 'application', summary: 'Sales management', why: 'Laravel sales foundation', repoUrl: 'https://github.com/krayin/laravel-crm', url: 'https://orqestria.com/en/catalog/repositories/krayin', categoryIds: ['crm'], stack: ['Laravel'], licenseLabel: 'MIT'};
const preview = {repository: {id: 'krayin', name: repository.name, kind: 'application', repoUrl: repository.repoUrl, categoryId: 'crm'}, agents: [{name: 'Bram', role: 'Adaptation', available: true, enabled: true}, {name: 'Yara', role: 'Adoption', available: true, enabled: true}]};
const proposal = {repository, preview, reason: 'A fitting sales foundation.', limitation: null, source: 'bundled', stale: true, checkedAt: '2026-10-26'};
const pickers: ProjectFoundationPicker[] = [];
const button = (picker: ProjectFoundationPicker, label: string) => [...picker.element.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === label);
const advance = (ms = 1200) => vi.advanceTimersByTimeAsync(ms);
function deferred<T>() {let resolve!: (value: T) => void; const promise = new Promise<T>(done => {resolve = done;}); return {promise, resolve};}
function open(recommend = vi.fn(async () => proposal)) {
  const api = {recommendRepositoryFoundation: recommend, repositoryProjectPreview: vi.fn(async () => preview), repositoryFoundations: async () => ({repositories: [repository], categories: [], source: 'online', stale: false, pagination: {page: 1, lastPage: 1}})} as unknown as OrqestriaClient;
  const picker = createProjectFoundationPicker({client: api, onChange: vi.fn()}); pickers.push(picker); document.body.append(picker.element);
  return {picker, api, recommend};
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => {for (const picker of pickers.splice(0)) picker.dispose(); document.body.replaceChildren(); vi.useRealTimers();});

describe('automatic foundation recommendation', () => {
  it('has no initial recommendation button and debounces the latest nonblank description, including short business goals', async () => {
    const {picker, recommend} = open();
    expect(button(picker, 'Recommend from description')).toBeUndefined();
    picker.updateDescription('   '); await advance(5000); expect(recommend).not.toHaveBeenCalled();
    picker.updateDescription('CRM'); await advance(1199); expect(recommend).not.toHaveBeenCalled();
    picker.updateDescription('webshop'); await advance(1199); expect(recommend).not.toHaveBeenCalled();
    await advance(1); expect(recommend).toHaveBeenCalledWith({description: 'webshop', locale: 'en'}, expect.any(AbortSignal));
    expect(picker.element.textContent).toContain('A fitting sales foundation.');
    picker.updateDescription('webshop'); picker.setActive(false); picker.setActive(true); await advance(10000);
    expect(recommend).toHaveBeenCalledTimes(1);
  });

  it('aborts old requests on edits and ignores late replies while requesting the new goal once', async () => {
    const old = deferred<typeof proposal>(), current = deferred<typeof proposal>();
    const recommend = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const {picker} = open(recommend); picker.updateDescription('CRM'); await advance();
    const signal = recommend.mock.calls[0]![1] as AbortSignal;
    picker.updateDescription('webshop'); expect(signal.aborted).toBe(true);
    old.resolve({...proposal, reason: 'OLD ANSWER'}); await advance(0); expect(picker.element.textContent).not.toContain('OLD ANSWER');
    await advance(); expect(recommend).toHaveBeenCalledTimes(2);
    current.resolve({...proposal, reason: 'CURRENT ANSWER'}); await advance(0);
    expect(picker.element.textContent).toContain('CURRENT ANSWER');
  });

  it('lets a manual foundation win over a pending suggestion and preserves it after description edits', async () => {
    const response = deferred<typeof proposal>(), recommend = vi.fn(() => response.promise);
    const {picker} = open(recommend); picker.updateDescription('CRM'); await advance();
    const signal = (recommend.mock.calls[0] as unknown as [unknown, AbortSignal])[1];
    button(picker, 'Browse foundations')!.click(); await advance(0);
    expect(button(picker, 'Use this foundation')!.disabled).toBe(false);
    button(picker, 'Use this foundation')!.click(); await advance(0);
    expect(signal.aborted).toBe(true); expect(picker.selection()?.repository.slug).toBe('krayin');
    response.resolve({...proposal, reason: 'STALE SUGGESTION'}); await advance(0);
    picker.updateDescription('Different goal'); await advance(10000);
    expect(picker.selection()?.repository.slug).toBe('krayin');
    expect(recommend).toHaveBeenCalledTimes(1); expect(picker.element.textContent).not.toContain('STALE SUGGESTION');
  });

  it('respects a blank-project choice for the same description, then suggests again after a meaningful edit', async () => {
    const {picker, recommend} = open(); picker.updateDescription('CRM');
    button(picker, 'Blank project')!.click(); await advance(10000); expect(recommend).not.toHaveBeenCalled();
    picker.updateDescription(' CRM '); picker.setActive(false); picker.setActive(true); await advance(10000); expect(recommend).not.toHaveBeenCalled();
    picker.updateDescription('webshop'); await advance(); expect(recommend).toHaveBeenCalledTimes(1);
    button(picker, 'Blank project')!.click(); await advance(10000); expect(recommend).toHaveBeenCalledTimes(1);
  });

  it('does not block blank-project creation while consulting and cancels the consultation once creation starts', async () => {
    const response = deferred<typeof proposal>(), recommend = vi.fn(() => response.promise);
    const {picker} = open(recommend); picker.updateDescription('CRM');
    expect(picker.pending()).toBe(false); await advance(); expect(picker.pending()).toBe(false);
    const signal = (recommend.mock.calls[0] as unknown as [unknown, AbortSignal])[1];
    picker.setBusy(true); expect(signal.aborted).toBe(true);
    response.resolve(proposal); await advance(0); expect(picker.element.textContent).not.toContain(proposal.reason);
    picker.setBusy(false); await advance(10000); expect(recommend).toHaveBeenCalledTimes(1);
  });

  it.each(['inactive', 'dispose'] as const)('cancels both scheduled and active recommendations on %s', async action => {
    const scheduled = open(); scheduled.picker.updateDescription('CRM');
    if (action === 'inactive') scheduled.picker.setActive(false); else scheduled.picker.dispose();
    await advance(); expect(scheduled.recommend).not.toHaveBeenCalled();
    const response = deferred<typeof proposal>(), recommend = vi.fn(() => response.promise), active = open(recommend);
    active.picker.updateDescription('CRM'); await advance();
    const signal = (recommend.mock.calls[0] as unknown as [unknown, AbortSignal])[1];
    if (action === 'inactive') active.picker.setActive(false); else active.picker.dispose();
    expect(signal.aborted).toBe(true); response.resolve(proposal); await advance(0);
    expect(active.picker.element.textContent).not.toContain(proposal.reason);
  });

  it('does not repeat a failed request automatically but retains explicit retry', async () => {
    const recommend = vi.fn().mockRejectedValueOnce(new Error('Provider unavailable')).mockResolvedValueOnce(proposal);
    const {picker} = open(recommend); picker.updateDescription('CRM'); await advance();
    expect(picker.element.textContent).toContain('Provider unavailable'); await advance(10000); expect(recommend).toHaveBeenCalledTimes(1);
    button(picker, 'Try again')!.click(); await advance(0); expect(recommend).toHaveBeenCalledTimes(2);
    expect(picker.element.textContent).toContain(proposal.reason);
  });
});
