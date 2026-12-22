/**
 * Browser test harness: a Orqestria runtime with the scripted backend (no model calls) and fixed
 * seed data, the built UI served by the real HTTP server, and the installed Google Chrome driven
 * through playwright-core (no browser download). Everything lives under <repo>/.scratch/e2e-*.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpTestServer } from 'node:http';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { adapters, MCP_SERVER_NAME, type listModels, type McpListing, type McpServerInfo, type ProviderAdapter, type ProviderId } from '@orqestria/providers';
import { createHttpServer, createRuntime, DEFAULT_TEAM, ProviderHealthService, seedDefaultTeam, ScriptedBackend, type Runtime, type ScriptFn } from '@orqestria/server';
// Publish's fakes live with the server's tests and its CLI runner is not part of the package's public surface.
import type { PlanInput } from '../../server/src/publish/adapters/contract.ts';
import type { DomainFacts } from '../../server/src/publish/domains/detect.ts';
import type { DomainChecks } from '../../server/src/publish/service/domains.ts';
import type { Json, PlanDraft, PlannedStep } from '../../server/src/publish/types.ts';
import { PublishTools } from '../../server/src/publish/tools.ts';
import { FakeAdapter } from '../../server/test/publish/fakeAdapter.ts';
import { makeRuntime } from '../../server/test/helpers.ts';

type RuntimeDeps = NonNullable<Parameters<typeof createRuntime>[1]>;
type CliRunner = NonNullable<RuntimeDeps['mcpRun']>;
type CliRunnerStream = NonNullable<RuntimeDeps['mcpRunStream']>;
type McpFetch = NonNullable<RuntimeDeps['mcpFetch']>;

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const UI_DIST = join(ROOT, 'packages/ui/dist');
export const E2E_DIR = join(ROOT, 'packages/e2e');
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export interface App {
  rt: Runtime;
  url: string;
  token: string;
  projectId: string;
  ids: Record<string, string>;
  /** What the fake CLI runner was asked to run and what the fake fetch was asked for; nothing started and nothing left the machine. */
  cli: FakeMcp['seen'];
  /** The scripted host Publish runs against (the real one would start the `vercel` CLI): `seedPublishedRun` scripts it. */
  publishHost: FakeAdapter;
  /**
   * What Publish's domain checks were asked, as "zone x.hu", "detect x.hu", "dns x.hu" and "https x.hu". They answer
   * "not reachable", so nothing asked DNS, RDAP or a web server, and the check loop is not started here either.
   */
  domainAsked: string[];
  browser: Browser;
  context: BrowserContext;
  page: Page;
  close(): Promise<void>;
}

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'Looks right; the change is scoped and tested.', findings: [] });
/**
 * The reviewers of a phase run in parallel, and which of them is recorded first would depend on
 * small timing differences (and on the code of the day). Each answers a little later than the
 * agent before it in the default team, so the events, and what the dashboard and the Git page
 * list first, come in the same order every run.
 */
const REVIEWER_STAGGER_MS = 30;
const script: ScriptFn = async (req) => {
  if (req.role === 'reviewer') {
    const turn = DEFAULT_TEAM.findIndex((agent) => agent.name === req.agent.name);
    await new Promise<void>((resolve) => setTimeout(resolve, REVIEWER_STAGGER_MS * Math.max(turn, 0)));
    return { answer: APPROVE };
  }
  if (req.mode === 'workspace_write') {
    writeFileSync(join(req.cwd, 'status-cache.ts'), `export const ttlSeconds = 30; // ${req.phase}\n`);
    return { answer: `Implemented the ${req.phase.replace(/_/g, ' ')} step.` };
  }
  if (req.phase === 'design') return { answer: '# Design\n\nCache in SQLite.\n\n## ADR: Use SQLite for the status cache\nIt survives restarts. Alternatives: memory, Redis.' };
  // The knowledge steps end with their own block (packages/server/src/workflow/knowledgeSteps.ts).
  if (req.phase === 'knowledge_review') return { answer: '# Knowledge review\n\nThe service architecture covers this change.\n\n```knowledge-review\n{"relevant":[],"contradictions":[],"outdated":[]}\n```' };
  if (req.phase === 'knowledge_update') return { answer: 'Every document is still right.\n\n```knowledge-update\n{"revalidated":[],"outdated":[]}\n```' };
  return { answer: `# ${req.phase.replace(/_/g, ' ')}\n\nThe status endpoint returns the cached build status as JSON. The cache expires after 30 seconds.` };
};

