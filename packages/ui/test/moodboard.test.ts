import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderMoodboardPanel } from '../app/moodboard';
import type { OrqestriaClient } from '../src/client/api';
import type { MoodboardReference, MoodboardSnapshot } from '../src/client/moodboard';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const ref = (id = 'r1', over: Partial<MoodboardReference> = {}): MoodboardReference => ({
  id, projectId: 'p1', title: 'Quiet typography', sourceUrl: 'https://example.com/design', attachmentId: null,
  attachment: null, note: 'Keep the spacing', state: 'candidate', version: 1, createdBy: 'user', updatedBy: 'user',
  createdAt: '2026-10-26T08:00:00Z', updatedAt: '2026-10-26T08:00:00Z', archivedAt: null, ...over,
});
const snapshot = (over: Partial<MoodboardSnapshot> = {}): MoodboardSnapshot => ({
  projectId: 'p1', references: [], design: null, proposals: [], revisions: [], selectionFingerprint: 'selection-1', jobs: [], ...over,
});

function setup(snap = snapshot()) {
  const root = document.createElement('section');
  document.body.append(root);
  const request = vi.fn(async (method: string, path: string, input?: Record<string, unknown>) => {
    if (method === 'GET') return structuredClone(snap);
    if (method === 'PATCH') {
      const selected = snap.references.find((r) => path.endsWith(`/${r.id}`))!;
      Object.assign(selected, input, { version: selected.version + 1 });
      if (input?.archived !== undefined) selected.archivedAt = input.archived ? '2026-10-26T08:01:00Z' : null;
      return selected;
    }
    return {};
  });
  const uploadAttachment = vi.fn(async () => ({ id: 'a1', projectId: 'p1', name: 'layout.png', kind: 'image', mime: 'image/png', size: 40 }));
  const client = { request, uploadAttachment, attachmentUrl: vi.fn(async () => 'blob:picture') } as unknown as OrqestriaClient;
  const deps = { client, projectId: 'p1', onEditingDone: vi.fn() };
  return { root, client, deps, request, uploadAttachment };
}

afterEach(() => document.body.replaceChildren());

