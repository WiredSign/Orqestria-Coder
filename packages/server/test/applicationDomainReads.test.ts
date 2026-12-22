import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APPLICATION_RUN_TOKEN_ENV } from '../src/application/agentMcp.ts';
import * as gitCommands from '../src/git.ts';
import * as gitLog from '../src/gitLog.ts';
import type { PublishRunScope } from '../src/publish/agentAuthority.ts';
import { roadmapTaskFingerprint } from '../src/roadmap/agentMcp.ts';
import type { Runtime } from '../src/runtime.ts';
import type { WorkItem } from '../src/workItems.ts';
import { cleanup, makeRepo, makeRuntime, plainGit, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
const stamp = '2026-11-08T05:00:00.000Z';
const scannedCommit = '0123456789abcdef0123456789abcdef01234567';

afterEach(() => {
  vi.restoreAllMocks();
  rt?.close();
  if (dir) cleanup(dir);
});

async function setup() {
  dir = scratchDir();
  rt = makeRuntime(dir);
  const repo = await makeRepo(dir, 'inventory');
  const project = await rt.projects.register({ repoPath: repo }, 'test');
  const foreign = await rt.projects.register({ repoPath: await makeRepo(dir, 'archives') }, 'test');
  const agent = rt.agents.create({ name: 'Orion', role: 'Engineer', provider: 'codex' }, 'test');
  rt.applicationAgent.listening(12345);
  const item = (title: string, projectId = project.id, type: WorkItem['type'] = 'task') =>
    rt.workItems.create({ projectId, type, title }, 'test');

  function client(work?: WorkItem, controller = new AbortController(), bound = project) {
    let scope: PublishRunScope;
    if (work) {
      const runId = randomUUID(), attemptId = randomUUID(), executionId = randomUUID();
      rt.db.prepare("INSERT INTO runs (id,project_id,work_item_id,template,phases,state,lead_agent_id,created_at,updated_at) VALUES (?,?,?,'task','[\"implementation\"]','active',?,?,?)")
        .run(runId, bound.id, work.id, agent.id, stamp, stamp);
      rt.db.prepare("INSERT INTO phase_attempts (id,run_id,phase,attempt,state,lead_agent_id,reviewer_agent_ids,created_at,updated_at) VALUES (?,?,'implementation',1,'executing',?,'[]',?,?)")
        .run(attemptId, runId, agent.id, stamp, stamp);
      rt.db.prepare("INSERT INTO executions (id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,started_at) VALUES (?,?,?,?,?,'lead','codex','workspace_write',?,'running',?)")
        .run(executionId, bound.id, runId, attemptId, agent.id, attemptId, stamp);
      scope = { mode: 'workspace_write', owner: { type: 'work_item', workItemId: work.id },
        publish: { kind: 'task', runId, attemptId, executionId, role: 'lead', taskFingerprint: roadmapTaskFingerprint(work), signal: controller.signal } };
    } else {
      const conversationId = randomUUID(), messageId = randomUUID();
      rt.db.prepare("INSERT INTO chat_conversations (id,project_id,agent_id,title,created_by,created_at,updated_at) VALUES (?,?,?,'Read details','human',?,?)")
        .run(conversationId, bound.id, agent.id, stamp, stamp);
      rt.db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,agent_id,provider,status,created_at) VALUES (?,?,'assistant',?,?,'codex','running',?)")
        .run(messageId, conversationId, agent.name, agent.id, stamp);
      scope = { mode: 'read_only', owner: { type: 'chat_reply', conversationId, messageId },
        publish: { kind: 'chat', conversationId, messageId, signal: controller.signal } };
    }
    const access = rt.applicationAgent.runAccess(agent, bound.id, bound.repoPath, scope);
    if (!access) throw new Error('The fixture did not bind');
    const token = access.codex!.env![APPLICATION_RUN_TOKEN_ENV]!;
    async function rpc(method: string, params?: object) {
      return rt.applicationAgent.handle(token, { jsonrpc: '2.0', id: 1, method, params });
    }
    async function call(name: string, input: object) {
      const response = await rpc('tools/call', { name, arguments: input });
      // The four readers return different, section-specific shapes.
      const result = response?.result as { isError?: boolean; structuredContent?: any; content: Array<{ text: string }> };
      return { data: result.structuredContent, error: result.isError ? result.content[0]?.text : undefined };
    }
    return { rpc, call, tools: access.server.tools };
  }
  return { project, foreign, repo, item, client };
}

