import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openAddFromLibrary, openProjectAgentPicker, openSkillTemplates, openTemplateGallery, renderProjectSkillsPage, templateDescription, templateName } from '../app/projectSkills';
import type { OrqestriaClient, ProjectAgent, ProjectSkill, ProjectSkills, ProjectSkillTemplate, SkillInfo } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));

const info = (over: Partial<SkillInfo>): SkillInfo => ({
  id: 's', name: 's', description: 'd', source: 'discovered', origin: 'builtin', originPath: null, projectId: null, version: null,
  contentHash: 'h', executable: [], trust: 'trusted', status: 'available', usable: true, reviewedBy: 'Orqestria', reviewedAt: null, updatedAt: '', ...over,
});
const skill = (over: Partial<ProjectSkill>): ProjectSkill => ({ ...info(over), activation: { kind: 'default', templateId: null, on: true }, ...over });

const laravel: ProjectSkillTemplate = {
  id: 'laravel', name: 'Laravel', description: 'Laravel applications: Eloquent, migrations, validation, queues, Tailwind, Filament admin panels and tests the Laravel way.', icon: 'bxl-php', detected: ['artisan', 'laravel/framework in composer.json'],
  skills: [
    { name: 'laravel-conventions', skillId: 'lc', description: 'Eloquent, migrations', on: false, usable: true, url: null, source: null, license: null },
    { name: 'php-quality', skillId: 'pq', description: 'PSR-12, PHPStan', on: true, usable: true, url: null, source: null, license: null },
  ],
};
const wordpress: ProjectSkillTemplate = {
  id: 'wordpress', name: 'WordPress', description: 'WordPress themes, plugins, blocks and sites: hooks, escaping, nonces, the REST API, performance.', icon: 'bxl-wordpress', detected: [],
  skills: [
    { name: 'wordpress-development', skillId: 'wd', description: 'Hooks', on: false, usable: true, url: null, source: null, license: null },
    { name: 'php-quality', skillId: 'pq', description: 'PSR-12, PHPStan', on: true, usable: true, url: null, source: null, license: null },
    { name: 'wordpress-security', skillId: null, description: '', on: false, usable: false, url: null, source: null, license: null },
    { name: 'wordpress-pro', skillId: null, description: 'Themes, plugins, Gutenberg', on: false, usable: true, url: 'https://github.com/acme/skills/blob/main/wordpress-pro/SKILL.md', source: 'acme/skills', license: 'MIT' },
    { name: 'filament', skillId: null, description: 'Admin panels', on: false, usable: true, url: 'https://github.com/acme/skills/blob/main/filament/SKILL.md', source: 'acme/skills', license: 'MIT', detected: [] },
    { name: 'woo', skillId: null, description: 'Stores', on: false, usable: true, url: 'https://github.com/acme/skills/blob/main/woo/SKILL.md', source: 'acme/skills', license: 'MIT', detected: ['the wp-content/plugins/woocommerce folder'] },
  ],
};
const data: ProjectSkills = {
  skills: [
    skill({ id: 'td', name: 'testing-discipline' }),
    skill({ id: 'pq', name: 'php-quality', activation: { kind: 'template', templateId: 'laravel', on: true } }),
    skill({ id: 'ag', name: 'api-guide', origin: 'claude-code', trust: 'untrusted', usable: false, activation: { kind: 'added', templateId: null, on: true } }),
    skill({ id: 'sc', name: 'secure-coding', activation: { kind: 'default', templateId: null, on: false } }),
  ],
  templates: [laravel, wordpress],
};

afterEach(() => {
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  document.body.replaceChildren();
});

