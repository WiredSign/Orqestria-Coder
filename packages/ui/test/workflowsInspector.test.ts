import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODEL_SUGGESTIONS } from '../app/modelPicker';
import { renderInspector, type InspectorOptions, type InspectorPatch } from '../app/workflows/inspector';
import { updateStep } from '../app/workflows/model';
import type { ModelLevels, ServerAgent, SkillInfo, WorkflowInput, WorkflowProblem, WorkflowStep } from '../src/client/api';

const seeded = (types: string[], over: Partial<WorkflowInput> = {}): WorkflowInput => ({
  name: 'Full workflow',
  defaultFor: ['task'],
  steps: types.map((type) => (type === 'implementation' || type === 'fix' ? { type, tdd: true } : { type })),
  automatic: {},
  layout: {},
  ...over,
});
const TASK = () => seeded(['specification', 'design', 'implementation_plan', 'implementation', 'testing', 'documentation']);
const BUG = () => seeded(['diagnosis', 'fix_plan', 'fix', 'regression', 'documentation'], { name: 'Bug fix', defaultFor: ['bug'] });
const with_ = (draft: WorkflowInput, type: string, patch: Partial<WorkflowStep>) => updateStep(draft, type, patch);

const agent = (id: string, name: string, provider: string, over: Partial<ServerAgent> = {}): ServerAgent => ({
  id, name, provider, avatarUrl: null, role: 'Developer', persona: {}, preferredModel: null, fallbackModels: [], active: true, ...over,
});
const AGENTS = [
  agent('leo', 'Leo', 'claude-code', { preferredModel: 'sonnet' }),
  agent('orion', 'Orion', 'claude-code', { role: 'Architect' }),
  agent('maya', 'Maya', 'codex'),
  agent('nova', 'Nova', 'antigravity'),
];
const skill = (id: string, name: string, over: Partial<SkillInfo> = {}): SkillInfo => ({
  id, name, description: `${name} skill`, source: 'manual', origin: 'manual', originPath: null, projectId: null, version: null, contentHash: 'x',
  executable: [], trust: 'trusted', status: 'available', usable: true, reviewedBy: null, reviewedAt: null, updatedAt: '2026-10-19', ...over,
});
const SKILLS = [
  skill('sk-api', 'api-design'),
  skill('sk-risk', 'risky-one', { trust: 'untrusted', usable: false }),
  skill('sk-local', 'shop-only', { projectId: 'p1' }),
  skill('sk-blocked', 'blocked-one', { trust: 'blocked', usable: false }),
  skill('sk-gone', 'gone-one', { status: 'missing', usable: false }),
];
const LEVELS: ModelLevels = {
  'claude-code': { light: 'haiku', balanced: 'sonnet', strong: 'opus' },
  codex: { light: 'gpt-5.6-luna', balanced: 'gpt-5.6-terra', strong: 'gpt-6-sol' },
  antigravity: { light: 'gemini-3.8-flash-low', balanced: 'gemini-3.8-flash-high', strong: 'gemini-4-argon-high' },
};

/**
 * The inspector as the page uses it: every change goes into the draft (a step's through
 * `updateStep`) and the inspector is drawn again from it.
 */
function mount(selected: string, start: WorkflowInput = TASK(), over: { problems?: WorkflowProblem[]; warnings?: WorkflowProblem[]; models?: Record<string, readonly string[]> } = {}) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  let draft = start;
  const patches: InspectorPatch[] = [];
  const onRemove = vi.fn();
  const options = (): InspectorOptions => ({
    draft,
    selected,
    name: draft.name,
    agents: AGENTS,
    skills: SKILLS,
    levels: LEVELS,
    // The page's lists until the CLIs' own arrive.
    models: over.models ?? MODEL_SUGGESTIONS,
    problems: over.problems ?? [],
    warnings: over.warnings ?? [],
    onChange: (patch) => {
      patches.push(patch);
      draft = selected === 'start' ? { ...draft, ...patch } as WorkflowInput : updateStep(draft, selected, patch as Partial<WorkflowStep>);
      render();
    },
    onRemove,
  });
  const render = () => renderInspector(host, options());
  render();
  return {
    host,
    patches,
    onRemove,
    render,
    draft: () => draft,
    step: () => (draft.steps.find((s) => s.type === selected) ?? draft.automatic?.[selected])!,
    select: (next: string) => {
      selected = next;
      render();
    },
  };
}

