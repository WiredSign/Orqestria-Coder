/** User-reviewed first push and credentials for the Git page's later synchronization. */
import { createHash, randomUUID } from 'node:crypto';
import { m, type LocalizedString } from '@orqestria/i18n';
import { DomainError } from './errors.ts';
import type { AppendInput } from './events.ts';
import { git, type GitOptions, type GitResult } from './git.ts';
import type { GitHosting, GitHostingProvider, HostingRepository } from './gitHosting.ts';
import type { KeyedMutex } from './locks.ts';
import type { Project } from './projects.ts';

const REMOTE_TIMEOUT_MS = 120_000;
const REVIEW_LIFETIME_MS = 10 * 60_000;
const SAFE_REMOTE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

type ConnectionDeps = {
  projects: { get(id: string): Pick<Project, 'id' | 'repoPath'> };
  locks: KeyedMutex;
  events: { append(input: AppendInput): unknown };
  hosting: Pick<GitHosting, 'repository' | 'withCredentials'> & Partial<Pick<GitHosting, 'credentialBinding'>>;
};
export interface GitConnectionReview {
  provider: GitHostingProvider;
  repositoryId: string;
  repository: HostingRepository;
  branch: string;
  head: string;
  remoteName: string;
  existingRemote: boolean;
  canPush: boolean;
  reason?: string;
  reviewId: string;
}
export interface GitConnectionResult {
  remoteName: string;
  branch: string;
  upstream: string;
  pushed: boolean;
}
type Snapshot = { branch: string; head: string; fingerprint: string };
type Review = { credentialBinding?: string; projectId: string; expires: number; snapshot: Snapshot; view: GitConnectionReview; attempted?: boolean; result?: GitConnectionResult };
export type GitRemoteOperation = (projectId: string, operation: 'push' | 'pull', run: (args: string[], options: GitOptions) => Promise<GitResult>) => Promise<GitResult>;

export class GitConnections {
  private readonly d: ConnectionDeps;
  private readonly reviews = new Map<string, Review>();
  constructor(deps: ConnectionDeps) { this.d = deps; }

  /** Reads the provider and remote without adding a remote, fetching objects or changing refs. */
  async preview(projectId: string, provider: GitHostingProvider, repositoryId: string): Promise<GitConnectionReview> {
    const project = this.d.projects.get(projectId);
    return this.d.locks.run(projectId, async () => {
      for (const [id, review] of this.reviews) if (review.expires < Date.now() || review.projectId === projectId) this.reviews.delete(id);
      const credentialBinding = this.d.hosting.credentialBinding?.(provider);
      const repository = await this.d.hosting.repository(provider, repositoryId);
      this.assertCredentialBinding(provider, credentialBinding);
      const snapshot = await this.snapshot(project.repoPath);
      const remote = await this.chooseRemote(project.repoPath, provider, repository.url, snapshot.branch);
      const reason = await this.localConflict(project.repoPath, snapshot.branch, remote.name, repository.url)
        ?? await this.historyConflict(project.repoPath, provider, repository.url, snapshot.branch, snapshot.head, credentialBinding);
      this.assertCredentialBinding(provider, credentialBinding);
      const view: GitConnectionReview = {
        provider, repositoryId, repository, branch: snapshot.branch, head: snapshot.head,
        remoteName: remote.name, existingRemote: remote.existing, canPush: !reason,
        ...(reason ? { reason } : {}), reviewId: randomUUID(),
      };
      this.reviews.set(view.reviewId, { projectId, expires: Date.now() + REVIEW_LIFETIME_MS, snapshot, view, credentialBinding });
      return view;
    });
  }

