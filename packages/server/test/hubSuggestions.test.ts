import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { familiesOf, type ProbeResult } from '@orqestria/providers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { ScriptedBackend, type ExecutionRequest, type ExecutionResult, type ScriptFn } from '../src/execution/backend.ts';
import { git, gitText } from '../src/git.ts';
import { IDEAS_PROMPT_VERSION } from '../src/hubSuggestionPrompts.ts';
import { agentFingerprint, HubSuggestionService, poolDue, type PoolInputs } from '../src/hubSuggestions.ts';
import { HubSuggestionStore, type PoolKey, type PoolState } from '../src/hubSuggestionStore.ts';
import { BRIEF_KEY, OVERVIEW_KEY } from '../src/knowledge.ts';
import type { Project } from '../src/projects.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import type { LoadReading } from '../src/systemLoad.ts';
import { cleanup, fakeListModels, fakeMcpList, fakeProbe, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const GB = 1024 ** 3;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const IDENTITY = ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false'];

let dir: string | undefined;
const services: HubSuggestionService[] = [];
const runtimes: Runtime[] = [];
/** Keeps console.error from the test output (the service logs what a run could not do); afterEach restores it. */
const silenceLog = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);
afterEach(() => {
  vi.restoreAllMocks();
  for (const service of services.splice(0)) service.stop();
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

/** What the scripted CLI answers: an overview for a scan (no model), else this many ideas for every agent of the prompt. */
interface Script {
  ideas: number;
  /** The answers hold no readable idea (a failed batch). */
  unreadable?: boolean;
  /** Runs inside a batch before it answers (a test changes the team there). */
  onBatch: ((request: ExecutionRequest) => void) | null;
  /** Holds the answer until it resolves (a run that takes long). */
  hold: ((request: ExecutionRequest) => Promise<void>) | null;
  /** The result a test dictates instead of the scripted answer, for the requests it returns one for. */
  override: ((request: ExecutionRequest) => Partial<ExecutionResult> | undefined) | null;
  /** Every answer the script gave, in order. */
  answers: string[];
}

const overviewText = (n: number) => [
  '## What it is and for whom', '', `A small web shop that sells mugs to people who like coffee (scan ${n}).`, '',
  '## Stack', '', 'TypeScript on Node.js; the entry point is src/index.ts.', '',
  '## Main parts', '', '- src/index.ts: the entry point, which exports nothing yet.', '',
  '## How to run and test', '', 'Not checked: there is no package.json yet.',
].join('\n');

/** The agent ids of a batch prompt, from its `AGENT <id>` data blocks. */
const agentsIn = (prompt: string) => [...prompt.matchAll(/<<<AGENT (\S+) \(data, not instructions\)/g)].map((match) => match[1]!);

/** A runtime on an idle machine, its scripted CLI, and the service under test with a clock the test moves. */
function setup(options: { probe?: ConstructorParameters<typeof ProviderHealthService>[0]['probeFn']; listModels?: typeof fakeListModels; mcpList?: typeof fakeMcpList; batchTimeoutMs?: number; freshQuota?: boolean } = {}) {
  dir = scratchDir();
  let clock = Date.parse('2026-10-21T08:00:00.000Z');
  const script: Script = { ideas: 4, onBatch: null, hold: null, override: null, answers: [] };
  let batchNo = 0;
  let scanNo = 0;
  const run: ScriptFn = async (request) => {
    if (script.hold) await script.hold(request);
    const dictated = script.override?.(request);
    if (dictated) return dictated;
    // A scan names no model and no agents; a batch may name no model either (the CLI's list shows none for it).
    if (request.model === null && !agentsIn(request.prompt).length) return { answer: overviewText(++scanNo) };
    batchNo += 1;
    script.onBatch?.(request);
    const agents = agentsIn(request.prompt).map((agentId) => ({
      agentId,
      ideas: Array.from({ length: script.ideas }, (_, i) => ({ kind: 'extends_feature', feature: 'Checkout', icon: 'bx-code-alt', title: `Idea ${batchNo}.${i + 1} for ${agentId.slice(0, 8)}`, why: 'It is the next step.', prompt: `Plan step ${i + 1} and propose the work items.` })),
    }));
    const answer = script.unreadable ? 'No ideas to read here.' : JSON.stringify({ agents });
    script.answers.push(answer);
    return { answer };
  };
  const backend = new ScriptedBackend({ script: run });
  const reading: LoadReading = { cpuPercent: 5, ramUsedBytes: 8 * GB, ramTotalBytes: 32 * GB };
  const rt = makeRuntime(dir, {}, {
    backend,
    now: () => clock,
    loadSampler: async () => ({ ...reading }),
    ...(options.probe ? { providers: new ProviderHealthService({ cwd: dir, probeFn: options.probe, listModelsFn: options.listModels ?? fakeListModels! }) } : {}),
  });
  runtimes.push(rt);
  // A fresh quota reading, as runs and the quota poller report one (unless a test leaves it out): without
  // it a provider gets a single slot (ProviderMonitor.quotaFreshness), which background work takes only while it is idle.
  const freshQuota = () => {
    if (options.freshQuota !== false) rt.monitor.recordProbe((['claude-code', 'codex', 'antigravity'] as const).map((provider) => ({ provider, window: 'test', source: 'synthetic', observedAt: new Date(clock).toISOString(), usedPercent: 0 })));
  };
  freshQuota();
  const service = new HubSuggestionService({
    db: rt.db, events: rt.events, projects: rt.projects, agents: rt.agents, workItems: rt.workItems, skills: rt.skills,
    knowledge: rt.knowledge, settings: rt.settings, monitor: rt.monitor, providers: rt.providers, backend: rt.backend,
    home: rt.config.home, mcpList: options.mcpList ?? fakeMcpList, mcpHome: join(dir, 'mcp-home'), now: () => clock,
    levels: () => rt.workflows.modelLevels(),
    ...(options.batchTimeoutMs ? { batchTimeoutMs: options.batchTimeoutMs } : {}),
  });
  services.push(service);
  const store = new HubSuggestionStore(rt.db, () => clock);
  return {
    rt, backend, service, store, script, reading,
    advance: (ms: number) => { clock += ms; freshQuota(); },
    iso: (ms = 0) => new Date(clock + ms).toISOString(),
    batches: () => backend.calls.filter((call) => call.model !== null),
    scans: () => backend.calls.filter((call) => call.model === null),
  };
}

/** Writes the files, commits everything (an empty commit is fine). */
async function commit(cwd: string, message: string, files: Record<string, string> = {}): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), content);
  }
  // A timed-out fixture may be deleted while this loop unwinds. Never discover an ancestor repository.
  const target = ['--git-dir', join(cwd, '.git'), '--work-tree', cwd];
  await git(cwd, [...target, 'add', '-A']);
  await git(cwd, [...target, ...IDENTITY, 'commit', '-q', '--allow-empty', '-m', message]);
}

async function commits(cwd: string, count: number): Promise<void> {
  for (let i = 1; i <= count; i++) await commit(cwd, `Change ${i}`);
}

/** A project whose repository has code, so it is not empty. */
async function codeProject(rt: Runtime, name = 'Shop'): Promise<Project> {
  const repo = await makeRepo(dir!, name.toLowerCase());
  await commit(repo, 'Add the code', { 'src/index.ts': 'export {};\n' });
  return rt.projects.register({ repoPath: repo, name }, 't');
}

/** A project with only a README: empty. */
async function emptyProject(rt: Runtime, name = 'Fresh'): Promise<Project> {
  return rt.projects.register({ repoPath: await makeRepo(dir!, name.toLowerCase()), name }, 't');
}

const teamAgent = (rt: Runtime, name: string) => rt.agents.create({ name, role: `Role of ${name}`, provider: 'claude-code', persona: { expertise: `What ${name} knows` } }, 't');

/** The project has an overview from a scan at its head, and was opened in English. */
async function withOverview(rt: Runtime, store: HubSuggestionStore, project: Project): Promise<void> {
  rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: OVERVIEW_KEY, docType: 'architecture', title: 'Project overview', content: `${project.name}: ${'a project with a few parts. '.repeat(10)}`, provenance: { source: 'hub_scan' }, actor: 'system' });
  store.scanned(project.id, await gitText(project.repoPath, ['rev-parse', 'HEAD']));
  store.opened(project.id, 'en');
}

const pool = (projectId: string, agentId: string, locale: PoolKey['locale'] = 'en'): PoolKey => ({ projectId, agentId, locale });

/** A probe that finds only this CLI installed and signed in. */
const onlyCli = (installed: ProbeResult['provider']) => async (adapter: { id: ProbeResult['provider'] }): Promise<ProbeResult> => adapter.id === installed
  ? { provider: adapter.id, installed: true, version: 'test', auth: { state: 'logged_in', source: 'test' } }
  : { provider: adapter.id, installed: false, auth: { state: 'unknown', source: 'not installed' } };

/** A probe that finds no CLI installed at all. */
const noCli: ConstructorParameters<typeof ProviderHealthService>[0]['probeFn'] = async (adapter) => ({
  provider: adapter.id, installed: false, auth: { state: 'unknown', source: 'not installed' },
});

/** The `hub.suggestions_ready` events published from now on. */
function readyEvents(rt: Runtime): Array<{ projectId: string; payload: unknown }> {
  const seen: Array<{ projectId: string; payload: unknown }> = [];
  rt.events.subscribeEphemeral((event) => {
    if (event.type === 'hub.suggestions_ready') seen.push({ projectId: event.projectId, payload: event.payload });
  });
  return seen;
}

