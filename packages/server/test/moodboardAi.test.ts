import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Runtime } from '../src/runtime.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { MoodboardAi } from '../src/moodboard/ai.ts';
import { makeRepo, makeRoadmapRuntime, scratchDir } from './helpers.ts';

let rt: Runtime;
afterEach(async () => { rt?.moodboardAi?.stop(); await rt?.moodboardAi?.idle(); rt?.close(); });
type Overrides = Partial<ConstructorParameters<typeof MoodboardAi>[0]>;
function replaceService(overrides: Overrides = {}) {
  rt.moodboardAi.stop();
  rt.moodboardAi = new MoodboardAi({
    db: rt.db, events: rt.events, store: rt.moodboard, attachments: rt.attachments, projects: rt.projects,
    projectLead: rt.projectLead, roadmap: rt.roadmap, agents: rt.agents, backend: rt.backend, engines: rt.engines,
    providers: rt.providers, monitor: rt.monitor, mcp: rt.mcp, licence: rt.licence, discover: async () => [], ...overrides,
  });
  return rt.moodboardAi;
}
async function setup(script: ScriptFn, overrides: Overrides = {}) {
  const dir = scratchDir();
  rt = makeRoadmapRuntime(dir, {}, { backend: new ScriptedBackend({ script }) });
  const id = (await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test')).id;
  replaceService(overrides);
  return id;
}
function liked(projectId: string) {
  return rt.moodboard.addReference(projectId, { title: 'Selected grid', sourceUrl: 'https://example.com/selected', state: 'liked', requestId: 'ref-selected' }, 'user', { human: true });
}
async function until(predicate: () => boolean) {
  for (let i = 0; i < 200 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  expect(predicate()).toBe(true);
}
const searchAnswer = JSON.stringify({ candidates: [{ title: 'Real design', sourceUrl: 'https://example.com/design', reason: 'Clear grid' }] });

describe('explicit moodboard passes', () => {
  it('reads unchanged state without a call and rejects empty distillation', async () => {
    let calls = 0;
    const id = await setup(() => { calls++; return { answer: '# Design' }; });
    rt.moodboard.snapshot(id); rt.moodboard.snapshot(id);
    expect(() => rt.moodboardAi.start(id, { kind: 'distill', requestId: 'empty-design' }, 'user')).toThrow();
    expect(calls).toBe(0);
  });

  it('distills only liked references once and leaves protected pending design', async () => {
    let calls = 0, prompt = '';
    const id = await setup(req => { calls++; prompt = req.prompt; return { answer: '# Design\nUse a clear grid.' }; });
    liked(id);
    rt.moodboard.addReference(id, { title: 'Private unselected idea', sourceUrl: 'https://example.com/other', requestId: 'ref-other' }, 'user', { human: true });
    const job = rt.moodboardAi.start(id, { kind: 'distill', requestId: 'distill-selected' }, 'user');
    expect(rt.moodboardAi.start(id, { kind: 'distill', requestId: 'distill-selected' }, 'user').id).toBe(job.id);
    expect(() => rt.moodboardAi.start(id, { kind: 'search', query: 'Different request', requestId: 'distill-selected' }, 'user')).toThrow();
    await rt.moodboardAi.idle();
    expect(calls).toBe(1); expect(prompt).toContain('Selected grid'); expect(prompt).not.toContain('Private unselected idea');
    expect(rt.moodboardAi.get(id, job.id).status).toBe('completed');
    expect(rt.moodboardAi.get(id, job.id)).not.toHaveProperty('query');
    expect(rt.moodboard.snapshot(id)).toMatchObject({ design: null, proposals: [{ state: 'pending' }] });
  });

  it('asks for one usable design system that builds on the accepted design, not a summary of the references', async () => {
    let prompt = '';
    const id = await setup(req => { prompt = req.prompt; return { answer: '# Design\nUse a clear grid.' }; });
    rt.moodboard.saveDesign(id, { content: '# Look\nWarm off-white #FFFDFB, lavender surfaces.', expectedVersion: 0, requestId: 'accepted', reason: 'Chosen' }, 'user', true);
    liked(id);
    rt.moodboardAi.start(id, { kind: 'distill', requestId: 'usable-design' }, 'user');
    await rt.moodboardAi.idle();
    expect(prompt).toContain('Warm off-white #FFFDFB');
    expect(prompt).toMatch(/hex/i);
    expect(prompt).toMatch(/keep (its|the accepted design's) decisions/i);
    expect(prompt).not.toMatch(/Never invent exact fonts or colors/);
    expect(prompt).not.toMatch(/Summarize the style/);
  });

  it('discards output when selected references change during a pass', async () => {
    let finish!: (value: { answer: string }) => void;
    const id = await setup(() => new Promise(resolve => { finish = resolve; }));
    const ref = liked(id);
    const job = rt.moodboardAi.start(id, { kind: 'distill', requestId: 'stale-distill' }, 'user');
    await until(() => !!finish);
    rt.moodboard.updateReference(id, ref.id, { expectedVersion: ref.version, requestId: 'unlike-ref', state: 'candidate' }, 'user', { human: true });
    finish({ answer: '# Obsolete' }); await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id).status).toBe('stale'); expect(rt.moodboard.snapshot(id).proposals).toEqual([]);
  });

  it('hands bounded context to the next configured engine and records both attempts', async () => {
    const prompts: string[] = [];
    const id = await setup(req => {
      prompts.push(req.prompt);
      return req.agent.provider === 'claude-code'
        ? { ok: false, errorClass: 'quota_exhausted', answer: 'Observed a spacious grid.' }
        : { answer: '# Design\nUse generous spacing.', usage: { inputTokens: 50, outputTokens: 20, costUsd: 0.01 } };
    });
    const agent = rt.agents.create({ name: 'Style lead', role: 'Designer', provider: 'claude-code', fallbackEngines: [{ provider: 'codex', model: 'astra', effort: 'high' }] }, 'user');
    rt.projectLead.initialize(id, { agentId: agent.id, autonomy: 'autonomous', instructions: 'Respect accepted designs.' }, 'user');
    liked(id);
    const job = rt.moodboardAi.start(id, { kind: 'distill', requestId: 'fallback-design' }, 'user');
    await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id).status).toBe('completed');
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('Observed a spacious grid.');
    expect(prompts[1]).toContain('Selected grid');
    expect(rt.db.prepare('SELECT provider,state FROM moodboard_job_attempts WHERE job_id=? ORDER BY rowid').all(job.id)).toEqual([
      { provider: 'claude-code', state: 'failed' }, { provider: 'codex', state: 'succeeded' },
    ]);
  });

  it('does not apply a late answer after cancellation', async () => {
    let finish!: (value: { answer: string }) => void;
    const id = await setup(() => new Promise(resolve => { finish = resolve; }));
    liked(id);
    const job = rt.moodboardAi.start(id, { kind: 'distill', requestId: 'cancel-design' }, 'user');
    await until(() => !!finish);
    rt.moodboardAi.cancel(id, job.id);
    finish({ answer: '# Late answer' }); await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id).status).toBe('cancelled');
    expect(rt.moodboard.snapshot(id).proposals).toEqual([]);
  });

  it('reconciles a saved answer after restart without another model call', async () => {
    let calls = 0;
    const id = await setup(() => { calls++; return { answer: '# Durable design' }; });
    liked(id);
    const job = rt.moodboardAi.start(id, { kind: 'distill', requestId: 'resume-design' }, 'user');
    await rt.moodboardAi.idle();
    const proposal = rt.moodboardAi.get(id, job.id).proposalId;
    rt.db.prepare("UPDATE moodboard_jobs SET status='running' WHERE id=?").run(job.id);
    replaceService();
    await rt.moodboardAi.recover(); await rt.moodboardAi.idle();
    expect(calls).toBe(1);
    expect(rt.moodboardAi.get(id, job.id)).toMatchObject({ status: 'completed', proposalId: proposal });
    expect(rt.moodboard.snapshot(id).proposals).toHaveLength(1);
  });

  it('never replays a dispatched job with unknown outcome after restart', async () => {
    let calls = 0;
    const id = await setup(() => { calls++; return { ok: false, errorClass: 'unknown' }; });
    liked(id);
    const job = rt.moodboardAi.start(id, { kind: 'distill', requestId: 'unknown-design' }, 'user');
    await rt.moodboardAi.idle();
    rt.db.prepare("UPDATE moodboard_jobs SET status='running' WHERE id=?").run(job.id);
    rt.db.prepare("UPDATE moodboard_job_attempts SET state='running',finished_at=NULL,usage=NULL WHERE job_id=?").run(job.id);
    replaceService();
    await rt.moodboardAi.recover(); await rt.moodboardAi.idle();
    expect(calls).toBe(1);
    expect(rt.moodboardAi.get(id, job.id).status).toBe('failed');
    expect(rt.db.prepare('SELECT state,finished_at,usage FROM moodboard_job_attempts WHERE job_id=?').get(job.id))
      .toMatchObject({ state: 'interrupted', finished_at: expect.any(String), usage: null });
    const usage = rt.monitor.usage(1);
    expect(usage.reduce((count, day) => count + day.runs, 0)).toBe(1);
    expect(usage.reduce((count, day) => count + day.reported, 0)).toBe(0);
  });

  it('resumes provider waiting once and preserves the cumulative attempt cap', async () => {
    let calls = 0, held = true;
    const id = await setup(() => { calls++; return { answer: '# Resumed design' }; });
    vi.spyOn(rt.engines, 'blockOf').mockImplementation(() => held ? 'held' : null);
    liked(id);
    const job = rt.moodboardAi.start(id, { kind: 'distill', requestId: 'waiting-design' }, 'user');
    await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id).status).toBe('waiting'); expect(calls).toBe(0);
    rt.db.prepare('UPDATE moodboard_jobs SET attempts=6 WHERE id=?').run(job.id);
    held = false;
    await rt.moodboardAi.recover(); await rt.moodboardAi.recover(); await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id).status).toBe('failed'); expect(calls).toBe(0);
  });

  it('reports an entirely unverified search honestly instead of completed', async () => {
    const id = await setup(() => ({ answer: searchAnswer }), { preview: async sourceUrl => ({ sourceUrl, sourceVerified: false, previewStatus: 'unavailable', unavailableReason: 'unreachable' }) });
    const job = rt.moodboardAi.start(id, { kind: 'search', query: 'Calm grids', requestId: 'no-results' }, 'user');
    await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id).status).toBe('failed');
    expect(rt.moodboard.snapshot(id).references).toEqual([]);
  });

  it('rechecks accepted design after awaiting a remote preview', async () => {
    let finish!: () => void;
    const id = await setup(() => ({ answer: searchAnswer }), { preview: sourceUrl => new Promise(resolve => {
      finish = () => resolve({ sourceUrl, sourceVerified: true, title: 'Real source', previewStatus: 'unavailable', unavailableReason: 'unsupported' });
    }) });
    const job = rt.moodboardAi.start(id, { kind: 'search', query: 'Calm grids', requestId: 'stale-search' }, 'user');
    await until(() => !!finish);
    rt.moodboard.saveDesign(id, { content: '# A different direction', expectedVersion: 0, requestId: 'human-design', reason: 'New direction' }, 'user', true);
    finish(); await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id).status).toBe('stale');
    expect(rt.moodboard.snapshot(id).references).toEqual([]);
  });

  it('bounds time spent preparing provider access before any model dispatch', async () => {
    let finish!: (value: {}) => void;
    let calls = 0;
    const id = await setup(() => { calls++; return { answer: '# Design' }; }, { timeoutMs: 15, mcp: { forDecision: () => new Promise(resolve => { finish = resolve; }) } });
    liked(id);
    const job = rt.moodboardAi.start(id, { kind: 'distill', requestId: 'timeout-prepare' }, 'user');
    await until(() => !!finish);
    try {
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(rt.moodboardAi.get(id, job.id).status).toBe('failed');
      expect(calls).toBe(0);
    } finally { finish({}); await rt.moodboardAi.idle(); }
  });

  it('reconciles imported search references and images without repeating downloads after restart', async () => {
    let calls = 0, previews = 0;
    const preview: NonNullable<Overrides['preview']> = async sourceUrl => {
      previews++;
      return { sourceUrl, sourceVerified: true, previewStatus: 'available', image: { name: 'reference.png', mime: 'image/png', bytes: Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex') } };
    };
    const id = await setup(() => { calls++; return { answer: searchAnswer }; }, { preview });
    const job = rt.moodboardAi.start(id, { kind: 'search', query: 'Grid inspiration', requestId: 'resume-search' }, 'user');
    await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id).status).toBe('completed');
    const original = rt.moodboard.snapshot(id).references[0];
    rt.db.prepare("UPDATE moodboard_jobs SET status='running' WHERE id=?").run(job.id);
    replaceService({ preview });
    await rt.moodboardAi.recover(); await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id).status).toBe('completed');
    expect(rt.moodboard.snapshot(id).references).toEqual([original]);
    expect(calls).toBe(1); expect(previews).toBe(1);
    expect(rt.db.prepare('SELECT count(*) AS count FROM attachments WHERE project_id=?').get(id)).toMatchObject({ count: 1 });
  });

  it('checks the existing licence before dispatching any paid call', async () => {
    let calls = 0;
    const id = await setup(() => { calls++; return { answer: '# Design' }; }, { licence: { allowsAgents: () => false } });
    liked(id);
    const job = rt.moodboardAi.start(id, { kind: 'distill', requestId: 'unlicensed' }, 'user');
    await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id).status).toBe('failed');
    expect(calls).toBe(0);
    expect(rt.db.prepare('SELECT count(*) AS count FROM moodboard_job_attempts WHERE job_id=?').get(job.id)).toMatchObject({ count: 0 });
  });


  it('cancels a queued request when its agent is disabled during provider preparation', async () => {
    let prepared!: (value: {}) => void, calls = 0;
    const id = await setup(() => { calls++; return { answer: '# Should not run' }; }, {
      mcp: { forDecision: () => new Promise(resolve => { prepared = resolve; }) },
    });
    const agent = rt.agents.create({ name: 'Queued designer', role: 'Designer', provider: 'claude-code' }, 'user');
    rt.projectLead.initialize(id, { agentId: agent.id, autonomy: 'autonomous', instructions: '' }, 'user');
    liked(id);
    const job = rt.moodboardAi.start(id, { kind: 'distill', requestId: 'disable-queued' }, 'user');
    await until(() => !!prepared);
    rt.agents.deactivateInProject(id, agent.id, 'user');
    prepared({}); await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id).status).toBe('cancelled');
    expect(calls).toBe(0);
    expect(rt.moodboard.snapshot(id).proposals).toEqual([]);
  });

  it('cancels a request when the project is archived while awaiting a provider slot', async () => {
    let releaseSlot!: (release: () => void) => void, calls = 0;
    const id = await setup(() => { calls++; return { answer: '# Should not run' }; });
    vi.spyOn(rt.monitor, 'acquire').mockImplementationOnce(() => new Promise(resolve => { releaseSlot = resolve; }));
    liked(id);
    const job = rt.moodboardAi.start(id, { kind: 'distill', requestId: 'archive-queued' }, 'user');
    await until(() => !!releaseSlot);
    rt.projects.archive(id, 'user');
    releaseSlot(() => {}); await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id).status).toBe('cancelled');
    expect(calls).toBe(0);
    rt.db.prepare("UPDATE projects SET status='active' WHERE id=?").run(id);
    expect(() => rt.moodboardAi.start(id, { kind: 'distill', requestId: 'new-after-restore' }, 'user')).not.toThrow();
    await rt.moodboardAi.idle();
  });

  it.each(['archive', 'disable', 'replace'] as const)('rejects late output and releases the active job after %s during the backend call', async action => {
    let finish!: (value: { answer: string }) => void, calls = 0;
    const id = await setup(() => { calls++; return new Promise(resolve => { finish = resolve; }); });
    const agent = rt.agents.create({ name: 'Original designer', role: 'Designer', provider: 'claude-code' }, 'user');
    rt.projectLead.initialize(id, { agentId: agent.id, autonomy: 'autonomous', instructions: '' }, 'user');
    liked(id);
    const job = rt.moodboardAi.start(id, { kind: 'distill', requestId: `authority-${action}` }, 'user');
    await until(() => !!finish);
    if (action === 'archive') rt.projects.archive(id, 'user');
    else if (action === 'disable') rt.agents.update(agent.id, { active: false }, 'user');
    else {
      const replacement = rt.agents.create({ name: 'Replacement designer', role: 'Designer', provider: 'codex' }, 'user');
      rt.projectLead.update(id, { agentId: replacement.id, autonomy: 'autonomous', instructions: '', expectedRevision: 1 }, 'user');
    }
    finish({ answer: '# Late obsolete output' }); await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id)).toMatchObject({ status: 'cancelled', error: expect.any(String) });
    expect(rt.moodboard.snapshot(id).proposals).toEqual([]);
    expect(rt.db.prepare("SELECT count(*) AS count FROM moodboard_jobs WHERE project_id=? AND status IN ('running','waiting')").get(id)).toMatchObject({ count: 0 });
    expect(calls).toBe(1);
  });

  it('discards a late remote preview after the project was archived', async () => {
    let finish!: () => void;
    const id = await setup(() => ({ answer: searchAnswer }), { preview: sourceUrl => new Promise(resolve => {
      finish = () => resolve({ sourceUrl, sourceVerified: true, previewStatus: 'unavailable', unavailableReason: 'unsupported' });
    }) });
    const job = rt.moodboardAi.start(id, { kind: 'search', query: 'Grid inspiration', requestId: 'archive-preview' }, 'user');
    await until(() => !!finish);
    rt.projects.archive(id, 'user');
    finish(); await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id).status).toBe('cancelled');
    expect(rt.moodboard.snapshot(id).references).toEqual([]);
  });

  it('cancels provider-waiting work on archival without waiting for a provider release', async () => {
    const id = await setup(() => ({ answer: '# Must not run' }));
    vi.spyOn(rt.engines, 'blockOf').mockReturnValue('held');
    liked(id);
    const job = rt.moodboardAi.start(id, { kind: 'distill', requestId: 'archive-provider-wait' }, 'user');
    await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id).status).toBe('waiting');
    rt.projects.archive(id, 'user');
    expect(rt.moodboardAi.get(id, job.id).status).toBe('cancelled');
  });


  it('rejects a verified page without a usable image instead of calling it visual inspiration', async () => {
    const id = await setup(() => ({ answer: searchAnswer }), { preview: async sourceUrl => ({ sourceUrl, sourceVerified: true, title: 'Verified page', previewStatus: 'unavailable', unavailableReason: 'blocked' }) });
    const job = rt.moodboardAi.start(id, { kind: 'search', query: 'Public design', requestId: 'link-only-reference' }, 'user');
    await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id)).toMatchObject({ status: 'failed', requestedCount: 6, resultCount: 0 });
    expect(rt.moodboard.snapshot(id).references).toEqual([]);
  });

  it('fills the requested count from bounded visual candidates, skipping listings and duplicate sources and images', async () => {
    const candidates = [
      { title: 'Gallery', sourceUrl: 'https://dribbble.com/tags/crm' },
      { title: 'App collection', sourceUrl: 'https://nicelydone.club/apps/attio' },
      { title: 'Previous source', sourceUrl: 'https://example.com/old' },
      { title: 'Previous image', sourceUrl: 'https://example.com/same-old-image' },
      ...Array.from({ length: 6 }, (_, i) => ({ title: `UI ${i}`, sourceUrl: `https://example.com/ui-${i}` })),
      { title: 'Duplicate source', sourceUrl: 'https://example.com/ui-0#detail' },
    ].map(candidate => ({ ...candidate, reason: 'Useful layout' }));
    let calls = 0, prompt = '';
    const bytes = (key: string) => Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex'), Buffer.from(key)]);
    const preview = vi.fn<NonNullable<Overrides['preview']>>(async sourceUrl => ({
      sourceUrl, sourceVerified: true, previewStatus: 'available', image: { name: 'screen.png', mime: 'image/png', bytes: bytes(sourceUrl.endsWith('same-old-image') ? 'old' : sourceUrl) },
    }));
    const id = await setup(req => { calls++; prompt = req.prompt; return { answer: JSON.stringify({ candidates }) }; }, { preview });
    const attachment = await rt.attachments.upload(id, { name: 'old.png', mime: 'image/png', bytes: bytes('old') }, 'user');
    rt.moodboard.addReference(id, { title: 'Existing', sourceUrl: 'https://example.com/old', attachmentId: attachment.id, requestId: 'old-ref' }, 'user', { human: true });
    const job = rt.moodboardAi.start(id, { kind: 'search', count: 4, query: 'CRM dashboard', requestId: 'four-images' }, 'user');
    await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id)).toMatchObject({ status: 'completed', requestedCount: 4, resultCount: 4 });
    expect(rt.moodboard.snapshot(id).references).toHaveLength(5);
    expect(preview.mock.calls.map(([url]) => url)).toEqual(['https://example.com/same-old-image', ...Array.from({ length: 4 }, (_, i) => `https://example.com/ui-${i}`)]);
    expect(calls).toBe(1); expect(prompt).toContain('4 distinct'); expect(prompt).toContain('UI/UX');
    expect(prompt).toContain('existingSources'); expect(prompt).toContain('https://example.com/old');
    expect(() => rt.moodboardAi.start(id, { kind: 'search', count: 8, query: 'CRM dashboard', requestId: 'four-images' }, 'user')).toThrow();
    rt.db.prepare("UPDATE moodboard_jobs SET status='running' WHERE id=?").run(job.id);
    replaceService({ preview });
    await rt.moodboardAi.recover(); await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id)).toMatchObject({ status: 'completed', requestedCount: 4, resultCount: 4 });
    expect(calls).toBe(1); expect(preview).toHaveBeenCalledTimes(5);
  });

  it('treats an empty or malformed imageUrl as missing instead of failing the whole search', async () => {
    const candidates = [
      { title: 'No image field value', sourceUrl: 'https://example.com/a', imageUrl: '', reason: 'Layout' },
      { title: 'Broken image url', sourceUrl: 'https://example.com/b', imageUrl: 'not a url', reason: 'Layout' },
      { title: 'Fine', sourceUrl: 'https://example.com/c', imageUrl: 'https://example.com/c.png', reason: 'Layout' },
    ];
    const preview: NonNullable<Overrides['preview']> = async sourceUrl => ({
      sourceUrl, sourceVerified: true, previewStatus: 'available',
      image: { name: 'screen.png', mime: 'image/png', bytes: Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex'), Buffer.from(sourceUrl)]) },
    });
    const id = await setup(() => ({ answer: JSON.stringify({ candidates }) }), { preview });
    const job = rt.moodboardAi.start(id, { kind: 'search', count: 4, query: 'CRM', requestId: 'empty-image-url' }, 'user');
    await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id)).toMatchObject({ status: 'completed', resultCount: 3 });
  });

  it('exposes persisted search inputs and honest image counts after service replacement without a model call', async () => {
    const preview: NonNullable<Overrides['preview']> = async sourceUrl => ({ sourceUrl, sourceVerified: true, previewStatus: 'available', image: { name: 'screen.png', mime: 'image/png', bytes: Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex') } });
    let calls = 0;
    const id = await setup(() => { calls++; return { answer: searchAnswer }; }, { preview });
    const job = rt.moodboardAi.start(id, { kind: 'search', count: 8, query: '  CRM dashboard  ', requestId: 'partial-images' }, 'user');
    await rt.moodboardAi.idle();
    expect(job).toMatchObject({ query: 'CRM dashboard', requestedCount: 8 });
    replaceService({ preview });
    expect(rt.moodboardAi.get(id, job.id)).toMatchObject({ status: 'completed', query: 'CRM dashboard', requestedCount: 8, resultCount: 1 });
    expect(rt.moodboardAi.list(id)[0]).toMatchObject({ query: 'CRM dashboard', requestedCount: 8, resultCount: 1 });
    expect(calls).toBe(1);
  });

  it('resolves topical library pages into concrete screens once, saving the bounded selection before importing', async () => {
    const collection = 'https://nicelydone.club/examples/tags/crm-dashboard';
    const screens = Array.from({ length: 20 }, (_, i) => `https://nicelydone.club/examples/screens/7363f5dc-6327-48aa-a512-${String(i).padStart(12, '0')}`);
    const discover = vi.fn(async () => screens);
    let calls = 0;
    const preview = vi.fn<NonNullable<Overrides['preview']>>(async sourceUrl => ({ sourceUrl, sourceVerified: true, title: 'Concrete CRM screen', previewStatus: 'available', image: { name: 'screen.png', mime: 'image/png', bytes: Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex'), Buffer.from(sourceUrl)]) } }));
    const id = await setup(() => { calls++; return { answer: JSON.stringify({ candidates: [{ title: 'CRM collection', sourceUrl: collection, reason: 'CRM layouts' }, { title: 'Ranked concrete screen', sourceUrl: 'https://example.com/explicit-screen', reason: 'Distinct layout' }] }) }; }, { discover, preview });
    const job = rt.moodboardAi.start(id, { kind: 'search', count: 8, query: 'CRM', requestId: 'library-discovery' }, 'user');
    await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id)).toMatchObject({ status: 'completed', requestedCount: 8, resultCount: 8 });
    expect(calls).toBe(1); expect(discover).toHaveBeenCalledOnce(); expect(preview).toHaveBeenCalledTimes(8);
    expect(preview.mock.calls[0]?.[0]).toBe('https://example.com/explicit-screen');
    const saved = rt.db.prepare('SELECT answer FROM moodboard_jobs WHERE id=?').get(job.id) as { answer: string };
    expect(JSON.parse(saved.answer).candidates).toHaveLength(16);
    expect(rt.moodboard.snapshot(id).references.every(reference => reference.title === 'Concrete CRM screen' && reference.attachmentId && reference.sourceUrl !== collection)).toBe(true);
    rt.db.prepare("UPDATE moodboard_jobs SET status='running' WHERE id=?").run(job.id);
    replaceService({ discover, preview });
    await rt.moodboardAi.recover(); await rt.moodboardAi.idle();
    expect(rt.moodboardAi.get(id, job.id)).toMatchObject({ status: 'completed', resultCount: 8 });
    expect(calls).toBe(1); expect(discover).toHaveBeenCalledOnce(); expect(preview).toHaveBeenCalledTimes(8);
  });

  it.each([3, 9, 4.5])('rejects unsupported search count %s before a model call', async count => {
    let calls = 0;
    const id = await setup(() => { calls++; return { answer: searchAnswer }; });
    expect(() => rt.moodboardAi.start(id, { kind: 'search', count, query: 'CRM', requestId: 'invalid-count' }, 'user')).toThrow();
    expect(calls).toBe(0);
  });

  it('rejects count on style distillation before dispatch', async () => {
    let calls = 0;
    const id = await setup(() => { calls++; return { answer: '# Design' }; });
    liked(id);
    expect(() => rt.moodboardAi.start(id, { kind: 'distill', count: 4, requestId: 'invalid-distill-count' }, 'user')).toThrow();
    expect(calls).toBe(0);
  });


  it('grounds inspiration in the actual Roadmap goal with bounded context', async () => {
    let prompt = '';
    const id = await setup(req => { prompt = req.prompt; return { answer: '# Design' }; });
    liked(id);
    rt.roadmap.updatePlan(id, { goal: 'Accessible booking for small clinics.', expectedVersion: 0 }, 'user');
    rt.moodboardAi.start(id, { kind: 'distill', requestId: 'roadmap-goal' }, 'user');
    await rt.moodboardAi.idle();
    expect(prompt).toContain('Accessible booking for small clinics.');
  });

});

describe('links a person adds', () => {
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+c6WQAAAAASUVORK5CYII=', 'base64');
  it('stores the image a link points to so the card shows it', async () => {
    const preview = vi.fn(async (sourceUrl: string) => ({ sourceUrl, sourceVerified: true, previewStatus: 'available' as const, image: { bytes: PNG, name: 'shot.png', mime: 'image/png' } }));
    const id = await setup(() => ({ answer: '' }), { preview });
    const reference = await rt.moodboardAi.addLink(id, { title: 'UI', sourceUrl: 'https://cdn.example.com/shot.png', requestId: 'link-1' }, 'user');
    expect(preview).toHaveBeenCalledWith('https://cdn.example.com/shot.png', expect.anything());
    expect(reference).toMatchObject({ title: 'UI', sourceUrl: 'https://cdn.example.com/shot.png', attachmentId: expect.any(String) });
    expect((await rt.attachments.content(reference.attachmentId!)).bytes).toEqual(PNG);
  });

  it('keeps a link-only card when no image can be fetched', async () => {
    const id = await setup(() => ({ answer: '' }), { preview: async sourceUrl => ({ sourceUrl, sourceVerified: false, previewStatus: 'unavailable', unavailableReason: 'unreachable' }) });
    expect(await rt.moodboardAi.addLink(id, { title: 'Page', sourceUrl: 'https://example.com/page', requestId: 'link-2' }, 'user'))
      .toMatchObject({ sourceUrl: 'https://example.com/page', attachmentId: null });
  });
});