describe('Project skills page', () => {
  it('lists the skills on here with where they come from, the turned-off ones and the recognized kind', async () => {
    const root = document.createElement('div');
    await renderProjectSkillsPage(root, { client: { projectSkills: vi.fn(async () => data) } as unknown as OrqestriaClient, projectId: 'p1', projectName: 'Shop' });
    expect(root.querySelector('.page-lead')!.textContent).toContain('working on Shop');
    expect(root.querySelector('.ps-detected')!.textContent).toBe('This looks like a Laravel project. Recognized by artisan, laravel/framework in composer.json.Pick its skills');
    const lists = root.querySelectorAll('.ps-list');
    const state = (r: Element) => [r.querySelector('.ps-switch-row__state')!.textContent, (r.querySelector('input.ps-switch') as HTMLInputElement).checked, r.querySelector('.ps-row__remove')?.textContent ?? null];
    expect([...lists[0]!.querySelectorAll('.kb-row')].map((r) => [r.querySelector('.kb-title')!.textContent, r.querySelector('.kb-badges')!.textContent, ...state(r)]))
      .toEqual([
        ['testing-discipline', 'Default', 'Enabled', true, null],
        ['php-quality', 'Laravel', 'Enabled', true, null],
        ['api-guide', 'AddedNeeds review', 'Enabled', true, null],
      ]);
    // A default turned off can only be switched on again.
    expect([...lists[1]!.querySelectorAll('.kb-row')].map((r) => [r.querySelector('.kb-title')!.textContent, ...state(r)])).toEqual([['secure-coding', 'Off', false, null]]);
    // The templates open from the page header.
    expect(root.querySelector('.ps-template')).toBeNull();
  });

  it('switches a skill off and on, removes a turned-off added one, and shows the page again', async () => {
    const withOff: ProjectSkills = { ...data, skills: [...data.skills, skill({ id: 'bx', name: 'billing', origin: 'manual', activation: { kind: 'added', templateId: null, on: false } })] };
    const projectSkills = vi.fn(async () => withOff);
    const deactivateProjectSkill = vi.fn(async () => ({ off: true }));
    const activateProjectSkills = vi.fn(async () => []);
    const removeProjectSkill = vi.fn(async () => ({ removed: true }));
    const root = document.createElement('div');
    await renderProjectSkillsPage(root, { client: { projectSkills, deactivateProjectSkill, activateProjectSkills, removeProjectSkill } as unknown as OrqestriaClient, projectId: 'p1', projectName: 'Shop' });
    const flip = (id: string) => {
      const input = root.querySelector(`[data-skill-id="${id}"] input.ps-switch`) as HTMLInputElement;
      input.checked = !input.checked;
      input.dispatchEvent(new Event('change'));
    };
    flip('td');
    await tick();
    expect(deactivateProjectSkill).toHaveBeenCalledWith('p1', 'td');
    flip('sc');
    await tick();
    expect(activateProjectSkills).toHaveBeenCalledWith('p1', ['sc']);
    (root.querySelector('[data-skill-id="bx"] .ps-row__remove') as HTMLButtonElement).click();
    await tick();
    expect(removeProjectSkill).toHaveBeenCalledWith('p1', 'bx');
    expect(projectSkills).toHaveBeenCalledTimes(4);
  });

  it('puts the switch back and says why when turning a skill off fails', async () => {
    const deactivateProjectSkill = vi.fn(async () => {
      throw new Error('The runtime is not reachable');
    });
    const root = document.createElement('div');
    await renderProjectSkillsPage(root, { client: { projectSkills: vi.fn(async () => data), deactivateProjectSkill } as unknown as OrqestriaClient, projectId: 'p1', projectName: 'Shop' });
    const input = root.querySelector('[data-skill-id="td"] input.ps-switch') as HTMLInputElement;
    input.checked = false;
    input.dispatchEvent(new Event('change'));
    await tick();
    expect(input.checked).toBe(true);
    expect(input.disabled).toBe(false);
    expect(root.querySelector('.kb-alert--danger')!.textContent).toBe('The runtime is not reachable');
  });

  it('opens the library\'s import dialog, which turns the imported skills on in this project', async () => {
    const importSkill = vi.fn(async () => ({}));
    const root = document.createElement('div');
    await renderProjectSkillsPage(root, { client: { projectSkills: vi.fn(async () => data), importSkill } as unknown as OrqestriaClient, projectId: 'p1', projectName: 'Shop' });
    const buttons = [...root.querySelectorAll<HTMLButtonElement>('.ps-section button')];
    expect(buttons.map((b) => b.textContent)).toEqual(['Import skills', 'Add from the skill library']);
    buttons[0]!.click();
    const dialog = document.querySelector('dialog.skill-import')!;
    expect(dialog.querySelector('.skill-import__lead')!.textContent).toContain('It is turned on in this project.');
    (dialog.querySelector('#skill-import-tab-paste') as HTMLButtonElement).click();
    const area = dialog.querySelector('textarea')!;
    area.value = '---\nname: api-design\n---\nUse nouns.';
    area.dispatchEvent(new Event('input'));
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    expect(importSkill).toHaveBeenCalledWith('---\nname: api-design\n---\nUse nouns.', undefined, 'p1');
  });

  it('opens a skill row inline with its SKILL.md, trust actions and rules, without the switch toggling it', async () => {
    const fetchSkill = vi.fn(async (id: string) => ({ ...info({ id, name: 'api-guide', trust: 'untrusted', usable: false }), body: '# API Guide\n\nUse REST.' }));
    const setSkillTrust = vi.fn(async () => ({}));
    const root = document.createElement('div');
    await renderProjectSkillsPage(root, {
      client: { projectSkills: vi.fn(async () => data), skill: fetchSkill, setSkillTrust, team: vi.fn(async () => [{ id: 'a1', name: 'Leo' }]) } as unknown as OrqestriaClient,
      projectId: 'p1',
      projectName: 'Shop',
    });
    expect(root.querySelector('.skill-detail')).toBeNull();
    // Clicking the switch area does not expand the row.
    (root.querySelector('[data-skill-id="ag"] .ps-row__actions') as HTMLElement).click();
    expect(root.querySelector('.skill-detail')).toBeNull();

    (root.querySelector('[data-skill-id="ag"]') as HTMLElement).click();
    await tick();
    expect(fetchSkill).toHaveBeenCalledWith('ag');
    const detail = root.querySelector('#ps-skill-detail-ag')!;
    expect(detail.querySelector('.kb-doc__text')!.textContent).toBe('# API Guide\n\nUse REST.');
    const buttons = [...detail.querySelectorAll<HTMLButtonElement>('.kb-actions button')].map((b) => b.textContent);
    expect(buttons).toEqual(['Edit', 'Trust this version', 'Block']);

    // Clicking the row again collapses its detail panel.
    (root.querySelector('[data-skill-id="ag"]') as HTMLElement).click();
    expect(root.querySelector('.skill-detail')).toBeNull();
  });

  it('asks for a project when none is open', async () => {
    const root = document.createElement('div');
    await renderProjectSkillsPage(root, { client: {} as OrqestriaClient, projectId: null, projectName: '' });
    expect(root.textContent).toBe('Pick a project to see the skills its agents get.');
  });
});

