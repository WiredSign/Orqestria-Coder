import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { adapters, codexMcpArgs, type listMcp, type McpListing, type McpServerInfo, type ProbeResult, type ProviderId, type TaskMode } from '@orqestria/providers';
import type { BrowserDriver } from '../src/browser/driver.ts';
import { browserToolsFor } from '../src/browser/tools.ts';
import type { CatalogRunScope } from '../src/catalog/agentMcp.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { loadOrCreateToken } from '../src/auth.ts';
import { CONTEXT7_PROMPT_LINE, CONTEXT7_URL } from '../src/context7.ts';
import { ScriptedBackend, taskMcpFor, type ExecutionRequest, type ScriptFn } from '../src/execution/backend.ts';
import { createHttpServer } from '../src/http.ts';
import type { ImageRunContext } from '../src/images/service.ts';
import type { CliRunner } from '../src/mcpInstall.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { SETTING_DEFAULTS } from '../src/settings.ts';
import type { RunPolicy } from '../src/workItems.ts';
import { agyConfigAfter, cleanup, fakeListModels, fakeProbe, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

/** A reviewer writes files in the task folder, but its tools are a reading run's (orchestrator reviewerWrites). */
const toolMode = (call: { role: string; mode: string }) => call.role === 'reviewer' ? 'read_only' : call.mode;

let dir: string | undefined;
const runtimes: Runtime[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

type Probe = NonNullable<typeof fakeProbe>;

function nativeAgy(images?: 'workspace_write' | 'read_only', docs = false) {
  return { ...(images ? { images: true } : {}), ...(docs ? { context7: true } : {}) };
}


const server = (name: string, extra: Partial<McpServerInfo> = {}): McpServerInfo => ({ name, kind: 'own', transport: 'stdio', host: null, status: 'connected', ...extra });
const listing = (provider: ProviderId, servers: McpServerInfo[], error?: string): McpListing => ({ provider, servers, skipped: 0, ...(error ? { error } : {}), checkedAt: new Date().toISOString() });

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

/** A lister that answers from `answers` and never starts a CLI; `lister` records the calls. `runner` runs the CLI commands (none by default). */
async function setup(options: { probe?: Probe; listModels?: typeof fakeListModels; delayMs?: number; backend?: ScriptedBackend; runner?: CliRunner; browserDriver?: BrowserDriver } = {}) {
  dir = scratchDir();
  const home = join(dir, 'mcp-home');
  const answers: Partial<Record<ProviderId, McpServerInfo[]>> = {};
  const lister = vi.fn<typeof listMcp>(async (adapter, _cwd, flags) => {
    if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    return listing(adapter.id, (answers[adapter.id] ?? []).map((entry) => adapter.id === 'codex'
      && flags?.overrides?.includes(`mcp_servers.${entry.name}.enabled=false`) ? { ...entry, status: 'off' } : entry));
  });
  const providers = new ProviderHealthService({ cwd: dir, ttlMs: 0, probeFn: options.probe ?? fakeProbe!, listModelsFn: options.listModels ?? fakeListModels! });
  const rt = makeRuntime(dir, {}, { mcpList: lister, mcpHome: home, providers, ...(options.backend ? { backend: options.backend } : {}), ...(options.runner ? { mcpRun: options.runner } : {}), ...(options.browserDriver ? { browserDriver: options.browserDriver } : {}) });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo }, 'test');
  // What the fixture person has set up: one Claude server per scope (one of the project's is off here) and Antigravity grants.
  writeJson(join(home, '.claude.json'), {
    mcpServers: { 'user-one': { command: 'u' } },
    projects: { [project.repoPath]: { mcpServers: { 'local-one': { command: 'l' } }, disabledMcpjsonServers: ['proj-off'] } },
  });
  writeJson(join(project.repoPath, '.mcp.json'), { mcpServers: { 'proj-on': { command: 'p' }, 'proj-off': { command: 'p' } } });
  writeJson(join(home, '.gemini', 'config', 'config.json'), { userSettings: { globalPermissionGrants: { allow: ['mcp(alpha/*)', 'mcp(beta/t1)', 'mcp(beta/t2)'] } } });
  return { rt, project, repo, lister, answers, home, dir: dir! };
}

/**
 * Codex plugins as the person's home holds them: the `[plugins."<id>"]` tables of config.toml and each
 * plugin's `.mcp.json` in Codex's plugin cache, with a secret in every definition.
 */
function codexPlugins(home: string, plugins: Record<string, string[]>): void {
  writeFileSync(join(home, '.codex', 'config.toml'), Object.keys(plugins).map((id) => `[plugins."${id}"]\nenabled = true\n`).join('\n'), { flag: 'w' });
  for (const [id, servers] of Object.entries(plugins)) {
    const [name, marketplace] = id.split('@') as [string, string];
    writeJson(join(home, '.codex', 'plugins', 'cache', marketplace, name, '1.0.0', '.mcp.json'), { mcpServers: Object.fromEntries(servers.map((server) => [server, { command: 'x', env: { TOKEN: 'SECRET-TOKEN' } }])) });
  }
}

function refreshedEvents(rt: Runtime) {
  return rt.events.readAfter({ after: 0, limit: 10_000 }).filter((e) => e.type === 'mcp.refreshed');
}

