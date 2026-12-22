import { afterEach, describe, expect, it } from 'vitest';
import { OrqestriaClient } from '../src/client/api';

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

/** Answers every request with `reply` and records what was sent. */
function recordCalls(reply: unknown = {}): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({
      method: init.method ?? 'GET',
      url,
      headers: init.headers as Record<string, string>,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return new Response(JSON.stringify(reply), { status: 200 });
  }) as unknown as typeof fetch;
  return calls;
}

const client = new OrqestriaClient({ token: 't' });

describe('Git page client calls', () => {
  it('keeps Bitbucket tokens in a POST body and encodes canonical workspace ids', async () => {
    const calls = recordCalls();
    await client.gitHostingStart('bitbucket', 'hu');
    await client.gitHostingToken('secret-token');
    await client.gitHostingWorkspaces(2);
    await client.gitHostingRepositories('bitbucket', 'project', 2, '{workspace / 1}');
    await client.gitHostingCreateRepository('bitbucket', 'my-project', '{workspace / 1}');
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['POST', '/api/git-hosting/sessions', { provider: 'bitbucket', locale: 'hu' }],
      ['POST', '/api/git-hosting/bitbucket/token', { token: 'secret-token', purpose: 'existing' }],
      ['GET', '/api/git-hosting/bitbucket/workspaces?page=2', undefined],
      ['GET', '/api/git-hosting/bitbucket/repositories?search=project&page=2&workspace=%7Bworkspace+%2F+1%7D', undefined],
      ['POST', '/api/git-hosting/bitbucket/repositories', { name: 'my-project', workspace: '{workspace / 1}' }],
    ]);
    expect(calls.every((call) => !call.url.includes('secret-token'))).toBe(true);
  });
  it('connects only a reviewed repository and encodes provider searches and project ids', async () => {
    const calls = recordCalls();
    expect(client.gitConnectionConnect).toBeTypeOf('function');
    await client.gitHostingRepositories('gitlab', 'team / app', 2);
    await client.gitConnectionPreview('p / 1', 'github', '123');
    await client.gitConnectionConnect('p / 1', 'review-1');
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['GET', '/api/git-hosting/gitlab/repositories?search=team+%2F+app&page=2', undefined],
      ['POST', '/api/projects/p%20%2F%201/git/connection/preview', { provider: 'github', repositoryId: '123' }],
      ['POST', '/api/projects/p%20%2F%201/git/connection', { reviewId: 'review-1' }],
    ]);
  });
  it('reads the first page of the graph with GET and "load more" with POST, tips in the body and no Idempotency-Key', async () => {
    const calls = recordCalls();
    await client.gitGraph('p 1');
    await client.gitGraph('p 1', { limit: 100, skip: 300 });
    await client.gitGraph('p 1', { limit: 100, skip: 300, tips: ['abc1234', 'def5678'] });
    await client.gitGraph('p 1', { tips: ['abc1234'] });
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['GET', '/api/projects/p%201/git/graph'],
      ['GET', '/api/projects/p%201/git/graph?limit=100&skip=300'],
      ['POST', '/api/projects/p%201/git/graph'],
      ['POST', '/api/projects/p%201/git/graph'],
    ]);
    expect(calls[2]?.body).toEqual({ limit: 100, skip: 300, tips: ['abc1234', 'def5678'] });
    // The server's body has no defaults: a page size and a start are always sent.
    expect(calls[3]?.body).toEqual({ limit: 300, skip: 0, tips: ['abc1234'] });
    for (const call of calls) expect(Object.keys(call.headers).map((k) => k.toLowerCase())).not.toContain('idempotency-key');
  });

  it('names the branch filter in the first page\'s query, and leaves it to the tips of "load more"', async () => {
    const calls = recordCalls();
    await client.gitGraph('p1', { branch: 'cai/wi 1&x' });
    await client.gitGraph('p1', { branch: 'main', limit: 500 });
    await client.gitGraph('p1', { branch: 'main', tips: ['abc1234'] });
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['GET', '/api/projects/p1/git/graph?branch=cai%2Fwi+1%26x'],
      ['GET', '/api/projects/p1/git/graph?limit=500&branch=main'],
      ['POST', '/api/projects/p1/git/graph'],
    ]);
    expect(calls[2]?.body).toEqual({ limit: 300, skip: 0, tips: ['abc1234'] });
  });

  it('reads the uncommitted changes and the file diffs with the scope and path in the query', async () => {
    const calls = recordCalls();
    await client.gitChanges('p1');
    await client.gitChangesDiff('p1', 'checkout', 'src/a b.ts');
    await client.gitCommit('p1', 'abc1234');
    await client.gitCommitDiff('p1', 'abc1234', 'src/a b.ts');
    await client.gitDevelopment('p1', 'w/1');
    await client.documentDevelopments('d1');
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['GET', '/api/projects/p1/git/changes'],
      ['GET', '/api/projects/p1/git/changes/diff?scope=checkout&path=src%2Fa+b.ts'],
      ['GET', '/api/projects/p1/git/commits/abc1234'],
      ['GET', '/api/projects/p1/git/commits/abc1234/diff?path=src%2Fa+b.ts'],
      ['GET', '/api/projects/p1/git/developments/w%2F1'],
      ['GET', '/api/knowledge/d1/developments'],
    ]);
  });

  it('commits the selected files with POST, naming the entries the person saw, and returns the new commit', async () => {
    const calls = recordCalls({ sha: 'f'.repeat(40), files: 2 });
    const seen = [{ status: ' M', path: 'a.ts' }, { status: 'R ', path: 'b.ts', from: 'old b.ts' }];
    const done = await client.gitCommitFiles('p1', { scope: 'checkout', paths: ['a.ts', 'b.ts'], seen, message: 'Fix a' });
    expect(done).toEqual({ sha: 'f'.repeat(40), files: 2 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/api/projects/p1/git/commit' });
    expect(calls[0]?.body).toEqual({ scope: 'checkout', paths: ['a.ts', 'b.ts'], seen, message: 'Fix a' });
  });

  it('pushes and pulls with POST', async () => {
    const calls = recordCalls({ ok: true });
    await client.gitPush('p 1');
    await client.gitPull('p 1');
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['POST', '/api/projects/p%201/git/push'],
      ['POST', '/api/projects/p%201/git/pull'],
    ]);
  });
});
