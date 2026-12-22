import { mkdtempSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RepositoryRecommendations } from '../src/catalog/repositoryRecommendations.ts';
import { RepositoryDirectory } from '../src/catalog/repositoryDirectory.ts';
import type { ExecutionRequest, ExecutionResult } from '../src/execution/backend.ts';
import type { Agent } from '../src/agents.ts';
import { cortexAgent } from '../src/chat.ts';
import { EngineGate } from '../src/engines.ts';
import { adapters, type ProviderId } from '@orqestria/providers';

const services: RepositoryRecommendations[] = [];
afterEach(() => { services.splice(0).forEach(service => service.stop()); vi.restoreAllMocks(); });
function setup() {
  const root = mkdtempSync(join(new URL('../../../.scratch/', import.meta.url).pathname, 'recommendation-test-'));
  const result: ExecutionResult = { ok: true, exitCode: 0, cancelled: false, timedOut: false,
    answer: JSON.stringify({ repositorySlug: 'kanboard', reason: 'A small PHP kanban fits this task.', limitation: 'Maintenance mode requires owning future development.' }), quota: [], log: '', durationMs: 1 };
  const experts: Agent[] = [
    { ...cortexAgent('claude-code'), id: 'actual-bram', name: 'Custom Bram', active: true, role: 'Modernization architect', preferredModel: 'opus', preferredEffort: 'high', fallbackEngines: [], persona: { expertise: 'BRAM_CUSTOM_EXPERTISE', mustNotDo: 'BRAM_CUSTOM_BOUNDARY' } },
    { ...cortexAgent('antigravity'), id: 'actual-yara', name: 'Custom Yara', active: true, role: 'Adoption reviewer', preferredModel: 'argon', preferredEffort: 'high', fallbackEngines: [], persona: { expertise: 'YARA_CUSTOM_EXPERTISE', mustDo: 'YARA_CUSTOM_REQUIREMENT' } },
  ];
  const reviews = experts.map((agent, i) => ({ ...result, answer: JSON.stringify({ repositorySlug: 'kanboard', reason: `REAL_REVIEW_${i}_${agent.name}`, limitation: `REAL_LIMITATION_${i}` }) }));
  const run = vi.fn(async (request: ExecutionRequest) => reviews[experts.findIndex(agent => agent.id === request.agent.id)] ?? result);
  const release = vi.fn(), ensureExperts = vi.fn(() => experts);
  const agents = { get: vi.fn((id: string) => experts.find(agent => agent.id === id)!) };
  const blocked = new Set<ProviderId>();
  const engines = new EngineGate({ providers: { cached: () => null }, monitor: { hold: () => null, degraded: () => null } });
  vi.spyOn(engines, 'blockOf').mockImplementation(provider => blocked.has(provider) ? 'not_installed' : null);
  const providers = { models: vi.fn(async (provider: ProviderId) => ({ provider, models: [...adapters[provider].knownModels], options: adapters[provider].modelOptions([...adapters[provider].knownModels]), source: 'fallback' as const, checkedAt: new Date().toISOString() })), get: vi.fn(async () => []) };
  const monitor = { acquire: vi.fn(async () => release), recordQuota: vi.fn(), recordOutcome: vi.fn() };
  const licence = { allowsAgents: vi.fn(() => true) };
  const cortex = vi.fn(async () => ({ provider: 'codex' as const }));
  const mcp = { forDecision: vi.fn(async () => ({ disable: ['external'] })) };
  const directory = new RepositoryDirectory({ fetch: vi.fn(async () => { throw Error('offline'); }) as unknown as typeof fetch });
  const preview = vi.fn((slug: string) => ({ repository: { id: slug, name: 'Kanboard', repoUrl: 'https://github.com/kanboard/kanboard', categoryId: 'projects', kind: 'application' as const }, agents: [
    { name: 'Bram', role: 'Researcher', available: true, enabled: true }, { name: 'Yara', role: 'Reviewer', available: true, enabled: true },
  ] }));
  const service = new RepositoryRecommendations({ backend: { name: 'scripted', run }, monitor, licence, cortex, mcp, directory, preview, ensureExperts, agents, engines, providers, workRoot: root }, { timeoutMs: 300 });
  services.push(service);
  return { root, result, reviews, experts, agents, blocked, providers, run, release, ensureExperts, monitor, licence, cortex, mcp, directory, preview, service };
}