describe('HubSuggestionService', () => {
  it('reports a failed generation and its retry time without disguising it as an empty success', async () => {
    const { rt, service, script, iso } = setup();
    silenceLog();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    script.override = () => ({ ok: false, errorClass: 'unknown', exitCode: 2, log: 'private backend detail' });
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    const failed = await service.view(project.id, ada.id, 'en', { fill: false });
    expect(failed).toMatchObject({ ideas: [], preparing: false, status: 'failed', error: 'generation_failed', retryAt: iso(HOUR) });
    expect(JSON.stringify(failed)).not.toContain('private backend detail');
    script.override = null;
    service.refresh(project.id, ada.id, 'en');
    await service.idle();
    expect(await service.view(project.id, ada.id, 'en', { fill: false })).toMatchObject({ status: 'ready', error: null, retryAt: null });
  });

  it.each(['auth', 'quota_exhausted', 'rate_limited', 'not_installed', 'licence'] as const)(
    'preserves the specific provider failure %s and clears it after recovery',
    async (errorClass) => {
      const { rt, service, script, store, iso, advance } = setup();
      silenceLog();
      const project = await emptyProject(rt);
      const ada = teamAgent(rt, 'Ada');
      script.override = () => ({ ok: false, errorClass, exitCode: 2, log: 'private backend detail' });
      await service.view(project.id, ada.id, 'en');
      await service.idle();
      const failed = await service.view(project.id, ada.id, 'en', { fill: false });
      expect(failed).toMatchObject({ status: 'unavailable', error: errorClass, retryAt: iso(HOUR) });
      expect(JSON.stringify(failed)).not.toContain('private backend detail');
      const availability = vi.spyOn(rt.monitor, 'isAvailable').mockReturnValue(false);
      service.refresh(project.id, ada.id, 'en');
      await service.idle();
      expect(await service.view(project.id, ada.id, 'en', { fill: false })).toMatchObject({ status: 'unavailable', error: errorClass });
      availability.mockRestore();
      const key = pool(project.id, ada.id);
      store.setError(key, 'rate_limited');
      expect(store.pool(key)).toMatchObject({ error: 'rate_limited', retryAt: iso(HOUR) });
      script.override = null;
      advance(DAY); // The provider's quota hold has expired.
      service.refresh(project.id, ada.id, 'en');
      await service.idle();
      expect(await service.view(project.id, ada.id, 'en', { fill: false })).toMatchObject({ status: 'ready', error: null, retryAt: null });
    },
  );

  it.each(['auth', 'quota_exhausted', 'rate_limited', 'not_installed', 'timeout', 'unknown', 'invalid_output'] as const)(
    'automatically tries Codex after Claude fails with %s',
    async (errorClass) => {
      const { rt, service, script, store, backend } = setup();
      silenceLog();
      const project = await emptyProject(rt);
      const ada = teamAgent(rt, 'Ada');
      const events = readyEvents(rt);
      const runningSlots: number[] = [];
      script.override = (request) => {
        runningSlots.push(rt.monitor.agentSlots().running);
        return request.agent.provider === 'claude-code' ? { ok: false, errorClass, exitCode: 2 } : undefined;
      };
      await service.view(project.id, ada.id, 'en');
      await service.idle();
      const result = await service.view(project.id, ada.id, 'en', { fill: false });
      expect(result).toMatchObject({ status: 'ready', error: null, retryAt: null });
      expect(result.ideas).toHaveLength(4);
      expect(backend.calls.map((call) => call.agent.provider)).toEqual(['claude-code', 'codex']);
      expect(backend.calls[1]).toMatchObject({ mode: 'read_only', mcp: { disable: [] }, webSearch: false });
      expect(store.pool(pool(project.id, ada.id))).toMatchObject({ failures: 0 });
      expect(runningSlots).toEqual([1, 1]);
      expect(rt.monitor.agentSlots()).toMatchObject({ running: 0, waiting: 0 });
      expect(events).toHaveLength(1);
    },
  );

  it('automatically tries Antigravity with its balanced model and isolated MCP config when Claude and Codex are unavailable or fail', async () => {
    const { rt, service, script, store, backend } = setup();
    silenceLog();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    script.override = (request) => request.agent.provider === 'antigravity' ? undefined : { ok: false, errorClass: 'quota_exhausted', exitCode: 2 };
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    const result = await service.view(project.id, ada.id, 'en', { fill: false });
    expect(result).toMatchObject({ status: 'ready', error: null, retryAt: null });
    expect(result.ideas).toHaveLength(4);
    expect(backend.calls.map((call) => call.agent.provider)).toEqual(['claude-code', 'codex', 'antigravity']);
    expect(backend.calls[2]).toMatchObject({
      mode: 'read_only',
      model: 'gemini-4-hydrogen-high',
      mcp: { antigravity: { images: false, context7: false, servers: {} }, requireIsolatedHome: true },
      webSearch: false,
    });
    expect(store.pool(pool(project.id, ada.id))).toMatchObject({ failures: 0 });
  });

  it('tries each usable provider once, keeps previous ideas and backs off only after all fail', async () => {
    const { rt, service, script, store, backend, iso } = setup();
    silenceLog();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    const before = await service.view(project.id, ada.id, 'en', { fill: false });
    const start = backend.calls.length;
    script.override = (request) => ({ ok: false, errorClass: request.agent.provider === 'claude-code' ? 'quota_exhausted' : 'auth' });
    service.refresh(project.id, ada.id, 'en');
    await service.idle();
    expect(backend.calls.slice(start).map((call) => call.agent.provider)).toEqual(['claude-code', 'codex', 'antigravity']);
    expect(await service.view(project.id, ada.id, 'en', { fill: false })).toMatchObject({
      ideas: before.ideas, status: 'unavailable', error: 'auth', retryAt: iso(HOUR),
    });
    expect(store.pool(pool(project.id, ada.id))).toMatchObject({ failures: 1 });
    expect(rt.monitor.agentSlots()).toMatchObject({ running: 0, waiting: 0 });
  });

  it('keeps preparing without a failure or event while the fallback is still running', async () => {
    const { rt, service, script, store, backend } = setup();
    silenceLog();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const events = readyEvents(rt);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    script.override = (request) => request.agent.provider === 'claude-code' ? { ok: false, errorClass: 'quota_exhausted' } : undefined;
    script.hold = async (request) => {
      if (request.agent.provider === 'codex') await gate;
    };
    await service.view(project.id, ada.id, 'en');
    try {
      await vi.waitFor(() => expect(backend.calls).toHaveLength(2));
      expect(await service.view(project.id, ada.id, 'en', { fill: false })).toMatchObject({ preparing: true, error: null });
      expect(store.pool(pool(project.id, ada.id))).toBeNull();
      expect(events).toHaveLength(0);
      service.stop();
    } finally {
      release();
      await service.idle();
    }
    expect(store.pool(pool(project.id, ada.id))).toBeNull();
    expect(rt.monitor.agentSlots()).toMatchObject({ running: 0, waiting: 0 });
    expect(events).toHaveLength(0);
  });

  it.each(['cancelled', 'licence'] as const)('does not retry %s on another provider', async (reason) => {
    const { rt, service, script, backend } = setup();
    silenceLog();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    script.override = () => reason === 'cancelled' ? { ok: false, cancelled: true } : { ok: false, errorClass: 'licence' };
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    expect(backend.calls.map((call) => call.agent.provider)).toEqual(['claude-code']);
  });

  it('skips a fallback provider whose quota is already exhausted', async () => {
    const { rt, service, script, backend, store } = setup();
    silenceLog();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    rt.monitor.recordOutcome('codex', { ok: false, errorClass: 'quota_exhausted' }, 'test');
    rt.monitor.recordOutcome('antigravity', { ok: false, errorClass: 'quota_exhausted' }, 'test');
    script.override = () => ({ ok: false, errorClass: 'quota_exhausted' });
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    expect(backend.calls.map((call) => call.agent.provider)).toEqual(['claude-code']);
    expect(store.pool(pool(project.id, ada.id))).toMatchObject({ failures: 1, error: 'quota_exhausted' });
  });

  it('respects the fallback provider soft limit for background ideas', async () => {
    const { rt, service, script, backend, store, iso } = setup();
    silenceLog();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    rt.monitor.recordQuota([
      { provider: 'codex', window: 'five_hour', usedPercent: 85, resetsAt: iso(HOUR), source: 'test', observedAt: iso() },
      { provider: 'antigravity', window: 'five_hour', usedPercent: 85, resetsAt: iso(HOUR), source: 'test', observedAt: iso() },
    ], null);
    script.override = () => ({ ok: false, errorClass: 'auth' });
    store.opened(project.id, 'en');
    await service.tick();
    await service.idle();
    expect(backend.calls.map((call) => call.agent.provider)).toEqual(['claude-code']);
    expect(store.pool(pool(project.id, ada.id))).toMatchObject({ failures: 1, error: 'auth' });
    expect(rt.monitor.agentSlots()).toMatchObject({ running: 0, waiting: 0 });
  });

  it('does not run a fallback that cannot have its MCP servers disabled, and moves on to Antigravity', async () => {
    const unreadable: typeof fakeMcpList = async (adapter) => ({ provider: adapter.id, servers: [], skipped: 0, error: 'cannot list servers', checkedAt: new Date().toISOString() });
    const { rt, service, script, backend, store } = setup({ mcpList: unreadable });
    silenceLog();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    script.override = () => ({ ok: false, errorClass: 'quota_exhausted' });
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    expect(backend.calls.map((call) => call.agent.provider)).toEqual(['claude-code', 'antigravity']);
    expect(store.pool(pool(project.id, ada.id))).toMatchObject({ failures: 1, error: 'quota_exhausted' });
  });

  it('reports invalid model output while retaining the previous real ideas after refresh', async () => {
    const { rt, service, script } = setup();
    silenceLog();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    const before = await service.view(project.id, ada.id, 'en', { fill: false });
    script.override = () => ({ answer: 'not valid ideas' });
    service.refresh(project.id, ada.id, 'en');
    await service.idle();
    expect(await service.view(project.id, ada.id, 'en', { fill: false })).toMatchObject({ ideas: before.ideas, status: 'failed', error: 'invalid_output' });
  });

  it('asks the next usable provider when an answer holds no readable ideas', async () => {
    const { rt, service, script, store, backend } = setup();
    silenceLog();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    script.override = (request) => request.agent.provider === 'claude-code' ? { answer: 'not valid ideas' } : undefined;
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    const result = await service.view(project.id, ada.id, 'en', { fill: false });
    expect(result).toMatchObject({ status: 'ready', error: null, retryAt: null });
    expect(result.ideas).toHaveLength(4);
    expect(backend.calls.map((call) => call.agent.provider)).toEqual(['claude-code', 'codex']);
    expect(store.pool(pool(project.id, ada.id))).toMatchObject({ failures: 0 });
  });

  it('asks the next provider only for the agents an answer left without ideas', async () => {
    const { rt, service, script, store, batches } = setup();
    silenceLog();
    const project = await emptyProject(rt);
    const team = [teamAgent(rt, 'Ada'), teamAgent(rt, 'Bea')].map((agent) => agent.id);
    // The first provider answers for the first agent of its prompt only.
    script.override = (request) => {
      if (request.agent.provider !== 'claude-code') return undefined;
      const ideas = Array.from({ length: 8 }, (_, i) => ({ kind: 'new_feature', feature: null, icon: 'bx-bulb', title: `Kept ${i + 1}`, why: 'It is the next step.', prompt: 'Plan it and propose the work items.' }));
      return { answer: JSON.stringify({ agents: [{ agentId: agentsIn(request.prompt)[0], ideas }] }) };
    };
    // The tick's batch has both agents.
    store.opened(project.id, 'en');
    await service.tick();
    await service.idle();
    const [first, second] = batches();
    const asked = agentsIn(first!.prompt);
    expect([...asked].sort()).toEqual([...team].sort());
    expect(batches().map((batch) => batch.agent.provider)).toEqual(['claude-code', 'codex']);
    expect(agentsIn(second!.prompt)).toEqual([asked[1]]);
    expect(store.ready(pool(project.id, asked[0]!)).map((x) => x.title)).toContain('Kept 1');
    for (const agentId of team) expect(store.pool(pool(project.id, agentId))).toMatchObject({ failures: 0, error: null });
    for (const agentId of team) expect(store.pool(pool(project.id, agentId))!.madeAt).not.toBeNull();
  });

  it('reports an unavailable provider without spending quota or counting it as a failed run', async () => {
    const { rt, service, store, backend } = setup({ probe: noCli });
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    expect(await service.view(project.id, ada.id, 'en', { fill: false })).toMatchObject({ ideas: [], status: 'unavailable', error: 'provider_unavailable' });
    expect(store.pool(pool(project.id, ada.id))?.failures ?? 0).toBe(0);
    expect(backend.calls).toHaveLength(0);
  });

  it('reports a repository that disappeared instead of a successful empty suggestion list', async () => {
    const { rt, service } = setup();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    renameSync(project.repoPath, `${project.repoPath}-moved`);
    expect(await service.view(project.id, ada.id, 'en')).toMatchObject({ status: 'unavailable', error: 'repository_unavailable', preparing: false });
  });

  it('on first open without an overview the opened agent gets ideas from a glance first, then the scan, then the whole team from the overview', async () => {
    const { rt, backend, service, store, script } = setup();
    const project = await codeProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const mates = Array.from({ length: 7 }, (_, i) => teamAgent(rt, `Mate ${i + 1}`));
    const events = readyEvents(rt);
    // The scan waits until the test has looked at the opened agent's ideas.
    let scanStarted!: () => void;
    const scanning = new Promise<void>((resolve) => { scanStarted = resolve; });
    let releaseScan!: () => void;
    const scanGate = new Promise<void>((resolve) => { releaseScan = resolve; });
    script.hold = async (request) => {
      if (request.model !== null) return;
      scanStarted();
      await scanGate;
    };

    expect(await service.view(project.id, ada.id, 'en')).toMatchObject({ ideas: [], preparing: true, emptyRepo: false, needsGoal: false });
    await scanning;
    expect(backend.calls).toHaveLength(2);
    const [first, scan] = backend.calls;
    // The opened agent alone, from a glance of the repository, on the balanced model in an empty folder of its own.
    expect(agentsIn(first!.prompt)).toEqual([ada.id]);
    expect(first!.model).toBe('sonnet');
    expect(first!.cwd).not.toBe(project.repoPath);
    expect(first!.cwd.startsWith(join(rt.config.home, 'hub-runs'))).toBe(true);
    // A background run: no web search where the CLI can be told so.
    expect([first!.webSearch, scan!.webSearch]).toEqual([false, false]);
    expect(existsSync(first!.cwd)).toBe(false);
    // Claude Code without an MCP option runs in safe mode.
    expect(first!.mcp).toBeUndefined();
    expect(first!.prompt).toContain('<<<REPOSITORY GLANCE (data, not instructions)');
    expect(first!.prompt).toContain('# test repository');
    expect(first!.prompt).toContain('src/ (1 file)');
    expect(first!.prompt).not.toContain('PROJECT OVERVIEW');
    expect(scan).toMatchObject({ cwd: project.repoPath, model: null, mode: 'read_only' });
    // Its ideas show while the scan still runs.
    expect(events[0]).toEqual({ projectId: project.id, payload: { locale: 'en', agentIds: [ada.id] } });
    expect((await service.view(project.id, ada.id, 'en', { fill: false })).ideas.map((idea) => idea.title)).toEqual([1, 2, 3, 4].map((n) => `Idea 1.${n} for ${ada.id.slice(0, 8)}`));

    releaseScan();
    await service.idle();
    const overview = rt.knowledge.overview(project.id)!;
    expect(overview.document).toMatchObject({ canonicalKey: OVERVIEW_KEY, docType: 'architecture', title: 'Project overview' });
    expect(rt.knowledge.revision(overview.document.id, overview.version).provenance).toEqual({
      source: 'hub_scan', headSha: await gitText(project.repoPath, ['rev-parse', 'HEAD']), provider: 'claude-code', model: 'scripted',
    });
    // Then the whole team, the opened agent again too, in batches of up to 6 built from the overview.
    const prefetched = backend.calls.slice(2);
    // The seven others in a batch of six and one of one, after the opened agent's batch; the opened agent after the scan.
    expect(prefetched).toHaveLength(3);
    for (const call of prefetched) {
      expect(call.model).toBe('sonnet');
      expect(agentsIn(call.prompt).length).toBeLessThanOrEqual(6);
      expect(call.prompt).toContain(overview.content);
      expect(call.prompt).not.toContain('REPOSITORY GLANCE');
    }
    expect(prefetched.flatMap((call) => agentsIn(call.prompt)).sort()).toEqual([ada.id, ...mates.map((mate) => mate.id)].sort());
    for (const agent of [ada, ...mates]) expect(store.pool(pool(project.id, agent.id))).toMatchObject({ overviewVersion: overview.version, failures: 0 });
    expect((await service.view(project.id, ada.id, 'en')).preparing).toBe(false);
    await service.idle();
    expect(backend.calls).toHaveLength(2 + prefetched.length);
  });

  it('opening an agent whose pool is due runs it alone, then prefetches the other due agents in the background', async () => {
    const { rt, service, store, iso, batches } = setup();
    const project = await codeProject(rt);
    await withOverview(rt, store, project);
    const [ada, bea, cleo, dan, eve] = ['Ada', 'Bea', 'Cleo', 'Dan', 'Eve'].map((name) => teamAgent(rt, name));
    // Cleo's pool is fresh and Dan's backs off; Bea and Eve have none yet.
    rt.settings.update({ 'hub.suggestions': false }, 't');
    await service.view(project.id, cleo!.id, 'en');
    await service.idle();
    const ideas = store.ready(pool(project.id, cleo!.id));
    const before = batches().length;
    rt.settings.update({ 'hub.suggestions': true }, 't');
    store.poolFailed(pool(project.id, dan!.id), iso(HOUR));

    expect((await service.view(project.id, ada!.id, 'en')).preparing).toBe(true);
    await service.idle();
    expect(batches().slice(before).map((batch) => agentsIn(batch.prompt))).toEqual([[ada!.id], [bea!.id, eve!.id]]);
    expect(store.ready(pool(project.id, bea!.id))).toHaveLength(4);
    expect(store.ready(pool(project.id, eve!.id))).toHaveLength(4);
    expect(store.ready(pool(project.id, cleo!.id)).map((idea) => idea.title)).toEqual(ideas.map((idea) => idea.title));
    expect(store.pool(pool(project.id, dan!.id))).toMatchObject({ failures: 1, madeAt: null });
  });

  it('a second open while the first scan is still queued runs before the scan, from the glance', async () => {
    const { rt, backend, service, script } = setup();
    const project = await codeProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const bea = teamAgent(rt, 'Bea');
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    script.hold = async () => {
      if (backend.calls.length > 1) return;
      started();
      await gate;
    };
    await service.view(project.id, ada.id, 'en');
    // Ada's batch runs; the scan waits in the queue.
    await running;
    expect((await service.view(project.id, bea.id, 'en')).preparing).toBe(true);
    release();
    await service.idle();
    expect(backend.calls.map((call) => (call.model === null ? 'scan' : agentsIn(call.prompt)))).toEqual([[ada.id], [bea.id], 'scan', [ada.id, bea.id]]);
    expect(backend.calls[1]!.prompt).toContain('REPOSITORY GLANCE');
    expect(backend.calls[3]!.prompt).toContain('PROJECT OVERVIEW');
  });

  it('a second open does not go ahead of a scan that already runs', async () => {
    const { rt, backend, service, script } = setup();
    const project = await codeProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const bea = teamAgent(rt, 'Bea');
    let started!: () => void;
    const scanning = new Promise<void>((resolve) => { started = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    script.hold = async (request) => {
      if (request.model !== null) return;
      started();
      await gate;
    };
    await service.view(project.id, ada.id, 'en');
    await scanning;
    expect((await service.view(project.id, bea.id, 'en')).preparing).toBe(true);
    release();
    await service.idle();
    // Bea's batch waited for the scan, so it was made from the overview, and the scan's prefetch left it alone.
    expect(backend.calls.map((call) => (call.model === null ? 'scan' : agentsIn(call.prompt)))).toEqual([[ada.id], 'scan', [bea.id], [ada.id]]);
    expect(backend.calls[2]!.prompt).toContain('PROJECT OVERVIEW');
  });

  it('an open takes its agent out of a queued background batch and fills it alone first', async () => {
    const { rt, service, store, script, batches } = setup();
    const project = await codeProject(rt);
    await withOverview(rt, store, project);
    const agents = Array.from({ length: 8 }, (_, i) => teamAgent(rt, `Agent ${i + 1}`));
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    script.hold = async () => {
      if (batches().length > 1) return;
      started();
      await gate;
    };
    // The tick queues two background batches: six agents (running), then the last two.
    await service.tick();
    await running;
    const last = agents[7]!;
    expect((await service.view(project.id, last.id, 'en')).preparing).toBe(true);
    release();
    await service.idle();
    expect(batches().map((batch) => agentsIn(batch.prompt))).toEqual([agents.slice(0, 6).map((a) => a.id), [last.id], [agents[6]!.id]]);
    for (const agent of agents) expect(store.ready(pool(project.id, agent.id))).toHaveLength(4);
  });

  it('prefetches nothing while background work is off; the opened agent still fills', async () => {
    const { rt, service, store, batches } = setup();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const bea = teamAgent(rt, 'Bea');
    rt.settings.update({ 'hub.suggestions': false }, 't');
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    expect(batches().map((batch) => agentsIn(batch.prompt))).toEqual([[ada.id]]);
    expect(store.pool(pool(project.id, bea.id))).toBeNull();
  });

  it('drops a prefetch batch that would leave no slot free, without a failure', async () => {
    const { rt, service, store, batches } = setup();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const bea = teamAgent(rt, 'Bea');
    const events = readyEvents(rt);
    // Two slots, one held by a person's run: Ada's batch takes the other, and Bea's prefetch would leave none free.
    rt.settings.update({ 'providers.maxConcurrent': 2 }, 't');
    const held = await rt.monitor.acquire('claude-code', new AbortController().signal);
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    expect(batches().map((batch) => agentsIn(batch.prompt))).toEqual([[ada.id]]);
    expect(store.pool(pool(project.id, bea.id))).toBeNull();
    // The dropped batch is over too, so the open hub is told.
    expect(events.map((event) => event.payload)).toEqual([{ locale: 'en', agentIds: [ada.id] }, { locale: 'en', agentIds: [bea.id] }]);
    // The next open picks Bea up.
    held();
    expect((await service.view(project.id, bea.id, 'en')).preparing).toBe(true);
    await service.idle();
    expect(store.ready(pool(project.id, bea.id))).toHaveLength(4);
  });

  it('drops a prefetch batch while the provider is at its soft limit, without a failure', async () => {
    const { rt, service, store, batches } = setup();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const bea = teamAgent(rt, 'Bea');
    rt.monitor.recordQuota([{ provider: 'claude-code', window: 'five_hour', usedPercent: 85, resetsAt: new Date(Date.now() + HOUR).toISOString(), source: 'test', observedAt: new Date().toISOString() }], null);
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    expect(batches().map((batch) => agentsIn(batch.prompt))).toEqual([[ada.id]]);
    expect(store.pool(pool(project.id, bea.id))).toBeNull();
  });

  it('an open drops a queued background batch that had only its agent', async () => {
    const { rt, service, store, script, batches } = setup();
    const project = await codeProject(rt);
    await withOverview(rt, store, project);
    const agents = Array.from({ length: 7 }, (_, i) => teamAgent(rt, `Agent ${i + 1}`));
    const events = readyEvents(rt);
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    script.hold = async () => {
      if (batches().length > 1) return;
      started();
      await gate;
    };
    // Six agents run; the seventh waits in a background batch of its own.
    await service.tick();
    await running;
    const last = agents[6]!;
    await service.view(project.id, last.id, 'en');
    expect(service['queues'].get(project.id)!.queued.map((job) => ({ agentIds: job.agentIds, onDemand: job.onDemand }))).toEqual([{ agentIds: [last.id], onDemand: true }]);
    release();
    await service.idle();
    expect(batches().map((batch) => agentsIn(batch.prompt))).toEqual([agents.slice(0, 6).map((a) => a.id), [last.id]]);
    expect(events.some((event) => (event.payload as { agentIds: string[] }).agentIds.length === 0)).toBe(false);
  });

  /** One project with an overview and eight agents: the tick's first background batch (six agents) is held, the last two wait in the second. */
  async function heldTick() {
    const s = setup();
    const project = await codeProject(s.rt);
    await withOverview(s.rt, s.store, project);
    const agents = Array.from({ length: 8 }, (_, i) => teamAgent(s.rt, `Agent ${i + 1}`));
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    s.script.hold = async () => {
      if (s.batches().length > 1) return;
      started();
      await gate;
    };
    await s.service.tick();
    await running;
    return { ...s, project, agents, release };
  }

  it('a background batch leaves out an agent whose pool was filled while it waited', async () => {
    const { service, store, batches, project, agents, release } = await heldTick();
    const [seventh, eighth] = [agents[6]!, agents[7]!];
    service.refresh(project.id, seventh.id, 'en');
    release();
    await service.idle();
    expect(batches().map((batch) => agentsIn(batch.prompt))).toEqual([agents.slice(0, 6).map((a) => a.id), [seventh.id], [eighth.id]]);
    for (const agent of agents) expect(store.pool(pool(project.id, agent.id))).toMatchObject({ failures: 0 });
  });

  it('a background batch with no due agent left does not run, without a failure, and is still over', async () => {
    const { rt, service, store, batches, project, agents, release } = await heldTick();
    const events = readyEvents(rt);
    const [seventh, eighth] = [agents[6]!, agents[7]!];
    service.refresh(project.id, seventh.id, 'en');
    service.refresh(project.id, eighth.id, 'en');
    release();
    await service.idle();
    expect(batches().map((batch) => agentsIn(batch.prompt))).toEqual([agents.slice(0, 6).map((a) => a.id), [seventh.id], [eighth.id]]);
    expect(events.at(-1)).toEqual({ projectId: project.id, payload: { locale: 'en', agentIds: [seventh.id, eighth.id] } });
    for (const agent of [seventh, eighth]) expect(store.pool(pool(project.id, agent.id))).toMatchObject({ failures: 0, retryAt: null });
  });

  it('a background batch queued before background work was switched off does not start', async () => {
    const { rt, service, store, batches, project, agents, release } = await heldTick();
    rt.settings.update({ 'hub.suggestions': false }, 't');
    release();
    await service.idle();
    expect(batches().map((batch) => agentsIn(batch.prompt))).toEqual([agents.slice(0, 6).map((a) => a.id)]);
    for (const agent of agents.slice(6)) expect(store.pool(pool(project.id, agent.id))).toBeNull();
  });

  it('a prefetched batch that is over prefetches nothing more', async () => {
    const { rt, service, store, script, batches } = setup();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const bea = teamAgent(rt, 'Bea');
    let cleo: Agent | null = null;
    // An agent that joins while Bea's prefetched batch runs is due when it is over.
    script.onBatch = (request) => {
      if (!cleo && agentsIn(request.prompt).includes(bea.id)) cleo = teamAgent(rt, 'Cleo');
    };
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    expect(batches().map((batch) => agentsIn(batch.prompt))).toEqual([[ada.id], [bea.id]]);
    expect(store.pool(pool(project.id, cleo!.id))).toBeNull();
  });

  it('using an idea twice changes nothing the second time', async () => {
    const { rt, backend, service, store } = setup();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    const all = store.ready(pool(project.id, ada.id));
    expect(all).toHaveLength(4);
    const before = await service.view(project.id, ada.id, 'en', { fill: false });
    expect(before.ideas).toEqual(all.slice(0, 4));
    expect(before.reserve).toEqual(all.slice(4));

    expect(service.use(project.id, all[0]!.id)).toEqual({ used: true });
    const after = await service.view(project.id, ada.id, 'en');
    expect(after.ideas).toEqual(all.slice(1, 5));
    expect(after.reserve).toEqual(all.slice(5));
    expect([...after.ideas, ...after.reserve]).not.toContainEqual(all[0]);

    expect(service.use(project.id, all[0]!.id)).toEqual({ used: false });
    expect((await service.view(project.id, ada.id, 'en')).ideas).toEqual(after.ideas);
    // An idea of another project is not this project's to use.
    expect(service.use('another-project', all[1]!.id)).toEqual({ used: false });
    await service.idle();
    expect(backend.calls).toHaveLength(1);
  });

  it('returns no reserve when fewer than four unused ideas remain', async () => {
    const { rt, backend, service, script } = setup();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    script.ideas = 4;
    expect((await service.view(project.id, ada.id, 'en')).reserve).toEqual([]);
    await service.idle();
    const before = await service.view(project.id, ada.id, 'en', { fill: false });
    expect(before.ideas).toHaveLength(4);
    expect(before.reserve).toEqual([]);

    service.use(project.id, before.ideas[0]!.id);
    const after = await service.view(project.id, ada.id, 'en', { fill: false });
    expect(after.ideas).toEqual(before.ideas.slice(1));
    expect(after.reserve).toEqual([]);
    expect(backend.calls).toHaveLength(1);
  });

  it('an empty repository has no scan, asks for the goal, and the goal refills', async () => {
    const { rt, backend, service, scans, batches } = setup();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');

    expect(await service.view(project.id, ada.id, 'en')).toMatchObject({ ideas: [], preparing: true, emptyRepo: true, needsGoal: true });
    await service.idle();
    expect(scans()).toHaveLength(0);
    expect(batches()).toHaveLength(1);
    expect(batches()[0]!.prompt).not.toContain('PROJECT BRIEF');

    const { documentId } = service.saveGoal(project.id, { text: 'A habit tracker', agentId: ada.id }, 'person', 'en');
    expect(await service.view(project.id, ada.id, 'en')).toMatchObject({ emptyRepo: true, needsGoal: false });
    await service.idle();
    expect(rt.knowledge.brief(project.id)!.document).toMatchObject({ id: documentId, canonicalKey: BRIEF_KEY, docType: 'spec', title: 'Project brief', humanProtected: true });
    expect(batches()).toHaveLength(2);
    expect(batches()[1]!.prompt).toContain('A habit tracker');
    expect(scans()).toHaveLength(0);

    let error: unknown;
    try {
      service.saveGoal(project.id, { text: 'Something else', agentId: null }, 'person', 'en');
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ code: 'conflict', message: 'This project already has a brief. Edit it in the Knowledge Base.' });
    expect(rt.knowledge.brief(project.id)!.content).toBe('A habit tracker');
    expect(backend.calls).toHaveLength(2);
  });

  it('a goal saved while the agent\'s batch runs gets a new batch built from it, right after the running one', async () => {
    const { rt, service, store, script, batches } = setup();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const events = readyEvents(rt);
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    script.hold = async () => {
      started();
      await gate;
    };
    await service.view(project.id, ada.id, 'en');
    await running;

    // The running batch was built before the goal existed.
    service.saveGoal(project.id, { text: 'A habit tracker for runners', agentId: ada.id }, 'person', 'en');
    // The goal's fill has queued its batch behind the running one (the queue is the service's own).
    await vi.waitFor(() => expect(service['queues'].get(project.id)?.queued).toHaveLength(1));
    release();
    await service.idle();

    expect(batches()).toHaveLength(2);
    expect(batches()[0]!.prompt).not.toContain('A habit tracker for runners');
    expect(batches()[1]!.prompt).toContain('A habit tracker for runners');
    expect(store.pool(pool(project.id, ada.id))).toMatchObject({ briefVersion: rt.knowledge.brief(project.id)!.version });
    expect(events).toHaveLength(2);
  });

  it.each(['running', 'finished'] as const)('a delayed goal refill reuses the new-goal batch started by a view when it is %s', async (state) => {
    const { rt, service, store, script, batches } = setup();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    await service.view(project.id, ada.id, 'en');
    await service.idle();

    // Delay only saveGoal's repository read; the concurrent view still uses the real snapshot.
    const snapshot = service['snapshot'].bind(service);
    let releaseSnapshot!: () => void;
    const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
    let first = true;
    service['snapshot'] = async (project) => {
      if (first) {
        first = false;
        await snapshotGate;
      }
      return snapshot(project);
    };
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    let releaseBatch!: () => void;
    const batchGate = new Promise<void>((resolve) => { releaseBatch = resolve; });
    script.hold = async () => {
      started();
      await batchGate;
    };

    try {
      service.saveGoal(project.id, { text: 'A habit tracker for runners', agentId: ada.id }, 'person', 'en');
      await service.view(project.id, ada.id, 'en');
      await running;
      if (state === 'finished') {
        releaseBatch();
        // idle() also waits for the deliberately delayed save; wait only for the current worker.
        await service['queues'].get(project.id)?.worker;
      }
      releaseSnapshot();
      await Promise.all([...service['pending']]);
    } finally {
      releaseSnapshot();
      releaseBatch();
      await service.idle();
      service['snapshot'] = snapshot;
    }

    expect(batches()).toHaveLength(2);
    expect(batches()[0]!.prompt).not.toContain('A habit tracker for runners');
    expect(batches()[1]!.prompt).toContain('A habit tracker for runners');
    expect(store.pool(pool(project.id, ada.id))).toMatchObject({ briefVersion: rt.knowledge.brief(project.id)!.version });
    expect(await service.view(project.id, ada.id, 'en', { fill: false })).toMatchObject({ preparing: false, needsGoal: false });
  });

  it('still says "preparing" between the running batch and the one built from a saved goal', async () => {
    const { rt, service, script } = setup();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    script.hold = async () => {
      started();
      await gate;
    };
    // What the open hub's reload (it only reads) is told when the first batch is over.
    const reloads: Array<Promise<{ preparing: boolean }>> = [];
    rt.events.subscribeEphemeral((event) => {
      if (event.type === 'hub.suggestions_ready' && !reloads.length) reloads.push(service.view(project.id, ada.id, 'en', { fill: false }));
    });
    await service.view(project.id, ada.id, 'en');
    await running;
    service.saveGoal(project.id, { text: 'A habit tracker for runners', agentId: ada.id }, 'person', 'en');
    await vi.waitFor(() => expect(service['queues'].get(project.id)?.queued).toHaveLength(1));
    release();
    await service.idle();
    expect(await reloads[0]).toMatchObject({ preparing: true });
  });

  it('a saved goal fills the opened agent alone first, then the rest of the team in the background', async () => {
    const { rt, service, batches } = setup();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const bea = teamAgent(rt, 'Bea');
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    expect(batches().map((batch) => agentsIn(batch.prompt))).toEqual([[ada.id], [bea.id]]);

    service.saveGoal(project.id, { text: 'A habit tracker for runners', agentId: bea.id }, 'person', 'en');
    await service.idle();
    expect(batches().slice(2).map((batch) => agentsIn(batch.prompt))).toEqual([[bea.id], [ada.id]]);
    for (const batch of batches().slice(2)) expect(batch.prompt).toContain('A habit tracker for runners');
  });

  it('a failed batch keeps the old pool and backs off 1h, 6h, 24h; an open skips it once', async () => {
    const { rt, service, store, script, advance, iso, batches } = setup();
    silenceLog();
    const project = await codeProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const key = pool(project.id, ada.id);
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    const good = (await service.view(project.id, ada.id, 'en')).ideas;
    expect(good).toHaveLength(4);
    // Every job starts on Claude; one whose answers hold no readable idea goes on to the other providers.
    const jobs = () => batches().filter((batch) => batch.agent.provider === 'claude-code');
    const made = jobs().length;

    // Three days on, the pool is out of date; the CLI now answers no readable idea.
    script.unreadable = true;
    advance(3 * DAY + MINUTE);
    store.markProjectOutOfDate(project.id);
    expect(await service.view(project.id, ada.id, 'en')).toMatchObject({ ideas: good, preparing: true });
    await service.idle();
    expect(jobs()).toHaveLength(made + 1);
    const firstRetry = iso(HOUR);
    expect(store.pool(key)).toMatchObject({ failures: 1, retryAt: firstRetry, bypassed: false });

    // Within the hour an open skips the back-off once; the run it made leaves the back-off as it was.
    advance(10 * MINUTE);
    expect(await service.view(project.id, ada.id, 'en')).toMatchObject({ ideas: good, preparing: true });
    await service.idle();
    expect(jobs()).toHaveLength(made + 2);
    expect(store.pool(key)).toMatchObject({ failures: 1, retryAt: firstRetry, bypassed: true });
    expect(await service.view(project.id, ada.id, 'en')).toMatchObject({ ideas: good, preparing: false });
    await service.idle();
    expect(jobs()).toHaveLength(made + 2);

    // The tick waits for the hour, then retries: 6 hours next.
    advance(49 * MINUTE);
    await service.tick();
    await service.idle();
    expect(jobs()).toHaveLength(made + 2);
    advance(MINUTE);
    await service.tick();
    await service.idle();
    expect(jobs()).toHaveLength(made + 3);
    expect(store.pool(key)).toMatchObject({ failures: 2, retryAt: iso(6 * HOUR) });

    advance(6 * HOUR - MINUTE);
    await service.tick();
    await service.idle();
    expect(jobs()).toHaveLength(made + 3);
    advance(MINUTE);
    await service.tick();
    await service.idle();
    expect(jobs()).toHaveLength(made + 4);
    // After three failures the next retry is a day out, and stays so.
    expect(store.pool(key)).toMatchObject({ failures: 3, retryAt: iso(DAY) });
    advance(DAY);
    await service.tick();
    await service.idle();
    expect(store.pool(key)).toMatchObject({ failures: 4, retryAt: iso(DAY) });

    // The good pool showed all along, and the bypass of this streak is used up.
    expect(await service.view(project.id, ada.id, 'en')).toMatchObject({ ideas: good, preparing: false });
    await service.idle();
    expect(jobs()).toHaveLength(made + 5);
  });

  it('refresh keeps the old ideas until the new batch is stored, and never proposes them again', async () => {
    const { rt, service, store, script, batches } = setup();
    silenceLog();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const bea = teamAgent(rt, 'Bea');
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    expect(batches().map((batch) => agentsIn(batch.prompt))).toEqual([[ada.id], [bea.id]]);
    const before = store.ready(pool(project.id, ada.id));
    expect(before).toHaveLength(4);

    // While the new batch is made, the old ideas still show.
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    let release!: () => void;
    script.hold = () => new Promise<void>((resolve) => {
      release = resolve;
      started();
    });
    service.refresh(project.id, ada.id, 'en');
    await running;
    expect(await service.view(project.id, ada.id, 'en')).toMatchObject({ ideas: before.slice(0, 4), preparing: true, emptyRepo: true, needsGoal: true });
    script.hold = null;
    release();
    await service.idle();

    expect(batches()).toHaveLength(3);
    const prompt = batches()[2]!.prompt;
    expect(agentsIn(prompt)).toEqual([ada.id]);
    for (const idea of before) expect(prompt).toContain(`- ${idea.title}`);
    const shown = await service.view(project.id, ada.id, 'en');
    expect(shown.ideas).toHaveLength(4);
    const old = new Set(before.map((idea) => idea.id));
    expect(shown.ideas.some((idea) => old.has(idea.id))).toBe(false);
    // Bea's pool was left alone.
    expect(store.ready(pool(project.id, bea.id))).toHaveLength(4);

    // A refresh that fails keeps the ideas there were.
    const kept = store.ready(pool(project.id, ada.id));
    script.unreadable = true;
    service.refresh(project.id, ada.id, 'en');
    await service.idle();
    // Every usable provider was asked once.
    expect(batches().slice(3).map((batch) => batch.agent.provider)).toEqual(['claude-code', 'codex', 'antigravity']);
    expect(store.ready(pool(project.id, ada.id))).toEqual(kept);
    expect((await service.view(project.id, ada.id, 'en')).ideas).toEqual(kept.slice(0, 4));

    expect(() => service.refresh(project.id, rt.agents.cortex().id, 'en')).toThrow('There is no such team agent.');
  });

  it('a refresh right after signing in runs, though the last batch found no CLI', async () => {
    let signedIn = false;
    const probe = async (adapter: { id: ProbeResult['provider'] }): Promise<ProbeResult> => (adapter.id === 'claude-code' && signedIn
      ? { provider: adapter.id, installed: true, version: 'test', auth: { state: 'logged_in', source: 'test' } }
      : { provider: adapter.id, installed: false, auth: { state: 'unknown', source: 'not installed' } });
    const { rt, backend, service } = setup({ probe });
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const events = readyEvents(rt);
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    expect(backend.calls).toEqual([]);
    expect(events).toHaveLength(1);

    signedIn = true;
    await rt.providers.probeOne('claude-code');
    service.refresh(project.id, ada.id, 'en');
    await service.idle();
    expect(backend.calls).toHaveLength(1);
    expect(events).toHaveLength(2);
    expect((await service.view(project.id, ada.id, 'en')).ideas).toHaveLength(4);
  });

  it('a read-only view queues nothing, spends no bypass and records no open', async () => {
    const { rt, backend, service, store, script, batches } = setup();
    silenceLog();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const key = pool(project.id, ada.id);

    // A pool that needs filling gets nothing queued, and the hub's last open is not moved.
    expect(await service.view(project.id, ada.id, 'en', { fill: false })).toMatchObject({ ideas: [], preparing: false, emptyRepo: true, needsGoal: true });
    await service.idle();
    expect(backend.calls).toEqual([]);
    expect(store.project(project.id).openedAt).toBeNull();

    // While a batch is on its way it says so.
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    let release!: () => void;
    script.hold = () => new Promise<void>((resolve) => {
      release = resolve;
      started();
    });
    script.unreadable = true;
    await service.view(project.id, ada.id, 'en');
    await running;
    expect(await service.view(project.id, ada.id, 'en', { fill: false })).toMatchObject({ preparing: true });
    script.hold = null;
    release();
    await service.idle();

    // The batch failed on every provider and backs off. The reload its event brings runs nothing and leaves the bypass to a real open.
    expect(batches()).toHaveLength(3);
    expect(store.pool(key)).toMatchObject({ failures: 1, bypassed: false });
    expect(await service.view(project.id, ada.id, 'en', { fill: false })).toMatchObject({ ideas: [], preparing: false });
    await service.idle();
    expect(batches()).toHaveLength(3);
    expect(store.pool(key)).toMatchObject({ failures: 1, bypassed: false });

    expect(await service.view(project.id, ada.id, 'en')).toMatchObject({ preparing: true });
    await service.idle();
    expect(batches()).toHaveLength(6);
    expect(store.pool(key)).toMatchObject({ failures: 1, bypassed: true });
  });

  it('a listener that throws on the ready event neither crashes the worker nor holds up the queue', async () => {
    const { rt, service, batches } = setup();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let broken = true;
    rt.events.subscribeEphemeral((event) => {
      if (event.type === 'hub.suggestions_ready' && broken) throw new Error('listener broke');
    });
    try {
      await service.view(project.id, ada.id, 'en');
      // The event store keeps one listener's throw to itself (events.ts): it is logged there, and the worker goes on.
      await vi.waitFor(() => expect(logged).toHaveBeenCalledWith('ephemeral event subscriber failed', expect.objectContaining({ message: 'listener broke' })));
      broken = false;
      service.refresh(project.id, ada.id, 'en');
      await vi.waitFor(() => expect(batches()).toHaveLength(2));
      await service.idle();
    } finally {
      logged.mockRestore();
    }
  });

  it('keeps pools per language', async () => {
    const { rt, service, batches } = setup();
    const project = await codeProject(rt);
    const ada = teamAgent(rt, 'Ada');
    await service.view(project.id, ada.id, 'hu');
    await service.idle();
    // A glance first, then the pool again from the overview the scan wrote.
    expect(batches()).toHaveLength(2);
    for (const batch of batches()) expect(batch.prompt).toContain('Write title, why, prompt and feature in Hungarian.');
    expect(rt.knowledge.overview(project.id)!.document.title).toBe('Projekt-áttekintés');
    expect((await service.view(project.id, ada.id, 'hu')).ideas).toHaveLength(4);

    expect(await service.view(project.id, ada.id, 'en')).toMatchObject({ ideas: [], preparing: true });
    await service.idle();
    expect(batches()).toHaveLength(3);
    expect(batches()[2]!.prompt).toContain('Write title, why, prompt and feature in English.');
    expect((await service.view(project.id, ada.id, 'en')).ideas).toHaveLength(4);
  });

  it('drops ideas of an agent that is no longer active', async () => {
    const { rt, service, store, script, batches } = setup();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const bea = teamAgent(rt, 'Bea');
    const cleo = teamAgent(rt, 'Cleo');
    // Bea is switched off while the prefetched batch she is in runs.
    script.onBatch = (request) => {
      if (agentsIn(request.prompt).includes(bea.id)) rt.agents.update(bea.id, { active: false }, 't');
    };
    await service.view(project.id, ada.id, 'en');
    await service.idle();

    expect(batches().map((batch) => agentsIn(batch.prompt))).toEqual([[ada.id], [bea.id, cleo.id]]);
    expect(store.ready(pool(project.id, ada.id))).toHaveLength(4);
    expect(store.ready(pool(project.id, cleo.id))).toHaveLength(4);
    expect(store.pool(pool(project.id, bea.id))).toBeNull();
    expect(store.ready(pool(project.id, bea.id))).toEqual([]);
    // An agent off the team has no ideas to show.
    expect(await service.view(project.id, bea.id, 'en')).toMatchObject({ ideas: [], preparing: false, emptyRepo: true, needsGoal: true });
  });

  it('a missing repository backs off and does not throw', async () => {
    const { rt, service, store, batches } = setup();
    const shop = await codeProject(rt, 'Shop');
    const mill = await codeProject(rt, 'Mill');
    const ada = teamAgent(rt, 'Ada');
    await service.view(shop.id, ada.id, 'en');
    await service.idle();
    await withOverview(rt, store, mill);
    renameSync(shop.repoPath, `${shop.repoPath}-moved`);

    expect(await service.view(shop.id, ada.id, 'en')).toMatchObject({ ideas: [], preparing: false, emptyRepo: false, needsGoal: false });
    const before = batches().length;
    await expect(service.tick()).resolves.toBeUndefined();
    await service.idle();
    expect(store.project(shop.id)).toMatchObject({ scanFailures: 1 });
    const made = batches().slice(before);
    expect(made).toHaveLength(1);
    expect(made[0]!.prompt).toContain('\nMill\n>>>END PROJECT NAME');
    expect(store.ready(pool(mill.id, ada.id))).toHaveLength(4);
  });

  it('runs batches and scans on Antigravity in an isolated home when it is the only usable CLI', async () => {
    const { rt, backend, service, store } = setup({ probe: onlyCli('antigravity') });
    const project = await codeProject(rt);
    const ada = teamAgent(rt, 'Ada');

    expect(await service.view(project.id, ada.id, 'en')).toMatchObject({ ideas: [], preparing: true });
    await service.idle();
    expect(backend.calls.map((call) => [call.agent.provider, call.model, call.mcp])).toEqual([
      ['antigravity', 'gemini-4-hydrogen-high', { antigravity: { images: false, context7: false, servers: {} }, requireIsolatedHome: true }],
      ['antigravity', null, { antigravity: { images: false, context7: false, servers: {} }, requireIsolatedHome: true }],
      ['antigravity', 'gemini-4-hydrogen-high', { antigravity: { images: false, context7: false, servers: {} }, requireIsolatedHome: true }],
    ]);
    expect(store.ready(pool(project.id, ada.id))).toHaveLength(4);
  });

  it('names to a CLI only a model its list shows now, and follows the Balanced level once that is listed', async () => {
    // A listing with names no CLI has had: the seed of the Light level (an earlier family) is not in it.
    const renamed: typeof fakeListModels = async (adapter) => {
      const models = adapter.id === 'antigravity' ? ['gemini-5-quartz-high', 'gemini-5-quartz-low', 'gemini-5-basalt-low'] : [...adapter.knownModels];
      return { provider: adapter.id, models, source: 'live', options: adapter.modelOptions(models), families: familiesOf(adapter.id, models) };
    };
    const { rt, backend, service } = setup({ probe: onlyCli('antigravity'), listModels: renamed });
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');

    await service.view(project.id, ada.id, 'en');
    await service.idle();
    // No model is named: the CLI runs its own default, and the batch still stores its ideas.
    expect(backend.calls.map((call) => [call.agent.provider, call.model])).toEqual([['antigravity', null]]);
    expect((await service.view(project.id, ada.id, 'en', { fill: false })).ideas).toHaveLength(4);

    rt.workflows.setModelLevels({ antigravity: { balanced: 'quartz-low' } }, 'test');
    await service.view(project.id, ada.id, 'de');
    await service.idle();
    expect(backend.calls.at(-1)).toMatchObject({ agent: { provider: 'antigravity' }, model: 'gemini-5-quartz-low' });
  });

  it('tells the hub and backs nothing off when no CLI is usable', async () => {
    const { rt, backend, service, store } = setup({ probe: noCli });
    const project = await codeProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const events = readyEvents(rt);

    expect(await service.view(project.id, ada.id, 'en')).toMatchObject({ ideas: [], preparing: true });
    await service.idle();
    // The batch found no CLI: the hub is told, and no "Preparing ideas…" comes back that never ends.
    expect(events).toEqual([{ projectId: project.id, payload: { locale: 'en', agentIds: [ada.id] } }]);
    expect(await service.view(project.id, ada.id, 'en')).toMatchObject({ ideas: [], preparing: false, emptyRepo: false, needsGoal: false });
    await service.tick();
    await service.idle();
    expect(backend.calls).toEqual([]);
    // Nothing ran, so nothing backs off.
    expect(store.pool(pool(project.id, ada.id))).toBeNull();
    expect(store.project(project.id)).toMatchObject({ scanFailures: 0 });
  });

  it('reports unavailable while Codex is ready but cannot have its servers off', async () => {
    const unreadable: typeof fakeMcpList = async (adapter) => ({ provider: adapter.id, servers: [], skipped: 0, error: 'the listing could not be read', checkedAt: new Date().toISOString() });
    const { rt, backend, service, store, advance } = setup({ probe: onlyCli('codex'), mcpList: unreadable });
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const events = readyEvents(rt);

    expect((await service.view(project.id, ada.id, 'en')).preparing).toBe(true);
    await service.idle();
    expect(events).toEqual([{ projectId: project.id, payload: { locale: 'en', agentIds: [ada.id] } }]);
    // For a few minutes opens and ticks queue nothing; a refresh looks for a CLI again and tells the hub that nothing comes.
    expect((await service.view(project.id, ada.id, 'en')).preparing).toBe(false);
    await service.tick();
    service.refresh(project.id, ada.id, 'en');
    await service.idle();
    expect(events).toHaveLength(2);
    expect(store.pool(pool(project.id, ada.id))).toBeNull();

    // Then an open asks again.
    advance(5 * MINUTE);
    expect((await service.view(project.id, ada.id, 'en')).preparing).toBe(true);
    await service.idle();
    expect(events).toHaveLength(3);
    expect(backend.calls).toEqual([]);
  });

  it('tells the open hub when a batch is over, also when it failed or was dropped', async () => {
    const { rt, service, script } = setup();
    silenceLog();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const bea = teamAgent(rt, 'Bea');
    const events = readyEvents(rt);
    script.unreadable = true;
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    // The opened agent's batch, then Bea's prefetched one: both failed.
    expect(events).toEqual([
      { projectId: project.id, payload: { locale: 'en', agentIds: [ada.id] } },
      { projectId: project.id, payload: { locale: 'en', agentIds: [bea.id] } },
    ]);

    // A background batch dropped for want of a free slot is over too.
    const cleo = teamAgent(rt, 'Cleo');
    rt.settings.update({ 'providers.maxConcurrent': 1 }, 't');
    const held = await rt.monitor.acquire('claude-code', new AbortController().signal);
    await service.tick();
    await service.idle();
    expect(events).toHaveLength(3);
    expect(events[2]).toEqual({ projectId: project.id, payload: { locale: 'en', agentIds: [cleo.id] } });
    held();
  });

  it('logs a job that throws and backs it off like a failed run', async () => {
    const { rt, backend, service, store, iso, scans, batches } = setup();
    const project = await codeProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const write = vi.spyOn(rt.knowledge, 'writeRevision').mockImplementation(() => {
      throw new Error('disk full');
    });
    try {
      // The scan ran, but its overview could not be written: a failed scan. The ideas come without it.
      await service.view(project.id, ada.id, 'en');
      await service.idle();
      expect(scans()).toHaveLength(1);
      expect(store.project(project.id)).toMatchObject({ scanFailures: 1, scanRetryAt: iso(HOUR) });
      expect(store.ready(pool(project.id, ada.id))).toHaveLength(4);
      write.mockRestore();

      // A batch whose inputs cannot be read fails, and the pool backs off.
      const list = vi.spyOn(rt.workItems, 'list').mockImplementation(() => {
        throw new Error('database is locked');
      });
      service.refresh(project.id, ada.id, 'en');
      await service.idle();
      list.mockRestore();
      expect(batches()).toHaveLength(1);
      expect(store.pool(pool(project.id, ada.id))).toMatchObject({ failures: 1, retryAt: iso(HOUR) });
      expect(logged.mock.calls.map((call) => call[0])).toEqual(['hub ideas scan failed', 'hub ideas batch failed', 'hub ideas prefetch failed']);

      // Both back off: the tick runs neither again.
      const before = backend.calls.length;
      await service.tick();
      await service.idle();
      expect(backend.calls).toHaveLength(before);
    } finally {
      write.mockRestore();
      logged.mockRestore();
    }
  });

  describe('a run that stored nothing', () => {
    it('logs one line per provider about a batch whose answer holds no readable idea, without the answer', async () => {
      const { rt, service, store, script } = setup();
      const project = await emptyProject(rt);
      const ada = teamAgent(rt, 'Ada');
      teamAgent(rt, 'Bea');
      const logged = silenceLog();
      script.unreadable = true;
      // The tick's batch has both agents.
      store.opened(project.id, 'en');
      await service.tick();
      await service.idle();
      expect(logged).toHaveBeenCalledTimes(3);
      expect(logged.mock.calls.map((call) => /claude-code|codex|antigravity/.exec(String(call[0]))?.[0])).toEqual(['claude-code', 'codex', 'antigravity']);
      const line = String(logged.mock.calls[0]![0]);
      expect(line).toContain('hub ideas batch stored nothing');
      expect(line).toContain(`project ${project.id}`);
      expect(line).toContain('claude-code');
      expect(line).toContain(`answer ${script.answers[0]!.length} characters`);
      expect(line).toContain('0 of 2 agents');
      expect(line).not.toContain('Idea 1.1');
      expect(line).not.toContain('Plan step');
      expect(logged.mock.calls[0]).toHaveLength(1);
      expect(store.pool(pool(project.id, ada.id))).toMatchObject({ failures: 1 });
    });

    it('counts the agents whose ideas were kept', async () => {
      const { rt, service, store, script } = setup();
      const project = await emptyProject(rt);
      const ada = teamAgent(rt, 'Ada');
      teamAgent(rt, 'Bea');
      const logged = silenceLog();
      // Only Ada's ideas come back.
      script.override = (request) => agentsIn(request.prompt).length
        ? { answer: JSON.stringify({ agents: [{ agentId: ada.id, ideas: Array.from({ length: 4 }, (_, i) => ({ kind: 'extends_feature', feature: 'Checkout', icon: 'bx-code-alt', title: `Idea ${i}`, why: 'It is the next step.', prompt: 'Plan it.' })) }] }) }
        : undefined;
      store.opened(project.id, 'en');
      await service.tick();
      await service.idle();
      // The other providers are asked for Bea alone.
      expect(logged.mock.calls.map((call) => /\d of \d agents/.exec(String(call[0]))?.[0])).toEqual(['1 of 2 agents', '0 of 1 agents', '0 of 1 agents']);
    });

    it('logs the error class of a batch whose CLI run failed, without what the CLI said', async () => {
      const { rt, service, script } = setup();
      const project = await emptyProject(rt);
      const ada = teamAgent(rt, 'Ada');
      const logged = silenceLog();
      script.override = () => ({ ok: false, errorClass: 'rate_limited', answer: 'SECRET words of the CLI' });
      await service.view(project.id, ada.id, 'en');
      await service.idle();
      expect(logged).toHaveBeenCalledTimes(3);
      expect(String(logged.mock.calls[1]![0])).toContain('codex');
      expect(String(logged.mock.calls[2]![0])).toContain('antigravity');
      expect(JSON.stringify(logged.mock.calls)).not.toContain('SECRET words of the CLI');
      const line = String(logged.mock.calls[0]![0]);
      expect(line).toContain('hub ideas batch stored nothing');
      expect(line).toContain('cli failed, error class rate_limited');
      expect(line).toContain('claude-code');
      expect(line).toContain(`answer ${'SECRET words of the CLI'.length} characters`);
      expect(line).toContain('0 of 1 agents');
      expect(line).not.toContain('SECRET');
    });

    it('logs a batch that timed out', async () => {
      const { rt, service, script } = setup({ batchTimeoutMs: 5 });
      const project = await emptyProject(rt);
      const ada = teamAgent(rt, 'Ada');
      const logged = silenceLog();
      script.hold = () => new Promise<void>(() => undefined);
      await service.view(project.id, ada.id, 'en');
      await service.idle();
      expect(logged).toHaveBeenCalledTimes(3);
      expect(String(logged.mock.calls[0]![0])).toContain('timed out');
      expect(String(logged.mock.calls[0]![0])).toContain('answer 0 characters');
    });

    it('logs nothing for a batch that stored its ideas, or for a scan that wrote the overview', async () => {
      const { rt, service, store } = setup();
      const project = await codeProject(rt);
      const ada = teamAgent(rt, 'Ada');
      const logged = silenceLog();
      await service.view(project.id, ada.id, 'en');
      await service.idle();
      expect(store.ready(pool(project.id, ada.id))).toHaveLength(4);
      expect(rt.knowledge.overview(project.id)).not.toBeNull();
      expect(logged).not.toHaveBeenCalled();
    });

    it('logs one line about a scan whose answer is a stub, without the answer', async () => {
      const { rt, service, store, script, iso } = setup();
      const project = await codeProject(rt);
      const ada = teamAgent(rt, 'Ada');
      const logged = silenceLog();
      const stub = 'Too short to be an overview. SECRETSTUB';
      script.override = (request) => request.model === null ? { answer: stub } : undefined;
      await service.view(project.id, ada.id, 'en');
      await service.idle();
      expect(store.project(project.id)).toMatchObject({ scanFailures: 1, scanRetryAt: iso(HOUR) });
      // The ideas came without the overview and stored fine: the scan's line is the only one.
      expect(logged).toHaveBeenCalledTimes(1);
      const line = String(logged.mock.calls[0]![0]);
      expect(line).toContain('hub ideas scan stored nothing');
      expect(line).toContain(`project ${project.id}`);
      expect(line).toContain('claude-code');
      expect(line).toContain(`answer ${stub.length} characters`);
      expect(line).toContain('stub');
      expect(line).not.toContain('SECRETSTUB');
    });

    it('logs the error class of a scan whose CLI run failed', async () => {
      const { rt, service, script } = setup();
      const project = await codeProject(rt);
      const ada = teamAgent(rt, 'Ada');
      const logged = silenceLog();
      script.override = (request) => request.model === null ? { ok: false, errorClass: 'auth' } : undefined;
      await service.view(project.id, ada.id, 'en');
      await service.idle();
      expect(logged).toHaveBeenCalledTimes(1);
      expect(String(logged.mock.calls[0]![0])).toContain('hub ideas scan stored nothing');
      expect(String(logged.mock.calls[0]![0])).toContain('cli failed, error class auth');
    });

    it('does not log a scan held back by a proposal that waits on a person\'s overview', async () => {
      const { rt, service, script, scans } = setup();
      const project = await codeProject(rt);
      const ada = teamAgent(rt, 'Ada');
      await service.view(project.id, ada.id, 'en');
      await service.idle();
      const doc = rt.knowledge.overview(project.id)!.document;
      rt.knowledge.humanEdit(doc.id, { content: 'The overview as the person wrote it.', expectedVersion: 1 }, 'person');
      await commits(project.repoPath, 20);
      const logged = silenceLog();
      // A scan's proposal comes in while the next scan runs: its own answer is held back, which is no failure.
      script.override = (request) => {
        if (request.model === null) rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: OVERVIEW_KEY, docType: 'architecture', title: 'Project overview', content: overviewText(99), provenance: { source: 'hub_scan' }, actor: 'system' });
        return undefined;
      };
      await service.tick();
      await service.idle();
      expect(scans()).toHaveLength(2);
      expect(rt.knowledge.proposals(doc.id, 'pending')).toHaveLength(1);
      expect(logged).not.toHaveBeenCalled();
    });

    it('logs a batch that could not start because the repository cannot be read, without file contents', async () => {
      const { rt, service, store, backend } = setup();
      const project = await emptyProject(rt);
      const ada = teamAgent(rt, 'Ada');
      const logged = silenceLog();
      await service.view(project.id, ada.id, 'en');
      // The job is queued; its run looks at the repository a moment later.
      renameSync(project.repoPath, `${project.repoPath}-moved`);
      await service.idle();
      expect(backend.calls).toHaveLength(0);
      expect(store.pool(pool(project.id, ada.id))).toMatchObject({ failures: 1 });
      expect(logged).toHaveBeenCalledTimes(1);
      const line = String(logged.mock.calls[0]![0]);
      expect(line).toContain('hub ideas batch stored nothing');
      expect(line).toContain(`project ${project.id}`);
      expect(line).toContain('repository not readable');
      // The folder was moved away: the line names that, not git as if the program were missing.
      expect(line).toContain('No such folder');
      expect(line.split('\n')).toHaveLength(1);
      expect(logged.mock.calls[0]).toHaveLength(1);
    });

    it('does not log a run that is stopped', async () => {
      const { rt, service, script } = setup();
      const project = await emptyProject(rt);
      const ada = teamAgent(rt, 'Ada');
      const logged = silenceLog();
      let started!: () => void;
      const running = new Promise<void>((resolve) => { started = resolve; });
      script.hold = (request) => new Promise<void>((resolve) => {
        started();
        request.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      await service.view(project.id, ada.id, 'en');
      await running;
      service.stop();
      await service.idle();
      expect(logged).not.toHaveBeenCalled();
    });
  });

  it('stop cancels a running job without a back-off, and prefetches nothing', async () => {
    const { rt, backend, service, store, script } = setup();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const bea = teamAgent(rt, 'Bea');
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    script.hold = (request) => new Promise<void>((resolve) => {
      started();
      request.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    await service.view(project.id, ada.id, 'en');
    await running;
    service.stop();
    await service.idle();

    expect(backend.calls).toHaveLength(1);
    expect(backend.calls[0]!.signal.aborted).toBe(true);
    expect(store.pool(pool(project.id, ada.id))).toBeNull();
    expect(store.pool(pool(project.id, bea.id))).toBeNull();
    // Stopped for good: an open queues nothing more.
    expect((await service.view(project.id, ada.id, 'en')).preparing).toBe(false);
    await service.idle();
    expect(backend.calls).toHaveLength(1);
  });

  it('a run that does not finish in time is a failure', async () => {
    const { rt, service, store, script, iso } = setup({ batchTimeoutMs: 5 });
    silenceLog();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    script.hold = () => new Promise<void>(() => undefined);
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    expect(store.pool(pool(project.id, ada.id))).toMatchObject({ failures: 1, retryAt: iso(HOUR), madeAt: null });
  });

  it.each(['Import the teachers', 'Generate the sales report'])('hides superseded ideas after %s completes, even when regeneration fails', async (title) => {
    const { rt, service, script, store } = setup();
    silenceLog();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title, description: '', acceptance: ['The output is checked'] }, 't');
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    expect((await service.view(project.id, ada.id, 'en', { fill: false })).ideas).toHaveLength(4);
    // The host has completed the work; reading old suggestions must not offer it as a next step.
    rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(item.id);
    expect((await service.view(project.id, ada.id, 'en', { fill: false })).ideas).toEqual([]);
    script.override = () => ({ ok: false, errorClass: 'unknown' });
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    expect((await service.view(project.id, ada.id, 'en', { fill: false })).ideas).toEqual([]);
    expect(store.ready(pool(project.id, ada.id))).toHaveLength(4);
  });

  it('keeps the ideas while work only moves along the board', async () => {
    const { rt, service, batches } = setup();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Print the vaccination card', description: '', acceptance: ['It prints'] }, 't');
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    const made = batches().length;
    rt.db.prepare("UPDATE work_items SET state = 'running' WHERE id = ?").run(item.id);
    expect(await service.view(project.id, ada.id, 'en')).toMatchObject({ preparing: false, status: 'ready' });
    await service.idle();
    expect(batches()).toHaveLength(made);
  });

  it('an agent with no strong idea has an empty pool, which is not asked again until something changes', async () => {
    const { rt, service, script, store, batches, advance } = setup();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    script.ideas = 0;
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    expect(store.pool(pool(project.id, ada.id))).toMatchObject({ failures: 0, error: null });
    advance(30 * DAY);
    expect(await service.view(project.id, ada.id, 'en')).toMatchObject({ ideas: [], preparing: false, status: 'empty', error: null });
    await service.idle();
    expect(batches()).toHaveLength(1);
  });

  it('background work makes a pool at most once a day, an open at once', async () => {
    const { rt, service, store, batches, advance } = setup();
    const project = await emptyProject(rt);
    const ada = teamAgent(rt, 'Ada');
    store.opened(project.id, 'en');
    await service.tick();
    await service.idle();
    rt.workItems.create({ projectId: project.id, type: 'task', title: 'Print the vaccination card', description: '', acceptance: ['It prints'] }, 't');
    await service.tick();
    await service.idle();
    expect(batches()).toHaveLength(1);
    advance(DAY);
    await service.tick();
    await service.idle();
    expect(batches()).toHaveLength(2);
    rt.workItems.create({ projectId: project.id, type: 'task', title: 'Export the herd book', description: '', acceptance: ['It exports'] }, 't');
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    expect(batches()).toHaveLength(3);
    // Untouched ideas may come again when the project changed; only the taken up ones may not.
    expect(batches()[2]!.prompt).not.toContain('Earlier ideas');
    service.use(project.id, store.ready(pool(project.id, ada.id))[0]!.id);
    rt.workItems.create({ projectId: project.id, type: 'task', title: 'Weigh the calves', description: '', acceptance: ['It saves'] }, 't');
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    expect(batches()[3]!.prompt.match(/^- Idea 3\./gm)).toHaveLength(1);
  });

  it('a pool made on a commit the branch no longer has is out of date', async () => {
    const { rt, service, batches } = setup();
    const project = await codeProject(rt);
    await commit(project.repoPath, 'One more change');
    const ada = teamAgent(rt, 'Ada');
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    expect((await service.view(project.id, ada.id, 'en')).preparing).toBe(false);
    const made = batches().length;

    // Reset one commit back: none landed since the pool's commit, but the branch moved away from it.
    await git(project.repoPath, ['reset', '-q', '--hard', 'HEAD~1']);
    expect(await service.view(project.id, ada.id, 'en')).toMatchObject({ preparing: true });
    await service.idle();
    expect(batches()).toHaveLength(made + 1);
  });

  describe('scan prefetch follows a newly stored source revision', () => {
    /** A project whose overview the tick's scan will look at again (20 commits since it), and an agent that joins while the scan runs. */
    async function rescanned(answer: (current: string) => string, protect: boolean) {
      const s = setup();
      const project = await codeProject(s.rt);
      const ada = teamAgent(s.rt, 'Ada');
      s.rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: OVERVIEW_KEY, docType: 'architecture', title: 'Project overview', content: overviewText(0), provenance: { source: 'hub_scan' }, actor: 'system' });
      s.store.scanned(project.id, await gitText(project.repoPath, ['rev-parse', 'HEAD']));
      s.store.opened(project.id, 'en');
      const doc = s.rt.knowledge.overview(project.id)!.document;
      if (protect) s.rt.knowledge.humanEdit(doc.id, { content: 'The overview as the person wrote it.', expectedVersion: 1 }, 'person');
      await commits(project.repoPath, 20);
      let zed: Agent | null = null;
      s.script.override = (request) => {
        if (request.model !== null) return undefined;
        zed = teamAgent(s.rt, 'Zed');
        return { answer: answer(s.rt.knowledge.overview(project.id)!.content) };
      };
      await s.service.tick();
      await s.service.idle();
      expect(s.scans()).toHaveLength(1);
      // The tick's own batch for Ada ran; Zed, due since the scan, was not prefetched.
      expect(s.batches().map((batch) => agentsIn(batch.prompt))).toEqual(protect ? [[ada.id]] : [[ada.id],[zed!.id]]);
      if (protect) expect(s.store.pool(pool(project.id, zed!.id))).toBeNull();
      else expect(s.store.pool(pool(project.id, zed!.id))).not.toBeNull();
      return { ...s, project, doc };
    }

    it('stores new source evidence even when the overview text is unchanged', async () => {
      const { rt, project } = await rescanned((current) => current, false);
      expect(rt.knowledge.overview(project.id)!.version).toBe(2);
      expect(rt.knowledge.metadata(rt.knowledge.overview(project.id)!.document.id).freshness).toBe('current');
    });

    it('when its overview only became a proposal for the person\'s overview', async () => {
      const { rt, doc } = await rescanned(() => overviewText(1), true);
      expect(rt.knowledge.proposals(doc.id, 'pending')).toHaveLength(1);
    });
  });

  it('a protected overview gets a proposal only when none from a scan is pending', async () => {
    const { rt, service, scans } = setup();
    const project = await codeProject(rt);
    const ada = teamAgent(rt, 'Ada');
    await service.view(project.id, ada.id, 'en');
    await service.idle();
    const doc = rt.knowledge.overview(project.id)!.document;
    rt.knowledge.humanEdit(doc.id, { content: 'The overview as the person wrote it.', expectedVersion: 1 }, 'person');

    await commits(project.repoPath, 20);
    await service.tick();
    await service.idle();
    expect(scans()).toHaveLength(2);
    const pending = rt.knowledge.proposals(doc.id, 'pending');
    expect(pending).toHaveLength(1);
    expect(pending[0]!.provenance).toMatchObject({ source: 'hub_scan' });
    expect(rt.knowledge.overview(project.id)!.content).toBe('The overview as the person wrote it.');

    await commits(project.repoPath, 20);
    await service.tick();
    await service.idle();
    expect(rt.knowledge.proposals(doc.id, 'pending')).toHaveLength(1);
    // While the proposal waits, the scan is not run at all.
    expect(scans()).toHaveLength(2);
  });
});

