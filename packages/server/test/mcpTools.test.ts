import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { m } from '@orqestria/i18n';
import { adapters, type listMcp, type McpServerSpec, type ProviderId, type runProcess } from '@orqestria/providers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgyGrantWriter } from '../src/agyGrants.ts';
import { DomainError } from '../src/errors.ts';
import type { AgyGrants, CliRunner } from '../src/mcpInstall.ts';
import { listTools, listToolsViaClaudeInit, McpToolPolicies, policyProjectId, type CliRunnerStream, type ListedTool, type ToolSource } from '../src/mcpTools.ts';
import { runMcpDir, type Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const FIXTURE = fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url));
const stdio = (mode = 'normal', env: Record<string, string> = {}): ToolSource => ({ kind: 'stdio', command: process.execPath, args: [FIXTURE, mode], env });

/** True once the process is gone (reaped), polling a little: a killed grandchild is reaped by init, not by us. */
async function gone(pid: number): Promise<boolean> {
  for (const end = Date.now() + 2000; Date.now() < end;) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

const pidsIn = (file: string): number[] => readFileSync(file, 'utf8').split('\n').filter(Boolean).map(Number);

// ---------------------------------------------------------------------------------------------------
// A streamable-HTTP MCP server on 127.0.0.1, in the test.

type HttpMode = 'ok' | 'many' | 'hang' | 'status' | 'redirect';
interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: { id?: number; method?: string; params?: Record<string, unknown> } | undefined;
}

