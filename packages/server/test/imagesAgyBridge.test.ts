/**
 * The stdio bridge Antigravity starts for the image tool (images/agyBridge.ts), run as agy runs it: a
 * child process of its own, newline-delimited JSON-RPC on its stdin and stdout. It answers everything but
 * a tool call itself, the tool list included, and hands each tool call to Orqestria. A small HTTP server on
 * loopback stands in for Orqestria's `/api/mcp/images`; nothing else is reached.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleImagesMcp } from '../src/images/mcpServer.ts';
import type { ImageRunContext, ImageService } from '../src/images/service.ts';
import { imageToolsFor } from '../src/images/tools.ts';

const BRIDGE = fileURLToPath(new URL('../src/images/agyBridge.ts', import.meta.url));
/** A run's token: easy to find wherever it should not be. */
const TOKEN = 'run-token-SENTINEL-7f3c9a1e-do-not-print';

const children: ChildProcessWithoutNullStreams[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** One request the stand-in server got: its headers and its body as sent. */
interface Received {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage['headers'];
  body: string;
}

type Answer = (message: { id?: unknown; method?: string }, res: ServerResponse) => void | Promise<void>;

/** The stand-in for Orqestria's image endpoint: it records each request and lets `answer` reply to it. */
async function standIn(answer: Answer) {
  const received: Received[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body });
      void answer(JSON.parse(body) as { id?: unknown; method?: string }, res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/mcp/images`;
  return { server, received, url };
}

const json = (res: ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value, null, 2));
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The bridge as agy starts it, with `env` over an environment that has neither of its two variables. */
function bridge(env: Record<string, string>) {
  const base = { ...process.env };
  delete base.ORQESTRIA_IMAGES_URL;
  delete base.ORQESTRIA_IMAGES_TOKEN;
  const child = spawn(process.execPath, [BRIDGE], { env: { ...base, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  const lines = () => stdout.split('\n').filter((line) => line !== '');
  return {
    child,
    exited,
    send: (message: unknown) => child.stdin.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`),
    /** The answers so far, each parsed: every line of stdout is one JSON-RPC message. */
    answers: () => lines().map((line) => JSON.parse(line) as Record<string, unknown>),
    /** Waits until stdout has `count` lines. */
    until: (count: number) => vi.waitFor(() => expect(lines().length).toBeGreaterThanOrEqual(count), { timeout: 5_000 }),
    stdout: () => stdout,
    stderr: () => stderr,
    close: () => child.stdin.end(),
  };
}

const initialize = (id: number, protocolVersion = '2025-06-18') => ({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name: 'agy', version: '1.4.4' } } });
const SERVER_INFO = { name: 'orqestria_images', version: '0.1.0' };
const CALL_RESULT = { content: [{ type: 'text', text: '{"images":[]}' }], structuredContent: { images: [], missing: 0 } };
const call = (id: number | string, name = 'generate_image') => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { prompt: 'A red fox' } } });
/** Both tools, as the endpoint lists them to a run that may write: what every agy start caches, whoever started it. */
const EVERY_TOOL = imageToolsFor('workspace_write');

