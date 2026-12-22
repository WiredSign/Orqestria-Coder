import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verbatim } from '@orqestria/i18n';
import { DomainError } from '../src/errors.ts';
import { DEFAULT_TEAM } from '../src/defaultTeam.ts';
import { git } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import { createFirstProject, describeFolder, expandHome, projectSlug, type SetupProjectContext } from '../src/setupProject.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

// The scratch folders live inside this source repository; Git must not find it from them, or every
// plain test folder would look like a subfolder of Orqestria's own repo. Set before git.ts loads.
// fileURLToPath, not URL.pathname: on Windows that is /D:/…, which Git does not take as a folder.
vi.hoisted(() => {
  const { fileURLToPath } = process.getBuiltinModule('node:url');
  process.env.GIT_CEILING_DIRECTORIES = fileURLToPath(new URL('../../../.scratch', import.meta.url));
});

const SHIPPED = resolve(dirname(fileURLToPath(import.meta.url)), '../skills');
const DESCRIPTION = 'A web shop for our bakery: a product catalogue, a cart and Stripe checkout.';

let dir: string;
let rt: Runtime;
let ctx: SetupProjectContext;

beforeEach(async () => {
  dir = scratchDir();
  const skillHome = join(dir, 'skill-home');
  mkdirSync(skillHome);
  rt = makeRuntime(dir, {}, { skillHomeDir: skillHome, builtinSkillDir: SHIPPED });
  await rt.skills.discover('t');
  ctx = { projects: rt.projects, knowledge: rt.knowledge, skills: rt.skills, forbiddenRoots: rt.config.forbiddenRoots, home: dir, dataDir: rt.config.home, worktreeRoot: rt.config.worktreeRoot };
});

afterEach(() => {
  rt.close();
  cleanup(dir);
});

const subjects = async (repo: string) => (await git(repo, ['log', '--format=%s'])).stdout.trim().split('\n');
const tracked = async (repo: string) => (await git(repo, ['ls-files'])).stdout.trim().split('\n').sort();

describe('projectSlug', () => {
  it('makes a folder name from the project name', () => {
    expect(projectSlug('Bakery Shop')).toBe('bakery-shop');
    expect(projectSlug('Árvíztűrő Tükör!')).toBe('arvizturo-tukor');
    expect(projectSlug('  ')).toBe('project');
  });
});

describe('expandHome', () => {
  it('expands ~\\ on Windows', () => {
    expect(expandHome('~\\Projects', '/home/ada', 'win32')).toBe(resolve('/home/ada', 'Projects'));
    expect(expandHome('~\\Projects\\shop', '/home/ada', 'win32')).toBe(resolve('/home/ada', 'Projects', 'shop'));
    // ~/ keeps working there, and ~ alone is the home folder.
    expect(expandHome('~/Projects', '/home/ada', 'win32')).toBe(resolve('/home/ada', 'Projects'));
    expect(expandHome('~', '/home/ada', 'win32')).toBe(resolve('/home/ada'));
  });

  it('does not read ~\\ as the home folder anywhere else', () => {
    expect(() => expandHome('~\\Projects', '/home/ada', 'darwin')).toThrowError(expect.objectContaining({ code: 'validation_error' }));
    expect(expandHome('~/Projects', '/home/ada', 'darwin')).toBe(resolve('/home/ada', 'Projects'));
  });
});

