import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Runtime } from '../src/runtime.ts';
import { BUILTIN_SKILL_DIR, detectTemplates, loadSkillCatalog, parseSkillFile, skillFileUrl } from '../src/skills.ts';
import { makeRepo, makeRuntime, scratchDir, cleanup } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

function skillFile(root: string, name: string, description: string, body = `# ${name}\n\nSteps.`): void {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`);
}

async function setup() {
  dir = scratchDir();
  const shipped = join(dir, 'shipped');
  skillFile(shipped, 'testing-discipline', 'Write and run tests for every change');
  skillFile(shipped, 'laravel-conventions', 'Laravel conventions: Eloquent, migrations, form requests');
  skillFile(shipped, 'seo-basics', 'SEO basics for pages: titles, meta descriptions, headings');
  writeFileSync(join(shipped, 'templates.json'), JSON.stringify({
    defaults: ['testing-discipline'],
    templates: [
      {
        id: 'laravel', name: 'Laravel', description: 'Laravel apps', icon: 'bxl-php', detect: { files: ['artisan'], composer: ['laravel/framework'] },
        skills: [
          'laravel-conventions', 'seo-basics',
          { name: 'filament-development', url: 'https://example.invalid/filament/SKILL.md', source: 'acme/skills', license: 'MIT', detect: { composer: ['filament/filament'] } },
          { name: 'artisan-commands', url: 'https://example.invalid/artisan/SKILL.md', source: 'acme/skills', license: 'MIT', detect: { files: ['art*'] } },
        ],
      },
      { id: 'landing-page', name: 'Landing page', description: 'One page', icon: 'bx-rocket', skills: ['seo-basics', 'not-shipped'] },
    ],
  }));
  const home = join(dir, 'skill-home');
  skillFile(join(home, '.claude', 'skills'), 'sagemaker-training', 'Train models on Amazon SageMaker');
  const rt = makeRuntime(dir, {}, { skillHomeDir: home, builtinSkillDir: shipped });
  runtimes.push(rt);
  const repoPath = await makeRepo(dir);
  writeFileSync(join(repoPath, 'artisan'), '#!/usr/bin/env php\n');
  writeFileSync(join(repoPath, 'composer.json'), JSON.stringify({ require: { 'laravel/framework': '^11.0' } }));
  const project = await rt.projects.register({ repoPath }, 't');
  const other = await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 't');
  const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 't');
  await rt.skills.discover('t');
  const byName = (name: string) => rt.skills.list().find((s) => s.name === name)!;
  return { rt, shipped, project, other, leo, byName };
}

describe('Skills per project', () => {
  it('exports project-specific skills without bundling the entire installation catalogue', async () => {
    const { rt, project, other, byName } = await setup();
    const inherited = byName('testing-discipline');
    const chosen = byName('seo-basics');
    rt.skills.activate(project.id, [chosen.id], 'owner');
    const exported = async (id: string) => {
      const bundle = await rt.catalog.export({ kind: 'project', id, package: {
        id: 'library', version: '1.0.0', name: 'Books', description: '', readme: '', requirements: [],
      } });
      return bundle.entities.skills.map(s => s.name).sort();
    };
    expect(await exported(project.id)).toEqual([chosen.name]);
    expect(rt.skills.activeSkillIds(project.id).has(inherited.id)).toBe(true);
    rt.skills.activate(project.id, [inherited.id], 'owner');
    expect(await exported(project.id)).toEqual([chosen.name, inherited.name].sort());
    rt.skills.deactivate(project.id, chosen.id, 'owner');
    expect(await exported(project.id)).toEqual([inherited.name]);
    expect(await exported(other.id)).toEqual([]);
  });

  it('applies shipped assigned-only catalog limits on a rescan without changing other skills or existing modes', async () => {
    const { rt, project, leo, byName, shipped } = await setup();
    const limited = byName('seo-basics');
    rt.skills.activate(project.id, [limited.id], 'u');
    rt.skills.assign({ skillId: limited.id, phase: 'implementation', mode: 'mandatory' }, 'u');
    const catalogPath = join(shipped, 'templates.json');
    const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
    writeFileSync(catalogPath, JSON.stringify({ ...catalog, assignedOnly: ['seo-basics'] }));
    await rt.skills.discover('t');
    expect(rt.skills.get(limited.id).agentScope).toBe('assigned');
    expect(rt.skills.get(byName('testing-discipline').id).agentScope).toBe('all');
    const select = () => rt.skills.select({ agentId: leo.id, phase: 'implementation', projectId: project.id, pinnedSkillIds: [limited.id] });
    expect(select().selected.some((s) => s.skillId === limited.id)).toBe(false);
    rt.skills.assign({ skillId: limited.id, agentId: leo.id, mode: 'dynamic' }, 'u');
    await rt.skills.discover('t');
    expect(select().selected.some((s) => s.skillId === limited.id)).toBe(true);
    expect(rt.skills.assignments({ skillId: limited.id }).map((r) => r.mode).sort()).toEqual(['dynamic', 'mandatory']);
  });

  it('trusts the shipped skills as they ship, and again when a new version ships', async () => {
    const { rt, shipped, byName } = await setup();
    expect(byName('testing-discipline')).toMatchObject({ origin: 'builtin', trust: 'trusted', usable: true, reviewedBy: 'Orqestria' });
    expect(byName('sagemaker-training')).toMatchObject({ origin: 'claude-code', trust: 'untrusted' });
    skillFile(shipped, 'testing-discipline', 'Write and run tests for every change', '# Testing\n\nNew version.');
    await rt.skills.discover('t');
    expect(byName('testing-discipline')).toMatchObject({ trust: 'trusted', usable: true });
    expect(() => rt.skills.update(byName('testing-discipline').id, { body: 'edited' }, 'u')).toThrow(/read-only/);
  });

  it('gives agents only the skills on in their project: defaults, repository skills and installed ones', async () => {
    const { rt, project, other, leo, byName } = await setup();
    rt.skills.setTrust(byName('sagemaker-training').id, 'trusted', 'u');
    const pick = (projectId: string, skill: string) => rt.skills.select({ agentId: leo.id, phase: 'implementation', projectId, skillIds: [byName(skill).id] }).selected.map((s) => s.name);
    const training = 'sagemaker-training';
    // Trusted and requested, but off in the project.
    expect(pick(project.id, training)).toEqual([]);
    expect(pick(project.id, 'testing-discipline')).toEqual(['testing-discipline']);

    rt.skills.activate(project.id, [byName('sagemaker-training').id], 'u');
    expect(pick(project.id, training)).toEqual(['sagemaker-training']);
    expect(pick(other.id, training)).toEqual([]);
    expect(rt.skills.list({ projectId: project.id }).find((s) => s.name === 'sagemaker-training')!.activeInProject).toBe(true);

    rt.skills.deactivate(project.id, byName('sagemaker-training').id, 'u');
    expect(pick(project.id, training)).toEqual([]);
    // Turned off, it stays listed to be turned on again; removed, it is gone from the project.
    expect((await rt.skills.projectSkills(project.id)).skills.find((s) => s.name === 'sagemaker-training')!.activation).toEqual({ kind: 'added', templateId: null, on: false });
    rt.skills.activate(project.id, [byName('sagemaker-training').id], 'u');
    expect(pick(project.id, training)).toEqual(['sagemaker-training']);
    rt.skills.removeFromProject(project.id, byName('sagemaker-training').id, 'u');
    expect((await rt.skills.projectSkills(project.id)).skills.map((s) => s.name)).not.toContain('sagemaker-training');
    expect(() => rt.skills.removeFromProject(project.id, byName('testing-discipline').id, 'u')).toThrow(/can be turned off here, not removed/);
    // A skill pinned to the work item is still given.
    expect(rt.skills.select({ agentId: leo.id, phase: 'implementation', projectId: project.id, pinnedSkillIds: [byName('sagemaker-training').id] }).selected.map((s) => [s.name, s.mode]))
      .toEqual([['sagemaker-training', 'pinned']]);
  });

  it('turns a default off in one project only, and lists it there as off', async () => {
    const { rt, project, other, byName } = await setup();
    const id = byName('testing-discipline').id;
    rt.skills.deactivate(project.id, id, 'u');
    expect(rt.skills.activeSkillIds(project.id).has(id)).toBe(false);
    expect(rt.skills.activeSkillIds(other.id).has(id)).toBe(true);
    const listed = (await rt.skills.projectSkills(project.id)).skills.find((s) => s.id === id)!;
    expect(listed.activation).toEqual({ kind: 'default', templateId: null, on: false });
    rt.skills.activate(project.id, [id], 'u');
    expect(rt.skills.activeSkillIds(project.id).has(id)).toBe(true);
  });

  it('recognizes the repository and installs the picked skills of a template', async () => {
    const { rt, project, other, byName } = await setup();
    const view = await rt.skills.projectSkills(project.id);
    const laravel = view.templates.find((t) => t.id === 'laravel')!;
    expect(laravel.detected).toEqual(['artisan', 'laravel/framework in composer.json']);
    expect(laravel.skills.map((s) => [s.name, s.on, s.detected])).toEqual([
      ['laravel-conventions', false, null], ['seo-basics', false, null],
      // Stack-dependent skills say whether the repository uses their stack.
      ['filament-development', false, []], ['artisan-commands', false, ['artisan']],
    ]);
    expect(view.templates.find((t) => t.id === 'landing-page')!.skills.find((s) => s.name === 'not-shipped')).toMatchObject({ skillId: null, on: false });
    expect((await rt.skills.projectSkills(other.id)).templates.every((t) => t.detected.length === 0)).toBe(true);

    const installed = await rt.skills.installTemplate(project.id, 'laravel', ['laravel-conventions'], 'u');
    expect(installed.skills.map((s) => [s.name, s.activation.kind, s.activation.templateId])).toEqual([['laravel-conventions', 'template', 'laravel']]);
    expect(installed.problems).toEqual([]);
    const after = await rt.skills.projectSkills(project.id);
    expect(after.skills.map((s) => [s.name, s.activation.kind])).toEqual([['laravel-conventions', 'template'], ['testing-discipline', 'default']]);
    expect(after.templates.find((t) => t.id === 'laravel')!.skills.map((s) => s.on)).toEqual([true, false, false, false]);

    await expect(rt.skills.installTemplate(project.id, 'laravel', ['sagemaker-training'], 'u')).rejects.toThrow(/Only skills of the Laravel template/);
    await expect(rt.skills.installTemplate(project.id, 'nope', undefined, 'u')).rejects.toThrow(/Template not found/);
    const landing = await rt.skills.installTemplate(project.id, 'landing-page', undefined, 'u');
    expect(landing.skills.map((s) => s.name)).toEqual(['seo-basics']);
    expect(landing.problems).toEqual(['not-shipped: not shipped with this Orqestria']);
    expect(byName('laravel-conventions')).toBeDefined();
  });

  it('turns a skill on in the project it is created, imported or given a project rule in', async () => {
    const { rt, project, other, byName } = await setup();
    const created = rt.skills.create({ name: 'api-design', description: 'REST rules', body: 'x', projectId: project.id }, 'u');
    const imported = rt.skills.importSkill({ content: '---\nname: release-notes\n---\nBody', projectId: project.id }, 'u');
    rt.skills.assign({ skillId: byName('sagemaker-training').id, projectId: other.id, mode: 'mandatory' }, 'u');
    expect(rt.skills.activeSkillIds(project.id)).toEqual(new Set([created.id, imported.id, byName('testing-discipline').id]));
    expect(rt.skills.activeSkillIds(other.id).has(byName('sagemaker-training').id)).toBe(true);
  });

  it('loads a CLI folder skill under a shipped name only while the shipped one is not in the run', async () => {
    const { rt, project, leo } = await setup();
    // The person's own copy, as a skill pack installs it for Claude Code.
    skillFile(join(dir!, 'skill-home', '.claude', 'skills'), 'testing-discipline', 'Write and run tests for every change, the way the pack does');
    await rt.skills.discover('t');
    const copy = (origin: string) => rt.skills.list().find((s) => s.name === 'testing-discipline' && s.origin === origin)!.id;
    rt.skills.setTrust(copy('claude-code'), 'trusted', 'u');
    rt.skills.activate(project.id, [copy('claude-code')], 'u');
    const run = () => rt.skills.select({ agentId: leo.id, phase: 'implementation', projectId: project.id, skillIds: [copy('builtin'), copy('claude-code')] });
    expect(run().selected.map((s) => s.skillId)).toEqual([copy('builtin')]);
    expect(run().skipped).toContainEqual({ skillId: copy('claude-code'), name: 'testing-discipline', reason: 'the same skill as testing-discipline (builtin), which is loaded instead' });
    rt.skills.deactivate(project.id, copy('builtin'), 'u');
    expect(run().selected.map((s) => s.skillId)).toEqual([copy('claude-code')]);
  });

  it('deactivates an agent in one project only while keeping it active in the global team and other projects', async () => {
    const { rt, project, other, leo } = await setup();
    const maya = rt.agents.create({ name: 'Maya', role: 'Code reviewer', provider: 'codex' }, 't');

    // Both Leo and Maya are active in both projects by default.
    expect(rt.agents.projectAgents(project.id).map((a) => [a.name, a.activeInProject])).toEqual([
      ['Leo', true],
      ['Maya', true],
    ]);
    expect(rt.agents.listForProject(project.id).map((a) => a.name)).toEqual(['Leo', 'Maya']);

    // Turn Maya off in `project` only.
    rt.agents.deactivateInProject(project.id, maya.id, 'u');
    expect(rt.agents.projectAgents(project.id).map((a) => [a.name, a.activeInProject])).toEqual([
      ['Leo', true],
      ['Maya', false],
    ]);
    expect(rt.agents.listForProject(project.id).map((a) => a.name)).toEqual(['Leo']);

    // Globally and in `other`, Maya remains active!
    expect(rt.agents.get(maya.id).active).toBe(true);
    expect(rt.agents.listForProject(other.id).map((a) => a.name)).toEqual(['Leo', 'Maya']);
    expect(rt.agents.projectAgents(other.id).map((a) => [a.name, a.activeInProject])).toEqual([
      ['Leo', true],
      ['Maya', true],
    ]);

    // Turn Maya back on in `project`.
    const updated = rt.agents.activateInProject(project.id, [maya.id], 'u');
    expect(updated.map((a) => [a.name, a.activeInProject])).toEqual([
      ['Leo', true],
      ['Maya', true],
    ]);
    expect(rt.agents.listForProject(project.id).map((a) => a.id)).toEqual([leo.id, maya.id]);
  });
});

describe('Linked template skills', () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
    server = undefined;
  });

  /** Serves the pages (path to text) on a local port; the base URL. */
  async function serve(pages: Record<string, string>): Promise<string> {
    server = createServer((req, res) => {
      const page = pages[req.url ?? ''];
      if (page === undefined) res.writeHead(404).end('Not found');
      else res.writeHead(200, { 'content-type': 'text/plain' }).end(page);
    });
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
    return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  }

  async function linkedSetup() {
    const pages: Record<string, string> = {
      '/acme/skills/main/expo-router/SKILL.md': '---\nname: expo-router\ndescription: File based routing for Expo apps\n---\n# Expo Router\n\nUse layouts.',
      '/acme/skills/main/no-name/SKILL.md': '# Unnamed\n\nSteps.',
    };
    const base = await serve(pages);
    dir = scratchDir();
    const shipped = join(dir, 'shipped');
    skillFile(shipped, 'mobile-app-ux', 'Mobile UX: touch targets, safe areas');
    writeFileSync(join(shipped, 'templates.json'), JSON.stringify({
      defaults: [],
      templates: [{
        id: 'mobile-app', name: 'Mobile app', description: 'Apps', icon: 'bx-mobile',
        skills: [
          'mobile-app-ux',
          { name: 'expo-router', url: `${base}/acme/skills/main/expo-router/SKILL.md`, source: 'acme/skills', license: 'MIT', description: 'Routing' },
          { name: 'helper', url: `${base}/acme/skills/main/no-name/SKILL.md`, source: 'acme/skills', license: 'MIT' },
          { name: 'gone', url: `${base}/acme/skills/main/gone/SKILL.md`, source: 'acme/skills', license: 'MIT' },
        ],
      }],
    }));
    const rt = makeRuntime(dir, {}, { skillHomeDir: join(dir, 'skill-home'), builtinSkillDir: shipped });
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
    const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 't');
    await rt.skills.discover('t');
    return { rt, project, leo, pages, base };
  }

  it('fetches the linked skills on install, trusts them, and lists the links that failed', async () => {
    const { rt, project, leo, base } = await linkedSetup();
    const before = (await rt.skills.projectSkills(project.id)).templates[0]!.skills;
    expect(before.map((s) => [s.name, s.skillId, s.url ? 'linked' : 'shipped', s.description])).toEqual([
      ['mobile-app-ux', expect.any(String), 'shipped', 'Mobile UX: touch targets, safe areas'],
      ['expo-router', null, 'linked', 'Routing'],
      ['helper', null, 'linked', ''],
      ['gone', null, 'linked', ''],
    ]);
    const result = await rt.skills.installTemplate(project.id, 'mobile-app', ['expo-router', 'helper', 'gone'], 'u');
    expect(result.skills.map((s) => [s.name, s.origin, s.trust, s.usable, s.originPath])).toEqual([
      ['expo-router', 'remote', 'trusted', true, `${base}/acme/skills/main/expo-router/SKILL.md`],
      ['helper', 'remote', 'trusted', true, `${base}/acme/skills/main/no-name/SKILL.md`],
    ]);
    expect(result.problems).toEqual([`gone: There is no SKILL.md at ${base}/acme/skills/main/gone/SKILL.md`]);
    expect(rt.skills.select({ agentId: leo.id, phase: 'implementation', projectId: project.id, skillIds: [result.skills[0]!.id] }).selected.map((s) => s.name)).toEqual(['expo-router']);
    const after = (await rt.skills.projectSkills(project.id)).templates[0]!.skills;
    expect(after.map((s) => [s.name, s.on])).toEqual([['mobile-app-ux', false], ['expo-router', true], ['helper', true], ['gone', false]]);
    // Installing again reuses the fetched skill.
    await rt.skills.installTemplate(project.id, 'mobile-app', ['expo-router'], 'u');
    expect(rt.skills.list().filter((s) => s.name === 'expo-router')).toHaveLength(1);
    expect(() => rt.skills.update(result.skills[0]!.id, { body: 'edited' }, 'u')).toThrow(/every scan fetches it again/);
  });

  it('fetches the linked skills again on every scan; a blocked one stays blocked', async () => {
    const { rt, project, pages } = await linkedSetup();
    const { skills } = await rt.skills.installTemplate(project.id, 'mobile-app', ['expo-router', 'helper'], 'u');
    pages['/acme/skills/main/expo-router/SKILL.md'] = '---\nname: expo-router\ndescription: Routing v2\n---\nNew rules.';
    pages['/acme/skills/main/no-name/SKILL.md'] = '# Unnamed v2';
    rt.skills.setTrust(skills[1]!.id, 'blocked', 'u');
    const report = await rt.skills.discover('t');
    expect(report.linked).toEqual({ updated: 2, failed: 0 });
    expect(rt.skills.get(skills[0]!.id)).toMatchObject({ description: 'Routing v2', trust: 'trusted', usable: true });
    expect(rt.skills.get(skills[1]!.id)).toMatchObject({ trust: 'blocked', usable: false });
    delete pages['/acme/skills/main/expo-router/SKILL.md'];
    expect((await rt.skills.discover('t')).linked).toEqual({ updated: 0, failed: 1 });
    expect(rt.skills.get(skills[0]!.id)).toMatchObject({ description: 'Routing v2', usable: true });
  });

  /**
   * A template that linked frontend-design and planning-and-task-breakdown before both shipped (as
   * frontend-design and task-breakdown), installed in two projects.
   */
  async function replacedSetup() {
    const base = await serve({
      '/acme/skills/main/frontend-design/SKILL.md': '---\nname: frontend-design\ndescription: Upstream frontend design\n---\n# Upstream design',
      '/acme/skills/main/planning-and-task-breakdown/SKILL.md': '---\nname: planning-and-task-breakdown\ndescription: Upstream planning\n---\n# Upstream planning',
    });
    const designLink = `${base}/acme/skills/main/frontend-design/SKILL.md`;
    const planningLink = `${base}/acme/skills/main/planning-and-task-breakdown/SKILL.md`;
    dir = scratchDir();
    const shipped = join(dir, 'shipped');
    skillFile(shipped, 'frontend-design', 'Use when designing an interface');
    skillFile(shipped, 'task-breakdown', 'Use when breaking a plan into tasks');
    writeFileSync(join(shipped, 'templates.json'), JSON.stringify({
      defaults: ['frontend-design', 'task-breakdown'],
      templates: [{ id: 'ui', name: 'UI', description: 'Interfaces', icon: 'bx-palette', skills: [
        { name: 'frontend-design', url: designLink, source: 'acme/skills', license: 'MIT' },
        { name: 'planning-and-task-breakdown', url: planningLink, source: 'acme/skills', license: 'MIT' },
      ] }],
    }));
    const rt = makeRuntime(dir, {}, { skillHomeDir: join(dir, 'skill-home'), builtinSkillDir: shipped });
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
    const other = await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 't');
    const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 't');
    await rt.skills.discover('t');
    const linked = (await rt.skills.installTemplate(project.id, 'ui', undefined, 'u')).skills;
    await rt.skills.installTemplate(other.id, 'ui', undefined, 'u');
    // Now the shipped skills replace the links.
    writeFileSync(join(shipped, 'templates.json'), JSON.stringify({
      defaults: ['frontend-design', 'task-breakdown'],
      replaced: [{ url: designLink, by: 'frontend-design' }, { url: planningLink, by: 'task-breakdown' }, { url: 'not a link', by: 'x' }],
      templates: [{ id: 'ui', name: 'UI', description: 'Interfaces', icon: 'bx-palette', skills: ['frontend-design', 'task-breakdown'] }],
    }));
    const shippedId = (name: string) => rt.skills.list().find((s) => s.name === name && s.origin === 'builtin')!.id;
    return { rt, project, other, leo, design: { shipped: shippedId('frontend-design'), linked: linked[0]!.id }, planning: { shipped: shippedId('task-breakdown'), linked: linked[1]!.id } };
  }

  it('loads one copy of a skill per run: a pin first, then the shipped one', async () => {
    const { rt, project, leo, design, planning } = await replacedSetup();
    for (const skillId of [design.shipped, design.linked, planning.shipped, planning.linked]) rt.skills.assign({ skillId, agentId: leo.id, mode: 'mandatory' }, 'u');
    const run = (pinnedSkillIds?: string[]) => rt.skills.select({ agentId: leo.id, phase: 'implementation', projectId: project.id, ...(pinnedSkillIds ? { pinnedSkillIds } : {}) });
    const plain = run();
    expect(plain.selected.map((s) => s.skillId).sort()).toEqual([design.shipped, planning.shipped].sort());
    expect(plain.skipped.map((s) => [s.name, s.reason]).sort()).toEqual([
      ['frontend-design', 'the same skill as frontend-design (builtin), which is loaded instead'],
      ['planning-and-task-breakdown', 'the same skill as task-breakdown (builtin), which is loaded instead'],
    ]);
    const pinned = run([design.linked]);
    expect(pinned.selected.map((s) => [s.skillId, s.mode])).toContainEqual([design.linked, 'pinned']);
    expect(pinned.selected.map((s) => s.skillId)).not.toContain(design.shipped);
    expect(pinned.skipped).toContainEqual({ skillId: design.shipped, name: 'frontend-design', reason: 'the same skill as frontend-design (remote), which is loaded instead' });
  });

  it('turns a fetched copy of a skill that now ships off once, where the shipped one is on', async () => {
    const { rt, project, other, design, planning } = await replacedSetup();
    // In the other project the person turned the shipped frontend-design off: its fetched copy stays on.
    rt.skills.deactivate(other.id, design.shipped, 'u');
    const off = rt.skills.turnOffReplacedLinks('system');
    expect(off.map((o) => [o.projectId, o.name]).sort()).toEqual([
      [other.id, 'planning-and-task-breakdown'],
      [project.id, 'frontend-design'],
      [project.id, 'planning-and-task-breakdown'],
    ].sort());
    const state = async (projectId: string) => (await rt.skills.projectSkills(projectId)).skills.map((s) => [s.name, s.origin, s.activation.kind, s.activation.on]).sort();
    // Still listed in the project, turned off, to be turned on again.
    expect(await state(project.id)).toEqual([
      ['frontend-design', 'builtin', 'default', true],
      ['frontend-design', 'remote', 'template', false],
      ['planning-and-task-breakdown', 'remote', 'template', false],
      ['task-breakdown', 'builtin', 'default', true],
    ]);
    expect(rt.skills.activeSkillIds(other.id)).toEqual(new Set([design.linked, planning.shipped]));
    // Once per link: a copy the person turns on again stays on.
    rt.skills.activate(project.id, [planning.linked], 'u');
    expect(rt.skills.turnOffReplacedLinks('system')).toEqual([]);
    expect(rt.skills.activeSkillIds(project.id).has(planning.linked)).toBe(true);
  });
});

describe('Template detection', () => {
  it('reads files, folders, npm and composer packages', async () => {
    dir = scratchDir();
    const repo = join(dir, 'app');
    mkdirSync(join(repo, 'wp-content'), { recursive: true });
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ dependencies: { expo: '^52' }, devDependencies: { 'vite-plugin-pwa': '^1' } }));
    const found = await detectTemplates(repo, [
      { id: 'wordpress', name: 'WordPress', description: '', icon: '', skills: [], detect: { files: ['wp-content/', 'wp-config.php'] } },
      { id: 'mobile', name: 'Mobile', description: '', icon: '', skills: [], detect: { npm: ['react-native', 'expo'] } },
      { id: 'pwa', name: 'PWA', description: '', icon: '', skills: [], detect: { npm: ['vite-plugin-pwa'] } },
      { id: 'laravel', name: 'Laravel', description: '', icon: '', skills: [], detect: { composer: ['laravel/framework'] } },
    ]);
    expect(Object.fromEntries(found)).toEqual({
      wordpress: ['the wp-content folder'],
      mobile: ['expo in package.json'],
      pwa: ['vite-plugin-pwa in package.json'],
    });
  });
});

describe('The shipped skill catalog', () => {
  it('names only shipped skills, each with a name and a description', () => {
    const catalog = loadSkillCatalog(BUILTIN_SKILL_DIR);
    expect(catalog.templates.length).toBeGreaterThan(0);
    for (const name of [...catalog.defaults, ...catalog.templates.flatMap((t) => t.skills.filter((s) => !s.url).map((s) => s.name))]) {
      expect(existsSync(join(BUILTIN_SKILL_DIR, name, 'SKILL.md')), `${name}/SKILL.md`).toBe(true);
    }
    // Every shipped skill, named in a template or not (the default team names some by themselves).
    const shipped = readdirSync(BUILTIN_SKILL_DIR, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    for (const name of shipped) {
      const { frontmatter } = parseSkillFile(readFileSync(join(BUILTIN_SKILL_DIR, name, 'SKILL.md'), 'utf8'));
      expect(frontmatter.name, name).toBe(name);
      expect(String(frontmatter.description ?? ''), `${name} description`).toMatch(/^Use when .{20,}/);
      // Adapted from upstream text: its license and the upstream notices ship with it.
      if (/^source:/m.test(String(frontmatter.metadata ?? ''))) {
        expect(String(frontmatter.license ?? ''), `${name} license`).toMatch(/^(MIT|Apache-2\.0|BSD-[23]-Clause|CC-BY-[34]\.0)( AND (MIT|Apache-2\.0|BSD-[23]-Clause|CC-BY-[34]\.0))*$/);
        expect(existsSync(join(BUILTIN_SKILL_DIR, name, 'LICENSE.txt')), `${name}/LICENSE.txt`).toBe(true);
      }
    }
    // A template never links a skill that also ships, so no skill is installed twice.
    for (const t of catalog.templates) {
      for (const linked of t.skills.filter((s) => s.url)) expect(shipped, `${t.id}/${linked.name}`).not.toContain(linked.name);
    }
    expect(new Set(catalog.templates.map((t) => t.id)).size).toBe(catalog.templates.length);
    // Linked skills: a GitHub file the runtime can fetch, with where it comes from and its license.
    for (const t of catalog.templates) {
      for (const linked of t.skills.filter((s) => s.url)) {
        expect(linked.url, `${t.id}/${linked.name}`).toMatch(/^https:\/\/github\.com\/[^/]+\/[^/]+\/blob\/[^/]+\/(.+\/)?SKILL\.md$/);
        expect(linked.source, `${t.id}/${linked.name} source`).toBeTruthy();
        expect(linked.license, `${t.id}/${linked.name} license`).toBeTruthy();
      }
      expect(new Set(t.skills.map((s) => s.name)).size, `${t.id} names`).toBe(t.skills.length);
    }
    // A link a shipped skill replaced: that skill ships, and no template links it any more.
    expect(catalog.replaced.length).toBeGreaterThan(0);
    for (const r of catalog.replaced) {
      expect(shipped, r.url).toContain(r.by);
      for (const t of catalog.templates) {
        for (const linked of t.skills.filter((s) => s.url)) expect(skillFileUrl(linked.url!).href, `${t.id}/${linked.name}`).not.toBe(r.url);
      }
    }
  });
});
