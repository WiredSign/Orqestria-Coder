import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrate, openDatabase } from '../src/db.ts';
import type { DomainError } from '../src/errors.ts';
import { migrations } from '../src/migrations.ts';
import { withRequestLocale } from '../src/locale.ts';
import type { Runtime } from '../src/runtime.ts';
import { builtInWorkflow } from '../src/workflow/steps.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

function setup(): Runtime {
  dir = scratchDir();
  const rt = makeRuntime(dir, {}, { defaultsProtocol: 'product' });
  runtimes.push(rt);
  return rt;
}

/** The DomainError a call throws. */
function thrown(fn: () => unknown): DomainError {
  try {
    fn();
  } catch (error) {
    return error as DomainError;
  }
  throw new Error('Expected the call to throw');
}

const legacySmallDescription = 'Focused, well-scoped changes, subtasks or small improvements that go straight to TDD implementation, testing and documentation without separate spec/design steps.';
const legacySmallSteps = [{ type: 'implementation', tdd: true }, { type: 'testing' }, { type: 'documentation' }];
function seedLegacySmall(rt: Runtime): void {
  rt.db.prepare("UPDATE workflows SET description = ?, steps = ?, version = 1 WHERE key = 'small'").run(legacySmallDescription, JSON.stringify(legacySmallSteps));
}

/** The type defaults an install had before Dynamic became the default. */
function seedClassicDefaults(rt: Runtime): void {
  const set = rt.db.prepare('UPDATE workflows SET default_for = ? WHERE key = ?');
  set.run('[]', 'dynamic');
  set.run('["task"]', 'task');
  set.run('["subtask"]', 'small');
  set.run('["bug"]', 'bug');
}