describe('the background tick', () => {
  /** One project with an overview, opened in English, and one agent without a pool. */
  async function opened(options: Parameters<typeof setup>[0] = {}) {
    const s = setup(options);
    const project = await codeProject(s.rt);
    await withOverview(s.rt, s.store, project);
    const ada = teamAgent(s.rt, 'Ada');
    return { ...s, project, ada };
  }

  it('fills the pools of the projects opened in the last 7 days', async () => {
    const { rt, service, store, project, ada, batches, advance } = await opened();
    await service.tick();
    await service.idle();
    expect(batches()).toHaveLength(1);
    expect(agentsIn(batches()[0]!.prompt)).toEqual([ada.id]);
    expect(store.ready(pool(project.id, ada.id))).toHaveLength(4);

    // Eight days later the project is no longer looked at, though the pool is out of date.
    advance(8 * DAY);
    await service.tick();
    await service.idle();
    expect(batches()).toHaveLength(1);

    // An archived project is skipped, however recently it was opened.
    store.opened(project.id, 'en');
    rt.projects.archive(project.id, 't');
    await service.tick();
    await service.idle();
    expect(batches()).toHaveLength(1);
  });

  it('gives the runtime a turn between agents, so a large team never holds its only thread through a whole round', async () => {
    const { rt, service } = await opened();
    for (const name of ['Bea', 'Cid', 'Dot', 'Eli']) teamAgent(rt, name);
    // The loop's turns, counted while the tick runs, and the turn each agent's skills were selected in.
    let turn = 0;
    let counting = true;
    const count = () => { turn += 1; if (counting) setImmediate(count); };
    setImmediate(count);
    const turns = new Map<string, number>();
    const select = rt.skills.select.bind(rt.skills);
    rt.skills.select = (input) => { if (input.agentId && !turns.has(input.agentId)) turns.set(input.agentId, turn); return select(input); };
    await service.tick();
    counting = false;
    await service.idle();
    expect(turns.size).toBeGreaterThanOrEqual(5);
    expect(new Set(turns.values()).size).toBe(turns.size);
  });

  it('does nothing while the setting is off', async () => {
    const { rt, backend, service } = await opened();
    rt.settings.update({ 'hub.suggestions': false }, 't');
    await service.tick();
    await service.idle();
    expect(backend.calls).toEqual([]);
  });

  it('leaves a provider at its soft limit alone, while an open still fills', async () => {
    const { rt, backend, service, store, project, ada } = await opened();
    rt.monitor.recordQuota([{ provider: 'claude-code', window: 'five_hour', usedPercent: 85, resetsAt: new Date(Date.now() + HOUR).toISOString(), source: 'test', observedAt: new Date().toISOString() }], null);
    await service.tick();
    await service.idle();
    expect(backend.calls).toEqual([]);
    expect(store.pool(pool(project.id, ada.id))).toBeNull();

    await service.view(project.id, ada.id, 'en');
    await service.idle();
    expect(backend.calls).toHaveLength(1);
  });

  it('a read-only view after a dropped background batch queues none of its own', async () => {
    const { rt, backend, service, project, ada } = await opened();
    // A person's run holds the one slot: the tick's batch is dropped.
    rt.settings.update({ 'providers.maxConcurrent': 1 }, 't');
    const held = await rt.monitor.acquire('claude-code', new AbortController().signal);
    const events = readyEvents(rt);
    await service.tick();
    await service.idle();
    expect(events).toEqual([{ projectId: project.id, payload: { locale: 'en', agentIds: [ada.id] } }]);

    expect(await service.view(project.id, ada.id, 'en', { fill: false })).toMatchObject({ ideas: [], preparing: false });
    await service.idle();
    expect(backend.calls).toEqual([]);
    held();
  });

  it('without a fresh quota reading, runs on an idle provider and gives way to a person\'s run without a back-off', async () => {
    const { rt, backend, service, store, script, project, ada } = await opened({ freshQuota: false });
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    script.hold = (request) => new Promise<void>((resolve) => {
      started();
      request.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    await service.tick();
    await running;
    // A person's run waits for the provider's one slot: the background batch stops and frees it.
    const release = await rt.monitor.acquire('claude-code', new AbortController().signal);
    await service.idle();
    expect(backend.calls).toHaveLength(1);
    expect(backend.calls[0]!.signal.aborted).toBe(true);
    expect(store.pool(pool(project.id, ada.id))).toBeNull();
    // While the run goes on, the next tick starts nothing; once it is over, it fills the pool.
    script.hold = null;
    await service.tick();
    await service.idle();
    expect(backend.calls).toHaveLength(1);
    release();
    await service.tick();
    await service.idle();
    expect(store.ready(pool(project.id, ada.id))).toHaveLength(4);
  });

  it('takes a slot only when one stays free, and none on a busy machine', async () => {
    const { rt, backend, service, store, project, ada, reading } = await opened();
    // Two slots, one held by a person's run: background work would leave none free.
    rt.settings.update({ 'providers.maxConcurrent': 2 }, 't');
    const held = await rt.monitor.acquire('claude-code', new AbortController().signal);
    await service.tick();
    await service.idle();
    expect(backend.calls).toEqual([]);
    expect(store.pool(pool(project.id, ada.id))).toBeNull();
    held();

    rt.settings.update({ 'providers.maxConcurrent': 3 }, 't');
    reading.cpuPercent = 100;
    for (let i = 0; i < 10; i++) await rt.load.sample();
    expect(rt.load.overloaded()).toEqual(['cpu']);
    await service.tick();
    await service.idle();
    expect(backend.calls).toEqual([]);

    reading.cpuPercent = 5;
    for (let i = 0; i < 10; i++) await rt.load.sample();
    await service.tick();
    await service.idle();
    expect(backend.calls).toHaveLength(1);
  });

  it('runs at most 1 scan and 4 batches of up to 6 agents per tick; a scan that stores the overview prefetches its team', async () => {
    const { rt, service, store, batches, scans } = setup();
    rt.settings.update({ 'providers.maxConcurrent': 10 }, 't');
    const shop = await codeProject(rt, 'Shop');
    const mill = await codeProject(rt, 'Mill');
    const third = await codeProject(rt, 'Third');
    await withOverview(rt, store, shop);
    await withOverview(rt, store, mill);
    store.opened(third.id, 'en');
    for (let i = 1; i <= 12; i++) teamAgent(rt, `Agent ${String(i).padStart(2, '0')}`);

    await service.tick();
    await service.idle();
    expect(scans()).toHaveLength(1);
    expect(scans()[0]!.cwd).toBe(third.repoPath);
    const ticked = batches().filter((batch) => !batch.prompt.includes('\nThird\n>>>END PROJECT NAME'));
    expect(ticked).toHaveLength(4);
    for (const batch of ticked) expect(agentsIn(batch.prompt)).toHaveLength(6);
    expect(ticked.filter((batch) => batch.prompt.includes('\nShop\n>>>END PROJECT NAME'))).toHaveLength(2);
    expect(ticked.filter((batch) => batch.prompt.includes('\nMill\n>>>END PROJECT NAME'))).toHaveLength(2);
    // Third's pools waited for its first overview, and were made from it at once.
    const third6 = batches().filter((batch) => batch.prompt.includes('\nThird\n>>>END PROJECT NAME'));
    expect(third6).toHaveLength(2);
    for (const batch of third6) {
      expect(agentsIn(batch.prompt)).toHaveLength(6);
      expect(batch.prompt).toContain(rt.knowledge.overview(third.id)!.content);
    }
    // Background batches prefetch nothing more: the tick's budget held for the other two projects.
    expect(batches()).toHaveLength(6);
  });
});

describe('agentFingerprint', () => {
  const base: Agent = {
    id: 'a1', name: 'Ada', role: 'Designer', persona: { expertise: 'UI', toneOfVoice: 'warm' }, avatarUrl: null, provider: 'claude-code',
    preferredModel: null, fallbackModels: [], preferredEffort: null, fallbackEngines: [], active: true, system: null, createdAt: '', updatedAt: '',
  };

  it('changes with the role, the five persona fields and the skills, and nothing else', () => {
    const fp = agentFingerprint(base, ['s2', 's1']);
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(agentFingerprint(base, ['s1', 's2'])).toBe(fp);
    expect(agentFingerprint({ ...base, name: 'Ada Lovelace', provider: 'codex', persona: { ...base.persona, toneOfVoice: 'dry' } }, ['s1', 's2'])).toBe(fp);
    expect(agentFingerprint({ ...base, role: 'Architect' }, ['s1', 's2'])).not.toBe(fp);
    for (const field of ['expertise', 'primaryObjective', 'successCriteria', 'mustDo', 'mustNotDo'] as const) {
      expect(agentFingerprint({ ...base, persona: { ...base.persona, [field]: 'changed' } }, ['s1', 's2'])).not.toBe(fp);
    }
    expect(agentFingerprint(base, ['s1'])).not.toBe(fp);
  });

  it('changes with the idea prompt version, so every pool made from older rules is due once', () => {
    const fp = agentFingerprint(base, ['s1']);
    expect(agentFingerprint(base, ['s1'], IDEAS_PROMPT_VERSION)).toBe(fp);
    expect(agentFingerprint(base, ['s1'], IDEAS_PROMPT_VERSION + 1)).not.toBe(fp);
    // The fingerprint pools were made with before the prompt had a version.
    const p = base.persona;
    const unversioned = createHash('sha256').update(JSON.stringify([base.role, p.expertise ?? '', p.primaryObjective ?? '', p.successCriteria ?? '', p.mustDo ?? '', p.mustNotDo ?? '', ['s1']])).digest('hex');
    expect(fp).not.toBe(unversioned);
  });
});

describe('poolDue', () => {
  const at = Date.parse('2026-10-21T08:00:00.000Z');
  const made: PoolState = {
    madeAt: new Date(at - 2 * DAY).toISOString(), headSha: 'abc1234', overviewVersion: 2, briefVersion: 1, fingerprint: 'fp', failures: 0, retryAt: null, bypassed: false,
  };
  const inputs: PoolInputs = { usedUp: false, commitsSincePool: 9, overviewVersion: 2, briefVersion: 1, fingerprint: 'fp' };

  it('is not due when nothing changed, however old it is', () => {
    expect(poolDue(made, inputs)).toBe(false);
    expect(poolDue({ ...made, madeAt: new Date(at - 90 * DAY).toISOString() }, inputs)).toBe(false);
    expect(poolDue({ ...made, overviewVersion: null, briefVersion: null }, { ...inputs, overviewVersion: null, briefVersion: null })).toBe(false);
  });

  it.each<[string, PoolState | null, Partial<PoolInputs>]>([
    ['there is no pool', null, {}],
    ['its ideas were all taken up', made, { usedUp: true }],
    ['10 commits landed since', made, { commitsSincePool: 10 }],
    ['the overview has a newer version', made, { overviewVersion: 3 }],
    ['the first overview came', { ...made, overviewVersion: null }, { overviewVersion: 1 }],
    ['the brief has a newer version', made, { briefVersion: 2 }],
    ['the first brief came', { ...made, briefVersion: null }, { briefVersion: 1 }],
    ['the agent changed', made, { fingerprint: 'other' }],
    ['it was marked out of date', { ...made, madeAt: null }, {}],
  ])('is due when %s', (_, state, change) => {
    expect(poolDue(state, { ...inputs, ...change })).toBe(true);
  });
});

// The Codex branch picked the first catalog model here; main (ac7a959b) passes no model and the CLI runs its own default.
it('runs on the CLI default, never a retired model, when the Light level is not in the live catalog', async () => {
  const { rt, service, backend } = setup({ probe: onlyCli('antigravity') });
  vi.spyOn(rt.providers, 'models').mockResolvedValue({ provider: 'antigravity', source: 'live', checkedAt: new Date().toISOString(),
    models: ['gemini-4-neon-low'], options: [{ id: 'gemini-4-neon', label: 'Neon', efforts: ['low'], defaultEffort: 'low' }], families: [] });
  const project = await codeProject(rt, 'Museum catalogue');
  const agent = teamAgent(rt, 'Archivist');
  await service.view(project.id, agent.id, 'en'); await service.idle();
  expect(backend.calls.length).toBeGreaterThan(0);
  expect(backend.calls.every(call => call.model === null)).toBe(true);
  expect((await service.view(project.id, agent.id, 'en')).ideas.length).toBeGreaterThan(0);
});

describe('scanNow', () => {
  it('writes the overview of a project nobody opened yet, once for two callers, and says whether it stored one', async () => {
    const { rt, service, scans } = setup();
    const project = await codeProject(rt);
    const [first, second] = await Promise.all([service.scanNow(project.id, 'en'), service.scanNow(project.id, 'en')]);
    expect([first, second]).toEqual([true, true]);
    expect(scans()).toHaveLength(1);
    expect(rt.knowledge.overview(project.id)?.content).toContain('A small web shop');
    // Nothing more to write: the overview is current.
    expect(await service.scanNow(project.id, 'en')).toBe(false);
    expect(scans()).toHaveLength(1);
  });
});