describe('createFirstProject: new', () => {
  it('rolls back registration if the selected lead is disabled while the new repository is being created', async () => {
    await rt.setup.complete('t');
    const orion = rt.agents.list().find((a) => a.name === 'Orion')!;
    const register = rt.projects.register.bind(rt.projects);
    vi.spyOn(rt.projects, 'register').mockImplementation(async (...args) => {
      rt.agents.update(orion.id, { active: false }, 'concurrent');
      return register(...args);
    });
    await expect(createFirstProject({ mode: 'new', name: 'Race', location: join(dir, 'p'), projectLead: { agentId: orion.id, autonomy: 'autonomous', instructions: 'Own the work.' } }, { ...ctx, agents: rt.agents, projectLead: rt.projectLead }, 't')).rejects.toMatchObject({ code: 'validation_error' });
    expect(rt.projects.list({ includeArchived: true })).toHaveLength(0);
    expect(existsSync(join(dir, 'p', 'race'))).toBe(false);
    expect(rt.events.readAfter().some((e) => e.type === 'project.registered')).toBe(false);
  });
  it('saves the selected project lead after team selection, and allows an explicit opt-out', async () => {
    await rt.setup.complete('t');
    const orion = rt.agents.list().find((a) => a.name === 'Orion')!;
    const withLead = { ...ctx, agents: rt.agents, projectLead: rt.projectLead };
    const selected = await createFirstProject({ mode: 'new', name: 'Lead', location: join(dir, 'p'), agentIds: ['maya'], projectLead: { agentId: orion.id, autonomy: 'autonomous', instructions: 'Own this roadmap.' } }, withLead, 't');
    expect(rt.projectLead.get(selected.project.id)).toMatchObject({ configured: true, available: true, policy: { agentId: orion.id, instructions: 'Own this roadmap.', revision: 1 } });
    expect(rt.agents.listForProject(selected.project.id).map((a) => a.name)).toEqual(['Maya', 'Orion']);
    const optedOut = await createFirstProject({ mode: 'new', name: 'Manual', location: join(dir, 'p'), agentIds: ['maya'], projectLead: { agentId: null, autonomy: 'approval', instructions: '' } }, withLead, 't');
    expect(rt.projectLead.get(optedOut.project.id)).toMatchObject({ configured: true, available: false, policy: { agentId: null } });
    expect(rt.agents.listForProject(optedOut.project.id).map((a) => a.name)).toEqual(['Maya']);
  });

  it('rejects an unavailable project lead before creating the project folder', async () => {
    await expect(createFirstProject({ mode: 'new', name: 'Invalid', location: join(dir, 'p'), projectLead: { agentId: 'missing', autonomy: 'autonomous', instructions: '' } }, { ...ctx, agents: rt.agents, projectLead: rt.projectLead }, 't')).rejects.toMatchObject({ code: 'validation_error' });
    expect(existsSync(join(dir, 'p', 'invalid'))).toBe(false);
    expect(rt.projects.list()).toHaveLength(0);
  });
  it('creates a new project with Git, README and brief', async () => {
    const created = await createFirstProject({ mode: 'new', name: 'Bakery Shop', location: '~/Projects', description: DESCRIPTION }, ctx, 't');
    const repo = join(dir, 'Projects', 'bakery-shop');
    expect(await subjects(repo)).toEqual(['Start Bakery Shop']);
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe(`# Bakery Shop\n\n${DESCRIPTION}\n`);
    expect(created.project).toMatchObject({ name: 'Bakery Shop', defaultBranch: 'main' });
    expect(rt.errorTracking.settings(created.project.id).mode).toBe('auto_investigate');
    expect(rt.security.mode(created.project.id)).toBe('auto_investigate');
    const brief = rt.knowledge.list(created.project.id).find((d) => d.id === created.briefId)!;
    expect(brief).toMatchObject({ docType: 'spec', title: 'Project brief', status: 'approved', canonicalKey: 'project:brief' });
    expect(rt.knowledge.brief(created.project.id)).toMatchObject({ document: { id: brief.id }, version: 1 });
    expect(rt.knowledge.revision(brief.id, 1).content).toContain(DESCRIPTION);
  });

  it('writes no brief without a description', async () => {
    const created = await createFirstProject({ mode: 'new', name: 'Plain', location: join(dir, 'p') }, ctx, 't');
    expect(created.briefId).toBeNull();
    expect(readFileSync(join(dir, 'p', 'plain', 'README.md'), 'utf8')).toBe('# Plain\n');
  });

  it('installs the picked template', async () => {
    const created = await createFirstProject({ mode: 'new', name: 'Shop', location: join(dir, 'p'), templateId: 'laravel' }, ctx, 't');
    expect(created.templateIds).toEqual(['laravel']);
    const { skills } = await rt.skills.projectSkills(created.project.id);
    expect(skills.map((s) => s.name)).toContain('laravel-conventions');
  });

  it('auto-selects the relevant project team or applies a manual agent list', async () => {
    await rt.setup.complete('t');
    const withAgents = { ...ctx, agents: rt.agents };

    // Auto-select follows the project kind: a mobile app starts with the mobile team, the rest left off by the system.
    const app = await createFirstProject({
      mode: 'new',
      name: 'Pocket Planner',
      location: join(dir, 'p'),
      description: '3D Unity platformer game with custom shaders.',
      templateId: 'mobile-app',
    }, withAgents, 't');
    const appActive = rt.agents.projectAgents(app.project.id).filter((a) => a.activeInProject).map((a) => a.name);
    expect(appActive).toEqual(expect.arrayContaining(['Finn', 'Mira', 'Orion']));
    // The brief's words choose nobody: no game specialist starts, but the project's lead may staff one.
    expect(appActive).not.toContain('Max');
    const max = rt.agents.list().find((a) => a.name === 'Max')!;
    expect(rt.agents.staffInProject(app.project.id, [max.id], 'agent:lead').activated).toEqual([max.id]);

    // Manual selection activates only the chosen agents in that project while keeping the global team active.
    const manual = await createFirstProject({
      mode: 'new',
      name: 'Custom App',
      location: join(dir, 'p'),
      agentIds: ['leo', 'aria', 'maya'],
    }, withAgents, 't');
    const manualActive = rt.agents.projectAgents(manual.project.id).filter((a) => a.activeInProject).map((a) => a.name).sort();
    expect(manualActive).toEqual(['Aria', 'Leo', 'Maya']);
    expect(rt.agents.list()).toHaveLength(DEFAULT_TEAM.length);
  });

  it('reports a verified rollback when initial registration fails without a saved project', async () => {
    const failing = Object.assign(Object.create(rt.projects), { register: async () => { throw new DomainError('git_error', verbatim('Synthetic creation failure')); } });
    await expect(createFirstProject({ mode: 'new', name: 'Retryable', location: join(dir, 'p') }, { ...ctx, projects: failing }, 't'))
      .rejects.toMatchObject({ code: 'git_error', details: { creationOutcome: 'rolled_back' } });
    expect(rt.projects.list({ includeArchived: true })).toHaveLength(0);
    expect(existsSync(join(dir, 'p', 'retryable'))).toBe(false);
  });

  it('preserves a registered project when its creation result becomes uncertain', async () => {
    const register = rt.projects.register.bind(rt.projects);
    const uncertain = Object.assign(Object.create(rt.projects), { register: async (...args: Parameters<typeof register>) => {
      await register(...args);
      throw new DomainError('conflict', verbatim('Lost creation response'));
    } });
    await expect(createFirstProject({ mode: 'new', name: 'Preserved', location: join(dir, 'p') }, { ...ctx, projects: uncertain }, 't'))
      .rejects.toMatchObject({ code: 'conflict', details: undefined });
    expect(rt.projects.list({ includeArchived: true })).toHaveLength(1);
    expect(existsSync(join(dir, 'p', 'preserved', 'README.md'))).toBe(true);
    expect(existsSync(join(dir, 'p', 'preserved', '.git'))).toBe(true);
  });

  it('refuses a non-empty target', async () => {
    const target = join(dir, 'p', 'bakery-shop');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'x.txt'), 'x');
    await expect(createFirstProject({ mode: 'new', name: 'Bakery Shop', location: join(dir, 'p') }, ctx, 't'))
      .rejects.toMatchObject({ code: 'conflict', message: 'A folder named bakery-shop already exists there and is not empty' });
    expect(existsSync(join(target, '.git'))).toBe(false);
  });

  it('makes an empty chosen folder the project itself, and refuses one with things in it', async () => {
    const folder = join(dir, 'Code', 'My App');
    mkdirSync(folder, { recursive: true });
    const created = await createFirstProject({ mode: 'new', name: 'Bakery', location: folder, inPlace: true }, ctx, 't');
    expect(created.project.repoPath).toBe(realpathSync(folder));
    expect(await subjects(folder)).toEqual(['Start Bakery']);
    expect(existsSync(join(folder, 'bakery'))).toBe(false);
    await expect(createFirstProject({ mode: 'new', name: 'Again', location: folder, inPlace: true }, ctx, 't'))
      .rejects.toMatchObject({ code: 'conflict', message: 'A folder named My App already exists there and is not empty' });
  });

  it('refuses a forbidden location', async () => {
    await expect(createFirstProject({ mode: 'new', name: 'Temp', location: tmpdir() }, ctx, 't')).rejects.toMatchObject({ code: 'forbidden_path' });
  });
});

