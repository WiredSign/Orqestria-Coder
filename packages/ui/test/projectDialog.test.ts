import { afterEach, describe, expect, it, vi } from 'vitest';
import { openProjectDialog, type ProjectAdded } from '../app/projectDialog';
import { ApiError, type OrqestriaClient, type SetupFolderInfo, type SetupProjectInput, type SetupState } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));

const folderInfo = (over: Partial<SetupFolderInfo> = {}): SetupFolderInfo => ({
  path: '/Users/me/notes', exists: true, empty: false, isGit: false, branch: null, commits: null, registeredProjectId: null,
  insideRepository: null, blocked: null, templates: [], firstCommitFiles: 128, tooLarge: false, ...over,
});

function open(client: Partial<OrqestriaClient>, openDialog: typeof openProjectDialog = openProjectDialog) {
  const added: ProjectAdded[] = [];
  const posted: SetupProjectInput[] = [];
  openDialog({
    setupState: async () => ({ platform: 'linux', templates: [{ id: 'laravel', name: 'Laravel' }, { id: 'website', name: 'Website' }] }) as SetupState,
    setupCreateProject: async (input) => { posted.push(input); return { project: { id: 'p1', name: 'Bakery Shop' } as never, briefId: null, templateIds: [] }; },
    ...client,
  } as OrqestriaClient, (result) => added.push(result));
  const dialog = document.querySelector<HTMLDialogElement>('#project-dialog')!;
  const field = <T extends HTMLElement = HTMLInputElement>(id: string) => dialog.querySelector<T>(`#${id}`)!;
  const button = (text: string) => [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text)!;
  const submit = () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  return { dialog, field, button, submit, added, posted };
}

const type = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
};

afterEach(() => {
  document.querySelectorAll('dialog').forEach((d) => d.remove());
});