async function httpFixture() {
  const state = { mode: 'ok' as HttpMode, status: 500, requests: [] as Seen[] };
  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    state.requests.push({ method: req.method!, url: req.url!, headers: req.headers, body });
    if (state.mode === 'hang') return;
    if (state.mode === 'status') return json(res, state.status, { error: 'no' });
    if (state.mode === 'redirect') {
      res.writeHead(307, { location: '/elsewhere' });
      return res.end();
    }
    if (req.headers.authorization !== 'Bearer good') return json(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });
    if (req.method === 'DELETE') {
      res.writeHead(200);
      return res.end();
    }
    if (body.method === 'initialize') {
      return json(res, 200, { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'http-fixture', version: '1' } } }, { 'mcp-session-id': 'sess-1' });
    }
    if (req.headers['mcp-session-id'] !== 'sess-1') return json(res, 400, { error: 'no session' });
    if (body.id === undefined) {
      res.writeHead(202);
      return res.end();
    }
    if (body.method === 'tools/list' && state.mode === 'many') {
      const tools = [
        { name: 'bad name', description: 'spaces are not allowed' },
        { name: 'x'.repeat(129), description: 'too long' },
        { name: 'long', description: `${'word '.repeat(150)}\nsecond line` },
        ...Array.from({ length: 350 }, (_, i) => ({ name: `t${i}`, description: `tool ${i}`, annotations: { readOnlyHint: 'yes' } })),
      ];
      return json(res, 200, { jsonrpc: '2.0', id: body.id, result: { tools } });
    }
    if (body.method === 'tools/list') {
      // An SSE answer: a notification first, then the response split over two data lines; the stream stays open.
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'hi' } })}\n\n`);
      res.write(`id: 7\ndata: {"jsonrpc":"2.0","id":${body.id},\ndata: "result":{"tools":[{"name":"search","description":"Finds","annotations":{"readOnlyHint":true}},{"name":"write.doc","description":"Writes"}]}}\n\n`);
      return;
    }
    json(res, 200, { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'unknown' } });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  return { state, url };
}

describe('listing an MCP server\'s tools', () => {
  it('lists a stdio server\'s tools with their read-only flag', async () => {
    expect(await listTools(stdio('normal', { FIXTURE_TAG: 'the-env-arrived' }))).toEqual({
      tools: [
        // One line: the description's line break is gone. The definition's environment reached the server.
        { name: 'peek', description: 'Reads the-env-arrived and more', readOnly: true },
        { name: 'poke', description: 'Changes something', readOnly: false },
      ],
    });
  });

  it('ignores what a server logs on stdout, follows nextCursor, and answers the server\'s own requests', async () => {
    expect(await listTools(stdio('junk'))).toEqual({ tools: [expect.objectContaining({ name: 'peek' }), expect.objectContaining({ name: 'poke' })] });
    // A tool without a readOnlyHint is neither read-only nor known to write: null.
    expect(await listTools(stdio('paginate'))).toEqual({
      tools: [
        { name: 'peek', description: expect.any(String), readOnly: true },
        { name: 'poke', description: expect.any(String), readOnly: false },
        { name: 'plain', description: 'No annotations', readOnly: null },
      ],
    });
    // The fixture answers tools/list only after the client answered its ping with {} and refused its sampling request.
    expect(await listTools(stdio('ping'))).toEqual({ tools: [expect.objectContaining({ name: 'peek' }), expect.objectContaining({ name: 'poke' })] });
  });

  it('lists a streamable-HTTP server\'s tools, and maps 401 to auth', async () => {
    const { state, url } = await httpFixture();
    const source: ToolSource = { kind: 'http', url, headers: { Authorization: 'Bearer good', accept: 'text/plain' } };

    expect(await listTools(source)).toEqual({
      tools: [
        { name: 'search', description: 'Finds', readOnly: true },
        { name: 'write.doc', description: 'Writes', readOnly: null },
      ],
    });
    const posts = state.requests.filter((r) => r.method === 'POST');
    expect(posts.map((r) => r.body?.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
    expect(posts[0]!.body?.params).toEqual({ protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'orqestria', version: expect.any(String) } });
    for (const post of posts) {
      expect(post.headers['content-type']).toBe('application/json');
      // Its own Accept wins over the definition's.
      expect(post.headers.accept).toBe('application/json, text/event-stream');
    }
    // The session the server gave is carried on every later request, and ended at the end.
    expect(posts[0]!.headers['mcp-session-id']).toBeUndefined();
    expect(posts.slice(1).map((r) => r.headers['mcp-session-id'])).toEqual(['sess-1', 'sess-1']);
    expect(posts.slice(1).map((r) => r.headers['mcp-protocol-version'])).toEqual(['2025-06-18', '2025-06-18']);
    await vi.waitFor(() => expect(state.requests.filter((r) => r.method === 'DELETE').map((r) => r.headers['mcp-session-id'])).toEqual(['sess-1']));

    expect(await listTools({ ...source, headers: { Authorization: 'Bearer wrong' } })).toEqual({ error: 'auth' });
    state.mode = 'status';
    state.status = 403;
    expect(await listTools(source)).toEqual({ error: 'auth' });
    state.status = 500;
    expect(await listTools(source)).toEqual({ error: 'failed' });
  });

  it('follows no redirect, so the headers never reach another address', async () => {
    const { state, url } = await httpFixture();
    state.mode = 'redirect';
    expect(await listTools({ kind: 'http', url, headers: { Authorization: 'Bearer good' } })).toEqual({ error: 'failed' });
    expect(state.requests.map((r) => r.url)).toEqual(['/mcp']);
  });

  it('keeps at most 300 tools with safe names and one-line descriptions of at most 500 characters', async () => {
    const { state, url } = await httpFixture();
    state.mode = 'many';
    const result = await listTools({ kind: 'http', url, headers: { Authorization: 'Bearer good' } });
    if (!('tools' in result)) throw new Error('expected a listing');
    expect(result.tools).toHaveLength(300);
    expect(result.tools.map((t) => t.name)).not.toContain('bad name');
    expect(result.tools[0]!.name).toBe('long');
    expect(result.tools[0]!.description).not.toContain('\n');
    expect(result.tools[0]!.description.length).toBeLessThanOrEqual(500);
    expect(result.tools[1]).toEqual({ name: 't0', description: 'tool 0', readOnly: null });
  });

  it('stops a server that never answers within the timeout and kills it', { timeout: 20_000 }, async () => {
    dir = scratchDir();
    const pidFile = join(dir, 'pids');
    const started = Date.now();
    // 2 s: time enough, even under load, for the fixture to start its grandchild and write both pids.
    expect(await listTools(stdio('hang', { FIXTURE_PID_FILE: pidFile }), 2000)).toEqual({ error: 'timeout' });
    expect(Date.now() - started).toBeLessThan(8000);
    // The server ignores SIGTERM and started a child of its own: the whole group is gone.
    const pids = pidsIn(pidFile);
    expect(pids).toHaveLength(2);
    for (const pid of pids) expect(await gone(pid)).toBe(true);
    expect(() => process.kill(pids[0]!, 0)).toThrow();

    const { state, url } = await httpFixture();
    state.mode = 'hang';
    expect(await listTools({ kind: 'http', url, headers: {} }, 500)).toEqual({ error: 'timeout' });
  });

  it('reports a server that crashes at start as failed', async () => {
    expect(await listTools({ kind: 'stdio', command: process.execPath, args: ['-e', 'process.exit(3)'], env: {} })).toEqual({ error: 'failed' });
    expect(await listTools({ kind: 'stdio', command: 'orqestria-no-such-command', args: [], env: {} })).toEqual({ error: 'failed' });
    expect(await listTools({ kind: 'http', url: 'http://127.0.0.1:1/mcp', headers: {} })).toEqual({ error: 'failed' });
  });
});

// ---------------------------------------------------------------------------------------------------
// The OAuth fallback: Claude's own init event.

type RunResult = Awaited<ReturnType<typeof runProcess>>;

/** A stand-in for `claude`: it says the given lines, then runs until it is stopped or its time is up. */
function fakeClaude(lines: string[], options: { exitAt?: 'once-said' } = {}) {
  const seen = { binary: '', args: [] as string[], cwd: '', config: undefined as unknown, mode: 0, aborted: false };
  const run = vi.fn<CliRunnerStream>(async (binary, args, opts) => {
    Object.assign(seen, { binary, args, cwd: opts.cwd });
    const file = args[args.indexOf('--mcp-config') + 1]!;
    seen.config = JSON.parse(readFileSync(file, 'utf8'));
    seen.mode = statSync(file).mode & 0o777;
    for (const line of lines) opts.onStdoutLine?.(line);
    const ended = (patch: Partial<RunResult>): RunResult => ({ exitCode: null, signal: null, timedOut: false, cancelled: false, durationMs: 1, stdout: '', stderr: '', truncated: false, ...patch });
    if (options.exitAt === 'once-said') return ended({ exitCode: 1 });
    return new Promise<RunResult>((resolve) => {
      const stop = () => {
        seen.aborted = true;
        resolve(ended({ cancelled: true, signal: 'SIGTERM' }));
      };
      if (opts.signal?.aborted) return stop();
      opts.signal?.addEventListener('abort', stop);
      setTimeout(() => resolve(ended({ timedOut: true, signal: 'SIGTERM' })), opts.timeoutMs);
    });
  });
  return { run, seen };
}

const init = (tools: string[], servers: Array<{ name: string; status: string }>) => JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', tools, mcp_servers: servers });

describe('listing an OAuth server through Claude Code', () => {
  it('reads an OAuth server\'s tool names from Claude\'s init event and kills the run', async () => {
    dir = scratchDir();
    const mcpDir = join(dir, 'run-mcp');
    const definition = { type: 'http', url: 'https://mcp.higgs.example.test/mcp' };
    const { run, seen } = fakeClaude([
      'not json at all',
      JSON.stringify({ type: 'system', subtype: 'hook_started' }),
      init(['Bash', 'mcp__higgs__generate_video', 'mcp__other__x', 'mcp__higgs__bad name', 'mcp__higgsfield__y'], [{ name: 'higgs', status: 'connected' }]),
    ]);

    expect(await listToolsViaClaudeInit({ run, mcpDir }, 'higgs', definition, dir)).toEqual({ tools: [{ name: 'generate_video', description: '', readOnly: null }] });

    expect(seen.aborted).toBe(true);
    expect(seen.binary).toBe('claude');
    expect(seen.cwd).toBe(dir);
    expect(seen.args[0]).toBe('-p');
    const file = seen.args[seen.args.indexOf('--mcp-config') + 1]!;
    expect(dirname(file)).toBe(mcpDir);
    expect(seen.args.join(' ')).toContain('--output-format stream-json --verbose');
    expect(seen.args.slice(seen.args.indexOf('--setting-sources'), seen.args.indexOf('--setting-sources') + 5)).toEqual(['--setting-sources', '', '--strict-mcp-config', '--mcp-config', file]);
    // A stop that lands late costs the cheapest call: the adapter's cheap model (haiku until it has one).
    const cheap: unknown = Reflect.get(adapters['claude-code'], 'cheapModel');
    expect(seen.args[seen.args.indexOf('--model') + 1]).toBe(typeof cheap === 'string' ? cheap : 'haiku');
    // Only this server, in a private file that is gone afterwards.
    expect(seen.config).toEqual({ mcpServers: { higgs: definition } });
    expect(seen.mode).toBe(0o600);
    expect(readdirSync(mcpDir)).toEqual([]);
  });

  it('builds the tool prefix as Claude does, and says when there is no init or the server did not connect', async () => {
    dir = scratchDir();
    const mcpDir = join(dir, 'run-mcp');
    const dotted = fakeClaude([init(['mcp__my_srv__a', 'mcp__my.srv__b'], [{ name: 'my.srv', status: 'connected' }])]);
    expect(await listToolsViaClaudeInit({ run: dotted.run, mcpDir }, 'my.srv', {}, dir)).toEqual({ tools: [{ name: 'a', description: '', readOnly: null }] });

    const unsigned = fakeClaude([init(['Bash'], [{ name: 'higgs', status: 'needs-auth' }])]);
    expect(await listToolsViaClaudeInit({ run: unsigned.run, mcpDir }, 'higgs', {}, dir)).toEqual({ error: 'failed' });
    const broken = fakeClaude([init(['mcp__higgs__a'], [{ name: 'higgs', status: 'failed' }])]);
    expect(await listToolsViaClaudeInit({ run: broken.run, mcpDir }, 'higgs', {}, dir)).toEqual({ error: 'failed' });
    // The event lists the servers, and this one is not among them: it never loaded, so there is no listing (not an empty one).
    const missing = fakeClaude([init(['Bash'], [{ name: 'other', status: 'connected' }])]);
    expect(await listToolsViaClaudeInit({ run: missing.run, mcpDir }, 'higgs', {}, dir)).toEqual({ error: 'failed' });
    const none = fakeClaude([init(['Bash'], [])]);
    expect(await listToolsViaClaudeInit({ run: none.run, mcpDir }, 'higgs', {}, dir)).toEqual({ error: 'failed' });

    const silent = fakeClaude(['{"type":"assistant"}']);
    expect(await listToolsViaClaudeInit({ run: silent.run, mcpDir }, 'higgs', {}, dir, 200)).toEqual({ error: 'timeout' });
    expect(silent.seen.aborted).toBe(true);

    const exited = fakeClaude(['boom'], { exitAt: 'once-said' });
    expect(await listToolsViaClaudeInit({ run: exited.run, mcpDir }, 'higgs', {}, dir)).toEqual({ error: 'failed' });

    const thrown = vi.fn<CliRunnerStream>(async () => {
      throw new Error('spawn failed');
    });
    expect(await listToolsViaClaudeInit({ run: thrown, mcpDir }, 'higgs', {}, dir)).toEqual({ error: 'failed' });
    expect(readdirSync(mcpDir)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------
// The policy store.

describe('the policy key', () => {
  it('belongs to the project only for Claude\'s local and project servers', () => {
    expect(policyProjectId('claude-code', 'local', 'p1')).toBe('p1');
    expect(policyProjectId('claude-code', 'project', 'p1')).toBe('p1');
    expect(policyProjectId('claude-code', 'user', 'p1')).toBeNull();
    expect(policyProjectId('claude-code', null, 'p1')).toBeNull();
    expect(policyProjectId('codex', null, 'p1')).toBeNull();
    expect(policyProjectId('antigravity', 'local', 'p1')).toBeNull();
  });
});

const LISTING: ListedTool[] = [
  { name: 'peek', description: 'Reads', readOnly: true },
  { name: 'poke', description: 'Changes', readOnly: false },
];

async function policySetup() {
  dir = scratchDir();
  const home = join(dir, 'mcp-home');
  const settings = join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const shared = join(home, '.gemini', 'config', 'config.json');
  // The CLIs list what their `mcp add` added, as a CLI does (Orqestria forgets an install a complete listing lacks).
  const added: Partial<Record<ProviderId, string[]>> = {};
  let adding = '';
  const lister = vi.fn<typeof listMcp>(async (adapter) => ({
    provider: adapter.id,
    servers: (added[adapter.id] ?? []).map((name) => ({ name, kind: 'own' as const, transport: 'http' as const, host: null, status: 'on' as const })),
    skipped: 0,
    checkedAt: new Date().toISOString(),
  }));
  const runner = vi.fn<CliRunner>(async (binary, args) => {
    const provider = (Object.keys(adapters) as ProviderId[]).find((id) => adapters[id].binary === binary)!;
    if (args[1] === 'add') added[provider] = [...(added[provider] ?? []), adding];
    if (args[1] === 'remove') added[provider] = (added[provider] ?? []).filter((name) => name !== args.at(-1));
    return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
  });
  const rt = makeRuntime(dir, {}, { mcpList: lister, mcpHome: home, mcpRun: runner });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  const install = (spec: McpServerSpec, chosen: ProviderId[]) => {
    adding = spec.name;
    return rt.mcpInstall.install(project.id, { spec, providers: chosen, source: 'form' }, 'test');
  };
  const writeJson = (path: string, value: unknown) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const allow = (): string[] => JSON.parse(readFileSync(settings, 'utf8')).permissions.allow;
  const recorded = (name: string): string[] => {
    const row = rt.db.prepare("SELECT grants_written FROM mcp_tool_policies WHERE provider = 'antigravity' AND server_name = ?").get(name) as { grants_written: string } | undefined;
    return row ? JSON.parse(row.grants_written) : [];
  };
  return { rt, project, home, settings, shared, install, writeJson, allow, recorded };
}

const srv: McpServerSpec = { name: 'srv', kind: 'remote', url: 'https://srv.example.test/mcp' };

describe('the tool policy of a server', () => {
  it('saves a policy only against a listing, and computes the allowed tools', async () => {
    const { rt, project } = await policySetup();
    const tools = rt.mcpTools;
    expect(tools.get('claude-code', 'srv', null)).toBeNull();
    expect(tools.allowedTools(null)).toBe('all');
    // No listing: only "All tools".
    expect(() => tools.save('claude-code', 'srv', null, { mode: 'read_only' }, 'test')).toThrow(DomainError);
    expect(() => tools.save('claude-code', 'srv', null, { mode: 'choose', allowed: [] }, 'test')).toThrow(DomainError);
    expect(tools.get('claude-code', 'srv', null)).toBeNull();

    const listed = tools.saveListing('claude-code', 'srv', null, LISTING);
    expect(listed).toEqual({ provider: 'claude-code', serverName: 'srv', projectId: null, mode: 'all', allowed: [], tools: LISTING, listedAt: expect.any(String) });
    expect(tools.allowedTools(listed)).toBe('all');

    expect(tools.allowedTools(tools.save('claude-code', 'srv', null, { mode: 'read_only' }, 'test'))).toEqual(['peek']);
    expect(tools.allowedTools(tools.save('claude-code', 'srv', null, { mode: 'choose', allowed: ['poke'] }, 'test'))).toEqual(['poke']);
    let error: unknown;
    try {
      tools.save('claude-code', 'srv', null, { mode: 'choose', allowed: ['poke', 'nope'] }, 'test');
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).message).not.toMatch(/srv_mcp/);
    expect(tools.get('claude-code', 'srv', null)).toMatchObject({ mode: 'choose', allowed: ['poke'] });
    expect(() => tools.save('claude-code', 'srv', null, { mode: 'everything' as 'all' }, 'test')).toThrow(DomainError);

    const all = tools.save('claude-code', 'srv', null, { mode: 'all', allowed: ['poke'] }, 'test');
    expect(all).toMatchObject({ mode: 'all', allowed: [] });
    expect(tools.allowedTools(all)).toBe('all');

    // A later listing replaces the tools and keeps the choice; a chosen tool that is gone stops counting.
    tools.save('claude-code', 'srv', null, { mode: 'choose', allowed: ['peek', 'poke'] }, 'test');
    const relisted = tools.saveListing('claude-code', 'srv', null, [LISTING[0]!, { name: 'bad name', description: '', readOnly: true }]);
    expect(relisted).toMatchObject({ mode: 'choose', allowed: ['peek', 'poke'], tools: [LISTING[0]] });
    expect(tools.allowedTools(relisted)).toEqual(['peek']);

    // Read-only needs a tool the server marks read-only.
    tools.saveListing('codex', 'w', null, [LISTING[1]!, { name: 'x', description: '', readOnly: null }]);
    expect(() => tools.save('codex', 'w', null, { mode: 'read_only' }, 'test')).toThrow(DomainError);

    // A project's own policy is its own key.
    tools.saveListing('claude-code', 'srv', project.id, LISTING);
    tools.save('claude-code', 'srv', project.id, { mode: 'choose', allowed: [] }, 'test');
    expect(tools.allowedTools(tools.get('claude-code', 'srv', project.id))).toEqual([]);
    expect(tools.allowedTools(tools.get('claude-code', 'srv', null))).toEqual(['peek']);

    // Events say which server, the mode and how many tools; nothing else.
    const saved = rt.events.readAfter({ after: 0, limit: 1000 }).filter((e) => e.type === 'mcp.tool_policy_saved');
    expect(saved.at(-1)).toMatchObject({ projectId: project.id, actor: 'test', payload: { provider: 'claude-code', name: 'srv', mode: 'choose', allowed: 0, tools: 2 } });
    for (const event of saved) expect(Object.keys(event.payload).sort()).toEqual(['allowed', 'mode', 'name', 'provider', 'tools']);
  });

  it('rewrites only its own Antigravity grants when the policy changes', async () => {
    const { rt, install, writeJson, settings, allow, recorded } = await policySetup();
    writeJson(settings, { permissions: { allow: ['command(ls)'] } });
    await install(srv, ['antigravity']);
    expect(allow()).toEqual(['command(ls)', 'mcp(srv/*)']);
    const tools = rt.mcpTools;
    tools.saveListing('antigravity', 'srv', null, LISTING);

    tools.save('antigravity', 'srv', null, { mode: 'choose', allowed: ['peek'] }, 'test');
    expect(allow()).toEqual(['command(ls)', 'mcp(srv/peek)']);
    expect(recorded('srv')).toEqual(['mcp(srv/peek)']);

    // The same rules: the file is not written at all (it keeps the person's spelling and their duplicate).
    const compact = '{"permissions":{"allow":["command(ls)","mcp(srv/peek)","mcp(srv/peek)"]}}';
    writeJson(settings, compact);
    tools.save('antigravity', 'srv', null, { mode: 'read_only' }, 'test');
    expect(readFileSync(settings, 'utf8')).toBe(compact);
    expect(recorded('srv')).toEqual(['mcp(srv/peek)']);
    // Only the difference is written: the kept rule is never taken out, and the person's duplicate stays theirs.
    tools.save('antigravity', 'srv', null, { mode: 'choose', allowed: ['peek', 'poke'] }, 'test');
    expect(allow()).toEqual(['command(ls)', 'mcp(srv/peek)', 'mcp(srv/peek)', 'mcp(srv/poke)']);
    expect(recorded('srv')).toEqual(['mcp(srv/peek)', 'mcp(srv/poke)']);
    // Nothing allowed: no rule at all.
    tools.save('antigravity', 'srv', null, { mode: 'choose', allowed: [] }, 'test');
    expect(allow()).toEqual(['command(ls)']);
    expect(recorded('srv')).toEqual([]);
    tools.save('antigravity', 'srv', null, { mode: 'all' }, 'test');
    expect(allow()).toEqual(['command(ls)', 'mcp(srv/*)']);
    expect(recorded('srv')).toEqual(['mcp(srv/*)']);

    // A rule the person wrote is theirs: it is neither recorded nor taken back.
    writeJson(settings, { permissions: { allow: ['command(ls)', 'mcp(srv/*)', 'mcp(srv/poke)'] } });
    tools.save('antigravity', 'srv', null, { mode: 'choose', allowed: ['poke'] }, 'test');
    expect(allow()).toEqual(['command(ls)', 'mcp(srv/poke)']);
    expect(recorded('srv')).toEqual([]);

    // A hand-made Antigravity server only gets the row; the file is not touched.
    const before = readFileSync(settings, 'utf8');
    tools.saveListing('antigravity', 'own', null, LISTING);
    tools.save('antigravity', 'own', null, { mode: 'choose', allowed: ['peek'] }, 'test');
    tools.save('antigravity', 'own', null, { mode: 'all' }, 'test');
    expect(readFileSync(settings, 'utf8')).toBe(before);
    expect(recorded('own')).toEqual([]);
  });

  it('saves nothing when the grants cannot be written, and keeps the file and the row in step', async () => {
    const { rt, install, writeJson, settings, allow, recorded } = await policySetup();
    await install(srv, ['antigravity']);
    rt.mcpTools.saveListing('antigravity', 'srv', null, LISTING);

    // A file the person broke: the writer refuses, so the policy stays as it was.
    writeJson(settings, '{broken');
    expect(() => rt.mcpTools.save('antigravity', 'srv', null, { mode: 'choose', allowed: ['peek'] }, 'test')).toThrow(DomainError);
    expect(readFileSync(settings, 'utf8')).toBe('{broken');
    expect(rt.mcpTools.get('antigravity', 'srv', null)).toMatchObject({ mode: 'all' });
    expect(recorded('srv')).toEqual(['mcp(srv/*)']);

    // The old rules came out, the new ones could not go in: the old ones are put back and recorded as they are.
    writeJson(settings, { permissions: { allow: ['mcp(srv/*)'] } });
    const writer = new AgyGrantWriter(join(dir!, 'mcp-home'));
    const flaky = (failRestore: boolean): AgyGrants => {
      let adds = 0;
      return {
        remove: (rules) => writer.remove(rules),
        add: (rules) => {
          adds += 1;
          if (adds === 1 || failRestore) throw new DomainError('conflict', m.srv_mcp_grants_io());
          return writer.add(rules);
        },
      };
    };
    const policies = (grants: AgyGrants) => new McpToolPolicies({ db: rt.db, events: rt.events, home: join(dir!, 'mcp-home'), grants, installs: () => rt.mcpInstall.installs() });

    expect(() => policies(flaky(false)).save('antigravity', 'srv', null, { mode: 'choose', allowed: ['peek'] }, 'test')).toThrow(DomainError);
    expect(allow()).toEqual(['mcp(srv/*)']);
    expect(recorded('srv')).toEqual(['mcp(srv/*)']);
    expect(rt.mcpTools.get('antigravity', 'srv', null)).toMatchObject({ mode: 'all' });

    // A rule kept from before stays recorded when the new one cannot be written.
    writeJson(settings, { permissions: { allow: [] } });
    rt.mcpTools.save('antigravity', 'srv', null, { mode: 'choose', allowed: ['peek'] }, 'test');
    expect(recorded('srv')).toEqual(['mcp(srv/peek)']);
    expect(() => policies(flaky(false)).save('antigravity', 'srv', null, { mode: 'choose', allowed: ['peek', 'poke'] }, 'test')).toThrow(DomainError);
    expect(allow()).toEqual(['mcp(srv/peek)']);
    expect(recorded('srv')).toEqual(['mcp(srv/peek)']);
    expect(rt.mcpTools.get('antigravity', 'srv', null)).toMatchObject({ mode: 'choose', allowed: ['peek'] });
    rt.mcpTools.save('antigravity', 'srv', null, { mode: 'all' }, 'test');
    expect(allow()).toEqual(['mcp(srv/*)']);

    // Not even that works: the row forgets the rules the file no longer has, and the message names them.
    let error: unknown;
    try {
      policies(flaky(true)).save('antigravity', 'srv', null, { mode: 'choose', allowed: ['peek'] }, 'test');
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(DomainError);
    expect((error as Error).message).toContain('mcp(srv/*)');
    expect(allow()).toEqual([]);
    expect(recorded('srv')).toEqual([]);
    expect(rt.mcpTools.get('antigravity', 'srv', null)).toMatchObject({ mode: 'all' });
  });

  it('keeps the Antigravity grants in step with a new listing', async () => {
    const { rt, install, writeJson, settings, allow, recorded } = await policySetup();
    await install(srv, ['antigravity']);
    const tools = rt.mcpTools;
    const bothRead: ListedTool[] = [{ name: 'peek', description: 'Reads', readOnly: true }, { name: 'poke', description: 'Reads too', readOnly: true }];
    // Mode "all": a listing does not touch the file.
    const installed = readFileSync(settings, 'utf8');
    tools.saveListing('antigravity', 'srv', null, bothRead);
    expect(readFileSync(settings, 'utf8')).toBe(installed);
    tools.save('antigravity', 'srv', null, { mode: 'read_only' }, 'test');
    expect(allow()).toEqual(['mcp(srv/peek)', 'mcp(srv/poke)']);

    // poke no longer says it only reads: its grant goes with the new listing.
    tools.saveListing('antigravity', 'srv', null, LISTING);
    expect(tools.allowedTools(tools.get('antigravity', 'srv', null))).toEqual(['peek']);
    expect(allow()).toEqual(['mcp(srv/peek)']);
    expect(recorded('srv')).toEqual(['mcp(srv/peek)']);
    expect(tools.view('antigravity', 'srv', null).ownGrantWider).toBe(false);

    // A chosen tool that is no longer listed loses its grant, and gets it back when it is listed again.
    tools.save('antigravity', 'srv', null, { mode: 'choose', allowed: ['peek', 'poke'] }, 'test');
    expect(allow()).toEqual(['mcp(srv/peek)', 'mcp(srv/poke)']);
    tools.saveListing('antigravity', 'srv', null, [LISTING[0]!]);
    expect(allow()).toEqual(['mcp(srv/peek)']);
    tools.saveListing('antigravity', 'srv', null, LISTING);
    expect(allow()).toEqual(['mcp(srv/peek)', 'mcp(srv/poke)']);
    expect(recorded('srv')).toEqual(['mcp(srv/peek)', 'mcp(srv/poke)']);

    // A file that cannot be written keeps the old listing as well: listing, row and file stay in step.
    writeJson(settings, '{broken');
    expect(() => tools.saveListing('antigravity', 'srv', null, [LISTING[0]!])).toThrow(DomainError);
    expect(tools.get('antigravity', 'srv', null)!.tools).toEqual(LISTING);
    expect(recorded('srv')).toEqual(['mcp(srv/peek)', 'mcp(srv/poke)']);
    expect(readFileSync(settings, 'utf8')).toBe('{broken');
  });

  it('flags an own Antigravity grant wider than the policy', async () => {
    const { rt, install, writeJson, settings, shared } = await policySetup();
    await install(srv, ['antigravity']);
    const tools = rt.mcpTools;
    tools.saveListing('antigravity', 'srv', null, LISTING);
    // Mode "all": nothing can be wider.
    expect(tools.view('antigravity', 'srv', null)).toEqual({ policy: expect.objectContaining({ mode: 'all' }), installed: true, ownGrantWider: false });

    tools.save('antigravity', 'srv', null, { mode: 'choose', allowed: ['peek'] }, 'test');
    // Only Orqestria's own rule (mcp(srv/peek)) is there.
    expect(tools.view('antigravity', 'srv', null).ownGrantWider).toBe(false);

    // The person's own mcp(srv/*), in either of agy's files, allows more than the policy.
    writeJson(shared, { userSettings: { globalPermissionGrants: { allow: ['mcp(srv/*)'] } } });
    expect(tools.view('antigravity', 'srv', null).ownGrantWider).toBe(true);
    writeJson(shared, { userSettings: { globalPermissionGrants: { allow: ['mcp(srv/peek)'] } } });
    expect(tools.view('antigravity', 'srv', null).ownGrantWider).toBe(false);
    writeJson(settings, { permissions: { allow: ['mcp(srv/peek)', 'mcp(srv/poke)'] } });
    expect(tools.view('antigravity', 'srv', null).ownGrantWider).toBe(true);

    // A hand-made server: no install, and the person's grants are all its grants.
    tools.saveListing('antigravity', 'own', null, LISTING);
    tools.save('antigravity', 'own', null, { mode: 'read_only' }, 'test');
    writeJson(shared, { userSettings: { globalPermissionGrants: { allow: ['mcp(own/peek)'] } } });
    expect(tools.view('antigravity', 'own', null)).toMatchObject({ installed: false, ownGrantWider: false });
    writeJson(shared, { userSettings: { globalPermissionGrants: { allow: ['mcp(own/*)'] } } });
    expect(tools.view('antigravity', 'own', null).ownGrantWider).toBe(true);

    // Other CLIs have no grants; no policy, nothing to be wider than.
    tools.saveListing('codex', 'own', null, LISTING);
    tools.save('codex', 'own', null, { mode: 'read_only' }, 'test');
    expect(tools.view('codex', 'own', null)).toMatchObject({ installed: false, ownGrantWider: false });
    expect(tools.view('antigravity', 'nothing', null)).toEqual({ policy: null, installed: false, ownGrantWider: false });
  });

  it('is wired into the runtime next to the installs, with the run-mcp folder for the Claude fallback', async () => {
    const { rt, install } = await policySetup();
    await install(srv, ['claude-code']);
    expect(rt.mcpTools.view('claude-code', 'srv', null).installed).toBe(true);
    expect(rt.mcpTools.view('claude-code', 'srv', 'some-project').installed).toBe(false);
    expect(runMcpDir(rt.config.home)).toBe(join(rt.config.home, 'run-mcp'));
  });
});