describe('describeFolder', () => {
  it('describes a Git repository', async () => {
    const repo = await makeRepo(dir);
    expect(await describeFolder(repo, ctx)).toMatchObject({ exists: true, isGit: true, branch: 'main', commits: 1, firstCommitFiles: null, registeredProjectId: null });
    const project = await rt.projects.register({ repoPath: repo }, 't');
    expect((await describeFolder(repo, ctx)).registeredProjectId).toBe(project.id);
  });

  it('counts the first commit without touching the folder', async () => {
    const folder = join(dir, 'plain');
    mkdirSync(join(folder, 'node_modules', 'x'), { recursive: true });
    mkdirSync(join(folder, 'dist'));
    writeFileSync(join(folder, 'a.js'), 'a');
    writeFileSync(join(folder, 'node_modules', 'x', 'i.js'), 'i');
    writeFileSync(join(folder, '.env'), 'SECRET=1');
    writeFileSync(join(folder, 'dist', 'b.js'), 'b');
    expect(await describeFolder(folder, ctx)).toMatchObject({ exists: true, isGit: false, firstCommitFiles: 1, tooLarge: false });
    expect(existsSync(join(folder, '.git'))).toBe(false);
  });

  it('still counts a folder that holds a repository with no commit yet, as a parent of new projects often does', async () => {
    const parent = join(dir, 'parent');
    mkdirSync(join(parent, 'started'), { recursive: true });
    execFileSync('git', ['init', '-q', join(parent, 'started')]);
    writeFileSync(join(parent, 'notes.md'), 'n');
    const info = await describeFolder(parent, ctx);
    expect(info).toMatchObject({ exists: true, isGit: false, tooLarge: false });
    expect(info.firstCommitFiles).toBeGreaterThanOrEqual(1);
  });

  it('describes a folder that does not exist', async () => {
    expect(await describeFolder(join(dir, 'nope'), ctx)).toMatchObject({ exists: false, isGit: false });
  });
});