describe('Template modal', () => {
  it('installs the picked skills of each template once, leaving out what is on or not shipped', async () => {
    const installSkillTemplate = vi.fn(async () => ({ skills: [], problems: [] }));
    const onInstalled = vi.fn();
    openSkillTemplates({ client: { installSkillTemplate } as unknown as OrqestriaClient, projectId: 'p1', templates: [laravel, wordpress], lead: 'Orqestria recognized Shop.', onInstalled });
    const dialog = document.querySelector('dialog.ps-modal')!;
    expect(dialog.querySelector('#ps-modal-title')!.textContent).toBe('Skills for this project');
    expect(dialog.querySelector('.cai-field__hint')!.textContent).toBe('Orqestria recognized Shop.');
    const boxes = [...dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    // A stack-dependent skill is pre-checked only where the project uses it.
    expect(boxes.map((b) => [b.value, b.checked, b.disabled])).toEqual([
      ['laravel-conventions', true, false], ['php-quality', false, true],
      ['wordpress-development', true, false], ['php-quality', false, true], ['wordpress-security', false, true], ['wordpress-pro', true, false],
      ['filament', false, false], ['woo', true, false],
    ]);
    const tag = (name: string) => [...dialog.querySelectorAll('.ps-modal__skill')].find((li) => li.querySelector<HTMLInputElement>('input')!.value === name)!.querySelector('.ps-modal__skill-name')!.textContent;
    expect(tag('filament')).toContain('Not used here');
    expect(tag('woo')).toContain('Used here');
    expect(dialog.textContent).toContain('Not shipped');
    // A linked skill shows where it is fetched from and its license.
    const source = dialog.querySelector('.ps-modal__source') as HTMLAnchorElement;
    expect([source.textContent, source.getAttribute('href')]).toEqual(['acme/skillsMIT', 'https://github.com/acme/skills/blob/main/wordpress-pro/SKILL.md']);
    const submit = dialog.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submit.textContent).toBe('Turn on 4 skills');
    boxes[2]!.checked = false;
    boxes[2]!.dispatchEvent(new Event('change'));
    expect(submit.textContent).toBe('Turn on 3 skills');
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    expect(installSkillTemplate.mock.calls).toEqual([['p1', 'laravel', ['laravel-conventions']], ['p1', 'wordpress', ['wordpress-pro', 'woo']]]);
    expect(onInstalled).toHaveBeenCalled();
    expect(document.querySelector('dialog.ps-modal')).toBeNull();
  });

  it('shows the templates as cards, opens one to pick its skills, and goes back', async () => {
    const installSkillTemplate = vi.fn(async () => ({ skills: [], problems: [] }));
    const onInstalled = vi.fn();
    openTemplateGallery({ client: { installSkillTemplate } as unknown as OrqestriaClient, projectId: 'p1', templates: [laravel, wordpress], onInstalled });
    const dialog = document.querySelector('dialog.ps-modal')!;
    [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === m.catalog_local_templates())!.click();
    expect(dialog.classList.contains('ps-modal--gallery')).toBe(true);
    expect(dialog.querySelector('#ps-gallery-title')!.textContent).toBe('Templates');
    const cards = () => [...dialog.querySelectorAll<HTMLButtonElement>('.ps-template')];
    expect(cards().map((c) => [c.querySelector('.ps-template__name')!.textContent, c.querySelector('.ps-template__count')!.textContent, c.classList.contains('is-detected')]))
      .toEqual([['LaravelRecognized', '1 of 2 skills on', true], ['WordPress', '1 of 5 skills on', false]]);
    cards()[1]!.click();
    expect(dialog.classList.contains('ps-modal--gallery')).toBe(false);
    // The picker is as wide as the cards it was opened from.
    expect(dialog.classList.contains('ps-modal--picker')).toBe(true);
    expect(dialog.querySelector('#ps-modal-title')!.textContent).toBe('WordPress skills');
    (dialog.querySelector('.ps-modal__back') as HTMLButtonElement).click();
    expect(dialog.querySelector('#ps-gallery-title')).not.toBeNull();
    cards()[0]!.click();
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    expect(installSkillTemplate).toHaveBeenCalledWith('p1', 'laravel', ['laravel-conventions']);
    expect(onInstalled).toHaveBeenCalled();
    expect(document.querySelector('dialog.ps-modal')).toBeNull();
  });

  it('keeps the dialog open and says which links could not be fetched', async () => {
    const installSkillTemplate = vi.fn(async () => ({ skills: [], problems: ['wordpress-pro: github.com could not be reached'] }));
    const onInstalled = vi.fn();
    openSkillTemplates({ client: { installSkillTemplate } as unknown as OrqestriaClient, projectId: 'p1', templates: [wordpress], onInstalled });
    const dialog = document.querySelector('dialog.ps-modal')!;
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    expect(installSkillTemplate).toHaveBeenCalledWith('p1', 'wordpress', ['wordpress-development', 'wordpress-pro', 'woo']);
    expect(onInstalled).toHaveBeenCalled();
    expect(document.querySelector('dialog.ps-modal')).not.toBeNull();
    expect(dialog.querySelector('.cai-error')!.textContent).toBe('Not turned on: wordpress-pro: github.com could not be reached');
    const boxes = [...dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(boxes.filter((b) => !b.disabled).map((b) => b.value)).toEqual(['wordpress-pro', 'filament']);
  });

  it('names a single template in its title', () => {
    openSkillTemplates({ client: {} as OrqestriaClient, projectId: 'p1', templates: [wordpress], onInstalled: () => undefined });
    const dialog = document.querySelector('dialog.ps-modal')!;
    expect(dialog.querySelector('#ps-modal-title')!.textContent).toBe('WordPress skills');
    expect(dialog.querySelector('.cai-field__hint')!.textContent).toBe('WordPress themes, plugins, blocks and sites: hooks, escaping, nonces, the REST API, performance.');
  });
});

describe('Template names and descriptions', () => {
  const shipped = JSON.parse(Object.values(import.meta.glob('../../server/skills/templates.json', { query: '?raw', import: 'default', eager: true }))[0] as string) as { templates: ProjectSkillTemplate[] };
  const uiDesign: ProjectSkillTemplate = { ...wordpress, id: 'ui-design', name: 'UI & product design', description: 'Interfaces that look designed, not generated: art direction, production-quality components, accessibility and a guideline review.', icon: 'bx-palette', detected: [] };
  const own: ProjectSkillTemplate = { ...wordpress, id: 'acme-stack', name: 'Acme stack', description: 'Our in-house framework', icon: 'bx-extension', detected: [] };
  const gallery = () => {
    openTemplateGallery({ client: {} as OrqestriaClient, projectId: 'p1', templates: [laravel, uiDesign, own], onInstalled: () => undefined });
    const dialog = document.querySelector('dialog.ps-modal')!;
    [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === m.catalog_local_templates())!.click();
    return [...dialog.querySelectorAll('.ps-template')].map((c) => [c.querySelector('.ps-template__name')!.firstChild!.textContent, c.querySelector('.ps-template__desc')!.textContent]);
  };

  afterEach(() => localStorage.clear());

  it('has every shipped template in the templates catalog, in English as templates.json says it', () => {
    expect(shipped.templates.length).toBeGreaterThan(0);
    for (const t of shipped.templates) {
      expect([templateName({ id: t.id, name: '' }), templateDescription({ id: t.id, description: '' })], t.id).toEqual([t.name, t.description]);
    }
  });

  it('shows the templates in the language picked on the System page, and one it does not know in its own text', () => {
    localStorage.setItem('orqestria.locale', 'hu');
    expect(gallery()).toEqual([
      ['Laravel', 'Laravel-alkalmazások: Eloquent, migrációk, validáció, queue-k, Tailwind, Filament adminpanelek és tesztek a Laravel módján.'],
      ['UI- és termékdesign', 'Felületek, amelyek tervezettnek látszanak, nem generáltnak: art direction, éles minőségű komponensek, akadálymentesség és irányelvek szerinti review.'],
      ['Acme stack', 'Our in-house framework'],
    ]);
    document.querySelector('dialog')!.remove();
    localStorage.setItem('orqestria.locale', 'de');
    expect(gallery()).toEqual([
      ['Laravel', 'Laravel-Anwendungen: Eloquent, Migrationen, Validierung, Queues, Tailwind, Filament-Adminpanels und Tests nach Laravel-Art.'],
      ['UI- & Produktdesign', 'Oberflächen, die gestaltet aussehen, nicht generiert: Art Direction, Komponenten in Produktionsqualität, Barrierefreiheit und ein Review nach Richtlinien.'],
      ['Acme stack', 'Our in-house framework'],
    ]);
    // A template opened on its own is named in its title and described under it.
    (document.querySelectorAll('.ps-template')[1] as HTMLButtonElement).click();
    expect(document.querySelector('#ps-modal-title')!.textContent).toBe('UI- & Produktdesign-Skills');
    expect(document.querySelector('.ps-modal .cai-field__hint')!.textContent).toBe('Oberflächen, die gestaltet aussehen, nicht generiert: Art Direction, Komponenten in Produktionsqualität, Barrierefreiheit und ein Review nach Richtlinien.');
  });

  it('names the template a skill came from, and the recognized kind, in the page language', async () => {
    localStorage.setItem('orqestria.locale', 'de');
    const root = document.createElement('div');
    const withDesign: ProjectSkills = {
      skills: [skill({ id: 'fd', name: 'frontend-design', activation: { kind: 'template', templateId: 'ui-design', on: true } })],
      templates: [{ ...uiDesign, detected: ['package.json'], skills: [{ name: 'frontend-design', skillId: 'fd', description: '', on: false, usable: true, url: null, source: null, license: null }] }],
    };
    await renderProjectSkillsPage(root, { client: { projectSkills: vi.fn(async () => withDesign) } as unknown as OrqestriaClient, projectId: 'p1', projectName: 'Shop' });
    expect(root.querySelector('.kb-badges')!.textContent).toBe('UI- & Produktdesign');
    expect(root.querySelector('.ps-detected b')!.textContent).toBe('Das sieht nach einem Projekt mit UI- & Produktdesign aus. ');
  });
});

describe('Adding from the library', () => {
  it('offers the skills not on here, filters them, and turns on the picked ones', async () => {
    const skills = vi.fn(async () => [
      info({ id: 'a', name: 'api-guide', description: 'REST', activeInProject: false, usable: false, trust: 'untrusted' }),
      info({ id: 'b', name: 'billing', description: 'Stripe', activeInProject: false }),
      info({ id: 'c', name: 'on-already', activeInProject: true }),
      info({ id: 'd', name: 'gone', activeInProject: false, status: 'missing' }),
    ]);
    const activateProjectSkills = vi.fn(async () => []);
    const onAdded = vi.fn();
    await openAddFromLibrary({ client: { skills, activateProjectSkills } as unknown as OrqestriaClient, projectId: 'p1', onAdded });
    expect(skills).toHaveBeenCalledWith('p1');
    const dialog = document.querySelector('dialog.ps-modal')!;
    const names = () => [...dialog.querySelectorAll('.ps-modal__skill-name')].map((n) => n.textContent);
    expect(names()).toEqual(['api-guideNeeds review', 'billing']);
    const search = dialog.querySelector('input[type="search"]') as HTMLInputElement;
    search.value = 'stripe';
    search.dispatchEvent(new Event('input'));
    expect(names()).toEqual(['billing']);
    const box = dialog.querySelector('input[type="checkbox"]') as HTMLInputElement;
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    expect(activateProjectSkills).toHaveBeenCalledWith('p1', ['b']);
    expect(onAdded).toHaveBeenCalled();
  });
});

describe('Active agents in this project', () => {
  const makeAgent = (over: Partial<ProjectAgent>): ProjectAgent => ({
    id: 'a1',
    name: 'Leo',
    role: 'Lead developer',
    avatarUrl: null,
    provider: 'claude-code',
    persona: {
      primaryObjective: 'Builds clean backend and frontend features with tests.',
      expertise: 'TypeScript, Node.js, SQLite',
    },
    preferredModel: 'sonnet',
    fallbackModels: [],
    active: true,
    activeInProject: true,
    ...over,
  });

  it('lists only the agents active in this project with what they are good for, and turning one off removes it from the list', async () => {
    let list: ProjectAgent[] = [
      makeAgent({ id: 'a1', name: 'Leo', role: 'Lead developer', activeInProject: true }),
      makeAgent({
        id: 'a2',
        name: 'Maya',
        role: 'Code reviewer',
        provider: 'codex',
        preferredModel: 'astra',
        preferredEffort: 'high',
        persona: { primaryObjective: 'Finds edge cases, security bugs and regressions.' },
        activeInProject: true,
      }),
      makeAgent({
        id: 'a3',
        name: 'Zoe',
        role: 'UI designer',
        provider: 'antigravity',
        persona: { primaryObjective: 'Designs accessible, responsive interfaces.' },
        activeInProject: false,
      }),
    ];
    const projectAgents = vi.fn(async () => list);
    const deactivateProjectAgent = vi.fn(async (_projectId: string, agentId: string) => {
      list = list.map((a) => (a.id === agentId ? { ...a, activeInProject: false } : a));
      return { off: true as const };
    });
    const root = document.createElement('div');
    await renderProjectSkillsPage(root, {
      client: { projectSkills: vi.fn(async () => data), projectAgents, deactivateProjectAgent } as unknown as OrqestriaClient,
      projectId: 'p1',
      projectName: 'Shop',
    });

    const cards = () => [...root.querySelectorAll('.pa-card')];
    expect(cards().map((c) => [
      c.querySelector('.pa-card__name')!.textContent,
      c.querySelector('.pa-card__role')!.textContent,
      c.querySelector('.pa-card__model-label')!.textContent,
      c.querySelector('.pa-card__desc')!.textContent,
      c.querySelector('.pa-card__avatar.avatar')?.getAttribute('title'),
    ])).toEqual([
      ['Leo', 'Lead developer', 'Sonnet (latest)', 'Builds clean backend and frontend features with tests.', 'Leo'],
      ['Maya', 'Code reviewer', 'GPT Astra (latest) · High effort', 'Finds edge cases, security bugs and regressions.', 'Maya'],
    ]);
    expect(root.querySelector('[data-action="add-project-agent"]')!.textContent).toBe('Add agent (1 available)');

    // Turning Maya's switch off deactivates her in this project only and removes her card from the active list.
    const mayaSwitch = root.querySelector('[data-agent-id="a2"] input.ps-switch') as HTMLInputElement;
    mayaSwitch.checked = false;
    mayaSwitch.dispatchEvent(new Event('change'));
    await tick();
    expect(deactivateProjectAgent).toHaveBeenCalledWith('p1', 'a2');
    expect(cards().map((c) => c.querySelector('.pa-card__name')!.textContent)).toEqual(['Leo']);
    expect(root.querySelector('[data-action="add-project-agent"]')!.textContent).toBe('Add agent (2 available)');
  });

  it('opens the ContentTrail-style agent picker modal, filters by expertise, and adds selected agents to the project', async () => {
    const agents: ProjectAgent[] = [
      makeAgent({ id: 'a1', name: 'Leo', role: 'Lead developer', activeInProject: true }),
      makeAgent({
        id: 'a2',
        name: 'Maya',
        role: 'Code reviewer',
        persona: { primaryObjective: 'Reviews pull requests for security and correctness.' },
        activeInProject: false,
      }),
      makeAgent({
        id: 'a3',
        name: 'Zoe',
        role: 'UI designer',
        persona: { primaryObjective: 'Crafts polished design systems and animations.' },
        activeInProject: false,
      }),
    ];
    const activateProjectAgents = vi.fn(async () => agents.map((a) => ({ ...a, activeInProject: true })));
    const onAdded = vi.fn();
    await openProjectAgentPicker({
      client: { activateProjectAgents } as unknown as OrqestriaClient,
      projectId: 'p1',
      agents,
      onAdded,
    });

    const dialog = document.querySelector('dialog.pa-modal')!;
    const shownNames = () => [...dialog.querySelectorAll('.pa-picker-agent__name')].map((el) => el.textContent);
    // Inactive agents appear first, followed by already-active ones.
    expect(shownNames()).toEqual(['Maya', 'Zoe', 'Leo']);
    expect([...dialog.querySelectorAll('.pa-picker-agent__avatar.avatar')].map((el) => el.getAttribute('title'))).toEqual(['Maya', 'Zoe', 'Leo']);

    const search = dialog.querySelector('input[type="search"]') as HTMLInputElement;
    search.value = 'animations';
    search.dispatchEvent(new Event('input'));
    expect(shownNames()).toEqual(['Zoe']);

    const zoeBox = dialog.querySelector('input[type="checkbox"][data-agent-id="a3"]') as HTMLInputElement;
    zoeBox.checked = true;
    zoeBox.dispatchEvent(new Event('change'));
    expect(dialog.querySelector('.pa-picker-agent.is-selected')).not.toBeNull();
    expect(dialog.querySelector('button[type="submit"]')!.textContent).toBe('Add 1 agent');

    dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    expect(activateProjectAgents).toHaveBeenCalledWith('p1', ['a3']);
    expect(onAdded).toHaveBeenCalled();
  });
  it('removes an active preset from this project and allows undo before saving', async () => {
    const agents=[makeAgent({id:'leo',name:'Leo',activeInProject:true}),makeAgent({id:'aria',name:'Aria',activeInProject:true}),makeAgent({id:'custom',name:'Custom expert',activeInProject:true})];
    const deactivateProjectAgent=vi.fn().mockResolvedValue({off:true}), activateProjectAgents=vi.fn(), onAdded=vi.fn();
    const dialog=await openProjectAgentPicker({client:{deactivateProjectAgent,activateProjectAgents} as unknown as OrqestriaClient,projectId:'p1',agents,onAdded});
    dialog.querySelector<HTMLButtonElement>('[data-team-mode=simple]')!.click();
    const preset=()=>dialog.querySelector<HTMLButtonElement>('[data-preset-id=webapp]')!;
    const submit=dialog.querySelector<HTMLButtonElement>('button[type=submit]')!;
    expect(preset().getAttribute('aria-checked')).toBe('true');
    preset().click();expect(preset().getAttribute('aria-checked')).toBe('false');expect(submit.disabled).toBe(false);
    preset().click();expect(submit.disabled).toBe(true);
    preset().click();submit.click();await tick();
    expect(deactivateProjectAgent.mock.calls).toEqual([['p1','leo'],['p1','aria']]);
    expect(activateProjectAgents).not.toHaveBeenCalled();expect(onAdded).toHaveBeenCalledOnce();
  });

  it('retries only unfinished removals after a partial failure', async () => {
    const agents=[makeAgent({id:'leo',name:'Leo',activeInProject:true}),makeAgent({id:'aria',name:'Aria',activeInProject:true})];
    const deactivateProjectAgent=vi.fn().mockResolvedValueOnce({off:true}).mockRejectedValueOnce(new Error('offline')).mockResolvedValue({off:true});
    const onAdded=vi.fn();
    const dialog=await openProjectAgentPicker({client:{deactivateProjectAgent} as unknown as OrqestriaClient,projectId:'p1',agents,onAdded});
    for(const id of ['leo','aria']) {
      const box=dialog.querySelector<HTMLInputElement>(`[data-agent-id=${id}]`)!;
      expect(box.disabled).toBe(false);box.checked=false;box.dispatchEvent(new Event('change'));
    }
    const submit=dialog.querySelector<HTMLButtonElement>('button[type=submit]')!;
    submit.click();await tick();
    expect(dialog.querySelector('[role=alert]')?.textContent).not.toBe('');expect(submit.disabled).toBe(false);
    expect(onAdded).toHaveBeenCalledOnce();
    submit.click();await tick();
    expect(deactivateProjectAgent.mock.calls).toEqual([['p1','leo'],['p1','aria'],['p1','aria']]);
  });

  it.each([false,true])('shows installed groups by member IDs and saves membership changes (active: %s)', async activeInProject => {
    const agents=[makeAgent({id:'installed-a',name:'Renamed expert',activeInProject}),makeAgent({id:'other-a',name:'Renamed expert',activeInProject:false})];
    const catalogLibrary=vi.fn().mockResolvedValue({teams:[{id:'installed-team',name:'Opportunity Intelligence Team',description:'Installed specialists',agentIds:['installed-a']}],installations:[]});
    const activateProjectAgents=vi.fn().mockResolvedValue([]),deactivateProjectAgent=vi.fn().mockResolvedValue({off:true});
    const dialog=await openProjectAgentPicker({client:{catalogLibrary,activateProjectAgents,deactivateProjectAgent} as unknown as OrqestriaClient,projectId:'p1',agents,onAdded:vi.fn()});
    dialog.querySelector<HTMLButtonElement>('[data-team-mode=simple]')!.click();
    const card=dialog.querySelector<HTMLButtonElement>('[data-catalog-team-id="installed-team"]');
    expect(card).not.toBeNull();expect(card!.textContent).toContain('Opportunity Intelligence Team');
    expect(card!.querySelectorAll('.pt-preset__ava')).toHaveLength(1);
    expect(card!.getAttribute('aria-checked')).toBe(String(activeInProject));
    card!.click();dialog.querySelector<HTMLButtonElement>('button[type=submit]')!.click();await tick();
    if(activeInProject) expect(deactivateProjectAgent).toHaveBeenCalledWith('p1','installed-a');
    else expect(activateProjectAgents).toHaveBeenCalledWith('p1',['installed-a']);
  });

});