  /** One explicit confirmation permits one first push; a repeated request never repeats a push. */
  async connect(projectId: string, input: { reviewId: string }, actor: string): Promise<GitConnectionResult> {
    const project = this.d.projects.get(projectId);
    return this.d.locks.run(projectId, async () => {
      const review = this.reviews.get(input.reviewId);
      if (!review || review.projectId !== projectId || review.expires < Date.now()) throw new DomainError('conflict', m.srv_gitremote_review_expired());
      if (review.result) return review.result;
      if (review.attempted) throw new DomainError('conflict', m.srv_gitremote_review_again());
      if (!review.view.canPush) throw new DomainError('conflict', m.srv_gitremote_cannot_connect());
      this.assertCredentialBinding(review.view.provider, review.credentialBinding);
      const current = await this.snapshot(project.repoPath);
      if (JSON.stringify(current) !== JSON.stringify(review.snapshot)) throw new DomainError('conflict', m.srv_gitremote_review_changed());
      const { provider, repositoryId, repository, branch, head, remoteName } = review.view;
      const verified = await this.d.hosting.repository(provider, repositoryId);
      if (verified.url !== repository.url || verified.id !== repository.id
        || verified.fullName !== repository.fullName || verified.private !== repository.private) {
        throw new DomainError('conflict', m.srv_gitremote_review_changed());
      }
      const conflict = await this.localConflict(project.repoPath, branch, remoteName, repository.url)
        ?? await this.historyConflict(project.repoPath, provider, repository.url, branch, head, review.credentialBinding);
      if (conflict) throw new DomainError('conflict', conflict);
      review.attempted = true;
      const remoteHead = (await this.remoteRefs(project.repoPath, provider, repository.url, review.credentialBinding)).get(`refs/heads/${branch}`);
      if (remoteHead !== head) {
        const result = await this.d.hosting.withCredentials(provider, repository.url, (options) => git(project.repoPath,
          ['push', '--porcelain', '--', repository.url, `${head}:refs/heads/${branch}`], this.networkOptions(options)), review.credentialBinding).catch(() => null);
        // A timed-out or failed response may still have delivered the push. Inspect once, never retry it.
        if (!result || result.exitCode !== 0 || result.truncated) {
          const observed = await this.remoteRefs(project.repoPath, provider, repository.url, review.credentialBinding).catch(() => null);
          if (observed?.get(`refs/heads/${branch}`) !== head) {
            throw new DomainError('git_error', observed ? m.srv_gitremote_push_failed() : m.srv_gitremote_push_uncertain());
          }
        }
      }
      // Publishing happened already. A local change while the network was in flight must not be overwritten.
      if (JSON.stringify(await this.snapshot(project.repoPath)) !== JSON.stringify(review.snapshot)) throw new DomainError('conflict', m.srv_gitremote_pushed_config_changed());
      const writes = new Map<string, string>([
        [`remote.${remoteName}.orqestriaProvider`, provider],
        [`remote.${remoteName}.orqestriaRepositoryId`, repositoryId],
        [`branch.${branch}.remote`, remoteName],
        [`branch.${branch}.merge`, `refs/heads/${branch}`],
      ]);
      if (!review.view.existingRemote) {
        writes.set(`remote.${remoteName}.url`, repository.url);
        writes.set(`remote.${remoteName}.fetch`, `+refs/heads/*:refs/remotes/${remoteName}/*`);
      }
      await this.writeConfig(project.repoPath, writes);
      try {
        await git(project.repoPath, ['update-ref', `refs/remotes/${remoteName}/${branch}`, head]);
      } catch {
        // Configuration remains usable: a later fetch repairs the tracking ref without publishing again.
        throw new DomainError('git_error', m.srv_gitremote_tracking_failed());
      }
      const result = { remoteName, branch, upstream: `${remoteName}/${branch}`, pushed: true };
      review.result = result;
      this.d.events.append({ projectId, type: 'git.remote_connected', payload: { provider, repositoryId, remoteName, branch, head }, actor });
      return result;
    });
  }

