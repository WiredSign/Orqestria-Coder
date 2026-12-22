import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openProjectDialog } from '../app/projectDialog';
import { openSetup } from '../app/setup';
import { OrqestriaClient, type SetupState } from '../src/client/api';

const tick = () => vi.advanceTimersByTimeAsync(0);
const autoRecommend = () => vi.advanceTimersByTimeAsync(1200);
const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => {field.value = value; field.dispatchEvent(new Event('input', {bubbles: true}));};
const agents = ['Orion', 'Bram', 'Yara'].map(name => ({id: name.toLowerCase(), name, role: `${name} specialist`, active: true, provider: 'codex', avatarUrl: null, persona: {}, preferredModel: null, fallbackModels: []}));
const repository = {slug: 'krayin', name: 'Krayin CRM', kind: 'application', summary: 'Sales management', why: 'Laravel sales foundation', repoUrl: 'https://github.com/krayin/laravel-crm', url: 'https://orqestria.com/en/catalog/repositories/krayin', categoryIds: ['crm'], stack: ['Laravel'], licenseLabel: 'MIT'};
const preview = {previewId: 'trusted-preview', repository: {id: 'krayin', name: repository.name, kind: 'application', repoUrl: repository.repoUrl, categoryId: 'crm'}, agents: agents.map(agent => ({...agent, available: true, enabled: true}))};
const list = {repositories: [repository], categories: [{id: 'crm', title: 'CRM', count: 1}], source: 'online', stale: false, pagination: {page: 1, perPage: 10, total: 1, lastPage: 1}};
const state: SetupState = {completedAt: null, hasProjects: false, dataDir: '/fixture/data', platform: 'linux', canOpenTerminal: false, shell: null, node: '24', git: {found: true, version: '2.45', ok: true}, projectsDir: '/fixture/projects', templates: [], providers: [{id: 'codex', subscription: 'ChatGPT', tool: 'Codex', binary: 'codex', installCommand: '', signInArgs: ['login'], signInCommand: 'codex login', signInHost: 'chatgpt.com', installed: true, signedIn: true, version: '1', plan: null}]};
function client(overrides: Record<string, unknown> = {}) {
  return {setupState: async () => state, team: async () => agents, setupPrepareTeam: async () => agents,
    repositoryFoundations: vi.fn(async () => list), recommendRepositoryFoundation: vi.fn(async () => ({repository, preview, reason: 'Fits your sales workflow.', limitation: 'Customize your sales stages.'})),
    repositoryProjectPreview: vi.fn(async () => preview), createRepositoryProject: vi.fn(async () => ({projectId: 'created-repo'})),
    setupCreateProject: vi.fn(), setupComplete: async () => ({completedAt: 'now', cortex: 'codex', team: []}), updateSettings: async () => ({}), ...overrides} as unknown as OrqestriaClient;
}
const button = (root: ParentNode, text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent?.trim() === text);
beforeEach(() => vi.useFakeTimers());
afterEach(() => {document.querySelectorAll('dialog').forEach(dialog => dialog.close()); document.body.replaceChildren(); document.documentElement.classList.remove('setup-open'); vi.useRealTimers();});

