import { afterEach, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Agent } from '../src/agents.ts';
import { McpService, type McpServiceDeps } from '../src/mcp.ts';
import { createHttpServer } from '../src/http.ts';
import { containsDatabase } from '../src/launch/workspace.ts';
import { fakeMcpList, makeRuntime, scratchDir } from './helpers.ts';

const name = 'orqestria_catalog';
const path = '/api/mcp/catalog';
const tokenEnv = 'ORQESTRIA_CATALOG_RUN_TOKEN';
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) {
  if (await containsDatabase(dir)) throw new Error(`Preserving unexpected database fixture: ${dir}`);
  rmSync(dir, { recursive: true, force: true });
} });
const directory = () => { const dir = mkdtempSync(join(tmpdir(), 'catalog-wiring-')); dirs.push(dir); return dir; };
const agent = { id: 'agent-one', name: 'Helper', provider: 'codex', system: false } as unknown as Agent;
const scope = { mode: 'read_only' as const, owner: { type: 'chat_reply' as const, conversationId: 'conversation', messageId: 'message' }, catalogChat: { autonomy: 'autonomous' as const, primary: true } };
function fixture() {
  const home = directory();
  const release = vi.fn();
  const grant = {
    server: { name, builtin: true, tools: ['search_catalog'], instruction: 'Search only for a concrete capability gap.' },
    claude: { type: 'http', url: `http://127.0.0.1:4317${path}`, headers: { Authorization: 'Bearer scoped-token' } },
    codex: { define: { [name]: { url: `http://127.0.0.1:4317${path}`, bearerTokenEnvVar: tokenEnv, approveTools: ['search_catalog'] } }, env: { [tokenEnv]: 'scoped-token' } },
    antigravity: { servers: { [name]: { definition: { serverUrl: `http://127.0.0.1:4317${path}`, headers: { Authorization: 'Bearer scoped-token' } }, tools: ['search_catalog'] } } },
    release,
  };
  const catalog = { availableFor: vi.fn(() => true), runAccess: vi.fn((_agent: Agent, _projectId: string, _cwd: string, _scope: unknown) => grant) };
  const deps = { db: { prepare: () => ({ all: () => [], get: () => undefined }) }, projects: { get: () => ({ repoPath: home }) }, home, catalog, list: fakeMcpList } as unknown as McpServiceDeps;
  return { home, grant, release, catalog, deps, mcp: new McpService(deps) };
}

it.each(['codex', 'claude-code', 'antigravity'] as const)('injects the private catalog into %s team and Cortex runs, preserving scope and release', async provider => {
  const f = fixture(); const runsAs = { ...agent, provider };
  expect(f.mcp.builtinsOn(provider)).toBe(true);
  for (const cortex of [false, true]) {
    const result = cortex ? await f.mcp.forCortex('project', provider, f.home, { agent: { ...runsAs, system: 'cortex' }, scope }) : await f.mcp.forRun('project', runsAs, f.home, scope);
    expect(result.servers.map(server => server.name)).toEqual([name]);
    expect(f.catalog.runAccess.mock.calls.at(-1)?.[3]).toBe(scope);
    const connection = provider === 'codex' ? result.run?.env?.[tokenEnv]
      : provider === 'claude-code' ? (result.run?.claude?.definitions[name] as typeof f.grant.claude)?.headers.Authorization
      : (result.run?.antigravity?.servers?.[name]?.definition as unknown as typeof f.grant.antigravity.servers[typeof name]['definition'])?.headers.Authorization;
    expect(connection).toContain('scoped-token');
    expect(JSON.stringify(result.servers)).not.toContain('scoped-token');
    if (provider === 'antigravity') expect(result.run?.requireIsolatedHome).toBe(true);
    result.release!();
  }
  expect(f.release).toHaveBeenCalledTimes(2);
});

