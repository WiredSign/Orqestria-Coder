import { afterEach, expect, it, vi } from 'vitest';
import { agentConnection, agentRpc } from '../src/agentCli.ts';
afterEach(() => vi.unstubAllGlobals());
it('requires credentials and a local HTTP or encrypted endpoint, never credentials in URL', () => {
  expect(() => agentConnection([], {})).toThrow();
  expect(() => agentConnection([], { ORQESTRIA_AGENT_URL: 'http://example.com/api/external/mcp', ORQESTRIA_AGENT_TOKEN: 'secret' })).toThrow();
  expect(() => agentConnection([], { ORQESTRIA_AGENT_URL: 'https://user:secret@example.com/mcp', ORQESTRIA_AGENT_TOKEN: 'secret' })).toThrow();
  expect(agentConnection([], { ORQESTRIA_AGENT_URL: 'http://127.0.0.1:4141/api/external/mcp', ORQESTRIA_AGENT_TOKEN: 'secret' })).toEqual({ url: 'http://127.0.0.1:4141/api/external/mcp', token: 'secret' });
});
it('forwards to the running app without following redirects or retrying a write', async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), { status: 200 }));
  vi.stubGlobal('fetch', fetcher);
  const connection = { url: 'http://127.0.0.1:4141/api/external/mcp', token: 'secret' }, body = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  expect(await agentRpc(connection, body)).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
  expect(fetcher).toHaveBeenCalledWith(connection.url, expect.objectContaining({ redirect: 'error', body: JSON.stringify(body), headers: expect.objectContaining({ Authorization: 'Bearer secret' }) }));
  fetcher.mockRejectedValue(new Error('uncertain network failure'));
  await expect(agentRpc(connection, body)).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(2);
});
