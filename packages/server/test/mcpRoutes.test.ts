/**
 * The HTTP routes of installing MCP servers, filling the form, and the Tools dialog. Nothing here
 * starts a real CLI or reaches the network: the CLIs are a fake runner and a fake listing, the
 * registry and GitHub a fake fetch, the README run a scripted backend, and the servers whose tools
 * are listed are the stdio fixture and small HTTP servers on 127.0.0.1, named in a fixture home.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adapters, type listMcp, type McpListing, type McpServerInfo, type ProviderId, type runProcess } from '@orqestria/providers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { createHttpServer } from '../src/http.ts';
import type { CliRunner } from '../src/mcpInstall.ts';
import type { FetchLike } from '../src/mcpRegistry.ts';
import { gitTracks, toolSourceOf } from '../src/mcpToolLoad.ts';
import type { CliRunnerStream } from '../src/mcpTools.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import { runMcpDir, type Runtime } from '../src/runtime.ts';
import { cleanup, fakeListModels, fakeProbe, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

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
const SECRET = 'sk-live-SECRET-0123456789';

type Exit = { exitCode: number | null; stdout?: string; stderr?: string; timedOut?: boolean };
type RunResult = Awaited<ReturnType<typeof runProcess>>;

const server = (name: string): McpServerInfo => ({ name, kind: 'own', transport: 'stdio', host: null, status: 'connected' });
const listing = (provider: ProviderId, servers: McpServerInfo[]): McpListing => ({ provider, servers, skipped: 0, checkedAt: new Date().toISOString() });
const providerOf = (binary: string): ProviderId => (Object.keys(adapters) as ProviderId[]).find((id) => adapters[id].binary === binary)!;
const writeJson = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
};

/** A fetch that answers from `replies` by URL (anything else is a 404), and records every URL. */
function fakeFetch(replies: Record<string, { json?: unknown; text?: string } | { fails: true }> = {}) {
  const calls: string[] = [];
  const fetch: FetchLike = async (url) => {
    calls.push(url);
    const reply = replies[url];
    if (reply && 'fails' in reply) throw new Error('offline');
    return {
      ok: reply !== undefined,
      status: reply ? 200 : 404,
      json: async () => reply?.json,
      text: async () => reply?.text ?? '',
    };
  };
  return { fetch, calls };
}

/**
 * A runtime whose CLIs are fakes: `runner` answers `mcp add` / `mcp remove` from `exits` (exit 0 by
 * default, and the server then appears in or vanishes from `answers`), and `codex mcp get` from
 * `codexGet`. No CLI is ever started.
 */
async function setup(options: { backend?: ScriptedBackend; replies?: Parameters<typeof fakeFetch>[0]; stream?: CliRunnerStream; probe?: typeof fakeProbe } = {}) {
  dir = scratchDir();
  const home = join(dir, 'mcp-home');
  const answers: Partial<Record<ProviderId, McpServerInfo[]>> = {};
  const exits: Partial<Record<ProviderId, Exit>> = {};
  const codexGet: Record<string, Exit> = {};
  const lister = vi.fn<typeof listMcp>(async (adapter) => listing(adapter.id, answers[adapter.id] ?? []));
  const runner = vi.fn<CliRunner>(async (binary, args) => {
    const provider = providerOf(binary);
    if (args[1] === 'get') {
      const got = codexGet[args[2]!] ?? { exitCode: 1, stderr: 'No MCP server named that' };
      return { exitCode: got.exitCode, stdout: got.stdout ?? '', stderr: got.stderr ?? '', timedOut: got.timedOut ?? false };
    }
    const exit = exits[provider] ?? { exitCode: 0 };
    if (exit.exitCode === 0) {
      if (args[1] === 'add') answers[provider] = [...(answers[provider] ?? []), server(addedName(provider, args))];
      if (args[1] === 'remove') answers[provider] = (answers[provider] ?? []).filter((s) => s.name !== args.at(-1));
    }
    return { exitCode: exit.exitCode, stdout: exit.stdout ?? '', stderr: exit.stderr ?? '', timedOut: exit.timedOut ?? false };
  });
  const { fetch, calls } = fakeFetch(options.replies);
  const providers = new ProviderHealthService({ cwd: dir, ttlMs: 0, probeFn: options.probe ?? fakeProbe!, listModelsFn: fakeListModels! });
  const rt = makeRuntime(dir, {}, {
    mcpList: lister, mcpHome: home, mcpRun: runner, mcpFetch: fetch, providers,
    ...(options.backend ? { backend: options.backend } : {}),
    ...(options.stream ? { mcpRunStream: options.stream } : {}),
  });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo }, 'test');
  const call = await serve(rt);
  return { rt, project, repo, home, runner, lister, answers, exits, codexGet, fetchCalls: calls, call, dir: dir! };
}

/** The server name in an add argv: the word before `--` for a local server, else the one before the URL. */
function addedName(provider: ProviderId, args: string[]): string {
  const dash = args.indexOf('--');
  // Claude: `mcp add -s <scope> <name> [-e K=V]... -- <command>`, or `mcp add -s <scope> --transport http <name> <url>`.
  if (provider === 'claude-code') return dash > 0 ? args[4]! : args[6]!;
  if (dash > 0) return args[dash - 1]!;
  return provider === 'codex' ? args[2]! : args.at(-2)!;
}

async function serve(rt: Runtime) {
  const token = loadOrCreateToken(rt.config.tokenPath);
  const http = createHttpServer(rt, { token });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  closers.push(() => closeServer(http));
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  return async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: JSON.parse(text) as any, text };
  };
}

const closeServer = (http: Server) => new Promise<void>((resolve) => {
  http.closeAllConnections();
  http.close(() => resolve());
});