describe('createFirstProject: existing', () => {
  it('preserves imported files and new Git history when registration committed before a lost response', async () => {
    const folder = join(dir, 'preserved-import'); mkdirSync(folder);
    writeFileSync(join(folder, 'records.csv'), 'id,name\n1,Fictional\n');
    const register = rt.projects.registerExisting.bind(rt.projects);
    vi.spyOn(rt.projects, 'registerExisting').mockImplementation(async (...args) => {
      await register(...args); throw new DomainError('conflict', verbatim('Lost import response'));
    });
    await expect(createFirstProject({ mode: 'existing', path: folder, initGit: true }, ctx, 't')).rejects.toMatchObject({ code: 'conflict' });
    expect(rt.projects.list()).toHaveLength(1);
    expect(existsSync(join(folder, '.git'))).toBe(true);
    expect(readFileSync(join(folder, 'records.csv'), 'utf8')).toBe('id,name\n1,Fictional\n');
  });

  it.each(['new', 'existing'] as const)('reports an unchanged project when %s input is rejected before registration', async mode => {
    const input = mode === 'new' ? { mode, name: 'No creation', location: 'relative/path' } : { mode, path: 'relative/path' };
    await expect(createFirstProject(input, ctx, 't')).rejects.toMatchObject({ code: 'validation_error', details: { creationOutcome: 'not_started' } });
    expect(rt.projects.list()).toHaveLength(0);
  });

  it('keeps an imported repository and uncommitted work intact when lead selection fails during registration', async () => {
    await rt.setup.complete('t');
    const orion = rt.agents.list().find((a) => a.name === 'Orion')!;
    const repo = await makeRepo(dir);
    writeFileSync(join(repo, 'local.txt'), 'Preserve my uncommitted work.');
    const before = await subjects(repo);
    const register = rt.projects.register.bind(rt.projects);
    vi.spyOn(rt.projects, 'register').mockImplementation(async (...args) => {
      rt.agents.update(orion.id, { active: false }, 'concurrent');
      return register(...args);
    });
    await expect(createFirstProject({ mode: 'existing', path: repo, projectLead: { agentId: orion.id, autonomy: 'autonomous', instructions: 'Own the work.' } }, { ...ctx, agents: rt.agents, projectLead: rt.projectLead }, 't')).rejects.toMatchObject({ code: 'validation_error' });
    expect(rt.projects.list({ includeArchived: true })).toHaveLength(0);
    expect(await subjects(repo)).toEqual(before);
    expect(readFileSync(join(repo, 'local.txt'), 'utf8')).toBe('Preserve my uncommitted work.');
    expect(rt.events.readAfter().some((e) => e.type === 'project.registered')).toBe(false);
  });
  it('saves the selected project lead when importing an existing repository', async () => {
    await rt.setup.complete('t');
    const orion = rt.agents.list().find((a) => a.name === 'Orion')!;
    const repo = await makeRepo(dir);
    const before = await subjects(repo);
    const created = await createFirstProject({ mode: 'existing', path: repo, projectLead: { agentId: orion.id, autonomy: 'approval', instructions: 'Keep the existing conventions.' } }, { ...ctx, agents: rt.agents, projectLead: rt.projectLead }, 't');
    expect(rt.projectLead.get(created.project.id)).toMatchObject({ configured: true, available: true, policy: { agentId: orion.id, autonomy: 'approval' } });
    expect(await subjects(repo)).toEqual(before);
  });
  it('adds an existing non-Git folder only when asked', async () => {
    const folder = join(dir, 'plain');
    mkdirSync(folder);
    writeFileSync(join(folder, 'a.js'), 'a');
    writeFileSync(join(folder, '.env'), 'SECRET=1');
    await expect(createFirstProject({ mode: 'existing', path: folder }, ctx, 't'))
      .rejects.toMatchObject({ code: 'validation_error', message: 'Set up Git in this folder to continue' });
    const created = await createFirstProject({ mode: 'existing', path: folder, initGit: true }, ctx, 't');
    expect(await subjects(folder)).toEqual(['Start tracking with Orqestria']);
    expect(await tracked(folder)).toEqual(['.gitignore', 'a.js']);
    expect(readFileSync(join(folder, '.gitignore'), 'utf8')).toBe('node_modules/\nvendor/\n.env\n.env.*\ndist/\nbuild/\n.DS_Store\n*.log\n');
    expect(created.project.name).toBe('plain');
  });

  it('keeps an existing .gitignore', async () => {
    const folder = join(dir, 'kept');
    mkdirSync(folder);
    writeFileSync(join(folder, '.gitignore'), 'secret.txt\n');
    writeFileSync(join(folder, 'secret.txt'), 's');
    writeFileSync(join(folder, 'a.js'), 'a');
    await createFirstProject({ mode: 'existing', path: folder, initGit: true, name: 'Kept' }, ctx, 't');
    expect(readFileSync(join(folder, '.gitignore'), 'utf8')).toBe('secret.txt\n');
    expect(await tracked(folder)).toEqual(['.gitignore', 'a.js']);
  });

  it('installs detected templates for an existing folder', async () => {
    const repo = await makeRepo(dir);
    writeFileSync(join(repo, 'artisan'), '#!/usr/bin/env php\n');
    expect((await describeFolder(repo, ctx)).templates).toEqual([{ id: 'laravel', name: 'Laravel' }]);
    const created = await createFirstProject({ mode: 'existing', path: repo, description: 'Our CRM' }, ctx, 't');
    expect(created.templateIds).toEqual(['laravel']);
    expect(created.briefId).not.toBeNull();
  });
});

