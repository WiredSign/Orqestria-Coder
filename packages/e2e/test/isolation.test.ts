/**
 * The harness must never run the person's real CLIs or installers. These calls reach the paths that
 * would: the model listing (`codex debug models`, `agy models`), the setup assistant's installer
 * (the vendors' scripts under bash) and its sign-in (a Terminal window), and the MCP install
 * feature's CLI commands, registry and README lookups, and tool listings, and the built-in
 * Context7's setup in Antigravity, and Publish's `vercel` and the `npm` that installs it, and its
 * domain checks (DNS, RDAP and a web server's certificate). With the harness's fakes they answer from fixed data
 * and start nothing.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { adapters, type ProviderId } from '@orqestria/providers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedDomains, seedPublishedRun, startApp, type App } from '../src/harness.ts';

let app: App;
beforeAll(async () => {
  app = await startApp();
});
afterAll(async () => {
  await app?.close();
});

async function api<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${app.url}${path}`, {
    method,
    headers: { Authorization: `Bearer ${app.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  expect(res.status).toBeLessThan(300);
  return (await res.json()) as T;
}

describe('the harness runs no real CLI or installer', () => {
  it.each(Object.keys(adapters) as ProviderId[])('lists the known models of %s instead of asking the CLI', async (provider) => {
    const list = await api<{ source: string; models: string[] }>('GET', `/api/providers/${provider}/models?refresh=1`);
    expect(list.source).toBe('fallback');
    expect(list.models).toEqual([...adapters[provider].knownModels]);
  });

  it('installs through the fake runner and checks the result with the fake probe', async () => {
    await api('POST', '/api/setup/install', { provider: 'codex' });
    await expect
      .poll(async () => (await api<{ state: string }>('GET', '/api/setup/install/codex')).state, { timeout: 10_000 })
      .toBe('succeeded');
    const job = await api<{ lines: string[]; exitCode: number }>('GET', '/api/setup/install/codex');
    expect(job.lines).toEqual(['Installing (browser test, nothing is downloaded)']);
    expect(job.exitCode).toBe(0);
  });

  it('signs in through the fake Terminal opener', async () => {
    const result = await api<{ opened: boolean; command: string }>('POST', '/api/setup/sign-in', { provider: 'codex' });
    expect(result).toMatchObject({ opened: true, command: 'codex login' });
  });

  it('reports Git from the fake run, not from this machine', async () => {
    const state = await api<{ git: { found: boolean; version: string | null; ok: boolean }; platform: string }>('GET', '/api/setup');
    expect(state.git).toEqual({ found: true, version: '2.45.1', ok: true });
    expect(state.platform).toBe('darwin');
  });

  it('searches the MCP registry and looks for a README through the fake fetch, not the network', async () => {
    const found = await api<{ hits: Array<{ id: string }> }>('POST', '/api/mcp/registry-search', { query: 'context7' });
    expect(found.hits.map((hit) => hit.id)).toContain('io.github.upstash/context7');
    // GitHub has nothing in the fake: the README is not found, and no CLI is asked to read one.
    expect(await api('POST', '/api/mcp/readme-fill', { input: 'github.com/example/tool', projectId: app.projectId })).toEqual({ error: 'not_found' });
    expect(app.cli.fetches.length).toBeGreaterThanOrEqual(2);
    expect(app.cli.fetches[0]).toMatch(/^https:\/\/registry\.modelcontextprotocol\.io\/v0\.1\/servers\?search=context7&/);
  });

  it('installs, lists tools and removes an MCP server through the fake runner, and starts no CLI', async () => {
    const before = app.cli.runs.length;
    const spec = { name: 'isolated-tool', kind: 'local', command: 'node', args: [{ value: 'server.js' }], env: [] };
    const [result] = await api<Array<{ provider: string; outcome: string }>>('POST', `/api/projects/${app.projectId}/mcp/install`, { spec, providers: ['codex'], source: 'form' });
    expect(result).toMatchObject({ provider: 'codex', outcome: 'installed' });
    expect(app.cli.runs.slice(before)).toEqual([{ binary: adapters.codex.binary, args: ['mcp', 'add', 'isolated-tool', '--', 'node', 'server.js'], cwd: expect.any(String) }]);

    // Codex's definition of the server comes from the fake `codex mcp get`; the tools from a server on loopback.
    const view = await api<{ policy: { tools: Array<{ name: string }> } }>('POST', `/api/projects/${app.projectId}/mcp/codex/contenttrail/tools/load`);
    expect(view.policy.tools.map((tool) => tool.name)).toEqual(['search_docs', 'get_page', 'save_note']);
    expect(app.cli.runs.at(-1)).toMatchObject({ args: ['mcp', 'get', 'contenttrail', '--json'] });

    const [install] = (await api<Array<{ id: string; name: string }>>('GET', '/api/mcp/installs')).filter((row) => row.name === 'isolated-tool');
    const removed = await api<{ outcome: string }>('DELETE', `/api/projects/${app.projectId}/mcp/installs/${install!.id}`);
    expect(removed.outcome).toBe('removed');
    expect(app.cli.runs.at(-1)).toMatchObject({ args: ['mcp', 'remove', 'isolated-tool'] });
  });

  it('sets Context7 up in Antigravity through the fake probe and list, and writes its grants to the harness home, not the person\'s', async () => {
    const before = app.cli.runs.length;
    const on = await api<{ antigravity: { state: string } }>('POST', '/api/integrations/context7', { enabled: true });
    // The fake list has a context7 of the person's in Antigravity: it is used as it is, so agy is asked to add nothing.
    expect(on.antigravity.state).toBe('ready');
    expect(app.cli.runs).toHaveLength(before);
    // Its two grants are in the harness's empty home (a sibling of the data folder), the only place the writer was pointed to.
    const grants = join(app.rt.config.home, '..', 'mcp-home', '.gemini', 'antigravity-cli', 'settings.json');
    const written = JSON.parse(readFileSync(grants, 'utf8')) as { permissions: { allow: string[] } };
    expect(written.permissions.allow).toEqual(['mcp(context7/resolve-library-id)', 'mcp(context7/query-docs)']);

    const off = await api<{ antigravity: { state: string } }>('POST', '/api/integrations/context7', { enabled: false });
    expect(off.antigravity.state).toBe('off');
    expect((JSON.parse(readFileSync(grants, 'utf8')) as { permissions: { allow: string[] } }).permissions.allow).toEqual([]);
    expect(app.cli.runs).toHaveLength(before);
  });

  it('finds no vercel and no npm for Publish, whatever is on this machine, and publishes through the scripted host', async () => {
    const tools = await api<Record<string, { installed: boolean; path: string | null }>>('GET', '/api/publish/tools');
    expect(tools.vercel).toMatchObject({ installed: false, path: null });
    // The install would run npm against the network; the harness's npm is not there, so the job fails at once.
    const job = await api<{ id: string }>('POST', '/api/publish/tools/vercel/install');
    await expect
      .poll(async () => (await api<{ state: string }>('GET', `/api/publish/installs/${job.id}`)).state, { timeout: 10_000 })
      .toBe('failed');
    expect((await api<{ error: { reason: string } }>('GET', `/api/publish/installs/${job.id}`)).error.reason).toBe('tool_missing');
    // A publish goes to the scripted host: it is the one that was asked, step by step, and no process was started for it.
    expect(app.publishHost.applied).toEqual([]);
    await seedPublishedRun(app);
    expect(app.publishHost.applied.map((call) => call.key)).toEqual(['vercel.preflight', 'vercel.project', 'vercel.upload', 'vercel.release', 'vercel.verify']);
  });

  it('asks no DNS, RDAP or web server about a domain: the checks are the harness\'s, and no loop runs by itself', async () => {
    const overview = await api<{ targets: Array<{ id: string }> }>('GET', `/api/projects/${app.projectId}/publish`);
    const targetId = overview.targets[0]!.id;
    expect(app.domainAsked).toEqual([]);
    // Two seeded domains whose next check is due: a loop that ran by itself would ask for them.
    seedDomains(app, targetId);
    // The zone lookup fails as an unreachable network would, so the domain is added as one that could not be checked.
    const binding = await api<{ id: string; facts: unknown }>('POST', '/api/domain-bindings', { targetId, domain: 'isolated.hu' });
    expect(app.domainAsked).toEqual(['zone isolated.hu']);
    expect(binding.facts).toBeNull();
    // Check Again looks the facts up again: it asks the harness's detection, which fails the same way.
    await api('POST', `/api/domain-bindings/${binding.id}/verify`, {});
    await app.rt.publish.idle();
    expect(app.domainAsked).toEqual(['zone isolated.hu', 'detect isolated.hu']);
    expect((await api<{ detection: string }>('GET', `/api/domain-bindings/${binding.id}`)).detection).toBe('could_not_check');
    // A round driven by hand asks the DNS check of the two due domains, and not the web server: DNS is not ok.
    const before = app.domainAsked.length;
    await app.rt.publish.checkDomains();
    expect(app.domainAsked.slice(before).sort()).toEqual(['dns kisbolt.hu', 'dns pelda.hu']);
  });
});