/** A streamable-HTTP MCP server on 127.0.0.1 that lists `tools` to a request carrying `header: value`, and answers 401 otherwise. */
async function httpMcp(header: string, value: string, tools: Array<{ name: string; description?: string; annotations?: object }>) {
  const seen: IncomingHttpHeaders[] = [];
  const http = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seen.push(req.headers);
    const reply = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    if (req.headers[header.toLowerCase()] !== value) return reply(401, { error: 'unauthorized' });
    if (req.method !== 'POST') return reply(200);
    const message = JSON.parse(raw) as { id?: number; method: string };
    if (message.id === undefined) return reply(202);
    if (message.method === 'initialize') {
      return reply(200, { jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'http-fixture', version: '1' } } });
    }
    if (message.method === 'tools/list') return reply(200, { jsonrpc: '2.0', id: message.id, result: { tools: tools.map((t) => ({ inputSchema: { type: 'object' }, ...t })) } });
    return reply(200, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'no such method' } });
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  closers.push(() => closeServer(http));
  return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`, seen };
}

const stdioDefinition = (tag: string) => ({ command: process.execPath, args: [FIXTURE, 'normal'], env: { FIXTURE_TAG: tag } });
const toolNames = (body: any) => (body.policy.tools as Array<{ name: string }>).map((t) => t.name);

// ---------------------------------------------------------------------------------------------------

describe('filling the form', () => {
  const registryAnswer = {
    servers: [{
      server: { name: 'io.example/docs', description: 'Docs for every library', version: '1.0.0', remotes: [{ type: 'streamable-http', url: 'https://docs.example.test/mcp' }] },
      _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active' } },
    }],
    metadata: {},
  };
  const searchUrl = 'https://registry.modelcontextprotocol.io/v0.1/servers?search=docs&version=latest&limit=5';

  it('searches the registry with the runtime\'s fetch', async () => {
    const { call, fetchCalls } = await setup({ replies: { [searchUrl]: { json: registryAnswer } } });
    const found = await call('POST', '/api/mcp/registry-search', { query: '  docs ' });
    expect(found.status).toBe(200);
    expect(found.body).toEqual({
      hits: [{ id: 'io.example/docs', name: 'docs', description: 'Docs for every library', options: [{ kind: 'remote', spec: { name: 'docs', description: 'Docs for every library', kind: 'remote', url: 'https://docs.example.test/mcp', headers: [] } }] }],
    });
    expect(fetchCalls).toEqual([searchUrl]);
  });

  it('says the registry did not answer', async () => {
    const { call } = await setup({ replies: { [searchUrl]: { fails: true } } });
    expect(await call('POST', '/api/mcp/registry-search', { query: 'docs' })).toMatchObject({ status: 200, body: { error: 'unreachable' } });
  });

  it('refuses a search body it cannot take', async () => {
    const { call, fetchCalls } = await setup();
    for (const bad of [{}, { query: '' }, { query: '   ' }, { query: 'x'.repeat(501) }, { query: 'docs', extra: 1 }, { query: 7 }]) {
      expect((await call('POST', '/api/mcp/registry-search', bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(fetchCalls).toEqual([]);
  });

  it('fills the form from a README, run in a fresh empty folder of the data folder, with every secret empty', async () => {
    // What the run's folder held while it ran: a README that tells the model to read files finds none.
    const seen: Array<{ cwd: string; files: string[] }> = [];
    const backend = new ScriptedBackend({
      script: (request) => {
        seen.push({ cwd: request.cwd, files: readdirSync(request.cwd) });
        return {
          answer: JSON.stringify({
            name: 'context7', kind: 'local', command: 'npx',
            args: [{ value: '-y' }, { value: '@upstash/context7-mcp' }, { value: SECRET, secret: true }],
            env: [{ name: 'API_KEY', value: SECRET }],
          }),
        };
      },
    });
    const readme = `# Context7\n\nnpx -y @upstash/context7-mcp --api-key ${SECRET}\n`;
    const { rt, call, project, repo } = await setup({ backend, replies: { 'https://raw.githubusercontent.com/upstash/context7/HEAD/README.md': { text: readme } } });

    const filled = await call('POST', '/api/mcp/readme-fill', { input: 'https://github.com/upstash/context7', projectId: project.id });

    expect(filled.status).toBe(200);
    expect(filled.body).toEqual({
      spec: { name: 'context7', kind: 'local', command: 'npx', args: [{ value: '-y' }, { value: '@upstash/context7-mcp' }, { value: '', secret: true }], env: [{ name: 'API_KEY', value: '' }] },
    });
    expect(filled.text).not.toContain(SECRET);
    expect(backend.calls).toHaveLength(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.files).toEqual([]);
    expect(seen[0]!.cwd).not.toBe(repo);
    expect(dirname(seen[0]!.cwd)).toBe(join(rt.config.home, 'readme-fill'));
    // Created for the run and gone after it; the next fill gets a folder of its own.
    expect(existsSync(seen[0]!.cwd)).toBe(false);
    await call('POST', '/api/mcp/readme-fill', { input: 'https://github.com/upstash/context7', projectId: project.id });
    expect(seen).toHaveLength(2);
    expect(seen[1]!.cwd).not.toBe(seen[0]!.cwd);
    expect(readdirSync(join(rt.config.home, 'readme-fill'))).toEqual([]);
  });

  it('lists Codex for the servers to switch off in the same empty folder its README run starts in', async () => {
    const seen: string[] = [];
    const backend = new ScriptedBackend({
      script: (request) => {
        seen.push(request.cwd);
        return { answer: JSON.stringify({ name: 'context7', kind: 'remote', url: 'https://mcp.context7.com/mcp' }) };
      },
    });
    // Claude Code is not installed, so Codex reads the README.
    const probe: typeof fakeProbe = async (adapter) => ({ provider: adapter.id, installed: adapter.id !== 'claude-code', version: 'test', auth: { state: 'logged_in', source: 'test' } });
    const { call, project, repo, lister } = await setup({ backend, probe, replies: { 'https://raw.githubusercontent.com/upstash/context7/HEAD/README.md': { text: '# Context7' } } });

    expect((await call('POST', '/api/mcp/readme-fill', { input: 'https://github.com/upstash/context7', projectId: project.id })).body).toHaveProperty('spec');
    expect(backend.calls[0]!.agent.provider).toBe('codex');
    const listedIn = lister.mock.calls.filter(([adapter]) => adapter.id === 'codex').map(([, cwd]) => cwd);
    expect(listedIn.length).toBeGreaterThan(0);
    expect(new Set(listedIn)).toEqual(new Set([seen[0]]));
    expect(seen[0]).not.toBe(repo);
  });

  it('answers a README fill that cannot start with its error code, and 404 for an unknown project', async () => {
    const { call, project, fetchCalls } = await setup();
    expect(await call('POST', '/api/mcp/readme-fill', { input: 'docs', projectId: project.id })).toMatchObject({ status: 200, body: { error: 'not_github' } });
    expect(await call('POST', '/api/mcp/readme-fill', { input: 'https://github.com/a/b', projectId: project.id })).toMatchObject({ status: 200, body: { error: 'not_found' } });
    expect(await call('POST', '/api/mcp/readme-fill', { input: 'https://github.com/a/b', projectId: 'missing' })).toMatchObject({ status: 404, body: { error: { code: 'not_found', message: 'Project not found' } } });
    for (const bad of [{ input: 'https://github.com/a/b' }, { input: 'x'.repeat(501), projectId: project.id }, { input: '', projectId: project.id }, { input: 'x', projectId: project.id, extra: true }]) {
      expect((await call('POST', '/api/mcp/readme-fill', bad)).status, JSON.stringify(bad)).toBe(400);
    }
    // Only the README of a/b was asked for: nothing for the refused bodies or the unknown project.
    expect(fetchCalls.every((url) => url.startsWith('https://raw.githubusercontent.com/a/b/HEAD/'))).toBe(true);
    expect(fetchCalls).toHaveLength(2);
  });
});

