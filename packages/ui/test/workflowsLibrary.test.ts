import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { leaveWorkflows, renderWorkflowsPage } from '../app/workflows';
import { renderLibrary, type LibraryOptions } from '../app/workflows/library';
import type { OrqestriaClient, ProviderModels, ServerAgent, ServerWorkflow, SkillInfo, WorkflowCheck, WorkflowInput } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));

const seeded = (types: string[]) => types.map((type) => (type === 'implementation' || type === 'fix' ? { type, tdd: true } : { type }));
const TASK_TYPES = ['specification', 'design', 'implementation_plan', 'implementation', 'testing', 'documentation'];
const workflow = (key: string, name: string, defaultFor: string[], types: string[]): ServerWorkflow => ({
  id: `id-${key}`, key, name, builtIn: true, version: 1, archivedAt: null, defaultFor, steps: seeded(types), automatic: {}, layout: {},
});
const WORKFLOWS = (): ServerWorkflow[] => [
  workflow('task', 'Full workflow', ['task'], TASK_TYPES),
  workflow('small', 'Small task', ['subtask'], ['implementation', 'testing', 'documentation']),
];
const draftOf = (types: string[]): WorkflowInput => ({ name: 'Full workflow', defaultFor: ['task'], steps: seeded(types), automatic: {}, layout: {} });

const agent = (id: string, name: string, provider: string, over: Partial<ServerAgent> = {}): ServerAgent => ({
  id, name, provider, avatarUrl: null, role: 'Developer', persona: {}, preferredModel: null, fallbackModels: [], active: true, ...over,
});
const AGENTS = [agent('leo', 'Leo', 'claude-code'), agent('maya', 'Maya', 'codex', { role: 'Reviewer' }), agent('ivo', 'Ivo', 'antigravity', { active: false })];
const skill = (id: string, name: string, over: Partial<SkillInfo> = {}): SkillInfo => ({
  id, name, description: `${name} rules`, source: 'manual', origin: 'manual', originPath: null, projectId: null, version: null, contentHash: 'x',
  executable: [], trust: 'trusted', status: 'available', usable: true, reviewedBy: null, reviewedAt: null, updatedAt: '2026-10-19', ...over,
});
const SKILLS = [
  skill('sk-api', 'api-design'),
  skill('sk-risk', 'risky-one', { trust: 'untrusted', usable: false }),
  skill('sk-local', 'shop-only', { projectId: 'p1' }),
  skill('sk-blocked', 'blocked-one', { trust: 'blocked', usable: false }),
  skill('sk-gone', 'gone-one', { status: 'missing', usable: false }),
];
const CLEAN: WorkflowCheck = { problems: [], warnings: [] };

function stub() {
  const client = {
    workflows: vi.fn(async () => WORKFLOWS()),
    workflow: vi.fn(),
    team: vi.fn(async () => AGENTS),
    skills: vi.fn(async () => SKILLS),
    modelLevels: vi.fn(async () => ({
      'claude-code': { light: 'haiku', balanced: 'sonnet', strong: 'opus' },
      codex: { light: 'gpt-5.6-luna', balanced: 'gpt-5.6-terra', strong: 'gpt-6-sol' },
      antigravity: { light: 'gemini-3.8-flash-low', balanced: 'gemini-3.8-flash-high', strong: 'gemini-4-argon-high' },
    })),
    providerModels: vi.fn(async (provider: string): Promise<ProviderModels> => ({ provider: provider as ProviderModels['provider'], models: [], source: 'fallback', checkedAt: '2026-10-19T00:00:00.000Z' })),
    checkWorkflow: vi.fn(async (_key: string, _draft: WorkflowInput) => CLEAN),
    saveWorkflow: vi.fn(),
    createWorkflow: vi.fn(),
    resetWorkflow: vi.fn(),
    archiveWorkflow: vi.fn(),
  };
  return { client, typed: client as unknown as OrqestriaClient };
}

async function open() {
  const { client, typed } = stub();
  const root = document.createElement('div');
  document.body.appendChild(root);
  await renderWorkflowsPage(root, { client: typed, route: null });
  await tick();
  return { root, client };
}

