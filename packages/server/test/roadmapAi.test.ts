import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { DomainError } from '../src/errors.ts';
import { createHttpServer } from '../src/http.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { parseCompose } from '../src/roadmap/aiPrompts.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;

afterEach(async () => {
  await rt?.roadmapAi.idle();
  rt?.close();
  if (dir) cleanup(dir);
});

async function setup(script: ScriptFn) {
  dir = scratchDir();
  rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script }) });
  const projectId = (await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Ügyfélkezelő' }, 't')).id;
  return projectId;
}

function codeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof DomainError ? error.code : 'other';
  }
}

/** A conversation with one message of the person, as the Hub keeps them. */
function conversation(projectId: string, text: string): { conversationId: string; messageId: string } {
  const at = '2026-10-25T00:00:00.000Z';
  const conversationId = `c-${Math.random().toString(36).slice(2)}`;
  const messageId = `m-${Math.random().toString(36).slice(2)}`;
  rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(conversationId, projectId, 'Ügyfelek', 'user', at, at);
  rt.db.prepare("INSERT INTO chat_messages (id, conversation_id, role, author, content, status, created_at) VALUES (?, ?, 'user', 'user', ?, 'done', ?)").run(messageId, conversationId, text, at);
  return { conversationId, messageId };
}

const answerFor = (payload: unknown): ScriptFn => () => ({ answer: `Here is the plan.\n\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`` });

describe('composing the plan', () => {
  it('composes a pending proposal with origins and committed by origin', async () => {
    let prompt = '';
    let payload: unknown = null;
    const projectId = await setup((req) => {
      prompt = req.prompt;
      return answerFor(payload)(req);
    });
    const { conversationId, messageId } = conversation(projectId, 'Kellene egy ügyféladatlap jegyzetekkel.');
    const work = rt.workItems.create({ projectId, type: 'task', title: 'Ügyféllista oldal' }, 't');
    payload = {
      goal: 'Ügyfélnyilvántartó kis irodáknak.', audience: 'Kis irodák', releaseGoal: 'Ügyfelek és jegyzetek', questions: ['Kell naptár?'],
      items: [
        { key: 'k1', parentKey: null, title: 'Ügyfelek', kind: 'group', origin: 'asked', sources: [] },
        { key: 'k2', parentKey: 'k1', title: 'Ügyféladatlap', kind: 'page', route: '/clients/:id', origin: 'asked', sources: [{ conversationId, messageId }], criteria: ['A jegyzet megmarad'] },
        { key: 'k3', parentKey: 'k1', title: 'Ügyféllista', kind: 'page', origin: 'built', sources: [{ workItemId: work.id }, { path: 'src/clients/list.ts' }], workItemIds: [work.id] },
        { key: 'k4', parentKey: null, title: 'Sötét mód', origin: 'suggested', sources: [{ path: 'src/theme.ts' }] },
      ],
    };
    const started = rt.roadmapAi.compose(projectId, {}, 'gabor');
    expect(started.status).toBe('running');
    await rt.roadmapAi.idle();
    const done = rt.roadmapAi.proposal(projectId, started.id);
    expect(done.status).toBe('pending');
    expect(prompt).toContain('Kellene egy ügyféladatlap jegyzetekkel.');
    expect(prompt).toContain('Ügyféllista oldal');
    const p = done.payload as { goal: string; questions: string[]; items: Array<{ key: string; committed: boolean; origin: string; sources: unknown[] }> };
    expect(p.goal).toBe('Ügyfélnyilvántartó kis irodáknak.');
    expect(p.questions).toEqual(['Kell naptár?']);
    expect(p.items.map((i) => [i.key, i.origin, i.committed])).toEqual([['k1', 'asked', true], ['k2', 'asked', true], ['k3', 'built', true], ['k4', 'suggested', false]]);
    expect(p.items[1]!.sources).toEqual([{ kind: 'conversation', conversationId, messageId }]);
  });

  it('runs one pass at a time', async () => {
    const projectId = await setup(async () => {
      await new Promise((r) => setTimeout(r, 50));
      return { answer: '{"items": []}' };
    });
    const first = rt.roadmapAi.compose(projectId, {}, 't');
    const second = rt.roadmapAi.compose(projectId, {}, 't');
    expect(second.id).toBe(first.id);
  });

  it('applies the chosen items with edits, criteria, links and sources in one go; plan texts only when empty', async () => {
    let payload: unknown = null;
    const projectId = await setup((req) => answerFor(payload)(req));
    const { conversationId, messageId } = conversation(projectId, 'Ügyféladatlap kell.');
    const work = rt.workItems.create({ projectId, type: 'task', title: 'Lista' }, 't');
    payload = {
      goal: 'AI cél', audience: 'AI közönség', releaseGoal: 'AI első változat', questions: [],
      items: [
        { key: 'k1', parentKey: null, title: 'Ügyfelek', kind: 'group', origin: 'asked', sources: [] },
        { key: 'k2', parentKey: 'k1', title: 'Ügyféladatlap', origin: 'asked', sources: [{ conversationId, messageId }], criteria: ['A jegyzet megmarad', 'Az elérhetőség menthető'] },
        { key: 'k3', parentKey: 'k1', title: 'Ügyféllista', origin: 'built', sources: [{ workItemId: work.id }], workItemIds: [work.id] },
        { key: 'k4', parentKey: null, title: 'Sötét mód', origin: 'suggested', sources: [{ path: 'src/theme.ts' }] },
      ],
    };
    rt.roadmap.updatePlan(projectId, { goal: 'Saját cél', expectedVersion: 0 }, 't');
    const started = rt.roadmapAi.compose(projectId, {}, 't');
    await rt.roadmapAi.idle();
    const result = rt.roadmap.applyCompose(projectId, started.id, { selection: ['k1', 'k2', 'k3'], edits: { k2: { title: 'Ügyfél adatlapja' }, k3: { committed: false } }, keepPlanTexts: true }, 'gabor');
    expect(result.created).toHaveLength(3);
    const items = rt.roadmap.items(projectId);
    expect(items.map((i) => [i.title, i.committed, i.origin])).toEqual([['Ügyfelek', true, 'compose'], ['Ügyfél adatlapja', true, 'compose'], ['Ügyféllista', false, 'compose']]);
    expect(items[1]!.sources).toEqual([{ kind: 'conversation', conversationId, messageId }]);
    expect(rt.roadmap.criteria(projectId).map((c) => c.text)).toEqual(['A jegyzet megmarad', 'Az elérhetőség menthető']);
    expect(rt.roadmap.links(projectId).map((l) => [l.itemId, l.workItemId])).toEqual([[items[2]!.id, work.id]]);
    expect(rt.roadmap.plan(projectId)).toEqual(expect.objectContaining({ goal: 'Saját cél', audience: 'AI közönség', releaseGoal: 'AI első változat' }));
    expect(rt.roadmapAi.proposal(projectId, started.id).status).toBe('applied');
  });

  it('refuses a stale proposal and writes nothing', async () => {
    const projectId = await setup(answerFor({ items: [{ key: 'k1', parentKey: null, title: 'Új rész', origin: 'suggested', sources: [{ path: 'a.ts' }] }] }));
    const started = rt.roadmapAi.compose(projectId, {}, 't');
    await rt.roadmapAi.idle();
    rt.roadmap.createItem({ projectId, parentId: null, title: 'Közben felvett rész' }, 't');
    try {
      rt.roadmap.applyCompose(projectId, started.id, { selection: ['k1'], edits: {}, keepPlanTexts: false }, 't');
      expect.unreachable();
    } catch (error) {
      expect((error as DomainError).code).toBe('conflict');
      expect((error as DomainError).details).toEqual(expect.objectContaining({ stale: true }));
    }
    expect(rt.roadmap.items(projectId).map((i) => i.title)).toEqual(['Közben felvett rész']);
    expect(rt.roadmapAi.proposal(projectId, started.id).status).toBe('stale');
  });

  it('fails with a reason when the answer is not usable, and writes nothing', async () => {
    const projectId = await setup(() => ({ answer: 'Sorry, I could not do it.' }));
    const started = rt.roadmapAi.compose(projectId, {}, 't');
    await rt.roadmapAi.idle();
    const failed = rt.roadmapAi.proposal(projectId, started.id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toEqual(expect.objectContaining({ code: 'invalid' }));
    expect(rt.roadmap.items(projectId)).toEqual([]);
  });

  it('a dismissed proposal cannot be applied', async () => {
    const projectId = await setup(answerFor({ items: [] }));
    const started = rt.roadmapAi.compose(projectId, {}, 't');
    await rt.roadmapAi.idle();
    rt.roadmapAi.dismiss(projectId, started.id, 't');
    expect(codeOf(() => rt.roadmap.applyCompose(projectId, started.id, { selection: [], edits: {}, keepPlanTexts: false }, 't'))).toBe('conflict');
  });
});

describe('parseCompose', () => {
  const ctx = { workItemIds: new Set(['w1']), conversationIds: new Set(['c1']), messageIds: new Map([['m1', 'c1']]), itemDepths: new Map([['live1', 3]]) };
  const parse = (items: unknown[]) => parseCompose(JSON.stringify({ goal: 'g', items }), ctx);

  it('rejects a broken answer: not JSON, a cycle, too deep', () => {
    expect(parseCompose('no json here', ctx)).toEqual({ error: expect.stringContaining('JSON') });
    expect(parse([
      { key: 'a', parentKey: 'b', title: 'A', sources: [{ path: 'x' }] },
      { key: 'b', parentKey: 'a', title: 'B', sources: [{ path: 'y' }] },
    ])).toEqual({ error: expect.stringContaining('cycle') });
    expect(parse([
      { key: 'a', parentId: 'live1', title: 'A', sources: [{ path: 'x' }] },
      { key: 'b', parentKey: 'a', title: 'B', sources: [{ path: 'y' }] },
    ])).toEqual({ error: expect.stringContaining('deep') });
  });

  it("drops unknown work items and another project's conversations, then the leaves left without a source", () => {
    const result = parse([
      { key: 'g', title: 'Group', sources: [] },
      { key: 'a', parentKey: 'g', title: 'Kept', sources: [{ conversationId: 'c1', messageId: 'm1' }], workItemIds: ['w1', 'wX'] },
      { key: 'b', parentKey: 'g', title: 'Dropped', sources: [{ conversationId: 'cX' }, { workItemId: 'wX' }] },
      { key: 'e', title: 'Empty group', kind: 'group', sources: [] },
    ]);
    expect('error' in result).toBe(false);
    const items = (result as { items: Array<{ key: string; workItemIds: string[] }> }).items;
    expect(items.map((i) => i.key)).toEqual(['g', 'a']);
    expect(items[1]!.workItemIds).toEqual(['w1']);
  });

  it('keeps one title per parent and caps the fields', () => {
    const result = parse([
      { key: 'a', title: 'Ügyfelek', sources: [{ path: 'x' }] },
      { key: 'b', title: 'ügyfelek ', sources: [{ path: 'y' }] },
      { key: 'c', title: 'x'.repeat(300), sources: [{ path: 'z' }], criteria: ['  ', 'jó feltétel'] },
    ]) as { items: Array<{ key: string; title: string; criteria: string[] }> };
    expect(result.items.map((i) => i.key)).toEqual(['a', 'c']);
    expect(result.items[1]!.title.length).toBe(200);
    expect(result.items[1]!.criteria).toEqual(['jó feltétel']);
  });
});

describe('elaborating a part', () => {
  it('elaborates a part into description, children and criteria and applies them under it', async () => {
    let payload: unknown = null;
    const projectId = await setup((req) => answerFor(payload)(req));
    const part = rt.roadmap.createItem({ projectId, parentId: null, title: 'Ügyféladatlap', committed: true, kind: 'page' }, 't');
    payload = { description: 'Egy ügyfél minden adata egy helyen.', criteria: ['Az elérhetőség menthető'], children: [{ key: 'c1', title: 'Elérhetőségek', criteria: ['A telefonszám menthető'] }, { key: 'c2', title: 'Jegyzetek' }], similarItemId: null };
    const started = rt.roadmapAi.elaborate(projectId, part.id, 't');
    await rt.roadmapAi.idle();
    expect(rt.roadmapAi.proposal(projectId, started.id).status).toBe('pending');
    rt.roadmap.applyElaborate(projectId, started.id, { selection: ['c1'], edits: {}, description: true, criteria: true, target: 'item' }, 't');
    const items = rt.roadmap.items(projectId);
    expect(items.map((i) => [i.title, i.parentId])).toEqual([['Ügyféladatlap', null], ['Elérhetőségek', part.id]]);
    expect(items[0]!.description).toBe('Egy ügyfél minden adata egy helyen.');
    expect(rt.roadmap.criteria(projectId).map((c) => [c.itemId, c.text])).toEqual([[part.id, 'Az elérhetőség menthető'], [items[1]!.id, 'A telefonszám menthető']]);
  });

  it('an elaboration naming a similar part offers to put the children there instead of a copy', async () => {
    let payload: unknown = null;
    const projectId = await setup((req) => answerFor(payload)(req));
    const existing = rt.roadmap.createItem({ projectId, parentId: null, title: 'Ügyfél jegyzetek', committed: true }, 't');
    const part = rt.roadmap.createItem({ projectId, parentId: null, title: 'Jegyzetek', committed: false }, 't');
    payload = { description: '', criteria: [], children: [{ key: 'c1', title: 'Formázás' }], similarItemId: existing.id };
    const started = rt.roadmapAi.elaborate(projectId, part.id, 't');
    await rt.roadmapAi.idle();
    expect((rt.roadmapAi.proposal(projectId, started.id).payload as { similarItemId: string }).similarItemId).toBe(existing.id);
    rt.roadmap.applyElaborate(projectId, started.id, { selection: ['c1'], edits: {}, description: false, criteria: false, target: 'similar' }, 't');
    expect(rt.roadmap.items(projectId).find((i) => i.title === 'Formázás')!.parentId).toBe(existing.id);
  });
});

describe('AI routes', () => {
  it('composes, shows, applies and refuses a stale apply over the API; the snapshot lists open passes', async () => {
    const projectId = await setup(answerFor({ goal: 'Cél', items: [{ key: 'k1', parentKey: null, title: 'Ügyfelek', origin: 'suggested', sources: [{ path: 'src/a.ts' }] }] }));
    const token = loadOrCreateToken(rt.config.tokenPath);
    const server = createHttpServer(rt, { token, allowedOrigins: [] });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/${projectId}/roadmap`;
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${url}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: res.status, body: await res.json() as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
    };
    try {
      const started = await call('POST', '/compose', { answers: ['Nem kell naptár.'] });
      expect(started.status).toBe(202);
      expect(started.body.status).toBe('running');
      await rt.roadmapAi.idle();
      expect((await call('GET', '')).body.ai.map((p: { id: string; status: string }) => [p.id, p.status])).toEqual([[started.body.id, 'pending']]);
      const shown = await call('GET', `/ai/${started.body.id}`);
      expect(shown.body.payload.items[0].title).toBe('Ügyfelek');
      const applied = await call('POST', `/ai/${started.body.id}/apply`, { selection: ['k1'], edits: { k1: { committed: true } }, keepPlanTexts: true });
      expect(applied.status).toBe(200);
      expect(applied.body.created).toHaveLength(1);
      expect((await call('GET', '')).body.ai).toEqual([]);

      const again = await call('POST', '/compose', {});
      await rt.roadmapAi.idle();
      await call('POST', '/items', { parentId: null, title: 'Közben' });
      const stale = await call('POST', `/ai/${again.body.id}/apply`, { selection: ['k1'], edits: {}, keepPlanTexts: false });
      expect(stale.status).toBe(409);
      expect(stale.body.error.details).toEqual(expect.objectContaining({ stale: true }));

      const part = (await call('GET', '')).body.items[0];
      const elaborating = await call('POST', `/items/${part.id}/elaborate`);
      expect(elaborating.status).toBe(202);
      await rt.roadmapAi.idle();
      expect((await call('POST', `/ai/${elaborating.body.id}/dismiss`)).status).toBe(200);
      expect((await call('GET', `/ai/${elaborating.body.id}`)).body.status).toBe('dismissed');
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('the scripted demo', () => {
  it('composes a plan from the work items and works a part out, without a model', async () => {
    dir = scratchDir();
    rt = makeRuntime(dir);
    const projectId = (await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Demo' }, 't')).id;
    const work = rt.workItems.create({ projectId, type: 'task', title: 'Client list page' }, 't');
    const composed = rt.roadmapAi.compose(projectId, {}, 't');
    await rt.roadmapAi.idle();
    const payload = rt.roadmapAi.proposal(projectId, composed.id).payload as { items: Array<{ key: string; workItemIds: string[] }> };
    expect(payload.items.find((i) => i.workItemIds.includes(work.id))).toBeDefined();
    rt.roadmap.applyCompose(projectId, composed.id, { selection: payload.items.map((i) => i.key), edits: {}, keepPlanTexts: true }, 't');
    const part = rt.roadmap.items(projectId).find((i) => i.title === 'Client list page')!;
    const worked = rt.roadmapAi.elaborate(projectId, part.id, 't');
    await rt.roadmapAi.idle();
    expect(rt.roadmapAi.proposal(projectId, worked.id).status).toBe('pending');
  });
});