describe('WorkflowStore', () => {
  it.each([legacySmallDescription, ''])('updates the untouched legacy small seed once (description: %s)', (description) => {
    const rt = setup();
    seedLegacySmall(rt);
    seedClassicDefaults(rt);
    rt.db.prepare("UPDATE workflows SET description = ? WHERE key = 'small'").run(description);
    const legacy = rt.workflows.get('small');
    rt.workflows.ensureBuiltIns();
    const upgraded = rt.workflows.get('small');
    expect(upgraded.steps.map((step) => step.type)).toEqual(['implementation', 'testing']);
    // Its subtask default moved to Dynamic in the same start.
    expect(upgraded).toMatchObject({ id: legacy.id, version: 2, defaultFor: [], description: builtInWorkflow('small').description });
    expect(rt.workflows.defaultKeyFor('subtask')).toBe('dynamic');
    expect(upgraded.steps).toEqual(builtInWorkflow('small').steps);
    expect(thrown(() => rt.workflows.save('small', legacy, legacy.version, 'u')).code).toBe('version_conflict');
    rt.workflows.ensureBuiltIns();
    expect(rt.workflows.get('small')).toEqual(upgraded);
  });

  it.each([
    ['version', 2], ['name', 'My small flow'], ['description', 'My instructions'],
    ['steps', JSON.stringify([{ type: 'implementation', tdd: true, gate: true }, { type: 'testing' }, { type: 'documentation' }])],
    ['default_for', '[]'], ['automatic', JSON.stringify({ preview: { type: 'preview', gate: true } })],
    ['layout', JSON.stringify({ implementation: { x: 50, y: 50 } })], ['budget', 12],
  ])('preserves a legacy small workflow with customized %s', (field, value) => {
    const rt = setup();
    seedLegacySmall(rt);
    rt.db.prepare(`UPDATE workflows SET ${field} = ? WHERE key = 'small'`).run(value);
    if (field === 'steps') rt.db.prepare("UPDATE workflows SET description = '' WHERE key = 'small'").run();
    const custom = rt.workflows.get('small');
    rt.workflows.ensureBuiltIns();
    expect(rt.workflows.get('small')).toEqual(custom);
  });
  it('keeps the Dynamic execution and verification shape behind the shared workflow editor',()=>{
    const rt=setup(), original=rt.workflows.get('dynamic');
    expect(()=>rt.workflows.save('dynamic',{...original,steps:[{type:'implementation'},{type:'testing'}]},original.version,'u')).toThrow();
    expect(rt.workflows.get('dynamic')).toEqual(original);
    const copy=rt.workflows.create({fromKey:'dynamic'},'u');
    expect(()=>rt.workflows.save(copy.key,{...copy,steps:[{type:'dynamic'},{type:'implementation'},{type:'testing'}]},copy.version,'u')).toThrow();
    expect(()=>rt.workflows.save('dynamic',{...original,steps:[{type:'dynamic'}]},original.version,'u')).toThrow();
  });
  it('seeds the six built-ins and the model levels once', () => {
    const rt = setup();
    expect(rt.workflows.list().map((w) => w.key)).toEqual(['dynamic', 'task', 'small', 'bug', 'spike', 'epic']);
    rt.workflows.ensureBuiltIns();
    expect(rt.workflows.list()).toHaveLength(6);
    expect(rt.workflows.modelLevels()['claude-code']).toEqual({ light: 'haiku', balanced: 'sonnet', strong: 'opus' });
    expect(rt.workflows.modelLevels().codex).toEqual({ light: 'luna', balanced: 'sol', strong: 'astra' });
    expect(rt.workflows.modelLevels().antigravity).toEqual({ light: 'hydrogen-low', balanced: 'hydrogen-high', strong: 'carbon-high' });

    const small = rt.workflows.get('small');
    expect(small).toMatchObject({ name: 'Small task', builtIn: true, version: 1, archivedAt: null });
    expect(small.defaultFor).toEqual([]);
    expect(small.steps).toEqual(builtInWorkflow('small').steps);
    expect(rt.workflows.defaultKeyFor('epic')).toBe('epic');
  });

  it('seeds Dynamic as the default for tasks, bugs and subtasks', () => {
    const rt = setup();
    for (const type of ['task', 'subtask', 'bug'] as const) expect(rt.workflows.defaultKeyFor(type)).toBe('dynamic');
    expect(rt.workflows.defaultKeyFor('spike')).toBe('spike');
    expect(rt.workflows.defaultKeyFor('epic')).toBe('epic');
    expect(rt.workflows.get('dynamic').defaultFor).toEqual(['task', 'subtask', 'bug']);
    expect(rt.workflows.get('task').defaultFor).toEqual([]);
    expect(rt.workflows.get('bug').defaultFor).toEqual([]);
  });

  it('moves the defaults of untouched classic seeds to Dynamic once', () => {
    const rt = setup();
    seedClassicDefaults(rt);
    const before = rt.workflows.list();
    rt.workflows.ensureBuiltIns();
    expect(rt.workflows.get('dynamic').defaultFor).toEqual(['task', 'subtask', 'bug']);
    expect(rt.workflows.get('task').defaultFor).toEqual([]);
    const after = rt.workflows.list();
    expect(after.map(({ key, version, updatedAt }) => ({ key, version, updatedAt }))).toEqual(before.map(({ key, version, updatedAt }) => ({ key, version, updatedAt })));
    rt.workflows.ensureBuiltIns();
    expect(rt.workflows.list()).toEqual(after);
  });

  it('keeps a type default a person chose', () => {
    const rt = setup();
    seedClassicDefaults(rt);
    const task = rt.workflows.get('task');
    rt.workflows.save('task', { ...task, name: 'Everything' }, task.version, 'u');
    rt.workflows.ensureBuiltIns();
    expect(rt.workflows.defaultKeyFor('task')).toBe('task');
    expect(rt.workflows.defaultKeyFor('bug')).toBe('dynamic');
    expect(rt.workflows.defaultKeyFor('subtask')).toBe('dynamic');
  });

  it('leaves the defaults alone while Dynamic is archived', () => {
    const rt = setup();
    seedClassicDefaults(rt);
    rt.db.prepare("UPDATE workflows SET archived_at = ? WHERE key = 'dynamic'").run(new Date().toISOString());
    rt.workflows.ensureBuiltIns();
    expect(rt.workflows.defaultKeyFor('task')).toBe('task');
    expect(rt.workflows.defaultKeyFor('bug')).toBe('bug');
  });

  it('keeps what a person changed when the built-ins are ensured again', () => {
    const rt = setup();
    const task = rt.workflows.get('task');
    rt.workflows.save('task', { ...task, name: 'Everything' }, task.version, 'u');
    rt.workflows.setModelLevels({ codex: { light: 'gpt-6-luna' } }, 'u');
    rt.workflows.ensureBuiltIns();
    expect(rt.workflows.get('task')).toMatchObject({ name: 'Everything', version: 2 });
    expect(rt.workflows.modelLevels().codex.light).toBe('gpt-6-luna');
  });

  it('copies a workflow with a new key and no defaults', () => {
    const rt = setup();
    const copy = rt.workflows.create({ fromKey: 'bug' }, 'u');
    expect(copy.key).toMatch(/^wf_[0-9a-f]{8}$/);
    expect(copy).toMatchObject({ name: 'Bug fix copy', builtIn: false, defaultFor: [], version: 1, archivedAt: null });
    expect(copy.steps).toEqual(rt.workflows.get('bug').steps);
    expect(rt.workflows.create({ fromKey: 'bug', name: 'Hotfix' }, 'u').name).toBe('Hotfix');
    expect(thrown(() => rt.workflows.create({ fromKey: 'nope' }, 'u')).code).toBe('not_found');
    expect(rt.workflows.list().map((w) => w.key).slice(0, 6)).toEqual(['dynamic', 'task', 'small', 'bug', 'spike', 'epic']);
  });

  it('saves with the version and moves a type default', () => {
    const rt = setup();
    const w = rt.workflows.create({ fromKey: 'small' }, 'u');
    const saved = rt.workflows.save(w.key, { ...w, name: 'Quick', defaultFor: ['subtask'] }, w.version, 'u');
    expect(saved).toMatchObject({ key: w.key, name: 'Quick', version: 2, defaultFor: ['subtask'] });
    expect(rt.workflows.get('dynamic').defaultFor).toEqual(['task', 'bug']);
    expect(rt.workflows.get('dynamic').version).toBe(2);
    expect(rt.workflows.defaultKeyFor('subtask')).toBe(w.key);
    expect(rt.workflows.defaultKeyFor('task')).toBe('dynamic');
  });

  it('refuses a stale version', () => {
    const rt = setup();
    const w = rt.workflows.create({ fromKey: 'small' }, 'u');
    rt.workflows.save(w.key, { ...w, defaultFor: ['subtask'] }, w.version, 'u');
    const error = thrown(() => rt.workflows.save(w.key, { ...w, name: 'Late' }, w.version, 'u'));
    expect(error).toMatchObject({ code: 'version_conflict', message: 'This workflow changed elsewhere; reload it', details: { version: 2 } });
    expect(rt.workflows.get(w.key).name).toBe('Small task copy');
  });

  it('answers a stale save with the version conflict even when the stale draft is invalid', () => {
    const rt = setup();
    const w = rt.workflows.create({ fromKey: 'small' }, 'u');
    // Another tab made this workflow the default for subtask, taking it from `small`. This tab's
    // draft still has no default, which against the new state is a problem of its own (no_default).
    rt.workflows.save(w.key, { ...w, defaultFor: ['subtask'] }, w.version, 'u');
    expect(rt.workflows.check({ ...w, name: 'Late' }, w.key).problems.map((p) => p.code)).toEqual(['no_default']);
    expect(thrown(() => rt.workflows.save(w.key, { ...w, name: 'Late' }, w.version, 'u')).code).toBe('version_conflict');
    // A draft that is broken in itself is stale first, too; with the current version it is a validation_error.
    expect(thrown(() => rt.workflows.save(w.key, { ...w, steps: [] }, w.version, 'u')).code).toBe('version_conflict');
    expect(thrown(() => rt.workflows.save(w.key, { ...w, defaultFor: ['subtask'], steps: [] }, 2, 'u')).code).toBe('validation_error');
    expect(rt.workflows.get(w.key)).toMatchObject({ name: 'Small task copy', version: 2 });
  });

  it('refuses a workflow with problems', () => {
    const rt = setup();
    const task = rt.workflows.get('task');
    const error = thrown(() => rt.workflows.save('task', { ...task, steps: [] }, task.version, 'u'));
    expect(error.code).toBe('validation_error');
    expect((error.details as { problems: Array<{ code: string }> }).problems[0]!.code).toBe('empty');
    expect(rt.workflows.get('task')).toMatchObject({ version: 1, steps: task.steps });
  });

  it('refuses a save that leaves a work type without a default', () => {
    const rt = setup();
    const epic = rt.workflows.get('epic');
    const error = thrown(() => rt.workflows.save('epic', { ...epic, defaultFor: [] }, epic.version, 'u'));
    expect(error.code).toBe('validation_error');
    expect((error.details as { problems: Array<{ code: string }> }).problems.map((p) => p.code)).toContain('no_default');
    expect(rt.workflows.get('epic').defaultFor).toEqual(['epic']);
  });

  it('checks a draft without saving it, ignoring the stored copy of the same workflow', () => {
    const rt = setup();
    const epic = rt.workflows.get('epic');
    expect(rt.workflows.check(epic, 'epic').problems).toEqual([]);
    const draft = { ...epic, defaultFor: [] };
    expect(rt.workflows.check(draft, 'epic').problems.map((p) => p.code)).toEqual(['no_default']);
    expect(rt.workflows.check({ ...draft, steps: [] }, 'epic').problems.map((p) => p.code)).toEqual(['empty', 'no_default']);
    expect(rt.workflows.get('epic')).toEqual(epic);
  });

  it('knows the Claude Code aliases as models, next to its full model names', () => {
    const rt = setup();
    const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 't');
    const small = rt.workflows.get('small');
    const withModel = (model: string) => ({ ...small, steps: small.steps.map((step) => (step.type === 'implementation' ? { ...step, lead: leo.id, level: 'strong' as const, model } : step)) });
    const warned = (model: string) => rt.workflows.check(withModel(model), 'small').warnings.map((w) => w.code).includes('unknown_model');
    // The seeded levels (haiku, sonnet, opus) and the CLI's own aliases are models it takes.
    for (const model of ['fable', 'opus', 'sonnet', 'haiku', 'claude-opus-5-5', 'claude-haiku-4-5']) expect(warned(model), model).toBe(false);
    expect(warned('opus-x')).toBe(true);
  });

  it('names states, providers and work types in its sentences the way a person reads them', async () => {
    const rt = setup();
    const project = await rt.projects.register({ repoPath: await makeRepo(dir!, 'shop') }, 't');
    const message = (fn: () => unknown, locale = 'en') => withRequestLocale(locale, () => thrown(fn).message);

    // A work item's state, as its Board column is called.
    const started = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Started' }, 't');
    rt.db.prepare("UPDATE work_items SET state = 'waiting_approval' WHERE id = ?").run(started.id);
    const move = () => rt.workItems.update(started.id, { template: 'small' }, 'u');
    expect(message(move)).toBe('The workflow can only be changed before the work starts (current state: Waiting for approval)');
    expect(message(move, 'hu')).toBe('A munkafolyamat csak a munka indulása előtt módosítható (jelenlegi állapot: Jóváhagyásra vár)');
    expect(message(move, 'de')).toBe('Der Ablauf kann nur geändert werden, bevor die Arbeit beginnt (aktueller Status: Wartet auf Freigabe)');

    // A provider by its product name, not its id.
    const blank = () => rt.workflows.setModelLevels({ codex: { strong: ' ' } }, 'u');
    expect(message(blank)).toBe('The strong model for Codex CLI must be a model name');
    expect(message(blank, 'hu')).toBe('Adj meg egy modellnevet ehhez: Codex CLI, erős szint');
    const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 't');
    const small = rt.workflows.get('small');
    const unknownModel = { ...small, steps: small.steps.map((step) => (step.type === 'implementation' ? { ...step, lead: leo.id, level: 'strong' as const, model: 'opus-x' } : step)) };
    const warning = (locale: string) => withRequestLocale(locale, () => rt.workflows.check(unknownModel, 'small').warnings.find((w) => w.code === 'unknown_model')!.message);
    expect(warning('en')).toBe("The model opus-x for Implementation is not in the known models of Claude Code. It may still work, and Leo's own model is the fallback if it does not.");
    expect(warning('hu')).toContain('nem szerepel az ismert modellek között itt: Claude Code.');
    expect(warning('de')).toContain('nicht unter den bekannten Modellen von Claude Code.');

    // Hungarian points at one work type in the singular and at several in the plural.
    const custom = rt.workflows.create({ fromKey: 'small' }, 'u');
    const one = rt.workflows.save(custom.key, { ...custom, defaultFor: ['subtask'] }, custom.version, 'u');
    expect(message(() => rt.workflows.archive(one.key, 'u'), 'hu')).toBe('Ez a munkafolyamat az alapértelmezett ehhez a munkatípushoz: Részfeladat; előbb tegyél meg egy másik munkafolyamatot alapértelmezettnek');
    const two = rt.workflows.save(custom.key, { ...one, defaultFor: ['subtask', 'bug'] }, one.version, 'u');
    expect(message(() => rt.workflows.archive(two.key, 'u'), 'hu')).toBe('Ez a munkafolyamat az alapértelmezett ezekhez a munkatípusokhoz: Részfeladat és Hiba; előbb tegyél meg egy másik munkafolyamatot alapértelmezettnek');
    expect(message(() => rt.workflows.archive(two.key, 'u'))).toBe('This workflow is the default for Subtask and Bug; make another workflow the default first');
  });

  it('checks the skills of a step without building the whole skill catalog', async () => {
    const rt = setup();
    const project = await rt.projects.register({ repoPath: await makeRepo(dir!, 'shop') }, 't');
    const trusted = rt.skills.create({ name: 'api-design', description: 'APIs', body: 'Design the API first.' }, 't');
    const untrusted = rt.skills.importSkill({ content: '---\nname: risky\ndescription: Risky\n---\nDo risky things.' }, 't');
    const local = rt.skills.create({ name: 'shop-only', description: 'Shop', body: 'Only for the shop.' }, 't');
    rt.db.prepare('UPDATE skills SET project_id = ? WHERE id = ?').run(project.id, local.id);
    // The same answer as the catalog gives for the global skills: their ids and whether they are usable.
    const fromCatalog = rt.skills.list().filter((skill) => skill.projectId === null).map((skill) => ({ id: skill.id, usable: skill.usable }));
    const sort = (list: Array<{ id: string; usable: boolean }>) => [...list].sort((a, b) => a.id.localeCompare(b.id));
    expect(sort(rt.skills.usableGlobal())).toEqual(sort(fromCatalog));
    expect(sort(rt.skills.usableGlobal())).toEqual(sort([{ id: trusted.id, usable: true }, { id: untrusted.id, usable: false }]));

    // A check and a save of every edit do not compute the catalog's duplicates.
    const list = vi.spyOn(rt.skills, 'list');
    const small = rt.workflows.get('small');
    const withSkills = { ...small, steps: small.steps.map((step) => (step.type === 'implementation' ? { ...step, skillIds: [trusted.id, untrusted.id, local.id] } : step)) };
    expect(rt.workflows.check(withSkills, 'small').warnings.find((w) => w.code === 'skill_unusable')!.message).toBe('2 skills on Implementation are missing or no longer usable and will be skipped when the step runs.');
    rt.workflows.save('small', withSkills, small.version, 'u');
    expect(list).not.toHaveBeenCalled();
  });

  it('checks against the agents, skills and projects of the system', async () => {
    const rt = setup();
    const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 't');
    const maya = rt.agents.create({ name: 'Maya', role: 'Reviewer', provider: 'codex', active: false }, 't');
    const project = await rt.projects.register({ repoPath: await makeRepo(dir!, 'shop') }, 't');
    const stored = rt.workflows.get('small');
    const small = { ...stored, steps: stored.steps.map((step) => step.type === 'testing' ? { ...step, tests: { scope: 'all' as const } } : step) };
    const withSteps = (settings: Record<string, unknown>) => ({ ...small, steps: small.steps.map((step) => (step.type === 'implementation' ? { ...step, ...settings } : step)) });

    const lead = rt.workflows.check(withSteps({ lead: leo.id, reviewerIds: [maya.id], model: 'no-such-model', skillIds: ['missing'] }), 'small');
    expect(lead.problems).toEqual([]);
    expect(lead.warnings.map((w) => w.code)).toEqual(['unknown_model', 'skill_unusable', 'projects_without_tests']);
    expect(lead.warnings.at(-1)!.message).toContain('shop');
    expect(rt.workflows.check(withSteps({ lead: maya.id }), 'small').problems.map((p) => p.code)).toEqual(['lead_unavailable']);
    expect(rt.workflows.check(withSteps({ lead: 'ghost' }), 'small').problems.map((p) => p.code)).toEqual(['lead_unavailable']);

    rt.projects.update(project.id, { settings: { testCommand: ['npm', 'test'] } }, 't');
    expect(rt.workflows.check(small, 'small').warnings).toEqual([]);
    const affected = { ...small, steps: small.steps.map((step) => (step.type === 'testing' ? { ...step, tests: { scope: 'affected' as const } } : step)) };
    expect(rt.workflows.check(affected, 'small').warnings.map((w) => w.code)).toEqual(['affected_fallback']);
    rt.projects.update(project.id, { settings: { testCommand: ['npm', 'test'], testCommandAffected: ['npm', 'run', 'test:changed'] } }, 't');
    expect(rt.workflows.check(affected, 'small').warnings).toEqual([]);

    // Tests the project's files give count as tests too.
    rt.projects.update(project.id, { settings: {} }, 't');
    expect(rt.workflows.check(small, 'small').warnings.map((w) => w.code)).toEqual(['projects_without_tests']);
    writeFileSync(join(project.repoPath, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));
    expect(rt.workflows.check(small, 'small').warnings).toEqual([]);
  });

  it('keeps the steps, layout and budget a person saves', () => {
    const rt = setup();
    const task = rt.workflows.get('task');
    const steps = task.steps.map((step) => (step.type === 'design' ? { ...step, gate: true, level: 'strong' as const } : step));
    rt.workflows.save('task', { ...task, steps, layout: { design: { x: 64, y: 96 } }, budget: 60, automatic: { preview: { type: 'preview', instructions: 'Check the home page' } } }, task.version, 'u');
    expect(rt.workflows.get('task')).toMatchObject({ steps, layout: { design: { x: 64, y: 96 } }, budget: 60, automatic: { preview: { type: 'preview', instructions: 'Check the home page' } } });
    expect(rt.workflows.gatedTypes('task')).toEqual(['design']);
    expect(rt.workflows.gatedTypes('small')).toEqual([]);
    expect(thrown(() => rt.workflows.gatedTypes('nope')).code).toBe('not_found');
  });

  it('counts the gates of the automatic steps, Merge resolution first and Preview last', async () => {
    const rt = setup();
    const project = await rt.projects.register({ repoPath: await makeRepo(dir!, 'shop') }, 't');
    const stored = rt.workflows.get('small');
    const small = { ...stored, steps: stored.steps.map((step) => step.type === 'testing' ? { ...step, tests: { scope: 'all' as const } } : step) };
    const steps = small.steps.map((step) => (step.type === 'implementation' ? { ...step, gate: true } : step));
    rt.workflows.save('small', { ...small, steps, defaultFor: ['subtask'], automatic: { merge_resolution: { type: 'merge_resolution', gate: true }, preview: { type: 'preview', gate: false } } }, small.version, 'u');
    expect(rt.workflows.gatedTypes('small')).toEqual(['merge_resolution', 'implementation']);
    const current = rt.workflows.get('small');
    rt.workflows.save('small', { ...current, automatic: { ...current.automatic, preview: { type: 'preview', gate: true } } }, current.version, 'u');
    expect(rt.workflows.gatedTypes('small')).toEqual(['merge_resolution', 'implementation', 'preview']);

    // A new work item starts with them, and so does one moved to the workflow.
    expect(rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'New' }, 'u').approvalPhases).toEqual(['merge_resolution', 'implementation', 'preview']);
    const moved = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Moved' }, 'u');
    expect(moved.approvalPhases).toEqual([]);
    expect(rt.workItems.update(moved.id, { template: 'small' }, 'u').approvalPhases).toEqual(['merge_resolution', 'implementation', 'preview']);
  });

  it('resets a built-in and archives only custom ones', () => {
    const rt = setup();
    const task = rt.workflows.get('task');
    rt.workflows.save('task', { ...task, name: 'Mine', steps: task.steps.filter((s) => s.type !== 'design'), budget: 80 }, task.version, 'u');
    const reset = rt.workflows.reset('task', 'u');
    expect(reset).toMatchObject({ name: 'Full workflow', version: 3, budget: null, defaultFor: [] });
    expect(reset.steps).toEqual(builtInWorkflow('task').steps);
    expect(thrown(() => rt.workflows.archive('task', 'u')).code).toBe('conflict');

    const custom = rt.workflows.create({ fromKey: 'small' }, 'u');
    expect(thrown(() => rt.workflows.reset(custom.key, 'u')).code).toBe('conflict');
    const asDefault = rt.workflows.save(custom.key, { ...custom, defaultFor: ['subtask'] }, custom.version, 'u');
    const refused = thrown(() => rt.workflows.archive(asDefault.key, 'u'));
    expect(refused).toMatchObject({ code: 'conflict', message: 'This workflow is the default for Subtask; make another workflow the default first' });
    expect(rt.workflows.get(asDefault.key).archivedAt).toBeNull();

    const spare = rt.workflows.create({ fromKey: 'bug' }, 'u');
    const archived = rt.workflows.archive(spare.key, 'u');
    expect(archived.archivedAt).not.toBeNull();
    expect(archived.version).toBe(2);
    expect(rt.workflows.list().map((w) => w.key)).not.toContain(spare.key);
    expect(rt.workflows.list({ archived: true }).map((w) => w.key)).toContain(spare.key);
    expect(thrown(() => rt.workflows.save(spare.key, { ...archived, name: 'Back' }, archived.version, 'u')).code).toBe('conflict');
  });

  it('resolves archived and unknown keys to the type default', () => {
    const rt = setup();
    const spare = rt.workflows.create({ fromKey: 'bug' }, 'u');
    expect(rt.workflows.resolve(spare.key, 'task')).toMatchObject({ workflow: { key: spare.key }, fellBack: false });
    rt.workflows.archive(spare.key, 'u');
    expect(rt.workflows.resolve(spare.key, 'task')).toMatchObject({ workflow: { key: 'dynamic' }, fellBack: true });
    expect(rt.workflows.resolve('nope', 'bug')).toMatchObject({ workflow: { key: 'dynamic' }, fellBack: true });
    expect(rt.workflows.resolve(null, 'subtask')).toMatchObject({ workflow: { key: 'dynamic' }, fellBack: false });
    expect(rt.workflows.resolve(undefined, 'epic')).toMatchObject({ workflow: { key: 'epic' }, fellBack: false });
  });

  it('emits workflow.changed without a project', () => {
    const rt = setup();
    expect(rt.events.readAfter({ limit: 50 }).filter((e) => e.type === 'workflow.changed')).toEqual([]);
    const w = rt.workflows.create({ fromKey: 'small' }, 'u');
    rt.workflows.save(w.key, { ...w, name: 'Quick' }, w.version, 'u');
    rt.workflows.reset('task', 'u');
    rt.workflows.archive(w.key, 'u');
    const changed = rt.events.readAfter({ limit: 50 }).filter((e) => e.type === 'workflow.changed');
    expect(changed.map((e) => [e.projectId, e.actor, e.payload])).toEqual([
      [null, 'u', { key: w.key, version: 1 }],
      [null, 'u', { key: w.key, version: 2 }],
      [null, 'u', { key: 'task', version: 2 }],
      [null, 'u', { key: w.key, version: 3 }],
    ]);
  });

  it('leaves no event behind when a save is refused', () => {
    const rt = setup();
    const task = rt.workflows.get('task');
    expect(thrown(() => rt.workflows.save('task', { ...task, steps: [] }, task.version, 'u')).code).toBe('validation_error');
    expect(thrown(() => rt.workflows.save('task', task, 99, 'u')).code).toBe('version_conflict');
    expect(rt.events.readAfter({ limit: 50 }).filter((e) => e.type === 'workflow.changed')).toEqual([]);
  });
});

