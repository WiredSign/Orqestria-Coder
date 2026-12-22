import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';
import type { Runtime } from '../src/runtime.ts';
import { DBHubService, DBHUB_NAME } from '../src/dbhub.ts';
import { SecretStore } from '../src/secrets.ts';
import type { ToolSource } from '../src/mcpTools.ts';

const runtimes: Runtime[] = [];
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); }); // Database fixtures are deliberately preserved.
async function setup() {
  const dir = scratchDir();
  const rt = makeRuntime(dir);
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo, name: 'DBHub fixture' }, 'test');
  return { dir, rt, repo, project, service: rt.dbhub };
}

describe('Built-in project DBHub', () => {
  it('defaults on without pretending an unconfigured database is connected', async () => {
    const { service, project } = await setup();
    expect(service?.view(project.id)).toMatchObject({ enabled: true, configured: false, check: 'untested', checkedAt: null });
  });

  it('persists the switch per project and never exposes connection credentials', async () => {
    const { rt, service, project, dir } = await setup();
    expect(service).toBeDefined();
    const other = await rt.projects.register({ repoPath: await makeRepo(dir, 'other'), name: 'Other' }, 'test');
    const dsn = 'postgres://reader:SENTINEL-private@127.0.0.1:5432/dev';
    expect(service.update(project.id, { dsn, readOnlyUser: true }, 'test')).toMatchObject({ enabled: true, configured: true, check: 'untested' });
    expect(JSON.stringify(service.view(project.id))).not.toContain('SENTINEL');
    expect(JSON.stringify(rt.db.prepare('SELECT * FROM dbhub_connections').all())).not.toContain('SENTINEL');
    expect(JSON.stringify(rt.db.prepare('SELECT * FROM events').all())).not.toContain('SENTINEL');
    service.update(project.id, { enabled: false }, 'test');
    expect(service.view(project.id).enabled).toBe(false);
    expect(service.view(other.id)).toMatchObject({ enabled: true, configured: false });
    service.update(project.id, { dsn: null }, 'test');
    expect(service.view(project.id).configured).toBe(false);
  });

  it('requires a local target and an explicit read-only database user', async () => {
    const { service, project } = await setup();
    expect(service).toBeDefined();
    for (const dsn of ['postgres://reader:secret@db.example.com/dev', 'postgres://postgres:secret@localhost/dev', 'mysql://root@localhost/dev', 'mysql://reader:secret@localhost/dev?socketPath=/tmp/foreign.sock']) {
      expect(() => service.update(project.id, { dsn, readOnlyUser: true }, 'test')).toThrow();
    }
    expect(() => service.update(project.id, { dsn: 'mysql://reader:secret@localhost/dev' }, 'test')).toThrow();
    expect(service.view(project.id).configured).toBe(false);
  });

  it('accepts only an existing SQLite file inside this project, including resolved symlinks', async () => {
    const { service, project, repo, dir } = await setup();
    expect(service).toBeDefined();
    mkdirSync(join(repo, 'database'));
    const file = join(repo, 'database', 'dev.sqlite');
    writeFileSync(file, 'fixture');
    expect(service.update(project.id, { dsn: `sqlite://${file}` }, 'test').configured).toBe(true);
    const outside = join(dir, 'outside.sqlite');
    writeFileSync(outside, 'untouched');
    symlinkSync(outside, join(repo, 'database', 'escape.sqlite'));
    for (const dsn of [`sqlite://${outside}`, `sqlite://${repo}/database/escape.sqlite`, `sqlite://${repo}/missing.sqlite`, 'sqlite:///:memory:']) {
      expect(() => service.update(project.id, { dsn }, 'test')).toThrow();
    }
    expect(readFileSync(outside, 'utf8')).toBe('untouched');
  });
});

