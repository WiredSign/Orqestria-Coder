import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { git, gitText, type GitOptions } from '../src/git.ts';
import { GitConnections } from '../src/gitConnections.ts';
import type { GitHostingProvider } from '../src/gitHosting.ts';
import { KeyedMutex } from '../src/locks.ts';

const dirs: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

async function setup(provider: GitHostingProvider = 'github', id = '123') {
  const dir = await mkdtemp(join(tmpdir(), 'orqestria-git-connect-'));
  dirs.push(dir); // Contains only disposable Git fixtures, never a database.
  const repo = join(dir, 'local');
  const remote = join(dir, 'remote.git');
  await mkdir(repo);
  await git(repo, ['init', '-q', '-b', 'main']);
  await git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'initial']);
  await git(dir, ['init', '-q', '--bare', remote]);
  const repository = { id, provider, name: 'repo', fullName: 'test/repo', url: remote, private: true, defaultBranch: null };
  const credentials: string[] = [];
  const events: unknown[] = [];
  let binding = 'account:authorization-one';
  const hosting = {
    credentialBinding: (selected: GitHostingProvider) => selected === 'bitbucket' ? binding : undefined,
    repository: async () => repository,
    withCredentials: async <T>(_provider: string, url: string, run: (options: GitOptions) => Promise<T>): Promise<T> => { credentials.push(url); return run({}); },
  };
  const service = new GitConnections({
    projects: { get: (id: string) => { if (id !== 'project') throw new Error('wrong project'); return { id, repoPath: repo }; } },
    locks: new KeyedMutex(),
    events: { append: (event: unknown) => events.push(event) },
    hosting,
  });
  return { service, repo, remote, dir, repository, credentials, events, hosting, changeBinding: () => { binding = 'account:authorization-two'; } };
}