describe('project moodboard', () => {
  it('loads only project data and distinguishes liked inspiration from approved design', async () => {
    const { root, deps, request } = setup(snapshot({ references: [ref(), ref('r2', { state: 'liked' }), ref('r3', { state: 'approved-design' })] }));
    await renderMoodboardPanel(root, deps);
    expect(request).toHaveBeenCalledExactlyOnceWith('GET', '/api/projects/p1/moodboard');
    expect(root.querySelectorAll('.mb-card')).toHaveLength(3);
    expect(root.textContent).toContain('No approved design yet');
    expect(root.querySelector<HTMLButtonElement>('[data-action="distill"]')?.disabled).toBe(false);
  });

  it('likes a reference without a model request and filters locally', async () => {
    const { root, deps, request } = setup(snapshot({ references: [ref(), ref('r2', { title: 'Dense table' })] }));
    await renderMoodboardPanel(root, deps);
    root.querySelector<HTMLButtonElement>('[data-reference="r1"] [data-action="like"]')!.click();
    await tick();
    expect(request).toHaveBeenCalledWith('PATCH', '/api/projects/p1/moodboard/references/r1', expect.objectContaining({ state: 'liked', expectedVersion: 1, requestId: expect.any(String) }));
    const filter = root.querySelector<HTMLInputElement>('[data-field="filter"]')!;
    filter.value = 'dense';
    filter.dispatchEvent(new Event('input'));
    expect(root.querySelectorAll('.mb-card')).toHaveLength(1);
    expect(request.mock.calls.some(([, path]) => path.endsWith('/jobs'))).toBe(false);
  });

  it('uploads pasted and dropped images as candidates without starting a model', async () => {
    const { root, deps, request, uploadAttachment } = setup();
    await renderMoodboardPanel(root, deps);
    const file = new File(['pixels'], 'layout.png', { type: 'image/png' });
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { items: [{ kind: 'file', getAsFile: () => file }] } });
    root.dispatchEvent(paste);
    await tick();
    expect(uploadAttachment).toHaveBeenCalledWith('p1', file);
    expect(request).toHaveBeenCalledWith('POST', '/api/projects/p1/moodboard/references', expect.objectContaining({ attachmentId: 'a1', state: 'candidate', requestId: expect.any(String) }));
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: { types: ['Files'], files: [file] } });
    root.dispatchEvent(drop);
    await tick();
    expect(uploadAttachment).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.some(([, path]) => path.endsWith('/jobs'))).toBe(false);
  });

  it('offers a visible task-style drop target that opens the picker and uploads each drop once', async () => {
    const { root, deps, request, uploadAttachment } = setup();
    await renderMoodboardPanel(root, deps);
    const dropzone = root.querySelector<HTMLButtonElement>('[data-action="upload-dropzone"]');
    expect(dropzone).not.toBeNull();
    expect(dropzone?.tagName).toBe('BUTTON');
    expect(dropzone?.classList.contains('td-attach__drop')).toBe(true);
    const input = root.querySelector<HTMLInputElement>('input[type="file"]')!;
    const openPicker = vi.spyOn(input, 'click');
    dropzone!.click();
    expect(openPicker).toHaveBeenCalledOnce();
    const file = new File(['pixels'], 'layout.png', { type: 'image/png' });
    const drag = new Event('dragenter', { bubbles: true, cancelable: true });
    Object.defineProperty(drag, 'dataTransfer', { value: { types: ['Files'], files: [file] } });
    dropzone!.dispatchEvent(drag);
    expect(dropzone!.classList.contains('is-dragging')).toBe(true);
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: { types: ['Files'], files: [file] } });
    dropzone!.dispatchEvent(drop);
    await tick();
    expect(uploadAttachment).toHaveBeenCalledExactlyOnceWith('p1', file);
    expect(request.mock.calls.filter(([method, path]) => method === 'POST' && path.endsWith('/references'))).toHaveLength(1);
    expect(root.querySelector('[data-action="upload-dropzone"]')?.classList.contains('is-dragging')).toBe(false);
    expect(request.mock.calls.some(([, path]) => path.endsWith('/jobs'))).toBe(false);
  });

  it('rejects non-images and excessive files before uploading', async () => {
    const { root, deps, uploadAttachment } = setup();
    await renderMoodboardPanel(root, deps);
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { items: [{ kind: 'file', getAsFile: () => new File(['x'], 'plan.svg', { type: 'image/svg+xml' }) }] } });
    root.dispatchEvent(paste);
    await tick();
    expect(uploadAttachment).not.toHaveBeenCalled();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('PNG, JPEG, WebP or GIF');
  });

  it('starts search only on explicit submission and prevents a second click during admission', async () => {
    const { root, deps, request } = setup();
    await renderMoodboardPanel(root, deps);
    root.querySelector<HTMLButtonElement>('[data-action="search-open"]')!.click();
    const query = root.querySelector<HTMLInputElement>('[data-field="query"]')!;
    query.value = 'Accessible editorial layouts';
    query.dispatchEvent(new Event('input'));
    const start = root.querySelector<HTMLButtonElement>('[data-action="search"]')!;
    start.click(); start.click();
    await tick();
    expect(request.mock.calls.filter(([, path]) => path.endsWith('/jobs'))).toEqual([['POST', '/api/projects/p1/moodboard/jobs', { kind: 'search', query: 'Accessible editorial layouts', count: 6, requestId: expect.any(String) }]]);
  });

  it('lets the person request eight images and start another search after completion', async () => {
    const { root, deps, request } = setup();
    await renderMoodboardPanel(root, deps);
    root.querySelector<HTMLButtonElement>('[data-action="search-open"]')!.click();
    const count = root.querySelector<HTMLSelectElement>('[data-field="count"]');
    expect(count).not.toBeNull();
    expect(Array.from(count!.options).map(option => option.value)).toEqual(['4', '6', '8']);
    count!.value = '8'; count!.dispatchEvent(new Event('change'));
    const query = root.querySelector<HTMLInputElement>('[data-field="query"]')!;
    query.value = 'CRM dashboard'; query.dispatchEvent(new Event('input'));
    root.querySelector<HTMLButtonElement>('[data-action="search"]')!.click();
    await tick();
    root.querySelector<HTMLButtonElement>('[data-action="search-open"]')!.click();
    expect(root.querySelector<HTMLSelectElement>('[data-field="count"]')?.value).toBe('8');
    root.querySelector<HTMLButtonElement>('[data-action="search"]')!.click();
    await tick();
    const calls = request.mock.calls.filter(([method, path]) => method === 'POST' && path.endsWith('/jobs'));
    expect(calls).toHaveLength(2);
    expect(calls[0]![2]).toMatchObject({ count: 8, query: 'CRM dashboard' });
    expect(calls[1]![2]).toMatchObject({ count: 8, query: 'CRM dashboard' });
    expect(calls[0]![2]!.requestId).not.toBe(calls[1]![2]!.requestId);
  });

  it('does not leave a completed banner or replay a toast when the page loads', async () => {
    const { root, deps, request } = setup(snapshot({ jobs: [{ id: 'done', projectId: 'p1', kind: 'search', status: 'completed', error: null, createdAt: '', updatedAt: '', proposalId: null }] }));
    await renderMoodboardPanel(root, deps);
    expect(root.querySelector('.mb-job')).toBeNull();
    expect(document.querySelector('.notice-toast')).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('finds more images in one click using the latest saved search after reload', async () => {
    const snap = snapshot({ references: [ref()], jobs: [
      { id: 'latest', projectId: 'p1', kind: 'search', query: 'CRM dashboard', requestedCount: 8, status: 'completed', error: null, createdAt: '2026-10-26T10:00:00Z', updatedAt: '', proposalId: null },
      { id: 'older', projectId: 'p1', kind: 'search', query: 'Editorial layouts', requestedCount: 4, status: 'completed', error: null, createdAt: '2026-10-26T09:00:00Z', updatedAt: '', proposalId: null },
    ] });
    const { root, deps, request } = setup(snap);
    await renderMoodboardPanel(root, deps);
    expect(request).toHaveBeenCalledTimes(1);
    const more = root.querySelector<HTMLButtonElement>('[data-action="search-more"]');
    expect(more).not.toBeNull();
    more!.click(); more!.click();
    await tick();
    const calls = request.mock.calls.filter(([method, path]) => method === 'POST' && path.endsWith('/jobs'));
    expect(calls).toHaveLength(1);
    expect(calls[0]![2]).toMatchObject({ kind: 'search', query: 'CRM dashboard', count: 8, requestId: expect.any(String) });
    expect(root.querySelectorAll('.mb-card')).toHaveLength(1);
    expect(root.querySelector('[data-field="query"]')).toBeNull();
    root.querySelector<HTMLButtonElement>('[data-action="search-more"]')!.click();
    await tick();
    const next = request.mock.calls.filter(([method, path]) => method === 'POST' && path.endsWith('/jobs'));
    expect(next).toHaveLength(2);
    expect(next[1]![2]!.requestId).not.toBe(next[0]![2]!.requestId);
  });

  it.each(['running', 'waiting'] as const)('disables more images while a search is %s', async status => {
    const { root, deps, request } = setup(snapshot({ jobs: [
      { id: 'latest', projectId: 'p1', kind: 'search', query: 'CRM', requestedCount: 6, status, error: null, createdAt: '', updatedAt: '', proposalId: null },
    ] }));
    await renderMoodboardPanel(root, deps);
    const more = root.querySelector<HTMLButtonElement>('[data-action="search-more"]');
    expect(more).not.toBeNull();
    expect(more!.disabled).toBe(true);
    more!.click();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('does not offer more images without a previous search or reuse an unsent draft', async () => {
    const { root, deps, request } = setup();
    await renderMoodboardPanel(root, deps);
    expect(root.querySelector('[data-action="search-more"]')).toBeNull();
    root.querySelector<HTMLButtonElement>('[data-action="search-open"]')!.click();
    const query = root.querySelector<HTMLInputElement>('[data-field="query"]')!;
    query.value = 'Unsent idea'; query.dispatchEvent(new Event('input'));
    root.querySelector<HTMLButtonElement>('[data-action="form-cancel"]')!.click();
    expect(root.querySelector('[data-action="search-more"]')).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('does not start style extraction for an empty selection', async () => {
    const { root, deps, request } = setup(snapshot({ references: [ref()] }));
    await renderMoodboardPanel(root, deps);
    const button = root.querySelector<HTMLButtonElement>('[data-action="distill"]')!;
    expect(button.disabled).toBe(true);
    button.click();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each(['search', 'distill'] as const)('shows visible progress and keeps stopping available during %s', async kind => {
    const { root, deps, request } = setup(snapshot({ jobs: [{ id: 'job', projectId: 'p1', kind, status: 'running', error: null, createdAt: '', updatedAt: '', proposalId: null }] }));
    await renderMoodboardPanel(root, deps);
    expect(root.querySelector('.mb-job .rm-ai__spinner')?.getAttribute('aria-hidden')).toBe('true');
    expect(root.querySelector('.mb-job')?.textContent).toContain('Working on it');
    expect(root.querySelector<HTMLButtonElement>('[data-action="job-cancel"]')?.disabled).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('lets a person dismiss a finished failure for good and shows only the latest failure of a kind', async () => {
    localStorage.clear();
    const failed = (id: string, kind: 'search' | 'distill' = 'search') => ({ id, projectId: 'p1', kind, status: 'failed' as const, error: `Error ${id}`, createdAt: '', updatedAt: '', proposalId: null });
    const snap = snapshot({ jobs: [failed('new'), failed('old'), failed('style', 'distill')] });
    const first = setup(snap);
    await renderMoodboardPanel(first.root, first.deps);
    expect([...first.root.querySelectorAll('.mb-job')].map(row => row.textContent)).toEqual([expect.stringContaining('Error new'), expect.stringContaining('Error style')]);
    first.root.querySelector<HTMLButtonElement>('.mb-job [data-action="job-dismiss"]')!.click();
    expect([...first.root.querySelectorAll('.mb-job')].map(row => row.textContent)).toEqual([expect.stringContaining('Error style')]);
    document.body.replaceChildren();
    const again = setup(snap);
    await renderMoodboardPanel(again.root, again.deps);
    expect(again.root.textContent).not.toContain('Error new');
    expect(again.root.textContent).not.toContain('Error old');
    expect(again.request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    localStorage.clear();
  });

  it.each(['completed', 'failed', 'cancelled', 'stale'] as const)('stops the progress indicator when a job is %s', async status => {
    const { root, deps } = setup(snapshot({ jobs: [{ id: 'job', projectId: 'p1', kind: 'search', status, error: null, createdAt: '', updatedAt: '', proposalId: null }] }));
    await renderMoodboardPanel(root, deps);
    expect(root.querySelector('.mb-job .rm-ai__spinner')).toBeNull();
    expect(root.querySelector('.mb-job')?.textContent ?? '').not.toContain('Working on it');
    expect(root.querySelector('[data-action="job-cancel"]')).toBeNull();
  });

  it('shows progress immediately while starting and removes it if the request fails', async () => {
    const { root, deps, request } = setup();
    await renderMoodboardPanel(root, deps);
    let reject!: (error: Error) => void;
    request.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    root.querySelector<HTMLButtonElement>('[data-action="search-open"]')!.click();
    const query = root.querySelector<HTMLInputElement>('[data-field="query"]')!;
    query.value = 'Editorial layouts'; query.dispatchEvent(new Event('input'));
    root.querySelector<HTMLButtonElement>('[data-action="search"]')!.click();
    expect(root.querySelector('.mb-job .rm-ai__spinner')).not.toBeNull();
    expect(root.querySelector('.mb-job')?.textContent).toContain('Starting');
    reject(new Error('Request failed')); await tick();
    expect(root.querySelector('.mb-job .rm-ai__spinner')).toBeNull();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Request failed');
  });

  it('keeps an unsaved Markdown draft during refresh, and never displays a late response from another project', async () => {
    const { root, deps, request } = setup();
    await renderMoodboardPanel(root, deps);
    root.querySelector<HTMLButtonElement>('[data-action="design-edit"]')!.click();
    const editor = root.querySelector<HTMLTextAreaElement>('[data-field="design"]')!;
    editor.value = '# My unfinished direction';
    editor.dispatchEvent(new Event('input'));
    await renderMoodboardPanel(root, deps);
    expect(root.querySelector<HTMLTextAreaElement>('[data-field="design"]')?.value).toBe('# My unfinished direction');
    expect(root.hasAttribute('data-editing')).toBe(true);
    let resolve!: (value: MoodboardSnapshot) => void;
    request.mockImplementationOnce(() => new Promise<MoodboardSnapshot>((r) => { resolve = r; }));
    const old = renderMoodboardPanel(root, { ...deps, projectId: 'p2' });
    request.mockResolvedValueOnce(snapshot({ projectId: 'p3', references: [ref('p3', { title: 'Current project' })] }));
    await renderMoodboardPanel(root, { ...deps, projectId: 'p3' });
    resolve(snapshot({ projectId: 'p2', references: [ref('p2', { title: 'Wrong project' })] }));
    await old;
    expect(root.textContent).toContain('Current project');
    expect(root.textContent).not.toContain('Wrong project');
  });

  it('accepts edited proposal text with its base version and renders untrusted content safely', async () => {
    const { root, deps, request } = setup(snapshot({ proposals: [{ id: 'proposal', baseVersion: 0, content: '<script>bad()</script>\n# Draft', state: 'pending', stale: false, referenceIds: [], createdAt: '2026-10-26T08:00:00Z', decidedBy: null, provenance: {} }] }));
    await renderMoodboardPanel(root, deps);
    expect(root.querySelector('script')).toBeNull();
    root.querySelector<HTMLButtonElement>('[data-action="proposal-edit"]')!.click();
    const editor = root.querySelector<HTMLTextAreaElement>('[data-field="proposal"]')!;
    editor.value = '# Edited direction';
    editor.dispatchEvent(new Event('input'));
    root.querySelector<HTMLButtonElement>('[data-action="proposal-accept"]')!.click();
    await tick();
    expect(request).toHaveBeenCalledWith('POST', '/api/projects/p1/moodboard/proposals/proposal/decision', expect.objectContaining({ decision: 'accepted', content: '# Edited direction', expectedVersion: 0, requestId: expect.any(String) }));
  });

  it('shows stale proposals and provider waits without silently re-running them', async () => {
    const { root, deps, request } = setup(snapshot({
      proposals: [{ id: 'old', baseVersion: 0, content: '# Old', state: 'pending', stale: true, referenceIds: [], createdAt: '2026-10-26T08:00:00Z', decidedBy: null, provenance: {} }],
      jobs: [{ id: 'job', projectId: 'p1', kind: 'search', status: 'waiting', error: null, createdAt: '', updatedAt: '', proposalId: null }],
    }));
    await renderMoodboardPanel(root, deps);
    expect(root.querySelector<HTMLButtonElement>('[data-action="proposal-accept"]')?.disabled).toBe(true);
    expect(root.textContent).toContain('Waiting for a provider');
    expect(root.querySelector('.mb-job .rm-ai__spinner')).not.toBeNull();
    expect(root.querySelector('.mb-job')?.textContent).not.toContain('Working on it');
    expect(request).toHaveBeenCalledTimes(1);
    root.querySelector<HTMLButtonElement>('[data-action="job-cancel"]')!.click();
    await tick();
    expect(request).toHaveBeenCalledWith('POST', '/api/projects/p1/moodboard/jobs/job/cancel', {});
  });

  it('restores an unfinished design draft after switching away and back to the project', async () => {
    const { root, deps, request } = setup();
    await renderMoodboardPanel(root, deps);
    root.querySelector<HTMLButtonElement>('[data-action="design-edit"]')!.click();
    const editor = root.querySelector<HTMLTextAreaElement>('[data-field="design"]')!;
    editor.value = '# Keep my work';
    editor.dispatchEvent(new Event('input'));
    request.mockResolvedValueOnce(snapshot({ projectId: 'p2' }));
    await renderMoodboardPanel(root, { ...deps, projectId: 'p2' });
    await renderMoodboardPanel(root, deps);
    expect(root.querySelector<HTMLTextAreaElement>('[data-field="design"]')?.value).toBe('# Keep my work');
  });

  it('prevents opening a different editor over an unfinished reference note', async () => {
    const { root, deps } = setup(snapshot({ references: [ref(), ref('r2')] }));
    await renderMoodboardPanel(root, deps);
    root.querySelector<HTMLButtonElement>('[data-reference="r1"] [data-action="reference-edit"]')!.click();
    expect(root.querySelector<HTMLButtonElement>('[data-action="design-edit"]')?.disabled).toBe(true);
    expect(root.querySelector<HTMLButtonElement>('[data-reference="r2"] [data-action="reference-edit"]')?.disabled).toBe(true);
  });

  it('locks the submitted editor until save resolves so newer typing cannot be discarded', async () => {
    const { root, deps, request } = setup();
    await renderMoodboardPanel(root, deps);
    root.querySelector<HTMLButtonElement>('[data-action="design-edit"]')!.click();
    const editor = root.querySelector<HTMLTextAreaElement>('[data-field="design"]')!;
    editor.value = '# Submitted direction';
    editor.dispatchEvent(new Event('input'));
    let finish!: (value: unknown) => void;
    request.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }) as never);
    root.querySelector<HTMLButtonElement>('[data-action="design-save"]')!.click();
    expect(root.querySelector<HTMLTextAreaElement>('[data-field="design"]')?.disabled).toBe(true);
    expect(root.querySelector<HTMLButtonElement>('[data-action="editor-cancel"]')?.disabled).toBe(true);
    finish({}); await tick();
    expect(root.querySelector('[data-field="design"]')).toBeNull();
  });
});