describe('DBHub agent boundary and transport', () => {
  async function connected(options: { pending?: boolean; upstreamError?: boolean } = {}) {
    const s = await setup();
    const sources: Extract<ToolSource, { kind: 'stdio' }>[] = [];
    let closed = 0; let finish!: (value: unknown) => void;
    const service = new DBHubService({ db: s.rt.db, projects: s.rt.projects, secrets: new SecretStore(join(s.dir, 'dbhub-secrets')), events: s.rt.events, home: join(s.dir, 'dbhub-home'), timeoutMs: 50,
      rpc: source => {
        sources.push(source);
        return { notify: async () => {}, close: async () => { closed++; }, request: async method => {
          if (method !== 'tools/call') return {};
          if (options.pending) return new Promise(resolve => { finish = resolve; });
          return { ...(options.upstreamError ? { isError: true } : {}), content: [{ type: 'text', text: 'SENTINEL-private' }] };
        } };
      },
    });
    service.update(s.project.id, { dsn: 'postgres://reader:SENTINEL-private@127.0.0.1/dev', readOnlyUser: true }, 'test');
    service.listening(12345);
    const agent = s.rt.agents.create({ name: 'Database reader', role: 'Developer', provider: 'codex', preferredModel: null, fallbackModels: [] } as never, 'test');
    const scope = { mode: 'read_only' as const, owner: { type: 'work_item' as const, workItemId: 'item' } };
    const access = service.runAccess(agent, s.project.id, s.repo, scope)!;
    const token = Object.values(access.codex.env!)[0]!;
    return { ...s, service, sources, agent, scope, access, token, closed: () => closed, finish: (value: unknown) => finish(value) };
  }

  it('names its read tools, so a run that only read the database is known to have stayed local', async () => {
    const s = await connected();
    expect([...(s.access.server.readOnlyTools ?? [])].sort()).toEqual(['execute_sql', 'get_connection', 'search_objects']);
    // Setup tools change the saved connection: they never count as reads.
    expect(s.access.server.readOnlyTools).not.toContain('configure_connection');
    expect(s.access.server.readOnlyTools).not.toContain('test_connection');
  });

  it('binds agent access to one project, keeps secrets out of agent configs and process arguments, and closes the child', async () => {
    const s = await connected();
    expect(JSON.stringify(s.access)).not.toContain('SENTINEL');
    expect(s.service.contextFor(s.token)?.projectId).toBe(s.project.id);
    const reply = await s.service.handle(s.token, { id: 1, method: 'tools/call', params: { name: 'execute_sql', arguments: { sql: 'SELECT 1' } } });
    expect(JSON.stringify(reply)).not.toContain('SENTINEL');
    expect(s.closed()).toBe(1);
    expect(s.sources[0]!.args.join(' ')).not.toContain('SENTINEL');
    expect(s.sources[0]!.env.ORQESTRIA_DBHUB_DSN).toContain('SENTINEL');
    const config = readFileSync(s.sources[0]!.args.at(-1)!, 'utf8');
    expect(config).toContain('readonly = true'); expect(config).toContain('max_rows = 200'); expect(config).not.toContain('SENTINEL');
    const injected = await s.service.handle(s.token, { id: 2, method: 'tools/call', params: { name: 'execute_sql', arguments: { sql: 'SELECT 1', source: 'another-project' } } });
    expect(injected?.result).toMatchObject({ isError: true }); expect(s.sources).toHaveLength(1);
    s.access.release(); expect(s.service.contextFor(s.token)).toBeNull();
  });

  it('revokes existing tokens when switched off and keeps a failed probe distinct from success', async () => {
    const s = await connected({ upstreamError: true });
    expect(await s.service.check(s.project.id)).toMatchObject({ check: 'failed' });
    s.service.update(s.project.id, { enabled: false }, 'test');
    expect(s.service.contextFor(s.token)).toBeNull();
    expect(s.service.runAccess(s.agent, s.project.id, s.repo, s.scope)).toBeNull();
    expect(s.closed()).toBe(1);
  });

  it('cancels an in-flight call when the project is switched off and never saves its late success', async () => {
    const s = await connected({ pending: true });
    const probe = s.service.check(s.project.id);
    await new Promise(resolve => setTimeout(resolve, 0));
    s.service.update(s.project.id, { enabled: false }, 'test');
    expect(await probe).toMatchObject({ enabled: false, check: 'untested', checkedAt: null });
    s.finish({ content: [{ type: 'text', text: 'late success' }] });
    expect(s.closed()).toBe(1);
  });

  it('bounds an unresponsive DBHub process and records no successful connection', async () => {
    const s = await connected({ pending: true });
    expect(await s.service.check(s.project.id)).toMatchObject({ check: 'failed' });
    expect(s.closed()).toBe(1);
  });

  it('admits at most one database process per project at a time', async () => {
    const s = await connected({ pending: true });
    const first = s.service.check(s.project.id);
    await new Promise(resolve => setTimeout(resolve, 0));
    const second = await s.service.handle(s.token, { id: 2, method: 'tools/call', params: { name: 'execute_sql', arguments: { sql: 'SELECT 2' } } });
    expect(second?.result).toMatchObject({ isError: true });
    expect(s.sources).toHaveLength(1);
    s.access.release(); await first;
  });

  it('adds DBHub to private run configs for all three providers and composes revocation', async () => {
    const s = await setup();
    s.service.update(s.project.id, { dsn: 'mysql://reader:fixture@127.0.0.1/dev', readOnlyUser: true }, 'test');
    s.service.listening(12345);
    const agent = s.rt.agents.create({ name: 'Reader', role: 'Developer', provider: 'claude-code', preferredModel: null, fallbackModels: [] } as never, 'test');
    for (const provider of ['claude-code', 'codex', 'antigravity'] as const) {
      const found = await s.rt.mcp.forRun(s.project.id, { ...agent, provider }, s.repo, { mode: 'read_only', owner: { type: 'work_item', workItemId: 'item' } });
      expect(found.servers.some(server => server.name === DBHUB_NAME)).toBe(true);
      const configured = provider === 'claude-code' ? found.run?.claude?.definitions[DBHUB_NAME] : provider === 'codex' ? found.run?.define?.[DBHUB_NAME] : found.run?.antigravity?.servers?.[DBHUB_NAME];
      expect(configured).toBeDefined(); expect(JSON.stringify(configured)).not.toContain('fixture@');
      found.release?.();
    }
  });
});
