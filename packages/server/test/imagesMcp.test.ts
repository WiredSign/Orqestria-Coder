/**
 * The image tools of the built-in `orqestria_images` MCP server, over the real HTTP server: who may
 * call them (only a run, with the token minted for it), what they list, how a call and a refusal
 * answer, and the protocol details a CLI relies on. No Codex runs here: a fake engine writes small
 * PNGs, as the real one leaves them in its job folder.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- JSON-RPC answers are asserted field by field */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { m, verbatim } from '@orqestria/i18n';
import type { TaskMode } from '@orqestria/providers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import type { ImageEngine, ImageFailure, ImageJob, ImageJobResult } from '../src/images/engine.ts';
import { IMAGES_MCP_PATH } from '../src/images/mcpServer.ts';
import type { ImageRunContext } from '../src/images/service.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, fakeListModels, fakeProbe, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0)) await close();
  for (const rt of runtimes.splice(0)) {
    await rt.chat.idle();
    await rt.orchestrator.waitForIdle();
    rt.close();
  }
  if (dir) cleanup(dir);
  dir = undefined;
});

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

/** Writes the pictures a job asks for into a folder of its own, as the real engine leaves them. */
class FakeEngine implements ImageEngine {
  readonly jobs: ImageJob[] = [];
  disposed = 0;
  /** How many of the pictures asked for come back (all by default), why the rest did not, Codex's last message, and what makes the job throw. */
  answer: { made?: number; failure?: ImageFailure; message?: string; fail?: Error } = {};
  /** While set, every job waits for it before it answers. */
  hold: Promise<void> | null = null;
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  async generate(job: ImageJob): Promise<ImageJobResult> {
    this.jobs.push(job);
    if (this.hold) await this.hold;
    if (this.answer.fail) throw this.answer.fail;
    const folder = join(this.root, randomUUID());
    mkdirSync(folder, { recursive: true });
    const made = Math.min(this.answer.made ?? job.count, job.count);
    const images = Array.from({ length: made }, (_, i) => {
      const path = join(folder, `image-${i + 1}.png`);
      writeFileSync(path, Buffer.concat([PNG, Buffer.from(randomUUID())]));
      return { path, mime: 'image/png' as const };
    });
    return {
      images,
      missing: job.count - made,
      failure: made < job.count ? this.answer.failure ?? 'failed' : null,
      message: this.answer.message ?? null,
      dispose: async () => {
        this.disposed += 1;
        rmSync(folder, { recursive: true, force: true });
      },
    };
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface Answer { status: number; headers: Headers; text: string; body: any }

/** The data of the one `message` event of an event stream: its JSON-RPC answer. */
function messageOf(stream: string): string {
  const events = stream.split('\n\n').filter((event) => event.startsWith('event: message\n'));
  expect(events).toHaveLength(1);
  return events[0]!.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)).join('\n');
}

/**
 * A runtime whose Codex is signed in with ChatGPT (as the last probe found it) behind the real HTTP
 * server, with a project and a work item. `mint(mode)` gives the token of a run on that work item.
 */