describe('repository foundations during project creation', () => {
  it('clones the chosen foundation with the original brief and selected lead instead of silently using blank-project team settings', async () => {
    const api = client(), added = vi.fn(); openProjectDialog(api, added); await tick();
    const root = document.querySelector<HTMLDialogElement>('#project-dialog')!;
    type(root.querySelector('#project-name')!, 'Sales portal'); type(root.querySelector('#project-description')!, 'Our original sales workflow.');
    expect(button(root, 'Browse foundations')).toBeTruthy(); button(root, 'Browse foundations')!.click(); await tick();
    button(root, 'Use this foundation')!.click(); await tick();
    expect(root.textContent).toContain('Bram'); expect(root.textContent).toContain('Yara');
    expect(root.querySelector<HTMLElement>('.pt-selector')?.hidden ?? root.querySelector<HTMLElement>('[data-foundation-team-note]')).toBeTruthy();
    root.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(); await tick();
    expect(api.createRepositoryProject).toHaveBeenCalledWith('krayin', expect.objectContaining({previewId: 'trusted-preview', name: 'Sales portal', parentPath: '~/Projects', description: 'Our original sales workflow.', projectLead: expect.objectContaining({agentId: 'orion'})}), expect.any(String));
    expect(api.setupCreateProject).not.toHaveBeenCalled(); expect(added).toHaveBeenCalledWith(expect.objectContaining({projectId: 'created-repo', draft: expect.stringContaining('Our original sales workflow.')}));
  });
  it('uses the same foundation selector in first-run setup and carries the brief to the trusted clone endpoint', async () => {
    const api = client(); const setup = openSetup({client: api, state, onFinish: vi.fn(), onLater: vi.fn()});
    for (let i = 0; i < 3; i++) setup.element.querySelector<HTMLButtonElement>('#setup-next')!.click(); await tick();
    type(setup.element.querySelector('#setup-name')!, 'Sales workspace'); type(setup.element.querySelector('#setup-description')!, 'The unchanged brief.');
    expect(button(setup.element, 'Recommend from description')).toBeUndefined(); await autoRecommend();
    expect(setup.element.textContent).toContain('Fits your sales workflow.'); expect(setup.element.querySelector('.project-foundations__card')!.textContent).not.toContain('Sales management'); button(setup.element, 'Use this foundation')!.click(); await tick();
    setup.element.querySelector<HTMLButtonElement>('#setup-next')!.click(); await tick();
    expect(api.createRepositoryProject).toHaveBeenCalledWith('krayin', expect.objectContaining({previewId: 'trusted-preview', name: 'Sales workspace', description: 'The unchanged brief.', projectLead: expect.objectContaining({agentId: 'orion'})}), expect.any(String));
    expect(api.setupCreateProject).not.toHaveBeenCalled(); setup.close();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {resolve = done; reject = fail;});
  return {promise, resolve, reject};
}
async function dialogWithFoundation(api = client()) {
  const added = vi.fn(); openProjectDialog(api, added); await tick();
  const root = document.querySelector<HTMLDialogElement>('#project-dialog')!;
  type(root.querySelector('#project-name')!, 'Sales portal');
  type(root.querySelector('#project-description')!, 'Our original sales workflow.');
  button(root, 'Browse foundations')!.click(); await tick();
  button(root, 'Use this foundation')!.click(); await tick();
  return {root, added, api, submit: () => root.querySelector<HTMLButtonElement>('button[type="submit"]')!};
}

describe('foundation request lifecycle', () => {
  it('ignores an old recommendation after the description is edited or the dialog is closed', async () => {
    const first = deferred<unknown>(), second = deferred<unknown>();
    const recommend = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    openProjectDialog(client({recommendRepositoryFoundation: recommend}), vi.fn()); await tick();
    const root = document.querySelector<HTMLDialogElement>('#project-dialog')!;
    type(root.querySelector('#project-description')!, 'Original description');
    await autoRecommend();
    type(root.querySelector('#project-description')!, 'Different project');
    first.resolve({repository, preview, reason: 'OLD RESULT', limitation: null}); await tick();
    expect(root.textContent).not.toContain('OLD RESULT');
    expect(button(root, 'Use this foundation')).toBeUndefined();
    await autoRecommend();
    root.close(); second.resolve({repository, preview, reason: 'CLOSED RESULT', limitation: null}); await tick();
    expect(root.isConnected).toBe(false);
    expect(root.textContent).not.toContain('CLOSED RESULT');
  });

  it('preserves an explicitly accepted suggestion when its original description changes', async () => {
    openProjectDialog(client(), vi.fn()); await tick();
    const root = document.querySelector<HTMLDialogElement>('#project-dialog')!;
    type(root.querySelector('#project-description')!, 'Original brief');
    await autoRecommend(); await tick();
    button(root, 'Use this foundation')!.click(); await tick();
    expect(root.querySelector('.project-foundations__selection')).not.toBeNull();
    type(root.querySelector('#project-description')!, 'A changed business goal'); await autoRecommend();
    expect(root.querySelector('.project-foundations__selection')).not.toBeNull();
    expect(root.querySelector<HTMLElement>('.pt-selector')!.hidden).toBe(true);
  });

  it('keeps manual selection and lead opt-out when returning from a repository to a blank project', async () => {
    const api = client({setupCreateProject: vi.fn(async () => ({project: {id: 'blank', name: 'Blank'}, templateIds: [], briefId: null}))});
    openProjectDialog(api, vi.fn()); await tick();
    const root = document.querySelector<HTMLDialogElement>('#project-dialog')!;
    type(root.querySelector('#project-name')!, 'Blank');
    root.querySelector<HTMLInputElement>('#pt-auto-team')!.click();
    expect(root.querySelector<HTMLInputElement>('#pt-auto-team')!.checked).toBe(false);
    root.querySelector<HTMLButtonElement>('[data-lead-agent] .skill-agent-chip__remove')!.click();
    expect(root.querySelector<HTMLElement>('[data-required-reviewers]')!.textContent).toContain('Bram and Yara');
    button(root, 'Browse foundations')!.click(); await tick(); button(root, 'Use this foundation')!.click(); await tick();
    expect(root.querySelector<HTMLElement>('.pt-selector')!.hidden).toBe(true);
    expect(root.querySelector<HTMLElement>('[data-foundation-team-note]')!.textContent).toContain('manual team selection');
    button(root, 'Blank project')!.click();
    expect(root.querySelector<HTMLElement>('.pt-selector')!.hidden).toBe(false);
    expect(root.querySelector<HTMLInputElement>('#pt-auto-team')!.checked).toBe(false);
    root.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(); await tick();
    expect(api.setupCreateProject).toHaveBeenCalledWith(expect.objectContaining({agentIds: expect.any(Array), projectLead: expect.objectContaining({agentId: null})}));
    expect(api.createRepositoryProject).not.toHaveBeenCalled();
  });

  it('locks all form controls while cloning, rejects duplicate submission and reuses the creation intent after a network failure', async () => {
    const pending = deferred<{projectId: string}>();
    const create = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce({projectId: 'finished'});
    const t = await dialogWithFoundation(client({createRepositoryProject: create}));
    t.submit().click(); await tick();
    expect(t.root.querySelector<HTMLFieldSetElement>('.project-creation-fields')!.disabled).toBe(true);
    expect(button(t.root, 'Cancel')!.disabled).toBe(true);
    const escape = new Event('cancel', {cancelable: true}); t.root.dispatchEvent(escape); expect(escape.defaultPrevented).toBe(true);
    t.root.querySelector('form')!.dispatchEvent(new Event('submit', {cancelable: true})); await tick();
    expect(create).toHaveBeenCalledTimes(1);
    pending.reject(new Error('Connection lost')); await tick();
    expect(t.root.textContent).toContain('Connection lost');
    expect(t.root.querySelector<HTMLFieldSetElement>('.project-creation-fields')!.disabled).toBe(false);
    t.submit().click(); await tick();
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[0]![2]).toBe(create.mock.calls[1]![2]);
    expect(t.added).toHaveBeenCalledTimes(1);
  });

  it('uses a new idempotency key when the requested brief changes after a failed clone', async () => {
    const create = vi.fn().mockRejectedValueOnce(new Error('Connection lost')).mockResolvedValueOnce({projectId: 'finished'});
    const t = await dialogWithFoundation(client({createRepositoryProject: create}));
    t.submit().click(); await tick();
    type(t.root.querySelector('#project-description')!, 'A revised original brief.');
    t.submit().click(); await tick();
    expect(create.mock.calls[0]![2]).not.toBe(create.mock.calls[1]![2]);
    expect(create.mock.calls[1]![1].description).toBe('A revised original brief.');
  });

  it('treats a selected empty location as a parent for cloning and explains the child folder', async () => {
    const api = client({folders: async () => ({path: '/work/empty', parent: '/work', home: '/work', entries: [], blocked: null, empty: true, truncated: false, registered: false, repository: false})});
    const t = await dialogWithFoundation(api);
    button(t.root, 'Choose…')!.click(); await tick();
    const picker = document.querySelector<HTMLDialogElement>('.folder-picker')!;
    [...picker.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.includes('Use this folder'))!.click(); await tick();
    expect(t.root.querySelector('.project-dialog__note')!.textContent).toContain('/work/empty/sales-portal');
    expect(t.root.querySelector('.project-dialog__note')!.textContent).toContain('new child folder');
    t.submit().click(); await tick();
    expect(api.createRepositoryProject).toHaveBeenCalledWith('krayin', expect.objectContaining({name: 'Sales portal', parentPath: '/work/empty'}), expect.any(String));
    expect(vi.mocked(api.createRepositoryProject).mock.calls[0]![1]).not.toHaveProperty('inPlace');
  });

  it('shows a genuine no-fit result and keeps blank project creation available', async () => {
    const api = client({recommendRepositoryFoundation: async () => ({repository: null, preview: null, reason: 'None of these projects handles your requirement.', limitation: null})});
    openProjectDialog(api, vi.fn()); await tick();
    const root = document.querySelector<HTMLDialogElement>('#project-dialog')!;
    type(root.querySelector('#project-name')!, 'Unusual project'); type(root.querySelector('#project-description')!, 'My unusual goal');
    await autoRecommend(); await tick();
    expect(root.textContent).toContain('None of these projects handles your requirement.');
    expect(button(root, 'Use this foundation')).toBeUndefined();
    expect(root.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false);
    expect(api.repositoryProjectPreview).not.toHaveBeenCalled();
  });

  it('lets first-run setup retry one intent and hands the original brief to the hub after success', async () => {
    const pending = deferred<{projectId: string}>(), finish = vi.fn();
    const create = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce({projectId: 'created-repo'});
    const api = client({createRepositoryProject: create});
    const setup = openSetup({client: api, state, onFinish: finish, onLater: vi.fn()});
    for (let i = 0; i < 3; i++) setup.element.querySelector<HTMLButtonElement>('#setup-next')!.click(); await tick();
    type(setup.element.querySelector('#setup-name')!, 'Sales project'); type(setup.element.querySelector('#setup-description')!, 'The exact brief.');
    button(setup.element, 'Browse foundations')!.click(); await tick(); button(setup.element, 'Use this foundation')!.click(); await tick();
    setup.element.querySelector<HTMLButtonElement>('#setup-next')!.click(); await tick();
    expect(setup.element.querySelector<HTMLButtonElement>('#setup-back')!.disabled).toBe(true);
    expect(setup.element.querySelector<HTMLFieldSetElement>('.project-creation-fields')!.disabled).toBe(true);
    pending.reject(new Error('Network interrupted')); await tick();
    setup.element.querySelector<HTMLButtonElement>('#setup-next')!.click(); await tick(); await tick();
    expect(create.mock.calls[0]![2]).toBe(create.mock.calls[1]![2]);
    setup.element.querySelector<HTMLButtonElement>('#setup-next')!.click(); await tick();
    expect(finish).toHaveBeenCalledWith({projectId: 'created-repo', draft: expect.stringContaining('The exact brief.')});
    expect(api.setupCreateProject).not.toHaveBeenCalled();
    setup.close();
  });
});


it('Enter in the foundation search runs only the search during first-run setup', async () => {
  const api = client(); const setup = openSetup({client: api, state, onFinish: vi.fn(), onLater: vi.fn()});
  for (let i = 0; i < 3; i++) setup.element.querySelector<HTMLButtonElement>('#setup-next')!.click(); await tick();
  type(setup.element.querySelector('#setup-name')!, 'Sales project');
  button(setup.element, 'Browse foundations')!.click(); await tick();
  const search = setup.element.querySelector<HTMLInputElement>('.project-foundations input[type="search"]')!;
  type(search, 'Laravel');
  search.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}));
  await tick();
  expect(api.repositoryFoundations).toHaveBeenLastCalledWith(expect.objectContaining({q: 'Laravel'}));
  expect(api.setupCreateProject).not.toHaveBeenCalled();
  expect(api.createRepositoryProject).not.toHaveBeenCalled();
  setup.close();
});

