import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RepositoryProjects } from '../src/catalog/repositoryProjects.ts';
import { RepositoryDirectory } from '../src/catalog/repositoryDirectory.ts';
import { digest, type Bundle } from '../src/catalog/bundle.ts';
import { FOUNDATION_REPOSITORIES, PROJECT_FOUNDATIONS } from '../src/catalog/projectFoundationDefinitions.ts';
import { DEFAULT_TEAM, seedDefaultMember } from '../src/defaultTeam.ts';
import { git } from '../src/git.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, plainGit, scratchDir } from './helpers.ts';

vi.hoisted(() => {
  process.env.GIT_CEILING_DIRECTORIES = new URL('../../../.scratch', import.meta.url).pathname;
});
const dirs: string[] = [], runtimes: Runtime[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const runtime of runtimes.splice(0)) runtime.close();
  // Retain database fixtures for recovery; only close their connections.
  dirs.length = 0;
});

function setup(run?: typeof git) {
  const dir = scratchDir(); dirs.push(dir);
  const runtime = makeRuntime(dir); runtimes.push(runtime);
  const service = new RepositoryProjects(runtime, run);
  runtime.repositoryProjects = service;
  return { dir, runtime, service };
}

/** Only the test transport redirects the trusted URL to a local Git fixture. No HTTP field can do this. */
function fixtureTransport(source: string, clones: string[] = []): typeof git {
  return async (cwd, args, options) => {
    const clone = args.indexOf('clone');
    if (clone < 0) return git(cwd, args, options);
    const url = args.at(-2)!;
    clones.push(url);
    expect(url).toMatch(/^https:\/\/github\.com\//);
    return git(cwd, [ ...args.slice(0, clone), '-c', 'protocol.file.allow=always', ...args.slice(clone, -2), source, args.at(-1)! ], options);
  };
}

describe('curated repository projects', () => {
  it('previews and clones a newly published repository with its pinned portable team', async () => {
    const { dir, runtime } = setup();
    const source = await makeRepo(dir, 'fresh-source'), clones: string[] = [];
    const published = { slug: 'new-business-starter', name: 'New Business Starter', kind: 'starter', repoUrl: 'https://github.com/example/new-business-starter', categoryIds: ['new-category'], stack: ['TypeScript'], licenseLabel: 'MIT', archived: false, defaultBranch: 'main', checkedAt: '2026-10-26', sourceUrls: [], summary: 'New business system', why: 'Fits a new business domain', businessFit: [], limitations: [], gettingStarted: '', url: 'https://orqestria.com/en/catalog/repositories/new-business-starter', markdownUrl: 'https://orqestria.com/catalog/repositories/new-business-starter.md', startProjectUrl: 'orqestria://catalog/project?repository=new-business-starter', recommendedTeam: { package: { slug: 'new-business-team', version: '1.0.0' }, members: [{ name: 'Remote specialist', role: 'New business expert' }] } };
    const directory = new RepositoryDirectory({ fetch: vi.fn(async () => new Response(JSON.stringify({ schemaVersion: 1, locale: 'en', checkedAt: '2026-10-26', categories: [], repository: published }), { headers: { 'content-type': 'application/json' } })) });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'), hash = digest(png);
    const bundle: Bundle = { format: 'orqestria.bundle', schemaVersion: 1, package: { id: 'new-business-team', version: '1.0.0', kind: 'team', root: 'team', name: 'Published team', description: '', readme: '', requirements: [] }, entities: {
      agents: [{ id: 'new-expert', version: '1.0.0', profile: { name: 'Remote specialist', role: 'New business expert', provider: 'codex' }, avatar: { blob: hash, mediaType: 'image/png' }, skills: [] }],
      teams: [{ id: 'team', version: '1.0.0', name: 'Published team', description: '', agentIds: ['new-expert'] }], skills: [], workflows: [], projects: [],
    }, blobs: { [hash]: png.toString('base64') } };
    const actualPreview = runtime.catalog.preview.bind(runtime.catalog);
    const previewPackage = vi.spyOn(runtime.catalog, 'preview').mockImplementation(() => actualPreview({ bundle }));
    const install = vi.spyOn(runtime.catalog, 'install');
    const service = new RepositoryProjects(runtime, fixtureTransport(source, clones), { directory, catalog: runtime.catalog });
    const preview = await service.preview(published.slug);
    expect(preview).toMatchObject({ previewId: expect.any(String), repository: { id: published.slug, repoUrl: published.repoUrl }, agents: [{ name: 'Remote specialist' }] });
    expect(previewPackage).toHaveBeenCalledWith({ slug: 'new-business-team', version: '1.0.0' });
    const created = await service.create(published.slug, { name: 'New system', parentPath: dir, previewId: preview.previewId }, 'owner');
    expect(clones).toEqual([published.repoUrl]);
    expect(install).toHaveBeenCalledWith({ previewId: expect.any(String), confirm: true }, 'owner');
    expect(runtime.projects.get(created.projectId).settings.catalogTeamId).toBe(runtime.catalog.library().teams[0]!.id);
    expect(runtime.agents.listForProject(created.projectId).map(agent => agent.name)).toEqual(expect.arrayContaining(['Remote specialist', 'Bram', 'Yara']));
    published.repoUrl = 'https://github.com/example/replaced-source';
    await expect(service.create(published.slug, { name: 'Changed source', parentPath: dir, previewId: preview.previewId }, 'owner')).rejects.toMatchObject({ code: 'conflict' });
    expect(clones).toHaveLength(1);
  });
  it('previews all trusted sources with deterministic category teams and no mutation', async () => {
    const { service, runtime } = setup(vi.fn());
    for (const [id, source] of Object.entries(FOUNDATION_REPOSITORIES)) {
      const preview = await service.preview(id);
      const category = PROJECT_FOUNDATIONS.find((item) => (item.repositoryIds as readonly string[]).includes(id))!;
      expect(preview.repository).toEqual({ id, name: source.name, repoUrl: source.url, categoryId: category.id, kind: 'kind' in source ? source.kind : 'application' });
      expect(preview.agents.map((agent) => agent.name)).toEqual([...new Set([...('agents' in source ? source.agents : category.agents), 'Bram', 'Yara'])]);
      expect(preview.agents.every((agent) => agent.role.length > 5)).toBe(true);
      expect(preview.agents.every((agent) => !agent.available && agent.enabled === null)).toBe(true);
    }
    expect(runtime.agents.list()).toEqual([]);
    expect(runtime.projects.list()).toEqual([]);
    await expect(service.preview('__proto__')).rejects.toThrow();
    await expect(service.preview('https://other.example/repo')).rejects.toThrow();
  });

  it('normalizes the home-relative parent and rejects invalid lead selections before cloning', async () => {
    const { dir, runtime } = setup();
    const source = await makeRepo(dir, 'source');
    const clones: string[] = [];
    const service = new RepositoryProjects(runtime, fixtureTransport(source, clones), { home: dir });
    await expect(service.create('kanboard', { name: 'Invalid lead', parentPath: '~', projectLead: { agentId: 'missing', autonomy: 'auto', instructions: '' } }, 'owner')).rejects.toMatchObject({ code: 'validation_error' });
    expect(clones).toEqual([]);
    const { projectId } = await service.create('kanboard', { name: 'Home project', parentPath: '~', description: '  Our task board  ' }, 'owner');
    expect(runtime.projects.get(projectId).repoPath).toBe(join(dir, 'home-project'));
    expect(runtime.knowledge.brief(projectId)?.content).toBe('Our task board\n');
    const fullBrief = 'Project goal. '.repeat(1400);
    const longBrief = await service.create('kanboard', { name: 'Detailed brief', parentPath: '~', description: fullBrief }, 'owner');
    expect(runtime.knowledge.brief(longBrief.projectId)?.content).toBe(fullBrief.trim() + '\n');
  });

  it('clones complete history and the upstream default branch, creates only missing members and registers their exact identities', async () => {
    const { dir, runtime, service } = setup();
    const source = await makeRepo(dir, 'source');
    await git(source, ['branch', '-m', 'upstream-default']);
    writeFileSync(join(source, 'package.json'), JSON.stringify({ scripts: { postinstall: 'touch SHOULD-NOT-EXIST' } }));
    writeFileSync(join(source, '.gitattributes'), '*.md filter=sentinel\n');
    await git(source, ['add', '.']);
    await git(source, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'second']);
    const clones: string[] = [];
    runtime.repositoryProjects = new RepositoryProjects(runtime, fixtureTransport(source, clones));
    const orion = seedDefaultMember(runtime, DEFAULT_TEAM.find((agent) => agent.name === 'Orion')!, 'test');
    runtime.agents.update(orion.id, { name: 'My architect', role: 'My role', active: false, persona: { expertise: 'Preserve me' } }, 'owner');
    const renamed = runtime.agents.get(orion.id);
    const impostor = runtime.agents.create({ name: 'Axel', role: 'Custom unrelated agent', provider: 'codex' }, 'owner');
    const preview = await runtime.repositoryProjects.preview('krayin');
    expect(preview.agents[0]).toMatchObject({ id: orion.id, name: 'My architect', role: 'My role', available: true, enabled: false });
    expect(preview.agents[1]).toMatchObject({ name: 'Axel', available: false });
    const { projectId } = await runtime.repositoryProjects.create('krayin', { name: 'Saját CRM', parentPath: dir }, 'test');
    const project = runtime.projects.get(projectId), destination = join(dir, 'sajat-crm');
    expect(project.repoPath).toBe(destination);
    expect(project.name).toBe('Saját CRM');
    expect(project.defaultBranch).toBe('upstream-default');
    expect((await git(destination, ['rev-list', '--count', 'HEAD'])).stdout.trim()).toBe('2');
    expect((await git(destination, ['rev-parse', 'HEAD'])).stdout).toBe((await git(source, ['rev-parse', 'HEAD'])).stdout);
    expect(readFileSync(join(destination, 'README.md'), 'utf8')).toBe('# test repository\n');
    expect(existsSync(join(destination, 'node_modules'))).toBe(false);
    expect(existsSync(join(destination, 'SHOULD-NOT-EXIST'))).toBe(false);
    expect(runtime.agents.get(orion.id)).toEqual(renamed);
    const selected = (project.settings.catalogRepository as { agentIds: string[] }).agentIds;
    expect(selected).toHaveLength(5);
    expect(selected).toContain(orion.id);
    expect(selected).not.toContain(impostor.id);
    expect(project.settings.inactiveAgentIds).toEqual([impostor.id]);
    // Left out of the starting team, not refused: the project's lead may still staff it.
    expect(runtime.agents.staffInProject(project.id, [impostor.id], 'agent:lead').keptOff).toEqual([]);
    expect(runtime.agents.list()).toHaveLength(6);
    expect(clones).toEqual([FOUNDATION_REPOSITORIES.krayin.url]);
    expect((await service.preview('krayin')).agents.every((agent) => agent.available)).toBe(true);
  });

  it.each([
    ['laravel-vue', ['Orion', 'Lara', 'Vera', 'Yara', 'Bram']],
    ['ignite', ['Orion', 'Finn', 'Mira', 'Otto', 'Yara', 'Bram']],
    ['wails', ['Dex', 'Leo', 'Otto', 'Yara', 'Bram']],
  ] as const)('assigns the %s stack team rather than a generic category team', async (slug, expected) => {
    const { dir, runtime } = setup();
    const source = await makeRepo(dir, 'source');
    const service = new RepositoryProjects(runtime, fixtureTransport(source));
    const { projectId } = await service.create(slug, { name: 'Stack specific', parentPath: dir }, 'test');
    const selection = runtime.projects.get(projectId).settings.catalogRepository as { agentIds: string[] };
    expect(selection.agentIds.map((id) => runtime.agents.get(id).name)).toEqual(expected);
    expect((await service.preview(slug)).agents.map((agent) => agent.name)).toEqual(expected);
    expect(runtime.workItems.list(projectId)).toEqual([]);
    expect(existsSync(join(dir, 'stack-specific', 'node_modules'))).toBe(false);
  });

  it('rejects unknown sources, existing destinations, nested repositories, data paths and symbolic links without changing files', async () => {
    const calls: string[][] = [];
    const run: typeof git = async (cwd, args, options) => { calls.push(args); return git(cwd, args, options); };
    const { dir, runtime, service } = setup(run);
    await expect(service.create('unknown', { name: 'Unknown', parentPath: dir }, 'test')).rejects.toMatchObject({ code: 'not_found' });
    expect(calls).toEqual([]);
    const existing = join(dir, 'existing'); mkdirSync(existing); writeFileSync(join(existing, 'keep.txt'), 'untouched');
    await expect(service.create('krayin', { name: 'Existing', parentPath: dir }, 'test')).rejects.toMatchObject({ code: 'conflict' });
    expect(readFileSync(join(existing, 'keep.txt'), 'utf8')).toBe('untouched');
    const nested = await makeRepo(dir, 'nested');
    await expect(service.create('krayin', { name: 'Inner', parentPath: nested }, 'test')).rejects.toMatchObject({ code: 'forbidden_path' });
    await expect(service.create('krayin', { name: 'Forbidden', parentPath: runtime.config.home }, 'test')).rejects.toMatchObject({ code: 'forbidden_path' });
    const link = join(dir, 'parent-link'); symlinkSync(existing, link);
    await expect(service.create('krayin', { name: 'Linked', parentPath: link }, 'test')).rejects.toMatchObject({ code: 'forbidden_path' });
    symlinkSync(existing, join(dir, 'symlink-target'));
    await expect(service.create('krayin', { name: 'Symlink target', parentPath: dir }, 'test')).rejects.toMatchObject({ code: 'conflict' });
    expect(calls.some((args) => args.includes('clone'))).toBe(false);
    expect(runtime.projects.list()).toEqual([]);
    expect(runtime.agents.list()).toEqual([]);
  });

  it('checks out source without executing host filters, hooks, templates, dependency scripts or submodules', async () => {
    const { dir, runtime } = setup();
    const source = await makeRepo(dir, 'source');
    const marker = join(dir, 'host-program-ran'), hostConfig = join(dir, 'host-gitconfig');
    const hooks = join(dir, 'hooks'), template = join(dir, 'template');
    mkdirSync(hooks); mkdirSync(template);
    writeFileSync(join(hooks, 'post-checkout'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o700 });
    writeFileSync(join(template, 'HOST-TEMPLATE'), 'must not enter the clone');
    await git(dir, ['config', '--file', hostConfig, 'core.hooksPath', hooks]);
    await git(dir, ['config', '--file', hostConfig, 'init.templateDir', template]);
    await git(dir, ['config', '--file', hostConfig, 'filter.sentinel.smudge', `touch '${marker}'; cat`]);
    await git(dir, ['config', '--file', hostConfig, 'filter.sentinel.required', 'true']);
    writeFileSync(join(source, '.gitattributes'), '*.md filter=sentinel\n');
    writeFileSync(join(source, '.gitmodules'), '[submodule "ignored"]\n path = ignored\n url = ext::false\n');
    await git(source, ['add', '.']);
    const head = (await git(source, ['rev-parse', 'HEAD'])).stdout.trim();
    await git(source, ['update-index', '--add', '--cacheinfo', `160000,${head},ignored`]);
    await git(source, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'program fixtures']);
    rmSync(join(source, 'README.md'));
    expect(plainGit(source, ['checkout', '--', 'README.md'], { GIT_CONFIG_GLOBAL: hostConfig }).status).toBe(0);
    expect(existsSync(marker)).toBe(true); // The fixture filter is executable when the protection is absent.
    rmSync(marker);
    const transport = fixtureTransport(source);
    const run: typeof git = (cwd, args, options) => transport(cwd, args, {
      ...options,
      // Simulate a machine with this global config; the production operation's isolation takes precedence.
      env: { GIT_CONFIG_GLOBAL: hostConfig, ...options?.env },
    });
    const service = new RepositoryProjects(runtime, run);
    const { projectId } = await service.create('krayin', { name: 'Protected', parentPath: dir }, 'test');
    const path = runtime.projects.get(projectId).repoPath;
    expect(readFileSync(join(path, 'README.md'), 'utf8')).toBe('# test repository\n');
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(path, '.git', 'HOST-TEMPLATE'))).toBe(false);
    expect(existsSync(join(path, 'ignored', '.git'))).toBe(false);
    expect(existsSync(join(path, 'node_modules'))).toBe(false);
  });

  it('cleans only its failed clone and leaves a concurrent replacement untouched', async () => {
    let replace = false;
    const run: typeof git = async (cwd, args, options) => {
      if (!args.includes('clone')) return git(cwd, args, options);
      writeFileSync(join(cwd, 'partial'), 'cloned bytes');
      if (replace) {
        renameSync(cwd, `${cwd}-moved`); mkdirSync(cwd); writeFileSync(join(cwd, 'keep'), 'owner replacement');
      }
      throw new Error('Simulated transfer failure');
    };
    const { dir, runtime, service } = setup(run);
    await expect(service.create('krayin', { name: 'Failed', parentPath: dir }, 'test')).rejects.toMatchObject({ code: 'git_error' });
    expect(existsSync(join(dir, 'failed'))).toBe(false);
    replace = true;
    await expect(service.create('krayin', { name: 'Replaced', parentPath: dir }, 'test')).rejects.toMatchObject({ code: 'git_error' });
    expect(readFileSync(join(dir, 'replaced', 'keep'), 'utf8')).toBe('owner replacement');
    expect(runtime.projects.list()).toEqual([]);
    expect(runtime.agents.list()).toEqual([]);
  });

  it('rolls project, new agents and assignment back together on registration failure', async () => {
    const { dir, runtime } = setup();
    const source = await makeRepo(dir, 'source');
    const service = new RepositoryProjects(runtime, fixtureTransport(source));
    vi.spyOn(runtime.projects, 'update').mockImplementation(() => { throw new Error('assignment failed'); });
    await expect(service.create('krayin', { name: 'Atomic', parentPath: dir }, 'test')).rejects.toMatchObject({ code: 'git_error' });
    expect(runtime.projects.list()).toEqual([]);
    expect(runtime.agents.list()).toEqual([]);
    expect(existsSync(join(dir, 'atomic'))).toBe(false);
    expect(runtime.events.readAfter().filter((event) => ['project.registered', 'agent.created'].includes(event.type))).toEqual([]);
  });

  it('keeps a concurrently registered checkout but does not report it as this request\'s completed team assignment', async () => {
    const { dir, runtime } = setup();
    const source = await makeRepo(dir, 'source');
    const register = runtime.projects.register.bind(runtime.projects);
    vi.spyOn(runtime.projects, 'register').mockImplementation(async (...args) => {
      await register({ repoPath: args[0].repoPath, name: 'Concurrent owner project' }, 'owner');
      return register(...args);
    });
    const service = new RepositoryProjects(runtime, fixtureTransport(source));
    await expect(service.create('krayin', { name: 'Concurrent', parentPath: dir }, 'test')).rejects.toMatchObject({ code: 'conflict' });
    expect(runtime.projects.list()).toHaveLength(1);
    expect(runtime.projects.list()[0]!.settings.catalogRepository).toBeUndefined();
    expect(readFileSync(join(dir, 'concurrent', 'README.md'), 'utf8')).toBe('# test repository\n');
    expect(runtime.agents.list()).toEqual([]);
  });

  it('does not register a replacement checkout swapped in during asynchronous registration validation', async () => {
    const { dir, runtime } = setup();
    const source = await makeRepo(dir, 'source');
    const replacement = await makeRepo(dir, 'replacement');
    writeFileSync(join(replacement, 'owner-file'), 'keep this');
    const register = runtime.projects.register.bind(runtime.projects);
    vi.spyOn(runtime.projects, 'register').mockImplementation(async (...args) => {
      renameSync(args[0].repoPath, `${args[0].repoPath}-moved`);
      renameSync(replacement, args[0].repoPath);
      return register(...args);
    });
    const service = new RepositoryProjects(runtime, fixtureTransport(source));
    await expect(service.create('krayin', { name: 'Swapped', parentPath: dir }, 'test')).rejects.toMatchObject({ code: 'conflict' });
    expect(runtime.projects.list()).toEqual([]);
    expect(runtime.agents.list()).toEqual([]);
    expect(readFileSync(join(dir, 'swapped', 'owner-file'), 'utf8')).toBe('keep this');
  });

  it('returns its own committed project after an observer error without deleting the checkout', async () => {
    const { dir, runtime } = setup();
    const source = await makeRepo(dir, 'source');
    const register = runtime.projects.register.bind(runtime.projects);
    vi.spyOn(runtime.projects, 'register').mockImplementation(async (...args) => {
      await register(...args);
      throw new Error('An after-commit observer failed');
    });
    const service = new RepositoryProjects(runtime, fixtureTransport(source));
    const { projectId } = await service.create('krayin', { name: 'Saved', parentPath: dir }, 'test');
    expect(runtime.projects.get(projectId).settings.catalogRepository).toMatchObject({ id: 'krayin' });
    expect(readFileSync(join(dir, 'saved', 'README.md'), 'utf8')).toBe('# test repository\n');
    expect(runtime.agents.list()).toHaveLength(5);
  });

  it('authenticates previews and creation, rejects URL/team injection and replays the same successful intent without another clone', async () => {
    const { dir, runtime } = setup();
    const source = await makeRepo(dir, 'source'), clones: string[] = [];
    runtime.repositoryProjects = new RepositoryProjects(runtime, fixtureTransport(source, clones));
    const server = createHttpServer(runtime, { token: 'repository-project-test-owner' });
    await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/catalog/repositories/krayin`;
    const lead = runtime.agents.create({ name: 'Chosen lead', role: 'Coordinator', provider: 'codex' }, 'owner');
    const body = { name: 'HTTP project', parentPath: dir, description: 'Build an accessible CRM for our sales team.', projectLead: { agentId: lead.id, autonomy: 'approval', instructions: 'Ask before production changes.' } };
    const headers = { Authorization: 'Bearer repository-project-test-owner', 'Content-Type': 'application/json' };
    const post = (payload: unknown, key?: string) => fetch(`${base}/projects`, {
      method: 'POST', headers: { ...headers, ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(payload),
    });
    try {
      expect((await fetch(base)).status).toBe(401);
      expect((await fetch(`${base}/projects`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status).toBe(401);
      const preview = await fetch(base, { headers: { ...headers, 'Accept-Language': 'hu' } });
      expect(preview.status).toBe(200);
      expect((await preview.json() as { agents: Array<{ role: string }> }).agents[0]!.role).toBe('Architekt és backend fejlesztő');
      expect((await post(body)).status).toBe(400);
      expect((await post({ ...body, repoUrl: 'https://example.com/bad', agentIds: ['custom'] }, 'bad-injection-1')).status).toBe(400);
      const first = await post(body, 'repository-project-intent');
      expect(first.status).toBe(201);
      const result = await first.json();
      const replay = await post(body, 'repository-project-intent');
      expect(replay.status).toBe(201);
      expect(replay.headers.get('Idempotent-Replay')).toBe('true');
      expect(await replay.json()).toEqual(result);
      expect((await post({ ...body, name: 'Changed' }, 'repository-project-intent')).status).toBe(409);
      expect(runtime.projects.list()).toHaveLength(1);
      expect(clones).toHaveLength(1);
      const project = runtime.projects.list()[0]!;
      expect(runtime.knowledge.brief(project.id)?.content).toBe(body.description + '\n');
      expect(runtime.projectLead.get(project.id).policy).toMatchObject(body.projectLead);
      expect(runtime.agents.listForProject(project.id).map(agent => agent.id)).toContain(lead.id);
      expect(project.settings.foundationExperts).toEqual({ agentIds: expect.arrayContaining(runtime.agents.list().filter(agent => ['Bram', 'Yara'].includes(agent.name)).map(agent => agent.id)) });
      expect((await post({ ...body, description: 'A different brief' }, 'repository-project-intent')).status).toBe(409);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});