describe('Add a project', () => {
  it('waits for the default owner before creating instead of omitting the policy', async () => {
    let resolve!: (agents: Awaited<ReturnType<OrqestriaClient['team']>>) => void;
    const team = new Promise<Awaited<ReturnType<OrqestriaClient['team']>>>((done) => { resolve = done; });
    const t = open({ team: () => team });
    type(t.field('project-name'), 'Fast submit'); t.submit().click();
    await tick(); expect(t.posted).toEqual([]);
    resolve([{ id: 'orion', name: 'Orion', active: true, role: 'Architect', persona: {}, preferredModel: null, fallbackModels: [], provider: 'codex', avatarUrl: null }]);
    await tick(); expect(t.posted[0]?.projectLead?.agentId).toBe('orion');
  });

  it('keeps a team loading error visible and does not create an accidental optout', async () => {
    const t = open({ team: async () => { throw new Error('Team unavailable'); } });
    await tick(); type(t.field('project-name'), 'Waiting project'); t.submit().click(); await tick();
    expect(t.posted).toEqual([]);
    expect(t.dialog.textContent).toContain('Team unavailable');
    expect(t.submit().disabled).toBe(false);
  });

  it('submits a removable default Orion responsibility when creating a project', async () => {
    const t = open({ team: async () => [{ id: 'orion-live', name: 'Orion', active: true, role: 'Architect', persona: {}, preferredModel: null, fallbackModels: [], provider: 'codex', avatarUrl: null }] });
    await tick();
    expect(t.dialog.querySelector<HTMLInputElement>('[data-lead-agent] input[type="radio"]:checked')?.value).toBe('orion-live');
    t.dialog.querySelector<HTMLButtonElement>('[data-lead-agent] .skill-agent-chip__remove')!.click();
    type(t.field('project-name'), 'Manual project');
    t.submit().click(); await tick();
    expect(t.posted[0]?.projectLead).toMatchObject({ agentId: null, autonomy: 'autonomous' });
  });

  it('creates a new project with its kind and brief, and drafts the first Hub message', async () => {
    const t = open({});
    await tick();
    expect(t.submit().disabled).toBe(true);
    type(t.field('project-name'), 'Bakery Shop');
    t.field<HTMLSelectElement>('project-kind').value = 'laravel';
    type(t.field<HTMLTextAreaElement>('project-description'), 'A web shop for our bakery.');
    expect(t.dialog.textContent).toContain('Orqestria will create ~/Projects/bakery-shop, set up Git and save your description as the project brief.');
    expect(t.submit().textContent).toBe('Create Project');
    t.submit().click();
    await tick();
    expect(t.posted).toEqual([{ mode: 'new', name: 'Bakery Shop', location: '~/Projects', description: 'A web shop for our bakery.', templateId: 'laravel' }]);
    expect(t.added).toEqual([{ projectId: 'p1', created: true, draft: "This is the original project request:\n\nA web shop for our bakery.\n\nAssess the foundation first, then continue with the next authorized step. Preserve the scope and implementation mandate above; if only a plan was requested, prepare the plan and ask before implementation." }]);
    expect(document.querySelector('#project-dialog')).toBeNull();
  });

  it('checks an existing folder first, and one without Git needs the box', async () => {
    const asked: string[] = [];
    const t = open({ setupFolder: async (path) => { asked.push(path); return folderInfo(); } });
    t.button('Existing Folder').click();
    type(t.field('project-path'), '/Users/me/notes');
    expect(t.submit().disabled).toBe(true);
    t.field('project-path').dispatchEvent(new Event('change'));
    await tick();
    expect(asked).toEqual(['/Users/me/notes']);
    expect(t.dialog.textContent).toContain("This folder doesn't use Git yet.");
    expect(t.field('project-existing-name').value).toBe('notes');
    expect(t.submit().textContent).toBe('Add Project');
    t.field('project-init-git').click();
    expect(t.submit().disabled).toBe(true);
    t.field('project-init-git').click();
    t.submit().click();
    await tick();
    expect(t.posted).toEqual([{ mode: 'existing', path: '/Users/me/notes', name: 'notes', initGit: true }]);
    expect(t.added).toEqual([{ projectId: 'p1', created: true, draft: null }]);
  });

  it('opens a folder that already is a project instead of adding it again', async () => {
    const t = open({ setupFolder: async () => folderInfo({ path: '/Users/me/code/api', isGit: true, commits: 12, branch: 'main', registeredProjectId: 'p9' }) });
    t.button('Existing Folder').click();
    type(t.field('project-path'), '/Users/me/code/api');
    t.field('project-path').dispatchEvent(new Event('change'));
    await tick();
    expect(t.dialog.textContent).toContain('This folder is already a project in Orqestria.');
    expect(t.submit().textContent).toBe('Open Project');
    t.submit().click();
    await tick();
    expect(t.posted).toEqual([]);
    expect(t.added).toEqual([{ projectId: 'p9', created: false, draft: null }]);
  });

  it("keeps the dialog open with the runtime's refusal", async () => {
    const t = open({ setupCreateProject: vi.fn(async () => { throw new ApiError(409, 'conflict', 'A folder named bakery-shop already exists there and is not empty', undefined); }) });
    type(t.field('project-name'), 'Bakery Shop');
    t.submit().click();
    await tick();
    expect(t.dialog.querySelector('[role="alert"]')!.textContent).toBe('A folder named bakery-shop already exists there and is not empty');
    expect(t.submit().disabled).toBe(false);
    expect(t.added).toEqual([]);
  });

  it('auto-selects the team by default and lets the person switch to Simple groups or Advanced agent cards', async () => {
    const t = open({});
    await tick();
    type(t.field('project-name'), 'Space Shooter');
    type(t.field<HTMLTextAreaElement>('project-description'), 'A 3D Unity space game with custom shaders.');
    const autoCheckbox = t.field<HTMLInputElement>('pt-auto-team');
    expect(autoCheckbox.checked).toBe(true);
    // The brief's words choose no team: without a project kind the general web team is recommended.
    expect(t.dialog.querySelector('.pt-auto__recommended')?.textContent).toBe('Recommended team: Web app developers');

    // Unchecking reveals Simple (preset groups) with the recommendation pre-selected; the person picks the game team.
    autoCheckbox.checked = false;
    autoCheckbox.dispatchEvent(new Event('change'));
    const presets = [...t.dialog.querySelectorAll<HTMLButtonElement>('.pt-preset-card')];
    expect(presets.map((p) => p.getAttribute('data-preset-id'))).toEqual([
      'gamedev', 'crm', 'erp', 'website', 'webapp', 'mobile', 'internal', 'desktop', 'discovery', 'opensource', 'frontend', 'ai', 'recovery',
    ]);
    expect(t.dialog.querySelector('[data-preset-id="webapp"]')?.getAttribute('aria-checked')).toBe('true');
    t.dialog.querySelector<HTMLButtonElement>('[data-preset-id="webapp"]')!.click();
    t.dialog.querySelector<HTMLButtonElement>('[data-preset-id="gamedev"]')!.click();
    expect(t.dialog.querySelector('[data-preset-id="gamedev"]')?.getAttribute('aria-checked')).toBe('true');
    expect(t.dialog.querySelector('[data-preset-id="webapp"]')?.getAttribute('aria-checked')).toBe('false');

    // Switch to Advanced (agent cards), filter by search and toggle an agent.
    t.dialog.querySelector<HTMLButtonElement>('[data-team-mode="advanced"]')!.click();
    const search = t.dialog.querySelector<HTMLInputElement>('.pt-search__input')!;
    type(search, 'Shader Graph');
    const shownCards = [...t.dialog.querySelectorAll('.pa-picker-agent__name')].map((el) => el.textContent);
    expect(shownCards).toEqual(['Lumi']);

    // Filter to Active agents only.
    type(search, '');
    t.dialog.querySelector<HTMLButtonElement>('[data-filter="active"]')!.click();
    const activeNames = [...t.dialog.querySelectorAll('.pa-picker-agent__name')].map((el) => el.textContent);
    expect(activeNames).toContain('Max');
    expect(activeNames).toContain('Jett');
    expect(activeNames).toContain('Lumi');
    expect(activeNames).not.toContain('Lara');

    t.submit().click();
    await tick();
    expect(t.posted[0]?.agentIds).toEqual(expect.arrayContaining(['max', 'jett', 'lumi', 'soren', 'niko', 'vega', 'riff', 'tessa']));
  });
});