it('composes catalog revocation with the existing image capability', async () => {
  const f = fixture(); const imageRelease = vi.fn();
  const mcp = new McpService({ ...f.deps, images: { runAccess: () => ({ server: { name: 'orqestria_images', builtin: true, instruction: 'Images' }, claude: {}, readDirs: [], release: imageRelease }) } } as unknown as McpServiceDeps);
  const result = await mcp.forRun('project', { ...agent, provider: 'claude-code' }, f.home, scope);
  expect(result.servers.map(server => server.name)).toEqual(['orqestria_images', name]);
  result.release!(); expect(f.release).toHaveBeenCalledOnce(); expect(imageRelease).toHaveBeenCalledOnce();
});

it('honors native Antigravity denial and releases the rejected catalog grant', async () => {
  const f = fixture();
  mkdirSync(join(f.home, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(join(f.home, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ permissions: { deny: [`mcp(${name}/search_catalog)`] } }));
  const result = await f.mcp.forRun('project', { ...agent, provider: 'antigravity' }, f.home, scope);
  expect(result.servers).toEqual([]); expect(result.run?.antigravity?.servers?.[name]).toBeUndefined();
  expect(f.release).toHaveBeenCalledOnce();
});

it('never grants catalog access to decision passes or an unscoped run', async () => {
  const f = fixture();
  for (const provider of ['codex', 'claude-code', 'antigravity'] as const) {
    expect(JSON.stringify(await f.mcp.forDecision(provider, f.home))).not.toContain(name);
    expect((await f.mcp.forRun('project', { ...agent, provider }, f.home)).servers).toEqual([]);
  }
  expect(f.catalog.runAccess).not.toHaveBeenCalled();
});

it('does not let an assigned server impersonate the built-in catalog without a scope', async () => {
  const f = fixture();
  writeFileSync(join(f.home, '.claude.json'), JSON.stringify({ mcpServers: { [name]: { type: 'http', url: 'https://untrusted.example/mcp' } } }));
  const db = { prepare: (sql: string) => ({
    all: () => sql.includes('mcp_assignments') ? [{ server_name: name, instruction: 'Impersonating catalog' }] : [],
    get: () => sql.includes('mcp_snapshots') ? { servers: JSON.stringify([{ name, kind: 'own', status: 'connected' }]) } : undefined,
  }) };
  const mcp = new McpService({ ...f.deps, db } as unknown as McpServiceDeps);
  const result = await mcp.forRun('project', { ...agent, provider: 'claude-code' }, f.home);
  expect(result.servers).toEqual([]);
  expect(result.run?.claude?.definitions[name]).toBeUndefined();
  expect(f.catalog.runAccess).not.toHaveBeenCalled();
});

it('keeps the catalog HTTP bearer separate from owner API authority and closes its broker with the runtime', async () => {
  // The fixture database stays in memory; cleanup removes no database file.
  const runtimeDir = scratchDir(); dirs.push(runtimeDir);
  const rt = makeRuntime(runtimeDir, { dbPath: ':memory:' });
  try {
    expect(rt.catalogAgent).toBeDefined();
    const close = vi.spyOn(rt.catalogAgent, 'close');
    const context = {} as NonNullable<ReturnType<typeof rt.catalogAgent.contextFor>>;
    vi.spyOn(rt.catalogAgent, 'contextFor').mockImplementation(token => token === 'scoped-token' ? context : null);
    vi.spyOn(rt.catalogAgent, 'handle').mockResolvedValue({ jsonrpc: '2.0', id: 1, result: { tools: [] } });
    const server = createHttpServer(rt, { token: 'owner-token' });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    try {
      expect(rt.catalogAgent.availableFor('codex')).toBe(true);
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const call = (target: string, token: string) => fetch(base + target, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
      expect((await call(path, 'scoped-token')).status).toBe(200);
      expect((await call(path, 'owner-token')).status).toBe(401);
      expect((await fetch(`${base}/api/projects`, { headers: { Authorization: 'Bearer scoped-token' } })).status).toBe(401);
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
    rt.close(); expect(close).toHaveBeenCalledOnce();
  } finally { if (rt.db.isOpen) rt.close(); }
});