/**
 * Creates a work item with a fixed id. The Git page colours a development by a hash of its work
 * item's id, so with random ids the page (and its screenshot) would be painted differently on
 * every run. create() draws the id with randomUUID() before it draws anything else; that one draw
 * is replaced, and the id read back, so a change in that order fails here and not as a flaky image.
 */
function createWithId(rt: Runtime, id: string, input: Parameters<Runtime['workItems']['create']>[0]): ReturnType<Runtime['workItems']['create']> {
  const nodeCrypto = createRequire(import.meta.url)('node:crypto') as { randomUUID: typeof import('node:crypto').randomUUID };
  const draw = nodeCrypto.randomUUID;
  let replaced = false;
  nodeCrypto.randomUUID = ((...args: Parameters<typeof draw>) => {
    if (replaced) return draw(...args);
    replaced = true;
    return id as ReturnType<typeof draw>;
  }) as typeof draw;
  syncBuiltinESMExports();
  try {
    const item = rt.workItems.create(input, 'seed');
    if (item.id !== id) throw new Error(`The work item got ${item.id} instead of ${id}: create() no longer draws its id first`);
    return item;
  } finally {
    nodeCrypto.randomUUID = draw;
    syncBuiltinESMExports();
  }
}

/** Fixed MCP listings per CLI, so the Integrations page looks the same on every run. */
const MCP_SERVERS: Record<ProviderId, McpServerInfo[]> = {
  'claude-code': [
    { name: 'claude.ai Gmail', kind: 'connector', transport: 'http', host: null, status: 'connected' },
    { name: 'claude.ai Canva', kind: 'connector', transport: 'http', host: null, status: 'needs_sign_in' },
    { name: 'plugin:data:hex', kind: 'plugin', transport: 'http', host: null, status: 'needs_sign_in' },
    { name: 'local-tools', kind: 'own', transport: 'stdio', host: null, status: 'connected' },
  ],
  codex: [
    { name: 'freshdesk', kind: 'own', transport: 'stdio', host: null, status: 'on' },
    { name: 'contenttrail', kind: 'own', transport: 'http', host: 'mcp.example.test', status: 'on_signed_in', oauth: true },
    { name: 'Adobe', kind: 'own', transport: 'http', host: 'adobe.example.test', status: 'needs_sign_in', oauth: true },
    { name: 'computer-use', kind: 'own', transport: 'stdio', host: null, status: 'off' },
  ],
  antigravity: [
    { name: 'context7', kind: 'own', transport: 'http', host: 'mcp.context7.com', status: 'on' },
    { name: 'blender', kind: 'own', transport: 'stdio', host: null, status: 'on' },
  ],
};

/** A command the fake CLI runner was asked to run. It started nothing. */
export interface FakeCliCall {
  binary: string;
  args: string[];
  cwd: string;
}

/** The tools of the MCP server the harness runs on loopback: what the Tools dialog lists. */
const FIXTURE_TOOLS = [
  { name: 'search_docs', description: 'Search the documentation of a library', annotations: { readOnlyHint: true } },
  { name: 'get_page', description: 'Read one page of the documentation', annotations: { readOnlyHint: true } },
  { name: 'save_note', description: 'Save a note next to a page', annotations: { readOnlyHint: false } },
];

/**
 * A small MCP server (streamable HTTP, JSON answers) on 127.0.0.1, for the Tools dialog's "Load
 * tools": it answers `initialize` and `tools/list`, and nothing else is reachable from it.
 */