it('shows disabled agents honestly and keeps the bundled-catalog notice after selection', async () => {
  const api = client({repositoryFoundations: async () => ({...list, source: 'bundled', stale: true}), repositoryProjectPreview: async () => ({...preview, agents: preview.agents.map(agent => ({...agent, enabled: agent.name !== 'Yara'}))})});
  const t = await dialogWithFoundation(api);
  const selected = t.root.querySelector('.project-foundations__selection')!;
  expect(selected.textContent).toContain('Showing the bundled catalog.');
  const yara = [...selected.querySelectorAll('li')].find(node => node.textContent?.includes('Yara'))!;
  expect(yara.querySelector('small')).not.toBeNull();
  expect(selected.querySelectorAll('small')).toHaveLength(1);
});

it('keeps a preview failure visible and retries the preview without creating a project', async () => {
  const load = vi.fn().mockRejectedValueOnce(new Error('Preview unavailable')).mockResolvedValueOnce(preview);
  openProjectDialog(client({repositoryProjectPreview: load}), vi.fn()); await tick();
  const root = document.querySelector<HTMLDialogElement>('#project-dialog')!;
  button(root, 'Browse foundations')!.click(); await tick(); button(root, 'Use this foundation')!.click(); await tick();
  expect(root.textContent).toContain('Preview unavailable');
  expect(root.querySelector('.project-foundations__selection')).toBeNull();
  button(root, 'Try again')!.click(); await tick();
  expect(root.querySelector('.project-foundations__selection')!.textContent).toContain('Krayin CRM');
  expect(load).toHaveBeenCalledTimes(2);
});