  /** Leaves ordinary host-managed remotes alone; managed remotes get credentials only after validation. */
  readonly sync: GitRemoteOperation = async (projectId, operation, run) => {
    const cwd = this.d.projects.get(projectId).repoPath;
    const branch = (await this.read(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).trim();
    const remote = (await this.config(cwd, `branch.${branch}.remote`))[0];
    const provider = remote ? (await this.config(cwd, `remote.${remote}.orqestriaProvider`))[0] : undefined;
    if (!provider) return run(operation === 'push' ? ['push'] : ['pull', '--ff-only', '--no-rebase'], {});
    if ((provider !== 'github' && provider !== 'gitlab' && provider !== 'bitbucket') || !remote || !SAFE_REMOTE_NAME.test(remote)) throw new DomainError('conflict', m.srv_gitremote_configuration_changed());
    const ids = await this.config(cwd, `remote.${remote}.orqestriaRepositoryId`);
    if (ids.length !== 1) throw new DomainError('conflict', m.srv_gitremote_configuration_changed());
    const credentialBinding = this.d.hosting.credentialBinding?.(provider);
    const repository = await this.d.hosting.repository(provider, ids[0]!);
    this.assertCredentialBinding(provider, credentialBinding);
    const conflict = await this.localConflict(cwd, branch, remote, repository.url);
    if (conflict) throw new DomainError('conflict', conflict);
    const merges = await this.config(cwd, `branch.${branch}.merge`);
    if (merges.length !== 1 || merges[0] !== `refs/heads/${branch}`) throw new DomainError('conflict', m.srv_gitremote_configuration_changed());
    const head = (await this.read(cwd, ['rev-parse', '--verify', 'HEAD'])).trim();
    const tracking = `refs/remotes/${remote}/${branch}`;
    const args = operation === 'push'
      ? ['push', '--', repository.url, `${head}:refs/heads/${branch}`]
      : ['pull', '--ff-only', '--no-rebase', '--', repository.url, `refs/heads/${branch}:${tracking}`];
    const result = await this.d.hosting.withCredentials(provider, repository.url, (options) => run(args, options), credentialBinding);
    // An explicit URL push does not update the named remote's tracking reference.
    if (operation === 'push' && result.exitCode === 0) await git(cwd, ['update-ref', tracking, head]);
    return result;
  };

  private async snapshot(cwd: string): Promise<Snapshot> {
    const branch = (await this.read(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], true)).trim();
    const head = (await this.read(cwd, ['rev-parse', '--verify', 'HEAD'], true)).trim();
    if (!branch || !/^[a-f0-9]{40,64}$/.test(head)) throw new DomainError('conflict', m.srv_gitremote_commit_required());
    const configuration = await this.read(cwd, ['config', '--null', '--list']);
    return { branch, head, fingerprint: createHash('sha256').update(configuration).digest('hex') };
  }

  private async chooseRemote(cwd: string, provider: GitHostingProvider, url: string, branch: string): Promise<{ name: string; existing: boolean }> {
    const names = (await this.read(cwd, ['remote'])).trim().split('\n').filter(Boolean);
    for (const name of names) {
      if (SAFE_REMOTE_NAME.test(name) && await this.destinationsMatch(cwd, name, url) && await this.tracksBranch(cwd, name, branch)) return { name, existing: true };
    }
    if (!names.includes('origin')) return { name: 'origin', existing: false };
    const base = `orqestria-${provider}`;
    let name = base;
    for (let i = 2; names.includes(name); i++) name = `${base}-${i}`;
    return { name, existing: false };
  }

  private async destinationsMatch(cwd: string, remote: string, url: string): Promise<boolean> {
    const fetch = (await this.read(cwd, ['remote', 'get-url', '--all', remote], true)).trim().split('\n');
    const push = (await this.read(cwd, ['remote', 'get-url', '--push', '--all', remote], true)).trim().split('\n');
    return fetch.length === 1 && fetch[0] === url && push.length === 1 && push[0] === url;
  }

  private async tracksBranch(cwd: string, remote: string, branch: string): Promise<boolean> {
    const fetch = await this.config(cwd, `remote.${remote}.fetch`);
    const mappings = [`refs/heads/*:refs/remotes/${remote}/*`, `refs/heads/${branch}:refs/remotes/${remote}/${branch}`];
    // Multiple/negative/custom refspecs can exclude this branch or resolve upstream elsewhere.
    return fetch.length === 1 && mappings.some((mapping) => fetch[0] === mapping || fetch[0] === `+${mapping}`);
  }

  private async localConflict(cwd: string, branch: string, remote: string, url: string): Promise<LocalizedString | null> {
    // Git rewrites also affect explicit URLs. Fail closed before credentials enter a child process.
    const rewrites = await this.read(cwd, ['config', '--get-regexp', '^url\\..*\\.(insteadof|pushinsteadof)$'], true);
    if (rewrites) return m.srv_gitremote_url_rewrite();
    const upstreamRemote = await this.config(cwd, `branch.${branch}.remote`);
    const upstreamMerge = await this.config(cwd, `branch.${branch}.merge`);
    if (upstreamRemote.length > 1 || upstreamMerge.length > 1
      || (upstreamRemote.length && upstreamRemote[0] !== remote)
      || (upstreamMerge.length && upstreamMerge[0] !== `refs/heads/${branch}`)) return m.srv_gitremote_upstream_exists();
    const names = (await this.read(cwd, ['remote'])).trim().split('\n');
    if (names.includes(remote) && (!await this.destinationsMatch(cwd, remote, url) || !await this.tracksBranch(cwd, remote, branch))) return m.srv_gitremote_configuration_changed();
    for (const key of [`branch.${branch}.pushRemote`, 'remote.pushDefault']) {
      const values = await this.config(cwd, key);
      if (values.some((value) => value !== remote)) return m.srv_gitremote_configuration_changed();
    }
    if ((await this.config(cwd, `remote.${remote}.push`)).length || (await this.config(cwd, `remote.${remote}.mirror`)).some((value) => value !== 'false')) return m.srv_gitremote_configuration_changed();
    return null;
  }

