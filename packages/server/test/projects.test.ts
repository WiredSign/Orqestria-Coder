import { mkdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultForbiddenRoots } from '../src/config.ts';
import { loadOrCreateToken } from '../src/auth.ts';
import { git } from '../src/git.ts';
import { createHttpServer } from '../src/http.ts';
import { withLocale } from '../src/locale.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime | undefined;

beforeEach(() => {
  dir = scratchDir();
  rt = undefined;
});

afterEach(() => {
  rt?.close();
  cleanup(dir);
});

describe('ProjectRegistry', () => {
  it('imports through the API in monitoring, persists it, and lets the person change only that project', async () => {
    rt = makeRuntime(dir);
    const repo = await makeRepo(dir);
    rt.security.setMode('auto_fix', 'test');
    const token = loadOrCreateToken(rt.config.tokenPath);
    const server = createHttpServer(rt, { token });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as { port: number };
    const request = (path: string, method: string, body: unknown) => fetch(`http://127.0.0.1:${address.port}${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify(body),
    });
    let projectId: string;
    try {
      const response = await request('/api/projects', 'POST', { repoPath: repo, settings: { custom: 'keep' } });
      expect(response.status).toBe(201);
      const project = await response.json() as { id: string; settings: Record<string, unknown> };
      projectId = project.id;
      expect(project.settings).toMatchObject({ custom: 'keep', securityMode: 'monitor', errorTrackingMode: 'monitor' });
      expect(rt.errorTracking.settings(projectId)).toMatchObject({ enabled: true, mode: 'monitor' });
      const changed = await request(`/api/projects/${projectId}/security-mode`, 'PUT', { mode: 'auto_investigate' });
      expect(changed.status).toBe(200);
      expect(await changed.json()).toMatchObject({ mode: 'auto_fix', projectModes: { [projectId]: 'auto_investigate' } });
      expect(rt.projects.get(projectId).settings.custom).toBe('keep');
      expect((await request(`/api/projects/${projectId}/security-mode`, 'PUT', { mode: 'invalid' })).status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    rt.close();
    rt = makeRuntime(dir);
    expect(rt.security.mode(projectId)).toBe('auto_investigate');
    expect(rt.errorTracking.settings(projectId).mode).toBe('monitor');
  });

  it('registers a repository root and records an event', async () => {
    rt = makeRuntime(dir);
    const repo = await makeRepo(dir);
    const project = await rt!.projects.register({ repoPath: repo, name: 'My API' }, 'gabor');
    expect(project).toMatchObject({ name: 'My API', defaultBranch: 'main', status: 'active' });
    expect(rt!.events.readAfter({ projectId: project.id })[0]).toMatchObject({ type: 'project.registered', actor: 'gabor', projectSeq: 1 });
    expect(rt!.events.readAfter({ projectId: project.id })[0]!.payload).not.toHaveProperty('existing');
    expect(rt!.projects.list().map((p) => p.id)).toEqual([project.id]);
  });

  it('says on the registration that a folder with its own code came in', async () => {
    rt = makeRuntime(dir);
    const repo = await makeRepo(dir);
    const project = await rt!.projects.registerExisting({ repoPath: repo }, 'gabor');
    expect(rt!.events.readAfter({ projectId: project.id })[0]!.payload).toMatchObject({ existing: true });
  });

  it('takes the default branch from origin/HEAD when HEAD is detached', async () => {
    rt = makeRuntime(dir);
    const repo = await makeRepo(dir);
    await git(repo, ['branch', 'master']);
    await git(repo, ['update-ref', 'refs/remotes/origin/master', 'HEAD']);
    await git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/master']);
    await git(repo, ['checkout', '-q', '--detach']);
    const project = await rt!.projects.register({ repoPath: repo }, 't');
    expect(project.defaultBranch).toBe('master');
  });

  it('falls back to an existing main or master when HEAD is detached and there is no origin/HEAD', async () => {
    rt = makeRuntime(dir);
    const repo = await makeRepo(dir);
    await git(repo, ['branch', '-m', 'main', 'master']);
    await git(repo, ['checkout', '-q', '--detach']);
    const project = await rt!.projects.register({ repoPath: repo }, 't');
    expect(project.defaultBranch).toBe('master');
  });

  it('refuses a repository whose default branch it cannot find, without touching it', async () => {
    rt = makeRuntime(dir);
    const repo = await makeRepo(dir);
    await git(repo, ['branch', '-m', 'main', 'dev']);
    await git(repo, ['checkout', '-q', '--detach']);
    await expect(rt!.projects.register({ repoPath: repo }, 't')).rejects.toMatchObject({ code: 'validation_error', message: expect.stringContaining('default branch') });

    const empty = join(dir, 'empty');
    mkdirSync(empty);
    await git(empty, ['init', '-q', '-b', 'main']);
    await expect(rt!.projects.register({ repoPath: empty }, 't')).rejects.toMatchObject({ code: 'validation_error', message: expect.stringContaining('no commits') });

    expect(rt!.projects.list()).toHaveLength(0);
    expect((await git(repo, ['branch', '--list'])).stdout).toContain('dev');
  });

  it('rejects the same repository twice, a non-repository and a subfolder', async () => {
    rt = makeRuntime(dir);
    const repo = await makeRepo(dir);
    await rt!.projects.register({ repoPath: repo }, 't');
    await expect(rt!.projects.register({ repoPath: repo }, 't')).rejects.toMatchObject({ code: 'conflict' });

    const plain = join(dir, 'plain');
    mkdirSync(plain);
    await expect(rt!.projects.register({ repoPath: plain }, 't')).rejects.toMatchObject({ code: 'not_a_repository' });

    const sub = join(repo, 'src');
    mkdirSync(sub);
    await expect(rt!.projects.register({ repoPath: sub }, 't')).rejects.toMatchObject({ code: 'not_a_repository' });
    await expect(rt!.projects.register({ repoPath: 'relative/path' }, 't')).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('rejects a linked worktree of another repository', async () => {
    rt = makeRuntime(dir);
    const repo = await makeRepo(dir);
    const linked = join(dir, 'linked');
    await git(repo, ['worktree', 'add', '-q', '-b', 'side', linked]);
    await expect(rt!.projects.register({ repoPath: linked }, 't')).rejects.toMatchObject({ code: 'not_a_repository' });
  });

  it('rejects repositories inside forbidden roots such as temp dirs', async () => {
    const forbidden = join(dir, 'forbidden');
    rt = makeRuntime(dir, { forbiddenRoots: [forbidden] });
    const repo = await makeRepo(forbidden, 'repo');
    await expect(rt!.projects.register({ repoPath: repo }, 't')).rejects.toMatchObject({ code: 'forbidden_path' });
  });

  it('forbids temp directories by default', () => {
    const roots = defaultForbiddenRoots('darwin');
    expect(roots).toEqual(expect.arrayContaining(['/tmp', '/private/tmp', '/var/folders']));
    expect(roots.some((r) => tmpdir().startsWith(r) || r.startsWith('/private'))).toBe(true);
  });

  it('forbids the Windows temp folders', () => {
    const env = {
      TEMP: 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp',
      TMP: 'C:\\Users\\Ada\\AppData\\Local\\Temp',
      LOCALAPPDATA: 'C:\\Users\\Ada\\AppData\\Local',
      SystemRoot: 'C:\\Windows',
    };
    const roots = defaultForbiddenRoots('win32', env);
    expect(roots).toEqual(expect.arrayContaining([
      realpathSync.native(tmpdir()),
      'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp',
      'C:\\Users\\Ada\\AppData\\Local\\Temp',
      'C:\\Windows\\Temp',
    ]));
    // The POSIX temp folders mean nothing there, and a variable that is not set adds nothing.
    expect(roots.filter(root => root !== realpathSync.native(tmpdir()))).not.toContain('/tmp');
    expect(defaultForbiddenRoots('win32', {})).toEqual([realpathSync.native(tmpdir())]);
  });

  it('refuses a runtime whose worktree root is in a forbidden root', () => {
    expect(() => makeRuntime(dir, { worktreeRoot: join(tmpdir(), 'orqestria-worktrees') })).toThrowError(expect.objectContaining({ code: 'forbidden_path' }));
  });

  it('names the refused folder in the person’s language', () => {
    const refusal = (overrides: { home?: string; worktreeRoot?: string }) => {
      try {
        withLocale('hu', () => makeRuntime(dir, overrides));
      } catch (error) {
        return (error as Error).message;
      }
      return null;
    };
    expect(refusal({ home: '/tmp/orqestria-never-made' })).toMatch(/^Az Orqestria adatmappája nem lehet \/tmp alatt/);
    expect(refusal({ worktreeRoot: '/tmp/orqestria-worktrees' })).toMatch(/^A worktree-gyökérkönyvtár nem lehet \/tmp alatt/);
  });

  it('updates and archives without touching the repository', async () => {
    rt = makeRuntime(dir);
    const repo = await makeRepo(dir);
    const project = await rt!.projects.register({ repoPath: repo }, 't');
    expect(rt!.projects.update(project.id, { priority: 5 }, 't').priority).toBe(5);
    expect(rt!.projects.archive(project.id, 't').status).toBe('archived');
    expect(rt!.projects.list()).toHaveLength(0);
    expect(rt!.projects.list({ includeArchived: true })).toHaveLength(1);
    expect((await git(repo, ['status', '--porcelain'])).stdout).toBe('');
    expect(rt!.events.readAfter({ projectId: project.id }).map((e) => e.type)).toEqual(['project.registered', 'project.updated', 'project.archived']);
  });
});