describe('recommendation cancellation', () => {
  it.each(['description', 'blank', 'existing', 'close'] as const)('aborts the active recommendation when invalidated by %s', async (action) => {
    const pending = deferred<unknown>(), recommend = vi.fn(() => pending.promise);
    openProjectDialog(client({recommendRepositoryFoundation: recommend}), vi.fn()); await tick();
    const root = document.querySelector<HTMLDialogElement>('#project-dialog')!;
    type(root.querySelector('#project-description')!, 'Original brief');
    await autoRecommend();
    const signal = (recommend.mock.calls[0] as unknown as [unknown, AbortSignal])[1];
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(false);
    if (action === 'description') type(root.querySelector('#project-description')!, 'Revised brief');
    if (action === 'blank') button(root, 'Blank project')!.click();
    if (action === 'existing') button(root, 'Existing Folder')!.click();
    if (action === 'close') root.close();
    expect(signal.aborted).toBe(true);
    pending.reject(new DOMException('Cancelled', 'AbortError')); await tick();
    expect(root.textContent).not.toContain('Cancelled');
    expect(root.querySelector('.project-foundations [role="alert"]')).toBeNull();
    if (action !== 'close') root.close();
  });

  it('forwards the recommendation signal to fetch without adding cancellation to the clone request', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', {status: 200}));
    try {
      const api = new OrqestriaClient({baseUrl: 'http://runtime.test', token: 'test-token'});
      const controller = new AbortController();
      await api.recommendRepositoryFoundation({description: 'Original brief', locale: 'en'}, controller.signal);
      expect(fetchMock).toHaveBeenLastCalledWith('http://runtime.test/api/catalog/repository-recommendation', expect.objectContaining({signal: controller.signal}));
      controller.abort();
      expect((fetchMock.mock.calls[0]![1]!.signal as AbortSignal).aborted).toBe(true);
      await api.createRepositoryProject('krayin', {name: 'Sales', parentPath: '/projects'}, 'creation-key');
      expect(fetchMock.mock.calls[1]![1]).not.toHaveProperty('signal');
    } finally {fetchMock.mockRestore();}
  });
});