const card = (root: ParentNode, id: string) => root.querySelector<HTMLElement>(`[data-card="${id}"]`);
const named = (root: ParentNode, id: string) => card(root, id)!.querySelector<HTMLElement>('[data-card-focus]')!;
const order = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>('[data-card]')].map((el) => el.dataset.card);
const canvas = (root: ParentNode) => root.querySelector<HTMLElement>('.wf-canvas')!;
const toast = (root: ParentNode) => root.querySelector<HTMLElement>('.wf-toast')!;
const key = (target: Element, k: string, over: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...over });
  target.dispatchEvent(event);
  return event;
};
const item = (root: ParentNode, name: string) => [...root.querySelectorAll<HTMLElement>('.wf-lib__item')].find((el) => el.querySelector('.wf-lib__name')?.textContent === name)!;
const addButton = (root: ParentNode, name: string) => item(root, name).querySelector<HTMLButtonElement>('.wf-lib__add')!;
const dialog = () => document.querySelector<HTMLDialogElement>('dialog.wf-choose');
const choices = () => [...dialog()!.querySelectorAll<HTMLButtonElement>('.wf-choose__option')];
const choose = (label: string) => choices().find((b) => b.textContent === label)!.click();
const visibleNames = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>('.wf-lib__item')].filter((el) => !el.hidden).map((el) => el.querySelector('.wf-lib__name')!.textContent);

/** A drag's data as the browser carries it from the library to the canvas. */
function transfer() {
  const data = new Map<string, string>();
  return {
    get types() {
      return [...data.keys()];
    },
    setData: (type: string, value: string) => void data.set(type, value),
    getData: (type: string) => data.get(type) ?? '',
    setDragImage: () => undefined,
    effectAllowed: 'none',
    dropEffect: 'none',
  };
}
function drag(target: Element, type: string, dataTransfer: ReturnType<typeof transfer>, at: { x: number; y: number } = { x: 0, y: 0 }) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y });
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
  target.dispatchEvent(event);
  return event;
}

function library(over: Partial<LibraryOptions> = {}) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const options: LibraryOptions = { draft: draftOf(TASK_TYPES), agents: AGENTS, skills: SKILLS, onAddStep: vi.fn(), onAttach: vi.fn(), ...over };
  renderLibrary(host, options);
  return { host, options };
}