async function startFixtureMcpServer(): Promise<{ url: string; close(): Promise<void> }> {
  const server = createHttpTestServer((req, res) => {
    if (req.method !== 'POST') {
      // DELETE ends the session.
      res.writeHead(200).end();
      return;
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => (body += chunk));
    req.on('end', () => {
      const message = JSON.parse(body) as { id?: number; method?: string; params?: { protocolVersion?: string } };
      // A notification has no id and no answer.
      if (message.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const result = message.method === 'initialize'
        ? { protocolVersion: message.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture-docs', version: '1.0.0' } }
        : message.method === 'tools/list' ? { tools: FIXTURE_TOOLS } : {};
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/** The recorded answers of the MCP registry, which the server's tests keep (real responses). */
const registryFixture = (file: string): unknown => JSON.parse(readFileSync(join(ROOT, 'packages/server/test/fixtures/registry', file), 'utf8'));

/** The Codex server whose definition `codex mcp get` gives, so the Tools dialog has a server to list. */
const TOOLS_SERVER = 'contenttrail';

/** The name a CLI's `mcp add` argv gives the server (the shapes are packages/providers/src/mcpInstall.ts's buildAdd). */
function addedName(provider: ProviderId, args: string[]): string | undefined {
  const dashes = args.indexOf('--');
  if (provider === 'claude-code') return args[4] === '--transport' ? args[6] : args[4];
  if (dashes !== -1) return args[dashes - 1];
  return provider === 'codex' ? args[2] : args.at(-2);
}

/**
 * Stand in for everything the MCP install feature would reach: the CLIs' `mcp list`, `mcp add`,
 * `mcp remove` and `codex mcp get`, Claude Code's sign-in listing, and the MCP registry and GitHub.
 * Nothing starts a process or leaves the machine. The listing is the fixed one above plus what
 * `mcp add` was asked to add (and not what `mcp remove` took away), as a CLI's would be.
 */
function fakeMcp(toolsUrl: () => string) {
  const runs: FakeCliCall[] = [];
  const fetches: string[] = [];
  const added: Record<ProviderId, McpServerInfo[]> = { 'claude-code': [], codex: [], antigravity: [] };
  const done = (exitCode: number, stdout = '', stderr = '') => ({ exitCode, stdout, stderr, timedOut: false });

  /** Stands in for `listMcp`, which would run the person's real claude, codex and agy CLIs. */
  const list = async (adapter: ProviderAdapter): Promise<McpListing> => ({
    provider: adapter.id,
    servers: [...MCP_SERVERS[adapter.id], ...added[adapter.id]].map((server) => ({ ...server })),
    skipped: 0,
    checkedAt: new Date().toISOString(),
  });

  const run: CliRunner = async (binary, args, cwd) => {
    runs.push({ binary, args: [...args], cwd });
    const provider = (Object.keys(adapters) as ProviderId[]).find((id) => adapters[id].binary === binary);
    if (!provider || args[0] !== 'mcp') return done(1, '', 'not a command of the fake');
    const verb = args[1];
    if (verb === 'get') {
      return provider === 'codex' && args[2] === TOOLS_SERVER
        ? done(0, JSON.stringify({ name: TOOLS_SERVER, enabled: true, transport: { type: 'streamable_http', url: toolsUrl(), http_headers: null, env_http_headers: null, bearer_token_env_var: null } }))
        : done(1, '', `No MCP server named '${args[2]}' found.`);
    }
    if (verb === 'add') {
      const name = addedName(provider, args);
      if (name !== undefined && MCP_SERVER_NAME.test(name)) {
        const url = args.find((arg) => /^https?:\/\//.test(arg));
        added[provider].push({ name, kind: 'own', transport: url ? 'http' : 'stdio', host: url ? new URL(url).host : null, status: provider === 'claude-code' ? 'connected' : 'on' });
      }
    }
    if (verb === 'remove') added[provider] = added[provider].filter((server) => server.name !== args.at(-1));
    return done(0);
  };

  /** Claude Code started for a sign-in listing: it is not, and the listing fails. */
  const stream: CliRunnerStream = async (binary, args, options) => {
    runs.push({ binary, args: [...args], cwd: options.cwd });
    return { exitCode: 1, signal: null, timedOut: false, cancelled: false, durationMs: 0, stdout: '', stderr: '', truncated: false };
  };

  /** The registry answers from its recorded responses; GitHub (a README) has nothing. */
  const registryFetch: McpFetch = async (url) => {
    fetches.push(url);
    const registry = 'https://registry.modelcontextprotocol.io/v0.1/servers';
    const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
    const byName = /^https:\/\/registry\.modelcontextprotocol\.io\/v0\.1\/servers\/([^/?]+)\/versions\/latest$/.exec(url);
    if (byName) return decodeURIComponent(byName[1]!) === 'io.github.upstash/context7' ? reply(200, registryFixture('byname-context7-latest.json')) : reply(404, {});
    if (url.startsWith(`${registry}?`)) return reply(200, registryFixture('search-context7-latest.json'));
    return reply(404, {});
  };

  return { list, run, stream, fetch: registryFetch, seen: { runs, fetches } };
}
type FakeMcp = ReturnType<typeof fakeMcp>;

/** Stands in for `listModels`, which would run the person's real `codex debug models` and `agy models`. */
const fakeListModels: typeof listModels = async (adapter) => ({
  provider: adapter.id,
  models: [...adapter.knownModels],
  source: 'fallback',
  reason: 'the browser tests do not run the CLIs',
  options: adapter.modelOptions([...adapter.knownModels]),
});

/**
 * Stand in for the setup assistant's process and OS calls, which would run the vendors' installers
 * under bash and open a Terminal window. Nothing here starts a process or touches the machine.
 */
const fakeSetup = (home: string) => ({
  platform: 'darwin' as const,
  // A scratch home: the folder suggestions and the shown data folder never come from the person's own.
  home,
  installRunner: async (_command: string, onLine: (line: string) => void) => {
    onLine('Installing (browser test, nothing is downloaded)');
    return { exitCode: 0, timedOut: false };
  },
  openTerminal: async () => undefined,
  which: async (binary: string) => `/usr/local/bin/${binary}`,
  run: async () => ({ exitCode: 0, stdout: 'git version 2.45.1\n' }),
});

/**
 * Stands in for Publish's domain checks (the zone lookup, detection, the DNS check and the HTTPS check), which would
 * ask the system's resolvers, the zone's nameservers, 1.1.1.1 and 8.8.8.8, the IANA and registry RDAP services, and the
 * domain's own web server. Each records what it was asked and fails as an unreachable network would.
 */
function fakeDomainChecks(): { checks: DomainChecks; asked: string[] } {
  const asked: string[] = [];
  const unreachable = (what: string): Error => new Error(`browser test: ${what} is not reachable`);
  const checks: DomainChecks = {
    zoneOf: async (host) => {
      asked.push(`zone ${host}`);
      throw unreachable('DNS');
    },
    detect: async (host) => {
      asked.push(`detect ${host}`);
      throw unreachable('DNS');
    },
    dns: async ({ zone }) => {
      asked.push(`dns ${zone}`);
      throw unreachable('DNS');
    },
    https: async (host) => {
      asked.push(`https ${host}`);
      throw unreachable('the web server');
    },
  };
  return { checks, asked };
}

/**
 * The scripted host, which also drafts a domain's disconnect the way the Vercel adapter does (adapters/vercel.ts,
 * dnsDraft): one detach step naming every host, the redirecting one first, and each host as a removal. The other
 * domain actions are not drafted here; a test that needs one adds it, and until then asking for it throws.
 */
class ScriptedHost extends FakeAdapter {
  override async plan(input: PlanInput): Promise<PlanDraft> {
    if (input.kind !== 'dns') return super.plan(input);
    const { target, subject, binding } = input;
    if (!subject || !binding || subject.action !== 'disconnect') {
      throw new Error(`The scripted host drafts only a domain's disconnect, not ${subject?.action ?? 'a domain plan without a subject'}`);
    }
    const hosts = binding.kind === 'apex' ? [`www.${binding.host}`, binding.host] : [binding.host];
    return {
      steps: [{
        key: 'vercel.domain_detach', kind: 'domain_dns', effect: 'remote', retry: 'reconcile', abortable: false,
        input: { projectName: 'status-service', accountId: 'team_status', projectId: target.remoteResourceId, zone: binding.zone, hosts },
      }],
      resourceDiff: hosts.map((host) => ({ action: 'remove' as const, item: 'vercel_domain', name: host, paid: false })),
      dnsDiff: [], cost: [], quoteRefs: [], migrationPlan: null,
      rollbackPlan: { capability: this.caps.rollback, previousReleaseId: null }, downtime: 'none', warnings: [], blockers: [],
    };
  }
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
}

/** Starts a seeded runtime and Chrome. Deterministic content; only times differ between runs. */
export async function startApp(options: { reducedMotion?: 'reduce' | 'no-preference'; popupBlocking?: boolean; chatScript?: ScriptFn } = {}): Promise<App> {
  if (!existsSync(join(UI_DIST, 'app', 'index.html'))) throw new Error('Build the UI first: npm run build -w @orqestria/ui');
  if (!existsSync(CHROME)) throw new Error(`Google Chrome not found at ${CHROME}; set CHROME_PATH`);
  const dir = join(ROOT, '.scratch', `e2e-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true });
  const repo = join(dir, 'status-service');
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'status.ts'), 'export function status() { return { ok: true }; }\n');
  writeFileSync(join(repo, 'README.md'), '# status service\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '.');
  git(repo, '-c', 'user.name=demo', '-c', 'user.email=demo@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init');

  // The MCP install feature's fakes: the CLI runner, the registry, and a server on loopback to list tools from.
  const toolsServer = await startFixtureMcpServer();
  const mcp = fakeMcp(() => toolsServer.url);
  // Publish: a scripted host, domain checks that reach nothing, and a CLI runner whose `vercel` and `npm` are not there, so nothing is started or installed.
  const publishHost = new ScriptedHost('vercel');
  const domains = fakeDomainChecks();
  const publishTools = new PublishTools({
    toolsDir: join(dir, 'publish-tools'), cliDir: join(dir, 'publish-cli'),
    binaries: { vercel: join(dir, 'no-vercel') }, npmPath: join(dir, 'no-npm'),
  });

  // Use the same scripted lead protocols as the server fixtures. The board
  // needs a completed synthetic run and integrates it explicitly below.
  const rt = makeRuntime(
    dir, {},
    {
      builtinSkillDir: join(ROOT, 'packages/server/skills'),
      backend: new ScriptedBackend({ script: (request) => request.phase === 'chat' && options.chatScript ? options.chatScript(request) : script(request) }),
      providers: new ProviderHealthService({
        cwd: dir,
        // Signed in with ChatGPT, as the Images tile wants Codex (an API key would make it say so).
        probeFn: async (adapter) => ({ provider: adapter.id, installed: true, version: 'test', auth: { state: 'logged_in', method: 'ChatGPT', source: 'test' } }),
        listModelsFn: fakeListModels,
      }),
      skillHomeDir: join(dir, 'skill-home'),
      // An empty home: the CLIs' config files and Antigravity's grants are read from, and written to, here.
      mcpHome: join(dir, 'mcp-home'),
      mcpList: mcp.list,
      mcpRun: mcp.run,
      mcpRunStream: mcp.stream,
      mcpFetch: mcp.fetch,
      setup: fakeSetup(dir),
      publishTools,
      publishAdapters: { vercel: publishHost },
      publishDomainChecks: domains.checks,
    },
  );
  const ids: Record<string, string> = {};
  seedDefaultTeam(rt, 'seed');
  // A minimal launch recipe, so the topbar's Open project button is enabled (it is disabled without one).
  // The visual and accessibility runs never start it.
  const launch = { url: 'http://localhost:{port}', services: [{ id: 'web', kind: 'web', run: ['node', '-e', "require('http').createServer((_q, s) => s.end('ok')).listen({port})"], ready: { http: '/' } }] };
  const project = await rt.projects.register({ repoPath: repo, name: 'Status service', settings: { launch } }, 'seed');
  rt.knowledge.createDocument({ projectId: project.id, docType: 'architecture', title: 'Service architecture', content: '# Service architecture\n\nA single Node service. Status lives in `src/status.ts`; the cache uses SQLite.' }, 'seed');

  const done = createWithId(rt, '00000000-0000-4000-8000-000000000001', { projectId: project.id, type: 'subtask', title: 'Add a health endpoint', acceptance: ['GET /health returns 200'] });
  await rt.orchestrator.start(done.id, 'seed');
  await rt.orchestrator.waitForIdle();
  // Integrated into main: the Git page draws it as a loop out of the default lane and back.
  await rt.integration.integrate(done.id, 'seed');
  ids.done = done.id;
  const waiting = createWithId(rt, '00000000-0000-4000-8000-000000000003', { projectId: project.id, type: 'task', title: 'Cache the build status', description: 'Keep the status in SQLite for 30 seconds', acceptance: ['returns the cached build status as JSON', 'the cache expires after 30 seconds'], approvalPhases: ['design'] });
  await rt.orchestrator.start(waiting.id, 'seed');
  await rt.orchestrator.waitForIdle();
  ids.waiting = waiting.id;
  ids.backlog = rt.workItems.create({ projectId: project.id, type: 'spike', title: 'Compare cache stores', priority: 'low' }, 'seed').id;

  const skill = rt.skills.create({ name: 'api-design', description: 'REST endpoint naming and error rules', body: '# api-design\n\nUse nouns for resources; return problem+json errors.' }, 'seed');
  rt.skills.assign({ skillId: skill.id, phase: 'implementation', mode: 'mandatory' }, 'seed');
  rt.skills.importSkill({ content: '---\nname: release-notes\ndescription: Write release notes from merged changes\n---\n# release-notes\n\nSummarize user-facing changes.' }, 'seed');
  rt.sentry.configure(project.id, { organization: 'acme', project: 'status-service', webhookSecret: 'e2e-webhook-secret', mode: 'monitor' }, 'seed');
  await rt.sentry.ingest(project.id, {
    issueId: '7001', shortId: 'STATUS-3', title: "TypeError: Cannot read properties of undefined (reading 'ok')", culprit: 'src/status.ts in status',
    level: 'error', status: 'unresolved', firstSeen: '2026-10-16T01:00:00.000Z', lastSeen: '2026-10-16T02:00:00.000Z', count: 41, userCount: 7,
    permalink: 'https://sentry.io/organizations/acme/issues/7001/', release: null, environment: 'production', projectSlug: 'status-service', action: 'created', event: null,
  }, 'seed');
  rt.monitor.recordQuota([{ provider: 'claude-code', window: 'five_hour', usedPercent: 42, resetsAt: '2026-10-16T20:00:00.000Z', source: 'claude stream-json rate_limit_event', observedAt: new Date().toISOString() }], null);
  rt.maintenance.backup('seed');

  const token = 'e2e-token-0123456789abcdef';
  const server = createHttpServer(rt, { token, uiDir: UI_DIST });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--force-color-profile=srgb', '--font-render-hinting=none', '--disable-lcd-text'],
    // playwright-core switches Chrome's popup blocker off; a test of a tab opened from a click needs it on.
    ...(options.popupBlocking ? { ignoreDefaultArgs: ['--disable-popup-blocking'] } : {}),
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    locale: 'en-US',
    timezoneId: 'UTC',
    colorScheme: 'light',
    reducedMotion: options.reducedMotion ?? 'reduce',
  });
  await context.addInitScript(() => {
    try {
      localStorage.clear();
    } catch {
      // storage may be unavailable
    }
  });
  const page = await context.newPage();
  return {
    rt, url, token, projectId: project.id, ids, cli: mcp.seen, publishHost, domainAsked: domains.asked, browser, context, page,
    close: async () => {
      await browser.close();
      await new Promise<void>((r) => server.close(() => r()));
      server.closeAllConnections();
      await toolsServer.close();
      rt.close();
      if (process.env.ORQESTRIA_KEEP_TEST_FIXTURES !== '1') rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Opens a hash route and waits until its page has rendered and fonts are ready. */
export async function open(app: App, route: string, ready: string): Promise<void> {
  // A query string forces a fresh load even when only the hash would change.
  await app.page.goto(`${app.url}/?load=${Date.now()}#/${route}`);
  await app.page.waitForSelector(ready, { state: 'visible' });
  // The Open project button is disabled until the launch overview has loaded, and the seeded recipe enables it.
  await app.page.waitForSelector('.open-project__main:not([aria-disabled="true"])');
  await app.page.evaluate(async () => {
    await document.fonts.ready;
  });
  await app.page.waitForTimeout(150);
}

/** The steps the Vercel adapter plans for a first publish of a static site (adapters/vercel.ts), so the run view reads as a real one. */
const PUBLISH_STEPS: PlannedStep[] = [
  { key: 'vercel.preflight', kind: 'preflight', effect: 'none', retry: 'safe', abortable: true, input: {} },
  { key: 'vercel.project', kind: 'prepare_resources', effect: 'remote', retry: 'reconcile', abortable: false, input: {} },
  { key: 'vercel.upload', kind: 'upload', effect: 'remote', retry: 'reconcile', abortable: false, input: {} },
  { key: 'vercel.release', kind: 'release', effect: 'remote', retry: 'reconcile', abortable: false, input: {} },
  { key: 'vercel.verify', kind: 'verify_app', effect: 'none', retry: 'safe', abortable: true, input: {} },
];

/**
 * Sets up the Live environment of the seeded project and publishes it once, to the scripted host:
 * a target that is ready, a plan, its approval, and a run that has finished and verified the app.
 * Nothing leaves the machine and no CLI starts. Returns the ids the Publish page's routes take.
 * It writes events to the project's stream, so a test that compares pages calls it last.
 */
export async function seedPublishedRun(app: App): Promise<{ targetId: string; planId: string; runId: string }> {
  const ok = { state: 'succeeded' } as const;
  app.publishHost.planSteps = PUBLISH_STEPS.map((step) => ({ ...step }));
  app.publishHost.script = {
    'vercel.preflight': [ok],
    'vercel.project': [ok],
    'vercel.upload': [ok],
    'vercel.release': [{ state: 'succeeded', release: { providerReleaseId: 'dpl_status_service_1', url: 'https://status-service.vercel.app' } }],
    // What the Vercel adapter's own verify step reports (adapters/vercel.ts verifyStep): the checks of a page that answered.
    'vercel.verify': [{
      state: 'succeeded',
      output: { ok: true, verifiedBy: 'app', checks: [{ code: 'status_ok', ok: true, params: { status: 200 } }, { code: 'text_found', ok: true }, { code: 'not_error_page', ok: true }] },
    }],
  };
  const { publish } = app.rt;
  const target = publish.store.createTarget({
    projectId: app.projectId, environment: 'live', provider: 'vercel', state: 'ready',
    accountRef: { teamId: 'team_status', teamName: 'Status team' }, remoteResourceId: 'prj_status_service',
  });
  const plan = await publish.createPlan(target.id, 'publish', 'seed');
  publish.approve(plan.id, plan.planHash, 'seed');
  const run = publish.startRun(plan.id, plan.planHash, 'seed');
  const settled = await publish.engine.settled(run.id);
  if (settled.state !== 'succeeded') throw new Error(`The seeded publish ended ${settled.state}, not succeeded: the scripted host and the engine no longer agree`);
  return { targetId: target.id, planId: plan.id, runId: run.id };
}

/** The two domains `seedDomains` binds, by the id the domain routes take. */
export interface SeededDomains {
  /** pelda.hu: the environment's primary, attached, with DNS spreading and HTTPS not looked at yet; its detail and its Disconnect. */
  detailId: string;
  /** kisbolt.hu: attached, on a DNS host Orqestria cannot change, with the records still to be set by hand: the guide. */
  guideId: string;
}

/**
 * Binds two domains to the Live target, as the domain service leaves them after a connect (no DNS, RDAP or web
 * server is asked: the facts, the checks and the times are written to the database). The times are fixed, a day
 * in the past (so a round of the check loop finds them due), and the page shows them in the harness's UTC and `en-US`,
 * so the screens read the same on every run.
 */
export function seedDomains(app: App, targetId: string): SeededDomains {
  const { store } = app.rt.publish;
  const target = store.target(targetId);
  if (!target) throw new Error(`Seed the Live target first: ${targetId} is not there`);
  const facts = (host: string, registrar: DomainFacts['registrar'], web: DomainFacts['web']): DomainFacts => ({
    host, zone: host, kind: 'apex', nameservers: ['ns1.rackhost.hu', 'ns2.rackhost.hu'], dnsHost: { name: 'Rackhost', vercel: false }, registrar, web,
    email: { mx: ['mx.' + host], spf: 'v=spf1 include:_spf.rackhost.hu ~all', dmarc: null },
  });
  const wanted = [
    { type: 'A' as const, name: '@', values: ['76.76.21.21'] },
    { type: 'CNAME' as const, name: 'www', values: ['cname.vercel-dns.com'] },
  ];
  const check = (dns: Json[]): Json => ({ detection: 'done', lastChange: null, dns, https: [], dnsOkSince: null, couldNotCheck: false });
  // Right at the zone's own nameservers, not yet at 1.1.1.1 and 8.8.8.8: spreading.
  const spreading = [
    { wanted: wanted[0]!, authoritative: ['76.76.21.21'], public: [['76.76.21.21'], ['203.0.113.10']], ok: false },
    { wanted: wanted[1]!, authoritative: ['cname.vercel-dns.com'], public: [['cname.vercel-dns.com'], []], ok: false },
  ];
  const detail = store.insertBinding({
    projectId: target.projectId, targetId, host: 'pelda.hu', zone: 'pelda.hu', kind: 'apex', wwwMode: 'to_apex', primary: true,
    // RDAP knew when it expires and not who the registrar is.
    facts: facts('pelda.hu', { name: null, expiresAt: '2027-03-14T00:00:00.000Z', source: 'rdap' }, { a: ['76.76.21.21'], aaaa: [], cname: null, www: { a: [], cname: 'cname.vercel-dns.com' } }),
    wanted, attachState: 'attached', dnsState: 'propagating', tlsState: 'unknown', lastCheck: check(spreading),
    lastCheckedAt: '2026-10-21T09:55:00.000Z', nextCheckAt: '2026-10-21T09:56:00.000Z', watchingSince: '2026-10-21T09:40:00.000Z',
  });
  const guide = store.insertBinding({
    projectId: target.projectId, targetId, host: 'kisbolt.hu', zone: 'kisbolt.hu', kind: 'apex', wwwMode: 'to_apex', primary: false,
    // The apex still answers from the old host: the guide's first record replaces it.
    facts: facts('kisbolt.hu', { name: null, expiresAt: null, source: null }, { a: ['203.0.113.10'], aaaa: [], cname: null, www: { a: [], cname: null } }),
    wanted, attachState: 'attached', dnsState: 'missing', tlsState: 'unknown', lastCheck: check([]),
    watchingSince: '2026-10-21T09:40:00.000Z', nextCheckAt: '2026-10-21T09:56:00.000Z',
  });
  return { detailId: detail.id, guideId: guide.id };
}
