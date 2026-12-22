import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DBHubService, DBHUB_NAME } from '../src/dbhub.ts';
import type { AgentRunScope } from '../src/mcp.ts';
import type { ToolSource } from '../src/mcpTools.ts';
import { roadmapTaskFingerprint } from '../src/roadmap/agentMcp.ts';
import type { Runtime } from '../src/runtime.ts';
import { SecretStore } from '../src/secrets.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [], services: DBHubService[] = [];
afterEach(() => { services.splice(0).forEach(service => service.close()); runtimes.splice(0).forEach(rt => rt.close()); }); // Preserve every database fixture.

async function setup(options: { failed?: boolean; pending?: boolean } = {}) {
  const dir = scratchDir(), rt = makeRuntime(dir); runtimes.push(rt);
  const repo = await makeRepo(dir), project = await rt.projects.register({ repoPath: repo }, 'person');
  const agent = rt.agents.create({ name: 'Database developer', role: 'Developer', provider: 'codex' }, 'person');
  const item = rt.workItems.create({ projectId: project.id, title: 'Set up the local development database', type: 'task' }, 'person');
  const runId = randomUUID(), attemptId = randomUUID(), executionId = randomUUID(), stamp = new Date().toISOString(), controller = new AbortController();
  rt.db.prepare(`INSERT INTO runs (id,project_id,work_item_id,template,phases,state,lead_agent_id,created_at,updated_at)
    VALUES (?,?,?,'task','["implementation"]','active',?,?,?)`).run(runId, project.id, item.id, agent.id, stamp, stamp);
  rt.db.prepare(`INSERT INTO phase_attempts (id,run_id,phase,attempt,state,lead_agent_id,created_at,updated_at)
    VALUES (?,?,'implementation',1,'executing',?,?,?)`).run(attemptId, runId, agent.id, stamp, stamp);
  rt.db.prepare(`INSERT INTO executions (id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,started_at)
    VALUES (?,?,?,?,?,'lead','codex','workspace_write',?,'running',?)`).run(executionId, project.id, runId, attemptId, agent.id, `${attemptId}:lead`, stamp);
  const scope: AgentRunScope = { mode: 'workspace_write', owner: { type: 'work_item', workItemId: item.id },
    publish: { kind: 'task', runId, attemptId, role: 'lead', taskFingerprint: roadmapTaskFingerprint(item), signal: controller.signal } };
  const sources: Extract<ToolSource, { kind: 'stdio' }>[] = [];
  let finish: (result: unknown) => void = () => {};
  const service = new DBHubService({ db: rt.db, projects: rt.projects, secrets: new SecretStore(join(dir, 'private-dbhub')), events: rt.events, home: join(dir, 'dbhub'), timeoutMs: 500,
    rpc: source => { sources.push(source); return { notify: async () => {}, close: async () => {}, request: async method => {
      if (method !== 'tools/call') return {};
      if (options.pending) return new Promise(resolve => { finish = resolve; });
      return { ...(options.failed ? { isError: true } : {}), content: [{ type: 'text', text: 'SENTINEL-connection-password' }] };
    } }; },
  });
  services.push(service); service.listening(4317);
  mkdirSync(join(repo, 'database'));
  const sqlite = join(repo, 'database', 'development.sqlite'); writeFileSync(sqlite, 'isolated transport fixture');
  const grant = (runScope = scope, cwd = repo) => {
    const access = service.runAccess(agent, project.id, cwd, runScope);
    expect(access, 'an enabled, unconfigured project needs its setup tools').not.toBeNull();
    return { access: access!, token: Object.values(access!.codex.env!)[0]! };
  };
  const call = async (token: string, name: string, args: object = {}) => (await service.handle(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))?.result as { isError?: boolean; structuredContent?: Record<string, unknown> };
  return { rt, service, repo, dir, project, agent, scope, controller, sqlite, executionId, sources, grant, call, finish: (result: unknown) => finish(result) };
}
const sqliteInput = { connection: { type: 'sqlite', path: 'database/development.sqlite' } };