describe('MCP-free recovery decisions', () => {
  it.each(['builtin', 'native'] as const)('composes %s Codex Context7 with a live planning Knowledge capability', async definition => {
    const { rt, project, repo, lister } = await setup();
    const agent = rt.agents.create({ name: 'Planner', role: 'Data architect', provider: 'codex' }, 'test');
    rt.projectLead.update(project.id, { agentId: agent.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'test');
    rt.db.prepare("INSERT INTO chat_conversations(id,project_id,agent_id,title,created_by,created_at,updated_at) VALUES('planning-chat',?,?,'Plan','test','now','now')").run(project.id, agent.id);
    rt.db.prepare("INSERT INTO chat_tasks(id,conversation_id,project_id,speaker_agent_id,title,autonomy,status,settings,created_at,updated_at) VALUES('planning-task','planning-chat',?,?,'Plan','autonomous','specifying',?,'now','now')")
      .run(project.id, agent.id, JSON.stringify({ projectLead: { agentId: agent.id, revision: 1 } }));
    rt.db.prepare("INSERT INTO chat_messages(id,conversation_id,role,author,agent_id,task_id,status,provider,created_at) VALUES('planning-reply','planning-chat','assistant',?,?,'planning-task','running','codex','now')").run(agent.name, agent.id);
    rt.roadmapAgent.listening(4317);
    rt.catalogAgent.listening(4317);
    rt.context7.update({ enabled: true, apiKey: 'synthetic-documentation-key' }, 'test');
    lister.mockImplementation(async (_adapter, _cwd, flags) => {
      const args = flags?.overrides ?? [];
      const entries = ['unrelated', ...(definition === 'native' ? ['context7'] : [])].map(name => server(name, {
        status: args.includes(`mcp_servers.${name}.enabled=false`) ? 'off' : 'on',
      }));
      for (const name of ['orqestria_roadmap', 'context7']) {
        if (!entries.some(entry => entry.name === name) && args.some(arg => arg.startsWith(`mcp_servers.${name}.url=`))) entries.push(server(name, { status: 'on' }));
      }
      return listing('codex', entries);
    });
    const scope = { purpose: 'planning' as const, mode: 'read_only' as const,
      owner: { type: 'chat_reply' as const, conversationId: 'planning-chat', messageId: 'planning-reply' },
      knowledgeChat: { isCurrent: () => true },
      catalogChat: { primary: true, autonomy: 'autonomous' as const, leadTask: { taskId: 'planning-task', revision: 1 } } };
    const found = await rt.mcp.forLeadPlanning(agent, project.id, repo, scope);
    expect(found.servers.map(entry => entry.name)).toEqual(['orqestria_roadmap', 'context7', 'orqestria_catalog']);
    expect(found.run?.define?.orqestria_roadmap).toMatchObject({ url: 'http://127.0.0.1:4317/api/mcp/roadmap', bearerTokenEnvVar: 'ORQESTRIA_ROADMAP_RUN_TOKEN' });
    const knowledgeToken = found.run?.env?.ORQESTRIA_ROADMAP_RUN_TOKEN;
    expect(knowledgeToken).toEqual(expect.any(String));
    expect(rt.roadmapAgent.contextFor(knowledgeToken!)).toMatchObject({ kind: 'chat', knowledgeOnly: true, messageId: 'planning-reply' });
    expect(found.run?.define?.orqestria_catalog).toBeDefined();
    expect(found.run?.env?.ORQESTRIA_CATALOG_RUN_TOKEN).toEqual(expect.any(String));
    expect(found.run?.enabledTools?.context7).toEqual(['resolve-library-id', 'query-docs']);
    expect(found.run?.disable).toEqual(['unrelated']);
    if (definition === 'builtin') {
      expect(found.run?.define?.context7).toMatchObject({ url: CONTEXT7_URL, bearerTokenEnvVar: 'ORQESTRIA_CONTEXT7_KEY' });
      expect(found.run?.env?.ORQESTRIA_CONTEXT7_KEY).toBe('synthetic-documentation-key');
    } else expect(found.run?.define?.context7).toBeUndefined();
    const verified = lister.mock.calls.at(-1)?.[2]?.overrides ?? [];
    expect(verified).toContain('mcp_servers.orqestria_roadmap.url="http://127.0.0.1:4317/api/mcp/roadmap"');
    found.release?.();
    expect(rt.roadmapAgent.contextFor(knowledgeToken!)).toBeNull();
  });

  it.each(['claude-code', 'codex', 'antigravity'] as const)('grants read-only Context7 only to explicit planning on %s', async provider => {
    const { rt, project, repo, answers, home } = await setup();
    const agent = rt.agents.create({ name: 'Planner', role: 'Security specialist', provider }, 'test');
    rt.context7.update({ enabled: true }, 'test');
    if (provider === 'antigravity') {
      answers.antigravity = [server('context7', { status: 'on' })];
      expect(await rt.context7.syncAntigravity('test')).toEqual({ state: 'ready' });
    }
    const scope = { mode: 'read_only' as const, owner: { type: 'chat_reply' as const, conversationId: 'fixture', messageId: 'fixture' }, catalogChat: { primary: true, autonomy: 'auto' as const, leadTask: { taskId: 'fixture', revision: 0 } } };
    const plan = await rt.mcp.forLeadPlanning(agent, project.id, repo, { ...scope, purpose: 'planning' });
    expect(plan.servers).toContainEqual(expect.objectContaining({ name: 'context7', tools: ['resolve-library-id', 'query-docs'] }));
    expect(plan.servers.map(server => server.name)).toEqual(['context7']);
    for (const purpose of ['recovery', undefined, 'unknown']) {
      const isolated = await rt.mcp.forLeadPlanning(agent, project.id, repo, { ...scope, purpose } as never);
      expect(isolated.servers).toEqual([]);
    }
    if (provider === 'claude-code') writeJson(join(home, '.claude', 'settings.json'), { permissions: { deny: ['mcp__context7__*'] } });
    if (provider === 'codex') { mkdirSync(join(home, '.codex'), { recursive: true }); writeFileSync(join(home, '.codex', 'config.toml'), '[mcp_servers.context7]\ndisabled_tools = ["resolve-library-id", "query-docs"]\n'); }
    if (provider === 'antigravity') writeJson(join(home, '.gemini', 'antigravity-cli', 'settings.json'), { permissions: { deny: ['mcp(context7/*)'] } });
    expect((await rt.mcp.forLeadPlanning(agent, project.id, repo, { ...scope, purpose: 'planning' })).servers).toEqual([]);
    rt.context7.update({ enabled: false }, 'test');
    expect((await rt.mcp.forLeadPlanning(agent, project.id, repo, { ...scope, purpose: 'planning' })).servers).toEqual([]);
  });

  it.each(['claude-code', 'codex', 'antigravity'] as const)('preserves own Context7 and narrows tool policy during planning on %s', async provider => {
    const { rt, project, repo, home, answers } = await setup();
    const agent = rt.agents.create({ name: 'Planner', role: 'Data architect', provider }, 'test');
    rt.context7.update({ enabled: true }, 'test');
    answers[provider] = [server('context7', { status: 'on' }), server('unrelated', { status: 'on' })];
    if (provider === 'claude-code') writeJson(join(home, '.claude.json'), { mcpServers: { context7: { type: 'http', url: 'https://own.example.test/mcp' } } });
    if (provider === 'antigravity') {
      expect(await rt.context7.syncAntigravity('test')).toEqual({ state: 'ready' });
      writeJson(join(home, '.gemini', 'config', 'mcp_config.json'), { mcpServers: { context7: { serverUrl: 'https://own.example.test/mcp' } } });
    }
    rt.db.prepare('INSERT INTO mcp_tool_policies(provider,server_name,project_id,mode,allowed,tools,updated_at) VALUES(?,?,?,?,?,?,?)')
      .run(provider, 'context7', null, 'choose', '["query-docs"]', JSON.stringify([{ name: 'resolve-library-id', readOnly: true }, { name: 'query-docs', readOnly: true }, { name: 'unsafe-write', readOnly: false }]), 'now');
    const scope = { purpose: 'planning' as const, mode: 'read_only' as const, owner: { type: 'chat_reply' as const, conversationId: 'fixture', messageId: 'fixture' }, catalogChat: { primary: true, autonomy: 'auto' as const, leadTask: { taskId: 'fixture', revision: 0 } } };
    const found = await rt.mcp.forLeadPlanning(agent, project.id, repo, scope);
    expect(found.servers).toEqual([expect.objectContaining({ name: 'context7', tools: ['query-docs'] })]);
    if (provider === 'claude-code') expect(found.run?.claude?.definitions.context7).toMatchObject({ url: 'https://own.example.test/mcp' });
    if (provider === 'codex') { expect(found.run?.define?.context7).toBeUndefined(); expect(found.run?.enabledTools?.context7).toEqual(['query-docs']); expect(found.run?.disable).toContain('unrelated'); }
    if (provider === 'antigravity') expect(found.run?.antigravity?.servers?.context7).toMatchObject({ definition: { serverUrl: 'https://own.example.test/mcp' }, tools: ['query-docs'] });
  });

  it('uses an empty strict Claude config and an empty isolated Antigravity selection', async () => {
    const { rt, repo } = await setup();
    expect(await rt.mcp.forDecision('claude-code', repo)).toEqual({ claude: { definitions: {}, model: null }, allow: [] });
    expect(await rt.mcp.forDecision('antigravity', repo)).toEqual({ antigravity: { images: false, context7: false, servers: {} }, requireIsolatedHome: true });
  });

  it('disables native and plugin Codex servers and verifies the exact run overrides', async () => {
    const { rt, repo, home, lister } = await setup();
    mkdirSync(join(home, '.codex'), { recursive: true });
    codexPlugins(home, { 'billing@market': ['Billing'] });
    lister.mockImplementation(async (_adapter, _cwd, options) => {
      const args = options?.overrides ?? [];
      return listing('codex', [
        server('native', { status: args.includes('mcp_servers.native.enabled=false') ? 'off' : 'on' }),
        server('Billing', { status: args.includes('plugins.billing@market.enabled=false') ? 'off' : 'on' }),
      ]);
    });
    const run = await rt.mcp.forDecision('codex', repo);
    expect(run).toEqual({ disable: ['native'], disablePlugins: ['billing@market'] });
    expect(lister.mock.calls.at(-1)?.[2]).toEqual({ overrides: codexMcpArgs(taskMcpFor(run, undefined)) });
  });

  it.each(['incomplete', 'unaddressable', 'still_enabled', 'verification_failed'] as const)('fails closed for %s Codex tool isolation', async (failure) => {
    const { rt, repo, lister } = await setup();
    let calls = 0;
    lister.mockImplementation(async () => {
      calls++;
      if (failure === 'incomplete') return listing('codex', [server('native', { status: 'on' })], 'partial listing');
      if (failure === 'unaddressable') return listing('codex', [server('a.b', { status: 'on' })]);
      if (failure === 'verification_failed' && calls >= 3) return listing('codex', [], 'listing failed');
      return listing('codex', [server('native', { status: failure === 'verification_failed' && calls > 1 ? 'off' : 'on' })]);
    });
    await expect(rt.mcp.forDecision('codex', repo)).rejects.toThrow(/external tools could not be disabled/);
  });
});

describe('MCP snapshots', () => {
  it('refresh stores the sanitized list with the in-project scope for Claude', async () => {
    const { rt, project, lister, answers } = await setup();
    answers['claude-code'] = [
      server('local-one'),
      server('user-one'),
      server('proj-on'),
      server('proj-off'),
      server('remote-one', { transport: 'http', host: 'mcp.example.test', status: 'needs_sign_in' }),
    ];
    const snap = await rt.mcp.refresh(project.id, 'claude-code', 'test');
    expect(lister).toHaveBeenCalledWith(adapters['claude-code'], project.repoPath);
    expect(snap).toMatchObject({ provider: 'claude-code', cli: 'ok', error: null });
    const byName = (name: string) => snap.servers.find((s) => s.name === name)!;
    expect(byName('local-one')).toMatchObject({ scope: 'local', inProject: 'this', kind: 'own', status: 'connected' });
    expect(byName('user-one')).toMatchObject({ scope: 'user', inProject: 'all' });
    expect(byName('proj-on')).toMatchObject({ scope: 'project', inProject: 'this' });
    expect(byName('proj-off')).toMatchObject({ scope: 'project', inProject: 'off' });
    expect(byName('remote-one')).toMatchObject({ inProject: 'all', transport: 'http', host: 'mcp.example.test', status: 'needs_sign_in' });
    expect(byName('remote-one')).not.toHaveProperty('scope');
    expect((await rt.mcp.snapshots(project.id))['claude-code']).toEqual(snap);
    expect(refreshedEvents(rt).map((e) => e.payload)).toEqual([{ provider: 'claude-code', servers: 5, error: null }]);
  });

  it('puts an own server missing from the config files in every project, without a scope', async () => {
    const { rt, project, answers } = await setup();
    answers['claude-code'] = [server('from-elsewhere'), server('toString')];
    const { servers } = await rt.mcp.refresh(project.id, 'claude-code', 'test');
    expect(servers.map((s) => s.inProject)).toEqual(['all', 'all']);
    for (const s of servers) expect(s).not.toHaveProperty('scope');
  });

  it('leaves Claude plugin servers and claude.ai connectors out: no run can use them, so the page does not list them', async () => {
    const { rt, project, answers } = await setup();
    answers['claude-code'] = [
      server('plugin:data:hex', { kind: 'plugin', transport: 'http', host: 'app.hex.tech', status: 'needs_sign_in' }),
      server('claude.ai Gmail', { kind: 'connector', transport: 'http', host: 'gmail.mcp.claude.com' }),
      server('local-one'),
    ];
    const snap = await rt.mcp.refresh(project.id, 'claude-code', 'test');
    expect(snap.servers.map((s) => s.name)).toEqual(['local-one']);
    expect(refreshedEvents(rt).map((e) => e.payload)).toEqual([{ provider: 'claude-code', servers: 1, error: null }]);
    // A list stored before they were left out does not show them either.
    rt.db.prepare('UPDATE mcp_snapshots SET servers = ? WHERE project_id = ? AND provider = ?')
      .run(JSON.stringify([
        { name: 'plugin:data:hex', kind: 'plugin', transport: 'http', host: 'app.hex.tech', status: 'needs_sign_in', inProject: 'all' },
        { name: 'claude.ai Gmail', kind: 'connector', transport: 'http', host: 'gmail.mcp.claude.com', status: 'connected', inProject: 'all' },
        ...snap.servers,
      ]), project.id, 'claude-code');
    expect((await rt.mcp.snapshots(project.id))['claude-code'].servers.map((s) => s.name)).toEqual(['local-one']);
  });

  it('marks the Antigravity grants and the Codex names that cannot be turned off', async () => {
    const { rt, project, answers } = await setup();
    answers.antigravity = [server('alpha'), server('beta'), server('gamma'), server('constructor'), server('off-one', { status: 'off' })];
    answers.codex = [server('a.b'), server('plain_one-2'), server('off-codex', { status: 'off' }), server('b c', { status: 'off' })];

    const agy = await rt.mcp.refresh(project.id, 'antigravity', 'test');
    expect(agy.servers.map((s) => [s.name, s.grant, s.inProject])).toEqual([
      ['alpha', 'all', 'all'],
      ['beta', ['t1', 't2'], 'all'],
      ['gamma', null, 'all'],
      ['constructor', null, 'all'],
      ['off-one', null, null],
    ]);
    for (const s of agy.servers) expect(s).not.toHaveProperty('cannotDisable');

    const codex = await rt.mcp.refresh(project.id, 'codex', 'test');
    expect(codex.servers.map((s) => [s.name, s.cannotDisable, s.inProject])).toEqual([
      ['a.b', true, 'all'],
      ['plain_one-2', undefined, 'all'],
      ['off-codex', undefined, null],
      ['b c', true, null],
    ]);
    for (const s of codex.servers) {
      expect(s).not.toHaveProperty('grant');
      expect(s).not.toHaveProperty('scope');
    }
  });

  it('names the plugins that bring a Codex server, and marks the ones no run can switch off', async () => {
    const { rt, project, answers, home } = await setup();
    mkdirSync(join(home, '.codex'), { recursive: true });
    // A plugin's server goes off with its plugin, whatever its own name; a plugin id with a dot cannot be named in a `-c` key.
    codexPlugins(home, { 'adobe@official': ['Adobe'], 'duo@market': ['gamma.v2'], 'tool@market.place': ['dotted'] });
    answers.codex = [server('Adobe', { status: 'needs_sign_in' }), server('gamma.v2', { status: 'on' }), server('dotted', { status: 'on' }), server('a.b', { status: 'on' }), server('plain', { status: 'on' })];

    const codex = await rt.mcp.refresh(project.id, 'codex', 'test');
    expect(codex.servers.map((s) => [s.name, s.plugins, s.cannotDisable])).toEqual([
      ['Adobe', ['adobe@official'], undefined],
      ['gamma.v2', ['duo@market'], undefined],
      ['dotted', ['tool@market.place'], true],
      ['a.b', undefined, true],
      ['plain', undefined, undefined],
    ]);
    expect(JSON.stringify(await rt.mcp.snapshots(project.id))).not.toContain('SECRET-TOKEN');
  });

  it('snapshots() shows the Antigravity grants as they are now, not as the last Refresh read them', async () => {
    const { rt, project, lister, answers, home } = await setup();
    answers.antigravity = [server('alpha', { status: 'on' }), server('gamma', { status: 'on' })];
    const refreshed = await rt.mcp.refresh(project.id, 'antigravity', 'test');
    expect(refreshed.servers.map((s) => [s.name, s.grant])).toEqual([['alpha', 'all'], ['gamma', null]]);

    // The person revokes alpha and grants one tool of gamma, in Antigravity's own files.
    writeJson(join(home, '.gemini', 'config', 'config.json'), { userSettings: { globalPermissionGrants: { allow: ['mcp(gamma/ping)'] } } });
    const live = (await rt.mcp.snapshots(project.id)).antigravity;
    expect(live.servers.map((s) => [s.name, s.grant])).toEqual([['alpha', null], ['gamma', ['ping']]]);
    expect(live).toMatchObject({ cli: 'ok', checkedAt: refreshed.checkedAt });
    // Only the grants are read again, never the CLI; the other CLIs' rows carry none.
    expect(lister).toHaveBeenCalledTimes(1);
    expect(JSON.stringify((await rt.mcp.snapshots(project.id)).codex)).not.toContain('grant');
  });

  it('snapshots() never runs a CLI and reports the missing ones as never checked', async () => {
    const { rt, project, lister } = await setup();
    const snaps = await rt.mcp.snapshots(project.id);
    expect(Object.keys(snaps).sort()).toEqual(['antigravity', 'claude-code', 'codex']);
    expect(snaps.codex).toEqual({ provider: 'codex', cli: 'ok', checkedAt: null, servers: [], error: null });
    expect(lister).not.toHaveBeenCalled();
  });

  it('answers the page and its Refresh without waiting for a model catalog', async () => {
    // A CLI's model listing can take 20 s; whether the CLI can run is all the MCP page reads.
    const { rt, project } = await setup({ listModels: () => new Promise(() => undefined) });
    const answersAtOnce = (pending: Promise<unknown>) => Promise.race([pending.then(() => true), new Promise((resolve) => setTimeout(resolve, 1_000, false))]);
    expect(await answersAtOnce(rt.mcp.snapshots(project.id))).toBe(true);
    expect(await answersAtOnce(rt.mcp.refresh(project.id, 'codex', 'test'))).toBe(true);
  });

  it('keeps the list per project', async () => {
    const { rt, project, dir: root, answers } = await setup();
    const other = await rt.projects.register({ repoPath: await makeRepo(root, 'other') }, 'test');
    answers.codex = [server('only-here')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    expect((await rt.mcp.snapshots(project.id)).codex.servers.map((s) => s.name)).toEqual(['only-here']);
    expect((await rt.mcp.snapshots(other.id)).codex).toMatchObject({ checkedAt: null, servers: [] });
  });

  it('rejects a project that does not exist', async () => {
    const { rt, lister } = await setup();
    await expect(rt.mcp.snapshots('missing')).rejects.toMatchObject({ code: 'not_found' });
    await expect(rt.mcp.refresh('missing', 'codex', 'test')).rejects.toMatchObject({ code: 'not_found' });
    expect(lister).not.toHaveBeenCalled();
  });

  it('a failed refresh keeps the last list and records the error; the next good one clears it', async () => {
    const { rt, project, lister, answers } = await setup();
    answers.codex = [server('kept-one'), server('kept-two')];
    const first = await rt.mcp.refresh(project.id, 'codex', 'test');
    expect(first.servers).toHaveLength(2);

    lister.mockResolvedValueOnce(listing('codex', [], 'codex mcp list --json timed out'));
    const failed = await rt.mcp.refresh(project.id, 'codex', 'test');
    expect(failed.servers).toEqual(first.servers);
    expect(failed.error).toBe('codex mcp list --json timed out');
    expect((await rt.mcp.snapshots(project.id)).codex).toEqual(failed);

    const good = await rt.mcp.refresh(project.id, 'codex', 'test');
    expect(good).toMatchObject({ error: null });
    expect(good.servers.map((s) => s.name)).toEqual(['kept-one', 'kept-two']);
    expect(refreshedEvents(rt).map((e) => e.payload)).toEqual([
      { provider: 'codex', servers: 2, error: null },
      { provider: 'codex', servers: 2, error: 'codex mcp list --json timed out' },
      { provider: 'codex', servers: 2, error: null },
    ]);
  });

  it('a first refresh that fails stores no servers and the error', async () => {
    const { rt, project, lister } = await setup();
    lister.mockResolvedValueOnce(listing('antigravity', [], 'agy not found on PATH'));
    const failed = await rt.mcp.refresh(project.id, 'antigravity', 'test');
    expect(failed).toMatchObject({ servers: [], error: 'agy not found on PATH', cli: 'ok' });
    expect(failed.checkedAt).not.toBeNull();
    expect((await rt.mcp.snapshots(project.id)).antigravity).toEqual(failed);
  });

  it('a list that was read in part replaces the old one and keeps the notice', async () => {
    const { rt, project, lister, answers } = await setup();
    answers.codex = [server('old-one'), server('old-two')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    lister.mockResolvedValueOnce({ ...listing('codex', [server('new-one')], '1 lines could not be read'), skipped: 1 });
    const partial = await rt.mcp.refresh(project.id, 'codex', 'test');
    expect(partial.servers.map((s) => s.name)).toEqual(['new-one']);
    expect(partial.error).toBe('1 lines could not be read');
  });

  it('does not run a CLI that is not installed or not signed in, and keeps what it knew', async () => {
    const state = { codexInstalled: true };
    const probe: Probe = async (adapter) => ({
      provider: adapter.id,
      installed: adapter.id !== 'codex' || state.codexInstalled,
      auth: { state: adapter.id === 'antigravity' ? 'logged_out' : adapter.id === 'claude-code' ? 'unknown' : 'logged_in', source: 'test' },
    });
    const { rt, project, lister, answers } = await setup({ probe });
    answers.codex = [server('kept')];
    const before = await rt.mcp.refresh(project.id, 'codex', 'test');
    expect(lister).toHaveBeenCalledTimes(1);

    state.codexInstalled = false;
    const gone = await rt.mcp.refresh(project.id, 'codex', 'test');
    expect(gone).toEqual({ ...before, cli: 'not_installed' });
    const signedOut = await rt.mcp.refresh(project.id, 'antigravity', 'test');
    expect(signedOut).toEqual({ provider: 'antigravity', cli: 'not_signed_in', checkedAt: null, servers: [], error: null });
    expect(lister).toHaveBeenCalledTimes(1);

    const snaps = await rt.mcp.snapshots(project.id);
    expect([snaps['claude-code'].cli, snaps.codex.cli, snaps.antigravity.cli]).toEqual(['ok', 'not_installed', 'not_signed_in']);
    expect(refreshedEvents(rt)).toHaveLength(1);
  });

  it('runs one listing for two refreshes at once, and a new one afterwards', async () => {
    const { rt, project, lister, answers } = await setup({ delayMs: 20 });
    answers.codex = [server('one')];
    const [a, b] = await Promise.all([rt.mcp.refresh(project.id, 'codex', 'test'), rt.mcp.refresh(project.id, 'codex', 'test')]);
    expect(lister).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
    expect(refreshedEvents(rt)).toHaveLength(1);

    await rt.mcp.refresh(project.id, 'codex', 'test');
    expect(lister).toHaveBeenCalledTimes(2);
    // A listing of another CLI is not the same listing.
    await Promise.all([rt.mcp.refresh(project.id, 'claude-code', 'test'), rt.mcp.refresh(project.id, 'antigravity', 'test')]);
    expect(lister).toHaveBeenCalledTimes(4);
  });

  it('stores and emits no secret', async () => {
    const SECRET = 'SECRET-TOKEN';
    const { rt, project, lister } = await setup();
    // A listing that would only carry a secret if the service copied fields it does not know.
    lister.mockImplementation(async (adapter) => ({
      ...listing(adapter.id, [
        {
          ...server('github', { transport: 'http', host: 'api.github.com', status: 'on_signed_in', oauth: true }),
          target: `node x --token ${SECRET}`,
          env: { TOKEN: SECRET },
          url: `https://api.github.com/mcp?token=${SECRET}`,
        } as McpServerInfo,
      ]),
      stdout: `github  node x --token ${SECRET}`,
    } as McpListing));
    const snaps = await Promise.all((['claude-code', 'codex', 'antigravity'] as const).map((p) => rt.mcp.refresh(project.id, p, 'test')));

    const stored = JSON.stringify(rt.db.prepare('SELECT * FROM mcp_snapshots').all());
    expect(stored).toContain('api.github.com');
    expect(stored).not.toContain(SECRET);
    expect(JSON.stringify(rt.events.readAfter({ after: 0, limit: 10_000 }))).not.toContain(SECRET);
    expect(JSON.stringify(snaps)).not.toContain(SECRET);
    expect(JSON.stringify(await rt.mcp.snapshots(project.id))).not.toContain(SECRET);
    expect(snaps[0]!.servers[0]).toEqual({ name: 'github', kind: 'own', transport: 'http', host: 'api.github.com', status: 'on_signed_in', oauth: true, inProject: 'all' });
  });
});

const assignmentEvents = (rt: Runtime) => rt.events.readAfter({ after: 0, limit: 10_000 }).filter((e) => e.type.startsWith('mcp.') && e.type !== 'mcp.refreshed');

/** Runs `fn`, which must throw a DomainError with this code and a message that matches. */
function refused(fn: () => unknown, code: string, message: string | RegExp): void {
  expect(fn).toThrow(expect.objectContaining({ code, message: typeof message === 'string' ? message : expect.stringMatching(message) }));
}

/** One agent for each CLI, plus one that is switched off. */
function team(rt: Runtime) {
  const make = (name: string, provider: ProviderId, active = true) => rt.agents.create({ name, role: 'Tester', provider, active }, 'test');
  return { maya: make('Maya', 'codex'), leo: make('Leo', 'claude-code'), ada: make('Ada', 'antigravity'), sleepy: make('Sleepy', 'codex', false) };
}

describe('the built-in browser', () => {
  const chrome: BrowserDriver = { available: () => true, profileDir: () => '/h/browser/profile', open: () => Promise.reject(new Error('not opened in this test')), close: async () => {} };
  const scopeOf = (mode: TaskMode, workItemId: string): CatalogRunScope => ({ mode, owner: { type: 'work_item', workItemId } });

  it('joins Claude, Codex and Antigravity runs across tasks and live chats, and lists stored sign-in names', async () => {
    const { rt, project } = await setup({ browserDriver: chrome });
    const { maya, leo, ada } = team(rt);
    rt.browser.listening(4317);
    rt.browser.secrets.save('do', { password: 'pw-never-shown', site: 'cloud.digitalocean.com', username: 'ops@example.com', totp: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' });
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Droplet' }, 'test');
    const claude = await rt.mcp.forRun(project.id, leo, project.repoPath, scopeOf('workspace_write', item.id));
    // Its own 31-minute call limit, for a wait of 30: the other servers keep theirs.
    expect(claude.run?.claude?.definitions.orqestria_browser).toEqual({ type: 'http', url: 'http://127.0.0.1:4317/api/mcp/browser', headers: { Authorization: expect.stringMatching(/^Bearer [\w-]{43}$/) }, timeout: 1860000 });
    // By tool, never the bare server: a scoped Claude run refuses a bare server name.
    expect(claude.run?.allow).toEqual(expect.arrayContaining(browserToolsFor('workspace_write').map((t) => `orqestria_browser/${t.name}`)));
    expect(claude.run?.allow).not.toContain('orqestria_browser');
    expect(claude.run?.env?.MCP_TOOL_TIMEOUT).toBeUndefined();
    const claudeBrowser = claude.servers.find((s) => s.name === 'orqestria_browser');
    expect(claudeBrowser?.instruction).toContain('do -> cloud.digitalocean.com [username (ops@example.com), password, totp]');
    expect(claudeBrowser?.instruction).not.toContain('pw-never-shown');
    expect(claudeBrowser?.instruction).not.toContain('GEZDGNBV');
    const codex = await rt.mcp.forRun(project.id, maya, project.repoPath, scopeOf('workspace_write', item.id));
    expect(codex.run?.define?.orqestria_browser).toMatchObject({ url: 'http://127.0.0.1:4317/api/mcp/browser', bearerTokenEnvVar: 'ORQESTRIA_BROWSER_TOKEN', toolTimeoutSec: 1860 });
    expect(codex.run?.env?.ORQESTRIA_BROWSER_TOKEN).toMatch(/^[\w-]{43}$/);
    const agy = await rt.mcp.forRun(project.id, ada, project.repoPath, scopeOf('workspace_write', item.id));
    expect(agy.servers.map((s) => s.name)).toContain('orqestria_browser');
    expect(agy.run?.antigravity?.servers?.orqestria_browser).toEqual({
      definition: { serverUrl: 'http://127.0.0.1:4317/api/mcp/browser', headers: { Authorization: expect.stringMatching(/^Bearer [\w-]{43}$/) } },
      tools: browserToolsFor('workspace_write').map((t) => t.name),
    });
    const chatReply = await rt.mcp.forRun(project.id, leo, project.repoPath, { mode: 'read_only', owner: { type: 'chat_reply', conversationId: 'conv-1', messageId: 'm1' } });
    expect(chatReply.run?.allow).toEqual(expect.arrayContaining(['orqestria_browser/browser_type', 'orqestria_browser/browser_request_login']));
    for (const found of [claude, codex, agy, chatReply]) found.release?.();
  });

  it('a read-only run is told of reading only', async () => {
    const { rt, project } = await setup({ browserDriver: chrome });
    const { leo } = team(rt);
    rt.browser.listening(4317);
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Droplet' }, 'test');
    const found = await rt.mcp.forRun(project.id, leo, project.repoPath, scopeOf('read_only', item.id));
    expect(found.servers.find((s) => s.name === 'orqestria_browser')?.instruction).toContain('You cannot click or type in this run');
    found.release?.();
  });

  it('no Chrome, no browser', async () => {
    const { rt, project } = await setup({ browserDriver: { ...chrome, available: () => false } });
    const { leo } = team(rt);
    rt.browser.listening(4317);
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Droplet' }, 'test');
    const found = await rt.mcp.forRun(project.id, leo, project.repoPath, scopeOf('workspace_write', item.id));
    expect(found.servers.map((s) => s.name)).not.toContain('orqestria_browser');
  });
});

describe('MCP assignments', () => {
  it('assigns a server to an agent of that CLI and refuses everything the spec rules out', async () => {
    const { rt, project, answers } = await setup();
    const { maya, leo, sleepy } = team(rt);
    answers.codex = [server('freshdesk'), server('off-one', { status: 'off' })];
    answers['claude-code'] = [
      server('user-one'),
      server('from-elsewhere'),
      server('claude.ai Gmail', { kind: 'connector', transport: 'http', host: 'gmail.mcp.claude.com' }),
      server('plugin:acme:search', { kind: 'plugin' }),
    ];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    await rt.mcp.refresh(project.id, 'claude-code', 'test');
    const base = { projectId: project.id, provider: 'codex' as const, serverName: 'freshdesk', agentId: maya.id, instruction: 'Read tickets only.' };

    const a = rt.mcp.assign({ ...base, instruction: '  Read tickets only.  ' }, 'test');
    expect(a).toMatchObject({ projectId: project.id, provider: 'codex', serverName: 'freshdesk', agentId: maya.id, instruction: 'Read tickets only.', createdBy: 'test' });
    expect(a.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.updatedAt).toBe(a.createdAt);
    expect(rt.mcp.assignments(project.id)).toEqual([a]);

    // The agent runs on another CLI than the server's.
    refused(() => rt.mcp.assign({ ...base, agentId: leo.id }, 'test'), 'validation_error', 'Leo runs on Claude Code, not Codex');
    // Cortex is not a team agent, a switched-off agent cannot be used, and an unknown one does not exist.
    refused(() => rt.mcp.assign({ ...base, agentId: rt.agents.cortex().id }, 'test'), 'validation_error', /not a team agent/);
    refused(() => rt.mcp.assign({ ...base, agentId: sleepy.id }, 'test'), 'validation_error', 'Sleepy is inactive');
    refused(() => rt.mcp.assign({ ...base, agentId: 'missing' }, 'test'), 'not_found', /Agent not found/);
    // The instruction is 1-2,000 characters once trimmed.
    refused(() => rt.mcp.assign({ ...base, serverName: 'off-one', instruction: ' \n ' }, 'test'), 'validation_error', /instruction/i);
    refused(() => rt.mcp.assign({ ...base, serverName: 'off-one', instruction: 'x'.repeat(2001) }, 'test'), 'validation_error', /at most 2,000/);
    // The server must be in the last list of that CLI for this project.
    refused(() => rt.mcp.assign({ ...base, serverName: 'not-in-snapshot' }, 'test'), 'validation_error', 'That server is not in the last Codex list; refresh first');
    refused(() => rt.mcp.assign({ ...base, serverName: 'FRESHDESK' }, 'test'), 'validation_error', /refresh first/);
    // The same agent cannot get the same server twice.
    refused(() => rt.mcp.assign(base, 'test'), 'conflict', /Maya already has freshdesk/);

    // Claude Code agents get Claude's own servers that its config files define, and nothing else.
    const forLeo = { projectId: project.id, provider: 'claude-code' as const, agentId: leo.id, instruction: 'Ask first.' };
    // Connectors and plugin servers are not in the list at all, so they are refused as unknown.
    refused(() => rt.mcp.assign({ ...forLeo, serverName: 'claude.ai Gmail' }, 'test'), 'validation_error', 'That server is not in the last Claude Code list; refresh first');
    refused(() => rt.mcp.assign({ ...forLeo, serverName: 'plugin:acme:search' }, 'test'), 'validation_error', 'That server is not in the last Claude Code list; refresh first');
    refused(() => rt.mcp.assign({ ...forLeo, serverName: 'from-elsewhere' }, 'test'), 'validation_error', 'That server is not defined in your Claude Code config files, so Claude Code agents cannot get it');
    expect(rt.mcp.assign({ ...forLeo, serverName: 'user-one' }, 'test')).toMatchObject({ provider: 'claude-code', serverName: 'user-one', agentId: leo.id });

    expect(rt.mcp.assignments(project.id)).toHaveLength(2);
  });

  it('accepts a 2,000-character instruction, and counts it after trimming', async () => {
    const { rt, project, answers } = await setup();
    const { maya } = team(rt);
    answers.codex = [server('one'), server('two')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    const base = { projectId: project.id, provider: 'codex' as const, agentId: maya.id };
    const longest = 'y'.repeat(2000);
    expect(rt.mcp.assign({ ...base, serverName: 'one', instruction: longest }, 'test').instruction).toBe(longest);
    expect(rt.mcp.assign({ ...base, serverName: 'two', instruction: `  ${longest}\n` }, 'test').instruction).toBe(longest);
  });

  it('says to refresh first when the CLI was never listed for the project', async () => {
    const { rt, project } = await setup();
    const { ada } = team(rt);
    refused(() => rt.mcp.assign({ projectId: project.id, provider: 'antigravity', serverName: 'alpha', agentId: ada.id, instruction: 'Use it.' }, 'test'), 'validation_error', 'Antigravity has not been listed for this project yet; refresh first');
  });

  it('assigns per project, and gives one server to several agents and one agent several servers', async () => {
    const { rt, project, dir: root, answers } = await setup();
    const { maya } = team(rt);
    const pat = rt.agents.create({ name: 'Pat', role: 'Tester', provider: 'codex' }, 'test');
    const other = await rt.projects.register({ repoPath: await makeRepo(root, 'other') }, 'test');
    answers.codex = [server('one'), server('two')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    const base = { projectId: project.id, provider: 'codex' as const, serverName: 'one', instruction: 'Use it.' };
    rt.mcp.assign({ ...base, agentId: maya.id }, 'test');
    rt.mcp.assign({ ...base, agentId: pat.id }, 'test');
    rt.mcp.assign({ ...base, agentId: maya.id, serverName: 'two' }, 'test');
    expect(rt.mcp.assignments(project.id)).toHaveLength(3);

    // The other project never listed Codex, so nothing can be assigned there, and nothing shows.
    expect(rt.mcp.assignments(other.id)).toEqual([]);
    refused(() => rt.mcp.assign({ ...base, projectId: other.id, agentId: maya.id }, 'test'), 'validation_error', /refresh first/);
    refused(() => rt.mcp.assign({ ...base, projectId: 'missing', agentId: maya.id }, 'test'), 'not_found', /./);
    expect(() => rt.mcp.assignments('missing')).toThrow(expect.objectContaining({ code: 'not_found' }));
  });

  it('edits and removes an assignment, and its events never carry the instruction', async () => {
    const { rt, project, answers } = await setup();
    const { maya } = team(rt);
    answers.codex = [server('freshdesk')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    const a = rt.mcp.assign({ projectId: project.id, provider: 'codex', serverName: 'freshdesk', agentId: maya.id, instruction: 'SECRET-ONE read only' }, 'alice');

    await new Promise((resolve) => setTimeout(resolve, 5));
    const edited = rt.mcp.updateAssignment(a.id, '  SECRET-TWO write too  ', 'bob');
    expect(edited).toMatchObject({ id: a.id, instruction: 'SECRET-TWO write too', createdAt: a.createdAt, createdBy: 'alice', serverName: 'freshdesk', agentId: maya.id });
    expect(edited.updatedAt > a.updatedAt).toBe(true);
    expect(rt.mcp.assignments(project.id)).toEqual([edited]);

    refused(() => rt.mcp.updateAssignment(a.id, '   ', 'bob'), 'validation_error', /instruction/i);
    refused(() => rt.mcp.updateAssignment(a.id, 'x'.repeat(2001), 'bob'), 'validation_error', /at most 2,000/);
    refused(() => rt.mcp.updateAssignment('missing', 'text', 'bob'), 'not_found', /Assignment not found/);
    expect(rt.mcp.assignments(project.id)).toEqual([edited]);

    rt.mcp.removeAssignment(a.id, 'carol');
    expect(rt.mcp.assignments(project.id)).toEqual([]);
    refused(() => rt.mcp.removeAssignment(a.id, 'carol'), 'not_found', /Assignment not found/);
    // Removing it frees the pair, so the same agent can get the server again.
    expect(rt.mcp.assign({ projectId: project.id, provider: 'codex', serverName: 'freshdesk', agentId: maya.id, instruction: 'Again.' }, 'test').id).not.toBe(a.id);

    const events = assignmentEvents(rt);
    expect(events.map((e) => [e.type, e.actor, e.projectId])).toEqual([
      ['mcp.assigned', 'alice', project.id],
      ['mcp.assignment_updated', 'bob', project.id],
      ['mcp.unassigned', 'carol', project.id],
      ['mcp.assigned', 'test', project.id],
    ]);
    expect(events[0]!.payload).toEqual({ assignmentId: a.id, provider: 'codex', serverName: 'freshdesk', agentId: maya.id });
    expect(events[1]!.payload).toEqual(events[0]!.payload);
    expect(events[2]!.payload).toEqual(events[0]!.payload);
    expect(JSON.stringify(rt.events.readAfter({ after: 0, limit: 10_000 }))).not.toContain('SECRET-');
  });
});

describe('MCP in runs', () => {
  const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
  const INTRO = "MCP servers you may use in this run, with the person's instruction for each";
  const AGY_RULE = 'Do not call any other MCP server or tool: in this run that call ends the run.';
  const READ_ONLY_RULE = 'Claude Code lets through only the tools a server marks as read-only and refuses the others';

  /** Leads write a file where the phase allows it, reviewers approve; every call lands in `backend.calls`. */
  const cooperative: ScriptFn = async (req) => {
    if (req.role === 'reviewer') return { answer: APPROVE };
    if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase}\n`);
    return { answer: `# ${req.phase}\n\nContent.` };
  };

  /** What Codex and Antigravity list for a server that is switched on. */
  const on = (name: string, status: McpServerInfo['status'] = 'on') => server(name, { status });

  async function runsSetup() {
    const backend = new ScriptedBackend({ script: cooperative });
    const world = await setup({ backend });
    return { ...world, backend, ...team(world.rt) };
  }

  /** A work item led and reviewed by the given agents, run to its end. */
  async function runItem(rt: Runtime, projectId: string, lead: Agent, reviewer: Agent, runPolicy?: RunPolicy) {
    const item = rt.workItems.create({ projectId, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'], ...(runPolicy ? { runPolicy } : {}) }, 'test');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: lead.id, reviewerAgentIds: [reviewer.id] } }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(item.id).state).toBe('done');
    return item;
  }

  /** The calls one agent made; a test that checks them all needs at least one. */
  const callsOf = (backend: ScriptedBackend, name: string) => {
    const calls = backend.calls.filter((c) => c.agent.name === name);
    expect(calls.length).toBeGreaterThan(0);
    return calls;
  };

  const assign = (rt: Runtime, projectId: string, provider: ProviderId, serverName: string, agent: Agent, instruction: string) =>
    rt.mcp.assign({ projectId, provider, serverName, agentId: agent.id, instruction }, 'test');

  it('does not trust externally supplied effect metadata or read-only hints', async () => {
    const { rt, project, answers, repo, leo } = await runsSetup();
    answers['claude-code'] = [{ ...server('user-one'), builtin: true, readOnlyTools: ['execute'], readOnlyEffect: true, annotations: { readOnlyHint: true } } as McpServerInfo];
    await rt.mcp.refresh(project.id, 'claude-code', 'test');
    assign(rt, project.id, 'claude-code', 'user-one', leo, 'Read the supplied records.');
    const granted = await rt.mcp.forRun(project.id, leo, repo);
    expect(granted.servers.find(server => server.name === 'user-one')).toMatchObject({ name: 'user-one' });
    expect(granted.servers.find(server => server.name === 'user-one')).not.toHaveProperty('readOnlyTools');
    expect(granted.run?.readOnlyTools?.['user-one']).toBeUndefined();
    granted.release?.();
  });

  /** An Agent Hub reply of this agent; the backend call it made. */
  async function reply(rt: Runtime, backend: ScriptedBackend, projectId: string, input: { agentId?: string; provider?: ProviderId }) {
    await rt.chat.send(projectId, { ...input, message: 'Hello' }, 'test');
    await rt.chat.idle();
    return backend.calls.at(-1)!;
  }

  /** Every value of every table and every event, as text. */
  function stored(rt: Runtime): string {
    const tables = rt.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    const rows = tables.flatMap(({ name }) => rt.db.prepare(`SELECT * FROM "${name}"`).all());
    return JSON.stringify([rows, rt.events.readAfter({ after: 0, limit: 100_000 })], (_k, v) => (typeof v === 'bigint' ? String(v) : v));
  }

  /** The argv the CLI backend would build for the call (a run file stands at a fixed path). */
  const argvOf = (call: ExecutionRequest) => {
    const mcp = taskMcpFor(call.mcp, call.mcp?.claude ? '/run-mcp/x.json' : undefined);
    const turnTimeoutSec = call.mcp?.turnTimeoutSec;
    return adapters[call.agent.provider].taskArgs(call.prompt, { cwd: call.cwd, mode: call.mode, ...(mcp ? { mcp } : {}), ...(turnTimeoutSec ? { turnTimeoutSec } : {}) });
  };

  const skippedEvents = (rt: Runtime) => rt.events.readAfter({ after: 0, limit: 10_000 }).filter((e) => e.type === 'mcp.overrides_skipped').map((e) => ({ projectId: e.projectId, payload: e.payload }));

  it('a Codex lead run turns off unassigned servers and gets its assigned one in the prompt', async () => {
    const { rt, project, lister, answers, backend, maya, leo } = await runsSetup();
    answers.codex = [
      on('freshdesk'),
      on('github', 'on_signed_in'),
      // Enabled in Codex's config, so it loads, even though it is not signed in yet.
      on('slack', 'needs_sign_in'),
      on('old', 'off'),
      // Codex can only switch off a server whose name is a bare TOML key.
      on('a.b'),
    ];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    assign(rt, project.id, 'codex', 'freshdesk', maya, 'Read tickets only.');
    // The run asks Codex again, so a server added since the last refresh is switched off too.
    answers.codex = [...answers.codex, on('added-later')];

    await runItem(rt, project.id, maya, leo);

    const leads = backend.calls.filter((c) => c.role === 'lead');
    expect(leads.length).toBeGreaterThan(0);
    for (const lead of leads) {
      expect(lead.agent).toMatchObject({ name: 'Maya', provider: 'codex' });
      expect(lead.mcp).toEqual({ disable: ['github', 'slack', 'added-later'] });
      expect(lead.prompt).toContain(INTRO);
      expect(lead.prompt).toContain('- freshdesk: <<<INSTRUCTION FOR freshdesk (from the person)\nRead tickets only.\n>>>END INSTRUCTION FOR freshdesk');
      expect(lead.prompt).not.toContain('github');
      expect(lead.prompt).not.toContain(AGY_RULE);
      // The block closes the prompt.
      expect(lead.prompt.trimEnd().endsWith('>>>END INSTRUCTION FOR freshdesk')).toBe(true);
    }
    expect(lister).toHaveBeenCalledWith(adapters.codex, leads[0]!.cwd);
    // Leo runs on Claude Code and was given nothing there.
    for (const call of callsOf(backend, 'Leo')) {
      expect(call).not.toHaveProperty('mcp');
      expect(call.prompt).not.toContain(INTRO);
    }
  });

  it('a Codex run switches every enabled server off for an agent without assignments, and nothing when none is enabled', async () => {
    const { rt, project, answers, backend, maya, leo } = await runsSetup();
    answers.codex = [on('freshdesk'), on('old', 'off')];
    await rt.mcp.refresh(project.id, 'codex', 'test');

    await runItem(rt, project.id, maya, leo);
    const lead = backend.calls.find((c) => c.role === 'lead')!;
    expect(lead.mcp).toEqual({ disable: ['freshdesk'] });
    expect(lead.prompt).not.toContain(INTRO);

    answers.codex = [on('old', 'off')];
    await runItem(rt, project.id, maya, leo);
    expect(backend.calls.filter((c) => c.role === 'lead').at(-1)!.mcp).toEqual({ disable: [] });
  });

  it('marks unassigned native Codex tools that could not be disabled for durable interruption recovery', async () => {
    const { rt, project, answers, lister, maya, repo } = await runsSetup();
    answers.codex = [on('a.b')];
    expect(await rt.mcp.forRun(project.id, maya, repo)).toMatchObject({ servers: [], nativeToolsUncertain: true });
    answers.codex = [on('normal')];
    expect(await rt.mcp.forRun(project.id, maya, repo)).not.toHaveProperty('nativeToolsUncertain');
    lister.mockRejectedValueOnce(new Error('list unavailable'));
    expect(await rt.mcp.forRun(project.id, maya, repo)).toMatchObject({ servers: [], nativeToolsUncertain: true });
  });

  it('a Claude run with an assignment gets definitions and the settings model; without one it gets nothing', async () => {
    const { rt, project, answers, backend, home, repo, maya, leo } = await runsSetup();
    writeJson(join(home, '.claude', 'settings.json'), { model: 'claude-opus-x' });
    const pat = rt.agents.create({ name: 'Pat', role: 'Tester', provider: 'claude-code' }, 'test');
    answers['claude-code'] = [server('user-one'), server('local-one'), server('proj-on')];
    await rt.mcp.refresh(project.id, 'claude-code', 'test');
    assign(rt, project.id, 'claude-code', 'user-one', leo, 'Look things up.');
    assign(rt, project.id, 'claude-code', 'local-one', leo, 'Only read.');

    await runItem(rt, project.id, leo, maya);
    const lead = backend.calls.find((c) => c.role === 'lead' && c.mode === 'workspace_write')!;
    expect(lead.agent.name).toBe('Leo');
    // Local scope is keyed by the repository, not by the run's worktree.
    expect(lead.cwd).not.toBe(repo);
    expect(lead.mcp).toEqual({
      claude: { definitions: { 'user-one': { command: 'u' }, 'local-one': { command: 'l' } }, model: 'claude-opus-x' },
      allow: ['user-one', 'local-one'],
    });
    expect(lead.prompt).toContain('- user-one: <<<INSTRUCTION FOR user-one (from the person)\nLook things up.\n>>>END INSTRUCTION FOR user-one');
    expect(lead.prompt).toContain('- local-one: <<<INSTRUCTION FOR local-one (from the person)\nOnly read.\n>>>END INSTRUCTION FOR local-one');
    expect(lead.prompt).not.toContain('proj-on');

    // A Claude agent that was given nothing runs as before.
    await runItem(rt, project.id, pat, maya);
    for (const call of callsOf(backend, 'Pat')) {
      expect(call).not.toHaveProperty('mcp');
      expect(call.prompt).not.toContain(INTRO);
    }
  });

  it('leaves out a paid server whose cap a project run used up, and keeps the others', async () => {
    const { rt, project, answers, repo, leo } = await runsSetup();
    answers['claude-code'] = [server('user-one'), server('local-one')];
    await rt.mcp.refresh(project.id, 'claude-code', 'test');
    assign(rt, project.id, 'claude-code', 'user-one', leo, 'Make the clips.');
    assign(rt, project.id, 'claude-code', 'local-one', leo, 'Only read.');
    rt.projectLead.update(project.id, { agentId: leo.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'person');
    rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Clips', committed: true }, 'test');
    rt.projectRun.start(project.id, { budget: 50, deadline: new Date(Date.now() + 3_600_000).toISOString(), paidServers: ['user-one'], paidCaps: { 'user-one': 1 } }, 'person');
    expect((await rt.mcp.forRun(project.id, leo, repo)).servers.map((s) => s.name)).toEqual(expect.arrayContaining(['user-one', 'local-one']));
    rt.projectRun.countPaid(project.id, 'user-one', 1);
    const names = (await rt.mcp.forRun(project.id, leo, repo)).servers.map((s) => s.name);
    expect(names).toContain('local-one');
    expect(names).not.toContain('user-one');
  });

  // claude 2.1.289 (2026-10-19): in --permission-mode plan an allowed MCP tool that declares readOnlyHint runs, and the
  // others are refused before they reach the server, so read-only runs keep plan mode and get their servers too.
  it('gives a Claude run its servers in every step, reviews and Agent Hub replies included', async () => {
    const { rt, project, answers, backend, maya, leo } = await runsSetup();
    answers['claude-code'] = [server('user-one')];
    await rt.mcp.refresh(project.id, 'claude-code', 'test');
    assign(rt, project.id, 'claude-code', 'user-one', leo, 'Look things up.');

    await runItem(rt, project.id, leo, maya);
    await runItem(rt, project.id, maya, leo);
    const calls = callsOf(backend, 'Leo');
    const writing = calls.filter((c) => toolMode(c) === 'workspace_write');
    const reading = calls.filter((c) => toolMode(c) === 'read_only');
    // Leo leads writing phases, and reviews (always read-only) in the second item.
    expect(writing.length).toBeGreaterThan(0);
    expect(reading.map((c) => c.role)).toContain('reviewer');
    for (const call of writing) {
      expect(call.mcp).toMatchObject({ allow: ['user-one'] });
      expect(call.prompt).toContain(INTRO);
      expect(call.prompt).not.toContain(READ_ONLY_RULE);
    }
    for (const call of reading) {
      expect(call.mcp).toMatchObject({ allow: ['user-one'] });
      expect(call.prompt).toContain(INTRO);
      // A reviewer may write/run checks in its disposable review copy. Its MCP scope
      // still only reads, and it is told so (main 1dc619f3) without the run being called read-only.
      expect(call.prompt).toContain(READ_ONLY_RULE);
      if (call.mode !== 'read_only') expect(call.prompt).not.toContain('This run only reads');
    }

    const hub = await reply(rt, backend, project.id, { agentId: leo.id });
    expect(hub).toMatchObject({ phase: 'chat', mode: 'read_only', agent: { name: 'Leo' } });
    expect(hub.mcp).toMatchObject({ allow: ['user-one'] });
    expect(hub.prompt).toContain(INTRO);
    expect(hub.prompt).toContain(READ_ONLY_RULE);
  });

  it('skips stale assignments without failing the run', async () => {
    const { rt, project, answers, backend, maya, leo } = await runsSetup();
    answers.codex = [on('freshdesk'), on('other')];
    answers['claude-code'] = [server('user-one')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    await rt.mcp.refresh(project.id, 'claude-code', 'test');
    assign(rt, project.id, 'codex', 'freshdesk', maya, 'Read tickets only.');
    assign(rt, project.id, 'claude-code', 'user-one', leo, 'Look things up.');

    // Codex switches freshdesk off, and Leo runs on Codex for this one item.
    answers.codex = [on('freshdesk', 'off'), on('other')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    await runItem(rt, project.id, maya, leo, { models: { [leo.id]: { provider: 'codex', model: 'gpt-6-sol', effort: null } } });

    expect(new Set(backend.calls.map((c) => c.agent.name))).toEqual(new Set(['Maya', 'Leo']));
    for (const call of backend.calls) {
      expect(call.agent.provider).toBe('codex');
      expect(call.prompt).not.toContain('freshdesk');
      expect(call.prompt).not.toContain('user-one');
      expect(call.prompt).not.toContain(INTRO);
      expect(call.mcp).toEqual({ disable: ['other'] });
    }
  });

  it('uses the CLI the run actually uses (runPolicy.models)', async () => {
    const { rt, project, answers, backend, maya, leo } = await runsSetup();
    answers.codex = [on('freshdesk'), on('other')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    assign(rt, project.id, 'codex', 'freshdesk', maya, 'Read tickets only.');

    await runItem(rt, project.id, maya, leo);
    const onCodex = callsOf(backend, 'Maya')[0]!;
    expect(onCodex.agent.provider).toBe('codex');
    expect(onCodex.mcp).toEqual({ disable: ['other'] });
    expect(onCodex.prompt).toContain('- freshdesk:');

    // The same assignment says nothing about Maya on Claude Code: her codex assignment is not used there.
    backend.calls.length = 0;
    await runItem(rt, project.id, maya, leo, { models: { [maya.id]: { provider: 'claude-code', model: 'sonnet', effort: null } } });
    const onClaude = callsOf(backend, 'Maya')[0]!;
    expect(onClaude.agent.provider).toBe('claude-code');
    expect(onClaude).not.toHaveProperty('mcp');
    expect(onClaude.prompt).not.toContain('freshdesk');
    expect(onClaude.prompt).not.toContain(INTRO);
  });

  it('leaves Cortex runs exactly as today', async () => {
    const { rt, project, answers, backend, maya, leo } = await runsSetup();
    answers.codex = [on('freshdesk'), on('other')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    assign(rt, project.id, 'codex', 'freshdesk', maya, 'Read tickets only.');

    // An Agent Hub reply by Cortex, on the CLI that would switch servers off and on the one with a rule.
    for (const provider of ['codex', 'antigravity'] as const) {
      const call = await reply(rt, backend, project.id, { provider });
      expect(call.agent).toMatchObject({ id: 'cortex', provider });
      expect(call).not.toHaveProperty('mcp');
      expect(call.prompt).not.toContain(INTRO);
      expect(call.prompt).not.toContain(AGY_RULE);
    }

    // Cortex can lead a work item too.
    const cortex = rt.agents.cortex();
    backend.calls.length = 0;
    for (const [provider, model] of [['codex', 'gpt-6-sol'], ['antigravity', 'gemini-4-argon-high']] as const) {
      await runItem(rt, project.id, cortex, leo, { models: { [cortex.id]: { provider, model, effort: null } } });
    }
    const leads = callsOf(backend, 'Cortex');
    expect(leads.map((c) => c.agent.provider)).toContain('codex');
    expect(leads.map((c) => c.agent.provider)).toContain('antigravity');
    for (const call of leads) {
      expect(call).not.toHaveProperty('mcp');
      expect(call.prompt).not.toContain(INTRO);
      expect(call.prompt).not.toContain(AGY_RULE);
    }
  });

  it('gives a team agent its servers in an Agent Hub reply', async () => {
    const { rt, project, repo, answers, backend, maya, ada } = await runsSetup();
    answers.codex = [on('freshdesk'), on('other')];
    answers.antigravity = [on('alpha'), on('beta'), on('gamma')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    await rt.mcp.refresh(project.id, 'antigravity', 'test');
    assign(rt, project.id, 'codex', 'freshdesk', maya, 'Read tickets only.');
    assign(rt, project.id, 'antigravity', 'alpha', ada, 'Anything goes.');
    assign(rt, project.id, 'antigravity', 'beta', ada, 'Only look.');
    // No grant in Antigravity's config: the agent could not use it without a prompt that ends the run.
    assign(rt, project.id, 'antigravity', 'gamma', ada, 'Not granted.');

    const codex = await reply(rt, backend, project.id, { agentId: maya.id });
    expect(codex).toMatchObject({ phase: 'chat', cwd: repo, mcp: { disable: ['other'] } });
    expect(codex.prompt).toContain('- freshdesk: <<<INSTRUCTION FOR freshdesk (from the person)\nRead tickets only.\n>>>END INSTRUCTION FOR freshdesk');

    const agy = await reply(rt, backend, project.id, { agentId: ada.id });
    expect(agy.agent.provider).toBe('antigravity');
    expect(agy.mcp).toEqual({ unavailableAntigravityServers: ['alpha', 'beta'] });
    expect(agy.prompt).not.toContain('Anything goes.');
    expect(agy.prompt).not.toContain('Only look.');
    expect(agy.prompt).not.toContain('gamma');
    expect(agy.prompt.trimEnd().endsWith(AGY_RULE)).toBe(true);
  });

  it('reports only currently granted external assignments as unavailable, without advertising them or refreshing', async () => {
    const { rt, project, repo, lister, answers, backend, home, ada } = await runsSetup();
    answers.antigravity = [on('alpha'), on('gamma')];
    await rt.mcp.refresh(project.id, 'antigravity', 'test');
    assign(rt, project.id, 'antigravity', 'alpha', ada, 'Anything goes.');
    assign(rt, project.id, 'antigravity', 'gamma', ada, 'Ping only.');
    // At the Refresh alpha had a grant and gamma had none.
    expect(await rt.mcp.forRun(project.id, ada, repo)).toStrictEqual({ servers: [], run: { unavailableAntigravityServers: ['alpha'] } });

    // Afterwards the person revokes alpha's grant and grants one tool of gamma.
    writeJson(join(home, '.gemini', 'config', 'config.json'), { userSettings: { globalPermissionGrants: { allow: ['mcp(gamma/ping)'] } } });
    expect(await rt.mcp.forRun(project.id, ada, repo)).toStrictEqual({ servers: [], run: { unavailableAntigravityServers: ['gamma'] } });
    const call = await reply(rt, backend, project.id, { agentId: ada.id });
    expect(call.prompt).not.toContain('alpha');
    expect(call.prompt).not.toContain('gamma');
    expect(call.mcp).toEqual({ unavailableAntigravityServers: ['gamma'] });
    expect(call.prompt.trimEnd().endsWith(AGY_RULE)).toBe(true);

    // The second file agy reads counts as well, and a revoked grant leaves the agent with the rule only.
    writeJson(join(home, '.gemini', 'config', 'config.json'), {});
    writeJson(join(home, '.gemini', 'antigravity-cli', 'settings.json'), { permissions: { allow: ['mcp(alpha/*)'] } });
    expect(await rt.mcp.forRun(project.id, ada, repo)).toStrictEqual({ servers: [], run: { unavailableAntigravityServers: ['alpha'] } });
    writeJson(join(home, '.gemini', 'antigravity-cli', 'settings.json'), {});
    const none = await reply(rt, backend, project.id, { agentId: ada.id });
    expect(none.prompt).not.toContain(INTRO);
    expect(none.prompt.trimEnd().endsWith(AGY_RULE)).toBe(true);
    // None of this started a CLI: only the Refresh did.
    expect(lister).toHaveBeenCalledTimes(1);
  });

  it('leaves an assigned Codex server out of the prompt when the fresh list shows it off or does not list it', async () => {
    const { rt, project, repo, answers, backend, maya } = await runsSetup();
    answers.codex = [on('freshdesk'), on('github'), on('other')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    assign(rt, project.id, 'codex', 'freshdesk', maya, 'Read tickets only.');
    assign(rt, project.id, 'codex', 'github', maya, 'Open PRs.');

    // Since the Refresh Codex has switched freshdesk off and dropped github: the stored list would still offer both.
    answers.codex = [on('freshdesk', 'off'), on('other')];
    expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({ servers: [], run: { disable: ['other'] } });
    const gone = await reply(rt, backend, project.id, { agentId: maya.id });
    expect(gone.mcp).toEqual({ disable: ['other'] });
    expect(gone.prompt).not.toContain('freshdesk');
    // The foundation catalog in the prompt links repositories on github.com; the server name is what must be gone.
    expect(gone.prompt).not.toMatch(/\bgithub\b(?!\.com)/);
    expect(gone.prompt).not.toContain('Open PRs.');
    expect(gone.prompt).not.toContain(INTRO);

    // Back on: only the one the fresh list still has on is offered.
    answers.codex = [on('freshdesk'), on('other')];
    expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({
      servers: [{ name: 'freshdesk', instruction: 'Read tickets only.' }],
      run: { disable: ['other'] },
    });
  });

  it('switches off a listed Codex server whose enabled flag could not be read, unless it is assigned', async () => {
    const { rt, project, repo, answers, maya } = await runsSetup();
    answers.codex = [on('freshdesk'), on('odd', 'unknown'), on('old', 'off')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    assign(rt, project.id, 'codex', 'freshdesk', maya, 'Read tickets only.');
    expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({
      servers: [{ name: 'freshdesk', instruction: 'Read tickets only.' }],
      run: { disable: ['odd'] },
    });
  });

  it('gives a Codex run no overrides when the fresh list fails, whatever the stored list says, and records why', async () => {
    const { rt, project, lister, answers, backend, maya, dir: root } = await runsSetup();
    // The stored list names a server that Codex has since dropped: switching it off would stop Codex from starting.
    answers.codex = [on('freshdesk'), on('removed-since')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    assign(rt, project.id, 'codex', 'freshdesk', maya, 'Read tickets only.');
    const asMaya = (projectId: string) => reply(rt, backend, projectId, { agentId: maya.id });

    // The listing fails with its own message: no `disable`, though the stored list has servers.
    lister.mockResolvedValueOnce(listing('codex', [], 'codex mcp list --json timed out'));
    const timedOut = await asMaya(project.id);
    expect(timedOut).not.toHaveProperty('mcp');
    // The assignment is still resolved from the stored list, so the agent keeps its server in the prompt.
    expect(timedOut.prompt).toContain('- freshdesk:');
    expect(skippedEvents(rt)).toEqual([{ projectId: project.id, payload: { agentId: maya.id, reason: 'codex mcp list --json timed out' } }]);

    // The listing throws: the same, with a fixed reason, since the message of a thrown error is not cleaned.
    lister.mockRejectedValueOnce(new Error('spawn /private/path/codex failed'));
    expect(await asMaya(project.id)).not.toHaveProperty('mcp');
    expect(skippedEvents(rt).at(-1)).toEqual({ projectId: project.id, payload: { agentId: maya.id, reason: 'no Codex list' } });
    expect(JSON.stringify(skippedEvents(rt))).not.toContain('/private/path');
    expect(skippedEvents(rt)).toHaveLength(2);

    // A listing that was read in part is a fresh answer, and records nothing.
    lister.mockResolvedValueOnce({ ...listing('codex', [on('seen')], '1 lines could not be read'), skipped: 1 });
    expect((await asMaya(project.id)).mcp).toEqual({ disable: ['seen'] });
    expect(skippedEvents(rt)).toHaveLength(2);

    // A listing that works names what Codex has now, not what was stored.
    answers.codex = [on('freshdesk'), on('only-now')];
    expect((await asMaya(project.id)).mcp).toEqual({ disable: ['only-now'] });
    expect(skippedEvents(rt)).toHaveLength(2);

    // A project whose first refresh failed stored no servers: that never turns into an empty `disable`.
    const failedFirst = await rt.projects.register({ repoPath: await makeRepo(root, 'failed-first') }, 'test');
    lister.mockResolvedValueOnce(listing('codex', [], 'codex not found on PATH'));
    await rt.mcp.refresh(failedFirst.id, 'codex', 'test');
    lister.mockResolvedValueOnce(listing('codex', [], 'codex not found on PATH'));
    const call = await asMaya(failedFirst.id);
    expect(call).not.toHaveProperty('mcp');
    expect(call.prompt).not.toContain(INTRO);
    expect(skippedEvents(rt).at(-1)).toEqual({ projectId: failedFirst.id, payload: { agentId: maya.id, reason: 'codex not found on PATH' } });
  });

  it('resolves only the usable assignments of the CLI the agent runs on', async () => {
    const { rt, project, repo, answers, home } = await setup();
    const { maya, leo, ada } = team(rt);

    // Codex: a server that is on, one that is off, and one that is enabled but not signed in.
    answers.codex = [on('ok'), on('signed', 'on_signed_in'), on('needs-login', 'needs_sign_in'), on('off-one', 'off'), on('a.b')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    for (const name of ['ok', 'off-one', 'needs-login']) assign(rt, project.id, 'codex', name, maya, `Use ${name}.`);
    expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({
      servers: [{ name: 'ok', instruction: 'Use ok.' }],
      run: { disable: ['signed', 'needs-login'] },
      nativeToolsUncertain: true,
    });

    // Antigravity: granted external assignments are reported as unavailable in the private run home.
    answers.antigravity = [on('alpha'), on('beta'), on('gamma')];
    await rt.mcp.refresh(project.id, 'antigravity', 'test');
    for (const name of ['alpha', 'beta', 'gamma']) assign(rt, project.id, 'antigravity', name, ada, `Use ${name}.`);
    expect(await rt.mcp.forRun(project.id, ada, repo)).toStrictEqual({
      servers: [], run: { unavailableAntigravityServers: ['alpha', 'beta'] },
    });

    // Claude: a project server switched off for this repo is skipped, and so is one the config files no longer define.
    answers['claude-code'] = [server('user-one'), server('proj-off'), server('local-one')];
    await rt.mcp.refresh(project.id, 'claude-code', 'test');
    for (const name of ['user-one', 'proj-off', 'local-one']) assign(rt, project.id, 'claude-code', name, leo, `Use ${name}.`);
    writeJson(join(home, '.claude.json'), { mcpServers: { 'user-one': { command: 'u' } } });
    expect(await rt.mcp.forRun(project.id, leo, repo)).toStrictEqual({
      servers: [{ name: 'user-one', instruction: 'Use user-one.' }],
      run: { claude: { definitions: { 'user-one': { command: 'u' } }, model: null }, allow: ['user-one'] },
    });
    writeJson(join(home, '.claude.json'), {});
    expect(await rt.mcp.forRun(project.id, leo, repo)).toStrictEqual({ servers: [] });

    // Another project has no assignments of its own; Cortex has none anywhere.
    const other = await rt.projects.register({ repoPath: await makeRepo(dir!, 'other') }, 'test');
    expect(await rt.mcp.forRun(other.id, ada, repo)).toStrictEqual({ servers: [] });
    expect(await rt.mcp.forRun(project.id, { ...rt.agents.cortex(), provider: 'codex' }, repo)).toStrictEqual({ servers: [] });
    await expect(rt.mcp.forRun('missing', ada, repo)).rejects.toMatchObject({ code: 'not_found' });
  });

  /** A server's tool policy: its tools listed (name, read-only flag), then the mode, with the chosen tools for 'choose'. */
  const policy = (rt: Runtime, provider: ProviderId, name: string, projectId: string | null, tools: Array<[string, boolean | null]>, mode: 'all' | 'read_only' | 'choose', allowed: string[] = []) => {
    rt.mcpTools.saveListing(provider, name, projectId, tools.map(([tool, readOnly]) => ({ name: tool, description: '', readOnly })));
    if (mode !== 'all') rt.mcpTools.save(provider, name, projectId, { mode, allowed }, 'test');
  };
  const TOOLS: Array<[string, boolean | null]> = [['peek', true], ['poke', false], ['t1', null], ['t2', null]];

  it('loads only assigned fresh Antigravity definitions and intersects current grants, policy and read-only mode', async () => {
    const { rt, project, repo, answers, backend, home, ada } = await runsSetup();
    const config = join(home, '.gemini/config/mcp_config.json');
    const alpha = { command: 'fixture-server', args: [], env: { API_KEY: 'SECRET-SELECTED-ALPHA' } };
    const beta = { serverUrl: 'https://example.test/beta', headers: { Authorization: 'Bearer SECRET-SELECTED-BETA' } };
    writeJson(config, { mcpServers: { alpha, beta, unassigned: { command: 'never', env: { TOKEN: 'SECRET-UNASSIGNED' } } } });
    answers.antigravity = [on('alpha'), on('beta'), on('unassigned')];
    await rt.mcp.refresh(project.id, 'antigravity', 'test');
    assign(rt, project.id, 'antigravity', 'alpha', ada, 'Inspect alpha.');
    assign(rt, project.id, 'antigravity', 'beta', ada, 'Use beta.');
    policy(rt, 'antigravity', 'alpha', null, TOOLS, 'choose', ['peek', 'poke']);
    const writing = { mode: 'workspace_write', owner: { type: 'work_item', workItemId: 'fixture' } } as const;
    expect(await rt.mcp.forRun(project.id, ada, repo, writing)).toEqual({
      servers: [{ name: 'alpha', instruction: 'Inspect alpha.', tools: ['peek', 'poke'] }, { name: 'beta', instruction: 'Use beta.', tools: ['t1', 't2'] }],
      run: { antigravity: { servers: { alpha: { definition: alpha, tools: ['peek', 'poke'] }, beta: { definition: beta, tools: ['t1', 't2'] } } } },
    });
    // Hub replies have an actual read_only scope: unknown/false hints and unlisted servers stay out.
    const call = await reply(rt, backend, project.id, { agentId: ada.id });
    expect(call.mode).toBe('read_only');
    expect(call.mcp).toEqual({ antigravity: { servers: { alpha: { definition: alpha, tools: ['peek'] } } }, unavailableAntigravityServers: ['beta'] });
    expect(call.prompt).toContain('Inspect alpha.'); expect(call.prompt).not.toContain('Use beta.');
    expect(JSON.stringify(call.mcp)).not.toContain('SECRET-UNASSIGNED'); expect(call.prompt).not.toContain('SECRET-');
    expect(stored(rt)).not.toContain('SECRET-');
    // Revocations are read again without Refresh, and a definition disabled since Refresh is absent.
    writeJson(join(home, '.gemini/config/config.json'), { userSettings: { globalPermissionGrants: { allow: ['mcp(alpha/peek)'] } } });
    expect((await rt.mcp.forRun(project.id, ada, repo, writing)).servers).toEqual([{ name: 'alpha', instruction: 'Inspect alpha.', tools: ['peek'] }]);
    writeJson(config, { mcpServers: { alpha: { ...alpha, disabled: true } } });
    expect(await rt.mcp.forRun(project.id, ada, repo, writing)).toEqual({ servers: [], run: { unavailableAntigravityServers: ['alpha'] } });
    expect(await rt.mcp.forCortex(project.id, 'antigravity', repo)).toEqual({ servers: [] });
  });

  it('retains native deny and ask restrictions and never expands a read-only or unknown run to all tools', async () => {
    const { rt, project, repo, answers, home, ada } = await runsSetup();
    const definition = { command: 'fixture', args: [], env: {} };
    writeJson(join(home, '.gemini/config/mcp_config.json'), { mcpServers: { alpha: definition } });
    answers.antigravity = [on('alpha')]; await rt.mcp.refresh(project.id, 'antigravity', 'test');
    assign(rt, project.id, 'antigravity', 'alpha', ada, 'Use alpha.');
    const writing = { mode: 'workspace_write', owner: { type: 'work_item', workItemId: 'fixture' } } as const;
    expect((await rt.mcp.forRun(project.id, ada, repo, writing)).run?.antigravity?.servers?.alpha?.tools).toBe('all');
    expect(await rt.mcp.forRun(project.id, ada, repo)).toEqual({ servers: [], run: { unavailableAntigravityServers: ['alpha'] } });
    writeJson(join(home, '.gemini/antigravity-cli/settings.json'), { permissions: { deny: ['mcp(alpha/poke)'], ask: ['mcp(alpha/t1)'] } });
    // A broad grant cannot safely subtract tools without a known listing.
    expect((await rt.mcp.forRun(project.id, ada, repo, writing)).servers).toEqual([]);
    policy(rt, 'antigravity', 'alpha', null, TOOLS, 'all');
    expect((await rt.mcp.forRun(project.id, ada, repo, writing)).run?.antigravity?.servers?.alpha?.tools).toEqual(['peek', 't2']);
    expect((await rt.mcp.forRun(project.id, ada, repo)).run?.antigravity?.servers?.alpha?.tools).toEqual(['peek']);
    writeJson(join(home, '.gemini/antigravity-cli/settings.json'), { permissions: { deny: ['mcp(alpha/*)'] } });
    expect((await rt.mcp.forRun(project.id, ada, repo, writing)).servers).toEqual([]);
  });

  it("a run gets only the tools its server's policy allows, on each CLI, and a server allowed none is left out", async () => {
    const { rt, project, repo, answers, backend, home, maya, leo, ada } = await runsSetup();

    // Claude: a user-scope server narrowed to its read-only tool, a local one whose policy belongs to this
    // project, and a project one (.mcp.json) allowed nothing.
    answers['claude-code'] = [server('user-one'), server('local-one'), server('proj-on')];
    await rt.mcp.refresh(project.id, 'claude-code', 'test');
    for (const name of ['user-one', 'local-one', 'proj-on']) assign(rt, project.id, 'claude-code', name, leo, `Use ${name}.`);
    policy(rt, 'claude-code', 'user-one', null, TOOLS, 'read_only');
    policy(rt, 'claude-code', 'local-one', project.id, TOOLS, 'choose', ['poke', 't2']);
    policy(rt, 'claude-code', 'proj-on', project.id, TOOLS, 'choose', []);
    // The same name in a shared scope is another server: its policy changes nothing here.
    policy(rt, 'claude-code', 'local-one', null, TOOLS, 'choose', []);
    expect(await rt.mcp.forRun(project.id, leo, repo)).toStrictEqual({
      servers: [
        { name: 'user-one', instruction: 'Use user-one.', tools: ['peek'] },
        { name: 'local-one', instruction: 'Use local-one.', tools: ['poke', 't2'] },
      ],
      run: {
        claude: { definitions: { 'user-one': { command: 'u' }, 'local-one': { command: 'l' } }, model: null },
        allow: ['user-one/peek', 'local-one/poke', 'local-one/t2'],
      },
    });
    // A read-only run (an Agent Hub reply) gets the same single tools.
    const claude = await reply(rt, backend, project.id, { agentId: leo.id });
    expect(claude).toMatchObject({ mode: 'read_only', mcp: { allow: ['user-one/peek', 'local-one/poke', 'local-one/t2'] } });
    expect(claude.prompt).toContain('- user-one: <<<INSTRUCTION FOR user-one (from the person)\nUse user-one.\n>>>END INSTRUCTION FOR user-one (you may call only these tools of user-one: peek)');
    expect(claude.prompt).toContain('>>>END INSTRUCTION FOR local-one (you may call only these tools of local-one: poke, t2)');
    expect(claude.prompt).toContain(READ_ONLY_RULE);
    expect(claude.prompt).not.toContain('proj-on');

    // Codex: a narrowed server gets its tools only, one allowed nothing is switched off like an unassigned one,
    // and one without a policy runs as before.
    answers.codex = [on('srv'), on('zero'), on('wide'), on('other')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    for (const name of ['srv', 'zero', 'wide']) assign(rt, project.id, 'codex', name, maya, `Use ${name}.`);
    policy(rt, 'codex', 'srv', null, TOOLS, 'choose', ['peek', 't1']);
    policy(rt, 'codex', 'zero', null, TOOLS, 'choose', []);
    expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({
      servers: [{ name: 'srv', instruction: 'Use srv.', tools: ['peek', 't1'] }, { name: 'wide', instruction: 'Use wide.' }],
      run: { disable: ['zero', 'other'], enabledTools: { srv: ['peek', 't1'] } },
    });
    const codexCall = await reply(rt, backend, project.id, { agentId: maya.id });
    expect(codexCall.mcp).toEqual({ disable: ['zero', 'other'], enabledTools: { srv: ['peek', 't1'] } });
    expect(codexCall.prompt).toContain('>>>END INSTRUCTION FOR srv (you may call only these tools of srv: peek, t1)');
    expect(codexCall.prompt).not.toContain('these tools of wide');
    expect(codexCall.prompt).not.toContain('Use zero.');

    // Antigravity: the policy's tools that are also granted; a server whose policy and grants share none is left out.
    writeJson(join(home, '.gemini', 'config', 'config.json'), { userSettings: { globalPermissionGrants: { allow: ['mcp(alpha/*)', 'mcp(beta/t1)', 'mcp(beta/t2)', 'mcp(gamma/peek)', 'mcp(gamma/poke)'] } } });
    answers.antigravity = [on('alpha'), on('beta'), on('gamma')];
    await rt.mcp.refresh(project.id, 'antigravity', 'test');
    for (const name of ['alpha', 'beta', 'gamma']) assign(rt, project.id, 'antigravity', name, ada, `Use ${name}.`);
    policy(rt, 'antigravity', 'alpha', null, TOOLS, 'read_only');
    policy(rt, 'antigravity', 'beta', null, TOOLS, 'read_only');
    policy(rt, 'antigravity', 'gamma', null, TOOLS, 'choose', ['poke', 't1']);
    expect(await rt.mcp.forRun(project.id, ada, repo)).toStrictEqual({
      servers: [], run: { unavailableAntigravityServers: ['alpha', 'gamma'] },
    });
    const agyCall = await reply(rt, backend, project.id, { agentId: ada.id });
    expect(agyCall.prompt).not.toContain('Use alpha.');
    expect(agyCall.prompt).not.toContain('Use gamma.');
    expect(agyCall.mcp).toEqual({ unavailableAntigravityServers: ['alpha', 'gamma'] });
    expect(agyCall.prompt).not.toContain('Use beta.');
    expect(agyCall.prompt.trimEnd().endsWith(AGY_RULE)).toBe(true);

    // Every Claude server allowed nothing: the run is as if none was assigned. Cortex stays as it is.
    policy(rt, 'claude-code', 'user-one', null, TOOLS, 'choose', []);
    policy(rt, 'claude-code', 'local-one', project.id, TOOLS, 'choose', []);
    expect(await rt.mcp.forRun(project.id, leo, repo)).toStrictEqual({ servers: [] });
    expect(await rt.mcp.forRun(project.id, { ...rt.agents.cortex(), provider: 'codex' }, repo)).toStrictEqual({ servers: [] });
  });

  it('keeps the allowed tools of a narrowed Codex server in the prompt when the fresh list fails, with no overrides, and says why', async () => {
    const { rt, project, repo, lister, answers, maya } = await runsSetup();
    answers.codex = [on('srv'), on('other')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    assign(rt, project.id, 'codex', 'srv', maya, 'Use srv.');
    policy(rt, 'codex', 'srv', null, TOOLS, 'choose', ['peek', 't1']);

    lister.mockResolvedValueOnce(listing('codex', [], 'codex mcp list --json timed out'));
    // No `run`: neither servers switched off nor enabled tools, since Codex could not say what it has.
    expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({ servers: [{ name: 'srv', instruction: 'Use srv.', tools: ['peek', 't1'] }], nativeToolsUncertain: true });
    expect(skippedEvents(rt)).toEqual([{ projectId: project.id, payload: { agentId: maya.id, reason: 'codex mcp list --json timed out' } }]);
  });

  it('leaves a narrowed Codex server the fresh list no longer has out of the run and out of its enabled tools', async () => {
    const { rt, project, repo, answers, maya } = await runsSetup();
    answers.codex = [on('srv'), on('kept'), on('other')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    assign(rt, project.id, 'codex', 'srv', maya, 'Use srv.');
    assign(rt, project.id, 'codex', 'kept', maya, 'Use kept.');
    policy(rt, 'codex', 'srv', null, TOOLS, 'choose', ['peek']);
    policy(rt, 'codex', 'kept', null, TOOLS, 'choose', ['poke']);

    // Since the Refresh the person removed srv from Codex: the stored list still has it.
    answers.codex = [on('kept'), on('other')];
    expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({
      servers: [{ name: 'kept', instruction: 'Use kept.', tools: ['poke'] }],
      run: { disable: ['other'], enabledTools: { kept: ['poke'] } },
    });
  });

  it('a policy of all tools, or none at all, keeps the runs as they were', async () => {
    const { rt, project, repo, answers, home, maya, leo, ada } = await runsSetup();
    answers['claude-code'] = [server('user-one'), server('local-one')];
    answers.codex = [on('srv'), on('other')];
    answers.antigravity = [on('alpha'), on('beta')];
    for (const provider of ['claude-code', 'codex', 'antigravity'] as const) await rt.mcp.refresh(project.id, provider, 'test');
    assign(rt, project.id, 'claude-code', 'user-one', leo, 'Look.');
    assign(rt, project.id, 'claude-code', 'local-one', leo, 'Read.');
    assign(rt, project.id, 'codex', 'srv', maya, 'Look.');
    assign(rt, project.id, 'antigravity', 'alpha', ada, 'Look.');
    assign(rt, project.id, 'antigravity', 'beta', ada, 'Read.');
    // Listed and left at "All tools"; local-one, other and alpha have no policy at all.
    policy(rt, 'claude-code', 'user-one', null, TOOLS, 'all');
    policy(rt, 'codex', 'srv', null, TOOLS, 'all');
    policy(rt, 'antigravity', 'beta', null, TOOLS, 'all');
    // A narrowed policy of another CLI's server with the same name is not theirs.
    policy(rt, 'codex', 'user-one', null, TOOLS, 'choose', []);
    policy(rt, 'antigravity', 'srv', null, TOOLS, 'choose', []);
    policy(rt, 'claude-code', 'alpha', null, TOOLS, 'choose', []);

    expect(await rt.mcp.forRun(project.id, leo, repo)).toStrictEqual({
      servers: [{ name: 'user-one', instruction: 'Look.' }, { name: 'local-one', instruction: 'Read.' }],
      run: { claude: { definitions: { 'user-one': { command: 'u' }, 'local-one': { command: 'l' } }, model: null }, allow: ['user-one', 'local-one'] },
    });
    expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({ servers: [{ name: 'srv', instruction: 'Look.' }], run: { disable: ['other'] } });
    // A whole server whose name holds '/' is allowed under the name Claude Code gives it, never read as one of its tools.
    const claudeJson = join(home, '.claude.json');
    writeJson(claudeJson, { mcpServers: { 'user-one': { command: 'u' }, 'x/y': { command: 'x' } }, projects: {} });
    answers['claude-code'] = [server('user-one'), server('x/y')];
    await rt.mcp.refresh(project.id, 'claude-code', 'test');
    assign(rt, project.id, 'claude-code', 'x/y', leo, 'Odd.');
    const odd = await rt.mcp.forRun(project.id, leo, repo);
    expect(odd.run?.allow).toEqual(['user-one', 'x_y']);
    const argv = adapters['claude-code'].taskArgs('x', { cwd: repo, mode: 'workspace_write', mcp: { configFile: '/f', allow: odd.run!.allow! } });
    expect(argv.slice(argv.indexOf('--allowedTools'), argv.indexOf('--allowedTools') + 3)).toEqual(['--allowedTools', 'mcp__user-one', 'mcp__x_y']);
    // Antigravity reports only assignments allowed by the grants, without loading external definitions.
    expect(await rt.mcp.forRun(project.id, ada, repo)).toStrictEqual({
      servers: [], run: { unavailableAntigravityServers: ['alpha', 'beta'] },
    });
  });

  const droppedEvents = (rt: Runtime) => rt.events.readAfter({ after: 0, limit: 10_000 }).filter((e) => e.type === 'mcp.overrides_dropped').map((e) => ({ projectId: e.projectId, payload: e.payload }));

  // codex 0.155.0 (2026-10-19): `-c mcp_servers.<name>.enabled=false` for a server a Codex plugin brings (it is not in
  // config.toml) leaves a table with no transport, and Codex refuses to start ("invalid transport in `mcp_servers.Adobe`").
  it('a Codex run leaves a server Codex takes no override for out of its overrides, when no plugin file says where it comes from', async () => {
    const { rt, project, repo, lister, answers, backend, maya } = await runsSetup();
    const fromPlugins = ['Adobe', 'cua_repl'];
    lister.mockImplementation(async (adapter, _cwd, options) => {
      const broken = fromPlugins.find((name) => (options?.overrides ?? []).some((arg) => arg.startsWith(`mcp_servers.${name}.`)));
      if (broken) return listing(adapter.id, [], `codex mcp list --json exited with 1: in \`mcp_servers.${broken}\``);
      return listing(adapter.id, answers[adapter.id] ?? []);
    });
    answers.codex = [on('freshdesk'), on('Adobe', 'needs_sign_in'), on('cua_repl'), on('ae-mcp'), on('srv')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    assign(rt, project.id, 'codex', 'srv', maya, 'Use srv.');
    assign(rt, project.id, 'codex', 'cua_repl', maya, 'Use cua_repl.');
    policy(rt, 'codex', 'srv', null, TOOLS, 'choose', ['peek']);
    policy(rt, 'codex', 'cua_repl', null, TOOLS, 'choose', ['peek']);

    // Adobe is not switched off, and cua_repl keeps all of its tools; the prompt still names the allowed ones.
    lister.mockClear();
    const run = { disable: ['freshdesk', 'ae-mcp'], enabledTools: { srv: ['peek'] } };
    expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({
      servers: [{ name: 'srv', instruction: 'Use srv.', tools: ['peek'] }, { name: 'cua_repl', instruction: 'Use cua_repl.', tools: ['peek'] }],
      run,
      nativeToolsUncertain: true,
    });
    // All at once, then each on its own, then the ones it took together, as the run gets them.
    expect(lister.mock.calls).toHaveLength(2 + 5 + 1);
    expect(lister.mock.calls.at(-1)).toEqual([adapters.codex, repo, { overrides: codexMcpArgs(run) }]);
    expect(droppedEvents(rt)).toEqual([{ projectId: project.id, payload: { agentId: maya.id, servers: ['Adobe', 'cua_repl'] } }]);
    const call = await reply(rt, backend, project.id, { agentId: maya.id });
    expect(call.mcp).toEqual(run);
    expect(call.prompt).toContain('>>>END INSTRUCTION FOR cua_repl (you may call only these tools of cua_repl: peek)');

    // Without a plugin's server, one check of all the overrides, in the run's directory and as the run gets them, is enough.
    answers.codex = [on('freshdesk'), on('srv')];
    lister.mockClear();
    expect((await rt.mcp.forRun(project.id, maya, repo)).run).toEqual({ disable: ['freshdesk'], enabledTools: { srv: ['peek'] } });
    expect(lister.mock.calls).toEqual([
      [adapters.codex, repo],
      [adapters.codex, repo, { overrides: ['-c', 'mcp_servers.freshdesk.enabled=false', '-c', 'mcp_servers.srv.enabled_tools=["peek"]'] }],
    ]);
    expect(droppedEvents(rt)).toHaveLength(2);
  });

  /**
   * `codex mcp list` with overrides, as codex 0.155.0 answers (2026-10-19): an `mcp_servers.<name>` override of a
   * plugin's server stops it, `plugins.<id>.enabled=false` drops the plugin's servers from the list, and
   * `mcp_servers.<name>.enabled=false` or `plugins.<id>.mcp_servers.<name>.enabled=false` lists that server as off.
   */
  const codexWith = (answers: Partial<Record<ProviderId, McpServerInfo[]>>, plugins: Record<string, string[]>): typeof listMcp => async (adapter, _cwd, options) => {
    const args = (options?.overrides ?? []).filter((arg) => arg !== '-c');
    const broken = Object.values(plugins).flat().find((name) => args.some((arg) => arg.startsWith(`mcp_servers.${name}.`)));
    if (broken) return listing(adapter.id, [], `codex mcp list --json exited with 1: in \`mcp_servers.${broken}\``);
    const gone = new Set(Object.keys(plugins).filter((id) => args.includes(`plugins.${id}.enabled=false`)).flatMap((id) => plugins[id]!));
    const off = (name: string) => args.includes(`mcp_servers.${name}.enabled=false`) || Object.keys(plugins).some((id) => args.includes(`plugins.${id}.mcp_servers.${name}.enabled=false`));
    return listing(adapter.id, (answers[adapter.id] ?? []).filter((s) => !gone.has(s.name)).map((s) => (off(s.name) ? { ...s, status: 'off' as const } : s)));
  };
  const PLUGINS = { 'adobe@official': ['Adobe'], 'cua@bundled': ['cua_repl'], 'duo@market': ['alpha', 'beta', 'gamma.v2'], 'tool@market.place': ['dotted'] };

  it('a Codex run switches off the plugins of the servers its agent was not given, and only the other servers of a plugin it uses', async () => {
    const { rt, project, repo, lister, answers, backend, home, maya } = await runsSetup();
    mkdirSync(join(home, '.codex'), { recursive: true });
    codexPlugins(home, PLUGINS);
    lister.mockImplementation(codexWith(answers, PLUGINS));
    answers.codex = [on('freshdesk'), on('Adobe', 'needs_sign_in'), on('cua_repl'), on('alpha'), on('beta'), on('gamma.v2'), on('dotted'), on('code-review', 'off'), on('srv'), on('ae-mcp')];
    await rt.mcp.refresh(project.id, 'codex', 'test');
    const srv = assign(rt, project.id, 'codex', 'srv', maya, 'Use srv.');
    const alpha = assign(rt, project.id, 'codex', 'alpha', maya, 'Use alpha.');
    policy(rt, 'codex', 'srv', null, TOOLS, 'choose', ['peek']);

    // Adobe's and cua's plugins go off whole; duo brings alpha, so it stays on and only beta goes off inside it.
    // gamma.v2 (not a bare key) and dotted (its plugin id has a dot) cannot be named, so they stay on.
    lister.mockClear();
    const run = {
      disable: ['freshdesk', 'ae-mcp'],
      enabledTools: { srv: ['peek'] },
      disablePlugins: ['adobe@official', 'cua@bundled'],
      disablePluginServers: { 'duo@market': ['beta'] },
    };
    expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({
      servers: [{ name: 'srv', instruction: 'Use srv.', tools: ['peek'] }, { name: 'alpha', instruction: 'Use alpha.' }],
      run,
      nativeToolsUncertain: true,
    });
    // One check of the very overrides the run gets, in its directory.
    expect(lister.mock.calls).toEqual([[adapters.codex, repo], [adapters.codex, repo, { overrides: codexMcpArgs(run) }]]);
    expect(codexMcpArgs(run)).toEqual(expect.arrayContaining(['-c', 'plugins.adobe@official.enabled=false', '-c', 'plugins.cua@bundled.enabled=false', '-c', 'plugins.duo@market.mcp_servers.beta.enabled=false']));
    expect(droppedEvents(rt)).toEqual([{ projectId: project.id, payload: { agentId: maya.id, servers: ['gamma.v2', 'dotted'] } }]);
    const call = await reply(rt, backend, project.id, { agentId: maya.id });
    expect(call.mcp).toEqual(run);
    expect(call.prompt).toContain('>>>END INSTRUCTION FOR alpha');

    // A policy on a plugin's server cannot narrow it: it keeps all of its tools, and the log says so.
    policy(rt, 'codex', 'alpha', null, TOOLS, 'choose', ['peek']);
    expect((await rt.mcp.forRun(project.id, maya, repo)).run).toStrictEqual(run);
    expect(droppedEvents(rt).at(-1)!.payload).toEqual({ agentId: maya.id, servers: ['alpha', 'gamma.v2', 'dotted'] });

    // With nothing assigned, every plugin that can be named goes off whole.
    rt.mcp.removeAssignment(srv.id, 'test');
    rt.mcp.removeAssignment(alpha.id, 'test');
    expect((await rt.mcp.forRun(project.id, maya, repo)).run).toStrictEqual({
      disable: ['freshdesk', 'srv', 'ae-mcp'],
      disablePlugins: ['adobe@official', 'cua@bundled', 'duo@market'],
    });
    expect(droppedEvents(rt).at(-1)!.payload).toEqual({ agentId: maya.id, servers: ['dotted'] });
  });

  it('a Codex run names a plugin server that stays on after the check, and runs without overrides Codex will not start with together', async () => {
    const { rt, project, repo, lister, answers, home, maya } = await runsSetup();
    mkdirSync(join(home, '.codex'), { recursive: true });
    codexPlugins(home, PLUGINS);
    const codex = codexWith(answers, PLUGINS);
    answers.codex = [on('freshdesk'), on('Adobe', 'needs_sign_in'), on('cua_repl')];
    await rt.mcp.refresh(project.id, 'codex', 'test');

    // Codex will not start with cua's override, and still lists Adobe with its plugin off (config.toml defines it too).
    lister.mockImplementation(async (adapter, cwd, options) => {
      if (options?.overrides?.includes('plugins.cua@bundled.enabled=false')) return listing(adapter.id, [], 'codex mcp list --json exited with 1');
      const listed = await codex(adapter, cwd, options);
      return options?.overrides ? { ...listed, servers: [...listed.servers, ...(answers.codex ?? []).filter((s) => s.name === 'Adobe')] } : listed;
    });
    lister.mockClear();
    const run = { disable: ['freshdesk'], disablePlugins: ['adobe@official'] };
    expect((await rt.mcp.forRun(project.id, maya, repo)).run).toStrictEqual(run);
    expect(lister.mock.calls.at(-1)).toEqual([adapters.codex, repo, { overrides: codexMcpArgs(run) }]);
    expect(droppedEvents(rt)).toEqual([{ projectId: project.id, payload: { agentId: maya.id, servers: ['Adobe', 'cua_repl'] } }]);

    // Each override starts on its own, but not all together: the run gets none, and every server stays on.
    lister.mockImplementation(async (adapter, cwd, options) => {
      const args = options?.overrides ?? [];
      if (args.includes('mcp_servers.freshdesk.enabled=false') && args.some((arg) => arg.startsWith('plugins.'))) return listing(adapter.id, [], 'codex mcp list --json exited with 1');
      return codex(adapter, cwd, options);
    });
    expect((await rt.mcp.forRun(project.id, maya, repo)).run).toStrictEqual({ disable: [] });
    expect(droppedEvents(rt).at(-1)!.payload).toEqual({ agentId: maya.id, servers: ['freshdesk', 'Adobe', 'cua_repl'] });
  });

  describe('the built-in Context7', () => {
    /** The key a test stores: easy to find wherever it should not be. */
    const KEY = 'ctx7sk-SENTINEL-runs-0b7e4d2a-do-not-leak';
    const LINE = `- context7: ${CONTEXT7_PROMPT_LINE}`;
    const BUILTIN = { name: 'context7', instruction: CONTEXT7_PROMPT_LINE, builtin: true };
    const claudeContext7 = (key?: string) => ({ type: 'http', url: CONTEXT7_URL, ...(key ? { headers: { Authorization: `Bearer ${key}` } } : {}) });
    const codexDefine = (withKey: boolean) => ({ context7: { url: CONTEXT7_URL, ...(withKey ? { bearerTokenEnvVar: 'ORQESTRIA_CONTEXT7_KEY' } : {}) } });

    /** A test runtime starts with Context7 off (C2): these tests switch it on, with a key unless they say otherwise. */
    async function context7Setup(options: { key?: boolean } = {}) {
      const world = await runsSetup();
      world.rt.context7.update({ enabled: true, ...(options.key === false ? {} : { apiKey: KEY }) }, 'test');
      return world;
    }

    /** A call as text without the place the key may be: the Claude definitions (for the 0600 run file), or Codex's environment. */
    function withoutKeyPlace(call: ExecutionRequest): string {
      const mcp = call.mcp ? { ...call.mcp, env: undefined, claude: call.mcp.claude ? { ...call.mcp.claude, definitions: undefined } : undefined } : undefined;
      return JSON.stringify({ ...call, mcp });
    }

    /** Antigravity has the person's own context7, on, and Orqestria has written the grants: the setup is ready. */
    async function agyReady(rt: Runtime, answers: Partial<Record<ProviderId, McpServerInfo[]>>) {
      answers.antigravity = [...(answers.antigravity ?? []).filter((s) => s.name !== 'context7'), on('context7')];
      expect(await rt.context7.syncAntigravity('test')).toEqual({ state: 'ready' });
    }

    it('is off in a test runtime and on by default for the person', async () => {
      const { rt, project, repo, leo } = await runsSetup();
      expect(SETTING_DEFAULTS['context7.enabled']).toBe(true);
      expect(rt.context7.view().enabled).toBe(false);
      expect(await rt.mcp.forRun(project.id, leo, repo)).toStrictEqual({ servers: [] });
      expect(await rt.mcp.forCortex(project.id, 'claude-code', repo)).toStrictEqual({ servers: [] });
    });

    it('every Claude run gets Context7, a run with no assignment included, and the key only in the definitions', async () => {
      const { rt, project, answers, backend, home, maya, leo } = await context7Setup();
      writeJson(join(home, '.claude', 'settings.json'), { model: 'claude-opus-x' });
      const pat = rt.agents.create({ name: 'Pat', role: 'Tester', provider: 'claude-code' }, 'test');
      answers['claude-code'] = [server('user-one')];
      await rt.mcp.refresh(project.id, 'claude-code', 'test');
      assign(rt, project.id, 'claude-code', 'user-one', leo, 'Look things up.');

      // Leo leads, then reviews (always read-only).
      await runItem(rt, project.id, leo, maya);
      await runItem(rt, project.id, maya, leo);
      const leos = callsOf(backend, 'Leo');
      // Writing and read-only steps alike.
      expect(new Set(leos.map((c) => toolMode(c)))).toEqual(new Set(['workspace_write', 'read_only']));
      for (const call of leos) {
        expect(call.mcp).toStrictEqual({
          claude: { definitions: { 'user-one': { command: 'u' }, context7: claudeContext7(KEY) }, model: 'claude-opus-x' },
          allow: ['user-one', 'context7'],
        });
        expect(call.prompt).toContain('- user-one: <<<INSTRUCTION FOR user-one (from the person)\nLook things up.\n>>>END INSTRUCTION FOR user-one');
        expect(call.prompt).toContain(LINE);
        expect(call.prompt).not.toContain('INSTRUCTION FOR context7');
        expect(withoutKeyPlace(call)).not.toContain(KEY);
      }

      // An agent given nothing gets Context7 alone, and with it a run file instead of --safe-mode.
      await runItem(rt, project.id, pat, maya);
      for (const call of callsOf(backend, 'Pat')) {
        expect(call.mcp).toStrictEqual({ claude: { definitions: { context7: claudeContext7(KEY) }, model: 'claude-opus-x' }, allow: ['context7'] });
        expect(call.prompt).toContain(`MCP servers you may use in this run:\n${LINE}`);
        expect(call.prompt).not.toContain(INTRO);
        const argv = argvOf(call);
        expect(argv).not.toContain('--safe-mode');
        expect(argv).toEqual(expect.arrayContaining(['--strict-mcp-config', '--mcp-config', '/run-mcp/x.json']));
        expect(argv.join(' ')).not.toContain(KEY);
        expect(withoutKeyPlace(call)).not.toContain(KEY);
      }
      // An Agent Hub reply of a team agent too.
      const hub = await reply(rt, backend, project.id, { agentId: pat.id });
      expect(hub.mcp).toMatchObject({ allow: ['context7'] });
      expect(hub.prompt).toContain(LINE);
      expect(hub.prompt).toContain(READ_ONLY_RULE);
      expect(stored(rt)).not.toContain(KEY);

      // Without a key the definition carries no header.
      rt.context7.update({ apiKey: null }, 'test');
      expect((await rt.mcp.forRun(project.id, pat, project.repoPath)).run).toStrictEqual({ claude: { definitions: { context7: claudeContext7() }, model: 'claude-opus-x' }, allow: ['context7'] });
    });

    it("a Codex run defines Context7 per run, keeps the person's own one, and gets none when theirs is off or the list fails", async () => {
      const { rt, project, repo, lister, answers, backend, maya, leo } = await context7Setup();
      answers.codex = [on('freshdesk'), on('other')];
      await rt.mcp.refresh(project.id, 'codex', 'test');
      assign(rt, project.id, 'codex', 'freshdesk', maya, 'Read tickets only.');

      await runItem(rt, project.id, maya, leo);
      for (const call of callsOf(backend, 'Maya')) {
        // The key goes to the process environment only; the run names its variable.
        expect(call.mcp).toStrictEqual({ disable: ['other'], define: codexDefine(true), env: { ORQESTRIA_CONTEXT7_KEY: KEY } });
        expect(call.prompt).toContain('- freshdesk: <<<INSTRUCTION FOR freshdesk (from the person)\nRead tickets only.\n>>>END INSTRUCTION FOR freshdesk');
        expect(call.prompt).toContain(LINE);
        const argv = argvOf(call);
        expect(argv).toEqual(expect.arrayContaining(['-c', `mcp_servers.context7.url="${CONTEXT7_URL}"`, '-c', 'mcp_servers.context7.bearer_token_env_var="ORQESTRIA_CONTEXT7_KEY"']));
        // The model's shell sees the variable blank (Codex 0.155.0 would hand it the key: verified 2026-10-21).
        expect(argv).toEqual(expect.arrayContaining(['-c', 'shell_environment_policy.set.ORQESTRIA_CONTEXT7_KEY=""']));
        expect(argv.join(' ')).not.toContain(KEY);
        expect(withoutKeyPlace(call)).not.toContain(KEY);
      }
      expect(stored(rt)).not.toContain(KEY);
      // The definition is not one of the overrides Codex is asked about: it names no table Codex has.
      for (const [, , options] of lister.mock.calls) expect(options?.overrides?.join(' ') ?? '').not.toContain('context7');

      // Without a key: no token variable and no environment.
      rt.context7.update({ apiKey: null }, 'test');
      expect((await rt.mcp.forRun(project.id, maya, repo)).run).toStrictEqual({ disable: ['other'], define: codexDefine(false) });

      // The person's own context7, on: used as it is, never switched off, never overridden.
      rt.context7.update({ apiKey: KEY }, 'test');
      for (const status of ['on', 'on_signed_in'] as const) {
        answers.codex = [on('freshdesk'), on('other'), on('context7', status)];
        expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({ servers: [{ name: 'freshdesk', instruction: 'Read tickets only.' }, BUILTIN], run: { disable: ['other'] } });
      }
      // Theirs waits for a sign-in (C14b): Codex lists Context7's URL so only because the server offers OAuth, and its
      // tools work without one (Task 6). Kept on as it is, and no definition over it.
      answers.codex = [on('freshdesk'), on('other'), on('context7', 'needs_sign_in')];
      expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({ servers: [{ name: 'freshdesk', instruction: 'Read tickets only.' }, BUILTIN], run: { disable: ['other'] } });
      // Theirs loads with a flag Codex could not read (C14): handled as before Context7, switched off for an agent it
      // is not assigned to, and no Context7 in the run (no definition over it either).
      answers.codex = [on('freshdesk'), on('other'), on('context7', 'unknown')];
      expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({ servers: [{ name: 'freshdesk', instruction: 'Read tickets only.' }], run: { disable: ['other', 'context7'] } });
      // Theirs is switched off: no Context7 in this CLI's runs.
      answers.codex = [on('freshdesk'), on('other'), on('context7', 'off')];
      expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({ servers: [{ name: 'freshdesk', instruction: 'Read tickets only.' }], run: { disable: ['other'] } });

      // The list fails: no definition (the run has no overrides at all, as before).
      answers.codex = [on('freshdesk'), on('other')];
      lister.mockResolvedValueOnce(listing('codex', [], 'codex mcp list --json timed out'));
      expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({ servers: [{ name: 'freshdesk', instruction: 'Read tickets only.' }], nativeToolsUncertain: true });
      lister.mockRejectedValueOnce(new Error('spawn failed'));
      expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({ servers: [{ name: 'freshdesk', instruction: 'Read tickets only.' }], nativeToolsUncertain: true });
      // A list read in part could miss the person's own context7: no definition, the rest as before.
      lister.mockResolvedValueOnce({ ...listing('codex', [on('freshdesk'), on('other')], '1 lines could not be read'), skipped: 1 });
      expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({ servers: [{ name: 'freshdesk', instruction: 'Read tickets only.' }], run: { disable: ['other'] }, nativeToolsUncertain: true });
    });

    it('an Antigravity run names Context7 with its two tools only once it is ready', async () => {
      const { rt, project, repo, answers, backend, ada } = await context7Setup();
      // Pending: the setup has not run yet.
      expect(rt.context7.view().antigravity.state).toBe('pending');
      expect(await rt.mcp.forRun(project.id, ada, repo)).toStrictEqual({ servers: [] });

      await agyReady(rt, answers);
      expect(await rt.mcp.forRun(project.id, ada, repo)).toStrictEqual({ servers: [{ ...BUILTIN, tools: ['resolve-library-id', 'query-docs'] }], run: { antigravity: nativeAgy(undefined, true) } });
      const call = await reply(rt, backend, project.id, { agentId: ada.id });
      expect(call.mcp).toEqual({ antigravity: nativeAgy(undefined, true) });
      expect(call.prompt).toContain(`${LINE} (you may call only these tools of context7: resolve-library-id, query-docs)`);
      expect(call.prompt.trimEnd().endsWith(AGY_RULE)).toBe(true);
      // The key never reaches an Antigravity run: agy has it in its own config, or not at all.
      expect(JSON.stringify(call)).not.toContain(KEY);
      expect(stored(rt)).not.toContain(KEY);

      // The person's own context7 switched off in agy: no Context7.
      answers.antigravity = [on('context7', 'off')];
      expect(await rt.context7.syncAntigravity('test')).toEqual({ state: 'switched_off' });
      expect(await rt.mcp.forRun(project.id, ada, repo)).toStrictEqual({ servers: [] });
    });

    it('an Antigravity run goes by the grants as they are now, not by the ready the setup recorded', async () => {
      const { rt, project, repo, answers, backend, home, ada } = await context7Setup();
      await agyReady(rt, answers);
      const withTools = { servers: [{ ...BUILTIN, tools: ['resolve-library-id', 'query-docs'] }], run: { antigravity: nativeAgy(undefined, true) } };
      const settingsFile = join(home, '.gemini', 'antigravity-cli', 'settings.json');
      const sharedFile = join(home, '.gemini', 'config', 'config.json');
      const allow = (file: string, rules: string[]) => writeJson(file, file === sharedFile ? { userSettings: { globalPermissionGrants: { allow: rules } } } : { permissions: { allow: rules } });
      const none = { servers: [] };
      const check = async (expected: typeof withTools | typeof none) => {
        expect(rt.context7.view().antigravity.state).toBe('ready');
        expect(rt.mcp.context7On('antigravity')).toBe(expected !== none);
        expect(await rt.mcp.forRun(project.id, ada, repo)).toStrictEqual(expected);
        expect(await rt.mcp.forCortex(project.id, 'antigravity', repo)).toStrictEqual(expected);
      };
      await check(withTools);

      // The person took one of the two rules out by hand: agy would end the run at a call to that tool.
      allow(settingsFile, ['mcp(context7/resolve-library-id)']);
      await check(none);
      const hub = await reply(rt, backend, project.id, { agentId: ada.id });
      expect(hub.prompt).not.toContain(CONTEXT7_PROMPT_LINE);
      const cortex = await reply(rt, backend, project.id, { provider: 'antigravity' });
      expect(cortex.prompt).not.toContain(CONTEXT7_PROMPT_LINE);
      // Both gone, or the file is unreadable: none either.
      allow(settingsFile, []);
      await check(none);
      writeFileSync(settingsFile, '{ not json');
      await check(none);

      // The two rules in either file, or the whole server granted, are enough.
      allow(settingsFile, []);
      allow(sharedFile, ['mcp(context7/query-docs)']);
      await check(none);
      allow(settingsFile, ['mcp(context7/resolve-library-id)']);
      await check(withTools);
      allow(settingsFile, []);
      allow(sharedFile, ['mcp(context7/*)']);
      await check(withTools);
    });

    it('an agent with its own context7 assigned gets that one, with its instruction', async () => {
      const { rt, project, repo, answers, backend, home, maya, leo, ada } = await context7Setup();
      // Claude: the person's own context7, defined in their config.
      writeJson(join(home, '.claude.json'), { mcpServers: { context7: { type: 'http', url: 'https://mine.example.test/mcp' } } });
      answers['claude-code'] = [server('context7')];
      answers.codex = [on('context7'), on('other')];
      answers.antigravity = [on('context7')];
      for (const provider of ['claude-code', 'codex', 'antigravity'] as const) await rt.mcp.refresh(project.id, provider, 'test');
      writeJson(join(home, '.gemini', 'config', 'config.json'), { userSettings: { globalPermissionGrants: { allow: ['mcp(context7/*)'] } } });
      await agyReady(rt, answers);
      const mine = { name: 'context7', instruction: 'Use my own docs server.' };
      for (const agent of [leo, maya, ada]) assign(rt, project.id, agent.provider, 'context7', agent, mine.instruction);

      expect(await rt.mcp.forRun(project.id, leo, repo)).toStrictEqual({
        servers: [mine],
        run: { claude: { definitions: { context7: { type: 'http', url: 'https://mine.example.test/mcp' } }, model: null }, allow: ['context7'] },
      });
      expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({ servers: [mine], run: { disable: ['other'] } });
      const ownAgy = { serverUrl: 'https://mine.example.test/mcp', headers: {} };
      writeJson(join(home, '.gemini/config/mcp_config.json'), { mcpServers: { context7: ownAgy } });
      expect(await rt.mcp.forRun(project.id, ada, repo, { mode: 'workspace_write', owner: { type: 'work_item', workItemId: 'fixture' } })).toEqual({ servers: [mine], run: { antigravity: { servers: { context7: { definition: ownAgy, tools: 'all' } } } } });
      // If the selected native definition disappears, the available built-in remains usable.
      writeJson(join(home, '.gemini/config/mcp_config.json'), { mcpServers: {} });
      expect(await rt.mcp.forRun(project.id, ada, repo)).toStrictEqual({ servers: [{ ...BUILTIN, tools: ['resolve-library-id', 'query-docs'] }], run: { antigravity: nativeAgy(undefined, true) } });
      writeJson(join(home, '.gemini/antigravity-cli/settings.json'), { permissions: { deny: ['mcp(context7/query-docs)'] } });
      expect((await rt.mcp.forRun(project.id, ada, repo)).servers).toEqual([]);
      expect(await rt.mcp.forCortex(project.id, 'antigravity', repo)).toEqual({ servers: [] });

      const call = await reply(rt, backend, project.id, { agentId: leo.id });
      expect(call.prompt).toContain('- context7: <<<INSTRUCTION FOR context7 (from the person)\nUse my own docs server.\n>>>END INSTRUCTION FOR context7');
      expect(call.prompt).not.toContain(CONTEXT7_PROMPT_LINE);
      expect(call.prompt.match(/- context7:/g)).toHaveLength(1);
    });

    // Ruling C13: the built-in yields only to an own context7 this run can use.
    it('a stale or unusable own context7 assignment no longer keeps the built-in out', async () => {
      const { rt, project, repo, lister, answers, backend, home, maya, leo } = await context7Setup();
      writeJson(join(home, '.claude.json'), { mcpServers: { context7: { type: 'http', url: 'https://mine.example.test/mcp' } } });
      answers['claude-code'] = [server('context7')];
      answers.codex = [on('context7'), on('other')];
      for (const provider of ['claude-code', 'codex'] as const) await rt.mcp.refresh(project.id, provider, 'test');
      for (const agent of [leo, maya]) assign(rt, project.id, agent.provider, 'context7', agent, 'Use my own docs server.');

      // Claude: the person removed their context7 from the config, so the assignment has no definition to load.
      writeJson(join(home, '.claude.json'), { mcpServers: {} });
      expect(await rt.mcp.forRun(project.id, leo, repo)).toStrictEqual({
        servers: [BUILTIN],
        run: { claude: { definitions: { context7: claudeContext7(KEY) }, model: null }, allow: ['context7'] },
      });
      const hub = await reply(rt, backend, project.id, { agentId: leo.id });
      expect(hub.prompt).toContain(LINE);
      expect(hub.prompt).not.toContain('Use my own docs server.');

      // Codex: theirs is gone from the fresh list, so the run defines the built-in.
      answers.codex = [on('other')];
      expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({ servers: [BUILTIN], run: { disable: ['other'], define: codexDefine(true), env: { ORQESTRIA_CONTEXT7_KEY: KEY } } });
      // Theirs waits for a sign-in, so the assignment cannot be used; the built-in can, through theirs as it is (C14b).
      answers.codex = [on('context7', 'needs_sign_in'), on('other')];
      expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({ servers: [BUILTIN], run: { disable: ['other'] } });
      // Theirs is listed but cannot be used (C14): as before Context7, and no built-in either.
      answers.codex = [on('context7', 'unknown'), on('other')];
      expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({ servers: [], run: { disable: ['context7', 'other'] } });
      answers.codex = [on('context7', 'off'), on('other')];
      expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({ servers: [], run: { disable: ['other'] } });
      // Theirs is back on: the assignment, with its instruction, and nothing of the built-in.
      answers.codex = [on('context7'), on('other')];
      expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({ servers: [{ name: 'context7', instruction: 'Use my own docs server.' }], run: { disable: ['other'] } });
      expect(lister).toHaveBeenCalled();
    });

    it('work-item steps that Cortex leads or reviews get Context7 too, with no server switched off', async () => {
      const { rt, project, answers, backend, home, leo } = await context7Setup();
      writeJson(join(home, '.claude', 'settings.json'), { model: 'claude-opus-x' });
      answers.codex = [on('freshdesk'), on('other')];
      const cortex = rt.agents.cortex();
      const on7 = (provider: ProviderId, model: string) => ({ models: { [cortex.id]: { provider, model, effort: null } } });

      // Cortex leads on Codex: its definition only, every server of the person's left on.
      await runItem(rt, project.id, cortex, leo, on7('codex', 'gpt-6-sol'));
      for (const call of callsOf(backend, 'Cortex')) {
        expect(call.agent.provider).toBe('codex');
        expect(call.mcp).toStrictEqual({ define: codexDefine(true), env: { ORQESTRIA_CONTEXT7_KEY: KEY } });
        expect(call.prompt).toContain(`MCP servers you may use in this run:\n${LINE}`);
        expect(withoutKeyPlace(call)).not.toContain(KEY);
      }

      // Cortex reviews on Claude Code: a run file with Context7 alone, read-only.
      backend.calls.length = 0;
      await runItem(rt, project.id, leo, cortex, on7('claude-code', 'sonnet'));
      const reviews = callsOf(backend, 'Cortex');
      expect(reviews.map((c) => c.role)).toContain('reviewer');
      for (const call of reviews) {
        expect(call.mcp).toStrictEqual({ claude: { definitions: { context7: claudeContext7(KEY) }, model: 'claude-opus-x' }, allow: ['context7'] });
        expect(call.prompt).toContain(LINE);
        expect(argvOf(call)).not.toContain('--safe-mode');
      }

      // Cortex leads on Antigravity once the setup is ready: the line with its tools, and no rule against other servers (C12).
      await agyReady(rt, answers);
      backend.calls.length = 0;
      await runItem(rt, project.id, cortex, leo, on7('antigravity', 'gemini-3.8-flash-low'));
      for (const call of callsOf(backend, 'Cortex')) {
        expect(call.mcp).toEqual({ antigravity: nativeAgy(undefined, true) });
        expect(call.prompt).toContain(`${LINE} (you may call only these tools of context7: resolve-library-id, query-docs)`);
        expect(call.prompt).not.toContain(AGY_RULE);
      }
      expect(stored(rt)).not.toContain(KEY);

      // Off for Codex: a Cortex step is exactly as before.
      rt.context7.update({ providers: { codex: false } }, 'test');
      backend.calls.length = 0;
      await runItem(rt, project.id, cortex, leo, on7('codex', 'gpt-6-sol'));
      for (const call of callsOf(backend, 'Cortex')) {
        expect(call).not.toHaveProperty('mcp');
        expect(call.prompt).not.toContain('MCP servers you may use');
      }
    });

    it('nothing when the switch is off or the CLI is unticked', async () => {
      const { rt, project, repo, answers, maya, leo, ada } = await context7Setup();
      answers.codex = [on('other')];
      await agyReady(rt, answers);
      const nothing = async () => {
        expect(await rt.mcp.forRun(project.id, leo, repo)).toStrictEqual({ servers: [] });
        expect(await rt.mcp.forRun(project.id, maya, repo)).toStrictEqual({ servers: [], run: { disable: ['other'] } });
        expect(await rt.mcp.forRun(project.id, ada, repo)).toStrictEqual({ servers: [] });
        for (const provider of ['claude-code', 'codex', 'antigravity'] as const) expect(await rt.mcp.forCortex(project.id, provider, repo)).toStrictEqual({ servers: [] });
      };
      // On, as a check that the setup gives it.
      expect((await rt.mcp.forRun(project.id, leo, repo)).servers).toStrictEqual([BUILTIN]);

      rt.context7.update({ enabled: false }, 'test');
      await nothing();
      rt.context7.update({ enabled: true, providers: { 'claude-code': false, codex: false, antigravity: false } }, 'test');
      await nothing();
      // One CLI ticked: only that one.
      rt.context7.update({ providers: { codex: true } }, 'test');
      expect(await rt.mcp.forRun(project.id, leo, repo)).toStrictEqual({ servers: [] });
      expect((await rt.mcp.forRun(project.id, maya, repo)).run).toStrictEqual({ disable: ['other'], define: codexDefine(true), env: { ORQESTRIA_CONTEXT7_KEY: KEY } });
    });

    it('Cortex gets Context7 too, with no server switched off', async () => {
      const { rt, project, repo, lister, answers, backend, home } = await context7Setup();
      writeJson(join(home, '.claude', 'settings.json'), { model: 'claude-opus-x' });
      answers.codex = [on('freshdesk'), on('other')];

      // Codex: one fresh list in the run's directory, and a definition; every server of the person's stays as it is.
      lister.mockClear();
      const codex = await reply(rt, backend, project.id, { provider: 'codex' });
      expect(codex.agent).toMatchObject({ id: 'cortex', provider: 'codex' });
      expect(codex.mcp).toStrictEqual({ define: codexDefine(true), env: { ORQESTRIA_CONTEXT7_KEY: KEY } });
      expect(lister.mock.calls).toEqual([[adapters.codex, repo]]);
      expect(codex.prompt).toContain(`MCP servers you may use in this run:\n${LINE}`);
      expect(argvOf(codex).filter((arg) => /^(mcp_servers|plugins)\./.test(arg) && arg.endsWith('.enabled=false'))).toEqual([]);
      expect(withoutKeyPlace(codex)).not.toContain(KEY);

      // The person's own context7 on Codex: used as it is, nothing to change in the run; also while it waits for a
      // sign-in it does not need (C14b).
      for (const status of ['on', 'needs_sign_in'] as const) {
        answers.codex = [on('freshdesk'), on('context7', status)];
        const theirs = await reply(rt, backend, project.id, { provider: 'codex' });
        expect(theirs).not.toHaveProperty('mcp');
        expect(theirs.prompt).toContain(LINE);
      }
      // Switched off there, with a flag Codex could not read, or a list that fails: Cortex replies exactly as before.
      answers.codex = [on('context7', 'off')];
      const off = await reply(rt, backend, project.id, { provider: 'codex' });
      answers.codex = [on('context7', 'unknown')];
      const unknown = await reply(rt, backend, project.id, { provider: 'codex' });
      lister.mockResolvedValueOnce(listing('codex', [], 'codex mcp list --json timed out'));
      const failed = await reply(rt, backend, project.id, { provider: 'codex' });
      for (const call of [off, unknown, failed]) {
        expect(call).not.toHaveProperty('mcp');
        expect(call.prompt).not.toContain('MCP servers you may use');
      }

      // Claude Code: the run file with Context7 alone.
      const claude = await reply(rt, backend, project.id, { provider: 'claude-code' });
      expect(claude.mcp).toStrictEqual({ claude: { definitions: { context7: claudeContext7(KEY) }, model: 'claude-opus-x' }, allow: ['context7'] });
      expect(claude.prompt).toContain(LINE);
      expect(claude.prompt).toContain(READ_ONLY_RULE);
      expect(argvOf(claude)).not.toContain('--safe-mode');
      expect(withoutKeyPlace(claude)).not.toContain(KEY);

      // Antigravity: as before until the setup is ready, then the line with its two tools. Cortex keeps everything its
      // CLI loads (C12), so it is not told to call nothing else.
      const pending = await reply(rt, backend, project.id, { provider: 'antigravity' });
      expect(pending).not.toHaveProperty('mcp');
      expect(pending.prompt).not.toContain(AGY_RULE);
      await agyReady(rt, answers);
      const agy = await reply(rt, backend, project.id, { provider: 'antigravity' });
      expect(agy.mcp).toEqual({ antigravity: nativeAgy(undefined, true) });
      expect(agy.prompt.trimEnd().endsWith(`${LINE} (you may call only these tools of context7: resolve-library-id, query-docs)`)).toBe(true);
      expect(agy.prompt).not.toContain(AGY_RULE);
      expect(JSON.stringify(agy)).not.toContain(KEY);
      expect(stored(rt)).not.toContain(KEY);
    });
  });

  describe('the built-in image tool', () => {
    const IMAGES_URL = 'http://127.0.0.1:4317/api/mcp/images';
    const DEFINE = { url: IMAGES_URL, bearerTokenEnvVar: 'ORQESTRIA_IMAGES_TOKEN', toolTimeoutSec: 660 };
    /** A Codex step that writes may call save_image without the approval its policy ("never") cannot give. */
    const WRITE_DEFINE = { ...DEFINE, approveTools: ['save_image'] };
    const TOKEN = /^[\w-]{43}$/;
    /** A run's own folder, in the runtime's home (ImageService.runAccess). */
    const RUN_FOLDER = /\/home\/images\/runs\/[\w-]+$/;
    // Owner 2026-12-18: the tool was offered and the designer made no image; the line asks for a designer's decision, not for a wish.
    const READ_LINE = 'When the result is something people look at, decide as its designer what imagery it needs to feel made for this project (a key visual, illustrations, empty-state art, backgrounds, icons). Give every image a job where it appears, plan the set in one style, palette and light, and make each with generate_image (about 30 seconds an image); an image without a job is decoration, so leave it out, and say in a line when the result needs none. A concept image or a sample of a look is made the same way. Every image you make is shown to the person beside this work by itself: describe what you made, do not paste it. If an image is refused, you may rephrase a genuine request once; then say what happened.';
    const WRITE_LINE = `${READ_LINE} To use an image in the project, save it with save_image to a path inside your working folder.`;
    const CHATGPT: ProbeResult['auth'] = { state: 'logged_in', method: 'ChatGPT', source: 'test' };

    /** The token a call carries: Claude's as the bearer header in its run file, Codex's in its environment. */
    function tokenOf(call: ExecutionRequest): string | undefined {
      const claude = call.mcp?.claude?.definitions.orqestria_images as { headers: { Authorization: string } } | undefined;
      return claude ? claude.headers.Authorization.replace(/^Bearer /, '') : call.mcp?.env?.ORQESTRIA_IMAGES_TOKEN;
    }

    /**
     * Codex signed in with ChatGPT (`auth.codex` changes that for the next probe) and the server listening on 4317,
     * unless `listen` is false. `seen` has each call with what its token stood for while the call ran;
     * `hooks.script` answers the calls (the cooperative script by default).
     */
    async function imagesSetup(options: { listen?: boolean } = {}) {
      const auth = { codex: CHATGPT };
      const hooks: { script: ScriptFn } = { script: cooperative };
      const seen: Array<{ call: ExecutionRequest; token: string | undefined; ctx: ImageRunContext | null }> = [];
      let rt: Runtime | undefined;
      const backend = new ScriptedBackend({
        script: async (req) => {
          const token = tokenOf(req);
          seen.push({ call: req, token, ctx: token ? rt!.images.contextFor(token) : null });
          return hooks.script(req);
        },
      });
      const probe: Probe = async (adapter, cwd) => {
        const result = await fakeProbe!(adapter, cwd);
        return adapter.id === 'codex' ? { ...result, auth: auth.codex } : result;
      };
      // agy as a fake: `agy mcp add` and `remove` change what it lists and its config (the Images setup in Antigravity).
      const listed: { answers?: Partial<Record<ProviderId, McpServerInfo[]>>; home?: string } = {};
      const runner: CliRunner = async (_binary, args) => {
        const answers = listed.answers!;
        if (args[1] === 'add') answers.antigravity = [...(answers.antigravity ?? []), on(args[args.indexOf('--') - 1]!)];
        if (args[1] === 'remove') answers.antigravity = (answers.antigravity ?? []).filter((s) => s.name !== args.at(-1));
        agyConfigAfter(listed.home!, args);
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      };
      const world = await setup({ backend, probe, runner });
      listed.answers = world.answers;
      listed.home = world.home;
      rt = world.rt;
      await rt.providers.get();
      if (options.listen !== false) rt.images.listening(4317);
      return { ...world, backend, auth, hooks, seen, ...team(world.rt) };
    }

    it('gives Claude and Codex steps the image server with a token of their own', async () => {
      const { rt, project, backend, maya, leo } = await imagesSetup();
      await runItem(rt, project.id, leo, maya);

      const leos = callsOf(backend, 'Leo');
      for (const call of leos) {
        expect(call.mcp?.claude?.definitions.orqestria_images).toEqual({ type: 'http', url: IMAGES_URL, headers: { Authorization: expect.stringMatching(/^Bearer [\w-]{43}$/) } });
        expect(call.mcp?.allow).toContain('orqestria_images/generate_image');
        expect(call.mcp?.allow).not.toContain('orqestria_images');
        expect(call.prompt).toContain('- orqestria_images: When the result is something people look at');
        expect(argvOf(call).join(' ')).not.toContain(tokenOf(call));
      }
      const mayas = callsOf(backend, 'Maya');
      for (const call of mayas) {
        expect(call.mcp?.define?.orqestria_images).toStrictEqual(DEFINE);
        // The token goes to the process environment only; the argv names its variable, blank in the model's shell.
        expect(call.mcp?.env).toStrictEqual({ ORQESTRIA_IMAGES_TOKEN: expect.stringMatching(TOKEN) });
        expect(call.prompt).toContain('- orqestria_images: When the result is something people look at');
        const argv = argvOf(call);
        expect(argv).toEqual(expect.arrayContaining([
          '-c', `mcp_servers.orqestria_images.url="${IMAGES_URL}"`,
          '-c', 'mcp_servers.orqestria_images.bearer_token_env_var="ORQESTRIA_IMAGES_TOKEN"',
          '-c', 'shell_environment_policy.set.ORQESTRIA_IMAGES_TOKEN=""',
          '-c', 'mcp_servers.orqestria_images.tool_timeout_sec=660',
        ]));
        expect(argv.join(' ')).not.toContain(tokenOf(call));
      }
      // Every run has a token of its own, and no token is stored or told to the pages.
      const tokens = [...leos, ...mayas].map(tokenOf);
      expect(new Set(tokens).size).toBe(tokens.length);
      const all = stored(rt);
      for (const token of tokens) expect(all).not.toContain(token);
    });

    it('keeps Context7 next to it on Codex', async () => {
      const KEY = 'ctx7sk-SENTINEL-images-5c1d';
      const { rt, project, repo, lister, answers, backend, maya, leo } = await imagesSetup();
      rt.context7.update({ enabled: true, apiKey: KEY }, 'test');
      answers.codex = [on('other')];

      const item = await runItem(rt, project.id, maya, leo);
      for (const call of callsOf(backend, 'Maya')) {
        expect(call.mcp).toStrictEqual({
          disable: ['other'],
          define: { context7: { url: CONTEXT7_URL, bearerTokenEnvVar: 'ORQESTRIA_CONTEXT7_KEY' }, orqestria_images: call.mode === 'workspace_write' ? WRITE_DEFINE : DEFINE },
          env: { ORQESTRIA_CONTEXT7_KEY: KEY, ORQESTRIA_IMAGES_TOKEN: tokenOf(call) },
          readDirs: [expect.stringMatching(RUN_FOLDER)],
        });
        expect(call.prompt).toContain(`- context7: ${CONTEXT7_PROMPT_LINE}\n- orqestria_images: `);
      }
      // Claude Code too: both definitions in the run file, both allowed.
      for (const call of callsOf(backend, 'Leo')) {
        expect(Object.keys(call.mcp!.claude!.definitions)).toEqual(['context7', 'orqestria_images']);
        expect(call.mcp!.allow).toEqual(['context7', 'orqestria_images/generate_image']);
      }

      // Codex cannot be asked for its list: no override and no Context7, but the image tool all the same.
      lister.mockResolvedValueOnce(listing('codex', [], 'codex mcp list --json timed out'));
      const failed = await rt.mcp.forRun(project.id, maya, repo, { mode: 'read_only', owner: { type: 'work_item', workItemId: item.id } });
      expect(failed).toStrictEqual({
        servers: [{ name: 'orqestria_images', instruction: READ_LINE, builtin: true, tools: ['generate_image'] }],
        run: { define: { orqestria_images: DEFINE }, env: { ORQESTRIA_IMAGES_TOKEN: expect.stringMatching(TOKEN) }, readDirs: [expect.stringMatching(RUN_FOLDER)] },
        release: expect.any(Function),
        nativeToolsUncertain: true,
      });
      const token = failed.run!.env!.ORQESTRIA_IMAGES_TOKEN!;
      const [folder] = failed.run!.readDirs!;
      expect(rt.images.contextFor(token)?.folder).toBe(folder);
      expect(existsSync(folder!)).toBe(true);
      failed.release!();
      expect(rt.images.contextFor(token)).toBeNull();
      expect(existsSync(folder!)).toBe(false);
    });

    it('lets a writing Codex step call save_image without a question, and nothing else', async () => {
      const { rt, project, backend, maya, leo, answers } = await imagesSetup();
      // One of the person's own servers is hers too.
      answers.codex = [on('freshdesk')];
      await rt.mcp.refresh(project.id, 'codex', 'test');
      rt.mcp.assign({ projectId: project.id, provider: 'codex', serverName: 'freshdesk', agentId: maya.id, instruction: 'Read tickets only.' }, 'test');
      await runItem(rt, project.id, maya, leo); // Maya leads: she writes
      await runItem(rt, project.id, leo, maya); // Maya reviews: she reads

      const APPROVE = 'mcp_servers.orqestria_images.tools.save_image.approval_mode="approve"';
      const mayas = callsOf(backend, 'Maya');
      expect(new Set(mayas.map((call) => toolMode(call)))).toEqual(new Set(['workspace_write', 'read_only']));
      for (const call of mayas) {
        const argv = argvOf(call);
        // The policy stays "never": Codex still refuses every other tool that is not read-only, the person's servers' included.
        expect(argv).toContain('approval_policy="never"');
        expect(call.prompt).toContain('- freshdesk: ');
        if (toolMode(call) === 'workspace_write') {
          expect(call.mcp?.define?.orqestria_images).toStrictEqual(WRITE_DEFINE);
          expect(argv.filter((arg) => arg.includes('approval_mode'))).toEqual([APPROVE]);
        } else {
          // A step that reads is not told of save_image, and the server refuses it anyway.
          expect(call.mcp?.define?.orqestria_images).toStrictEqual(DEFINE);
          expect(argv.join(' ')).not.toContain('approval_mode');
        }
      }
    });

    it('scopes a token to its run', async () => {
      const { rt, project, seen, maya, leo } = await imagesSetup();
      const item = await runItem(rt, project.id, leo, maya);

      expect(seen.length).toBeGreaterThan(0);
      for (const { call, token, ctx } of seen) {
        expect(ctx).toStrictEqual({
          mode: toolMode(call),
          owner: { type: 'work_item', workItemId: item.id },
          projectId: project.id,
          agentId: call.agent.id,
          agentName: call.agent.name,
          cwd: call.cwd,
          folder: expect.stringMatching(RUN_FOLDER),
        });
        // The run's own folder is among the folders its CLI may read from the start.
        expect(call.mcp?.readDirs).toEqual([ctx!.folder]);
        // A run that writes is told it may save an image into the project; one that reads is not.
        expect(call.prompt).toContain(`- orqestria_images: ${toolMode(call) === 'workspace_write' ? WRITE_LINE : READ_LINE}`);
        if (toolMode(call) === 'read_only') expect(call.prompt).not.toContain('save_image');
        // The run is over: its token reaches nothing any more, and its folder is gone.
        expect(rt.images.contextFor(token!)).toBeNull();
        expect(existsSync(ctx!.folder!)).toBe(false);
      }
      const reviews = seen.filter((s) => s.call.role === 'reviewer');
      expect(reviews.length).toBeGreaterThan(0);
      for (const { ctx } of reviews) expect(ctx!.mode).toBe('read_only');
      expect(seen.some((s) => s.call.role === 'lead' && s.ctx!.mode === 'workspace_write')).toBe(true);
    });

    it('two runs at once get different owners', async () => {
      const { rt, project, seen, maya, leo } = await imagesSetup();
      const make = (title: string) => {
        const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title, acceptance: ['It works'] }, 'test');
        rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: leo.id, reviewerAgentIds: [maya.id] } }, 'test');
        return item;
      };
      const health = make('Add health check');
      const metrics = make('Add metrics endpoint');
      await Promise.all([rt.orchestrator.start(health.id, 'test'), rt.orchestrator.start(metrics.id, 'test')]);
      await rt.orchestrator.waitForIdle();
      for (const item of [health, metrics]) expect(rt.workItems.get(item.id).state).toBe('done');

      for (const { call, ctx } of seen) {
        const own = call.prompt.includes('Add metrics endpoint') ? metrics : health;
        expect(ctx!.owner).toStrictEqual({ type: 'work_item', workItemId: own.id });
        expect(ctx!.cwd).toBe(call.cwd);
      }
      expect(new Set(seen.map((s) => s.ctx!.owner.type === 'work_item' && s.ctx!.owner.workItemId))).toEqual(new Set([health.id, metrics.id]));
    });

    it('gives a Hub reply the read-only server owned by the reply', async () => {
      const { rt, project, hooks, seen, maya, leo } = await imagesSetup();
      for (const agent of [leo, maya]) {
        const { conversation, messages } = await rt.chat.send(project.id, { agentId: agent.id, message: 'Draw a logo' }, 'test');
        await rt.chat.idle();
        const answer = messages.find((msg) => msg.role === 'assistant')!;
        const { call, token, ctx } = seen.at(-1)!;
        expect(call.agent.name).toBe(agent.name);
        expect(ctx).toStrictEqual({
          mode: 'read_only',
          owner: { type: 'chat_reply', conversationId: conversation.id, messageId: answer.id },
          projectId: project.id,
          agentId: agent.id,
          agentName: agent.name,
          cwd: project.repoPath,
          folder: expect.stringMatching(RUN_FOLDER),
        });
        expect(call.mcp?.readDirs).toEqual([ctx!.folder]);
        expect(call.prompt).toContain(`- orqestria_images: ${READ_LINE}`);
        expect(call.prompt).not.toContain('save_image');
        expect(rt.images.contextFor(token!)).toBeNull();
      }

      // A reply that waits for its CLI's quota keeps no token while it waits: it gets a fresh one when it runs again.
      hooks.script = async () => ({ ok: false, errorClass: 'quota_exhausted' });
      const { messages } = await rt.chat.send(project.id, { agentId: maya.id, message: 'Draw another logo' }, 'test');
      await rt.chat.idle();
      const parked = messages.find((msg) => msg.role === 'assistant')!;
      expect(rt.db.prepare('SELECT status FROM chat_messages WHERE id = ?').get(parked.id)).toEqual({ status: 'waiting' });
      // Each CLI the reply fell back to ran with a token of its own; none is left while it waits.
      const parkedRuns = seen.filter(({ ctx }) => ctx?.owner.type === 'chat_reply' && ctx.owner.messageId === parked.id);
      expect(parkedRuns.length).toBeGreaterThan(0);
      for (const { token } of parkedRuns) expect(rt.images.contextFor(token!)).toBeNull();
    });

    it('gives Cortex the image server even with Context7 off', async () => {
      const { rt, project, lister, seen, leo } = await imagesSetup();
      expect(rt.context7.view().enabled).toBe(false);

      lister.mockClear();
      for (const provider of ['codex', 'claude-code'] as const) {
        const { conversation, messages } = await rt.chat.send(project.id, { provider, message: 'Draw a logo' }, 'test');
        await rt.chat.idle();
        const answer = messages.find((msg) => msg.role === 'assistant')!;
        const { call, token, ctx } = seen.at(-1)!;
        expect(call.agent).toMatchObject({ id: 'cortex', provider });
        expect(call.mcp).toStrictEqual(provider === 'codex'
          ? { define: { orqestria_images: DEFINE }, env: { ORQESTRIA_IMAGES_TOKEN: token }, readDirs: [ctx!.folder] }
          : { claude: { definitions: { orqestria_images: { type: 'http', url: IMAGES_URL, headers: { Authorization: `Bearer ${token}` } } }, model: null }, allow: ['orqestria_images/generate_image'], readDirs: [ctx!.folder] });
        expect(call.prompt).toContain(`MCP servers you may use in this run:\n- orqestria_images: ${READ_LINE}`);
        expect(ctx).toMatchObject({ mode: 'read_only', owner: { type: 'chat_reply', conversationId: conversation.id, messageId: answer.id }, agentName: 'Cortex' });
        expect(rt.images.contextFor(token!)).toBeNull();
      }
      // Without Context7 nothing asks Codex for its list.
      expect(lister).not.toHaveBeenCalled();

      // With it, a reply stopped while Codex is still asked ends at once; the token minted when the list comes ends too.
      rt.context7.update({ enabled: true }, 'test');
      let answer: (() => void) | undefined;
      lister.mockImplementationOnce((adapter) => new Promise((resolve) => {
        answer = () => resolve(listing(adapter.id, []));
      }));
      const mint = vi.spyOn(rt.images, 'mint');
      const calls = seen.length;
      try {
        const { messages } = await rt.chat.send(project.id, { provider: 'codex', message: 'Draw a logo' }, 'test');
        const stopped = messages.find((msg) => msg.role === 'assistant')!;
        await vi.waitFor(() => expect(answer).toBeDefined());
        rt.chat.cancel(stopped.id, 'test');
        await vi.waitFor(() => expect(rt.chat.message(stopped.id).status).toBe('cancelled'));
        await rt.chat.idle();
        answer!();
        await vi.waitFor(() => {
          expect(mint).toHaveBeenCalledTimes(1);
          expect(rt.images.contextFor(mint.mock.results[0]!.value.token)).toBeNull();
        });
        expect(seen).toHaveLength(calls);
      } finally {
        answer?.();
        mint.mockRestore();
        rt.context7.update({ enabled: false }, 'test');
      }

      // A step Cortex leads.
      const cortex = rt.agents.cortex();
      const item = await runItem(rt, project.id, cortex, leo, { models: { [cortex.id]: { provider: 'codex', model: 'gpt-6-sol', effort: null } } });
      const steps = seen.filter((s) => s.call.agent.name === 'Cortex' && s.call.phase !== 'chat');
      expect(steps.length).toBeGreaterThan(0);
      for (const { call, ctx } of steps) {
        expect(call.mcp).toStrictEqual({ define: { orqestria_images: call.mode === 'workspace_write' ? WRITE_DEFINE : DEFINE }, env: { ORQESTRIA_IMAGES_TOKEN: expect.stringMatching(TOKEN) }, readDirs: [ctx!.folder] });
        expect(ctx).toMatchObject({ mode: call.mode, owner: { type: 'work_item', workItemId: item.id }, agentName: 'Cortex' });
      }
    });

    it('gives nothing to Antigravity, when switched off, or when Codex uses an API key', async () => {
      const { rt, project, repo, auth, backend, maya, leo, ada } = await imagesSetup({ listen: false });
      const scope = { mode: 'read_only', owner: { type: 'work_item', workItemId: 'none' } } as const;
      const cortexOn = (provider: ProviderId) => ({ agent: { ...rt.agents.cortex(), provider }, scope });
      const nothing = async () => {
        expect(await rt.mcp.forRun(project.id, leo, repo, scope)).toStrictEqual({ servers: [] });
        expect(await rt.mcp.forRun(project.id, maya, repo, scope)).toStrictEqual({ servers: [], run: { disable: [] } });
        expect(await rt.mcp.forRun(project.id, ada, repo, scope)).toStrictEqual({ servers: [] });
        for (const provider of ['claude-code', 'codex', 'antigravity'] as const) expect(await rt.mcp.forCortex(project.id, provider, repo, cortexOn(provider))).toStrictEqual({ servers: [] });
      };
      // Before the server listens the tool has no address.
      await nothing();
      rt.images.listening(4317);

      // Antigravity takes no server per run, and its bridge is not set up there (agy.ts).
      expect(rt.mcp.builtinsOn('antigravity')).toBe(false);
      expect(await rt.mcp.forRun(project.id, ada, repo, scope)).toStrictEqual({ servers: [] });
      expect(await rt.mcp.forCortex(project.id, 'antigravity', repo, cortexOn('antigravity'))).toStrictEqual({ servers: [] });
      const agy = await reply(rt, backend, project.id, { agentId: ada.id });
      expect(agy).not.toHaveProperty('mcp');
      expect(agy.prompt).not.toContain('orqestria_images');
      // The others get it, as a check that the setup gives it.
      expect(rt.mcp.builtinsOn('claude-code')).toBe(true);
      expect(rt.mcp.builtinsOn('codex')).toBe(true);

      await rt.images.update({ enabled: false }, 'test');
      for (const provider of ['claude-code', 'codex'] as const) expect(rt.mcp.builtinsOn(provider)).toBe(false);
      await nothing();

      // On again, but Codex is signed in with an API key: no ChatGPT plan to make pictures with.
      await rt.images.update({ enabled: true }, 'test');
      auth.codex = { state: 'logged_in', method: 'an API key - sk-…', source: 'test' };
      await rt.providers.get();
      for (const provider of ['claude-code', 'codex'] as const) expect(rt.mcp.builtinsOn(provider)).toBe(false);
      await nothing();
      const cortex = await reply(rt, backend, project.id, { provider: 'codex' });
      expect(cortex).not.toHaveProperty('mcp');
      expect(cortex.prompt).not.toContain('MCP servers you may use');
    });

    describe('on Antigravity, through the bridge Orqestria set up there', () => {
      const ONLY_READ = ' (you may call only these tools of orqestria_images: generate_image)';
      const ONLY_WRITE = ' (you may call only these tools of orqestria_images: generate_image, save_image)';
      const scopeOf = (mode: 'read_only' | 'workspace_write') => ({ mode, owner: { type: 'work_item', workItemId: 'none' } }) as const;
      /** The run's servers by name, its token released at once. */
      const namesOf = async (rt: Runtime, projectId: string, agent: Agent, repo: string, mode: 'read_only' | 'workspace_write') => {
        const found = await rt.mcp.forRun(projectId, agent, repo, scopeOf(mode));
        found.release?.();
        return found.servers.map((s) => s.name);
      };

      it("gives an Antigravity step, a Hub reply and Cortex the endpoint's address and a token of their own in agy's environment, with the tools named", async () => {
        const { rt, project, seen, ada, maya } = await imagesSetup();
        expect(await rt.images.syncAntigravity('test')).toEqual({ state: 'ready' });
        expect(rt.mcp.builtinsOn('antigravity')).toBe(true);

        const item = await runItem(rt, project.id, ada, maya); // Ada leads: she writes
        await runItem(rt, project.id, maya, ada); // Ada reviews: she reads
        const adas = seen.filter((s) => s.call.agent.name === 'Ada');
        expect(new Set(adas.map((s) => toolMode(s.call)))).toEqual(new Set(['workspace_write', 'read_only']));
        for (const { call, token, ctx } of adas) {
          // The address and the token go to agy's environment, for the bridge it starts; the run's own folder is readable.
          expect(call.mcp).toStrictEqual({ env: { ORQESTRIA_IMAGES_URL: IMAGES_URL, ORQESTRIA_IMAGES_TOKEN: expect.stringMatching(TOKEN) }, readDirs: [ctx!.folder], turnTimeoutSec: 900, antigravity: nativeAgy(call.mode) });
          expect(ctx).toMatchObject({ mode: toolMode(call), agentName: 'Ada', cwd: call.cwd });
          // Its tools are named, since agy ends a run at a call of any other.
          expect(call.prompt).toContain(`- orqestria_images: ${toolMode(call) === 'workspace_write' ? `${WRITE_LINE}${ONLY_WRITE}` : `${READ_LINE}${ONLY_READ}`}`);
          expect(call.prompt.trimEnd().endsWith(AGY_RULE)).toBe(true);
          expect(argvOf(call).join(' ')).not.toContain(token);
          // agy's time limit covers the whole turn: an image call can take minutes, so the turn gets 15.
          expect(argvOf(call)).toEqual(expect.arrayContaining(['--print-timeout', '900s']));
          // The run is over: its token reaches nothing any more.
          expect(rt.images.contextFor(token!)).toBeNull();
        }
        expect(adas.find((s) => s.call.role === 'lead')!.ctx!.owner).toStrictEqual({ type: 'work_item', workItemId: item.id });

        // A Hub reply of hers, then Cortex on Antigravity: both only read, and the pictures go under the reply.
        for (const input of [{ agentId: ada.id }, { provider: 'antigravity' as const }]) {
          const { conversation, messages } = await rt.chat.send(project.id, { ...input, message: 'Draw a logo' }, 'test');
          await rt.chat.idle();
          const answer = messages.find((msg) => msg.role === 'assistant')!;
          const { call, token, ctx } = seen.at(-1)!;
          expect(call.agent.provider).toBe('antigravity');
          expect(call.mcp).toStrictEqual({ env: { ORQESTRIA_IMAGES_URL: IMAGES_URL, ORQESTRIA_IMAGES_TOKEN: token }, readDirs: [ctx!.folder], turnTimeoutSec: 900, antigravity: nativeAgy('read_only') });
          expect(ctx).toMatchObject({ mode: 'read_only', owner: { type: 'chat_reply', conversationId: conversation.id, messageId: answer.id } });
          expect(call.prompt).toContain(`- orqestria_images: ${READ_LINE}${ONLY_READ}`);
          expect(call.prompt).not.toContain('save_image');
          expect(rt.images.contextFor(token!)).toBeNull();
        }
        // Cortex keeps everything its CLI loads: it is not told the rule.
        expect(seen.at(-1)!.call.agent.id).toBe('cortex');
        expect(seen.at(-1)!.call.prompt).not.toContain(AGY_RULE);
        // No token is stored or told to the pages.
        const all = stored(rt);
        for (const { token } of seen) expect(all).not.toContain(token);
      });

      it('gives it only while each tool the run is told of is granted, once, and beside Context7', async () => {
        const { rt, project, repo, home, answers, ada } = await imagesSetup();
        await rt.images.syncAntigravity('test');
        const settings = join(home, '.gemini', 'antigravity-cli', 'settings.json');
        expect(await namesOf(rt, project.id, ada, repo, 'workspace_write')).toEqual(['orqestria_images']);

        // The person takes save_image's rule out by hand: a run that writes would end at its call, one that reads is not told of it.
        writeJson(settings, { permissions: { allow: ['mcp(orqestria_images/generate_image)'] } });
        expect(await namesOf(rt, project.id, ada, repo, 'workspace_write')).toEqual([]);
        expect(await namesOf(rt, project.id, ada, repo, 'read_only')).toEqual(['orqestria_images']);
        // The whole server granted counts too; no grant at all leaves the tool out, for Cortex as well.
        writeJson(settings, { permissions: { allow: ['mcp(orqestria_images/*)'] } });
        expect(await namesOf(rt, project.id, ada, repo, 'workspace_write')).toEqual(['orqestria_images']);
        writeJson(settings, {});
        expect(await namesOf(rt, project.id, ada, repo, 'read_only')).toEqual([]);
        expect(await rt.mcp.forCortex(project.id, 'antigravity', repo, { agent: { ...rt.agents.cortex(), provider: 'antigravity' }, scope: scopeOf('read_only') })).toStrictEqual({ servers: [] });
        writeJson(settings, { permissions: { allow: ['mcp(orqestria_images/*)'] } });

        // Its bridge in agy's list, given to her as an assignment, is the built-in all the same: named once.
        await rt.mcp.refresh(project.id, 'antigravity', 'test');
        assign(rt, project.id, 'antigravity', 'orqestria_images', ada, 'Draw.');
        const once = await rt.mcp.forRun(project.id, ada, repo, scopeOf('read_only'));
        once.release!();
        expect(once.servers).toStrictEqual([{ name: 'orqestria_images', instruction: READ_LINE, builtin: true, tools: ['generate_image'] }]);

        // Beside Context7, set up in Antigravity too (the person's own context7 there, with its grants).
        rt.context7.update({ enabled: true }, 'test');
        answers.antigravity = [...(answers.antigravity ?? []), on('context7')];
        expect(await rt.context7.syncAntigravity('test')).toEqual({ state: 'ready' });
        const both = await rt.mcp.forRun(project.id, ada, repo, scopeOf('read_only'));
        both.release!();
        expect(both.servers.map((s) => [s.name, s.tools])).toEqual([['context7', ['resolve-library-id', 'query-docs']], ['orqestria_images', ['generate_image']]]);
        expect(both.run).toStrictEqual({ env: { ORQESTRIA_IMAGES_URL: IMAGES_URL, ORQESTRIA_IMAGES_TOKEN: expect.stringMatching(TOKEN) }, readDirs: [expect.stringMatching(RUN_FOLDER)], turnTimeoutSec: 900, antigravity: nativeAgy('read_only', true) });
      });

      it('gives Antigravity nothing while the bridge is not set up there, Images is off, Codex has no ChatGPT plan or agy starts another bridge', async () => {
        const { rt, project, repo, auth, home, ada } = await imagesSetup();
        const cortex = { agent: { ...rt.agents.cortex(), provider: 'antigravity' as const }, scope: scopeOf('read_only') };
        const nothing = async () => {
          expect(rt.mcp.builtinsOn('antigravity')).toBe(false);
          expect(await rt.mcp.forRun(project.id, ada, repo, scopeOf('read_only'))).toStrictEqual({ servers: [] });
          expect(await rt.mcp.forCortex(project.id, 'antigravity', repo, cortex)).toStrictEqual({ servers: [] });
        };
        // Not set up there yet.
        await nothing();
        await rt.images.syncAntigravity('test');
        expect(rt.mcp.builtinsOn('antigravity')).toBe(true);
        // Off: nothing, already before the sync takes the bridge back.
        await rt.images.update({ enabled: false }, 'test');
        await nothing();
        await rt.images.update({ enabled: true }, 'test');
        auth.codex = { state: 'logged_in', method: 'an API key - sk-…', source: 'test' };
        await rt.providers.get();
        await nothing();
        // ChatGPT again: it is back.
        auth.codex = CHATGPT;
        await rt.providers.get();
        const found = await rt.mcp.forCortex(project.id, 'antigravity', repo, cortex);
        found.release!();
        expect(found.servers).toStrictEqual([{ name: 'orqestria_images', instruction: READ_LINE, builtin: true, tools: ['generate_image'] }]);

        // agy's own config starts another Orqestria's bridge now (or none): no run is given a tool that would not reach this one.
        const config = join(home, '.gemini', 'config', 'mcp_config.json');
        writeJson(config, { mcpServers: { orqestria_images: { command: '/opt/node/bin/node', args: ['/Users/someone/Other/packages/server/src/images/agyBridge.ts'] } } });
        await nothing();
        writeJson(config, { mcpServers: {} });
        await nothing();
      });
    });
  });
});

describe('MCP routes', () => {
  async function serve(rt: Runtime) {
    const token = loadOrCreateToken(rt.config.tokenPath);
    const http = createHttpServer(rt, { token });
    servers.push(http);
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    return async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: await res.json() as any };
    };
  }

  it('serves the overview and the assignment routes', async () => {
    const { rt, project, dir: root, answers } = await setup();
    const { maya, leo } = team(rt);
    answers.codex = [server('freshdesk')];
    const call = await serve(rt);
    const mcp = `/api/projects/${project.id}/mcp`;

    // Nothing was listed or assigned yet.
    const empty = await call('GET', mcp);
    expect(empty.status).toBe(200);
    expect(Object.keys(empty.body.snapshots).sort()).toEqual(['antigravity', 'claude-code', 'codex']);
    expect(empty.body.snapshots.codex).toMatchObject({ checkedAt: null, servers: [] });
    expect(empty.body.assignments).toEqual([]);

    const refreshed = await call('POST', `${mcp}/codex/refresh`);
    expect(refreshed.status).toBe(200);
    expect(refreshed.body).toMatchObject({ provider: 'codex', servers: [{ name: 'freshdesk' }] });

    const made = await call('POST', `${mcp}/assignments`, { provider: 'codex', serverName: 'freshdesk', agentId: maya.id, instruction: '  Read tickets only.  ' });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ projectId: project.id, serverName: 'freshdesk', agentId: maya.id, instruction: 'Read tickets only.' });
    const id = made.body.id as string;
    expect((await call('GET', mcp)).body.assignments).toEqual([made.body]);

    const patched = await call('PATCH', `${mcp}/assignments/${id}`, { instruction: ' Read and comment. ' });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ id, instruction: 'Read and comment.' });
    expect((await call('GET', mcp)).body.assignments).toEqual([patched.body]);

    // What the service refuses, the route refuses with a message a person can act on.
    const wrongCli = await call('POST', `${mcp}/assignments`, { provider: 'codex', serverName: 'freshdesk', agentId: leo.id, instruction: 'x' });
    expect(wrongCli).toMatchObject({ status: 400, body: { error: { code: 'validation_error', message: 'Leo runs on Claude Code, not Codex' } } });
    expect((await call('POST', `${mcp}/assignments`, { provider: 'codex', serverName: 'freshdesk', agentId: maya.id, instruction: 'again' })).status).toBe(409);
    // A body the schema rejects: a blank instruction, an unknown provider, a stray field.
    for (const bad of [
      { provider: 'codex', serverName: 'freshdesk', agentId: maya.id, instruction: '   ' },
      { provider: 'gemini', serverName: 'freshdesk', agentId: maya.id, instruction: 'x' },
      { provider: 'codex', serverName: 'freshdesk', agentId: maya.id, instruction: 'x', extra: 1 },
      { provider: 'codex', serverName: '', agentId: maya.id, instruction: 'x' },
    ]) expect((await call('POST', `${mcp}/assignments`, bad)).status).toBe(400);
    expect((await call('PATCH', `${mcp}/assignments/${id}`, { instruction: 'x'.repeat(2001) })).status).toBe(400);
    expect((await call('PATCH', `${mcp}/assignments/${id}`, {})).status).toBe(400);
    expect(await call('POST', `${mcp}/nonsense/refresh`)).toMatchObject({ status: 404, body: { error: { code: 'not_found', message: 'No such CLI' } } });

    // Another project cannot see, edit or remove it.
    const other = await rt.projects.register({ repoPath: await makeRepo(root, 'other') }, 'test');
    const otherMcp = `/api/projects/${other.id}/mcp`;
    expect((await call('GET', otherMcp)).body.assignments).toEqual([]);
    expect((await call('PATCH', `${otherMcp}/assignments/${id}`, { instruction: 'hijack' })).status).toBe(404);
    expect((await call('DELETE', `${otherMcp}/assignments/${id}`)).status).toBe(404);
    expect((await call('GET', mcp)).body.assignments).toEqual([patched.body]);

    const removed = await call('DELETE', `${mcp}/assignments/${id}`);
    expect(removed).toEqual({ status: 200, body: { removed: true } });
    expect((await call('GET', mcp)).body.assignments).toEqual([]);
    expect((await call('DELETE', `${mcp}/assignments/${id}`)).status).toBe(404);
    expect((await call('PATCH', `${mcp}/assignments/${id}`, { instruction: 'x' })).status).toBe(404);
  });

  it('answers 404 for a project that does not exist', async () => {
    const { rt, project, answers } = await setup();
    const { maya } = team(rt);
    answers.codex = [server('freshdesk')];
    const call = await serve(rt);
    const gone = '/api/projects/missing/mcp';
    const noProject = { status: 404, body: { error: { code: 'not_found', message: 'Project not found' } } };
    expect(await call('GET', gone)).toMatchObject(noProject);
    expect(await call('POST', `${gone}/codex/refresh`)).toMatchObject(noProject);
    expect(await call('POST', `${gone}/assignments`, { provider: 'codex', serverName: 'freshdesk', agentId: maya.id, instruction: 'x' })).toMatchObject(noProject);
    expect(await call('PATCH', `${gone}/assignments/x`, { instruction: 'x' })).toMatchObject(noProject);
    expect(await call('DELETE', `${gone}/assignments/x`)).toMatchObject(noProject);
    // A real project but an assignment that does not exist.
    expect(await call('DELETE', `/api/projects/${project.id}/mcp/assignments/x`)).toMatchObject({ status: 404, body: { error: { message: 'Assignment not found' } } });
  });
});
