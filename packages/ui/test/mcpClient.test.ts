import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError, MCP_SECRET_PLACEHOLDER, OrqestriaClient } from '../src/client/api';
import type { Context7Input, Context7View, McpInstall, McpInstallResult, McpLoadToolsError, McpPreview, McpRegistrySearch, McpServerSpec, McpToolPolicyView } from '../src/client/api';

interface Call { method: string; url: string; headers: Record<string, string>; body: unknown }

const original = globalThis.fetch;
let calls: Call[];
let answer: { status?: number; body: unknown };

beforeEach(() => {
  calls = [];
  answer = { body: {} };
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ method: init.method!, url, headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(init.body as string) : undefined });
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = original;
});

const client = () => new OrqestriaClient({ token: 'tok' });
const spec: McpServerSpec = { name: 'docs', kind: 'remote', url: 'https://docs.example.test/mcp', headers: [{ name: 'Authorization', value: '' }] };
const view: McpToolPolicyView = {
  policy: { provider: 'codex', serverName: 'docs', projectId: null, mode: 'all', allowed: [], tools: [{ name: 'search', description: '', readOnly: true }], listedAt: '2026-10-19T10:00:00.000Z' },
  installed: true,
  ownGrantWider: false,
};

describe('MCP install client calls', () => {
  it('searches the registry and fills from a README', async () => {
    const found: McpRegistrySearch = { hits: [{ id: 'io.example/docs', name: 'docs', description: '', options: [{ kind: 'remote', spec }] }] };
    answer = { body: found };
    await expect(client().searchMcpRegistry('docs')).resolves.toEqual(found);
    answer = { body: { error: 'not_github' } };
    await expect(client().readmeFillMcp('p/1', 'docs')).resolves.toEqual({ error: 'not_github' });
    expect(calls.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      { method: 'POST', url: '/api/mcp/registry-search', body: { query: 'docs' } },
      { method: 'POST', url: '/api/mcp/readme-fill', body: { input: 'docs', projectId: 'p/1' } },
    ]);
    expect(calls[0]!.headers).toMatchObject({ Authorization: 'Bearer tok', 'Content-Type': 'application/json' });
  });

  it('sends a filled secret to the preview as the placeholder the preview masks with', () => {
    // R25: a filled value goes as this placeholder, an unset row as '' (dropped there, as at install).
    expect(MCP_SECRET_PLACEHOLDER).toBe('••••');
  });

  it('asks for the preview of a spec for the chosen CLIs', async () => {
    const preview: McpPreview = { problems: [], commands: [{ provider: 'codex', command: 'codex mcp add docs --url https://docs.example.test/mcp', support: { ok: true } }] };
    answer = { body: preview };
    await expect(client().previewMcpInstall(spec, ['codex'])).resolves.toEqual(preview);
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/api/mcp/preview', body: { spec, providers: ['codex'] } });
  });

  it('installs, lists and removes', async () => {
    const results: McpInstallResult[] = [{ provider: 'codex', outcome: 'installed' }, { provider: 'antigravity', outcome: 'skipped', reason: 'Antigravity is not signed in' }];
    answer = { body: results };
    await expect(client().installMcp('p/1', { spec, providers: ['codex', 'antigravity'], source: 'registry', registryId: 'io.example/docs' })).resolves.toEqual(results);
    const installs: McpInstall[] = [{
      id: 'i 1', provider: 'codex', name: 'docs', scope: null, projectId: null, description: null, source: 'registry', registryId: 'io.example/docs', installedBy: 'user', installedAt: '2026-10-19T10:00:00.000Z',
    }];
    answer = { body: installs };
    await expect(client().mcpInstalls()).resolves.toEqual(installs);
    answer = { body: { provider: 'codex', outcome: 'removed' } };
    await expect(client().removeMcpInstall('p/1', 'i 1')).resolves.toEqual({ provider: 'codex', outcome: 'removed' });
    expect(calls.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      { method: 'POST', url: '/api/projects/p%2F1/mcp/install', body: { spec, providers: ['codex', 'antigravity'], source: 'registry', registryId: 'io.example/docs' } },
      { method: 'GET', url: '/api/mcp/installs', body: undefined },
      { method: 'DELETE', url: '/api/projects/p%2F1/mcp/installs/i%201', body: undefined },
    ]);
  });

  it('reads, loads and saves a server\'s tool policy', async () => {
    answer = { body: view };
    await expect(client().mcpToolPolicy('p1', 'codex', 'docs')).resolves.toEqual(view);
    await expect(client().loadMcpTools('p1', 'codex', 'docs')).resolves.toEqual(view);
    answer = { body: { error: 'auth' } };
    await expect(client().loadMcpTools('p1', 'claude-code', 'docs')).resolves.toEqual({ error: 'auth' });
    answer = { body: { error: 'not_approved' } };
    const notApproved: McpToolPolicyView | { error: McpLoadToolsError } = await client().loadMcpTools('p1', 'claude-code', 'docs');
    expect(notApproved).toEqual({ error: 'not_approved' });
    answer = { body: view };
    await expect(client().saveMcpToolPolicy('p1', 'antigravity', 'my_srv', { mode: 'choose', allowed: ['search'] })).resolves.toEqual(view);
    expect(calls.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      { method: 'GET', url: '/api/projects/p1/mcp/codex/docs/tools', body: undefined },
      { method: 'POST', url: '/api/projects/p1/mcp/codex/docs/tools/load', body: {} },
      { method: 'POST', url: '/api/projects/p1/mcp/claude-code/docs/tools/load', body: {} },
      { method: 'POST', url: '/api/projects/p1/mcp/claude-code/docs/tools/load', body: {} },
      { method: 'POST', url: '/api/projects/p1/mcp/antigravity/my_srv/tools', body: { mode: 'choose', allowed: ['search'] } },
    ]);
  });

  it('keeps the status and the message of a refused request', async () => {
    answer = { status: 400, body: { error: { code: 'validation_error', message: 'The name can use letters', details: { problems: ['name'] } } } };
    const refused = await client().installMcp('p1', { spec, providers: ['codex'], source: 'form' }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ApiError);
    expect(refused).toMatchObject({ status: 400, code: 'validation_error', message: 'The name can use letters', details: { problems: ['name'] } });
  });
});