it.each(['dialog', 'setup'] as const)('starts a blank project from %s while an automatic consultation is pending and aborts only that consultation', async surface => {
  const response = deferred<unknown>(), recommend = vi.fn(() => response.promise);
  const create = vi.fn(async () => ({project: {id: 'blank-created', name: 'CRM'}, templateIds: [], briefId: null}));
  const api = client({recommendRepositoryFoundation: recommend, setupCreateProject: create}), finished = vi.fn();
  let root: HTMLElement, close: () => void, submit: () => HTMLButtonElement;
  if (surface === 'dialog') {
    openProjectDialog(api, finished); root = document.querySelector<HTMLDialogElement>('#project-dialog')!;
    close = () => (root as HTMLDialogElement).close(); submit = () => root.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  } else {
    const handle = openSetup({client: api, state, onFinish: finished, onLater: vi.fn()}); root = handle.element; close = () => handle.close();
    submit = () => root.querySelector<HTMLButtonElement>('#setup-next')!;
    for (let i = 0; i < 3; i++) submit().click();
  }
  await tick();
  const prefix = surface === 'dialog' ? 'project' : 'setup';
  type(root.querySelector(`#${prefix}-name`)!, 'CRM'); type(root.querySelector(`#${prefix}-description`)!, 'Build a CRM.');
  await autoRecommend(); const signal = (recommend.mock.calls[0] as unknown as [unknown, AbortSignal])[1];
  expect(signal.aborted).toBe(false); expect(submit().disabled).toBe(false);
  submit().click(); await tick(); expect(signal.aborted).toBe(true);
  expect(create).toHaveBeenCalledTimes(1); expect(api.createRepositoryProject).not.toHaveBeenCalled();
  response.resolve({repository, preview, reason: 'TOO LATE', limitation: null}); await tick();
  expect(root.textContent).not.toContain('TOO LATE');
  if (surface === 'setup') {await tick(); submit().click(); await tick();}
  expect(finished).toHaveBeenCalledWith(expect.objectContaining({projectId: 'blank-created', draft: expect.stringContaining('Build a CRM.')}));
  close();
});