describe('Add a project on Windows', () => {
  const windows = { setupState: async () => ({ platform: 'win32', templates: [] }) as unknown as SetupState };
  // The dialog asks for the platform once per page: a fresh module stands for a page on Windows.
  const openOnWindows = async (client: Partial<OrqestriaClient>) => {
    vi.resetModules();
    return open({ ...windows, ...client }, (await import('../app/projectDialog')).openProjectDialog);
  };

  it('starts in ~\\Projects and shows the new folder the way Windows writes it', async () => {
    const t = await openOnWindows({});
    await tick();
    expect(t.field('project-location').value).toBe('~\\Projects');
    type(t.field('project-name'), 'Bakery Shop');
    expect(t.dialog.textContent).toContain('Orqestria will create ~\\Projects\\bakery-shop and set up Git.');
    type(t.field('project-location'), 'C:/Users/me/Work/');
    expect(t.dialog.textContent).toContain('Orqestria will create C:\\Users\\me\\Work\\bakery-shop and set up Git.');
  });

  it('suggests a Windows example folder and names a project after the last part of a Windows path', async () => {
    const t = await openOnWindows({ setupFolder: async (path) => folderInfo({ path }) });
    await tick();
    t.button('Existing Folder').click();
    expect(t.field('project-path').placeholder).toBe('~\\Code\\my-app');
    type(t.field('project-path'), 'C:\\Users\\me\\Code\\crm');
    t.field('project-path').dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    expect(t.field('project-existing-name').value).toBe('crm');
  });
});