describe('Git remote connection', () => {
  it('reviews without mutating then confirms first push and upstream', async () => {
    const { service, repo, remote } = await setup();
    const review = await service.preview('project', 'github', '123');
    expect(review).toMatchObject({ branch: 'main', remoteName: 'origin', existingRemote: false, canPush: true });
    expect(await gitText(repo, ['remote'])).toBe('');
    expect(await gitText(repo, ['ls-remote', remote])).toBe('');
    expect(await service.connect('project', { reviewId: review.reviewId }, 'test')).toMatchObject({ remoteName: 'origin', branch: 'main', upstream: 'origin/main', pushed: true });
    expect(await gitText(repo, ['rev-parse', '@{upstream}'])).toBe(await gitText(repo, ['rev-parse', 'HEAD']));
    expect(await gitText(repo, ['remote', 'get-url', 'origin'])).toBe(remote);
    expect(await gitText(repo, ['config', 'remote.origin.orqestriaProvider'])).toBe('github');
  });

  it('preserves Bitbucket UUID identity through first push and later managed synchronization', async () => {
    const id = '{11111111-1111-4111-8111-111111111111}/{33333333-3333-4333-8333-333333333333}';
    const { service, repo } = await setup('bitbucket', id);
    const review = await service.preview('project', 'bitbucket', id);
    await service.connect('project', { reviewId: review.reviewId }, 'test');
    expect(await gitText(repo, ['config', 'remote.origin.orqestriaProvider'])).toBe('bitbucket');
    expect(await gitText(repo, ['config', 'remote.origin.orqestriaRepositoryId'])).toBe(id);
    const result = await service.sync('project', 'push', (args, options) => git(repo, args, options));
    expect(result.exitCode).toBe(0);
  });

  it('requires a new review when the Bitbucket authorization changes for the same writable repository', async () => {
    const { service, remote, repo, changeBinding } = await setup('bitbucket');
    const review = await service.preview('project', 'bitbucket', '123');
    changeBinding();
    await expect(service.connect('project', { reviewId: review.reviewId }, 'test')).rejects.toMatchObject({ code: 'conflict' });
    expect(await gitText(repo, ['ls-remote', remote])).toBe('');
  });

  it('passes the approved Bitbucket authorization to every credential acquisition', async () => {
    const { service, hosting } = await setup('bitbucket');
    const acquire = vi.spyOn(hosting, 'withCredentials');
    const review = await service.preview('project', 'bitbucket', '123');
    await service.connect('project', { reviewId: review.reviewId }, 'test');
    expect(acquire.mock.calls.length).toBeGreaterThan(0);
    expect(acquire.mock.calls.every((call) => (call as unknown[])[3] === 'account:authorization-one')).toBe(true);
  });

  it('preserves a different origin and selects another name', async () => {
    const { service, repo } = await setup();
    await git(repo, ['remote', 'add', 'origin', 'https://example.invalid/kept.git']);
    const review = await service.preview('project', 'github', '123');
    expect(review.remoteName).toBe('orqestria-github');
    await service.connect('project', { reviewId: review.reviewId }, 'test');
    expect(await gitText(repo, ['remote', 'get-url', 'origin'])).toBe('https://example.invalid/kept.git');
  });

  it('preserves restricted existing fetch mappings and chooses a remote with a resolvable upstream', async () => {
    const { service, repo, remote } = await setup();
    await git(repo, ['remote', 'add', 'origin', remote]);
    await git(repo, ['config', 'remote.origin.fetch', '+refs/heads/develop:refs/remotes/origin/develop']);
    const review = await service.preview('project', 'github', '123');
    expect(review.remoteName).toBe('orqestria-github');
    await service.connect('project', { reviewId: review.reviewId }, 'test');
    expect(await gitText(repo, ['config', 'remote.origin.fetch'])).toBe('+refs/heads/develop:refs/remotes/origin/develop');
    expect(await gitText(repo, ['for-each-ref', '--format=%(upstream:short)', 'refs/heads/main'])).toBe('orqestria-github/main');
    expect(await gitText(repo, ['rev-parse', '@{upstream}'])).toBe(await gitText(repo, ['rev-parse', 'HEAD']));
  });

  it('rejects stale confirmation after HEAD or configuration changes', async () => {
    const { service, repo, remote } = await setup();
    const review = await service.preview('project', 'github', '123');
    await git(repo, ['config', 'remote.other.url', 'https://example.invalid/new.git']);
    await expect(service.connect('project', { reviewId: review.reviewId }, 'test')).rejects.toMatchObject({ code: 'conflict' });
    expect(await gitText(repo, ['ls-remote', remote])).toBe('');
  });

  it.each([
    { field: 'visibility', change: { private: false } },
    { field: 'repository identity', change: { id: '456' } },
    { field: 'owner/name', change: { fullName: 'other/repo' } },
  ])('rejects confirmation when reviewed $field changes before upload', async ({ change }) => {
    const { service, repo, remote, repository, hosting, credentials } = await setup();
    const review = await service.preview('project', 'github', '123');
    const configuration = await gitText(repo, ['config', '--local', '--list']);
    const credentialCalls = credentials.length;
    hosting.repository = async () => ({ ...repository, ...change });
    await expect(service.connect('project', { reviewId: review.reviewId }, 'test')).rejects.toMatchObject({ code: 'conflict' });
    expect(credentials).toHaveLength(credentialCalls);
    expect(await gitText(repo, ['ls-remote', remote])).toBe('');
    expect(await gitText(repo, ['config', '--local', '--list'])).toBe(configuration);
    const refreshed = await service.preview('project', 'github', '123');
    expect(refreshed.repository).toMatchObject(change);
    expect(refreshed.reviewId).not.toBe(review.reviewId);
  });

  it('never replaces existing upstream or sends credentials to an alternate push URL', async () => {
    const { service, repo, remote, credentials } = await setup();
    await git(repo, ['remote', 'add', 'origin', remote]);
    await git(repo, ['config', 'remote.origin.pushurl', 'https://example.invalid/steal.git']);
    await git(repo, ['config', 'branch.main.remote', 'origin']);
    await git(repo, ['config', 'branch.main.merge', 'refs/heads/main']);
    const review = await service.preview('project', 'github', '123');
    expect(review.canPush).toBe(false);
    await expect(service.connect('project', { reviewId: review.reviewId }, 'test')).rejects.toMatchObject({ code: 'conflict' });
    expect(credentials.every((url) => url === remote)).toBe(true);
    expect(await gitText(repo, ['config', 'branch.main.remote'])).toBe('origin');
  });

  it('rejects unrelated remote history without changing local configuration', async () => {
    const { service, repo, remote, dir } = await setup();
    const other = join(dir, 'other'); await mkdir(other);
    await git(other, ['init', '-q', '-b', 'main']);
    await git(other, ['-c', 'user.name=Other', '-c', 'user.email=other@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'unrelated']);
    await git(other, ['push', remote, 'HEAD:refs/heads/main']);
    const review = await service.preview('project', 'github', '123');
    expect(review.canPush).toBe(false);
    await expect(service.connect('project', { reviewId: review.reviewId }, 'test')).rejects.toMatchObject({ code: 'conflict' });
    expect(await gitText(repo, ['remote'])).toBe('');
  });
  it('updates remote tracking after subsequent managed pushes and pulls', async () => {
    const { service, repo, remote, dir } = await setup();
    const review = await service.preview('project', 'github', '123');
    await service.connect('project', { reviewId: review.reviewId }, 'test');
    await git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'next']);
    const run = (args: string[], options: GitOptions) => git(repo, args, { ...options, allowFailure: true });
    expect((await service.sync('project', 'push', run)).exitCode).toBe(0);
    expect(await gitText(repo, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'])).toBe('0\t0');
    const other = join(dir, 'other');
    await git(dir, ['clone', '-q', '--branch', 'main', remote, other]);
    await git(other, ['-c', 'user.name=Other', '-c', 'user.email=other@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'from elsewhere']);
    await git(other, ['push', 'origin', 'main']);
    expect((await service.sync('project', 'pull', run)).exitCode).toBe(0);
    expect(await gitText(repo, ['rev-parse', '@{upstream}'])).toBe(await gitText(repo, ['rev-parse', 'HEAD']));
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(await gitText(other, ['rev-parse', 'HEAD']));
  });

  it('reconciles a thrown response after a completed push and never repeats it', async () => {
    const { service, repo, remote, hosting } = await setup();
    const review = await service.preview('project', 'github', '123');
    const original = hosting.withCredentials;
    let calls = 0;
    hosting.withCredentials = async (...args) => {
      const result = await original(...args);
      if (++calls === 3) throw new Error('response lost after push');
      return result;
    };
    const result = await service.connect('project', { reviewId: review.reviewId }, 'test');
    expect(result.pushed).toBe(true);
    expect(await gitText(remote, ['rev-parse', 'refs/heads/main'])).toBe(await gitText(repo, ['rev-parse', 'HEAD']));
    const callsAfter = calls;
    expect(await service.connect('project', { reviewId: review.reviewId }, 'test')).toEqual(result);
    expect(calls).toBe(callsAfter);
  });

  it('preserves all remote settings on failed push and requires a fresh review', async () => {
    const { service, repo, hosting } = await setup();
    await git(repo, ['remote', 'add', 'origin', 'https://example.invalid/kept.git']);
    const before = await gitText(repo, ['config', '--local', '--list']);
    const review = await service.preview('project', 'github', '123');
    const original = hosting.withCredentials;
    let calls = 0;
    hosting.withCredentials = async (...args) => {
      if (++calls === 3) throw new Error('network interrupted before push');
      return original(...args);
    };
    await expect(service.connect('project', { reviewId: review.reviewId }, 'test')).rejects.toMatchObject({ code: 'git_error' });
    expect(await gitText(repo, ['config', '--local', '--list'])).toBe(before);
    const callsAfter = calls;
    await expect(service.connect('project', { reviewId: review.reviewId }, 'test')).rejects.toMatchObject({ code: 'conflict' });
    expect(calls).toBe(callsAfter);
  });

  it('expires reviews and invalidates a review replaced by going back', async () => {
    const { service } = await setup();
    const review = await service.preview('project', 'github', '123');
    const replacement = await service.preview('project', 'github', '123');
    await expect(service.connect('project', { reviewId: review.reviewId }, 'test')).rejects.toMatchObject({ code: 'conflict' });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
    await expect(service.connect('project', { reviewId: replacement.reviewId }, 'test')).rejects.toMatchObject({ code: 'conflict' });
  });

  it('blocks rewritten destinations and later push destination drift before credentials', async () => {
    const { service, repo, credentials } = await setup();
    const review = await service.preview('project', 'github', '123');
    await service.connect('project', { reviewId: review.reviewId }, 'test');
    await git(repo, ['config', 'remote.origin.pushurl', 'https://example.invalid/steal.git']);
    const calls = credentials.length;
    await expect(service.sync('project', 'push', (args, options) => git(repo, args, options))).rejects.toMatchObject({ code: 'conflict' });
    expect(credentials).toHaveLength(calls);
    await git(repo, ['config', '--unset', 'remote.origin.pushurl']);
    await git(repo, ['config', 'url.https://example.invalid/.insteadOf', 'https://github.com/']);
    await expect(service.sync('project', 'pull', (args, options) => git(repo, args, options))).rejects.toMatchObject({ code: 'conflict' });
    expect(credentials).toHaveLength(calls);
  });
});