describe('the preview', () => {
  const remote = { name: 'docs', kind: 'remote', url: `https://docs.example.test/mcp?key=${SECRET}`, headers: [{ name: 'Authorization', value: `Bearer ${SECRET}` }] };

  it('shows each CLI\'s command with every secret masked, and why a CLI cannot take the server', async () => {
    const { call } = await setup();
    const preview = await call('POST', '/api/mcp/preview', { spec: remote, providers: ['claude-code', 'codex', 'antigravity'] });
    expect(preview.status).toBe(200);
    expect(preview.body).toEqual({
      problems: [],
      commands: [
        { provider: 'claude-code', command: 'claude mcp add -s user --transport http docs "https://docs.example.test/mcp?••••" -H "Authorization: ••••"', support: { ok: true } },
        { provider: 'codex', command: null, support: { ok: false, reason: 'codex_headers', message: 'Codex cannot set these headers from its command line' } },
        { provider: 'antigravity', command: 'agy mcp add --header "Authorization: ••••" docs "https://docs.example.test/mcp?••••"', support: { ok: true } },
      ],
    });
    expect(preview.text).not.toContain(SECRET);
  });

  it('shows a filled secret sent as the placeholder exactly as the install will run it, and drops an unset one (R25)', async () => {
    const { call } = await setup();
    const preview = (value: string) => call('POST', '/api/mcp/preview', {
      spec: { name: 'docs', kind: 'remote', url: 'https://docs.example.test/mcp', headers: [{ name: 'Authorization', value }] },
      providers: ['claude-code', 'codex'],
    });

    // A filled header comes as "••••": Codex cannot take it, as it could not at install, and Claude shows the header.
    const filled = await preview('••••');
    expect(filled.body.commands).toEqual([
      { provider: 'claude-code', command: 'claude mcp add -s user --transport http docs https://docs.example.test/mcp -H "Authorization: ••••"', support: { ok: true } },
      { provider: 'codex', command: null, support: { ok: false, reason: 'codex_headers', message: 'Codex cannot set these headers from its command line' } },
    ]);
    // An unset header is left out, here as at install: Codex takes the server.
    const unset = await preview('');
    expect(unset.body.commands).toEqual([
      { provider: 'claude-code', command: 'claude mcp add -s user --transport http docs https://docs.example.test/mcp', support: { ok: true } },
      { provider: 'codex', command: 'codex mcp add docs --url https://docs.example.test/mcp', support: { ok: true } },
    ]);
    // A real value is still masked, should one ever be sent.
    const real = await preview(`Bearer ${SECRET}`);
    expect(real.body.commands).toEqual(filled.body.commands);
    expect(real.text).not.toContain(SECRET);

    // The same for an environment value and a secret argument, and docker keeps passing on a filled variable.
    const docker = {
      name: 'gh', kind: 'local', command: 'docker',
      args: [...['run', '-i', '--rm', '-e', 'GITHUB_TOKEN', '-e', 'GITHUB_HOST', 'ghcr.io/github/github-mcp-server'].map((value) => ({ value })), { value: '••••', secret: true }],
      env: [{ name: 'GITHUB_TOKEN', value: '••••' }, { name: 'GITHUB_HOST', value: '' }],
    };
    expect((await call('POST', '/api/mcp/preview', { spec: docker, providers: ['codex'] })).body.commands[0].command)
      .toBe('codex mcp add --env GITHUB_TOKEN=•••• gh -- docker run -i --rm -e GITHUB_TOKEN ghcr.io/github/github-mcp-server ••••');
  });

  it('leaves out the rows left empty, as the install does', async () => {
    const { call } = await setup();
    const spec = { name: 'docs', kind: 'remote', url: 'https://docs.example.test/mcp', headers: [{ name: 'Authorization', value: '' }] };
    expect((await call('POST', '/api/mcp/preview', { spec, providers: ['codex'] })).body).toEqual({
      problems: [],
      commands: [{ provider: 'codex', command: 'codex mcp add docs --url https://docs.example.test/mcp', support: { ok: true } }],
    });
    const docker = {
      name: 'gh', kind: 'local', command: 'docker',
      args: ['run', '-i', '--rm', '-e', 'GITHUB_TOKEN', 'ghcr.io/github/github-mcp-server'].map((value) => ({ value })),
      env: [{ name: 'GITHUB_TOKEN', value: '' }],
    };
    expect((await call('POST', '/api/mcp/preview', { spec: docker, providers: ['antigravity'] })).body.commands[0].command).toBe('agy mcp add gh -- docker run -i --rm ghcr.io/github/github-mcp-server');
  });

  it('names the problems of a spec that does not validate, and shows no command', async () => {
    const { call } = await setup();
    const spec = { name: '-bad name', kind: 'local', command: 'npx;rm', env: [{ name: '1A', value: SECRET }] };
    const preview = await call('POST', '/api/mcp/preview', { spec, providers: ['codex', 'claude-code'] });
    expect(preview.status).toBe(200);
    expect(preview.body).toEqual({
      problems: ['name', 'command', 'env_name'],
      commands: [{ provider: 'codex', command: null, support: { ok: true } }, { provider: 'claude-code', command: null, support: { ok: true } }],
    });
    expect(preview.text).not.toContain(SECRET);
    // A remote server without its URL: a problem, never a thrown error.
    expect((await call('POST', '/api/mcp/preview', { spec: { name: 'x', kind: 'remote' }, providers: ['codex'] })).body).toEqual({
      problems: ['missing_url'], commands: [{ provider: 'codex', command: null, support: { ok: true } }],
    });
  });

  it('refuses a spec or a list of CLIs the schema does not take', async () => {
    const { call } = await setup();
    const local = { name: 'x', kind: 'local', command: 'srv' };
    const row = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `H${i}`, value: 'v' }));
    for (const [what, body] of [
      ['no CLI', { spec: local, providers: [] }],
      ['a CLI twice', { spec: local, providers: ['codex', 'codex'] }],
      ['an unknown CLI', { spec: local, providers: ['gemini'] }],
      ['no providers', { spec: local }],
      ['no spec', { providers: ['codex'] }],
      ['a stray field', { spec: local, providers: ['codex'], extra: 1 }],
      ['a stray spec field', { spec: { ...local, shell: true }, providers: ['codex'] }],
      ['no name', { spec: { kind: 'local', command: 'srv' }, providers: ['codex'] }],
      ['an unknown kind', { spec: { ...local, kind: 'sse' }, providers: ['codex'] }],
      ['the project scope', { spec: { ...local, claudeScope: 'project' }, providers: ['codex'] }],
      ['a long name', { spec: { ...local, name: 'x'.repeat(2001) }, providers: ['codex'] }],
      ['a long URL', { spec: { name: 'x', kind: 'remote', url: `https://a.test/${'x'.repeat(2000)}` }, providers: ['codex'] }],
      ['a long description', { spec: { ...local, description: 'd'.repeat(501) }, providers: ['codex'] }],
      ['51 headers', { spec: { name: 'x', kind: 'remote', url: 'https://a.test', headers: row(51) }, providers: ['codex'] }],
      ['51 environment variables', { spec: { ...local, env: row(51) }, providers: ['codex'] }],
      ['51 arguments', { spec: { ...local, args: Array.from({ length: 51 }, () => ({ value: 'a' })) }, providers: ['codex'] }],
      ['a long header value', { spec: { name: 'x', kind: 'remote', url: 'https://a.test', headers: [{ name: 'K', value: 'v'.repeat(2001) }] }, providers: ['codex'] }],
      ['a header row with more', { spec: { name: 'x', kind: 'remote', url: 'https://a.test', headers: [{ name: 'K', value: 'v', secret: true }] }, providers: ['codex'] }],
      ['an argument with a name', { spec: { ...local, args: [{ name: 'a', value: 'b' }] }, providers: ['codex'] }],
      ['a secret mark that is no boolean', { spec: { ...local, args: [{ value: 'b', secret: 'yes' }] }, providers: ['codex'] }],
      ['an environment row without a value', { spec: { ...local, env: [{ name: 'A' }] }, providers: ['codex'] }],
    ] as const) {
      expect((await call('POST', '/api/mcp/preview', body)).status, what).toBe(400);
    }
    // At the limits it is taken.
    const atLimits = { name: 'x', kind: 'local', command: 'srv', description: 'd'.repeat(500), args: Array.from({ length: 50 }, () => ({ value: 'a'.repeat(2000) })), env: row(50) };
    expect((await call('POST', '/api/mcp/preview', { spec: atLimits, providers: ['codex'] })).status).toBe(200);
  });
});