describe('model levels', () => {
  it('moves levels still on the old pinned seeds to families, and keeps a chosen model', () => {
    const db = openDatabase(':memory:', { migrations: migrations.filter((m) => m.id !== '0071_model_levels_follow_latest') });
    const insert = db.prepare("INSERT INTO model_levels (provider, level, model, updated_at) VALUES (?, ?, ?, 'then')");
    for (const [provider, level, model] of [['codex', 'light', 'gpt-5.6-luna'], ['codex', 'balanced', 'gpt-5.6-terra'], ['codex', 'strong', 'gpt-6-astra'],
      ['antigravity', 'light', 'gemini-3.8-flash-low'], ['antigravity', 'balanced', 'gemini-3.8-flash-high'], ['antigravity', 'strong', 'gemini-4-argon-high'],
      ['claude-code', 'strong', 'opus']]) insert.run(provider!, level!, model!);
    expect(migrate(db)).toEqual(['0071_model_levels_follow_latest']);
    expect(db.prepare('SELECT provider, level, model FROM model_levels ORDER BY provider, level').all().map((r) => Object.values(r).join(':'))).toEqual([
      'antigravity:balanced:flash-high', 'antigravity:light:flash-low', 'antigravity:strong:argon-high',
      'claude-code:strong:opus', 'codex:balanced:terra', 'codex:light:luna', 'codex:strong:gpt-6-astra',
    ]);
    db.close();
  });

  it('moves Antigravity levels still on the families its CLI stopped listing to the listed ones, and keeps a chosen model', () => {
    const id = '0086_antigravity_levels_listed_families';
    const levelsAfter = (rows: string[][]) => {
      const db = openDatabase(':memory:', { migrations: migrations.filter((m) => m.id !== id) });
      const insert = db.prepare("INSERT INTO model_levels (provider, level, model, updated_at) VALUES (?, ?, ?, 'then')");
      for (const [provider, level, model] of rows) insert.run(provider!, level!, model!);
      expect(migrate(db)).toEqual([id]);
      const after = db.prepare('SELECT provider, level, model FROM model_levels ORDER BY provider, level').all().map((r) => Object.values(r).join(':'));
      db.close();
      return after;
    };
    expect(levelsAfter([['antigravity', 'light', 'flash-low'], ['antigravity', 'balanced', 'flash-high'], ['antigravity', 'strong', 'argon-high'],
      ['codex', 'light', 'luna'], ['claude-code', 'strong', 'opus']])).toEqual([
      'antigravity:balanced:hydrogen-high', 'antigravity:light:hydrogen-low', 'antigravity:strong:carbon-high', 'claude-code:strong:opus', 'codex:light:luna',
    ]);
    // A level someone set stays, also when it is another level's earlier seed or a pinned version.
    expect(levelsAfter([['antigravity', 'light', 'gemini-3.8-flash-low'], ['antigravity', 'balanced', 'neon-medium'], ['antigravity', 'strong', 'flash-high']])).toEqual([
      'antigravity:balanced:neon-medium', 'antigravity:light:gemini-3.8-flash-low', 'antigravity:strong:flash-high',
    ]);
  });

  it('moves untouched Codex seeds off a family its CLI may not list, and keeps any level someone set', () => {
    const id = '0089_codex_levels_listed_families';
    const codexAfter = (light: string, balanced: string, strong: string) => {
      const db = openDatabase(':memory:', { migrations: migrations.filter((m) => m.id !== id) });
      const insert = db.prepare("INSERT INTO model_levels (provider, level, model, updated_at) VALUES ('codex', ?, ?, 'then')");
      for (const [level, model] of [['light', light], ['balanced', balanced], ['strong', strong]]) insert.run(level!, model!);
      expect(migrate(db)).toEqual([id]);
      const after = db.prepare("SELECT model FROM model_levels ORDER BY CASE level WHEN 'light' THEN 0 WHEN 'balanced' THEN 1 ELSE 2 END").all().map((r) => Object.values(r)[0]);
      db.close();
      return after;
    };
    expect(codexAfter('luna', 'terra', 'sol')).toEqual(['luna', 'sol', 'astra']);
    for (const chosen of [['terra', 'sol', 'astra'], ['luna', 'terra', 'astra'], ['gpt-6-luna', 'terra', 'sol'], ['luna', 'terra', 'gpt-6-sol']] as const) {
      expect(codexAfter(chosen[0], chosen[1], chosen[2])).toEqual([...chosen]);
    }
  });

  it('changes only the levels it is given and tells the clients', () => {
    const rt = setup();
    const levels = rt.workflows.setModelLevels({ codex: { strong: 'gpt-6-astra' }, antigravity: { light: 'gemini-3.8-flash-medium', balanced: 'gemini-4-argon-low' } }, 'u');
    expect(levels.codex).toEqual({ light: 'luna', balanced: 'sol', strong: 'gpt-6-astra' });
    expect(levels.antigravity).toEqual({ light: 'gemini-3.8-flash-medium', balanced: 'gemini-4-argon-low', strong: 'carbon-high' });
    expect(levels['claude-code']).toEqual({ light: 'haiku', balanced: 'sonnet', strong: 'opus' });
    expect(rt.workflows.modelLevels()).toEqual(levels);
    const event = rt.events.readAfter({ limit: 50 }).filter((e) => e.type === 'workflow.changed').at(-1)!;
    expect([event.projectId, event.payload, event.actor]).toEqual([null, { modelLevels: true }, 'u']);
  });

  it('refuses an unknown provider, level or empty model', () => {
    const rt = setup();
    const before = rt.workflows.modelLevels();
    expect(thrown(() => rt.workflows.setModelLevels({ gemini: { light: 'x' } } as never, 'u')).code).toBe('validation_error');
    expect(thrown(() => rt.workflows.setModelLevels({ codex: { huge: 'x' } } as never, 'u')).code).toBe('validation_error');
    expect(thrown(() => rt.workflows.setModelLevels({ codex: { light: '  ' } }, 'u')).code).toBe('validation_error');
    expect(thrown(() => rt.workflows.setModelLevels({ 'claude-code': { light: 'haiku' }, codex: { strong: 7 } } as never, 'u')).code).toBe('validation_error');
    expect(rt.workflows.modelLevels()).toEqual(before);
  });
});