describe('foundation recommendations', () => {
  it('includes a newly published foundation in both reviews and returns online provenance', async () => {
    const t = setup(), snapshot = await t.directory.bundled('en');
    const repo = { ...snapshot.repositories[0]!, slug: 'fresh-business-app', name: 'Fresh Business App', repoUrl: 'https://github.com/example/fresh-business-app', recommendedTeam: { package: { slug: 'fresh-team', version: '1.0.0' }, members: [{ name: 'Fresh expert', role: 'Business specialist' }] } };
    vi.spyOn(t.directory, 'candidates').mockResolvedValue({ ...snapshot, source: 'online', stale: false, repositories: [repo] });
    t.run.mockResolvedValue({ ...t.result, answer: JSON.stringify({ repositorySlug: repo.slug, reason: 'Fits this new business goal.', limitation: null }) });
    const answer = await t.service.recommend({ description: 'Build this business app', locale: 'en' }, 'owner');
    expect(answer).toMatchObject({ repository: { slug: repo.slug }, source: 'online', stale: false });
    expect(t.preview).toHaveBeenCalledWith(repo.slug);
    for (const [request] of t.run.mock.calls) expect(request.prompt).toContain('Fresh expert');
  });
  it('runs the real customized experts independently, then synthesizes their actual reviews', async () => {
    const t = setup();
    await t.service.recommend({ description: 'My PHP board', locale: 'hu' }, 'owner');
    expect(t.run).toHaveBeenCalledTimes(3);
    const requests = t.run.mock.calls.map(([request]) => request);
    expect(requests.slice(0, 2).map(request => request.agent.id).sort()).toEqual(['actual-bram', 'actual-yara']);
    for (const [index, expert] of t.experts.entries()) {
      const request = requests.find(request => request.agent.id === expert.id)!;
      expect(request.agent).toMatchObject({ id: expert.id, name: expert.name, role: expert.role, persona: expert.persona });
      expect(request.model).toBeTruthy();
      expect(request.prompt).toContain('ORQESTRIA_FOUNDATION_EXPERT_REVIEW_V1');
      expect(request.prompt).toContain(expert.persona.expertise!);
      expect(request.prompt.match(/"slug":/g)).toHaveLength(65);
      expect(requests[2]!.prompt).toContain(`REAL_REVIEW_${index}`);
      expect(requests[2]!.prompt).toContain(`REAL_LIMITATION_${index}`);
    }
    expect(requests[2]!.prompt).toContain('ORQESTRIA_FOUNDATION_RECOMMENDATION_V1');
    expect(requests[2]!.agent.id).toBe(cortexAgent('codex').id);
    expect(new Set(requests.map(request => request.cwd)).size).toBe(3);
    for (const request of requests) {
      expect(request).toMatchObject({ mode: 'read_only', webSearch: false, mcp: { disable: ['external'] } });
      expect(t.mcp.forDecision).toHaveBeenCalledWith(request.agent.provider, request.cwd);
      expect(existsSync(request.cwd)).toBe(false);
    }
    expect(t.release).toHaveBeenCalledTimes(3);
  });
  it('rejects a disabled canonical expert without running any model', async () => {
    const t = setup(); t.experts[1]!.active = false;
    await expect(t.service.recommend({ description: 'CRM', locale: 'en' }, 'owner')).rejects.toMatchObject({ code: 'conflict' });
    expect(t.run).not.toHaveBeenCalled();
  });
  it('does not synthesize a missing or failed specialist review', async () => {
    const t = setup(); t.reviews[1]!.ok = false;
    await expect(t.service.recommend({ description: 'CRM', locale: 'en' }, 'owner')).rejects.toMatchObject({ code: 'conflict' });
    expect(t.run.mock.calls.some(([request]) => request.agent.id === cortexAgent('codex').id)).toBe(false);
    expect(t.preview).not.toHaveBeenCalled();
  });
  it('uses only the configured fallback engine for an unavailable specialist primary', async () => {
    const t = setup(); t.blocked.add('claude-code');
    t.experts[0]!.fallbackEngines = [{ provider: 'codex', model: 'astra', effort: 'high' }];
    await t.service.recommend({ description: 'CRM', locale: 'en' }, 'owner');
    expect(t.run.mock.calls.find(([request]) => request.agent.id === 'actual-bram')![0]).toMatchObject({ agent: { provider: 'codex', name: 'Custom Bram' } });
  });
  it('runs a specialist without fallback engines on another CLI when its own cannot run', async () => {
    const t = setup(); t.blocked.add('antigravity');
    await t.service.recommend({ description: 'CRM', locale: 'en' }, 'owner');
    const expertRuns = t.run.mock.calls.filter(([request]) => t.experts.some((agent) => agent.id === request.agent.id));
    expect(expertRuns.length).toBe(t.experts.length);
    expect(expertRuns.every(([request]) => request.agent.provider !== 'antigravity')).toBe(true);
  });
  it('fails explicitly when no CLI can run a specialist', async () => {
    const t = setup(); for (const provider of ['claude-code', 'codex', 'antigravity'] as const) t.blocked.add(provider);
    await expect(t.service.recommend({ description: 'CRM', locale: 'en' }, 'owner')).rejects.toMatchObject({ code: 'conflict' });
    expect(t.run.mock.calls.some(([request]) => request.agent.id === cortexAgent('codex').id)).toBe(false);
  });
  it.each(['not json', '{"repositorySlug":"invented","reason":"Wrong","limitation":null}'])('never synthesizes an invalid expert review: %s', async answer => {
    const t = setup(); t.reviews[0]!.answer = answer;
    await expect(t.service.recommend({ description: 'CRM', locale: 'en' }, 'owner')).rejects.toMatchObject({ code: 'conflict' });
    expect(t.run.mock.calls.some(([request]) => request.agent.id === cortexAgent('codex').id)).toBe(false);
    expect(t.preview).not.toHaveBeenCalled();
  });
  it('does not run a specialist disabled while its provider slot was queued', async () => {
    const t = setup();
    t.monitor.acquire.mockImplementation(async () => { t.experts.forEach(agent => { agent.active = false; }); return t.release; });
    await expect(t.service.recommend({ description: 'CRM', locale: 'en' }, 'owner')).rejects.toMatchObject({ code: 'conflict' });
    expect(t.run).not.toHaveBeenCalled();
    expect(t.release.mock.calls.length).toBe(t.monitor.acquire.mock.calls.length);
  });
  it('runs both reviews concurrently and waits for both before synthesis', async () => {
    const t = setup();
    let releaseReviews!: () => void;
    const reviewsReady = new Promise<void>(resolve => { releaseReviews = resolve; });
    let bothStarted!: () => void;
    const started = new Promise<void>(resolve => { bothStarted = resolve; });
    t.run.mockImplementation(async request => {
      const index = t.experts.findIndex(agent => agent.id === request.agent.id);
      if (index < 0) return t.result;
      if (t.run.mock.calls.length === 2) bothStarted();
      await reviewsReady;
      return t.reviews[index]!;
    });
    const pending = t.service.recommend({ description: 'CRM', locale: 'en' }, 'owner');
    await started;
    expect(t.run).toHaveBeenCalledTimes(2);
    releaseReviews();
    await pending;
    expect(t.run).toHaveBeenCalledTimes(3);
  });
  it('cancels the other running review on failure and preserves the named failure', async () => {
    const t = setup();
    let bothStarted!: () => void;
    const started = new Promise<void>(resolve => { bothStarted = resolve; });
    t.run.mockImplementation(async request => {
      if (t.run.mock.calls.length === 2) bothStarted();
      await started;
      if (request.agent.id === 'actual-bram') return { ...t.reviews[0]!, ok: false };
      return new Promise(() => {});
    });
    await expect(t.service.recommend({ description: 'CRM', locale: 'en' }, 'owner')).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('Custom Bram') });
    expect(t.run).toHaveBeenCalledTimes(2);
    expect(t.run.mock.calls.every(([request]) => request.signal.aborted)).toBe(true);
    expect(t.release).toHaveBeenCalledTimes(2);
    expect(readdirSync(t.root)).toEqual([]);
  });
  it('retries only a configured model after an unsupported model response', async () => {
    const t = setup(); t.experts[0]!.fallbackModels = ['sonnet'];
    let first = true;
    t.run.mockImplementation(async request => {
      if (request.agent.id === 'actual-bram' && first) { first = false; return { ...t.reviews[0]!, ok: false, errorClass: 'model_unsupported' }; }
      return t.reviews[t.experts.findIndex(agent => agent.id === request.agent.id)] ?? t.result;
    });
    await t.service.recommend({ description: 'CRM', locale: 'en' }, 'owner');
    const attempts = t.run.mock.calls.filter(([request]) => request.agent.id === 'actual-bram').map(([request]) => request);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]!.model).toContain('opus'); expect(attempts[1]!.model).toContain('sonnet');
    expect(attempts[0]!.effort).toBe('high');
    expect(t.release).toHaveBeenCalledTimes(4);
  });
  it('uses all trusted candidates in an isolated read-only decision and derives the fixed team', async () => {
    const t = setup();
    const answer = await t.service.recommend({ description: 'A small PHP task board', locale: 'en' }, 'owner');
    expect(answer.repository?.slug).toBe('kanboard');
    expect(answer).toMatchObject({ source: 'bundled', stale: true, reason: 'A small PHP kanban fits this task.' });
    expect(t.ensureExperts).toHaveBeenCalledWith('owner');
    const request = t.run.mock.calls[2]![0];
    expect(request).toMatchObject({ mode: 'read_only', webSearch: false, mcp: { disable: ['external'] } });
    expect(request.cwd.startsWith(t.root)).toBe(true);
    expect(existsSync(request.cwd)).toBe(false);
    expect(request.prompt).toContain('ORQESTRIA_FOUNDATION_RECOMMENDATION_V1');
    expect(request.prompt).toContain('laravel-react');
    expect(request.prompt).toContain('kanboard');
    expect(request.prompt.match(/"slug":/g)).toHaveLength(65);
    expect(t.mcp.forDecision).toHaveBeenCalledWith('codex', request.cwd);
    expect(t.preview).toHaveBeenCalledWith('kanboard');
    expect(t.monitor.recordQuota).toHaveBeenCalled();
    expect(t.monitor.recordOutcome).toHaveBeenCalledWith('codex', expect.objectContaining({ ok: true }), 'owner');
    expect(t.release).toHaveBeenCalledTimes(3);
  });
  it.each(['https://evil.example/repo', '__proto__', 'invented-repository'])('rejects an unknown model choice %s', async slug => {
    const t = setup(); t.result.answer = JSON.stringify({ repositorySlug: slug, reason: 'Pick this', limitation: null });
    await expect(t.service.recommend({ description: 'My project', locale: 'hu' }, 'owner')).rejects.toMatchObject({ code: 'conflict' });
    expect(t.preview).not.toHaveBeenCalled();
  });
  it('returns honest no-fit without inventing a project or team', async () => {
    const t = setup(); t.result.answer = JSON.stringify({ repositorySlug: null, reason: 'None fits the requested embedded firmware.', limitation: null });
    t.reviews.forEach(review => { review.answer = t.result.answer!; });
    expect(await t.service.recommend({ description: 'Embedded firmware', locale: 'en' }, 'owner')).toMatchObject({ repository: null, preview: null, reason: 'None fits the requested embedded firmware.' });
    expect(t.preview).not.toHaveBeenCalled();
  });
  it('cannot invent a joint recommendation when both specialists found no fit', async () => {
    const t = setup();
    t.reviews.forEach(review => { review.answer = JSON.stringify({ repositorySlug: null, reason: 'No candidate fits.', limitation: null }); });
    await expect(t.service.recommend({ description: 'Embedded firmware', locale: 'en' }, 'owner')).rejects.toMatchObject({ code: 'conflict' });
    expect(t.preview).not.toHaveBeenCalled();
  });
  it('surfaces backend failure without a fabricated recommendation', async () => {
    const t = setup(); t.result.ok = false;
    await expect(t.service.recommend({ description: 'CRM', locale: 'de' }, 'owner')).rejects.toMatchObject({ code: 'conflict' });
    expect(t.preview).not.toHaveBeenCalled(); expect(t.release).toHaveBeenCalledTimes(3);
  });
  it('checks the licence before any model work and again after the provider queue', async () => {
    const t = setup(); t.licence.allowsAgents.mockReturnValue(false);
    await expect(t.service.recommend({ description: 'CRM', locale: 'en' }, 'owner')).rejects.toMatchObject({ code: 'forbidden' });
    expect(t.run).not.toHaveBeenCalled(); expect(t.cortex).not.toHaveBeenCalled();
    t.licence.allowsAgents.mockReturnValue(true);
    t.monitor.acquire.mockImplementation(async () => { t.licence.allowsAgents.mockReturnValue(false); return t.release; });
    await expect(t.service.recommend({ description: 'CRM', locale: 'en' }, 'owner')).rejects.toMatchObject({ code: 'forbidden' });
    expect(t.run).not.toHaveBeenCalled(); expect(t.release.mock.calls.length).toBe(t.monitor.acquire.mock.calls.length);
  });
  it('rejects unavailable CLIs and unsafe decision tools without running a model', async () => {
    const t = setup(); t.cortex.mockResolvedValue({ provider: null } as never);
    await expect(t.service.recommend({ description: 'CRM', locale: 'en' }, 'owner')).rejects.toMatchObject({ code: 'conflict' });
    t.cortex.mockResolvedValue({ provider: 'codex' }); t.mcp.forDecision.mockRejectedValue(Error('unsafe'));
    await expect(t.service.recommend({ description: 'CRM', locale: 'en' }, 'owner')).rejects.toMatchObject({ code: 'conflict' });
    expect(t.run).not.toHaveBeenCalled();
  });
  it('cancels active work and releases its slot without returning a guessed result', async () => {
    const t = setup(), controller = new AbortController();
    t.run.mockImplementation(async request => {
      if (t.run.mock.calls.length === 2) controller.abort();
      return new Promise(() => {});
    });
    await expect(t.service.recommend({ description: 'CRM', locale: 'en' }, 'owner', controller.signal)).rejects.toMatchObject({ code: 'conflict' });
    expect(t.run).toHaveBeenCalledTimes(2);
    expect(t.run.mock.calls.every(([request]) => request.signal.aborted)).toBe(true);
    expect(t.release).toHaveBeenCalledTimes(2);
    expect(readdirSync(t.root)).toEqual([]);
  });
  it.each(['claude-code', 'antigravity'] as const)('confines %s through the decision MCP policy too', async provider => {
    const t = setup(); t.cortex.mockResolvedValue({ provider } as never);
    await t.service.recommend({ description: 'Task board', locale: 'en' }, 'owner');
    expect(t.mcp.forDecision).toHaveBeenCalledWith(provider, t.run.mock.calls[2]![0].cwd);
  });
  it.each(['not json', '{}', '{"repositorySlug":null,"reason":"","limitation":null}', '{"repositorySlug":"kanboard","reason":"Fine","limitation":null,"repoUrl":"https://evil.example"}'])('rejects malformed or over-authoritative answers: %s', async answer => {
    const t = setup(); t.result.answer = answer;
    await expect(t.service.recommend({ description: 'Task board', locale: 'en' }, 'owner')).rejects.toMatchObject({ code: 'conflict' });
    expect(t.preview).not.toHaveBeenCalled();
  });
  it('bounds an unresponsive backend and cancels its request', async () => {
    const t = setup(); t.run.mockImplementation(() => new Promise(() => {}));
    await expect(t.service.recommend({ description: 'Task board', locale: 'en' }, 'owner')).rejects.toMatchObject({ code: 'conflict' });
    expect(t.run.mock.calls[0]![0].signal.aborted).toBe(true);
    expect(t.release).toHaveBeenCalledTimes(2);
    for (const expert of t.experts) expect(t.monitor.recordOutcome).toHaveBeenCalledWith(expert.provider, { ok: false, cancelled: true }, 'owner');
  });
  it('rejects cancellation and licence revocation during snapshot loading before expert installation', async () => {
    const t = setup(), original = t.directory.bundled.bind(t.directory), controller = new AbortController();
    vi.spyOn(t.directory, 'bundled').mockImplementationOnce(async locale => { const result = await original(locale); controller.abort(); return result; });
    await expect(t.service.recommend({ description: 'Task board', locale: 'en' }, 'owner', controller.signal)).rejects.toMatchObject({ code: 'conflict' });
    expect(t.ensureExperts).not.toHaveBeenCalled(); expect(t.run).not.toHaveBeenCalled();
    t.licence.allowsAgents.mockReturnValueOnce(true).mockReturnValue(false);
    await expect(t.service.recommend({ description: 'Task board', locale: 'en' }, 'owner')).rejects.toMatchObject({ code: 'forbidden' });
    expect(t.ensureExperts).not.toHaveBeenCalled();
  });
  it('releases a late provider slot after cancellation without invoking the backend', async () => {
    const t = setup(), controller = new AbortController();
    t.monitor.acquire.mockImplementation(async () => { controller.abort(); return t.release; });
    await expect(t.service.recommend({ description: 'Task board', locale: 'en' }, 'owner', controller.signal)).rejects.toMatchObject({ code: 'conflict' });
    expect(t.release.mock.calls.length).toBe(t.monitor.acquire.mock.calls.length); expect(t.run).not.toHaveBeenCalled();
  });
});