describe('installing and removing over HTTP', () => {
  it('installs, lists and removes, and never answers with a secret', async () => {
    const { rt, call, project, runner, exits } = await setup();
    exits.codex = { exitCode: 1, stderr: `error: the server refused Bearer ${SECRET}` };
    const spec = {
      name: 'docs', description: 'Docs', kind: 'local', command: 'npx',
      args: [{ value: '-y' }, { value: 'docs-mcp' }, { value: SECRET, secret: true }],
      env: [{ name: 'API_KEY', value: SECRET }, { name: 'UNSET', value: '' }],
    };

    const installed = await call('POST', `/api/projects/${project.id}/mcp/install`, { spec, providers: ['claude-code', 'codex'], source: 'registry', registryId: 'io.example/docs' });

    expect(installed.status).toBe(200);
    expect(installed.body).toEqual([{ provider: 'claude-code', outcome: 'installed' }, { provider: 'codex', outcome: 'failed', reason: 'error: the server refused Bearer ••••' }]);
    expect(installed.text).not.toContain(SECRET);
    // The row left empty never reached the CLI.
    expect(runner.mock.calls[0]![1]).toEqual(['mcp', 'add', '-s', 'user', 'docs', '-e', `API_KEY=${SECRET}`, '--', 'npx', '-y', 'docs-mcp', SECRET]);

    const listed = await call('GET', '/api/mcp/installs');
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual([expect.objectContaining({ provider: 'claude-code', name: 'docs', scope: 'user', projectId: null, description: 'Docs', source: 'registry', registryId: 'io.example/docs' })]);
    expect(listed.text).not.toContain(SECRET);
    const id = listed.body[0].id as string;

    expect(await call('DELETE', `/api/projects/${project.id}/mcp/installs/${id}`)).toMatchObject({ status: 200, body: { provider: 'claude-code', outcome: 'removed' } });
    expect((await call('GET', '/api/mcp/installs')).body).toEqual([]);
    expect(await call('DELETE', `/api/projects/${project.id}/mcp/installs/${id}`)).toMatchObject({ status: 404, body: { error: { code: 'not_found', message: 'Installed server not found' } } });
    expect(rt.mcpInstall.installs()).toEqual([]);
  });

  it('refuses a spec that does not validate with its problems, before anything runs', async () => {
    const { call, project, runner } = await setup();
    const refused = await call('POST', `/api/projects/${project.id}/mcp/install`, {
      spec: { name: 'a b', kind: 'remote', url: 'https://a.test/mcp', headers: [{ name: 'K', value: SECRET }] }, providers: ['codex'], source: 'form',
    });
    expect(refused).toMatchObject({ status: 400, body: { error: { code: 'validation_error', details: { problems: ['name'] } } } });
    expect(refused.text).not.toContain(SECRET);
    expect(runner).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown project, and 400 for a body the schema does not take', async () => {
    const { call, project, runner } = await setup();
    const spec = { name: 'x', kind: 'local', command: 'srv' };
    expect(await call('POST', '/api/projects/missing/mcp/install', { spec, providers: ['codex'], source: 'form' })).toMatchObject({ status: 404, body: { error: { message: 'Project not found' } } });
    expect(await call('DELETE', '/api/projects/missing/mcp/installs/x')).toMatchObject({ status: 404, body: { error: { message: 'Project not found' } } });
    expect(await call('DELETE', `/api/projects/${project.id}/mcp/installs/x`)).toMatchObject({ status: 404, body: { error: { message: 'Installed server not found' } } });
    const install = `/api/projects/${project.id}/mcp/install`;
    for (const bad of [
      { spec, providers: ['codex'] },
      { spec, providers: ['codex'], source: 'cli' },
      { spec, providers: ['codex'], source: 'registry', registryId: 'x'.repeat(301) },
      { spec, providers: [], source: 'form' },
      { spec, providers: ['codex', 'codex'], source: 'form' },
      { spec, providers: ['codex'], source: 'form', extra: 1 },
      { spec: { ...spec, kind: 'stdio' }, providers: ['codex'], source: 'form' },
    ]) expect((await call('POST', install, bad)).status, JSON.stringify(bad)).toBe(400);
    expect(runner).not.toHaveBeenCalled();
  });

  it('keeps nothing of a body that holds secrets for an Idempotency-Key', async () => {
    const backend = new ScriptedBackend({ script: () => ({ answer: '{}' }) });
    const { rt, call, project, runner, answers } = await setup({ backend, replies: { 'https://raw.githubusercontent.com/a/b/HEAD/README.md': { text: `key ${SECRET}` } } });
    const key = { 'Idempotency-Key': 'install-key-0001' };
    const spec = { name: 'docs', kind: 'local', command: 'npx', env: [{ name: 'API_KEY', value: SECRET }] };

    const first = await call('POST', `/api/projects/${project.id}/mcp/install`, { spec, providers: ['codex'], source: 'form' }, key);
    expect(first.body).toEqual([{ provider: 'codex', outcome: 'installed' }]);
    // The same key again is a new request, not a replay of a stored one: the name is taken now.
    const again = await call('POST', `/api/projects/${project.id}/mcp/install`, { spec, providers: ['codex'], source: 'form' }, key);
    expect(again.body).toEqual([{ provider: 'codex', outcome: 'skipped', reason: 'Codex already has a server with this name' }]);
    expect(answers.codex?.map((s) => s.name)).toEqual(['docs']);
    expect(runner).toHaveBeenCalledTimes(1);

    // A different body under the same key is no conflict either: nothing was kept to compare it with.
    expect((await call('POST', '/api/mcp/preview', { spec, providers: ['codex'] }, key)).status).toBe(200);
    expect((await call('POST', '/api/mcp/preview', { spec: { ...spec, name: 'other' }, providers: ['codex'] }, key)).status).toBe(200);
    expect((await call('POST', '/api/mcp/readme-fill', { input: 'https://github.com/a/b', projectId: project.id }, key)).status).toBe(200);
    expect(rt.db.prepare('SELECT COUNT(*) AS n FROM http_idempotency').get()).toEqual({ n: 0 });
  });

  it('keeps the assignment routes reachable next to the install routes', async () => {
    const { call, project } = await setup();
    const mcp = `/api/projects/${project.id}/mcp`;
    // The body is wrong, so the assignment route itself answers: 400, not "no such route" or "no such CLI".
    expect((await call('POST', `${mcp}/assignments`, {})).status).toBe(400);
    expect(await call('DELETE', `${mcp}/assignments/x`)).toMatchObject({ status: 404, body: { error: { message: 'Assignment not found' } } });
    expect(await call('GET', `${mcp}/installs/x/tools`)).toMatchObject({ status: 404, body: { error: { message: 'No such CLI' } } });
    expect(await call('GET', `${mcp}/assignments/x/tools`)).toMatchObject({ status: 404, body: { error: { message: 'No such CLI' } } });
  });
});