async function setup() {
  dir = scratchDir();
  const providers = new ProviderHealthService({
    cwd: dir,
    ttlMs: 0,
    probeFn: async (adapter, cwd) => (adapter.id === 'codex'
      ? { provider: 'codex', installed: true, version: 'test', auth: { state: 'logged_in', method: 'ChatGPT', source: 'test' } }
      : fakeProbe!(adapter, cwd)),
    listModelsFn: fakeListModels!,
  });
  const engine = new FakeEngine(join(dir, 'jobs'));
  const rt = makeRuntime(dir, {}, { providers, imageEngine: engine });
  runtimes.push(rt);
  await rt.providers.get();
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo, name: 'Demo' }, 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Landing page' }, 'test');
  const apiToken = loadOrCreateToken(rt.config.tokenPath);
  const server = createHttpServer(rt, { token: apiToken, defaultHome: join(dir, 'the-default-home') });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => closeServer(server));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  const mint = (mode: TaskMode = 'workspace_write') => {
    const ctx: ImageRunContext = { mode, owner: { type: 'work_item', workItemId: item.id }, projectId: project.id, agentId: 'agent-iris', agentName: 'Iris', cwd: repo };
    return rt.images.mint(ctx);
  };
  /** One request to the images path; `token` null sends no Authorization header. */
  const send = async (token: string | null, body: unknown, init: { method?: string; headers?: Record<string, string>; raw?: string; signal?: AbortSignal } = {}): Promise<Answer> => {
    const method = init.method ?? 'POST';
    const res = await fetch(`${base}${IMAGES_MCP_PATH}`, {
      method,
      headers: { ...(token === null ? {} : { Authorization: `Bearer ${token}` }), 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...init.headers },
      ...(method === 'GET' ? {} : { body: init.raw ?? JSON.stringify(body) }),
      ...(init.signal ? { signal: init.signal } : {}),
    });
    const text = await res.text();
    // A tools/call the client takes as an event stream answers in its one message event.
    const data = res.headers.get('content-type')?.startsWith('text/event-stream') ? messageOf(text) : text;
    return { status: res.status, headers: res.headers, text, body: data ? JSON.parse(data) : null };
  };
  const rpc = (token: string, method: string, params?: unknown, id: number = 1) => send(token, { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
  const call = (token: string, name: string, args: unknown) => rpc(token, 'tools/call', { name, arguments: args });
  return { rt, engine, project, item, repo, apiToken, server, port, base, mint, send, rpc, call };
}

const closeServer = (http: Server) => new Promise<void>((resolve) => {
  http.closeAllConnections();
  http.close(() => resolve());
});

/** A request with headers a test sets itself (fetch will not send a foreign Host). */
function raw(port: number, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: IMAGES_MCP_PATH, method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
  });
}