  private async historyConflict(cwd: string, provider: GitHostingProvider, url: string, branch: string, head: string, credentialBinding?: string): Promise<LocalizedString | null> {
    const refs = await this.remoteRefs(cwd, provider, url, credentialBinding);
    if (refs.size === 0) return null;
    const remoteHead = refs.get(`refs/heads/${branch}`);
    if (remoteHead === head) return null;
    if (!remoteHead) return m.srv_gitremote_nonempty_repository();
    const ancestor = await git(cwd, ['merge-base', '--is-ancestor', remoteHead, head], { allowFailure: true });
    return ancestor.exitCode === 0 ? null : m.srv_gitremote_nonempty_repository();
  }

  private async remoteRefs(cwd: string, provider: GitHostingProvider, url: string, credentialBinding?: string): Promise<Map<string, string>> {
    const result = await this.d.hosting.withCredentials(provider, url, (options) => git(cwd, ['ls-remote', '--heads', '--tags', '--', url], this.networkOptions(options)), credentialBinding);
    if (result.exitCode !== 0 || result.truncated) throw new DomainError('git_error', m.srv_gitremote_inspection_failed());
    const refs = new Map<string, string>();
    for (const line of result.stdout.trim().split('\n').filter(Boolean)) {
      const match = /^([a-f0-9]{40,64})\t(refs\/.+)$/.exec(line);
      if (!match) throw new DomainError('git_error', m.srv_gitremote_inspection_failed());
      refs.set(match[2]!, match[1]!);
    }
    return refs;
  }

  private assertCredentialBinding(provider: GitHostingProvider, expected?: string): void {
    if (expected !== undefined && this.d.hosting.credentialBinding?.(provider) !== expected) throw new DomainError('conflict', m.srv_gitremote_review_changed());
  }

  private networkOptions(options: GitOptions): GitOptions { return { ...options, allowFailure: true, timeoutMs: REMOTE_TIMEOUT_MS }; }
  private async read(cwd: string, args: string[], emptyOnMissing = false): Promise<string> {
    const result = await git(cwd, args, { allowFailure: true });
    if (result.truncated || (result.exitCode !== 0 && !(emptyOnMissing && (result.exitCode === 1 || result.exitCode === 128 || result.exitCode === 2)))) throw new DomainError('git_error', m.srv_gitremote_inspection_failed());
    return result.exitCode === 0 ? result.stdout : '';
  }
  private async config(cwd: string, key: string, local = false): Promise<string[]> {
    return (await this.read(cwd, ['config', ...(local ? ['--local'] : []), '--null', '--get-all', key], true)).split('\0').filter(Boolean);
  }
  private async writeConfig(cwd: string, writes: Map<string, string>): Promise<void> {
    const before = new Map<string, string[]>();
    const written: string[] = [];
    for (const key of writes.keys()) before.set(key, await this.config(cwd, key, true));
    try {
      for (const [key, value] of writes) {
        await git(cwd, ['config', '--local', '--replace-all', key, value]);
        written.push(key);
      }
    } catch {
      // Only the exact values this operation wrote are rolled back; concurrent edits are preserved.
      let restored = true;
      for (const key of written.reverse()) {
        try {
          if (JSON.stringify(await this.config(cwd, key, true)) !== JSON.stringify([writes.get(key)])) { restored = false; continue; }
          await git(cwd, ['config', '--local', '--unset-all', key]);
          for (const value of before.get(key)!) await git(cwd, ['config', '--local', '--add', key, value]);
        } catch { restored = false; }
      }
      throw new DomainError('git_error', restored ? m.srv_gitremote_config_failed() : m.srv_gitremote_config_recovery_required());
    }
  }
}