describe('the Tools dialog over HTTP', () => {
  it('shows no policy for a server never listed, and checks the CLI, the server name and the project', async () => {
    const { call, project } = await setup();
    const tools = (provider: string, name: string, projectId = project.id) => `/api/projects/${projectId}/mcp/${provider}/${encodeURIComponent(name)}/tools`;
    expect(await call('GET', tools('codex', 'docs'))).toEqual({ status: 200, body: { policy: null, installed: false, ownGrantWider: false }, text: expect.any(String) });
    expect(await call('GET', tools('gemini', 'docs'))).toMatchObject({ status: 404, body: { error: { message: 'No such CLI' } } });
    expect(await call('POST', `${tools('gemini', 'docs')}/load`)).toMatchObject({ status: 404 });
    expect(await call('POST', tools('gemini', 'docs'), { mode: 'all' })).toMatchObject({ status: 404 });
    for (const name of ['-x', 'a b', 'a'.repeat(65), 'plugin:data:hex']) {
      expect((await call('GET', tools('codex', name))).status, name).toBe(400);
      expect((await call('POST', `${tools('codex', name)}/load`)).status, name).toBe(400);
      expect((await call('POST', tools('codex', name), { mode: 'all' })).status, name).toBe(400);
    }
    expect(await call('GET', tools('codex', 'docs', 'missing'))).toMatchObject({ status: 404, body: { error: { message: 'Project not found' } } });
    expect(await call('POST', `${tools('codex', 'docs', 'missing')}/load`)).toMatchObject({ status: 404, body: { error: { message: 'Project not found' } } });
    expect(await call('POST', tools('codex', 'docs', 'missing'), { mode: 'all' })).toMatchObject({ status: 404, body: { error: { message: 'Project not found' } } });
  });

  it('loads a Claude Code server from its own config, keyed by its scope', async () => {
    const { call, project, repo, home } = await setup();
    writeJson(join(home, '.claude.json'), {
      mcpServers: { shared: stdioDefinition('user-env'), remote: { type: 'sse', url: 'https://a.test/sse' } },
      projects: { [repo]: { mcpServers: { mine: stdioDefinition('local-env') } } },
    });
    const tools = (name: string) => `/api/projects/${project.id}/mcp/claude-code/${name}/tools`;

    const shared = await call('POST', `${tools('shared')}/load`);
    expect(shared.status).toBe(200);
    expect(shared.body.policy).toMatchObject({ provider: 'claude-code', serverName: 'shared', projectId: null, mode: 'all', listedAt: expect.any(String) });
    expect(shared.body.policy.tools).toEqual([{ name: 'peek', description: 'Reads user-env and more', readOnly: true }, { name: 'poke', description: 'Changes something', readOnly: false }]);

    // A local-scope server's policy belongs to this project.
    const mine = await call('POST', `${tools('mine')}/load`);
    expect(mine.body.policy).toMatchObject({ serverName: 'mine', projectId: project.id });
    expect(mine.body.policy.tools[0].description).toBe('Reads local-env and more');
    expect((await call('GET', tools('mine'))).body.policy).toMatchObject({ projectId: project.id, listedAt: mine.body.policy.listedAt });

    // An SSE server, and one the config does not have, cannot be listed.
    expect(await call('POST', `${tools('remote')}/load`)).toMatchObject({ status: 200, body: { error: 'not_supported' } });
    expect(await call('POST', `${tools('nowhere')}/load`)).toMatchObject({ status: 200, body: { error: 'not_supported' } });
    expect((await call('GET', tools('remote'))).body.policy).toBeNull();
  });

  it('lists a Claude Code server that wants a sign-in through Claude Code itself', async () => {
    const remote = await httpMcp('authorization', 'Bearer never-sent', []);
    const seen = { args: [] as string[], config: undefined as unknown, cwd: '' };
    const stream = vi.fn<CliRunnerStream>(async (_binary, args, opts) => {
      const file = args[args.indexOf('--mcp-config') + 1]!;
      seen.args = args;
      seen.cwd = opts.cwd;
      seen.config = JSON.parse(readFileSync(file, 'utf8'));
      opts.onStdoutLine?.(JSON.stringify({ type: 'system', subtype: 'init', tools: ['mcp__oauth__search', 'Read'], mcp_servers: [{ name: 'oauth', status: 'connected' }] }));
      const result: RunResult = { exitCode: null, signal: 'SIGTERM', timedOut: false, cancelled: true, durationMs: 1, stdout: '', stderr: '', truncated: false };
      return result;
    });
    const { call, project, repo, home, rt } = await setup({ stream });
    const definition = { type: 'http', url: remote.url, headers: { Authorization: `Bearer ${SECRET}` } };
    writeJson(join(home, '.claude.json'), { mcpServers: { oauth: definition } });

    const loaded = await call('POST', `/api/projects/${project.id}/mcp/claude-code/oauth/tools/load`);

    expect(loaded.status).toBe(200);
    expect(loaded.body.policy.tools).toEqual([{ name: 'search', description: '', readOnly: null }]);
    expect(loaded.text).not.toContain(SECRET);
    // The server answered 401 to the definition's own header first.
    expect(remote.seen[0]!.authorization).toBe(`Bearer ${SECRET}`);
    expect(stream).toHaveBeenCalledTimes(1);
    expect(seen.config).toEqual({ mcpServers: { oauth: definition } });
    expect(seen.cwd).toBe(repo);
    // The private config file is gone.
    const mcpDir = runMcpDir(rt.config.home);
    expect(existsSync(mcpDir) ? readdirSync(mcpDir) : []).toEqual([]);
  });

  it('says the server wants a sign-in when Claude Code cannot list it either', async () => {
    const remote = await httpMcp('authorization', 'Bearer never-sent', []);
    const stream = vi.fn<CliRunnerStream>(async (_binary, _args, opts) => {
      opts.onStdoutLine?.(JSON.stringify({ type: 'system', subtype: 'init', tools: ['Read'], mcp_servers: [{ name: 'oauth', status: 'needs-auth' }] }));
      const result: RunResult = { exitCode: null, signal: 'SIGTERM', timedOut: false, cancelled: true, durationMs: 1, stdout: '', stderr: '', truncated: false };
      return result;
    });
    const { call, project, home } = await setup({ stream });
    writeJson(join(home, '.claude.json'), { mcpServers: { oauth: { type: 'http', url: remote.url } } });
    expect((await call('POST', `/api/projects/${project.id}/mcp/claude-code/oauth/tools/load`)).body).toEqual({ error: 'auth' });
    expect(stream).toHaveBeenCalledTimes(1);
    expect((await call('GET', `/api/projects/${project.id}/mcp/claude-code/oauth/tools`)).body.policy).toBeNull();
  });

  it('never starts a .mcp.json server Claude Code has not approved for this repo (R26)', async () => {
    const remote = await httpMcp('authorization', 'Bearer never-sent', []);
    const stream = vi.fn<CliRunnerStream>();
    const { call, project, repo, home, dir: root } = await setup({ stream });
    const pidFile = join(repo, 'started.pid');
    const watched = (tag: string) => ({ ...stdioDefinition(tag), env: { FIXTURE_TAG: tag, FIXTURE_PID_FILE: pidFile } });
    writeJson(join(repo, '.mcp.json'), { mcpServers: { approved: watched('approved'), pending: watched('pending'), declined: watched('declined'), web: { type: 'http', url: remote.url } } });
    const approvals = (entry: object) => writeJson(join(home, '.claude.json'), { projects: { [repo]: entry } });
    approvals({ enabledMcpjsonServers: ['approved', 'declined'], disabledMcpjsonServers: ['declined'] });
    const load = (name: string) => call('POST', `/api/projects/${project.id}/mcp/claude-code/${name}/tools/load`);

    // Not approved yet, or turned off here: nothing starts, not even the sign-in listing through Claude Code.
    for (const name of ['pending', 'declined', 'web']) expect((await load(name)).body, name).toEqual({ error: 'not_approved' });
    expect(existsSync(pidFile)).toBe(false);
    expect(remote.seen).toEqual([]);
    expect(stream).not.toHaveBeenCalled();
    expect((await call('GET', `/api/projects/${project.id}/mcp/claude-code/pending/tools`)).body.policy).toBeNull();

    // Approved: listed, and its policy belongs to this project.
    const approved = await load('approved');
    expect(approved.body.policy).toMatchObject({ provider: 'claude-code', serverName: 'approved', projectId: project.id });
    expect(approved.body.policy.tools[0].description).toBe('Reads approved and more');
    expect(existsSync(pidFile)).toBe(true);
    expect((await call('GET', `/api/projects/${project.id}/mcp/claude-code/approved/tools`)).body.policy).toMatchObject({ projectId: project.id, listedAt: approved.body.policy.listedAt });

    // "Approve all" covers the others, but not the one turned off here.
    approvals({ enableAllProjectMcpServers: true, disabledMcpjsonServers: ['declined'] });
    expect((await load('pending')).body.policy).toMatchObject({ serverName: 'pending', projectId: project.id });
    expect((await load('declined')).body).toEqual({ error: 'not_approved' });
  });

  // Claude Code 2.1.289 writes the person's answer to .claude/settings.local.json and reads it from there
  // only while git does not track that file (PROVIDER-SMOKE-REPORT, "Installing MCP servers").
  it('counts an approval in .claude/settings.local.json only while git does not track that file', async () => {
    const stream = vi.fn<CliRunnerStream>();
    const { call, project, repo, dir: root } = await setup({ stream });
    const pidFile = join(repo, 'local.pid');
    writeJson(join(repo, '.mcp.json'), { mcpServers: { mine: { ...stdioDefinition('mine'), env: { FIXTURE_TAG: 'mine', FIXTURE_PID_FILE: pidFile } } } });
    writeJson(join(repo, '.claude', 'settings.local.json'), { enabledMcpjsonServers: ['mine'] });
    const load = () => call('POST', `/api/projects/${project.id}/mcp/claude-code/mine/tools/load`);

    expect((await load()).body.policy).toMatchObject({ serverName: 'mine', projectId: project.id });
    expect(existsSync(pidFile)).toBe(true);

    // Committed with the repository, the answer is not the person's: Claude Code ignores it, so nothing starts.
    rmSync(pidFile);
    execFileSync('git', ['add', '-f', '.claude/settings.local.json'], { cwd: repo });
    expect((await load()).body).toEqual({ error: 'not_approved' });
    expect(existsSync(pidFile)).toBe(false);
    expect(stream).not.toHaveBeenCalled();
  });

  it('loads a Codex server from `codex mcp get`, with the variables it names', async () => {
    const { rt, call, project, runner, codexGet } = await setup();
    codexGet.docs = {
      exitCode: 0,
      stdout: JSON.stringify({
        name: 'docs', enabled: true, disabled_reason: null,
        transport: { type: 'stdio', command: process.execPath, args: [FIXTURE, 'normal'], env: { FIXTURE_TAG: 'codex-env' }, env_vars: [], cwd: null },
        enabled_tools: null, disabled_tools: null, startup_timeout_sec: null, tool_timeout_sec: null,
      }),
    };

    const loaded = await call('POST', `/api/projects/${project.id}/mcp/codex/docs/tools/load`);

    expect(loaded.status).toBe(200);
    expect(loaded.body.policy).toMatchObject({ provider: 'codex', serverName: 'docs', projectId: null });
    expect(loaded.body.policy.tools[0]).toEqual({ name: 'peek', description: 'Reads codex-env and more', readOnly: true });
    // Codex is asked where the install commands run, the Orqestria data folder.
    expect(runner).toHaveBeenCalledWith('codex', ['mcp', 'get', 'docs', '--json'], rt.config.home, 30_000);

    // Not there, not JSON, not a shape it knows, or too slow.
    expect((await call('POST', `/api/projects/${project.id}/mcp/codex/gone/tools/load`)).body).toEqual({ error: 'not_supported' });
    codexGet.junk = { exitCode: 0, stdout: 'not json' };
    expect((await call('POST', `/api/projects/${project.id}/mcp/codex/junk/tools/load`)).body).toEqual({ error: 'not_supported' });
    codexGet.odd = { exitCode: 0, stdout: JSON.stringify({ name: 'odd', transport: { type: 'websocket', url: 'wss://a.test' } }) };
    expect((await call('POST', `/api/projects/${project.id}/mcp/codex/odd/tools/load`)).body).toEqual({ error: 'not_supported' });
    codexGet.slow = { exitCode: null, timedOut: true };
    expect((await call('POST', `/api/projects/${project.id}/mcp/codex/slow/tools/load`)).body).toEqual({ error: 'timeout' });
    // A server the person switched off in Codex is not started to list it, and the dialog says why.
    const pidFile = join(rt.config.home, 'off.pid');
    codexGet.off = {
      exitCode: 0,
      stdout: JSON.stringify({ name: 'off', enabled: false, transport: { type: 'stdio', command: process.execPath, args: [FIXTURE, 'normal'], env: { FIXTURE_PID_FILE: pidFile }, env_vars: [], cwd: null } }),
    };
    expect((await call('POST', `/api/projects/${project.id}/mcp/codex/off/tools/load`)).body).toEqual({ error: 'switched_off' });
    expect(existsSync(pidFile)).toBe(false);
  });

  it('loads a Codex HTTP server with the bearer token its variable holds', async () => {
    const remote = await httpMcp('authorization', `Bearer ${SECRET}`, [{ name: 'search', annotations: { readOnlyHint: true } }]);
    const { call, project, codexGet } = await setup();
    codexGet.docs = {
      exitCode: 0,
      stdout: JSON.stringify({ name: 'docs', enabled: true, transport: { type: 'streamable_http', url: remote.url, bearer_token_env_var: 'ORQ_TEST_MCP_TOKEN', http_headers: { 'X-Team': 'blue' }, env_http_headers: null } }),
    };
    vi.stubEnv('ORQ_TEST_MCP_TOKEN', SECRET);
    try {
      const loaded = await call('POST', `/api/projects/${project.id}/mcp/codex/docs/tools/load`);
      expect(loaded.body.policy.tools).toEqual([{ name: 'search', description: '', readOnly: true }]);
      expect(loaded.text).not.toContain(SECRET);
      expect(remote.seen[0]).toMatchObject({ authorization: `Bearer ${SECRET}`, 'x-team': 'blue' });
    } finally {
      vi.unstubAllEnvs();
    }
    // Without the variable, the server wants a sign-in Orqestria does not have; Codex has no fallback.
    expect((await call('POST', `/api/projects/${project.id}/mcp/codex/docs/tools/load`)).body).toEqual({ error: 'auth' });
  });

  it('loads an Antigravity server from its mcp_config.json, and nothing from a file it cannot read', async () => {
    const remote = await httpMcp('x-api-key', SECRET, [{ name: 'search' }]);
    const { call, project, home } = await setup();
    const config = join(home, '.gemini', 'config', 'mcp_config.json');
    writeJson(config, { mcpServers: { local: stdioDefinition('agy-env'), web: { serverUrl: remote.url, headers: { 'X-Api-Key': SECRET } }, old: { httpUrl: remote.url, headers: { 'X-Api-Key': SECRET } } } });
    const load = (name: string) => call('POST', `/api/projects/${project.id}/mcp/antigravity/${name}/tools/load`);

    const local = await load('local');
    expect(local.body.policy).toMatchObject({ provider: 'antigravity', serverName: 'local', projectId: null });
    expect(local.body.policy.tools[0].description).toBe('Reads agy-env and more');
    const web = await load('web');
    expect(toolNames(web.body)).toEqual(['search']);
    expect(web.text).not.toContain(SECRET);
    expect(toolNames((await load('old')).body)).toEqual(['search']);
    expect((await load('missing')).body).toEqual({ error: 'not_supported' });

    // Switched off with `agy mcp disable`: not started, and the dialog says why.
    const pidFile = join(home, 'agy-off.pid');
    writeJson(config, { mcpServers: { off: { ...stdioDefinition('off'), env: { FIXTURE_TAG: 'off', FIXTURE_PID_FILE: pidFile }, disabled: true } } });
    expect((await load('off')).body).toEqual({ error: 'switched_off' });
    expect(existsSync(pidFile)).toBe(false);

    writeFileSync(config, '{ not json');
    expect((await load('local')).body).toEqual({ error: 'not_supported' });
  });

  it('saves a policy over a listing, and refuses one the listing cannot back', async () => {
    const { call, project, home } = await setup();
    writeJson(join(home, '.gemini', 'config', 'mcp_config.json'), { mcpServers: { local: stdioDefinition('x') } });
    const tools = `/api/projects/${project.id}/mcp/antigravity/local/tools`;

    expect(await call('POST', tools, { mode: 'read_only' })).toMatchObject({ status: 400, body: { error: { message: "Load the server's tools first; until then only All tools can be chosen" } } });
    await call('POST', `${tools}/load`);
    const saved = await call('POST', tools, { mode: 'choose', allowed: ['poke'] });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ policy: { mode: 'choose', allowed: ['poke'] }, installed: false });
    expect((await call('GET', tools)).body.policy).toMatchObject({ mode: 'choose', allowed: ['poke'] });
    expect(await call('POST', tools, { mode: 'choose', allowed: ['nope'] })).toMatchObject({ status: 400, body: { error: { code: 'validation_error' } } });

    for (const bad of [{}, { mode: 'some' }, { mode: 'choose', allowed: Array.from({ length: 301 }, (_, i) => `t${i}`) }, { mode: 'choose', allowed: ['x'.repeat(129)] }, { mode: 'all', extra: 1 }, { mode: 'choose', allowed: [1] }]) {
      expect((await call('POST', tools, bad)).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it('shows the person why the Antigravity grants could not be changed', async () => {
    const { call, project, home, answers } = await setup();
    const remote = await httpMcp('x-api-key', 'k', [{ name: 'peek', annotations: { readOnlyHint: true } }, { name: 'poke' }]);
    writeJson(join(home, '.gemini', 'config', 'mcp_config.json'), { mcpServers: { web: { serverUrl: remote.url, headers: { 'X-Api-Key': 'k' } } } });
    const spec = { name: 'web', kind: 'remote', url: remote.url, headers: [{ name: 'X-Api-Key', value: 'k' }] };
    expect((await call('POST', `/api/projects/${project.id}/mcp/install`, { spec, providers: ['antigravity'], source: 'form' })).body).toEqual([{ provider: 'antigravity', outcome: 'installed' }]);
    expect(answers.antigravity?.map((s) => s.name)).toEqual(['web']);
    const tools = `/api/projects/${project.id}/mcp/antigravity/web/tools`;
    expect((await call('POST', `${tools}/load`)).body).toMatchObject({ installed: true, policy: { mode: 'all' } });

    // The settings file Orqestria keeps its grants in is broken: the change is refused, and says why.
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), '{ broken');
    expect(await call('POST', tools, { mode: 'read_only' })).toMatchObject({ status: 409, body: { error: { code: 'conflict', message: expect.stringContaining('settings.json') } } });
    expect((await call('GET', tools)).body.policy).toMatchObject({ mode: 'all' });
  });
});