describe('where an existing folder may be added', () => {
  it('starts imported projects in monitoring before registration is published and preserves later choices', async () => {
    rt.security.setMode('auto_fix', 't');
    const repo = await makeRepo(dir);
    const publishedModes: unknown[] = [];
    const unsubscribe = rt.events.subscribe((event) => {
      if (event.type === 'project.registered' && event.projectId) {
        publishedModes.push([rt.security.mode(event.projectId), rt.errorTracking.settings(event.projectId).mode]);
      }
    });
    const created = await createFirstProject({ mode: 'existing', path: repo }, ctx, 't');
    unsubscribe();
    expect(publishedModes).toEqual([['monitor', 'monitor']]);
    expect(rt.errorTracking.settings(created.project.id)).toMatchObject({ enabled: true, mode: 'monitor' });
    expect(rt.security.mode(created.project.id)).toBe('monitor');
    expect(rt.security.mode()).toBe('auto_fix');
    expect(rt.projects.get(created.project.id).settings).toMatchObject({ securityMode: 'monitor', errorTrackingMode: 'monitor' });

    rt.errorTracking.configure(created.project.id, { mode: 'auto_fix' }, 't');
    rt.security.setProjectMode(created.project.id, 'auto_investigate', 't');
    await createFirstProject({ mode: 'existing', path: await makeRepo(dir, 'second') }, ctx, 't');
    expect(rt.errorTracking.settings(created.project.id).mode).toBe('auto_fix');
    expect(rt.security.mode(created.project.id)).toBe('auto_investigate');
    expect((await git(repo, ['status', '--porcelain'])).stdout).toBe('');
  });

  it('refuses a subfolder of a repository and names the repository', async () => {
    const repo = await makeRepo(dir);
    const sub = join(repo, 'apps', 'web');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, 'index.js'), 'x');
    const info = await describeFolder(sub, ctx);
    expect(info).toMatchObject({ isGit: false, insideRepository: realpathSync(repo), firstCommitFiles: null });
    await expect(createFirstProject({ mode: 'existing', path: sub, initGit: true }, ctx, 't'))
      .rejects.toMatchObject({ code: 'validation_error', message: `This folder is inside the Git repository at ${realpathSync(repo)}. Add the repository itself.` });
    expect(existsSync(join(sub, '.git'))).toBe(false);
  });

  it("refuses a folder holding Orqestria's data without counting or writing", async () => {
    const info = await describeFolder(dir, ctx);
    expect(info.blocked).toBe("This folder contains Orqestria's own data folder. Choose a project folder inside it instead.");
    expect(info.firstCommitFiles).toBeNull();
    await expect(createFirstProject({ mode: 'existing', path: dir, initGit: true }, ctx, 't')).rejects.toMatchObject({ code: 'forbidden_path' });
    expect(existsSync(join(dir, '.git'))).toBe(false);
  });

  it('removes what it wrote when adding the folder fails', async () => {
    const folder = join(dir, 'plain');
    mkdirSync(folder);
    writeFileSync(join(folder, 'a.js'), 'a');
    const failing = Object.assign(Object.create(rt.projects), { register: async () => { throw new DomainError('conflict', verbatim('Registration failed')); } });
    await expect(createFirstProject({ mode: 'existing', path: folder, initGit: true }, { ...ctx, projects: failing }, 't')).rejects.toThrow('Registration failed');
    expect(existsSync(join(folder, '.git'))).toBe(false);
    expect(existsSync(join(folder, '.gitignore'))).toBe(false);
    expect(existsSync(join(folder, 'a.js'))).toBe(true);
  });

  it('keeps .env and node_modules out even when the folder has its own .gitignore', async () => {
    const folder = join(dir, 'partial');
    mkdirSync(join(folder, 'node_modules', 'x'), { recursive: true });
    writeFileSync(join(folder, '.gitignore'), '.DS_Store\n');
    writeFileSync(join(folder, '.env'), 'SECRET=1');
    writeFileSync(join(folder, 'node_modules', 'x', 'i.js'), 'i');
    writeFileSync(join(folder, 'a.js'), 'a');
    expect((await describeFolder(folder, ctx)).firstCommitFiles).toBe(2);
    await createFirstProject({ mode: 'existing', path: folder, initGit: true }, ctx, 't');
    expect(await tracked(folder)).toEqual(['.gitignore', 'a.js']);
    expect(readFileSync(join(folder, '.gitignore'), 'utf8')).toBe('.DS_Store\n');
  });
});