describe('the Antigravity bridge of the image tool, in a run Orqestria started', () => {
  it("answers initialize, the tool list and a ping itself, and hands each tool call to the endpoint with the run's token, past its keep-alives", async () => {
    const api = await standIn(async (message, res) => {
      // A tool call: the head at once, keep-alive comments while the job runs, then one message event in two pieces.
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.flushHeaders();
      for (let i = 0; i < 3; i++) {
        res.write(': keep-alive\n\n');
        await sleep(40);
      }
      const event = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: CALL_RESULT })}\n\n`;
      res.write(event.slice(0, 25));
      await sleep(20);
      res.end(event.slice(25));
    });
    const b = bridge({ ORQESTRIA_IMAGES_URL: api.url, ORQESTRIA_IMAGES_TOKEN: TOKEN });

    b.send(initialize(1));
    b.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    b.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    b.send({ jsonrpc: '2.0', id: 3, method: 'ping' });
    await b.until(3);
    b.send(call('call-4'));
    await b.until(4);

    expect(b.answers()).toEqual([
      { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: SERVER_INFO } },
      // Both tools, the endpoint's own definitions: agy caches what a start lists for every run on the machine.
      { jsonrpc: '2.0', id: 2, result: { tools: EVERY_TOOL } },
      { jsonrpc: '2.0', id: 3, result: {} },
      { jsonrpc: '2.0', id: 'call-4', result: CALL_RESULT },
    ]);
    // Only the call reached the endpoint, as it was written, with the run's token and both answer types accepted.
    expect(api.received.map((r) => JSON.parse(r.body))).toEqual([call('call-4')]);
    const [sent] = api.received;
    expect(sent).toMatchObject({ method: 'POST', url: '/api/mcp/images' });
    expect(sent!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(sent!.headers['content-type']).toBe('application/json');
    expect(sent!.headers.accept).toBe('application/json, text/event-stream');

    b.close();
    expect(await b.exited).toBe(0);
    expect(b.stdout()).not.toContain(TOKEN);
    expect(b.stderr()).toBe('');
  });

  it('answers a quick message while a tool call still runs, each under its own id', async () => {
    let finish: (() => void) | undefined;
    const api = await standIn(async (message, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
      res.write(': keep-alive\n\n');
      finish = () => res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: CALL_RESULT })}\n\n`);
    });
    const b = bridge({ ORQESTRIA_IMAGES_URL: api.url, ORQESTRIA_IMAGES_TOKEN: TOKEN });
    b.send(call(7));
    await vi.waitFor(() => expect(finish).toBeDefined());
    b.send({ jsonrpc: '2.0', id: 8, method: 'ping' });
    await b.until(1);
    expect(b.answers()).toEqual([{ jsonrpc: '2.0', id: 8, result: {} }]);
    finish!();
    await b.until(2);
    expect(b.answers()[1]).toEqual({ jsonrpc: '2.0', id: 7, result: CALL_RESULT });
  });

  it('gives up a call that still runs when agy closes its input, and ends at once', async () => {
    const api = await standIn((_message, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
      res.write(': keep-alive\n\n');
    });
    const b = bridge({ ORQESTRIA_IMAGES_URL: api.url, ORQESTRIA_IMAGES_TOKEN: TOKEN });
    b.send(call(1));
    await vi.waitFor(() => expect(api.received).toHaveLength(1));
    const started = Date.now();
    b.close();
    expect(await b.exited).toBe(0);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(b.stdout()).toBe('');
  });

  it('answers a call the endpoint refused, could not finish or could not be reached as a tool error the agent reads, never with the token', async () => {
    const api = await standIn((message, res) => {
      const { id } = message;
      if (id === 1) return json(res, 401, { error: { code: 'unauthorized', message: 'The token is not valid' } });
      // A JSON-RPC answer the endpoint gives with an HTTP error status goes through as it is.
      if (id === 2) return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      // A stream that ends without its message, and an answer that is not JSON.
      if (id === 3) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        return void res.end(': keep-alive\n\n');
      }
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('boom');
    });
    const b = bridge({ ORQESTRIA_IMAGES_URL: api.url, ORQESTRIA_IMAGES_TOKEN: TOKEN });
    for (const id of [1, 2, 3, 4]) {
      b.send(call(id));
      await b.until(id);
    }
    const toolError = (id: number, text: unknown) => ({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text }] } });
    expect(b.answers()).toEqual([
      toolError(1, expect.stringContaining('The token is not valid')),
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
      toolError(3, expect.any(String)),
      toolError(4, expect.stringContaining('500')),
    ]);

    // Orqestria is gone (the run outlived the server): a tool error too.
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    b.send(call(5));
    await b.until(5);
    expect(b.answers()[4]).toEqual(toolError(5, expect.stringContaining('ECONNREFUSED')));

    b.close();
    expect(await b.exited).toBe(0);
    expect(b.stdout()).not.toContain(TOKEN);
    expect(b.stderr()).not.toContain(TOKEN);
  });
});

describe('the Antigravity bridge of the image tool, in any other agy run', () => {
  it('lists every tool all the same, so agy keeps their definitions, but refuses a call and reaches nothing: without its variables or with one alone', async () => {
    const api = await standIn((_message, res) => json(res, 500, {}));
    const envs: Array<Record<string, string>> = [{}, { ORQESTRIA_IMAGES_URL: api.url }, { ORQESTRIA_IMAGES_TOKEN: TOKEN }];
    for (const env of envs) {
      const b = bridge(env);
      b.send(initialize(1));
      b.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      b.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      b.send(call(3, 'save_image'));
      b.send({ jsonrpc: '2.0', id: 4, method: 'ping' });
      b.send({ jsonrpc: '2.0', id: 5, method: 'resources/list' });
      b.send('this is not JSON');
      b.send('[]');
      await b.until(7);
      expect(b.answers(), JSON.stringify(env)).toEqual([
        { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: SERVER_INFO } },
        { jsonrpc: '2.0', id: 2, result: { tools: EVERY_TOOL } },
        { jsonrpc: '2.0', id: 3, result: { isError: true, content: [{ type: 'text', text: 'The orqestria_images tool works only inside agent runs Orqestria starts.' }] } },
        { jsonrpc: '2.0', id: 4, result: {} },
        { jsonrpc: '2.0', id: 5, error: { code: -32601, message: 'Method not found: resources/list' } },
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
        { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
      ]);
      b.close();
      expect(await b.exited).toBe(0);
      expect(b.stderr()).toBe('');
      expect(b.stdout()).not.toContain(TOKEN);
    }
    expect(api.received).toEqual([]);
  });

  it('answers initialize as the image endpoint does, for every protocol version a client may ask for, with a token or without', async () => {
    const versions = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25', '2099-01-01', undefined];
    const request = (i: number, version: string | undefined) => ({ jsonrpc: '2.0', id: i, method: 'initialize', params: version === undefined ? {} : { protocolVersion: version } });
    const expected = await Promise.all(versions.map((version, i) => handleImagesMcp({} as ImageService, {} as ImageRunContext, request(i, version))));
    const api = await standIn((_message, res) => json(res, 500, {}));
    const envs: Array<Record<string, string>> = [{}, { ORQESTRIA_IMAGES_URL: api.url, ORQESTRIA_IMAGES_TOKEN: TOKEN }];
    for (const env of envs) {
      const b = bridge(env);
      for (const [i, version] of versions.entries()) b.send(request(i, version));
      await b.until(versions.length);
      expect(b.answers()).toEqual(expected);
    }
    expect(api.received).toEqual([]);
  });
});