function addTicket(id: string, projectId: string, number: number, workItemId: string | null) {
  rt.db.prepare(`INSERT INTO error_tickets
      (id,project_id,number,fingerprint,kind,level,type,message,route,work_item_id,first_seen,last_seen,created_at,updated_at)
      VALUES (?,?,?,?,'server','error','TypeError',?, '/orders',?,?,?,?,?)`)
    .run(id, projectId, number, id, 'Error at https://user:password@log.test/trace?secret=123#token', workItemId, stamp, stamp, stamp, stamp);
}

describe('application domain readers', () => {
  it('reads only the project security scan and findings without reconciling, and labels shared feed status', async () => {
    const { project, foreign, item, client } = await setup();
    const work = item('Dependency update');
    rt.db.prepare("UPDATE work_items SET state='done' WHERE id=?").run(work.id);
    rt.security.setProjectMode(project.id, 'monitor', 'test');
    const scan = rt.db.prepare('INSERT INTO security_project_scans (project_id,components_json,scanned_at,commit_sha) VALUES (?,?,?,?)');
    scan.run(project.id, '[{"ecosystem":"npm","name":"date-lib","version":"1.0.0","sourceFile":"package-lock.json"}]', stamp, scannedCommit);
    scan.run(foreign.id, 'foreign malformed JSON', stamp, null);
    const finding = rt.db.prepare(`INSERT INTO security_findings
      (id,project_id,advisory_id,ecosystem,package_name,installed_version,severity,title,summary,status,work_item_id,created_at,updated_at)
      VALUES (?,?,?,'npm','date-lib','1.0.0','high',?,'Affected version','open',?,?,?)`);
    finding.run('own-finding', project.id, 'A-1', 'Own finding', work.id, stamp, stamp);
    finding.run('foreign-finding', foreign.id, 'A-1', 'Foreign finding', null, stamp, stamp);
    rt.db.prepare('UPDATE security_sources SET url=?,last_error=?,last_synced_at=? WHERE id=?')
      .run('https://user:password@feed.test/feed?secret=yes#token', 'upstream returned private-project-abc', stamp, 'orqestria-feed');
    const api = client();
    const read = (input: object) => api.call('read_project_security', input);

    expect((await read({ section: 'sync' })).data).toMatchObject({ mode: 'monitor', sharedLastSyncedAt: stamp, sharedSyncHasFailures: true, scan: { scannedAt: stamp, packageCount: 1, commitSha: scannedCommit } });
    expect((await read({ section: 'findings' })).data?.items.map((row: { id: string }) => row.id)).toEqual(['own-finding']);
    expect((await read({ section: 'finding', findingId: 'foreign-finding' })).error).toBeDefined();
    const sources = (await read({ section: 'sources' })).data;
    expect(sources).toMatchObject({ scope: 'shared', items: expect.arrayContaining([expect.objectContaining({ url: 'https://feed.test/feed', failed: true })]) });
    expect(JSON.stringify(sources)).not.toMatch(/password|secret=yes|private-project-abc/);
    expect(rt.db.prepare('SELECT status FROM security_findings WHERE id=?').get('own-finding')).toEqual({ status: 'open' });
  });

  it('paginates native tickets, limits task reads to linked work, and changes fingerprints on native status edits', async () => {
    const { project, foreign, item, client } = await setup();
    const own = item('Repair account view', project.id, 'bug');
    const other = item('Investigate upload timeout', project.id, 'bug');
    addTicket('visible-ticket', project.id, 1, own.id);
    addTicket('unrelated-ticket', project.id, 2, other.id);
    addTicket('unlinked-ticket', project.id, 3, null);
    addTicket('foreign-ticket', foreign.id, 4, null);
    const hub = client(), task = client(own);
    const first = (await hub.call('read_project_errors', { section: 'tickets', limit: 1 })).data;
    expect(first).toMatchObject({ total: 3, nextOffset: 1, items: [{ id: 'unlinked-ticket' }] });
    expect((await hub.call('read_project_errors', { section: 'tickets', offset: 1, snapshotHash: first.snapshotHash })).data.items.map((row: { id: string }) => row.id))
      .toEqual(['unrelated-ticket', 'visible-ticket']);
    expect((await task.call('read_project_errors', { section: 'tickets' })).data?.items).toEqual([expect.objectContaining({ id: 'visible-ticket', workItemId: own.id })]);
    for (const ticketId of ['unrelated-ticket', 'unlinked-ticket', 'foreign-ticket']) {
      expect((await task.call('read_project_errors', { section: 'ticket', ticketId })).error).toBeDefined();
    }
    const read = () => task.call('read_project_errors', { section: 'ticket', ticketId: 'visible-ticket' });
    const before = (await read()).data;
    expect(before).toMatchObject({ ticket: { status: 'open', statusFingerprint: expect.any(String) }, original: { message: 'Error at https://log.test/trace' } });
    expect((await read()).data.ticket.statusFingerprint).toBe(before.ticket.statusFingerprint);
    rt.errorTracking.setStatus(project.id, 'visible-ticket', 'ignored', 'test');
    const after = (await read()).data;
    expect(after.ticket.status).toBe('ignored');
    expect(after.ticket.statusFingerprint).not.toBe(before.ticket.statusFingerprint);
    rt.db.prepare('UPDATE error_tickets SET event_count=event_count+1 WHERE id=?').run('visible-ticket');
    const occurrence = (await read()).data;
    expect(occurrence.ticket.status).toBe('ignored');
    expect(occurrence.ticket.statusFingerprint).not.toBe(after.ticket.statusFingerprint);
    rt.workItems.addDependency(own.id, other.id);
    expect((await task.call('read_project_errors', { section: 'ticket', ticketId: 'unrelated-ticket' })).data)
      .toMatchObject({ ticket: { id: 'unrelated-ticket', workItemId: other.id } });
  });

  it('does not derive native status from a work link in a different project', async () => {
    const { project, foreign, item, client } = await setup();
    const other = item('Foreign repair', foreign.id, 'bug');
    rt.db.prepare("UPDATE work_items SET state='done' WHERE id=?").run(other.id);
    addTicket('broken-link', project.id, 1, other.id);
    const detail = (await client().call('read_project_errors', { section: 'ticket', ticketId: 'broken-link' })).data;
    expect(detail).toMatchObject({ ticket: { status: 'open', workItemId: null } });
  });

  it('shows whitelisted cached Sentry detail without exposing credentials or arbitrary event tags', async () => {
    const { project, item, client } = await setup();
    const work = item('Resolve index error', project.id, 'bug');
    const unrelated = item('Private diagnostics', project.id, 'bug');
    rt.sentry.configure(project.id, { baseUrl: 'https://sentry.test', organization: 'example', project: 'storage', apiToken: 'private-auth-value' }, 'test');
    const event = { message: 'original event', request: { method: 'GET', url: 'https://user:password@app.test/path?secret=value' },
      exceptions: [], tags: { dsn: 'private-dsn-value', custom: 'hidden-value' }, auth: 'raw-auth-field' };
    rt.db.prepare(`INSERT INTO sentry_issues
      (id,project_id,sentry_issue_id,title,status,latest_event,work_item_id,created_at,updated_at)
      VALUES ('sentry-visible',?,'42','Sentry issue','unresolved',?,?,?,?)`)
      .run(project.id, JSON.stringify(event), work.id, stamp, stamp);
    rt.db.prepare(`INSERT INTO sentry_issues
      (id,project_id,sentry_issue_id,title,status,latest_event,work_item_id,created_at,updated_at)
      VALUES ('sentry-hidden',?,'43','Private issue','unresolved','invalid JSON',?,?,?)`)
      .run(project.id, unrelated.id, stamp, stamp);
    const api = client(work);
    expect((await api.call('read_project_errors', { section: 'sentry' })).data?.items).toEqual([expect.objectContaining({ id: 'sentry-visible' })]);
    expect((await api.call('read_project_errors', { section: 'sentry', issueId: 'sentry-hidden' })).error).toBeDefined();
    const detail = (await api.call('read_project_errors', { section: 'sentry', issueId: 'sentry-visible' })).data;
    expect(detail).toMatchObject({ issue: { id: 'sentry-visible', workItemId: work.id }, original: { message: 'original event', request: { url: 'https://app.test/path' } } });
    const status = (await api.call('read_project_errors', { section: 'status' })).data;
    expect(status).toMatchObject({ sentry: { enabled: true } });
    expect(JSON.stringify({ detail, status })).not.toMatch(/private-auth-value|private-dsn-value|raw-auth-field|hidden-value|password|secret=value/);
  });

  it('scopes task Git to the active owned worktree and filters unrelated branch attribution', async () => {
    const { project, repo, item, client } = await setup();
    const other = item('Private unrelated work');
    const own = item('Improve query cache');
    const wt = await rt.worktrees.create(own.id, { actor: 'test' });
    const otherTree = await rt.worktrees.create(other.id, { actor: 'test' });
    const unrelatedSha = commit(otherTree.path, 'Private unrelated work', 'other.txt', 'foreign text', other.id);
    const sha = commit(wt.path, 'Owned cache improvement', 'owned.txt', 'owned text', own.id);
    writeFileSync(join(wt.path, 'only-task.txt'), 'task file\n');
    writeFileSync(join(repo, 'only-checkout.txt'), 'checkout file\n');
    const api = client(own);
    const read = (input: object) => api.call('read_project_git', input);
    expect((await read({ section: 'changes' })).data?.items).toEqual([expect.objectContaining({ path: 'only-task.txt' })]);
    const graph = (await read({ section: 'graph' })).data;
    expect(graph?.commits).toEqual([expect.objectContaining({ sha, workItemId: own.id })]);
    expect(JSON.stringify(graph)).not.toContain(otherTree.branch);
    expect(JSON.stringify(graph)).not.toContain(other.id);
    expect((await read({ section: 'changes', workItemId: other.id })).error).toBeDefined();
    expect((await read({ section: 'commit', sha: unrelatedSha })).error).toBeDefined();
    expect((await read({ section: 'graph', branch: otherTree.branch })).error).toBeDefined();
    expect((await read({ section: 'diff', path: '../only-checkout.txt' })).error).toBeDefined();
    expect((await read({ section: 'diff', path: ':(glob)*' })).error).toBeDefined();
    expect((await read({ section: 'commit', sha: 'HEAD' })).error).toBeDefined();
    expect((await read({ section: 'commit', sha })).data).toMatchObject({ commit: { sha, subject: 'Owned cache improvement' } });

    const switched = plainGit(wt.path, ['symbolic-ref', 'HEAD', `refs/heads/${otherTree.branch}`]);
    expect(switched.status).toBe(0);
    expect((await read({ section: 'graph' })).error).toBeDefined();
    expect((await read({ section: 'changes' })).error).toBeDefined();
    rt.workItems.addDependency(own.id, other.id);
    expect((await read({ section: 'development', workItemId: other.id })).data)
      .toMatchObject({ development: { workItemId: other.id, title: 'Private unrelated work' } });
    expect((await read({ section: 'changes', workItemId: other.id })).error).toBeDefined();
    const empty = client(item('Pending work with no worktree'));
    expect((await empty.call('read_project_git', { section: 'changes' })).error).toBeDefined();
    expect((await client().call('read_project_git', { section: 'graph', branch: '--all' })).error).toBeDefined();
    expect(wt.projectId).toBe(project.id);
  });

  it.each(['commit', 'diff'] as const)('rejects an unrelated manual commit when the worktree changes branch during %s authorization', async (section) => {
    const { project, item, client } = await setup();
    const own = item('Improve stock tracking');
    const other = item('Private work on billing');
    const ownTree = await rt.worktrees.create(own.id, { actor: 'test' });
    const otherTree = await rt.worktrees.create(other.id, { actor: 'test' });
    const sha = commit(otherTree.path, 'Unattributed private commit', 'private.txt', 'other task data');
    const read = client(own);
    const resolve = gitCommands.gitText;
    let switched = false;
    vi.spyOn(gitCommands, 'gitText').mockImplementation(async (cwd, args) => {
      const result = await resolve(cwd, args);
      if (cwd === ownTree.path && args.at(-1) === `${sha}^{commit}`) {
        expect(plainGit(cwd, ['symbolic-ref', 'HEAD', `refs/heads/${otherTree.branch}`]).status).toBe(0);
        switched = true;
      }
      return result;
    });
    if (section === 'commit') {
      expect((await read.call('read_project_git', { section, sha })).error).toBeDefined();
    } else {
      await expect(rt.git.commitFileDiff(project.id, sha, 'private.txt', ownTree.id)).rejects.toMatchObject({ code: 'not_found' });
    }
    expect(switched).toBe(true);
  });

  it('discards a scoped patch when its worktree changes branch while rendering the patch', async () => {
    const { item, client } = await setup();
    const own = item('Update stock tracking');
    const other = item('Other work');
    const ownTree = await rt.worktrees.create(own.id, { actor: 'test' });
    const otherTree = await rt.worktrees.create(other.id, { actor: 'test' });
    const sha = commit(ownTree.path, 'Owned edit', 'owned.txt', 'owned change');
    const read = client(own);
    const patch = gitLog.commitFilePatch;
    vi.spyOn(gitLog, 'commitFilePatch').mockImplementation(async (...args) => {
      const result = await patch(...args);
      expect(plainGit(ownTree.path, ['symbolic-ref', 'HEAD', `refs/heads/${otherTree.branch}`]).status).toBe(0);
      return result;
    });
    expect((await read.call('read_project_git', { section: 'diff', sha, path: 'owned.txt' })).error).toBeDefined();
  });

  it('compares a working patch with the pinned commit when HEAD briefly points to another task', async () => {
    const { item, client } = await setup();
    const own = item('Own working change');
    const other = item('Other working change');
    const ownTree = await rt.worktrees.create(own.id, { actor: 'test' });
    const otherTree = await rt.worktrees.create(other.id, { actor: 'test' });
    commit(ownTree.path, 'Owned edit', 'tracked.txt', 'owned baseline');
    commit(otherTree.path, 'Private edit', 'tracked.txt', 'foreign branch contents');
    writeFileSync(join(ownTree.path, 'tracked.txt'), 'updated content');
    const read = client(own);
    const patch = gitLog.workingFilePatch;
    vi.spyOn(gitLog, 'workingFilePatch').mockImplementation(async (...args) => {
      expect(plainGit(ownTree.path, ['symbolic-ref', 'HEAD', `refs/heads/${otherTree.branch}`]).status).toBe(0);
      try {
        return await patch(...args);
      } finally {
        expect(plainGit(ownTree.path, ['symbolic-ref', 'HEAD', `refs/heads/${ownTree.branch}`]).status).toBe(0);
      }
    });
    const result = await read.call('read_project_git', { section: 'diff', path: 'tracked.txt' });
    expect(result.data?.text).toContain('-owned baseline');
    expect(result.data?.text).not.toContain('foreign branch contents');
  });

  it('reconstructs diff pages and reports upstream clipping separately from pagination', async () => {
    const { repo, client } = await setup();
    const sha = commit(repo, 'A sizeable patch', 'moderate.txt', 'abcdefghijklmnop\n'.repeat(1400));
    const largeSha = commit(repo, 'A capped patch', 'large.txt', 'abcdefghijklmnop\n'.repeat(35_000));
    const api = client();
    const read = (sha: string, path: string, page: object = {}) => api.call('read_project_git', { section: 'diff', sha, path, ...page });
    const first = (await read(sha, 'moderate.txt')).data;
    expect(first).toMatchObject({ sourceLimited: false, offset: 0, nextOffset: 12000 });
    let patch = first.text;
    let offset = first.nextOffset;
    while (offset !== null) {
      const page = (await read(sha, 'moderate.txt', { offset, contentHash: first.contentHash })).data;
      patch += page.text;
      offset = page.nextOffset;
    }
    expect(patch).toBe(await gitCommands.gitText(repo, ['show', '--format=', sha, '--', 'moderate.txt']) + '\n');
    const large = (await read(largeSha, 'large.txt')).data;
    expect(large).toMatchObject({ sourceLimited: true, nextOffset: 12000 });
    const last = (await read(largeSha, 'large.txt', { offset: large.totalChars, contentHash: large.contentHash })).data;
    expect(last).toMatchObject({ sourceLimited: true, nextOffset: null });
    const graph1 = (await api.call('read_project_git', { section: 'graph', limit: 1 })).data;
    expect(graph1).toMatchObject({ commits: [{ sha: largeSha }], nextOffset: 1, sourceLimited: false });
    const graph2 = (await api.call('read_project_git', { section: 'graph', offset: 1, snapshotHash: graph1.snapshotHash })).data;
    expect(graph2?.commits[0]).toMatchObject({ sha });
  });

  it('does not implicitly fetch absent objects from a promisor remote', async () => {
    const { repo, client } = await setup();
    expect(plainGit(repo, ['config', 'uploadpack.allowFilter', 'true']).status).toBe(0);
    const partialPath = join(dir, 'partial');
    expect(plainGit(dir, ['clone', '--quiet', '--no-checkout', '--filter=blob:none', pathToFileURL(repo).href, partialPath]).status).toBe(0);
    const partial = await rt.projects.register({ repoPath: partialPath }, 'test');
    const sha = await gitCommands.gitText(partialPath, ['rev-parse', 'HEAD']);
    const before = plainGit(partialPath, ['count-objects', '-v']).stdout;
    const api = client(undefined, undefined, partial);
    const result = await api.call('read_project_git', { section: 'diff', sha, path: 'README.md' });
    expect(result.error).toBeDefined();
    expect(plainGit(partialPath, ['count-objects', '-v']).stdout).toBe(before);
  });

  it('drops a Git response if the live lease is revoked while Git is being read', async () => {
    const { client } = await setup();
    const controller = new AbortController();
    const api = client(undefined, controller);
    expect(api.tools).toContain('read_project_git');
    const graph = rt.git.graph.bind(rt.git);
    vi.spyOn(rt.git, 'graph').mockImplementation(async (...args) => {
      const result = await graph(...args);
      controller.abort();
      return result;
    });
    await expect(api.call('read_project_git', { section: 'graph' })).rejects.toMatchObject({ code: 'unauthorized' });
  });

  it('does not start the second Git status read after the live lease is revoked', async () => {
    const { client } = await setup();
    const controller = new AbortController();
    const api = client(undefined, controller);
    const scopeStatus = rt.git.scopeStatus.bind(rt.git);
    vi.spyOn(rt.git, 'scopeStatus').mockImplementation(async (...args) => {
      const result = await scopeStatus(...args);
      controller.abort();
      return result;
    });
    const summary = vi.spyOn(rt.git, 'statusSummary');
    await expect(api.call('read_project_git', { section: 'status' })).rejects.toMatchObject({ code: 'unauthorized' });
    expect(summary).not.toHaveBeenCalled();
  });

  it('shows active workflow definitions and visible effective board assignments only', async () => {
    const { project, foreign, item, client } = await setup();
    const own = item('Analyze invoice parsing', project.id, 'subtask');
    const unrelated = item('Restructure ingestion', project.id, 'subtask');
    const foreignWork = item('Review archive material', foreign.id, 'subtask');
    const custom = rt.workflows.create({ fromKey: 'small', name: 'Archived experiment' }, 'test');
    const legacy = rt.workItems.create({ projectId: project.id, title: 'Older board assignment', type: 'subtask', template: custom.key }, 'test');
    rt.workflows.archive(custom.key, 'test');
    const hub = client(), task = client(own);
    const read = (api: typeof hub, input: object) => api.call('read_project_workflows', input);
    expect((await read(hub, { section: 'list' })).data?.items).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'small' })]));
    expect((await read(hub, { section: 'detail', workflowKey: custom.key })).error).toBeDefined();
    expect((await read(hub, { section: 'detail', workflowKey: 'small' })).data).toMatchObject({ workflow: { key: 'small' }, steps: { items: expect.arrayContaining([expect.objectContaining({ type: 'implementation' })]) } });
    const hubAssignments = (await read(hub, { section: 'assignments', workflowKey: 'small' })).data?.items;
    expect(hubAssignments?.map((row: { workItemId: string }) => row.workItemId)).toEqual(expect.arrayContaining([own.id, unrelated.id]));
    expect(hubAssignments).toEqual(expect.arrayContaining([expect.objectContaining({ workItemId: legacy.id, fellBack: true })]));
    expect(JSON.stringify(hubAssignments)).not.toContain(foreignWork.id);
    expect((await read(task, { section: 'assignments', workflowKey: 'small' })).data?.items).toEqual([expect.objectContaining({ workItemId: own.id, workflowKey: 'small' })]);
  });
});

function commit(cwd: string, message: string, name: string, content: string, workItemId?: string): string {
  writeFileSync(join(cwd, name), content);
  expect(plainGit(cwd, ['add', '--', name]).status).toBe(0);
  expect(plainGit(cwd, ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false',
    'commit', '-qm', message, ...(workItemId ? ['-m', `Orqestria-Work-Item: ${workItemId}`] : [])]).status).toBe(0);
  return plainGit(cwd, ['rev-parse', 'HEAD']).stdout.trim();
}