const headings = (host: HTMLElement) => [...host.querySelectorAll('.wf-insp__heading')].map((el) => el.textContent);
const q = <T extends Element = HTMLElement>(host: HTMLElement, selector: string) => host.querySelector<T>(selector as string) as T;
const radio = (host: HTMLElement, name: string, value: string) => q<HTMLInputElement>(host, `input[name="${name}"][value="${value}"]`);
/** Ticks a checkbox or picks a radio button, as a click does (it takes the keyboard focus too). */
const choose = (input: HTMLInputElement) => {
  input.focus();
  input.checked = !input.checked || input.type === 'radio';
  input.dispatchEvent(new Event('change', { bubbles: true }));
};
const type = (field: HTMLInputElement | HTMLTextAreaElement, text: string) => {
  field.focus();
  field.value = text;
  field.dispatchEvent(new Event('input', { bubbles: true }));
};
const stepper = (host: HTMLElement, name: string) => ({
  value: () => q(host, `[data-stepper="${name}"] output`).textContent,
  more: () => q<HTMLButtonElement>(host, `[data-stepper="${name}"] [data-key="${name}:inc"]`).click(),
  less: () => q<HTMLButtonElement>(host, `[data-stepper="${name}"] [data-key="${name}:dec"]`).click(),
});

afterEach(() => {
  document.body.replaceChildren();
});