beforeEach(() => {
  vi.stubGlobal('confirm', vi.fn(() => true));
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  leaveWorkflows();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('the library', () => {
  it('greys out step types already in the workflow', () => {
    const { host, options } = library();
    const steps = [...host.querySelectorAll<HTMLElement>('[data-group="steps"] .wf-lib__item')];
    expect(steps.map((el) => el.querySelector('.wf-lib__name')!.textContent)).toEqual([
      'Specification', 'Design', 'Implementation plan', 'Implementation', 'Documentation', 'Testing',
      'Diagnosis', 'Fix plan', 'Fix', 'Regression', 'Investigation', 'Decision', 'Planning',
    ]);
    const design = item(host, 'Design');
    expect(design.classList.contains('wf-lib__item--used')).toBe(true);
    expect(design.textContent).toContain('already in this workflow');
    expect(design.getAttribute('draggable')).toBe('false');
    expect(addButton(host, 'Design').disabled).toBe(true);

    const fixPlan = item(host, 'Fix plan');
    expect(fixPlan.classList.contains('wf-lib__item--used')).toBe(false);
    expect(fixPlan.getAttribute('draggable')).toBe('true');
    expect(fixPlan.querySelector('.wf-lib__grip')).not.toBeNull();
    expect(fixPlan.textContent).toContain('Document');
    const add = addButton(host, 'Fix plan');
    expect(add.textContent).toBe('Add');
    expect(add.getAttribute('aria-label')).toBe('Add Fix plan');
    add.click();
    expect(options.onAddStep).toHaveBeenCalledWith('fix_plan');

    // Agents with their role and provider; an inactive one cannot be added.
    expect(item(host, 'Leo').textContent).toContain('Developer · Claude Code');
    expect(item(host, 'Maya').textContent).toContain('Reviewer · Codex CLI');
    expect(item(host, 'Ivo').textContent).toContain('Inactive in the AI team');
    expect(addButton(host, 'Ivo').disabled).toBe(true);
    addButton(host, 'Maya').click();
    expect(options.onAttach).toHaveBeenCalledWith({ kind: 'agent', id: 'maya' });

    // Global skills that are available and not blocked; one not trusted yet says why it cannot go on.
    expect([...host.querySelectorAll('[data-group="skills"] .wf-lib__name')].map((el) => el.textContent)).toEqual(['api-design', 'risky-one']);
    expect(item(host, 'risky-one').textContent).toContain('Not trusted yet');
    expect(addButton(host, 'risky-one').disabled).toBe(true);
    addButton(host, 'api-design').click();
    expect(options.onAttach).toHaveBeenLastCalledWith({ kind: 'skill', id: 'sk-api' });

    expect([...host.querySelectorAll('[data-group="knowledge"] .wf-lib__name')].map((el) => el.textContent)).toEqual([
      'Specifications', 'Architecture and ADRs', 'Implementation plans', 'Implementation notes', 'Bug diagnoses', 'Plans', 'Spike decisions',
    ]);
    addButton(host, 'Bug diagnoses').click();
    expect(options.onAttach).toHaveBeenLastCalledWith({ kind: 'source', id: 'bug' });

    // Drawn again for a draft without Design: it can be added now, and the search box is the same one.
    const search = host.querySelector('input[type="search"]');
    renderLibrary(host, { ...options, draft: draftOf(TASK_TYPES.filter((type) => type !== 'design')) });
    expect(host.querySelector('input[type="search"]')).toBe(search);
    expect(addButton(host, 'Design').disabled).toBe(false);
  });

  it('offers the knowledge steps as their own group, before the other steps', () => {
    const { host, options } = library({ draft: draftOf(['knowledge_review', ...TASK_TYPES]) });
    const groups = [...host.querySelectorAll<HTMLElement>('.wf-lib__group')].map((group) => group.dataset.group);
    expect(groups.slice(0, 2)).toEqual(['knowledge-steps', 'steps']);
    expect(host.querySelector('[data-group="knowledge-steps"] h3')!.textContent).toContain('Knowledge steps');
    expect([...host.querySelectorAll('[data-group="knowledge-steps"] .wf-lib__name')].map((el) => el.textContent)).toEqual(['Knowledge review', 'Knowledge update']);
    expect(item(host, 'Knowledge review').textContent).toContain('already in this workflow');
    expect(item(host, 'Knowledge update').classList.contains('wf-kind-knowledge')).toBe(true);
    expect(item(host, 'Knowledge update').textContent).toContain('Knowledge');
    addButton(host, 'Knowledge update').click();
    expect(options.onAddStep).toHaveBeenCalledWith('knowledge_update');
  });

  it('filters the library by text', () => {
    const { host } = library();
    const search = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(search.getAttribute('aria-label')).toBe('Search the library');
    const type = (text: string) => {
      search.value = text;
      search.dispatchEvent(new Event('input', { bubbles: true }));
    };
    type('fix');
    expect(visibleNames(host)).toEqual(['Fix plan', 'Fix']);
    expect([...host.querySelectorAll<HTMLElement>('.wf-lib__group')].filter((group) => !group.hidden).map((group) => group.dataset.group)).toEqual(['steps']);
    type('CODEX');
    expect(visibleNames(host)).toEqual(['Maya']);
    type('adr');
    expect(visibleNames(host)).toEqual(['Architecture and ADRs']);
    type('nothing like this');
    expect(visibleNames(host)).toEqual([]);
    expect(host.querySelector('[role="status"]')!.textContent).toBe('Nothing in the library matches “nothing like this”');
    // The filter holds when the library is drawn again.
    renderLibrary(host, { draft: draftOf(['design']), agents: AGENTS, skills: SKILLS, onAddStep: vi.fn(), onAttach: vi.fn() });
    expect(visibleNames(host)).toEqual([]);
    type('');
    expect(visibleNames(host)).toHaveLength(2 + 13 + 3 + 2 + 7);
    expect(host.querySelector('[role="status"]')!.textContent).toBe('');
  });
});

describe('adding from the library', () => {
  it('adds a step with the keyboard after the chosen step', async () => {
    const { root, client } = await open();
    root.querySelector<HTMLButtonElement>('#wf-panel-tab-library')!.click();
    const add = addButton(root, 'Fix plan');
    add.focus();
    add.click();
    expect(dialog()!.open).toBe(true);
    expect(dialog()!.querySelector('h2')!.textContent).toBe('Where should Fix plan go?');
    expect(choices().map((b) => b.textContent)).toEqual([
      'After Start', 'After Specification', 'After Design', 'After Implementation plan', 'After Implementation', 'After Testing', 'After Documentation',
    ]);
    expect(document.activeElement).toBe(choices()[0]);
    // The arrow keys move between the places.
    key(choices()[0]!, 'ArrowDown');
    expect(document.activeElement).toBe(choices()[1]);

    // Cancel changes nothing, and the keyboard goes back to Add.
    [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!.click();
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(addButton(root, 'Fix plan'));
    expect(order(root)).not.toContain('fix_plan');

    addButton(root, 'Fix plan').click();
    vi.useFakeTimers();
    choose('After Design');
    expect(dialog()).toBeNull();
    expect(order(root)).toEqual(['start', 'merge_resolution', 'specification', 'design', 'fix_plan', 'implementation_plan', 'implementation', 'testing', 'preview', 'documentation', 'done']);
    expect(toast(root).textContent).toBe('Added Fix plan');
    expect(document.activeElement).toBe(named(root, 'fix_plan'));
    expect(root.querySelector('.wf-panel__head h2')!.textContent).toBe('Fix plan');
    await vi.advanceTimersByTimeAsync(400);
    expect(client.checkWorkflow).toHaveBeenLastCalledWith('task', expect.objectContaining({
      steps: seeded(['specification', 'design', 'fix_plan', 'implementation_plan', 'implementation', 'testing', 'documentation']),
    }));
  });

  it('attaches an agent to a step from the Add dialog', async () => {
    const { root } = await open();
    root.querySelector<HTMLButtonElement>('#wf-panel-tab-library')!.click();
    addButton(root, 'Leo').focus();
    addButton(root, 'Leo').click();
    expect(dialog()!.querySelector('h2')!.textContent).toBe('Which step?');
    expect(dialog()!.textContent).toContain('Choose the step Leo goes on.');
    // Only the steps agents work on: no check, no Start or Done.
    expect(choices().map((b) => b.textContent)).toEqual(['Merge resolution', 'Specification', 'Design', 'Implementation plan', 'Implementation', 'Documentation']);
    choose('Design');
    expect(toast(root).textContent).toBe('Leo now leads Design');
    expect(named(root, 'design').getAttribute('aria-label')).toBe('Step 2 of 6, Design, lead Leo');
    // The library stays, with the keyboard back on the Add the person pressed.
    expect(root.querySelector('#wf-panel-tab-library')!.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(addButton(root, 'Leo'));

    addButton(root, 'Maya').click();
    choose('Design');
    expect(toast(root).textContent).toBe('Maya reviews Design');
    addButton(root, 'Leo').click();
    choose('Design');
    expect(toast(root).textContent).toBe('Leo is already on Design');
    addButton(root, 'Specifications').click();
    choose('Implementation');
    expect(toast(root).textContent).toBe('Implementation reads Specifications');
  });

  it('drops a step on the nearest arrow and an agent on a card', async () => {
    const { root } = await open();
    root.querySelector<HTMLButtonElement>('#wf-panel-tab-library')!.click();
    const host = canvas(root);

    const step = transfer();
    drag(item(root, 'Fix plan'), 'dragstart', step);
    expect(JSON.parse(step.getData('text/plain'))).toEqual({ kind: 'step', type: 'fix_plan' });
    // The + after Design (Start, Merge resolution, Specification, Design: the fourth card).
    const plus = host.querySelector<HTMLElement>('.wf-plus[data-edge="3"]')!;
    const at = { x: parseFloat(plus.style.left) + 6, y: parseFloat(plus.style.top) - 4 };
    expect(drag(host, 'dragover', step, at).defaultPrevented).toBe(true);
    expect(host.classList.contains('wf-canvas--dropping')).toBe(true);
    expect([...host.querySelectorAll('.wf-plus--hot')]).toEqual([plus]);
    expect(host.querySelector('.wf-edge[data-edge="3"]')!.classList.contains('wf-edge--hot')).toBe(true);
    drag(host, 'drop', step, at);
    expect(order(root)).toEqual(['start', 'merge_resolution', 'specification', 'design', 'fix_plan', 'implementation_plan', 'implementation', 'testing', 'preview', 'documentation', 'done']);
    expect(host.classList.contains('wf-canvas--dropping')).toBe(false);
    expect(host.querySelector('.wf-plus--hot')).toBeNull();
    expect(toast(root).textContent).toBe('Added Fix plan');

    root.querySelector<HTMLButtonElement>('#wf-panel-tab-library')!.click();
    const leo = transfer();
    drag(item(root, 'Leo'), 'dragstart', leo);
    // Start and Done take nothing.
    expect(drag(card(root, 'start')!.querySelector('small')!, 'dragover', leo).defaultPrevented).toBe(false);
    expect(card(root, 'start')!.classList.contains('wf-card--drop')).toBe(false);
    const inside = card(root, 'design')!.querySelector('small')!;
    expect(drag(inside, 'dragover', leo).defaultPrevented).toBe(true);
    expect(card(root, 'design')!.classList.contains('wf-card--drop')).toBe(true);
    drag(inside, 'drop', leo);
    expect(card(root, 'design')!.classList.contains('wf-card--drop')).toBe(false);
    expect(toast(root).textContent).toBe('Leo now leads Design');
    expect(named(root, 'design').getAttribute('aria-label')).toBe('Step 2 of 7, Design, lead Leo');
    expect(root.querySelector('.wf-panel__head h2')!.textContent).toBe('Design');
  });
});

describe('the canvas keys', () => {
  it('moves a card with Alt+arrows and removes it with Delete, with Undo', async () => {
    const { root } = await open();
    named(root, 'design').focus();
    expect(named(root, 'design').getAttribute('aria-keyshortcuts')).toBe('Alt+ArrowLeft Alt+ArrowRight Delete');
    expect(key(named(root, 'design'), 'ArrowRight', { altKey: true }).defaultPrevented).toBe(true);
    expect(order(root).slice(2, 5)).toEqual(['specification', 'implementation_plan', 'design']);
    expect(document.activeElement).toBe(named(root, 'design'));
    expect(named(root, 'design').getAttribute('aria-label')).toBe('Step 3 of 6, Design');
    key(named(root, 'design'), 'ArrowLeft', { altKey: true });
    expect(order(root).slice(2, 5)).toEqual(['specification', 'design', 'implementation_plan']);
    // The fixed ends and the automatic steps stay where they are.
    key(named(root, 'start'), 'ArrowRight', { altKey: true });
    key(named(root, 'merge_resolution'), 'Delete');
    expect(order(root)[0]).toBe('start');
    expect(order(root)).toContain('merge_resolution');

    // Enter opens the step's settings.
    key(named(root, 'design'), 'Enter');
    expect(root.querySelector('.wf-panel__head h2')!.textContent).toBe('Design');

    key(named(root, 'design'), 'Delete');
    expect(card(root, 'design')).toBeNull();
    expect(toast(root).querySelector('.wf-toast__text')!.textContent).toBe('Removed Design');
    expect(document.activeElement).toBe(named(root, 'implementation_plan'));
    const undo = toast(root).querySelector<HTMLButtonElement>('button')!;
    expect(undo.textContent).toBe('Undo');
    undo.click();
    expect(order(root).slice(2, 5)).toEqual(['specification', 'design', 'implementation_plan']);
    expect(toast(root).textContent).toBe('Restored Design');
    expect(document.activeElement).toBe(named(root, 'design'));
    expect(root.querySelector('.wf-tabs [aria-selected="true"]')!.textContent).toContain('6 steps');

    // Ctrl+Z (Cmd+Z) on the canvas undoes the removal too, while its toast shows.
    key(named(root, 'design'), 'Delete');
    expect(card(root, 'design')).toBeNull();
    key(document.activeElement!, 'z', { ctrlKey: true });
    expect(order(root).slice(2, 5)).toEqual(['specification', 'design', 'implementation_plan']);

    // Undo waits while the keyboard is on it, and goes with the toast.
    vi.useFakeTimers();
    key(named(root, 'design'), 'Delete');
    toast(root).querySelector<HTMLButtonElement>('button')!.focus();
    await vi.advanceTimersByTimeAsync(8000);
    expect(toast(root).querySelector('button')).not.toBeNull();
    named(root, 'implementation_plan').focus();
    await vi.advanceTimersByTimeAsync(2600);
    expect(toast(root).querySelector('button')).toBeNull();
    expect(toast(root).classList.contains('wf-toast--on')).toBe(false);
    key(named(root, 'implementation_plan'), 'z', { metaKey: true });
    expect(card(root, 'design')).toBeNull();
  });

  it('clears the selection with Escape and keeps the panel’s tab; arrows pan, + and − zoom', async () => {
    const { root } = await open();
    named(root, 'design').click();
    expect(card(root, 'design')!.classList.contains('wf-card--selected')).toBe(true);
    key(named(root, 'design'), 'Escape');
    expect(root.querySelector('.wf-card--selected')).toBeNull();
    expect(root.querySelector('#wf-panel-tab-settings')!.getAttribute('aria-selected')).toBe('true');
    expect(root.querySelector('.wf-panel')!.textContent).toContain('Select a step');
    // A click on the empty canvas opens the library.
    canvas(root).click();
    expect(root.querySelector('#wf-panel-tab-library')!.getAttribute('aria-selected')).toBe('true');

    const host = canvas(root);
    const world = host.querySelector<HTMLElement>('.wf-world')!;
    const before = world.style.transform;
    key(host, 'ArrowLeft');
    expect(world.style.transform).toBe(before.replace(/^translate\((-?[\d.]+)px/, (_, x: string) => `translate(${Number(x) + 40}px`));
    const zoom = host.querySelector('.wf-zoom__value')!;
    key(host, '+');
    expect(zoom.textContent).toBe('120%');
    key(host, '-');
    expect(zoom.textContent).toBe('100%');
  });
});
