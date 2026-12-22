import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { leaveWorkflows, notifyWorkflowChanged, renderWorkflowsPage, type WorkflowsHeader } from '../app/workflows';
import { ApiError, type OrqestriaClient, type ProviderModels, type ServerAgent, type ServerWorkflow, type WorkflowCheck, type WorkflowInput } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));

const builtIn = (key: string, name: string, defaultFor: string[], types: string[]): ServerWorkflow => ({
  id: `id-${key}`,
  key,
  name,
  builtIn: true,
  version: 1,
  archivedAt: null,
  defaultFor,
  steps: types.map((type) => (type === 'implementation' || type === 'fix' ? { type, tdd: true } : { type })),
  automatic: {},
  layout: {},
});
const WORKFLOWS = (): ServerWorkflow[] => [
  builtIn('task', 'Full workflow', ['task'], ['specification', 'design', 'implementation_plan', 'implementation', 'testing', 'documentation']),
  builtIn('small', 'Small task', ['subtask'], ['implementation', 'testing', 'documentation']),
  builtIn('bug', 'Bug fix', ['bug'], ['diagnosis', 'fix_plan', 'fix', 'regression', 'documentation']),
  builtIn('spike', 'Spike', ['spike'], ['investigation', 'decision']),
  builtIn('epic', 'Epic planning', ['epic'], ['planning']),
];
const agent = (id: string, name: string, provider: string): ServerAgent => ({
  id, name, provider, avatarUrl: null, role: 'Developer', persona: {}, preferredModel: null, fallbackModels: [], active: true,
});
const AGENTS = [agent('leo', 'Leo', 'claude-code'), agent('maya', 'Maya', 'codex')];
const CLEAN: WorkflowCheck = { problems: [], warnings: [] };

function stub(over: Record<string, unknown> = {}) {
  // What the runtime has stored: a save shows in the next list.
  let stored = WORKFLOWS();
  const client = {
    workflows: vi.fn(async () => structuredClone(stored)),
    workflow: vi.fn(async (key: string) => ({ ...structuredClone(stored.find((w) => w.key === key)!), ...CLEAN })),
    team: vi.fn(async () => AGENTS),
    skills: vi.fn(async () => []),
    modelLevels: vi.fn(async () => ({
      'claude-code': { light: 'haiku', balanced: 'sonnet', strong: 'opus' },
      codex: { light: 'gpt-5.6-luna', balanced: 'gpt-5.6-terra', strong: 'gpt-6-sol' },
      antigravity: { light: 'gemini-3.8-flash-low', balanced: 'gemini-3.8-flash-high', strong: 'gemini-4-argon-high' },
    })),
    providerModels: vi.fn(async (provider: string): Promise<ProviderModels> => ({ provider: provider as ProviderModels['provider'], models: [], source: 'fallback', checkedAt: '2026-10-19T00:00:00.000Z' })),
    checkWorkflow: vi.fn(async (_key: string, _draft: WorkflowInput) => CLEAN),
    saveWorkflow: vi.fn(async (key: string, draft: WorkflowInput, version: number) => {
      const saved = { ...stored.find((w) => w.key === key)!, ...structuredClone(draft), version: version + 1 };
      stored = stored.map((w) => (w.key === key ? saved : w));
      return structuredClone(saved);
    }),
    createWorkflow: vi.fn(),
    resetWorkflow: vi.fn(),
    archiveWorkflow: vi.fn(),
    ...over,
  };
  return { client, typed: client as unknown as OrqestriaClient };
}

function header(): WorkflowsHeader {
  const button = (text: string) => {
    const el = document.createElement('button');
    el.type = 'button';
    el.textContent = text;
    document.body.appendChild(el);
    return el;
  };
  const dirty = document.createElement('span');
  dirty.hidden = true;
  document.body.appendChild(dirty);
  return { dirty, duplicate: button('Duplicate'), discard: button('Discard'), save: button('Save workflow') };
}

async function open(client: OrqestriaClient, route: string | null = null) {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const head = header();
  await renderWorkflowsPage(root, { client, route, header: head });
  await tick();
  return { root, head };
}

const tabs = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>('.wf-tabs [role="tab"]')];
const card = (root: HTMLElement, id: string) => root.querySelector<HTMLElement>(`[data-card="${id}"]`)!;
/** A card's named button: what the keyboard reaches and a screen reader names. */
const named = (root: HTMLElement, id: string) => card(root, id).querySelector<HTMLElement>('[data-card-focus]')!;