describe('Agent-owned DBHub setup', () => {
  it('offers setup before a connection exists, saves and probes SQLite, then keeps the same run usable', async () => {
    const s = await setup(), { access, token } = s.grant();
    expect(access.server.name).toBe(DBHUB_NAME);
    expect(access.server.tools).toEqual(expect.arrayContaining(['get_connection', 'configure_connection', 'test_connection']));
    expect(await s.call(token, 'get_connection')).toMatchObject({ structuredContent: { configured: false, projectRoot: s.repo, canConfigure: true } });
    expect(await s.call(token, 'configure_connection', sqliteInput)).toMatchObject({ structuredContent: { configured: true, check: 'passed' } });
    expect(s.service.contextFor(token)).not.toBeNull();
    expect((await s.call(token, 'execute_sql', { sql: 'SELECT 1' })).isError).not.toBe(true);
    expect(s.sources).toHaveLength(2);
    expect(s.service.view(s.project.id)).toMatchObject({ configured: true, check: 'passed', checkedAt: expect.any(String) });
    expect(s.rt.events.readAfter({ projectId: s.project.id }).find(event => event.type === 'dbhub.changed')?.actor).toBe(`agent:${s.agent.id}`);
  });

  it('reads a dedicated local DSN from an env file without returning credentials or putting them in argv/events', async () => {
    const s = await setup(), { access, token } = s.grant();
    writeFileSync(join(s.repo, '.env.dbhub'), 'DBHUB_READONLY_DSN="postgres://reader:SENTINEL-connection-password@localhost/development"\n', { mode: 0o600 });
    const result = await s.call(token, 'configure_connection', { connection: { type: 'env', path: '.env.dbhub', variable: 'DBHUB_READONLY_DSN', readOnlyUser: true } });
    expect(result).toMatchObject({ structuredContent: { check: 'passed' } });
    expect(s.sources[0]?.env.ORQESTRIA_DBHUB_DSN).toBe('postgres://reader:SENTINEL-connection-password@127.0.0.1/development');
    expect(JSON.stringify([access, result, s.rt.events.readAfter({ projectId: s.project.id }), s.sources[0]?.args])).not.toContain('SENTINEL');
    expect((await s.call(token, 'execute_sql', { sql: 'SELECT 1' })).isError).not.toBe(true);
  });

  it('preserves an existing connection and treats a repeated matching setup as idempotent', async () => {
    const s = await setup();
    s.service.update(s.project.id, { dsn: `sqlite://${s.sqlite}` }, 'person');
    const { token } = s.grant();
    const revision = () => (s.rt.db.prepare('SELECT revision FROM dbhub_connections WHERE project_id=?').get(s.project.id) as { revision: number }).revision;
    const before = revision();
    expect(await s.call(token, 'configure_connection', sqliteInput)).toMatchObject({ structuredContent: { check: 'passed' } });
    expect(revision()).toBe(before);
    const other = join(s.repo, 'database', 'other.sqlite'); writeFileSync(other, 'another fixture');
    expect(await s.call(token, 'configure_connection', { connection: { type: 'sqlite', path: other } })).toMatchObject({ isError: true });
    expect(revision()).toBe(before);
    expect(s.sources.every(source => source.env.ORQESTRIA_DBHUB_DSN === `sqlite://${s.sqlite}`)).toBe(true);
  });

  it('never grants setup to a read-only run or accepts caller-supplied authority', async () => {
    const s = await setup();
    const { access, token } = s.grant({ mode: 'read_only', owner: s.scope.owner });
    expect(access.server.tools).not.toContain('configure_connection');
    expect(await s.call(token, 'configure_connection', sqliteInput)).toMatchObject({ isError: true });
    expect(await s.call(token, 'get_connection', { projectId: 'foreign' })).toMatchObject({ isError: true });
    const lead = s.grant();
    expect(await s.call(lead.token, 'configure_connection', { ...sqliteInput, enabled: true, projectId: 'foreign' })).toMatchObject({ isError: true });
    expect(s.service.view(s.project.id).configured).toBe(false);
  });

  it('honors switching off and revokes stale setup authority when the execution is replaced', async () => {
    const s = await setup(), first = s.grant();
    expect(s.service.contextFor(first.token)).not.toBeNull();
    s.rt.db.prepare('UPDATE executions SET id=? WHERE id=?').run(randomUUID(), s.executionId);
    expect(s.service.contextFor(first.token)).toBeNull();
    const second = s.grant();
    s.service.update(s.project.id, { enabled: false }, 'person');
    expect(s.service.contextFor(second.token)).toBeNull();
    expect(s.service.runAccess(s.agent, s.project.id, s.repo, s.scope)).toBeNull();
    s.service.update(s.project.id, { enabled: true }, 'person');
    expect(s.service.contextFor(second.token)).toBeNull();
  });

  it('rejects paths outside the project, symlink escapes, raw secrets and unsafe network connections', async () => {
    const s = await setup(), { token } = s.grant();
    const foreign = join(s.dir, 'foreign.env'); writeFileSync(foreign, 'DSN=postgres://reader:private@localhost/foreign');
    symlinkSync(foreign, join(s.repo, 'escape.env'));
    for (const path of [foreign, 'escape.env']) {
      expect(await s.call(token, 'configure_connection', { connection: { type: 'env', path, variable: 'DSN', readOnlyUser: true } })).toMatchObject({ isError: true });
      expect(await s.call(token, 'configure_connection', { connection: { type: 'sqlite', path } })).toMatchObject({ isError: true });
    }
    expect(await s.call(token, 'configure_connection', { dsn: 'postgres://reader:private@localhost/dev', readOnlyUser: true })).toMatchObject({ isError: true });
    for (const dsn of ['postgres://reader:private@remote.example/dev', 'postgres://postgres:private@localhost/dev', 'mysql://reader:private@localhost/dev?socketPath=/tmp/private']) {
      writeFileSync(join(s.repo, '.env.dbhub'), `DSN=${dsn}`);
      const result = await s.call(token, 'configure_connection', { connection: { type: 'env', path: '.env.dbhub', variable: 'DSN', readOnlyUser: true } });
      expect(result).toMatchObject({ isError: true }); expect(JSON.stringify(result)).not.toContain(dsn);
    }
    expect(s.service.view(s.project.id).configured).toBe(false); expect(s.sources).toHaveLength(0);
    expect(readFileSync(foreign, 'utf8')).toContain('foreign');
  });

  it('reports a saved but failed connection honestly and supports a separate bounded probe', async () => {
    const s = await setup({ failed: true }), { token } = s.grant();
    expect(await s.call(token, 'configure_connection', sqliteInput)).toMatchObject({ isError: true, structuredContent: { configured: true, check: 'failed' } });
    expect(await s.call(token, 'test_connection')).toMatchObject({ isError: true, structuredContent: { check: 'failed' } });
    expect(s.sources).toHaveLength(2);
  });

  it('does not save a successful probe after the creating execution has been aborted', async () => {
    const s = await setup({ pending: true }), { token } = s.grant();
    const pending = s.call(token, 'configure_connection', sqliteInput);
    await new Promise(resolve => setTimeout(resolve, 0));
    s.controller.abort();
    expect(await pending).toMatchObject({ isError: true });
    s.finish({ content: [{ type: 'text', text: 'late success' }] });
    expect(s.service.view(s.project.id)).toMatchObject({ check: 'untested', checkedAt: null });
  });

  it('offers unconfigured setup through private run configs for every supported provider', async () => {
    const s = await setup(); s.rt.dbhub.listening(4317);
    for (const provider of ['codex', 'claude-code', 'antigravity'] as const) {
      s.rt.db.prepare('UPDATE executions SET provider=? WHERE id=?').run(provider, s.executionId);
      const found = await s.rt.mcp.forRun(s.project.id, { ...s.agent, provider }, s.repo, s.scope);
      expect(found.servers.find(server => server.name === DBHUB_NAME)?.tools).toContain('configure_connection');
      const definition = provider === 'codex' ? found.run?.define?.[DBHUB_NAME]
        : provider === 'claude-code' ? found.run?.claude?.definitions[DBHUB_NAME] : found.run?.antigravity?.servers?.[DBHUB_NAME];
      expect(definition).toBeDefined(); found.release?.();
    }
  });

  it('imports task-local env credentials while refusing to persist a temporary worktree SQLite database', async () => {
    const s = await setup(), cwd = join(s.dir, 'host-owned-task'); mkdirSync(cwd);
    const { token } = s.grant(s.scope, cwd);
    const temporary = join(cwd, 'database.sqlite'); writeFileSync(temporary, 'task-local test database');
    expect(await s.call(token, 'configure_connection', { connection: { type: 'sqlite', path: temporary } })).toMatchObject({ isError: true });
    writeFileSync(join(cwd, '.env.dbhub'), 'DSN=mysql://reader:SENTINEL-connection-password@localhost/development');
    expect(await s.call(token, 'configure_connection', { connection: { type: 'env', path: '.env.dbhub', variable: 'DSN', readOnlyUser: true } }))
      .toMatchObject({ structuredContent: { configured: true, check: 'passed' } });
    expect(s.sources[0]?.env.ORQESTRIA_DBHUB_DSN).toBe('mysql://reader:SENTINEL-connection-password@127.0.0.1/development');
  });
});