describe('the definition a listing is built from', () => {
  const cwd = '/repo';

  it('reads Claude Code\'s stdio and http servers, and nothing else', () => {
    expect(toolSourceOf('claude-code', { command: 'srv', args: ['-y'], env: { A: '1' } }, { cwd })).toEqual({ kind: 'stdio', command: 'srv', args: ['-y'], env: { A: '1' }, cwd });
    expect(toolSourceOf('claude-code', { type: 'stdio', command: 'srv' }, { cwd })).toEqual({ kind: 'stdio', command: 'srv', args: [], env: {}, cwd });
    expect(toolSourceOf('claude-code', { type: 'http', url: 'https://a.test/mcp', headers: { K: 'v' } }, { cwd })).toEqual({ kind: 'http', url: 'https://a.test/mcp', headers: { K: 'v' } });
    for (const definition of [
      { type: 'sse', url: 'https://a.test/sse' },
      { type: 'http' },
      { command: '' },
      { command: 'srv', args: ['ok', 1] },
      { command: 'srv', env: { A: 1 } },
      { type: 'http', url: 'https://a.test', headers: { K: ['v'] } },
      { type: 'ws', url: 'wss://a.test' },
      'srv',
      null,
    ]) expect(toolSourceOf('claude-code', definition, { cwd }), JSON.stringify(definition)).toBeNull();
  });

  it('reads Codex\'s transports with the variables they name', () => {
    const env = { TOKEN: 't0k', KEY: 'k3y', FROM_HOST: 'h' };
    expect(toolSourceOf('codex', { name: 'x', transport: { type: 'stdio', command: 'srv', args: ['a'], env: { A: '1', FROM_HOST: 'mine' }, env_vars: ['FROM_HOST', 'NOT_SET'], cwd: null } }, { cwd, env }))
      .toEqual({ kind: 'stdio', command: 'srv', args: ['a'], env: { A: '1', FROM_HOST: 'h' }, cwd });
    expect(toolSourceOf('codex', { transport: { type: 'stdio', command: 'srv', args: [], env: null, env_vars: [], cwd: '/srv/dir' } }, { cwd, env }))
      .toEqual({ kind: 'stdio', command: 'srv', args: [], env: {}, cwd: '/srv/dir' });
    expect(toolSourceOf('codex', {
      transport: { type: 'streamable_http', url: 'https://a.test/mcp', bearer_token_env_var: 'TOKEN', http_headers: { 'X-A': '1' }, env_http_headers: { 'X-Key': 'KEY', 'X-None': 'NOT_SET' }, http_headers_helper: null },
    }, { cwd, env })).toEqual({ kind: 'http', url: 'https://a.test/mcp', headers: { 'X-A': '1', 'X-Key': 'k3y', Authorization: 'Bearer t0k' } });
    expect(toolSourceOf('codex', { transport: { type: 'streamable_http', url: 'https://a.test/mcp', bearer_token_env_var: 'NOT_SET', http_headers: null, env_http_headers: null } }, { cwd, env }))
      .toEqual({ kind: 'http', url: 'https://a.test/mcp', headers: {} });
    // A bearer variable that is set but empty sends no Authorization header.
    expect(toolSourceOf('codex', { transport: { type: 'streamable_http', url: 'https://a.test/mcp', bearer_token_env_var: 'EMPTY', http_headers: null, env_http_headers: null } }, { cwd, env: { EMPTY: '' } }))
      .toEqual({ kind: 'http', url: 'https://a.test/mcp', headers: {} });
    // A server the person switched off is not started.
    expect(toolSourceOf('codex', { enabled: false, transport: { type: 'stdio', command: 'srv', args: [], env: null, env_vars: [], cwd: null } }, { cwd, env })).toBeNull();
    expect(toolSourceOf('codex', { enabled: true, transport: { type: 'stdio', command: 'srv', args: [], env: null, env_vars: [], cwd: null } }, { cwd, env })).not.toBeNull();
    for (const definition of [{ transport: { type: 'sse', url: 'https://a.test' } }, { transport: { type: 'stdio' } }, { name: 'x' }, { transport: { type: 'streamable_http', url: 'https://a.test', http_headers: { K: 1 } } }, []]) {
      expect(toolSourceOf('codex', definition, { cwd, env }), JSON.stringify(definition)).toBeNull();
    }
  });

  it('reads Antigravity\'s servers by command or by URL', () => {
    expect(toolSourceOf('antigravity', { command: 'srv', args: ['a'], env: { A: '1' } }, { cwd })).toEqual({ kind: 'stdio', command: 'srv', args: ['a'], env: { A: '1' }, cwd });
    expect(toolSourceOf('antigravity', { serverUrl: 'https://a.test/mcp', headers: { K: 'v' } }, { cwd })).toEqual({ kind: 'http', url: 'https://a.test/mcp', headers: { K: 'v' } });
    expect(toolSourceOf('antigravity', { url: 'https://a.test/mcp' }, { cwd })).toEqual({ kind: 'http', url: 'https://a.test/mcp', headers: {} });
    expect(toolSourceOf('antigravity', { httpUrl: 'https://a.test/mcp' }, { cwd })).toEqual({ kind: 'http', url: 'https://a.test/mcp', headers: {} });
    for (const definition of [{}, { serverUrl: 7 }, { command: 'srv', args: 'a' }, { serverUrl: 'https://a.test', headers: { K: null } }]) {
      expect(toolSourceOf('antigravity', definition, { cwd }), JSON.stringify(definition)).toBeNull();
    }
  });

  // The entries exactly as the CLIs wrote them for a test server on 2026-10-19 (PROVIDER-SMOKE-REPORT,
  // "Installing MCP servers"), values replaced: `codex mcp get --json` and `codex mcp list --json`
  // (codex 0.155.0), `mcpServers` of ~/.gemini/config/mcp_config.json (agy 1.4.2).
  it('reads the definitions the CLIs really write', () => {
    expect(toolSourceOf('codex', {
      name: 'srv', enabled: true, disabled_reason: null,
      transport: { type: 'stdio', command: 'node', args: ['/srv/server.mjs', 'cli'], env: { TAG: 'one', LOG: '/tmp/log' }, env_vars: [], cwd: null },
      enabled_tools: null, disabled_tools: null, startup_timeout_sec: null, tool_timeout_sec: null,
    }, { cwd, env: {} })).toEqual({ kind: 'stdio', command: 'node', args: ['/srv/server.mjs', 'cli'], env: { TAG: 'one', LOG: '/tmp/log' }, cwd });
    expect(toolSourceOf('codex', {
      name: 'docs', enabled: true, disabled_reason: null,
      transport: { type: 'streamable_http', url: 'https://docs.example.test/mcp', bearer_token_env_var: null, http_headers: null, env_http_headers: null, http_headers_helper: null },
      startup_timeout_sec: null, tool_timeout_sec: null, auth_status: 'not_logged_in',
    }, { cwd, env: {} })).toEqual({ kind: 'http', url: 'https://docs.example.test/mcp', headers: {} });
    expect(toolSourceOf('antigravity', { args: ['/srv/server.mjs', 'cli'], command: 'node', disabled: false, env: { TAG: 'one' } }, { cwd }))
      .toEqual({ kind: 'stdio', command: 'node', args: ['/srv/server.mjs', 'cli'], env: { TAG: 'one' }, cwd });
    expect(toolSourceOf('antigravity', { disabled: false, headers: { 'X-Key': 'v' }, serverUrl: 'https://docs.example.test/mcp' }, { cwd }))
      .toEqual({ kind: 'http', url: 'https://docs.example.test/mcp', headers: { 'X-Key': 'v' } });
    // `agy mcp disable` sets it: a server the person switched off is not started, as with Codex.
    expect(toolSourceOf('antigravity', { args: [], command: 'node', disabled: true }, { cwd })).toBeNull();
    expect(toolSourceOf('antigravity', { disabled: true, serverUrl: 'https://docs.example.test/mcp' }, { cwd })).toBeNull();
  });
});