/** Renames the workflow in the Start step's settings, as a person types. */
function rename(root: HTMLElement, name: string) {
  card(root, 'start').click();
  const input = root.querySelector<HTMLInputElement>('.wf-panel input[name="name"]')!;
  input.value = name;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

const confirm = vi.fn((_text?: string) => true);

beforeEach(() => {
  vi.stubGlobal('confirm', confirm);
  confirm.mockReset().mockReturnValue(true);
  // A previous test's unsaved draft must not carry over.
  leaveWorkflows();
  confirm.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('Workflows page', () => {
  it('renders the tabs and the selected workflow’s cards in order', async () => {
    const { client, typed } = stub();
    const { root } = await open(typed);
    expect(client.workflows).toHaveBeenCalled();
    expect(client.team).toHaveBeenCalled();
    expect(client.skills).toHaveBeenCalled();
    expect(root.querySelector('.page-lead')!.textContent).toBe('Draw the steps a work item goes through, and put agents, skills and knowledge on them. Each work type starts the workflow marked as its default.');

    const [first, ...rest] = tabs(root);
    expect(first!.textContent).toContain('Full workflow');
    expect(first!.textContent).toContain('Task');
    expect(first!.textContent).toContain('6 steps');
    expect(first!.getAttribute('aria-selected')).toBe('true');
    expect(rest.map((tab) => tab.getAttribute('aria-selected'))).toEqual(['false', 'false', 'false', 'false']);
    expect(tabs(root).map((tab) => tab.querySelector('.wf-tab__name')!.textContent)).toEqual(['Full workflow', 'Small task', 'Bug fix', 'Spike', 'Epic planning']);
    expect(root.querySelector('.wf-tab--new')!.textContent).toBe('New workflow');

    const names = [...root.querySelectorAll('.wf-card [data-card-focus]')].map((el) => el.getAttribute('aria-label'));
    expect(names).toEqual([
      'Start',
      'Automatic step, Merge resolution',
      'Step 1 of 6, Specification',
      'Step 2 of 6, Design',
      'Step 3 of 6, Implementation plan',
      'Step 4 of 6, Implementation',
      'Step 5 of 6, Testing',
      'Automatic step, Preview',
      'Step 6 of 6, Documentation',
      'Done',
    ]);
    expect(root.querySelectorAll('.wf-edge')).toHaveLength(9);
    expect(root.querySelector('.wf-title')!.textContent).toContain('Default for Task');
    // A built-in can go back to the shipped version; it cannot be archived.
    expect(root.querySelector('.wf-title button')!.getAttribute('aria-label')).toBe('Reset to built-in');
  });

  it('offers the knowledge steps first in the + menu, and draws a Knowledge review’s card', async () => {
    const { typed } = stub();
    const { root } = await open(typed, 'small');
    root.querySelector<HTMLButtonElement>('.wf-plus[data-edge="0"]')!.click();
    const menu = root.querySelector('.wf-menu')!;
    expect([...menu.querySelectorAll('.wf-menu__group')].map((heading) => heading.textContent)).toEqual(['Knowledge steps', 'Steps']);
    const choices = [...menu.querySelectorAll<HTMLButtonElement>('.wf-menu__item')];
    expect(choices.slice(0, 2).map((choice) => choice.textContent)).toEqual(['Knowledge review', 'Knowledge update']);
    expect(document.activeElement).toBe(choices[0]);
    choices[0]!.click();

    const review = card(root, 'knowledge_review');
    expect(review.classList.contains('wf-kind-knowledge')).toBe(true);
    expect(review.querySelector('small')!.textContent).toBe('Knowledge · agent default');
    for (const text of ['All documents', 'Hands on', 'Flags', 'Asks you', '+1']) expect(review.textContent).toContain(text);
    expect(root.querySelector('.wf-legend')!.textContent).toContain('Knowledge');
  });

  it('says on a Knowledge update’s card whether it updates, proposes or only flags', async () => {
    const withUpdate = (update: Record<string, boolean>) => {
      const list = WORKFLOWS();
      list[1]!.steps.push({ type: 'knowledge_update', update, reads: ['spec'] });
      return list;
    };
    for (const [update, text] of [[{}, 'Updates'], [{ propose: true }, 'Proposes'], [{ rewrite: false }, 'Flags only']] as const) {
      const { typed } = stub({ workflows: vi.fn(async () => withUpdate(update)) });
      const { root } = await open(typed, 'small');
      const updateCard = card(root, 'knowledge_update');
      expect(updateCard.textContent).toContain(text);
      expect(updateCard.textContent).toContain('Specifications');
      document.body.replaceChildren();
      leaveWorkflows();
    }
  });

  it('opens the workflow the address names, and shows a chosen lead and a gate on its card', async () => {
    const withLead = WORKFLOWS();
    withLead[2]!.steps[2] = { type: 'fix', tdd: true, lead: 'leo', gate: true };
    const { typed } = stub({ workflows: vi.fn(async () => withLead) });
    const { root } = await open(typed, 'bug');
    expect(tabs(root)[2]!.getAttribute('aria-selected')).toBe('true');
    expect(named(root, 'fix').getAttribute('aria-label')).toBe('Step 3 of 5, Fix, lead Leo, approval gate on');
    // The visible title is part of the name (WCAG 2.5.3).
    expect(named(root, 'fix').textContent).toBe('Fix');
    expect(card(root, 'fix').textContent).toContain('Waits for your approval');
  });

  it('marks problems from the check', async () => {
    const check = vi.fn(async () => ({
      problems: [
        { code: 'tests_without_code', stepType: 'testing', message: 'Testing needs Implementation or Fix before it.' },
        { code: 'no_default', message: 'No workflow starts Bug work.' },
      ],
      warnings: [],
    }));
    const { typed } = stub({ checkWorkflow: check });
    const { root } = await open(typed);
    expect(check).toHaveBeenCalledWith('task', expect.objectContaining({ name: 'Full workflow' }));
    expect(root.querySelector('.wf-status')!.textContent).toBe('2 problems');
    const testing = named(root, 'testing');
    expect(testing.getAttribute('aria-invalid')).toBe('true');
    expect(testing.getAttribute('aria-label')).toBe('Step 5 of 6, Testing, 1 problem');
    expect(card(root, 'testing').classList.contains('wf-card--invalid')).toBe(true);
    expect(named(root, 'design').hasAttribute('aria-invalid')).toBe(false);
    // A problem of no one step shows above the canvas; a step's own shows in its settings.
    expect(root.querySelector('.wf-notices')!.textContent).toBe('No workflow starts Bug work.');
    testing.click();
    expect(root.querySelector('.wf-panel [role="alert"]')!.textContent).toBe('Testing needs Implementation or Fix before it.');

    check.mockResolvedValue({ problems: [{ code: 'tests_without_code', stepType: 'testing', message: 'Testing needs Implementation or Fix before it.' }], warnings: [] });
    vi.useFakeTimers();
    rename(root, 'Full workflow, checked again');
    await vi.advanceTimersByTimeAsync(399);
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(2);
    expect(check).toHaveBeenLastCalledWith('task', expect.objectContaining({ name: 'Full workflow, checked again' }));
    expect(root.querySelector('.wf-status')!.textContent).toBe('1 problem');
    expect(root.querySelector('.wf-notices')!.textContent).toBe('');
  });

  it('saves the draft at the version it was loaded at', async () => {
    const { client, typed } = stub();
    const { root, head } = await open(typed);
    expect(head.save.disabled).toBe(true);
    rename(root, 'Full workflow for the shop');
    expect(head.dirty.hidden).toBe(false);
    expect(head.save.disabled).toBe(false);
    head.save.click();
    await tick();
    await tick();
    expect(client.saveWorkflow).toHaveBeenCalledWith('task', expect.objectContaining({ name: 'Full workflow for the shop', steps: WORKFLOWS()[0]!.steps }), 1);
    expect(head.dirty.hidden).toBe(true);
    expect(root.querySelector('.wf-toast')!.textContent).toContain('Full workflow for the shop saved');
  });

  it('keeps the draft on a version conflict', async () => {
    const { client, typed } = stub({
      saveWorkflow: vi.fn(async () => {
        throw new ApiError(409, 'version_conflict', 'This workflow changed elsewhere; reload it', { version: 2 });
      }),
      workflow: vi.fn(async () => ({ ...WORKFLOWS()[0]!, name: 'Full workflow (theirs)', version: 2, ...CLEAN })),
    });
    const { root, head } = await open(typed);
    rename(root, 'Full workflow for the shop');
    expect(tabs(root)[0]!.textContent).toContain('Full workflow for the shop');
    head.save.click();
    await tick();
    await tick();
    const error = root.querySelector('.cai-error')!;
    expect(error.textContent).toContain('This workflow changed elsewhere. Reload to see it; your changes stay here until you do.');
    const reload = [...error.querySelectorAll('button')].find((b) => b.textContent === 'Reload')!;
    expect(reload).toBeTruthy();
    expect(tabs(root)[0]!.textContent).toContain('Full workflow for the shop');
    expect(head.dirty.hidden).toBe(false);

    // Picking another project renders the page again: the draft and the message stay, and Reload still works.
    await renderWorkflowsPage(root, { client: typed, route: null, header: head });
    expect(tabs(root)[0]!.textContent).toContain('Full workflow for the shop');
    const again = [...root.querySelectorAll<HTMLButtonElement>('.cai-error button')].find((b) => b.textContent === 'Reload')!;
    again.click();
    await tick();
    await tick();
    expect(client.workflow).toHaveBeenCalledWith('task');
    expect(tabs(root)[0]!.textContent).toContain('Full workflow (theirs)');
    expect(root.querySelector('.cai-error')).toBeNull();
    expect(head.dirty.hidden).toBe(true);
  });

  it('shows the problems the save refused', async () => {
    const problems = [{ code: 'lead_unavailable', stepType: 'design', message: 'The lead of Design is not active.' }];
    const { typed } = stub({
      saveWorkflow: vi.fn(async () => {
        throw new ApiError(400, 'validation_error', 'This workflow has problems', { problems });
      }),
    });
    const { root, head } = await open(typed);
    rename(root, 'Renamed');
    head.save.click();
    await tick();
    await tick();
    expect(root.querySelector('.wf-status')!.textContent).toBe('1 problem');
    expect(named(root, 'design').getAttribute('aria-invalid')).toBe('true');
    expect(head.dirty.hidden).toBe(false);
  });

  it('asks before leaving with unsaved changes', async () => {
    const { typed } = stub();
    const { root } = await open(typed);
    expect(await leaveWorkflows()).toBe(true);
    expect(document.querySelector('dialog.delete-confirm-overlay')).toBeNull();

    rename(root, 'Full workflow for the shop');
    const staying = leaveWorkflows();
    let dialog = document.querySelector('dialog.delete-confirm-overlay')!;
    expect(dialog.querySelector('.dc-title')!.textContent).toBe('Leave without saving?');
    expect(dialog.querySelector('.dc-body')!.textContent).toBe('Your unsaved changes to Full workflow for the shop will be lost.');
    dialog.querySelector<HTMLButtonElement>('.dc-btn-cancel')!.click();
    expect(await staying).toBe(false);

    // Another tab is another workflow: the same question, and the draft stays.
    tabs(root)[1]!.click();
    dialog = document.querySelector('dialog.delete-confirm-overlay:not([data-closing])')!;
    expect(dialog.querySelector('.dc-title')!.textContent).toBe('Leave without saving?');
    dialog.querySelector<HTMLButtonElement>('.dc-btn-cancel')!.click();
    await tick();
    expect(tabs(root)[0]!.getAttribute('aria-selected')).toBe('true');
    expect(tabs(root)[0]!.textContent).toContain('Full workflow for the shop');

    const leaving = leaveWorkflows();
    dialog = document.querySelector('dialog.delete-confirm-overlay:not([data-closing])')!;
    dialog.querySelector<HTMLButtonElement>('.dc-btn-delete')!.click();
    expect(await leaving).toBe(true);
    // The next visit starts from the saved workflow.
    await renderWorkflowsPage(root, { client: typed, route: null, header: header() });
    expect(tabs(root)[0]!.textContent).toContain('Full workflow');
    expect(tabs(root)[0]!.textContent).not.toContain('for the shop');
  });

  it('duplicates with the unsaved changes, starts a new one from Small task, and resets a built-in', async () => {
    const copy: ServerWorkflow = { ...WORKFLOWS()[0]!, id: 'id-copy', key: 'wf_copy', name: 'Full workflow for the shop copy', builtIn: false, defaultFor: [] };
    const fresh: ServerWorkflow = { ...WORKFLOWS()[1]!, id: 'id-new', key: 'wf_new', name: 'Untitled workflow', builtIn: false, defaultFor: [] };
    const createWorkflow = vi.fn(async (from: string) => (from === 'task' ? copy : fresh));
    const resetWorkflow = vi.fn(async () => WORKFLOWS()[0]!);
    const { typed } = stub({ createWorkflow, resetWorkflow });
    const { root, head } = await open(typed);
    rename(root, 'Full workflow for the shop');

    head.duplicate.click();
    await tick();
    expect(createWorkflow).toHaveBeenCalledWith('task', 'Full workflow for the shop copy');
    expect(tabs(root).at(-1)!.getAttribute('aria-selected')).toBe('true');
    // The copy carries the changes, unsaved and the default of no work type.
    expect(head.dirty.hidden).toBe(false);
    expect(root.querySelector('.wf-title')!.textContent).toContain('No work type starts it');
    expect(root.querySelector('.wf-title button')!.getAttribute('aria-label')).toBe('Archive');

    // Leaving the unsaved copy asks first.
    root.querySelector<HTMLButtonElement>('.wf-tab--new')!.click();
    let dialog = document.querySelector('dialog.delete-confirm-overlay:not([data-closing])')!;
    expect(dialog.querySelector('.dc-body')!.textContent).toBe('Your unsaved changes to Full workflow for the shop copy will be lost.');
    dialog.querySelector<HTMLButtonElement>('.dc-btn-delete')!.click();
    await tick();
    await tick();
    expect(createWorkflow).toHaveBeenLastCalledWith('small', 'Untitled workflow');
    expect(root.querySelector('.wf-toast')!.textContent).toBe('Untitled workflow added, started from Small task');

    tabs(root)[0]!.click();
    await tick();
    root.querySelector<HTMLButtonElement>('.wf-title button')!.click();
    dialog = document.querySelector('dialog.delete-confirm-overlay:not([data-closing])')!;
    expect(dialog.querySelector('.dc-title')!.textContent).toBe('Reset Full workflow?');
    expect(dialog.querySelector('.dc-body')!.textContent).toBe('Its steps and settings go back to the shipped ones.');
    dialog.querySelector<HTMLButtonElement>('.dc-btn-delete')!.click();
    await tick();
    await tick();
    expect(resetWorkflow).toHaveBeenCalledWith('task');
  });

  it('archives a custom workflow after asking', async () => {
    const custom: ServerWorkflow = { ...WORKFLOWS()[1]!, id: 'id-mine', key: 'wf_mine', name: 'Mine', builtIn: false, defaultFor: [] };
    const archiveWorkflow = vi.fn(async () => ({ ...custom, archivedAt: 'now' }));
    const { typed } = stub({ workflows: vi.fn(async () => [...WORKFLOWS(), custom]), archiveWorkflow });
    const { root } = await open(typed, 'wf_mine');
    root.querySelector<HTMLButtonElement>('.wf-title button')!.click();
    const dialog = document.querySelector('dialog.delete-confirm-overlay')!;
    expect(dialog.querySelector('.dc-title')!.textContent).toBe('Archive Mine?');
    dialog.querySelector<HTMLButtonElement>('.dc-btn-delete')!.click();
    await tick();
    await tick();
    expect(archiveWorkflow).toHaveBeenCalledWith('wf_mine');
    expect(tabs(root).map((tab) => tab.querySelector('.wf-tab__name')!.textContent)).not.toContain('Mine');
    expect(tabs(root)[0]!.getAttribute('aria-selected')).toBe('true');
  });

  it('clears a fixed problem once the save goes through, and checks the saved workflow again', async () => {
    const check = vi.fn(async (): Promise<WorkflowCheck> => ({ problems: [{ code: 'lead_unavailable', stepType: 'design', message: 'The lead of Design is not active.' }], warnings: [] }));
    const { typed } = stub({ checkWorkflow: check });
    const { root, head } = await open(typed);
    expect(named(root, 'design').getAttribute('aria-invalid')).toBe('true');

    // Saved before the debounced check of the edit could run: the runtime accepted it, so it has no problems.
    check.mockResolvedValue(CLEAN);
    rename(root, 'Fixed');
    head.save.click();
    await tick();
    await tick();
    expect(root.querySelector('.wf-status')!.textContent).toBe('Ready to run');
    expect(named(root, 'design').hasAttribute('aria-invalid')).toBe(false);
    expect(check).toHaveBeenCalledTimes(2);
    expect(check).toHaveBeenLastCalledWith('task', expect.objectContaining({ name: 'Fixed' }));
  });

  it('keeps the edits made while a save is on its way', async () => {
    let finish!: (workflow: ServerWorkflow) => void;
    const saveWorkflow = vi.fn((_key: string, _draft: WorkflowInput, _version: number) => new Promise<ServerWorkflow>((resolve) => {
      finish = resolve;
    }));
    const { typed } = stub({ saveWorkflow });
    const { root, head } = await open(typed);
    rename(root, 'First');
    head.save.click();
    expect(head.save.disabled).toBe(true);
    rename(root, 'Second');
    // No second save while the first is on its way: it would carry a stale version.
    expect(head.save.disabled).toBe(true);

    finish({ ...WORKFLOWS()[0]!, name: 'First', version: 2 });
    await tick();
    await tick();
    expect(tabs(root)[0]!.textContent).toContain('Second');
    expect(root.querySelector<HTMLInputElement>('.wf-panel input[name="name"]')!.value).toBe('Second');
    expect(head.dirty.hidden).toBe(false);
    expect(head.save.disabled).toBe(false);
    head.save.click();
    expect(saveWorkflow).toHaveBeenLastCalledWith('task', expect.objectContaining({ name: 'Second' }), 2);
  });

  it('ignores a check that answers for an older draft', async () => {
    const check = vi.fn(async (_key: string, _draft: WorkflowInput): Promise<WorkflowCheck> => CLEAN);
    const { typed } = stub({ checkWorkflow: check });
    const { root } = await open(typed);
    vi.useFakeTimers();
    let answer!: (result: WorkflowCheck) => void;
    check.mockImplementationOnce(() => new Promise<WorkflowCheck>((resolve) => {
      answer = resolve;
    }));
    rename(root, 'One');
    await vi.advanceTimersByTimeAsync(400);
    expect(check).toHaveBeenLastCalledWith('task', expect.objectContaining({ name: 'One' }));
    rename(root, 'Two');
    // The answer about "One" comes back after "Two" was typed: it is not about this draft.
    answer({ problems: [{ code: 'lead_unavailable', stepType: 'design', message: 'Old problem' }], warnings: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(root.querySelector('.wf-status')!.textContent).toBe('Ready to run');
    expect(named(root, 'design').hasAttribute('aria-invalid')).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    expect(check).toHaveBeenLastCalledWith('task', expect.objectContaining({ name: 'Two' }));
  });

  it('keeps the header actions off until a workflow is open, and after a load fails', async () => {
    let load!: (list: ServerWorkflow[]) => void;
    const { client, typed } = stub({ workflows: vi.fn(() => new Promise<ServerWorkflow[]>((resolve) => {
      load = resolve;
    })) });
    const root = document.createElement('div');
    document.body.appendChild(root);
    const head = header();
    const actions = () => [head.duplicate.disabled, head.discard.disabled, head.save.disabled];
    const loading = renderWorkflowsPage(root, { client: typed, route: null, header: head });
    expect(actions()).toEqual([true, true, true]);
    load(WORKFLOWS());
    await loading;
    expect(actions()).toEqual([false, true, true]);

    client.workflows.mockRejectedValue(new ApiError(0, 'runtime_unreachable', 'The runtime is not reachable', null));
    await renderWorkflowsPage(root, { client: typed, route: null, header: head });
    expect(root.textContent).toContain('The runtime is not reachable');
    expect(actions()).toEqual([true, true, true]);
    // Nothing is left behind that a change elsewhere would load again.
    notifyWorkflowChanged();
    await tick();
    expect(client.workflows).toHaveBeenCalledTimes(2);
  });

  it('loads the list again after Discard', async () => {
    const { client, typed } = stub();
    const { root, head } = await open(typed);
    rename(root, 'Mine');
    // Meanwhile another tab gave Small task a fourth step.
    const later = WORKFLOWS();
    later[1]!.steps = [{ type: 'implementation_plan' }, ...later[1]!.steps];
    client.workflows.mockResolvedValue(later);
    head.discard.click();
    await tick();
    await tick();
    expect(client.workflow).toHaveBeenCalledWith('task');
    expect(tabs(root)[0]!.textContent).not.toContain('Mine');
    expect(tabs(root)[1]!.textContent).toContain('4 steps');
  });

  it('sets a step up in the inspector: its card, the unsaved marker and the check follow', async () => {
    const { client, typed } = stub();
    const { root, head } = await open(typed);
    vi.useFakeTimers();
    named(root, 'implementation').click();
    const panel = root.querySelector<HTMLElement>('.wf-panel')!;
    expect(panel.querySelector('.wf-panel__head h2')!.textContent).toBe('Implementation');
    const gate = panel.querySelector<HTMLInputElement>('input[name="gate"]')!;
    gate.checked = true;
    gate.dispatchEvent(new Event('change', { bubbles: true }));
    expect(card(root, 'implementation').textContent).toContain('Waits for your approval');
    expect(named(root, 'implementation').getAttribute('aria-label')).toBe('Step 4 of 6, Implementation, approval gate on');
    expect(head.dirty.hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    expect(client.checkWorkflow).toHaveBeenLastCalledWith('task', expect.objectContaining({
      steps: expect.arrayContaining([{ type: 'implementation', tdd: true, gate: true }]),
    }));

    // The check's problems for this step show at the top of its settings; the fields stay as they are.
    const field = panel.querySelector<HTMLTextAreaElement>('textarea[name="instructions"]')!;
    client.checkWorkflow.mockResolvedValue({ problems: [{ code: 'out_of_range', stepType: 'implementation', message: 'The instructions of Implementation are too long.' }], warnings: [] });
    field.focus();
    field.value = 'Keep it small.';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(400);
    expect(panel.querySelector('[role="alert"]')!.textContent).toBe('The instructions of Implementation are too long.');
    expect(panel.querySelector('textarea[name="instructions"]')).toBe(field);
    expect(document.activeElement).toBe(field);
  });

  it('offers the models each provider has for the exact model, and the built-in list until they arrive', async () => {
    let answer!: (list: ProviderModels) => void;
    const providerModels = vi.fn((provider: string) => (provider === 'claude-code'
      ? new Promise<ProviderModels>((resolve) => {
        answer = resolve;
      })
      : Promise.reject(new ApiError(0, 'runtime_unreachable', 'The runtime is not reachable', null))));
    const withLead = WORKFLOWS();
    withLead[0]!.steps[3] = { type: 'implementation', tdd: true, lead: 'leo', level: 'strong' };
    const { client, typed } = stub({ workflows: vi.fn(async () => withLead), providerModels });
    const { root } = await open(typed);
    expect(providerModels.mock.calls.map(([provider]) => provider)).toEqual(['claude-code', 'codex', 'antigravity']);
    named(root, 'implementation').click();
    const offered = () => [...root.querySelectorAll<HTMLOptionElement>('.wf-panel select[name="model"] option')].map((o) => o.value);
    expect(offered()).toEqual(['opus', 'haiku', 'sonnet', 'fable']);

    answer({ provider: 'claude-code', models: ['claude-fable-5-1', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5'], source: 'fallback', checkedAt: '2026-10-19T00:00:00.000Z' });
    await tick();
    expect(offered()).toEqual(['opus', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5']);
    vi.useFakeTimers();
    const select = root.querySelector<HTMLSelectElement>('.wf-panel select[name="model"]')!;
    select.value = 'claude-opus-5-5';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(400);
    expect(client.checkWorkflow).toHaveBeenLastCalledWith('task', expect.objectContaining({
      steps: expect.arrayContaining([{ type: 'implementation', tdd: true, lead: 'leo', level: 'strong', model: 'claude-opus-5-5' }]),
    }));
    // Each visit of the page loads the lists again.
    providerModels.mockClear();
    await renderWorkflowsPage(root, { client: typed, route: null, header: header() });
    expect(providerModels).toHaveBeenCalledTimes(3);
  });

  it('removes a step from the inspector', async () => {
    const { typed } = stub();
    const { root } = await open(typed);
    named(root, 'implementation_plan').click();
    root.querySelector<HTMLButtonElement>('.wf-panel .wf-insp__remove')!.click();
    expect(card(root, 'implementation_plan')).toBeNull();
    // The toast offers Undo (test/workflowsLibrary.test.ts).
    expect(root.querySelector('.wf-toast .wf-toast__text')!.textContent).toBe('Removed Implementation plan');
    expect(root.querySelector('.wf-toast button')!.textContent).toBe('Undo');
    expect(tabs(root)[0]!.textContent).toContain('5 steps');
    expect(document.activeElement).toBe(named(root, 'implementation'));
    expect(root.querySelector('.wf-panel')!.textContent).toContain('Select a step');
  });

  it('shows the model levels a save on the System page set, also over unsaved changes', async () => {
    const withLevel = WORKFLOWS();
    withLevel[0]!.steps[3] = { type: 'implementation', tdd: true, level: 'strong' };
    const { client, typed } = stub({ workflows: vi.fn(async () => structuredClone(withLevel)) });
    const { root } = await open(typed);
    named(root, 'implementation').click();
    const strong = () => [...root.querySelectorAll('.wf-panel .wf-insp__map-row')].map((row) => row.textContent);
    expect(strong()).toEqual(['Claude Codeopus', 'Codex CLIgpt-6-sol', 'Antigravitygemini-4-argon-high']);

    rename(root, 'Mine');
    named(root, 'implementation').click();
    client.modelLevels.mockResolvedValue({
      'claude-code': { light: 'haiku', balanced: 'sonnet', strong: 'fable' },
      codex: { light: 'gpt-5.6-luna', balanced: 'gpt-5.6-terra', strong: 'gpt-6-sol' },
      antigravity: { light: 'gemini-3.8-flash-low', balanced: 'gemini-3.8-flash-high', strong: 'gemini-4-argon-high' },
    });
    client.workflows.mockClear();
    // The System page's save says so in the event; the draft stays as it is.
    notifyWorkflowChanged({ modelLevels: true });
    await tick();
    await tick();
    expect(strong()).toEqual(['Claude Codefable', 'Codex CLIgpt-6-sol', 'Antigravitygemini-4-argon-high']);
    expect(client.workflows).not.toHaveBeenCalled();
    expect(tabs(root)[0]!.textContent).toContain('Mine');
  });

  it('reloads on a change elsewhere only while nothing is unsaved', async () => {
    const { client, typed } = stub();
    const { root } = await open(typed);
    client.workflows.mockClear();
    notifyWorkflowChanged();
    await tick();
    await tick();
    expect(client.workflows).toHaveBeenCalledTimes(1);

    rename(root, 'Mine');
    notifyWorkflowChanged();
    await tick();
    expect(client.workflows).toHaveBeenCalledTimes(1);
    expect(tabs(root)[0]!.textContent).toContain('Mine');
  });
});


describe('Dynamic project settings',()=>{
  it('opens the first Dynamic card as project settings without exposing prompt or reviewer controls',async()=>{
    const list=[...WORKFLOWS(),builtIn('dynamic','Dynamic',[],['dynamic','testing'])];
    const {typed}=stub({workflows:vi.fn(async()=>list),dynamicWorkflow:vi.fn(async()=>({settings:{ownRules:'',maxRoundsPerQuestion:2,consultsByWeight:{light:1,normal:3,heavy:5},reserveShare:0.2},revision:0,bounds:{ownRules:{maxLength:16000},maxRoundsPerQuestion:{min:1,max:3},consultsByWeight:{min:0,max:10},reserveShare:{min:0,max:0.5}},activeContracts:[]}))});
    const root=document.createElement('div');document.body.append(root);
    await renderWorkflowsPage(root,{client:typed,route:null,projectId:'p1',header:header()} as never);await tick();
    expect(tabs(root)[0]?.dataset.key).toBe('dynamic');
    expect(root.querySelector('textarea[name="ownRules"]')).not.toBeNull();
    expect(root.querySelector('textarea[name="goal"]')).toBeNull();
    expect(root.querySelector('input[name="reviewerCount"]')).toBeNull();
  });
});


function dynamicState(rules='',revision=0) { return {settings:{ownRules:rules,maxRoundsPerQuestion:2,consultsByWeight:{light:1,normal:3,heavy:5},reserveShare:0.2},revision,bounds:{ownRules:{maxLength:16000},maxRoundsPerQuestion:{min:1,max:3},consultsByWeight:{min:0,max:10},reserveShare:{min:0,max:0.5}},activeContracts:[]}; }
async function dynamicPage(client:OrqestriaClient,projectId:string,root=document.createElement('div')){
  document.body.append(root);const head=header();
  await renderWorkflowsPage(root,{client,projectId,route:'dynamic',header:head});await tick();return {root,head};
}
const editRules=(root:HTMLElement,value:string)=>{const input=root.querySelector<HTMLTextAreaElement>('textarea[name="ownRules"]')!;input.value=value;input.dispatchEvent(new Event('input',{bubbles:true}));};
describe('Dynamic settings draft ownership',()=>{
  it('saves from the bottom actions and keeps both save buttons in sync while editing and saving',async()=>{
    let finishSave!:(value:ReturnType<typeof dynamicState>)=>void;
    const updateDynamicWorkflow=vi.fn(()=>new Promise<ReturnType<typeof dynamicState>>(resolve=>{finishSave=resolve;}));
    const {typed}=stub({workflows:vi.fn(async()=>[builtIn('dynamic','Dynamic',[],['dynamic','testing'])]),dynamicWorkflow:vi.fn(async()=>dynamicState('Original',7)),updateDynamicWorkflow});
    const {root,head}=await dynamicPage(typed,'p1');
    const bottomSave=()=>[...root.querySelectorAll<HTMLButtonElement>('.dynamic-actions button')].find(button=>button.textContent==='Save workflow');
    expect(bottomSave()).toBeDefined();expect(bottomSave()!.disabled).toBe(true);expect(head.save.disabled).toBe(true);
    editRules(root,'Updated');expect(bottomSave()!.disabled).toBe(false);expect(head.save.disabled).toBe(false);
    editRules(root,'Original');expect(bottomSave()!.disabled).toBe(true);expect(head.save.disabled).toBe(true);
    const rounds=root.querySelector<HTMLInputElement>('input[name="maxRoundsPerQuestion"]')!;
    rounds.value='3';rounds.dispatchEvent(new Event('input',{bubbles:true}));
    expect(bottomSave()!.disabled).toBe(false);expect(head.save.disabled).toBe(false);
    bottomSave()!.click();expect(bottomSave()!.disabled).toBe(true);expect(head.save.disabled).toBe(true);
    bottomSave()!.click();head.save.click();expect(updateDynamicWorkflow).toHaveBeenCalledTimes(1);
    expect(updateDynamicWorkflow).toHaveBeenCalledWith('p1',expect.objectContaining({expectedRevision:7,patch:expect.objectContaining({ownRules:'Original',maxRoundsPerQuestion:3})}));
    const saved=dynamicState('Original',8);saved.settings.maxRoundsPerQuestion=3;finishSave(saved);await tick();
    expect(bottomSave()!.disabled).toBe(true);expect(head.save.disabled).toBe(true);expect(head.dirty.hidden).toBe(true);
    expect(root.querySelector('[role="status"]')?.textContent).toBeTruthy();
  });
  it('keeps separate unsaved drafts when switching projects and saves only the visible project revision',async()=>{
    const stored={p1:dynamicState('One',1),p2:dynamicState('Two',4)};
    const {typed,client}=stub({workflows:vi.fn(async()=>[builtIn('dynamic','Dynamic',[],['dynamic','testing'])]),dynamicWorkflow:vi.fn(async(id:keyof typeof stored)=>structuredClone(stored[id])),updateDynamicWorkflow:vi.fn(async(id:keyof typeof stored,input:{patch:object})=>({...stored[id],settings:{...stored[id].settings,...input.patch},revision:stored[id].revision+1,effectiveFor:'future_tasks'}))});
    const first=await dynamicPage(typed,'p1');editRules(first.root,'One draft');
    const second=await dynamicPage(typed,'p2',first.root);expect(second.root.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('Two');
    editRules(second.root,'Two draft');second.head.save.click();await tick();
    expect(typed.updateDynamicWorkflow).toHaveBeenCalledWith('p2',expect.objectContaining({expectedRevision:4,patch:expect.objectContaining({ownRules:'Two draft'})}));
    const again=await dynamicPage(typed,'p1',first.root);expect(again.root.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('One draft');
    expect(again.head.save.disabled).toBe(false);expect(client.saveWorkflow).not.toHaveBeenCalled();
  });
  it('uses dedicated reset with the loaded revision and shows conflicts without discarding a draft',async()=>{
    const {typed,client}=stub({workflows:vi.fn(async()=>[builtIn('dynamic','Dynamic',[],['dynamic','testing'])]),dynamicWorkflow:vi.fn(async()=>dynamicState('Keep me',7)),updateDynamicWorkflow:vi.fn(async()=>{throw new ApiError(409,'version_conflict','Dynamic settings changed',{});}),resetDynamicWorkflow:vi.fn(async()=>({...dynamicState('',8),effectiveFor:'future_tasks'}))});
    const {root,head}=await dynamicPage(typed,'p1');editRules(root,'Unsent draft');[...root.querySelectorAll<HTMLButtonElement>('.dynamic-actions button')].find(button=>button.textContent==='Save workflow')!.click();await tick();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Dynamic settings changed');expect(root.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('Unsent draft');
    [...root.querySelectorAll<HTMLButtonElement>('button')].find(b=>b.textContent==='Reset to the built-in')!.click();await tick();
    expect(typed.resetDynamicWorkflow).toHaveBeenCalledWith('p1',expect.objectContaining({expectedRevision:7}));expect(client.resetWorkflow).not.toHaveBeenCalled();
    expect(root.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('');expect(head.save.disabled).toBe(true);
  });
});


describe('Dynamic limit explanations',()=>{
  async function openLimits(){
    const {typed}=stub({workflows:vi.fn(async()=>[builtIn('dynamic','Dynamic',[],['dynamic','testing'])]),dynamicWorkflow:vi.fn(async()=>dynamicState()),updateDynamicWorkflow:vi.fn()});
    return {...await dynamicPage(typed,'p1'),client:typed};
  }
  it('describes every limit beside its label and gives a concrete reserve example',async()=>{
    const {root}=await openLimits();
    const inputs=[...root.querySelectorAll<HTMLInputElement>('.dynamic-limits input')];
    const buttons=[...root.querySelectorAll<HTMLButtonElement>('.dynamic-limits button')];
    expect(buttons).toHaveLength(5);
    for(const input of inputs){
      const id=input.getAttribute('aria-describedby');expect(id).toBeTruthy();
      const tip=document.getElementById(id!)!;expect(tip.getAttribute('role')).toBe('tooltip');expect(tip.hidden).toBe(true);
      const help=buttons.find(button=>button.getAttribute('aria-describedby')===id)!;
      expect(help.getAttribute('aria-label')).toContain(input.getAttribute('aria-label'));
      expect(help.type).toBe('button');expect(help.closest('label')).toBeNull();
      expect(input.labels?.length).toBe(1);
    }
    const reserve=root.querySelector<HTMLInputElement>('input[name="reserveShare"]')!;
    const text=document.getElementById(reserve.getAttribute('aria-describedby')!)!.textContent!;
    expect(text).toContain('10 planned tasks');expect(text).toContain('20%');expect(text).toContain('2 extra tasks');
    expect(text).toContain('even at 0%');expect(text).toContain('original execution budget');
  });
  it('opens on hover, focus and click, closes with Escape or focus leaving, and never saves a draft',async()=>{
    const {root,head,client}=await openLimits();
    editRules(root,'Keep this unsaved draft');
    const help=root.querySelector<HTMLButtonElement>('[data-limit-help="reserveShare"]');expect(help).not.toBeNull();
    const tip=document.getElementById(help!.getAttribute('aria-describedby')!)!;
    const wrap=help!.parentElement!;
    wrap.dispatchEvent(new Event('pointerenter'));expect(tip.hidden).toBe(false);
    wrap.dispatchEvent(new Event('pointerleave'));expect(tip.hidden).toBe(true);
    help!.focus();expect(tip.hidden).toBe(false);
    wrap.dispatchEvent(new Event('pointerleave'));expect(tip.hidden).toBe(false);
    help!.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));expect(tip.hidden).toBe(true);expect(document.activeElement).toBe(help);
    help!.click();expect(tip.hidden).toBe(false);expect(help!.getAttribute('aria-expanded')).toBe('true');
    help!.click();expect(tip.hidden).toBe(true);
    help!.click();root.querySelector<HTMLInputElement>('input[name="reserveShare"]')!.focus();expect(tip.hidden).toBe(true);
    expect(root.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('Keep this unsaved draft');expect(head.save.disabled).toBe(false);
    expect(client.updateDynamicWorkflow).not.toHaveBeenCalled();
  });
  it('shows only one explanation at a time',async()=>{
    const {root}=await openLimits();
    const buttons=[...root.querySelectorAll<HTMLButtonElement>('.dynamic-limits button')];expect(buttons).toHaveLength(5);
    buttons[0]!.click();buttons[1]!.parentElement!.dispatchEvent(new Event('pointerenter'));
    expect([...root.querySelectorAll<HTMLElement>('[role="tooltip"]')].filter(tip=>!tip.hidden)).toHaveLength(1);
    expect(buttons[0]!.getAttribute('aria-expanded')).toBe('false');expect(buttons[1]!.getAttribute('aria-expanded')).toBe('true');
  });
});
