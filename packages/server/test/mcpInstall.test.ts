import { randomUUID } from 'node:crypto';
import { adapters, addArgs, removeArgs, type listMcp, type McpListing, type McpServerInfo, type McpServerSpec, type ProviderId } from '@orqestria/providers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProviderHealthService } from '../src/providerHealth.ts';
import { runCli, type CliRunner } from '../src/mcpInstall.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, fakeListModels, fakeProbe, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

type Probe = NonNullable<typeof fakeProbe>;
type Exit = { exitCode: number | null; stdout?: string; stderr?: string; timedOut?: boolean };

const server = (name: string, extra: Partial<McpServerInfo> = {}): McpServerInfo => ({ name, kind: 'own', transport: 'stdio', host: null, status: 'connected', ...extra });
const listing = (provider: ProviderId, servers: McpServerInfo[], error?: string): McpListing => ({ provider, servers, skipped: 0, ...(error ? { error } : {}), checkedAt: new Date().toISOString() });
const providerOf = (binary: string): ProviderId => (Object.keys(adapters) as ProviderId[]).find((id) => adapters[id].binary === binary)!;

const remote: McpServerSpec = { name: 'context7', description: 'Library docs', kind: 'remote', url: 'https://mcp.example.test/mcp' };

/**
 * A runtime whose CLIs are fakes: `runner` answers from `exits` (exit 0 by default) and, like a real
 * CLI, makes the server appear in (or vanish from) the list `lister` gives. No CLI is ever started.
 */
async function setup(options: { probe?: Probe } = {}) {
  dir = scratchDir();
  const home = `${dir}/mcp-home`;
  const answers: Partial<Record<ProviderId, McpServerInfo[]>> = {};
  const listErrors: Partial<Record<ProviderId, string>> = {};
  const exits: Partial<Record<ProviderId, Exit>> = {};
  const state = { name: 'context7' };
  const lister = vi.fn<typeof listMcp>(async (adapter) => listing(adapter.id, answers[adapter.id] ?? [], listErrors[adapter.id]));
  const runner = vi.fn<CliRunner>(async (binary, args) => {
    const provider = providerOf(binary);
    const exit = exits[provider] ?? { exitCode: 0 };
    if (exit.exitCode === 0) {
      if (args[1] === 'add') answers[provider] = [...(answers[provider] ?? []), server(state.name)];
      if (args[1] === 'remove') answers[provider] = (answers[provider] ?? []).filter((s) => s.name !== args.at(-1));
    }
    return { exitCode: exit.exitCode, stdout: exit.stdout ?? '', stderr: exit.stderr ?? '', timedOut: exit.timedOut ?? false };
  });
  const providers = new ProviderHealthService({ cwd: dir, ttlMs: 0, probeFn: options.probe ?? fakeProbe!, listModelsFn: fakeListModels! });
  const rt = makeRuntime(dir, {}, { mcpList: lister, mcpHome: home, mcpRun: runner, providers });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo }, 'test');
  const install = (spec: McpServerSpec, chosen: ProviderId[], extra: { source?: 'form' | 'registry' | 'readme'; registryId?: string } = {}, projectId = project.id) =>
    rt.mcpInstall.install(projectId, { spec, providers: chosen, source: extra.source ?? 'form', ...(extra.registryId ? { registryId: extra.registryId } : {}) }, 'test');
  return { rt, project, repo, lister, runner, answers, listErrors, exits, state, install, dir: dir! };
}

function eventsOf(rt: Runtime, type: string) {
  return rt.events.readAfter({ after: 0, limit: 10_000 }).filter((e) => e.type === type);
}