describe('the step inspector', () => {
  it('shows the agent step sections in order', () => {
    const { host } = mount('implementation');
    expect(headings(host)).toEqual(['Goal', 'Deliverable', 'Agents', 'Model', 'Instructions', 'Tests', 'Skills', 'Knowledge', 'Review rubric', 'Approval', 'Advanced']);
    expect(q(host, '.wf-panel__head h2').textContent).toBe('Implementation');
    expect(q(host, '.wf-panel__kind').textContent).toBe('Code change · step 4 of 6');
    // Only Implementation and Fix test first.
    const docs = mount('documentation');
    expect(headings(docs.host)).toEqual(['Goal', 'Deliverable', 'Agents', 'Model', 'Instructions', 'Skills', 'Knowledge', 'Review rubric', 'Approval', 'Advanced']);
    expect(q(host, '.wf-insp__remove').textContent).toBe('Remove step');
  });

  it('shows the check step sections', () => {
    const { host } = mount('testing');
    // A check step runs a command, not an agent: it has no goal to write.
    expect(headings(host)).toEqual(['How it tests', 'Approval', 'Advanced']);
    expect(host.querySelector('textarea[name="goal"]')).toBeNull();
    expect(headings(mount('regression', BUG()).host)).toEqual(['How it tests', 'Approval', 'Advanced']);
    expect(q(host, '.wf-panel__kind').textContent).toBe('Check · step 5 of 6');
  });

  it('lists the selected step’s problems at the top', () => {
    const problem = { code: 'lead_unavailable', stepType: 'design', message: 'The lead of Design is not active.' };
    const { host } = mount('design', TASK(), { problems: [problem] });
    const box = q(host, '[role="alert"]');
    expect(box.textContent).toBe('The lead of Design is not active.');
    expect(box.hidden).toBe(false);
    expect(box.previousElementSibling!.classList.contains('wf-panel__head')).toBe(true);
    expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(q(mount('specification').host, '[role="alert"]').hidden).toBe(true);
  });

  it('disables reviewers on the lead’s provider', () => {
    const { host } = mount('implementation', with_(TASK(), 'implementation', { lead: 'leo' }));
    const row = (id: string) => q<HTMLInputElement>(host, `#wf-insp-reviewers input[value="${id}"]`);
    expect(row('orion').disabled).toBe(true);
    expect(row('orion').closest('label')!.title).toBe('Uses Claude Code, like the lead');
    expect(row('maya').disabled).toBe(false);
    // The lead never reviews its own step.
    expect(row('leo').closest('label')!.hidden).toBe(true);
  });

  it('picks a lead: the reviewers on its provider leave, and Auto lets the rules pick again', () => {
    const { host, step, patches } = mount('implementation', with_(TASK(), 'implementation', { reviewerIds: ['orion', 'maya'], model: 'opus' }));
    expect(radio(host, 'wf-insp-lead-mode', 'auto').checked).toBe(true);
    expect(q(host, '#wf-insp-lead')).toBeNull();
    choose(radio(host, 'wf-insp-lead-mode', 'pick'));
    // Choosing "Pick an agent" changes nothing yet; it opens the list.
    expect(patches).toEqual([]);
    expect(q(host, '#wf-insp-lead').hidden).toBe(false);
    choose(q<HTMLInputElement>(host, '#wf-insp-lead input[value="leo"]'));
    expect(step()).toEqual({ type: 'implementation', tdd: true, lead: 'leo', reviewerIds: ['maya'] });
    expect(q(host, '[role="status"]').textContent).toBe('Leo now leads Implementation. Orion left the reviewers: same provider as Leo');
    expect(q(host, '#wf-insp-lead').hidden).toBe(true);

    choose(radio(host, 'wf-insp-lead-mode', 'auto'));
    expect(step().lead).toBeNull();
    expect(q(host, '#wf-insp-lead')).toBeNull();
  });

  it('counts reviewers from 1 to 3, never fewer than the chosen ones', () => {
    const { host, step } = mount('design');
    const count = stepper(host, 'reviewers');
    expect(count.value()).toBe('2');
    count.less();
    expect(count.value()).toBe('1');
    count.less();
    expect(count.value()).toBe('1');
    count.more();
    count.more();
    count.more();
    expect(count.value()).toBe('3');
    expect(step().reviewerCount).toBe(3);
    // Picking more reviewers than the count raises it; the count cannot drop below them.
    const chosen = mount('design', with_(TASK(), 'design', { reviewerCount: 1 }));
    choose(q<HTMLInputElement>(chosen.host, '#wf-insp-reviewers input[value="maya"]'));
    choose(q<HTMLInputElement>(chosen.host, '#wf-insp-reviewers input[value="nova"]'));
    expect(chosen.step()).toMatchObject({ reviewerIds: ['maya', 'nova'], reviewerCount: 2 });
    stepper(chosen.host, 'reviewers').less();
    expect(stepper(chosen.host, 'reviewers').value()).toBe('2');
  });

  it('offers the exact model only for a chosen lead and a level', () => {
    const auto = mount('implementation');
    expect(radio(auto.host, 'wf-insp-level', 'default').checked).toBe(true);
    expect(q(auto.host, 'select[name="model"]')).toBeNull();
    choose(radio(auto.host, 'wf-insp-level', 'strong'));
    expect(auto.step().level).toBe('strong');
    // An Auto lead can land on any provider: the level is shown for each.
    expect([...auto.host.querySelectorAll('.wf-insp__map-row')].map((r) => r.textContent)).toEqual(['Claude Codeopus', 'Codex CLIgpt-6-sol', 'Antigravitygemini-4-argon-high']);
    expect(q(auto.host, 'select[name="model"]')).toBeNull();

    const led = mount('implementation', with_(TASK(), 'implementation', { lead: 'leo', reviewerIds: ['maya'] }));
    expect(q(led.host, 'select[name="model"]')).toBeNull();
    expect([...led.host.querySelectorAll('.wf-insp__map-row')].map((r) => r.textContent)).toEqual(['Leo leads with sonnet', "Maya reviews with its CLI's default model"]);
    choose(radio(led.host, 'wf-insp-level', 'strong'));
    const select = q<HTMLSelectElement>(led.host, 'select[name="model"]');
    expect(select.value).toBe('opus');
    expect(q(led.host, `label[for="${select.id}"]`).textContent).toBe('Exact model for Leo');
    expect([...led.host.querySelectorAll('.wf-insp__map-row')].map((r) => r.textContent)).toEqual(['Leo leads with opus', 'Maya reviews with gpt-6-sol']);
    select.value = 'haiku';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(led.step().model).toBe('haiku');
    // The level's own model again means "follow the level".
    const again = q<HTMLSelectElement>(led.host, 'select[name="model"]');
    again.value = 'opus';
    again.dispatchEvent(new Event('change', { bubbles: true }));
    expect(led.step().model).toBeNull();
  });

  it('offers the lead’s provider’s own models for the exact model', () => {
    const claude = ['claude-fable-5-1', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5'];
    const { host, step } = mount('implementation', with_(TASK(), 'implementation', { lead: 'leo', level: 'strong' }), { models: { ...MODEL_SUGGESTIONS, 'claude-code': claude } });
    const select = q<HTMLSelectElement>(host, 'select[name="model"]');
    expect([...select.options].map((o) => o.value)).toEqual(['opus', ...claude]);
    expect(select.value).toBe('opus');
    select.value = 'claude-opus-5-5';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(step().model).toBe('claude-opus-5-5');
    expect(q<HTMLSelectElement>(host, 'select[name="model"]').value).toBe('claude-opus-5-5');
  });

  it('types instructions without drawing the field again', () => {
    const { host, step } = mount('implementation');
    const field = q<HTMLTextAreaElement>(host, 'textarea[name="instructions"]');
    expect(field.maxLength).toBe(4000);
    type(field, 'Keep the public API unchanged.');
    expect(step().instructions).toBe('Keep the public API unchanged.');
    expect(q(host, 'textarea[name="instructions"]')).toBe(field);
    expect(document.activeElement).toBe(field);
    expect(q(host, '[data-counter="instructions"]').textContent).toBe('30 / 4,000');
    type(field, '');
    expect(step().instructions).toBeUndefined();
    // The step type's own goal shows while the field is empty.
    const goal = q<HTMLTextAreaElement>(host, 'textarea[name="goal"]');
    expect(goal.value).toBe('');
    expect(goal.placeholder).toBe('Make the change in the working directory, with tests.');
  });

  it('turns Test first on and off', () => {
    const { host, step } = mount('implementation');
    const tdd = q<HTMLInputElement>(host, 'input[name="tdd"]');
    expect(tdd.checked).toBe(true);
    expect(tdd.getAttribute('role')).toBe('switch');
    choose(tdd);
    expect(step().tdd).toBe(false);
    expect(document.activeElement).toBe(q(host, 'input[name="tdd"]'));
  });

  it('offers the usable global skills and the knowledge to read, and says what the step saves', () => {
    const { host, step } = mount('specification');
    const offered = [...host.querySelectorAll<HTMLInputElement>('#wf-insp-skills input[type="checkbox"]')];
    expect(offered.map((input) => input.value)).toEqual(['sk-api', 'sk-risk']);
    expect(offered[1]!.disabled).toBe(true);
    expect(offered[1]!.closest('label')!.textContent).toContain('Not trusted yet');
    q<HTMLButtonElement>(host, '[aria-controls="wf-insp-skills"]').click();
    choose(offered[0]!);
    expect(step().skillIds).toEqual(['sk-api']);
    // The list stays open for the next pick, with the keyboard where it was.
    expect(q(host, '#wf-insp-skills').hidden).toBe(false);
    expect(document.activeElement).toBe(q(host, '#wf-insp-skills input[value="sk-api"]'));

    const sources = [...host.querySelectorAll<HTMLInputElement>('#wf-insp-reads input[type="checkbox"]')];
    expect(sources.map((input) => input.closest('label')!.querySelector('.skill-picker-agent__name')!.textContent)).toEqual([
      'Specifications', 'Architecture and ADRs', 'Implementation plans', 'Implementation notes', 'Bug diagnoses', 'Plans', 'Spike decisions',
    ]);
    choose(sources[1]!);
    expect(step().reads).toEqual(['architecture']);
    expect(q(host, '[data-info="saves"]').textContent).toContain('Saves its approved result to the Knowledge Base as Specification');
    expect(q(mount('implementation').host, '[data-info="saves"]').textContent).toContain('Saves nothing to the Knowledge Base');
  });

  it('shows the type’s review criteria, and edits, adds and drops them', () => {
    const { host, step } = mount('design');
    const shown = () => [...host.querySelectorAll('.wf-insp__criterion')].map((el) => (el.querySelector('input') as HTMLInputElement | null)?.value ?? el.textContent);
    expect(shown()).toEqual(['Traceable to the approved specification', 'The architecture is covered, and UX and accessibility where the change has a user interface', 'Decisions name the alternatives considered']);
    expect(host.querySelector('input[name="rubric"]')).toBeNull();
    q<HTMLButtonElement>(host, '[data-key="rubric:edit"]').click();
    expect(step().rubric).toEqual(['Traceable to the approved specification', 'The architecture is covered, and UX and accessibility where the change has a user interface', 'Decisions name the alternatives considered']);
    q<HTMLButtonElement>(host, '[data-key="rubric:add"]').click();
    expect(step().rubric).toHaveLength(4);
    expect(document.activeElement).toBe(host.querySelectorAll('input[name="rubric"]')[3]);
    type(host.querySelectorAll<HTMLInputElement>('input[name="rubric"]')[3]!, 'Names the screens it changes');
    q<HTMLButtonElement>(host, '[data-key="rubric:remove:0"]').click();
    expect(step().rubric).toEqual(['The architecture is covered, and UX and accessibility where the change has a user interface', 'Decisions name the alternatives considered', 'Names the screens it changes']);
    q<HTMLButtonElement>(host, '[data-key="rubric:reset"]').click();
    expect(step().rubric).toBeUndefined();
    expect(shown()).toHaveLength(3);
  });

  it('limits fix attempts to 1–5 and starts at the Board setting', () => {
    const { host, step } = mount('testing');
    const fixes = stepper(host, 'fixes');
    expect(fixes.value()).toBe('Board setting');
    fixes.more();
    expect(fixes.value()).toBe('1');
    for (let i = 0; i < 5; i++) fixes.more();
    expect(fixes.value()).toBe('5');
    expect(step().tests).toEqual({ fixAttempts: 5 });
    for (let i = 0; i < 5; i++) fixes.less();
    expect(fixes.value()).toBe('Board setting');
    expect(step().tests).toEqual({ fixAttempts: null });
  });

  it('limits revision rounds to 1–10 and starts at the Board setting', () => {
    const { host, step } = mount('design');
    const rounds = stepper(host, 'rounds');
    expect(rounds.value()).toBe('Board setting');
    rounds.less();
    expect(rounds.value()).toBe('Board setting');
    for (let i = 0; i < 11; i++) rounds.more();
    expect(rounds.value()).toBe('10');
    expect(step().revisionRounds).toBe(10);
  });

  it('sends failing tests back to the latest code step or an earlier one', () => {
    const { host, step } = mount('testing', seeded(['implementation', 'fix', 'testing']));
    const select = q<HTMLSelectElement>(host, 'select[name="onFail"]');
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([['latest', 'Latest code step (Fix)'], ['implementation', 'Implementation'], ['fix', 'Fix']]);
    select.value = 'implementation';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(step().tests).toEqual({ onFail: 'implementation' });
  });

  it('keeps Affected selectable and says which projects run all tests', () => {
    const warnings = [
      { code: 'affected_fallback', stepType: 'regression', message: 'Regression tests runs affected tests only, but Blog has no affected-tests command, so all tests run there.' },
      { code: 'projects_without_tests', stepType: 'regression', message: 'Regression tests passes without running anything for Docs, which has no test command.' },
    ];
    const { host, step } = mount('regression', BUG(), { warnings });
    const affected = radio(host, 'wf-insp-scope', 'affected');
    expect(radio(host, 'wf-insp-scope', 'all').checked).toBe(true);
    expect(affected.disabled).toBe(false);
    choose(affected);
    expect(step().tests).toEqual({ scope: 'affected' });
    expect(q(host, '[data-hint="affected_fallback"]').textContent).toBe(warnings[0]!.message);
    expect(q(host, '[data-hint="projects_without_tests"]').textContent).toBe(warnings[1]!.message);
  });

  it('keeps Advanced open while a value changes', () => {
    const { host, step } = mount('design');
    const advanced = () => q<HTMLDetailsElement>(host, 'details[data-section="advanced"]');
    expect(advanced().open).toBe(false);
    advanced().open = true;
    choose(radio(host, 'wf-insp-board', 'validating'));
    expect(step().boardState).toBe('validating');
    expect(advanced().open).toBe(true);
    stepper(host, 'rounds').more();
    expect(advanced().open).toBe(true);
    expect(q(host, 'details[data-section="advanced"] summary').textContent).toContain('1 revision round');
    advanced().open = false;
    choose(q<HTMLInputElement>(host, 'input[name="gate"]'));
    expect(advanced().open).toBe(false);
  });

  it('keeps the scroll position while the same step stays selected', () => {
    const view = mount('design');
    view.host.scrollTop = 150;
    choose(q<HTMLInputElement>(view.host, 'input[name="gate"]'));
    expect(view.step().gate).toBe(true);
    expect(view.host.scrollTop).toBe(150);
    view.select('implementation');
    expect(view.host.scrollTop).toBe(0);
  });

  it('names the workflow, its default work types and its budget on Start', () => {
    const { host, draft, patches } = mount('start');
    expect(headings(host)).toEqual(['Name', 'Default for', 'Worktree', 'Advanced']);
    const name = q<HTMLInputElement>(host, 'input[name="name"]');
    expect(name.value).toBe('Full workflow');
    type(name, 'Full workflow for the shop');
    expect(draft().name).toBe('Full workflow for the shop');
    expect(q(host, 'input[name="name"]')).toBe(name);

    const types = [...host.querySelectorAll<HTMLInputElement>('input[name="defaultFor"]')];
    expect(types.map((input) => [input.value, input.checked])).toEqual([['task', true], ['subtask', false], ['bug', false], ['spike', false], ['epic', false]]);
    choose(types[2]!);
    expect(draft().defaultFor).toEqual(['task', 'bug']);

    const budget = stepper(host, 'budget');
    expect(budget.value()).toBe('40');
    budget.more();
    expect(draft().budget).toBe(45);
    for (let i = 0; i < 40; i++) budget.more();
    expect(budget.value()).toBe('200');
    for (let i = 0; i < 40; i++) budget.less();
    expect(budget.value()).toBe('10');
    expect(patches.at(-1)).toEqual({ budget: 10 });
    expect(host.querySelector('.wf-insp__remove')).toBeNull();
  });

  it('points the name field at its hint only while the name is blank', () => {
    const { host } = mount('start');
    const name = q<HTMLInputElement>(host, 'input[name="name"]');
    const hint = q(host, '#wf-insp-name-hint');
    expect(hint.textContent).toBe('A workflow needs a name.');
    // A good name: the hidden hint is not announced with the field.
    expect([name.hasAttribute('aria-describedby'), name.getAttribute('aria-invalid'), hint.hidden]).toEqual([false, 'false', true]);
    type(name, '  ');
    expect([name.getAttribute('aria-describedby'), name.getAttribute('aria-invalid'), hint.hidden]).toEqual(['wf-insp-name-hint', 'true', false]);
    type(name, 'Shop');
    expect([name.hasAttribute('aria-describedby'), name.getAttribute('aria-invalid'), hint.hidden]).toEqual([false, 'false', true]);
  });

  it('says what happens after the last step on Done', () => {
    const { host } = mount('done');
    expect(headings(host)).toEqual(['When the last step passes']);
    expect(host.textContent).toContain('Done');
    expect(host.querySelector('.wf-insp__remove')).toBeNull();
    expect(mount('done', seeded(['planning'])).host.textContent).toContain('Validating');
  });

  it('notes the automatic steps and does not let them be removed', () => {
    const merge = mount('merge_resolution');
    expect(q(merge.host, '.wf-insp__note').textContent).toMatch(/^Orqestria puts this step in by itself/);
    expect(merge.host.querySelector('.wf-insp__remove')).toBeNull();
    choose(q<HTMLInputElement>(merge.host, 'input[name="gate"]'));
    expect(merge.draft().automatic).toEqual({ merge_resolution: { type: 'merge_resolution', gate: true } });

    const preview = mount('preview');
    expect(headings(preview.host)).toEqual(['Approval', 'Advanced']);
    expect(preview.host.querySelector('.wf-insp__remove')).toBeNull();

    const own = mount('implementation');
    q<HTMLButtonElement>(own.host, '.wf-insp__remove').click();
    expect(own.onRemove).toHaveBeenCalledTimes(1);
  });
});

describe('a knowledge step in the inspector', () => {
  const KNOWLEDGE = () => seeded(['knowledge_review', 'specification', 'implementation', 'knowledge_update']);
  const switchesIn = (host: HTMLElement, section: string) => [...q(host, `[data-section="${section}"]`).querySelectorAll<HTMLInputElement>('input[role="switch"]')];

  it('shows what a Knowledge review reviews and does, and changes it', () => {
    const { host, step } = mount('knowledge_review', KNOWLEDGE());
    expect(headings(host)).toEqual(['Goal', 'Deliverable', 'Agents', 'Model', 'Instructions', 'Skills', 'Knowledge', 'What the review does', 'Review rubric', 'Approval', 'Advanced']);
    expect(q(host, '.wf-panel__kind').textContent).toBe('Knowledge · step 1 of 4');
    expect(q(host, '#wf-insp-reads-label').textContent).toBe('Documents it reviews');
    expect(q(host, '[data-section="knowledge"]').textContent).toContain('All types when none is chosen.');
    expect(q(host, '[data-info="saves"]').textContent).toContain('Writes no document; flags documents that look outdated');
    const switches = switchesIn(host, 'review');
    expect(switches.map((s) => [s.name, s.checked])).toEqual([['handOn', true], ['flagOutdated', true]]);
    for (const s of switches) {
      expect(q(host, `label[for="${s.id}"]`)).not.toBeNull();
      expect(q(host, `#${s.getAttribute('aria-describedby')}`)).not.toBeNull();
    }
    expect(radio(host, 'onContradiction', 'ask').checked).toBe(true);
    expect(q(host, '[data-section="review"] [role="radiogroup"]').getAttribute('aria-labelledby')).toBe('wf-insp-contradiction-label');
    // The choice sits under its label, so long words in other languages have the panel's width.
    expect(q(host, '[data-section="review"] [role="radiogroup"]').closest('.wf-insp__label-row')).toBeNull();
    // Nothing chosen means every type here, not "only what the work item brings".
    expect(q(host, '[data-scope="reads"]').textContent).toContain('All documents');
    choose(switches[1]!);
    expect(step().review).toEqual({ flagOutdated: false });
    choose(radio(host, 'onContradiction', 'note'));
    expect(step().review).toEqual({ flagOutdated: false, onContradiction: 'note' });
    expect(stepper(host, 'reviewers').value()).toBe('1');
    expect(host.textContent).toContain('Read-only');
  });

  it('shows what a Knowledge update may change and does, and changes it', () => {
    const { host, step } = mount('knowledge_update', KNOWLEDGE());
    expect(headings(host)).toEqual(['Goal', 'Deliverable', 'Agents', 'Model', 'Instructions', 'Skills', 'Knowledge', 'What the update does', 'Review rubric', 'Approval', 'Advanced']);
    expect(q(host, '#wf-insp-reads-label').textContent).toBe('Documents it may change');
    expect(q(host, '[data-info="saves"]').textContent).toContain('Changes existing documents once its reviewers approve');
    const switches = switchesIn(host, 'update');
    expect(switches.map((s) => [s.name, s.checked])).toEqual([['rewrite', true], ['revalidate', true], ['propose', false]]);
    choose(switches[2]!);
    expect(step().update).toEqual({ propose: true });
    choose(switchesIn(host, 'update')[0]!);
    expect(step().update).toEqual({ propose: true, rewrite: false });
    expect(stepper(host, 'reviewers').value()).toBe('2');
    expect(host.textContent).toContain('Reads files, changes the Knowledge Base');
  });
});