describe('who may call the image tools', () => {
  it('answers only a live run token', async () => {
    const f = await setup();
    const run = f.mint();
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };

    expect((await f.send(run.token, ping)).status).toBe(200);

    expect((await f.send(null, ping)).status).toBe(401);
    expect((await f.send('not-a-token-of-any-run', ping)).status).toBe(401);
    expect((await f.send('', ping)).status).toBe(401);
    // The person's own API token is no key to a run's tools.
    expect((await f.send(f.apiToken, ping)).status).toBe(401);
    // Only the Bearer scheme counts.
    expect((await f.send(null, ping, { headers: { Authorization: `Basic ${run.token}` } })).status).toBe(401);
    expect((await f.send(null, ping, { headers: { Authorization: run.token } })).status).toBe(401);

    run.release();
    const released = await f.send(run.token, ping);
    expect(released.status).toBe(401);
    expect(released.text).not.toContain(run.token);
    // Nothing but a refusal went out, and no job started.
    expect(f.engine.jobs).toEqual([]);
  });

  it('opens nothing else with a run token', async () => {
    const f = await setup();
    const run = f.mint();
    for (const path of ['/api/projects', '/api/integrations/images']) {
      const res = await fetch(`${f.base}${path}`, { headers: { Authorization: `Bearer ${run.token}` } });
      expect(res.status, path).toBe(401);
    }
    const mcp = await fetch(`${f.base}/api/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${run.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(mcp.status).toBe(401);
  });

  it('keeps the Host and Origin checks of the rest of the API', async () => {
    const f = await setup();
    const run = f.mint();
    const own = `127.0.0.1:${f.port}`;
    expect(await raw(f.port, { Host: own, Authorization: `Bearer ${run.token}` })).toBe(200);
    expect(await raw(f.port, { Host: 'evil.example:80', Authorization: `Bearer ${run.token}` })).toBe(403);
    expect(await raw(f.port, { Host: own, Origin: 'https://evil.example', Authorization: `Bearer ${run.token}` })).toBe(403);
  });
});

describe('the protocol', () => {
  it('echoes a supported protocol version', async () => {
    const f = await setup();
    const run = f.mint();
    for (const version of ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']) {
      const res = await f.rpc(run.token, 'initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'test', version: '1' } });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/^application\/json/);
      expect(res.body.result.protocolVersion).toBe(version);
    }
    const unknown = await f.rpc(run.token, 'initialize', { protocolVersion: '1999-01-01', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    expect(unknown.body.result.protocolVersion).toBe('2025-06-18');
    const none = await f.rpc(run.token, 'initialize', {});
    expect(none.body.result.protocolVersion).toBe('2025-06-18');
    expect(unknown.body).toEqual({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'orqestria_images', version: expect.any(String) } } });
  });

  it('answers a notification with 202 and other methods with 405', async () => {
    const f = await setup();
    const run = f.mint();
    const note = await f.send(run.token, { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(note.status).toBe(202);
    expect(note.text).toBe('');

    for (const method of ['GET', 'DELETE', 'PUT']) {
      const res = await f.send(run.token, null, { method });
      expect(res.status, method).toBe(405);
      expect(res.headers.get('allow'), method).toBe('POST');
    }
    // Without a token there is no answer to read, whatever the method.
    expect((await f.send(null, null, { method: 'GET' })).status).toBe(401);
  });

  it('answers ping and an unknown method', async () => {
    const f = await setup();
    const run = f.mint();
    expect((await f.rpc(run.token, 'ping', undefined, 7)).body).toEqual({ jsonrpc: '2.0', id: 7, result: {} });
    expect((await f.rpc(run.token, 'resources/list', undefined, 8)).body).toMatchObject({ jsonrpc: '2.0', id: 8, error: { code: -32601 } });
  });

  it('answers a body that is not JSON-RPC with a JSON-RPC error', async () => {
    const f = await setup();
    const run = f.mint();
    const broken = await f.send(run.token, null, { raw: '{"jsonrpc":' });
    expect(broken.status).toBe(400);
    expect(broken.body).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: expect.any(String) } });
    const empty = await f.send(run.token, null, { raw: '' });
    expect(empty.status).toBe(400);
    expect(empty.body.error.code).toBe(-32700);
    for (const body of ['5', 'null', '[]', '"ping"']) {
      const res = await f.send(run.token, null, { raw: body });
      expect(res.status, body).toBe(200);
      expect(res.body, body).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32600, message: expect.any(String) } });
    }
    expect((await f.send(run.token, { jsonrpc: '2.0', id: 3 })).body).toMatchObject({ id: 3, error: { code: -32600 } });
  });

  it('refuses a body above the size limit and keeps serving', async () => {
    const f = await setup();
    const run = f.mint();
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'generate_image', arguments: { prompt: 'x'.repeat(2 * 1024 * 1024) } } });
    // The server drops the connection once the body outgrows the limit, so the client may see an error instead of a 413.
    const outcome = await f.send(run.token, null, { raw: big }).then((res) => res.status, () => 'dropped');
    expect([413, 'dropped']).toContain(outcome);
    expect(f.engine.jobs).toEqual([]);
    expect((await f.rpc(run.token, 'ping')).status).toBe(200);
  });
});

describe('the tools', () => {
  it('lists save_image only to runs that may write', async () => {
    const f = await setup();
    const reading = f.mint('read_only');
    const writing = f.mint('workspace_write');

    const readTools = (await f.rpc(reading.token, 'tools/list')).body.result.tools;
    expect(readTools.map((tool: any) => tool.name)).toEqual(['generate_image']);
    const writeTools = (await f.rpc(writing.token, 'tools/list')).body.result.tools;
    expect(writeTools.map((tool: any) => tool.name)).toEqual(['generate_image', 'save_image']);

    const generate = writeTools[0];
    expect(generate.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true });
    expect(generate.description).toEqual(expect.any(String));
    expect(generate.description).not.toContain('\n');
    expect(generate.inputSchema).toMatchObject({
      type: 'object',
      required: ['prompt'],
      properties: {
        prompt: { type: 'string' },
        shape: { type: 'string', enum: ['landscape', 'portrait', 'square'] },
        transparent: { type: 'boolean' },
        count: { type: 'integer', minimum: 1, maximum: 4 },
        references: { type: 'array', items: { type: 'string' }, maxItems: 8 },
      },
    });
    const save = writeTools[1];
    expect(save.annotations).toEqual({ readOnlyHint: false, destructiveHint: false });
    expect(save.description).toEqual(expect.any(String));
    expect(save.description).not.toContain('\n');
    expect(save.inputSchema).toMatchObject({ type: 'object', required: ['attachmentId', 'path'], properties: { attachmentId: { type: 'string' }, path: { type: 'string' } } });
    // An image is named by its attachmentId or by the path it was returned or listed with.
    expect(save.inputSchema.properties.attachmentId.description).toMatch(/attachmentId.*path/);
    // A run that only reads gets the same generate_image.
    expect(readTools).toEqual([generate]);
  });

  it('makes images through tools/call', async () => {
    const f = await setup();
    const run = f.mint();
    const res = await f.call(run.token, 'generate_image', { prompt: 'Blue hero background', shape: 'square', count: 2 });

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(1);
    const result = res.body.result;
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent.missing).toBe(0);
    expect(result.structuredContent.images).toHaveLength(2);
    const [first] = result.structuredContent.images;
    expect(first).toEqual({ attachmentId: expect.any(String), name: 'blue-hero-background-1.png', path: expect.any(String) });
    expect(existsSync(first.path)).toBe(true);
    // The text is the same JSON, for a client that reads only content.
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe('text');
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);

    expect(f.engine.jobs).toEqual([{ prompt: 'Blue hero background', shape: 'square', transparent: false, count: 2, references: [], signal: expect.any(AbortSignal) }]);
    // The pictures sit beside the work item, whatever the agent says in its answer.
    expect(f.rt.attachments.forOwner('work_item', f.item.id).map((a) => a.id)).toEqual(result.structuredContent.images.map((image: any) => image.attachmentId));
  });

  it('saves an image into the project of a writing run', async () => {
    const f = await setup();
    const run = f.mint();
    const made = (await f.call(run.token, 'generate_image', { prompt: 'Logo' })).body.result.structuredContent.images[0];
    const saved = await f.call(run.token, 'save_image', { attachmentId: made.attachmentId, path: 'public/img/logo' });
    expect(saved.body.result.isError).toBeUndefined();
    expect(saved.body.result.structuredContent).toEqual({ path: join('public', 'img', 'logo.png') });
    expect(JSON.parse(saved.body.result.content[0].text)).toEqual(saved.body.result.structuredContent);
    expect(existsSync(join(f.repo, 'public', 'img', 'logo.png'))).toBe(true);
  });

  it('returns a refusal as a tool error', async () => {
    const f = await setup();
    const run = f.mint();
    f.engine.answer = { made: 0, failure: 'refused', message: 'The image request was refused by the safety system.' };
    const res = await f.call(run.token, 'generate_image', { prompt: 'Hero' });

    // A refusal is the tool's answer, not a protocol failure.
    expect(res.status).toBe(200);
    expect(res.body.error).toBeUndefined();
    expect(res.body.result.isError).toBe(true);
    expect(res.body.result.content).toEqual([{ type: 'text', text: m.srv_mcp_images_codex_said({ reason: m.srv_mcp_images_refused(), message: verbatim('The image request was refused by the safety system.') }) }]);
    expect(f.rt.attachments.forOwner('work_item', f.item.id)).toEqual([]);

    // Every other refusal of the service comes the same way, in words.
    const bad = await f.call(run.token, 'generate_image', { prompt: 'Hero', count: 9 });
    expect(bad.body.result).toEqual({ isError: true, content: [{ type: 'text', text: m.srv_mcp_images_count() }] });
    const noPrompt = await f.call(run.token, 'generate_image', {});
    expect(noPrompt.body.result).toEqual({ isError: true, content: [{ type: 'text', text: m.srv_mcp_images_prompt() }] });
    const badShape = await f.call(run.token, 'generate_image', { prompt: 'Hero', shape: { wide: true } });
    expect(badShape.body.result).toEqual({ isError: true, content: [{ type: 'text', text: m.srv_mcp_images_shape() }] });
    const noArguments = await f.rpc(run.token, 'tools/call', { name: 'generate_image' });
    expect(noArguments.body.result.isError).toBe(true);
  });

  it('refuses save_image to a run that only reads, though it is not listed', async () => {
    const f = await setup();
    const run = f.mint('read_only');
    const made = (await f.call(run.token, 'generate_image', { prompt: 'Logo' })).body.result.structuredContent.images[0];
    const res = await f.call(run.token, 'save_image', { attachmentId: made.attachmentId, path: 'logo.png' });
    expect(res.body.result).toEqual({ isError: true, content: [{ type: 'text', text: m.srv_mcp_images_save_read_only() }] });
    expect(existsSync(join(f.repo, 'logo.png'))).toBe(false);
  });

  it('answers an unknown tool and an unexpected failure as tool errors, without a stack', async () => {
    const f = await setup();
    const run = f.mint();
    const unknown = await f.call(run.token, 'delete_everything', {});
    expect(unknown.status).toBe(200);
    expect(unknown.body.error).toBeUndefined();
    expect(unknown.body.result).toEqual({ isError: true, content: [{ type: 'text', text: m.srv_mcp_internal_unknown_tool({ name: 'delete_everything' }) }] });
    const nameless = await f.rpc(run.token, 'tools/call', {});
    expect(nameless.body.result.isError).toBe(true);

    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    f.engine.answer = { fail: new Error('codex exploded') };
    const failed = await f.call(run.token, 'generate_image', { prompt: 'Hero' });
    expect(failed.status).toBe(200);
    expect(failed.body.error).toBeUndefined();
    expect(failed.body.result).toEqual({ isError: true, content: [{ type: 'text', text: 'codex exploded' }] });
    expect(failed.text).not.toContain('    at ');
    // The server's own log keeps the full error.
    expect(logged).toHaveBeenCalledOnce();
  });

  it('lets a generation finish after its caller has gone', async () => {
    const f = await setup();
    const run = f.mint();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const gate = deferred();
    f.engine.hold = gate.promise;

    const caller = new AbortController();
    const pending = f.call(run.token, 'generate_image', { prompt: 'Hero' });
    const gone = f.send(run.token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'generate_image', arguments: { prompt: 'Banner' } } }, { signal: caller.signal }).catch((error: Error) => error.name);
    await vi.waitFor(() => expect(f.engine.jobs).toHaveLength(2));
    caller.abort();
    expect(await gone).toBe('AbortError');

    // The call that stayed gets its pictures, and so does the owner for the one that left.
    gate.resolve();
    expect((await pending).body.result.structuredContent.images).toHaveLength(1);
    await vi.waitFor(() => expect(f.rt.attachments.forOwner('work_item', f.item.id)).toHaveLength(2));
    await vi.waitFor(() => expect(f.engine.disposed).toBe(2));
    await new Promise((resolve) => setImmediate(resolve));
    expect(logged).not.toHaveBeenCalled();
  });
});

/** A tools/call read as it arrives: the head of the answer, then each piece of its body. */
function openCall(port: number, token: string, args: object) {
  const chunks: string[] = [];
  let ended = false;
  const request = httpRequest({
    host: '127.0.0.1', port, path: IMAGES_MCP_PATH, method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
  });
  const head = new Promise<IncomingMessage>((resolve, reject) => {
    request.on('response', (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => chunks.push(chunk));
      res.on('end', () => (ended = true));
      res.on('error', () => undefined);
      resolve(res);
    });
    request.on('error', reject);
  });
  request.end(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'generate_image', arguments: args } }));
  return { head, text: () => chunks.join(''), ended: () => ended, leave: () => request.destroy() };
}

/** Waits on real time: the tests below fake only setInterval, and vi.waitFor would move the fake clock. */
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(condition()).toBe(true);
}

describe('a call that takes minutes', () => {
  const KEEP_ALIVE = ': keep-alive\n\n';

  it('answers as an event stream at once, with a keep-alive every 15 seconds, then the answer', async () => {
    const f = await setup();
    const run = f.mint();
    const gate = deferred();
    f.engine.hold = gate.promise;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const call = openCall(f.port, run.token, { prompt: 'Hero' });
      // The head comes before the image: a client that waits for it is not left waiting minutes.
      const head = await call.head;
      expect(head.statusCode).toBe(200);
      expect(head.headers['content-type']).toBe('text/event-stream');
      expect(head.headers['cache-control']).toBe('no-cache');
      await until(() => f.engine.jobs.length === 1);
      expect(call.text()).toBe('');
      vi.advanceTimersByTime(15_000);
      await until(() => call.text() === KEEP_ALIVE);
      vi.advanceTimersByTime(30_000);
      await until(() => call.text() === KEEP_ALIVE.repeat(3));

      gate.resolve();
      await until(call.ended);
      const text = call.text();
      expect(text.startsWith(`${KEEP_ALIVE.repeat(3)}event: message\ndata: `)).toBe(true);
      expect(text.endsWith('\n\n')).toBe(true);
      const answer = JSON.parse(messageOf(text));
      expect(answer).toMatchObject({ jsonrpc: '2.0', id: 9, result: { structuredContent: { missing: 0 } } });
      expect(answer.result.structuredContent.images).toHaveLength(1);
      // Nothing is left to write.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops the keep-alives when the caller leaves, and the image still goes to the work', async () => {
    const f = await setup();
    const run = f.mint();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const gate = deferred();
    f.engine.hold = gate.promise;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const call = openCall(f.port, run.token, { prompt: 'Hero' });
      await call.head;
      await until(() => f.engine.jobs.length === 1 && vi.getTimerCount() === 1);
      call.leave();
      await until(() => vi.getTimerCount() === 0);
      gate.resolve();
      await until(() => f.rt.attachments.forOwner('work_item', f.item.id).length === 1);
      await until(() => f.engine.disposed === 1);
      await new Promise((resolve) => setImmediate(resolve));
      expect(logged).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers as JSON a client that takes no event stream, and every method but tools/call', async () => {
    const f = await setup();
    const run = f.mint();
    const plain = await f.send(run.token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'generate_image', arguments: { prompt: 'Hero' } } }, { headers: { Accept: 'application/json' } });
    expect(plain.headers.get('content-type')).toMatch(/^application\/json/);
    expect(plain.body.result.structuredContent.images).toHaveLength(1);
    for (const method of ['initialize', 'tools/list', 'ping', 'resources/list']) {
      const res = await f.rpc(run.token, method, method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } : undefined);
      expect(res.headers.get('content-type'), method).toMatch(/^application\/json/);
    }
    expect((await f.send(run.token, { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    // A refusal comes in the stream like any other answer of the tool.
    const refused = await f.call(run.token, 'generate_image', { prompt: 'Hero', count: 9 });
    expect(refused.headers.get('content-type')).toBe('text/event-stream');
    expect(refused.body).toEqual({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: m.srv_mcp_images_count() }] } });
  });

  it('refuses at once, as a tool error, while too many images are being made', async () => {
    const f = await setup();
    const run = f.mint();
    const gate = deferred();
    f.engine.hold = gate.promise;
    const waiting = Array.from({ length: 6 }, () => f.call(run.token, 'generate_image', { prompt: 'Hero' }));
    await until(() => f.engine.jobs.length === 6);
    const busy = await f.call(run.token, 'generate_image', { prompt: 'Hero' });
    expect(busy.body.result).toEqual({ isError: true, content: [{ type: 'text', text: m.srv_mcp_images_busy() }] });
    gate.resolve();
    for (const res of await Promise.all(waiting)) expect(res.body.result.isError).toBeUndefined();
    expect(f.engine.jobs).toHaveLength(6);
  });
});

describe('the address of the tools', () => {
  it('knows its own URL once listening', async () => {
    const f = await setup();
    // A runtime that has no server of its own yet does not know a URL.
    const lonely = makeRuntime(join(dir!, 'no-server'));
    runtimes.push(lonely);
    expect(lonely.images.mcpUrl()).toBeNull();

    expect(f.rt.images.mcpUrl()).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/mcp\/images$/);
    expect(f.rt.images.mcpUrl()).toBe(`${f.base}/api/mcp/images`);
    // The URL the service names is one this server answers on.
    const run = f.mint();
    const res = await fetch(f.rt.images.mcpUrl()!, { method: 'POST', headers: { Authorization: `Bearer ${run.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
    expect(res.status).toBe(200);
  });
});

describe('through the bridge an Antigravity run starts', () => {
  const BRIDGE = join(import.meta.dirname, '..', 'src', 'images', 'agyBridge.ts');

  it('makes an image for the run whose token it holds, past the keep-alives, and refuses once the run has ended', async () => {
    const f = await setup();
    const run = f.mint('read_only');
    // As agy starts it for a run Orqestria started: the address and the token in its environment.
    const bridge = spawn(process.execPath, [BRIDGE], { env: { ...process.env, ORQESTRIA_IMAGES_URL: f.rt.images.mcpUrl()!, ORQESTRIA_IMAGES_TOKEN: run.token }, stdio: ['pipe', 'pipe', 'pipe'] });
    closers.push(async () => void bridge.kill('SIGKILL'));
    let stdout = '';
    let stderr = '';
    bridge.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    bridge.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    const exited = new Promise<number | null>((resolve) => bridge.on('exit', resolve));
    const answers = () => stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line) as any);
    const send = (message: object) => bridge.stdin.write(`${JSON.stringify(message)}\n`);

    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agy', version: '1.4.4' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    await until(() => answers().length === 2);
    expect(answers()[0].result.serverInfo).toEqual({ name: 'orqestria_images', version: '0.1.0' });
    // The bridge lists both tools in every agy start (agy caches the list for the whole machine); the endpoint
    // still decides: a run that only reads gets save_image refused, and its prompt names generate_image alone.
    expect(answers()[1].result.tools.map((tool: { name: string }) => tool.name)).toEqual(['generate_image', 'save_image']);
    send({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'save_image', arguments: { attachmentId: 'x', path: 'public/a.png' } } });
    await until(() => answers().length === 3);
    expect(answers()[2]).toEqual({ jsonrpc: '2.0', id: 9, result: { isError: true, content: [{ type: 'text', text: String(m.srv_mcp_images_save_read_only()) }] } });

    const gate = deferred();
    f.engine.hold = gate.promise;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'generate_image', arguments: { prompt: 'A red fox' } } });
      await until(() => f.engine.jobs.length === 1);
      // Two keep-alives while the job runs: still nothing on stdout for the call.
      vi.advanceTimersByTime(30_000);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(answers()).toHaveLength(3);
      gate.resolve();
      await until(() => answers().length === 4);
    } finally {
      vi.useRealTimers();
    }
    const made = answers()[3];
    expect(made).toMatchObject({ jsonrpc: '2.0', id: 3, result: { structuredContent: { missing: 0 } } });
    expect(made.result.structuredContent.images).toHaveLength(1);
    // The picture is the work item's, as for any run.
    expect(f.rt.attachments.forOwner('work_item', f.item.id).map((a) => a.id)).toEqual([made.result.structuredContent.images[0].attachmentId]);

    // The run has ended: the token reaches nothing, and the agent reads why.
    run.release();
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'generate_image', arguments: { prompt: 'A red fox' } } });
    await until(() => answers().length === 5);
    expect(answers()[4]).toEqual({ jsonrpc: '2.0', id: 4, result: { isError: true, content: [{ type: 'text', text: expect.stringContaining(String(m.srv_core_unauthorized())) }] } });
    expect(f.engine.jobs).toHaveLength(1);

    bridge.stdin.end();
    expect(await exited).toBe(0);
    expect(stdout).not.toContain(run.token);
    expect(stderr).toBe('');
  });
});