function insertPolicy(rt: Runtime, provider: ProviderId, serverName: string, projectId: string | null = null): void {
  rt.db.prepare('INSERT INTO mcp_tool_policies (provider, server_name, project_id, mode, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(provider, serverName, projectId, 'all', new Date().toISOString());
}

const policies = (rt: Runtime) => (rt.db.prepare("SELECT provider, server_name, project_id FROM mcp_tool_policies ORDER BY provider, server_name, COALESCE(project_id, '')").all() as unknown as Array<{ provider: string; server_name: string; project_id: string | null }>)
  .map((p) => [p.provider, p.server_name, p.project_id]);

/** A policy left from before, narrowed to one tool, as Choose saves it. */
function insertNarrowed(rt: Runtime, provider: ProviderId, serverName: string, projectId: string | null = null): void {
  rt.db.prepare("INSERT INTO mcp_tool_policies (provider, server_name, project_id, mode, allowed, tools, listed_at, updated_at) VALUES (?, ?, ?, 'choose', '[\"peek\"]', '[{\"name\":\"peek\",\"description\":\"\",\"readOnly\":true}]', ?, ?)")
    .run(provider, serverName, projectId, new Date().toISOString(), new Date().toISOString());
}

const installRows = (rt: Runtime) => rt.mcpInstall.installs().map((i) => [i.provider, i.name, i.projectId]);

/** A row of mcp_installs, as an earlier install wrote it. */
function insertInstall(rt: Runtime, provider: ProviderId, name: string, scope: 'user' | 'local' | null, projectId: string | null): void {
  rt.db.prepare("INSERT INTO mcp_installs (id, provider, name, scope, project_id, description, source, registry_id, installed_by, installed_at) VALUES (?, ?, ?, ?, ?, NULL, 'form', NULL, 'test', ?)")
    .run(randomUUID(), provider, name, scope, projectId, new Date(Date.now() - 60_000).toISOString());
}

describe('installing an MCP server', () => {
  it('installs into each chosen CLI, records only the successes, and refreshes their lists', async () => {
    const { rt, project, runner, lister, exits, install } = await setup();
    exits.codex = { exitCode: 1, stderr: 'warning: slow start\nerror: boom https://x.test/?t=SECRET' };

    const results = await install(remote, ['claude-code', 'codex']);

    expect(results).toEqual([{ provider: 'claude-code', outcome: 'installed' }, { provider: 'codex', outcome: 'failed', reason: expect.not.stringContaining('SECRET') }]);
    expect(results[1]!.reason).toBe('warning: slow start\nerror: boom <url>');
    expect(rt.mcpInstall.installs().map((i) => i.provider)).toEqual(['claude-code']);
    expect(rt.mcpInstall.installs()[0]).toMatchObject({
      provider: 'claude-code', name: 'context7', scope: 'user', projectId: null, description: 'Library docs', source: 'form', registryId: null, installedBy: 'test',
    });
    expect(rt.mcpInstall.installs()[0]!.id).toEqual(expect.any(String));
    expect(runner).toHaveBeenCalledWith('claude', addArgs('claude-code', remote), expect.any(String), 30_000);
    expect(runner).toHaveBeenCalledWith('codex', addArgs('codex', remote), expect.any(String), 30_000);
    // The name was checked with a fresh listing in the project's folder, before anything ran.
    expect(lister).toHaveBeenCalledWith(adapters['claude-code'], project.repoPath);
    expect(lister.mock.invocationCallOrder[0]).toBeLessThan(runner.mock.invocationCallOrder[0]!);

    // Only the CLI that took the server has its list refreshed (the new server is in it now).
    const snaps = await rt.mcp.snapshots(project.id);
    expect(snaps['claude-code'].servers.map((s) => s.name)).toEqual(['context7']);
    expect(snaps.codex.checkedAt).toBeNull();
    expect(eventsOf(rt, 'mcp.installed').map((e) => e.payload)).toEqual([{ provider: 'claude-code', name: 'context7' }]);
    expect(eventsOf(rt, 'mcp.refreshed').map((e) => (e.payload as { provider: string }).provider)).toEqual(['claude-code']);
  });

  it('runs a CLI in the Orqestria data folder, and keeps the source and registry id', async () => {
    const { rt, runner, state, install } = await setup();
    state.name = 'srv';
    await install({ name: 'srv', kind: 'local', command: 'npx', args: [{ value: '-y' }, { value: 'srv-mcp' }] }, ['codex', 'antigravity', 'claude-code'], { source: 'registry', registryId: 'io.example/srv' });
    for (const [binary] of runner.mock.calls) expect(runner).toHaveBeenCalledWith(binary, expect.any(Array), rt.config.home, 30_000);
    // Run one after the other, in the order given.
    expect(runner.mock.calls.map(([binary]) => binary)).toEqual(['codex', 'agy', 'claude']);
    expect(rt.mcpInstall.installs().map((i) => [i.provider, i.scope, i.projectId, i.source, i.registryId])).toEqual([
      ['codex', null, null, 'registry', 'io.example/srv'],
      ['antigravity', null, null, 'registry', 'io.example/srv'],
      ['claude-code', 'user', null, 'registry', 'io.example/srv'],
    ]);
  });

  it('skips a CLI that already has the name, or cannot take the server, and runs nothing there', async () => {
    const { rt, runner, answers, install } = await setup();
    answers.antigravity = [server('context7', { status: 'on' })];
    const withHeader: McpServerSpec = { ...remote, headers: [{ name: 'Authorization', value: 'Bearer SECRET-H' }] };

    const results = await install(withHeader, ['claude-code', 'codex', 'antigravity']);

    expect(results).toEqual([
      { provider: 'claude-code', outcome: 'installed' },
      { provider: 'codex', outcome: 'skipped', reason: 'Codex cannot set these headers from its command line' },
      { provider: 'antigravity', outcome: 'skipped', reason: 'Antigravity already has a server with this name' },
    ]);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(runner).toHaveBeenCalledWith('claude', addArgs('claude-code', withHeader), expect.any(String), 30_000);
    expect(rt.mcpInstall.installs().map((i) => i.provider)).toEqual(['claude-code']);
    expect(eventsOf(rt, 'mcp.installed')).toHaveLength(1);
  });

  it('leaves out the header and environment rows left empty, so Codex takes a server whose only header is unset', async () => {
    const { rt, runner, install } = await setup();
    const unsetHeader: McpServerSpec = { ...remote, headers: [{ name: 'Authorization', value: '' }] };

    expect(await install(unsetHeader, ['codex', 'claude-code'])).toEqual([{ provider: 'codex', outcome: 'installed' }, { provider: 'claude-code', outcome: 'installed' }]);
    expect(runner).toHaveBeenCalledWith('codex', ['mcp', 'add', 'context7', '--url', 'https://mcp.example.test/mcp'], expect.any(String), 30_000);
    expect(runner).toHaveBeenCalledWith('claude', ['mcp', 'add', '-s', 'user', '--transport', 'http', 'context7', 'https://mcp.example.test/mcp'], expect.any(String), 30_000);
    expect(rt.mcpInstall.installs().map((i) => i.provider)).toEqual(['codex', 'claude-code']);
  });

  it('does not let docker pass on a host variable whose row was left empty', async () => {
    const { runner, state, install } = await setup();
    state.name = 'gh';
    const docker: McpServerSpec = {
      name: 'gh', kind: 'local', command: 'docker',
      args: ['run', '-i', '--rm', '-e', 'GITHUB_TOKEN', 'ghcr.io/github/github-mcp-server'].map((value) => ({ value })),
      env: [{ name: 'GITHUB_TOKEN', value: '' }],
    };
    expect(await install(docker, ['codex'])).toEqual([{ provider: 'codex', outcome: 'installed' }]);
    expect(runner).toHaveBeenCalledWith('codex', ['mcp', 'add', 'gh', '--', 'docker', 'run', '-i', '--rm', 'ghcr.io/github/github-mcp-server'], expect.any(String), 30_000);
  });

  it('skips a CLI that is not installed or not signed in, and one whose servers could not be listed', async () => {
    const probe: Probe = async (adapter) => ({
      provider: adapter.id,
      installed: adapter.id !== 'codex',
      version: 'test',
      auth: { state: adapter.id === 'antigravity' ? 'logged_out' : adapter.id === 'claude-code' ? 'unknown' : 'logged_in', source: 'test' },
    });
    const { rt, runner, listErrors, install } = await setup({ probe });
    expect(await install(remote, ['codex', 'antigravity'])).toEqual([
      { provider: 'codex', outcome: 'skipped', reason: 'Codex is not installed' },
      { provider: 'antigravity', outcome: 'skipped', reason: 'Antigravity is not signed in' },
    ]);
    expect(runner).not.toHaveBeenCalled();

    // A CLI that cannot say whether it is signed in is still tried; but not when its listing fails: the name could be taken.
    listErrors['claude-code'] = 'claude mcp list exited with 1';
    expect(await install(remote, ['claude-code'])).toEqual([{ provider: 'claude-code', outcome: 'skipped', reason: 'Could not read the servers Claude Code has, so nothing was changed' }]);
    expect(runner).not.toHaveBeenCalled();
    expect(rt.mcpInstall.installs()).toEqual([]);
  });

  it('reports a timeout, a silent failure and a runner that throws, and goes on with the other CLIs', async () => {
    const { rt, runner, exits, install } = await setup();
    exits['claude-code'] = { exitCode: null, timedOut: true, stderr: 'partial' };
    exits.codex = { exitCode: 2, stdout: 'Added server with header Authorization: SECRET-OUT' };
    runner.mockImplementation(async (binary) => {
      if (binary === 'agy') throw new Error('spawn exploded');
      const exit = exits[providerOf(binary)]!;
      return { exitCode: exit.exitCode, stdout: exit.stdout ?? '', stderr: exit.stderr ?? '', timedOut: exit.timedOut ?? false };
    });

    const results = await install(remote, ['claude-code', 'codex', 'antigravity']);

    expect(results).toEqual([
      { provider: 'claude-code', outcome: 'failed', reason: 'Claude Code did not finish within 30 seconds' },
      // The CLI's stdout is never shown: it can repeat the secrets it was given.
      { provider: 'codex', outcome: 'failed', reason: 'Codex failed without saying why' },
      { provider: 'antigravity', outcome: 'failed', reason: 'Antigravity failed without saying why' },
    ]);
    expect(rt.mcpInstall.installs()).toEqual([]);
    expect(eventsOf(rt, 'mcp.installed')).toEqual([]);
  });

  it('keeps a server the CLI added before it ran out of time, as Codex does while it waits for a sign-in', async () => {
    const { rt, project, runner, answers, install } = await setup();
    // codex 0.155.0 (2026-10-19): `codex mcp add <name> --url <server that offers OAuth>` writes the
    // server first, then opens the browser and waits for the sign-in until it is stopped.
    runner.mockImplementation(async (binary, args) => {
      const provider = providerOf(binary);
      if (args[1] === 'add') answers[provider] = [...(answers[provider] ?? []), server('context7', { transport: 'http', status: 'needs_sign_in', oauth: true })];
      if (args[1] === 'remove') answers[provider] = (answers[provider] ?? []).filter((s) => s.name !== args.at(-1));
      const timedOut = provider === 'codex' && args[1] === 'add';
      return { exitCode: timedOut ? null : 0, stdout: timedOut ? "Added global MCP server 'context7'.\nDetected OAuth support. Starting OAuth flow…" : '', stderr: '', timedOut };
    });

    const results = await install(remote, ['codex']);

    expect(results).toEqual([{ provider: 'codex', outcome: 'installed', reason: 'Codex did not finish within 30 seconds, but it lists the server now; it was probably waiting for a sign-in in the browser' }]);
    expect(rt.mcpInstall.installs().map((i) => [i.provider, i.name])).toEqual([['codex', 'context7']]);
    expect(eventsOf(rt, 'mcp.installed').map((e) => e.payload)).toEqual([{ provider: 'codex', name: 'context7' }]);
    expect((await rt.mcp.snapshots(project.id)).codex.servers.map((s) => s.name)).toEqual(['context7']);
    // Orqestria can take it out again like any server it installed.
    expect(await rt.mcpInstall.remove(project.id, rt.mcpInstall.installs()[0]!.id, 'test')).toEqual({ provider: 'codex', outcome: 'removed' });

    // A CLI that ran out of time and does not list the server did not add it.
    runner.mockImplementation(async () => ({ exitCode: null, stdout: '', stderr: '', timedOut: true }));
    expect(await install(remote, ['codex'])).toEqual([{ provider: 'codex', outcome: 'failed', reason: 'Codex did not finish within 30 seconds' }]);
    expect(rt.mcpInstall.installs()).toEqual([]);
  });

  it('says a server may have been added when the CLI ran out of time and its list cannot be read afterwards', async () => {
    const { rt, project, runner, listErrors, install } = await setup();
    runner.mockImplementation(async () => {
      listErrors.codex = 'codex mcp list --json exited with 1';
      return { exitCode: null, stdout: '', stderr: '', timedOut: true };
    });

    expect(await install(remote, ['codex'])).toEqual([{
      provider: 'codex',
      outcome: 'failed',
      reason: "Codex did not finish within 30 seconds and its list could not be read afterwards: the server may have been added; check Codex's list",
    }]);
    expect(rt.mcpInstall.installs()).toEqual([]);
    // The page's list of that CLI is read again, so it shows what Codex has once it can be read.
    expect(eventsOf(rt, 'mcp.refreshed').map((e) => e.payload)).toEqual([{ provider: 'codex', servers: 0, error: 'codex mcp list --json exited with 1' }]);
    expect((await rt.mcp.snapshots(project.id)).codex.error).toBe('codex mcp list --json exited with 1');
  });

  it('does not let a failing refresh turn a finished install into a failure', async () => {
    const { rt, lister, install } = await setup();
    lister.mockResolvedValueOnce(listing('claude-code', [])); // the name check
    lister.mockRejectedValueOnce(new Error('listing exploded')); // the refresh
    expect(await install(remote, ['claude-code'])).toEqual([{ provider: 'claude-code', outcome: 'installed' }]);
    expect(rt.mcpInstall.installs()).toHaveLength(1);
  });

  it('never stores or emits a secret', async () => {
    const { rt, project, exits, install, state } = await setup();
    const local: McpServerSpec = {
      name: 'local-secret',
      description: 'Needs a key',
      kind: 'local',
      command: 'npx',
      args: [{ value: '-y' }, { value: '--api-key=SECRET-ARG', secret: true }],
      env: [{ name: 'TOKEN', value: 'SECRET-ENV' }],
    };
    const hosted: McpServerSpec = {
      name: 'hosted-secret',
      kind: 'remote',
      url: 'https://mcp.example.test/mcp?key=SECRET-Q',
      headers: [{ name: 'Authorization', value: 'Bearer SECRET-H' }],
    };
    // The CLIs repeat what they were given when they complain.
    exits.codex = { exitCode: 1, stderr: 'error: bad env TOKEN=SECRET-ENV for npx -y --api-key=SECRET-ARG' };
    exits.antigravity = { exitCode: 1, stderr: 'unauthorized: Authorization: Bearer SECRET-H (https://mcp.example.test/mcp?key=SECRET-Q)' };

    state.name = local.name;
    const localResults = await install(local, ['claude-code', 'codex']);
    state.name = hosted.name;
    const hostedResults = await install(hosted, ['claude-code', 'antigravity']);

    expect(localResults.map((r) => r.outcome)).toEqual(['installed', 'failed']);
    expect(hostedResults.map((r) => r.outcome)).toEqual(['installed', 'failed']);
    expect(localResults[1]!.reason).toContain('bad env');
    expect(hostedResults[1]!.reason).toContain('unauthorized');
    expect(JSON.stringify([localResults, hostedResults])).not.toContain('SECRET');

    const stored = ['mcp_installs', 'mcp_tool_policies', 'mcp_snapshots', 'mcp_assignments', 'events']
      .map((table) => JSON.stringify(rt.db.prepare(`SELECT * FROM ${table}`).all()))
      .join('\n');
    expect(stored).not.toContain('SECRET');
    expect(rt.db.prepare('SELECT COUNT(*) AS n FROM mcp_installs').get()).toEqual({ n: 2 });
    expect(eventsOf(rt, 'mcp.installed').map((e) => e.payload)).toEqual([
      { provider: 'claude-code', name: 'local-secret' },
      { provider: 'claude-code', name: 'hosted-secret' },
    ]);
    // Every event of the project, secrets or not, holds names only.
    expect(JSON.stringify(rt.events.readAfter({ projectId: project.id, limit: 10_000 }))).not.toMatch(/mcp\.example|npx|Bearer/);
  });

  it('rejects an invalid spec before running anything', async () => {
    const { rt, runner, lister, install } = await setup();
    const bad = { ...remote, name: 'a b' };
    await expect(install(bad, ['claude-code'])).rejects.toMatchObject({
      code: 'validation_error',
      message: expect.stringContaining('The name can use'),
      details: { problems: ['name'] },
    });
    await expect(install({ ...remote, url: 'http://example.test/mcp' }, ['claude-code'])).rejects.toMatchObject({ code: 'validation_error', details: { problems: ['url'] } });
    await expect(install({ name: 'x', kind: 'local', command: 'npx;rm' }, ['codex'])).rejects.toMatchObject({ code: 'validation_error', details: { problems: ['command'] } });
    await expect(install(remote, [])).rejects.toMatchObject({ code: 'validation_error', message: 'Choose at least one CLI to install into' });
    await expect(install(remote, ['nope' as ProviderId])).rejects.toMatchObject({ code: 'validation_error', message: 'No such CLI' });
    await expect(install(remote, ['codex'], { source: 'elsewhere' as 'form' })).rejects.toMatchObject({ code: 'validation_error' });
    await expect(install(remote, ['codex'], {}, 'missing-project')).rejects.toMatchObject({ code: 'not_found' });
    expect(runner).not.toHaveBeenCalled();
    expect(lister).not.toHaveBeenCalled();
    expect(rt.mcpInstall.installs()).toEqual([]);
  });

  it('runs a CLI once even when it is named twice, and ignores the Claude scope elsewhere', async () => {
    const { rt, runner, install } = await setup();
    const scoped: McpServerSpec = { ...remote, claudeScope: 'local' };
    await install(scoped, ['codex', 'codex']);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(runner).toHaveBeenCalledWith('codex', addArgs('codex', scoped), rt.config.home, 30_000);
    expect(rt.mcpInstall.installs()[0]).toMatchObject({ provider: 'codex', scope: null, projectId: null });
  });

  it('installs a Claude local-scope server in the project folder and keys it by project', async () => {
    const { rt, project, dir: root, runner, answers, install } = await setup();
    const local: McpServerSpec = { ...remote, claudeScope: 'local' };
    const other = await rt.projects.register({ repoPath: await makeRepo(root, 'other') }, 'test');

    expect(await install(local, ['claude-code'])).toEqual([{ provider: 'claude-code', outcome: 'installed' }]);
    expect(runner).toHaveBeenCalledWith('claude', addArgs('claude-code', local), project.repoPath, 30_000);
    expect(rt.mcpInstall.installs()).toMatchObject([{ provider: 'claude-code', name: 'context7', scope: 'local', projectId: project.id }]);

    // The same name in another project's local scope is another server: it has its own row.
    runner.mockClear();
    answers['claude-code'] = []; // Claude lists a local-scope server only in its own project's folder
    expect(await install(local, ['claude-code'], {}, other.id)).toEqual([{ provider: 'claude-code', outcome: 'installed' }]);
    expect(runner).toHaveBeenCalledWith('claude', addArgs('claude-code', local), other.repoPath, 30_000);
    expect(rt.mcpInstall.installs().map((i) => [i.scope, i.projectId])).toEqual([['local', project.id], ['local', other.id]]);
  });

  it('replaces the row of a server that was removed outside Orqestria and is installed again', async () => {
    const { rt, answers, install } = await setup();
    await install(remote, ['codex']);
    const first = rt.mcpInstall.installs()[0]!;
    answers.codex = []; // the person removed it in Codex itself
    await install(remote, ['codex']);
    const rows = rt.mcpInstall.installs();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).not.toBe(first.id);
  });

  it('starts a server it installs at All tools: a policy left for that name and scope is gone, on every CLI', async () => {
    const { rt, project, dir: root, install } = await setup();
    const other = await rt.projects.register({ repoPath: await makeRepo(root, 'other') }, 'test');
    // Policies of an earlier server of this name, which the person removed by hand (no install row).
    insertNarrowed(rt, 'claude-code', 'context7');
    insertNarrowed(rt, 'codex', 'context7');
    insertNarrowed(rt, 'claude-code', 'context7', project.id);
    insertNarrowed(rt, 'claude-code', 'context7', other.id);
    insertNarrowed(rt, 'codex', 'other-server');

    expect(await install(remote, ['claude-code', 'codex'])).toEqual([{ provider: 'claude-code', outcome: 'installed' }, { provider: 'codex', outcome: 'installed' }]);
    // The new server has no policy, so it runs with all of its tools; the local-scope ones are other servers.
    expect(policies(rt).sort()).toEqual([['claude-code', 'context7', project.id], ['claude-code', 'context7', other.id], ['codex', 'other-server', null]].sort());
    expect(rt.mcpTools.get('codex', 'context7', null)).toBeNull();

    // A local-scope install takes the policy of its own project's key only.
    await rt.mcpInstall.remove(project.id, rt.mcpInstall.installs()[0]!.id, 'test');
    expect(await install({ ...remote, claudeScope: 'local' }, ['claude-code'])).toEqual([{ provider: 'claude-code', outcome: 'installed' }]);
    expect(policies(rt)).toEqual([['claude-code', 'context7', other.id], ['codex', 'other-server', null]]);
  });

  it('refuses a Claude Code scope other than all projects or this project, before anything runs', async () => {
    const { rt, runner, lister, install } = await setup();
    await expect(install({ ...remote, claudeScope: 'project' as 'user' }, ['claude-code'])).rejects.toMatchObject({
      code: 'validation_error',
      message: 'The Claude Code scope must be All projects or This project only',
    });
    expect(runner).not.toHaveBeenCalled();
    expect(lister).not.toHaveBeenCalled();
    expect(rt.mcpInstall.installs()).toEqual([]);
  });

  it('turns an unexpected error in one CLI into that CLI failing, and still reports the others', async () => {
    const { rt, runner, install } = await setup();
    // The database refuses the record of the first install (the CLI has already added the server).
    const append = rt.events.append.bind(rt.events);
    const spy = vi.spyOn(rt.events, 'append').mockImplementation((event) => {
      if (event.type === 'mcp.installed' && event.payload && (event.payload as { provider: string }).provider === 'claude-code') throw new Error('disk I/O error');
      return append(event);
    });

    const results = await install(remote, ['claude-code', 'codex', 'antigravity']);

    expect(results).toEqual([
      { provider: 'claude-code', outcome: 'failed', reason: "Something went wrong in Orqestria after it ran Claude Code's add command; check Claude Code's list on its Details page" },
      { provider: 'codex', outcome: 'installed' },
      { provider: 'antigravity', outcome: 'installed' },
    ]);
    expect(runner.mock.calls.map(([binary]) => binary)).toEqual(['claude', 'codex', 'agy']);
    // The CLI has the server, so Orqestria still remembers it installed it (and can remove it).
    expect(installRows(rt)).toEqual([['claude-code', 'context7', null], ['codex', 'context7', null], ['antigravity', 'context7', null]]);
    spy.mockRestore();
  });

  it('says nothing was installed into a CLI when the error comes before its add command', async () => {
    const { rt, runner, answers, install } = await setup();
    // Codex lists a server, so its name check reads what Orqestria installed (an empty list would skip that read).
    answers.codex = [server('hand-made')];
    const prepare = rt.db.prepare.bind(rt.db);
    let broken = true;
    const spy = vi.spyOn(rt.db, 'prepare').mockImplementation((sql: string) => {
      // The first read of what Orqestria installed, in the name check of the first CLI.
      if (broken && sql.includes('FROM mcp_installs')) {
        broken = false;
        throw new Error('database is locked');
      }
      return prepare(sql);
    });

    const results = await install(remote, ['codex', 'claude-code']);

    expect(results).toEqual([
      { provider: 'codex', outcome: 'failed', reason: 'Something went wrong in Orqestria before it ran Codex, so nothing was installed there' },
      { provider: 'claude-code', outcome: 'installed' },
    ]);
    expect(runner.mock.calls.map(([binary]) => binary)).toEqual(['claude']);
    spy.mockRestore();
    expect(installRows(rt)).toEqual([['claude-code', 'context7', null]]);
  });
});