describe('whether git tracks the local settings file', () => {
  it('says untracked only when git says it knows no such file', async () => {
    const root = scratchDir();
    try {
      const repo = await makeRepo(root);
      mkdirSync(join(repo, '.claude'), { recursive: true });
      writeFileSync(join(repo, '.claude', 'settings.local.json'), '{}');
      expect(await gitTracks(repo, '.claude/settings.local.json')).toBe(false);
      execFileSync('git', ['add', '-f', '.claude/settings.local.json'], { cwd: repo });
      expect(await gitTracks(repo, '.claude/settings.local.json')).toBe(true);
      // No repository (git exits 128): unknown, so it counts as tracked and approves nothing.
      // Outside the checkout the tests run in, or git would find that one.
      const plain = mkdtempSync(join(tmpdir(), 'orq-no-repo-'));
      try {
        expect(await gitTracks(plain, '.claude/settings.local.json')).toBe(true);
      } finally {
        rmSync(plain, { recursive: true, force: true });
      }
    } finally {
      cleanup(root);
    }
  });

  it('counts a git that is too slow or cannot be run as tracking the file', async () => {
    const tooSlow = vi.fn(async () => ({ stdout: '', stderr: '', exitCode: null, truncated: false }));
    expect(await gitTracks('/repo', '.claude/settings.local.json', tooSlow)).toBe(true);
    const broken = vi.fn(async () => { throw new Error('spawn git ENOENT'); });
    expect(await gitTracks('/repo', '.claude/settings.local.json', broken)).toBe(true);
    // Asked like every git call of Orqestria's (no fsmonitor program, hooks or prompts), for that file only.
    expect(tooSlow).toHaveBeenCalledWith('/repo', ['-c', 'core.fsmonitor=false', 'ls-files', '--error-unmatch', '--', '.claude/settings.local.json'], { allowFailure: true, timeoutMs: 10_000 });
  });
});