describe('Context7 client calls', () => {
  const ready: Context7View = { enabled: true, providers: { 'claude-code': true, codex: true, antigravity: true }, hasApiKey: false, antigravity: { state: 'ready' } };

  it('reads the view', async () => {
    answer = { body: ready };
    await expect(client().context7()).resolves.toEqual(ready);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'GET', url: '/api/integrations/context7', body: undefined });
    expect(calls[0]!.headers).toMatchObject({ Authorization: 'Bearer tok' });
  });

  it('types every state Antigravity can be in, the failure with its text and the missing CLI without one', async () => {
    const states: Context7View['antigravity'][] = [
      { state: 'off' },
      { state: 'pending' },
      { state: 'ready' },
      { state: 'switched_off' },
      { state: 'not_installed' },
      { state: 'failed', error: 'Antigravity did not add Context7: boom' },
    ];
    for (const antigravity of states) {
      answer = { body: { ...ready, antigravity } };
      await expect(client().context7()).resolves.toEqual({ ...ready, antigravity });
    }
  });

  it('saves a change and returns the view it leaves', async () => {
    const left: Context7View = { ...ready, hasApiKey: true, providers: { ...ready.providers, codex: false } };
    answer = { body: left };
    const input: Context7Input = { enabled: true, providers: { codex: false }, apiKey: 'ctx7sk-test-key' };
    await expect(client().saveContext7(input)).resolves.toEqual(left);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/api/integrations/context7', body: { enabled: true, providers: { codex: false }, apiKey: 'ctx7sk-test-key' } });
    expect(calls[0]!.headers).toMatchObject({ Authorization: 'Bearer tok', 'Content-Type': 'application/json' });
  });

  it('sends only what the person changed, and null to remove the key', async () => {
    answer = { body: ready };
    await client().saveContext7({ enabled: false });
    await client().saveContext7({ providers: { antigravity: false } });
    await client().saveContext7({ apiKey: null });
    await client().saveContext7({});
    expect(calls.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      { method: 'POST', url: '/api/integrations/context7', body: { enabled: false } },
      { method: 'POST', url: '/api/integrations/context7', body: { providers: { antigravity: false } } },
      { method: 'POST', url: '/api/integrations/context7', body: { apiKey: null } },
      { method: 'POST', url: '/api/integrations/context7', body: {} },
    ]);
  });

  it('asks in the language of the page', async () => {
    answer = { body: ready };
    await client().context7();
    expect(calls[0]!.headers['Accept-Language']).toMatch(/^(en|hu|de)$/);
  });

  it('keeps the status and the message of a refused key', async () => {
    answer = { status: 400, body: { error: { code: 'validation_error', message: 'The API key cannot be empty', details: undefined } } };
    const refused = await client().saveContext7({ apiKey: ' ' }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ApiError);
    expect(refused).toMatchObject({ status: 400, code: 'validation_error', message: 'The API key cannot be empty' });
  });
});