describe('forgetting what a CLI no longer lists', () => {
  const forgotten = (rt: Runtime) => eventsOf(rt, 'mcp.install_forgotten').map((e) => ({ projectId: e.projectId, payload: e.payload }));

  it('keeps every install when a CLI lists no server at all: an empty list proves nothing', async () => {
    const { rt, project, answers, lister, state, install } = await setup();
    await install(remote, ['codex', 'claude-code']);
    insertNarrowed(rt, 'codex', 'context7');
    // A CLI update that keeps its servers elsewhere, or prints them where the parser finds none.
    answers.codex = [];

    await rt.mcp.refresh(project.id, 'codex', 'test');
    // The install's name check sees the same empty list (its refresh afterwards fails, so only the name check counts).
    state.name = 'other';
    lister.mockResolvedValueOnce(listing('codex', []));
    lister.mockResolvedValueOnce(listing('codex', [], 'codex mcp list --json timed out'));
    expect(await install({ ...remote, name: 'other' }, ['codex'])).toEqual([{ provider: 'codex', outcome: 'installed' }]);

    expect(installRows(rt)).toEqual([['codex', 'context7', null], ['claude-code', 'context7', null], ['codex', 'other', null]]);
    expect(policies(rt)).toEqual([['codex', 'context7', null]]);
    expect(forgotten(rt)).toEqual([]);
  });

  it("removes after an empty list by running the CLI's remove, and forgets the install only when that fails too", async () => {
    const { rt, project, runner, answers, exits, install } = await setup();
    await install(remote, ['codex', 'claude-code']);
    const [codex, claude] = rt.mcpInstall.installs();
    answers.codex = [];
    answers['claude-code'] = [];
    runner.mockClear();

    // The CLI still had it although it listed nothing: an ordinary remove.
    expect(await rt.mcpInstall.remove(project.id, claude!.id, 'test')).toEqual({ provider: 'claude-code', outcome: 'removed' });
    expect(runner).toHaveBeenCalledWith('claude', removeArgs('claude-code', 'context7', 'user'), rt.config.home, 30_000);

    // The CLI lists nothing and cannot remove it either: it is gone, and Orqestria forgets it.
    exits.codex = { exitCode: 1, stderr: 'No MCP server named context7' };
    expect(await rt.mcpInstall.remove(project.id, codex!.id, 'test')).toEqual({ provider: 'codex', outcome: 'removed', reason: 'context7 was no longer in Codex; Orqestria forgot it' });
    expect(runner).toHaveBeenCalledWith('codex', removeArgs('codex', 'context7'), rt.config.home, 30_000);
    expect(installRows(rt)).toEqual([]);
  });

  it('forgets only the install it removes after an empty list, and none after a remove that timed out', async () => {
    const { rt, project, answers, exits, state, install } = await setup();
    await install(remote, ['codex']);
    state.name = 'second';
    await install({ ...remote, name: 'second' }, ['codex']);
    const [first, second] = rt.mcpInstall.installs();
    answers.codex = [];

    // A timeout is no answer: the server may still be there.
    exits.codex = { exitCode: null, timedOut: true };
    expect(await rt.mcpInstall.remove(project.id, first!.id, 'test')).toMatchObject({ provider: 'codex', outcome: 'failed' });
    expect(installRows(rt)).toEqual([['codex', 'context7', null], ['codex', 'second', null]]);

    // An answered failure forgets that install alone; the other one is not touched by the empty list.
    exits.codex = { exitCode: 1, stderr: 'No MCP server named context7' };
    expect(await rt.mcpInstall.remove(project.id, first!.id, 'test')).toMatchObject({ provider: 'codex', outcome: 'removed' });
    expect(installRows(rt)).toEqual([['codex', 'second', null]]);
    expect(rt.mcpInstall.installs().map((i) => i.id)).toEqual([second!.id]);
  });

  it('keeps an install whose remove fails while the CLI still lists it', async () => {
    const { rt, project, exits, install } = await setup();
    await install(remote, ['codex']);
    exits.codex = { exitCode: 1, stderr: 'config is read-only' };
    expect(await rt.mcpInstall.remove(project.id, rt.mcpInstall.installs()[0]!.id, 'test')).toEqual({ provider: 'codex', outcome: 'failed', reason: 'config is read-only' });
    expect(installRows(rt)).toEqual([['codex', 'context7', null]]);
  });

  it('forgets an install, with its policy, once a refresh lists the CLI without it', async () => {
    const { rt, project, answers, lister, install } = await setup();
    await install(remote, ['codex', 'claude-code']);
    insertNarrowed(rt, 'codex', 'context7');
    answers.codex = [server('hand-made')]; // the person removed it in Codex itself

    // A listing that is not complete proves nothing.
    lister.mockResolvedValueOnce(listing('codex', [server('hand-made')], '1 lines could not be read'));
    await rt.mcp.refresh(project.id, 'codex', 'test');
    expect(installRows(rt)).toEqual([['codex', 'context7', null], ['claude-code', 'context7', null]]);

    await rt.mcp.refresh(project.id, 'codex', 'test');
    expect(installRows(rt)).toEqual([['claude-code', 'context7', null]]);
    expect(policies(rt)).toEqual([]);
    expect(forgotten(rt)).toEqual([{ projectId: project.id, payload: { provider: 'codex', name: 'context7' } }]);
    // The tile counts it no more, and a later hand-made server of that name is the person's.
    answers.codex = [server('context7')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    expect(installRows(rt)).toEqual([['claude-code', 'context7', null]]);
  });

  it("forgets the listing project's Claude local-scope install and the shared ones, never another project's", async () => {
    const { rt, project, dir: root, answers } = await setup();
    const other = await rt.projects.register({ repoPath: await makeRepo(root, 'other') }, 'test');
    // The same name in user scope, and in the local scope of each project (Claude lists a local one only in its own folder).
    for (const [scope, projectId] of [['local', project.id], ['local', other.id], ['user', null]] as const) {
      insertInstall(rt, 'claude-code', 'context7', scope, projectId);
      insertNarrowed(rt, 'claude-code', 'context7', projectId);
    }
    expect(installRows(rt)).toEqual([['claude-code', 'context7', project.id], ['claude-code', 'context7', other.id], ['claude-code', 'context7', null]]);

    // Claude lists this project without either: its local one and the shared one are gone, the other project's stays.
    answers['claude-code'] = [server('hand-made')];
    await rt.mcp.refresh(project.id, 'claude-code', 'test');
    expect(installRows(rt)).toEqual([['claude-code', 'context7', other.id]]);
    expect(policies(rt)).toEqual([['claude-code', 'context7', other.id]]);
  });

  it('keeps an install made after the listing started: it may not be in that listing yet', async () => {
    const { rt, project, answers, lister, install } = await setup();
    // A refresh whose listing is still running while the install goes through, and answers from before it.
    let answer!: (value: McpListing) => void;
    lister.mockImplementationOnce(() => new Promise<McpListing>((resolve) => { answer = resolve; }));
    const refreshing = rt.mcp.refresh(project.id, 'codex', 'test');
    await vi.waitFor(() => expect(answer).toBeDefined());
    // The install's own refresh waits for that same listing, so it answers once the install is recorded.
    const installing = install(remote, ['codex']);
    await vi.waitFor(() => expect(installRows(rt)).toEqual([['codex', 'context7', null]]));
    answer(listing('codex', [server('hand-made')]));
    expect(await installing).toEqual([{ provider: 'codex', outcome: 'installed' }]);
    await refreshing;
    expect(installRows(rt)).toEqual([['codex', 'context7', null]]);
    // The next listing that lacks it does forget it.
    answers.codex = [server('hand-made')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    expect(installRows(rt)).toEqual([]);
  });

  it("forgets what the install's name check does not find, before it installs", async () => {
    const { rt, answers, lister, state, install } = await setup();
    await install(remote, ['codex']);
    answers.codex = [server('hand-made')];
    state.name = 'other';
    // The name check lists Codex in full; the refresh after the install fails, so only the name check can forget.
    lister.mockResolvedValueOnce(listing('codex', [server('hand-made')]));
    lister.mockResolvedValueOnce(listing('codex', [], 'codex mcp list --json timed out'));
    expect(await install({ ...remote, name: 'other' }, ['codex'])).toEqual([{ provider: 'codex', outcome: 'installed' }]);
    expect(installRows(rt)).toEqual([['codex', 'other', null]]);
  });

  it('removes an install the CLI no longer lists without running the CLI, and says Orqestria forgot it', async () => {
    const { rt, project, runner, answers, lister, install } = await setup();
    await install(remote, ['codex', 'claude-code']);
    const [codex, claude] = rt.mcpInstall.installs();
    const maya = rt.agents.create({ name: 'Maya', role: 'Tester', provider: 'codex' }, 'test');
    rt.mcp.assign({ projectId: project.id, provider: 'codex', serverName: 'context7', agentId: maya.id, instruction: 'Use it.' }, 'test');
    insertNarrowed(rt, 'codex', 'context7');
    answers.codex = [server('hand-made')];
    runner.mockClear();

    expect(await rt.mcpInstall.remove(project.id, codex!.id, 'test')).toEqual({ provider: 'codex', outcome: 'removed', reason: 'context7 was no longer in Codex; Orqestria forgot it' });
    expect(runner).not.toHaveBeenCalled();
    expect(installRows(rt)).toEqual([['claude-code', 'context7', null]]);
    // As the confirmation said: its policy and its assignments go with it.
    expect(policies(rt)).toEqual([]);
    expect(rt.mcp.assignments(project.id)).toEqual([]);

    // A listing that fails says nothing: the CLI's remove runs, as before.
    lister.mockResolvedValueOnce(listing('claude-code', [], 'claude mcp list exited with 1'));
    expect(await rt.mcpInstall.remove(project.id, claude!.id, 'test')).toEqual({ provider: 'claude-code', outcome: 'removed' });
    expect(runner).toHaveBeenCalledWith('claude', removeArgs('claude-code', 'context7', 'user'), rt.config.home, 30_000);
    expect(installRows(rt)).toEqual([]);
  });
});

describe('removing an installed MCP server', () => {
  it('removes only what it installed, with its policy and assignments', async () => {
    const { rt, project, runner, answers, install } = await setup();
    answers.codex = [server('hand-made', { status: 'on' })];
    await install(remote, ['claude-code', 'codex']);
    const [claude, codex] = rt.mcpInstall.installs();
    const maya = rt.agents.create({ name: 'Maya', role: 'Tester', provider: 'codex' }, 'test');
    await rt.mcp.refresh(project.id, 'codex', 'test');
    const assign = (serverName: string) => rt.mcp.assign({ projectId: project.id, provider: 'codex', serverName, agentId: maya.id, instruction: 'Use it.' }, 'test');
    assign('context7');
    assign('hand-made');
    insertPolicy(rt, 'codex', 'context7');
    insertPolicy(rt, 'codex', 'hand-made');
    insertPolicy(rt, 'claude-code', 'context7');
    runner.mockClear();

    // Only ids Orqestria handed out can be removed; a hand-made server has none.
    await expect(rt.mcpInstall.remove(project.id, 'no-such-install', 'test')).rejects.toMatchObject({ code: 'not_found' });
    await expect(rt.mcpInstall.remove('missing-project', codex!.id, 'test')).rejects.toMatchObject({ code: 'not_found' });
    expect(runner).not.toHaveBeenCalled();

    expect(await rt.mcpInstall.remove(project.id, codex!.id, 'test')).toEqual({ provider: 'codex', outcome: 'removed' });
    expect(runner).toHaveBeenCalledTimes(1);
    expect(runner).toHaveBeenCalledWith('codex', removeArgs('codex', 'context7'), rt.config.home, 30_000);
    expect(rt.mcpInstall.installs().map((i) => [i.id, i.provider])).toEqual([[claude!.id, 'claude-code']]);
    expect(policies(rt)).toEqual([['claude-code', 'context7', null], ['codex', 'hand-made', null]]);
    expect(rt.mcp.assignments(project.id).map((a) => a.serverName)).toEqual(['hand-made']);
    expect(eventsOf(rt, 'mcp.removed').map((e) => e.payload)).toEqual([{ provider: 'codex', name: 'context7' }]);
    // The list was read again: the server is gone from it, the hand-made one is still there.
    expect((await rt.mcp.snapshots(project.id)).codex.servers.map((s) => s.name)).toEqual(['hand-made']);
    expect(answers.codex.map((s) => s.name)).toEqual(['hand-made']);
  });

  it('keeps everything when the CLI does not confirm', async () => {
    const { rt, project, runner, exits, install } = await setup();
    await install(remote, ['claude-code']);
    const installed = rt.mcpInstall.installs()[0]!;
    insertPolicy(rt, 'claude-code', 'context7');
    exits['claude-code'] = { exitCode: 1, stderr: 'No MCP server found with name: context7 (https://x.test/?t=SECRET)' };

    expect(await rt.mcpInstall.remove(project.id, installed.id, 'test')).toEqual({
      provider: 'claude-code',
      outcome: 'failed',
      reason: 'No MCP server found with name: context7 (<url>',
    });
    expect(runner).toHaveBeenLastCalledWith('claude', removeArgs('claude-code', 'context7', 'user'), rt.config.home, 30_000);
    expect(rt.mcpInstall.installs()).toHaveLength(1);
    expect(policies(rt)).toEqual([['claude-code', 'context7', null]]);
    expect(eventsOf(rt, 'mcp.removed')).toEqual([]);

    exits['claude-code'] = { exitCode: null, timedOut: true };
    expect(await rt.mcpInstall.remove(project.id, installed.id, 'test')).toEqual({ provider: 'claude-code', outcome: 'failed', reason: 'Claude Code did not finish within 30 seconds' });
    expect(rt.mcpInstall.installs()).toHaveLength(1);
  });

  it('removes a Claude local-scope server from its own project only, in that project folder', async () => {
    const { rt, project, dir: root, runner, install } = await setup();
    const other = await rt.projects.register({ repoPath: await makeRepo(root, 'other') }, 'test');
    await install({ ...remote, claudeScope: 'local' }, ['claude-code']);
    const installed = rt.mcpInstall.installs()[0]!;
    insertPolicy(rt, 'claude-code', 'context7', project.id);
    insertPolicy(rt, 'claude-code', 'context7', other.id);
    insertPolicy(rt, 'claude-code', 'context7', null);
    runner.mockClear();

    // Another project does not see this server as its own.
    await expect(rt.mcpInstall.remove(other.id, installed.id, 'test')).rejects.toMatchObject({ code: 'not_found' });
    expect(runner).not.toHaveBeenCalled();

    expect(await rt.mcpInstall.remove(project.id, installed.id, 'test')).toEqual({ provider: 'claude-code', outcome: 'removed' });
    expect(runner).toHaveBeenCalledWith('claude', removeArgs('claude-code', 'context7', 'local'), project.repoPath, 30_000);
    expect(rt.mcpInstall.installs()).toEqual([]);
    // Only this project's policy goes; the other project's server of that name, and the shared one, keep theirs.
    expect(policies(rt)).toEqual([['claude-code', 'context7', null], ['claude-code', 'context7', other.id]]);
  });

  it("keeps another project's assignments of the same name when it removes a Claude local-scope server", async () => {
    const { rt, project, dir: root, answers, install } = await setup();
    const other = await rt.projects.register({ repoPath: await makeRepo(root, 'other') }, 'test');
    await install({ ...remote, claudeScope: 'local' }, ['claude-code']);
    const installed = rt.mcpInstall.installs()[0]!;
    const leo = rt.agents.create({ name: 'Leo', role: 'Tester', provider: 'claude-code' }, 'test');
    // Both projects list a context7 (the other project's is its own local server), and Leo has it in each.
    for (const p of [project, other]) {
      await rt.mcp.refresh(p.id, 'claude-code', 'test');
      rt.db.prepare('UPDATE mcp_snapshots SET servers = ? WHERE project_id = ? AND provider = ?')
        .run(JSON.stringify([{ ...server('context7'), scope: 'local', inProject: 'this' }]), p.id, 'claude-code');
      rt.mcp.assign({ projectId: p.id, provider: 'claude-code', serverName: 'context7', agentId: leo.id, instruction: 'Look things up.' }, 'test');
    }
    expect(answers['claude-code']!.map((s) => s.name)).toEqual(['context7']);

    expect(await rt.mcpInstall.remove(project.id, installed.id, 'test')).toEqual({ provider: 'claude-code', outcome: 'removed' });
    expect(rt.mcp.assignments(project.id)).toEqual([]);
    expect(rt.mcp.assignments(other.id).map((a) => [a.serverName, a.agentId])).toEqual([['context7', leo.id]]);
  });

  it('removes a shared server from any project, with its assignments in every project', async () => {
    const { rt, project, dir: root, answers, install } = await setup();
    const other = await rt.projects.register({ repoPath: await makeRepo(root, 'other') }, 'test');
    await install(remote, ['codex']);
    const installed = rt.mcpInstall.installs()[0]!;
    const maya = rt.agents.create({ name: 'Maya', role: 'Tester', provider: 'codex' }, 'test');
    await rt.mcp.refresh(other.id, 'codex', 'test');
    rt.mcp.assign({ projectId: other.id, provider: 'codex', serverName: 'context7', agentId: maya.id, instruction: 'Use it.' }, 'test');
    expect(rt.mcp.assignments(other.id)).toHaveLength(1);
    expect(answers.codex).toHaveLength(1);

    expect(await rt.mcpInstall.remove(project.id, installed.id, 'test')).toEqual({ provider: 'codex', outcome: 'removed' });
    expect(rt.mcp.assignments(other.id)).toEqual([]);
  });
});

describe('the queue and the CLI runner, for the other setups of these CLIs', () => {
  it('runs a task given to exclusive after the install before it, and the install after it waits for the task', async () => {
    const { rt, runner, install } = await setup();
    let release!: () => void;
    runner.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    });
    const seen: number[] = [];
    const first = install(remote, ['codex']);
    const task = rt.mcpInstall.exclusive(async () => {
      seen.push(runner.mock.calls.length);
      return 'done';
    });
    const second = install({ ...remote, name: 'other' }, ['claude-code']);
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seen).toEqual([]);
    release();

    expect(await task).toBe('done');
    await first;
    await second;
    // The task ran after the first install's add, and before the second's.
    expect(seen).toEqual([1]);
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it('keeps the queue going after a task that fails', async () => {
    const { rt } = await setup();
    await expect(rt.mcpInstall.exclusive(async () => { throw new Error('no'); })).rejects.toThrow('no');
    expect(await rt.mcpInstall.exclusive(async () => 7)).toBe(7);
  });

  it('runs one command through cli, inside exclusive, in 30 s, and masks the secrets it is given in what the CLI says', async () => {
    const { rt, runner } = await setup();
    runner.mockResolvedValueOnce({ exitCode: 1, stdout: 'Bearer s3cr3t-value-here', stderr: 'bad header Authorization: Bearer s3cr3t-value-here\nsee https://x.example.test/?k=1', timedOut: false });
    const said = await rt.mcpInstall.exclusive(() => rt.mcpInstall.cli('antigravity', ['mcp', 'add', 'x'], '/some/dir', ['s3cr3t-value-here', 'Bearer s3cr3t-value-here']));
    // `said`: the reason is agy's own words, which a caller that keeps it must not mistake for a message it can translate.
    expect(said).toEqual({ ok: false, reason: 'bad header Authorization: ••••\nsee <url>', answered: true, said: true });
    expect(runner).toHaveBeenCalledWith('agy', ['mcp', 'add', 'x'], '/some/dir', 30_000);

    // A no without a word, and a CLI that did not start, are Orqestria's wording: not `said`.
    runner.mockResolvedValueOnce({ exitCode: 1, stdout: 'only on stdout', stderr: '  \n', timedOut: false });
    expect(await rt.mcpInstall.cli('antigravity', ['mcp', 'add', 'x'], '/some/dir', [])).toEqual({ ok: false, reason: 'Antigravity failed without saying why', answered: true });
    runner.mockRejectedValueOnce(new Error('spawn failed with s3cr3t-value-here'));
    expect(await rt.mcpInstall.cli('antigravity', ['mcp', 'add', 'x'], '/some/dir', ['s3cr3t-value-here'])).toEqual({ ok: false, reason: 'Antigravity failed without saying why' });

    runner.mockResolvedValueOnce({ exitCode: null, stdout: '', stderr: '', timedOut: true });
    expect(await rt.mcpInstall.cli('antigravity', ['mcp', 'remove', 'x'], '/some/dir', [])).toEqual({ ok: false, reason: 'Antigravity did not finish within 30 seconds', timedOut: true });
    runner.mockResolvedValueOnce({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
    expect(await rt.mcpInstall.cli('antigravity', ['mcp', 'remove', 'x'], '/some/dir', [])).toEqual({ ok: true });
  });
});

describe('the default CLI runner', () => {
  // Any program will do here; the tests never start claude, codex or agy.
  it('runs a program from its argv, reports its exit code and stderr, and says when it is missing or too slow', async () => {
    const cwd = process.cwd();
    expect(await runCli('node', ['-e', 'process.stderr.write("oops"); process.exit(3)'], cwd, 20_000)).toEqual({ exitCode: 3, stdout: '', stderr: 'oops', timedOut: false });
    expect(await runCli('node', ['-p', '1 + 1'], cwd, 20_000)).toEqual({ exitCode: 0, stdout: '2\n', stderr: '', timedOut: false });
    expect(await runCli('orqestria-no-such-program', [], cwd, 20_000)).toEqual({
      exitCode: null,
      stdout: '',
      stderr: 'orqestria-no-such-program was not found on this computer',
      timedOut: false,
    });
    expect(await runCli('node', ['-e', 'setTimeout(() => {}, 60000)'], cwd, 300)).toMatchObject({ timedOut: true });
  });
});
