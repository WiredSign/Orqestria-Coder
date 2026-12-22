/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted field by field */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import { BRIEF_KEY } from '../src/knowledge.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
let projectId: string;
let server: Server;
let base: string;
let token: string;

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  projectId = (await rt.projects.register({ repoPath: await makeRepo(dir) }, 't')).id;
  token = loadOrCreateToken(rt.config.tokenPath);
  server = createHttpServer(rt, { token, allowedOrigins: ['http://localhost:5178'] });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rt.close();
  cleanup(dir);
});

const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() as any, replay: res.headers.get('Idempotent-Replay') };
};

const roadmap = (id = projectId) => `/api/projects/${id}/roadmap`;

describe('Roadmap routes', () => {
  it('serves the snapshot of an empty project', async () => {
    const res = await call('GET', roadmap());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      plan: { projectId, goal: '', audience: '', releaseGoal: '', release: 1, version: 0, updatedAt: null },
      items: [],
      notes: [],
      proposals: [],
      archived: [],
      goalSuggestion: null,
      criteria: [],
      links: [],
      thumbnails: {},
      ai: [],
      progress: { total: { percent: null, verified: 0, count: 0, unassessed: [] }, items: {}, criteria: {}, lost: [] },
      checking: { running: [], last: null },
      live: {},
      maintenance: [],
    });
  });

  it('creates once with an Idempotency-Key', async () => {
    const body = { parentId: null, title: 'Ügyfelek', committed: true };
    const first = await call('POST', `${roadmap()}/items`, body, { 'Idempotency-Key': 'roadmap:abc12345' });
    const second = await call('POST', `${roadmap()}/items`, body, { 'Idempotency-Key': 'roadmap:abc12345' });
    expect(first.status).toBe(201);
    expect(second.replay).toBe('true');
    expect(second.body.id).toBe(first.body.id);
    expect((await call('GET', roadmap())).body.items).toHaveLength(1);
  });

  it('answers 409 with the current version on a stale edit', async () => {
    const item = (await call('POST', `${roadmap()}/items`, { parentId: null, title: 'A' })).body;
    await call('PATCH', `${roadmap()}/items/${item.id}`, { title: 'B', expectedVersion: 1 });
    const stale = await call('PATCH', `${roadmap()}/items/${item.id}`, { title: 'C', expectedVersion: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('version_conflict');
    expect(stale.body.error.details.currentVersion).toBe(2);
  });

  it('requires the displayed plan version for personal confirmation and rejects stale consent', async () => {
    const part = rt.roadmap.createItem({ projectId, parentId: null, title: 'Notes', committed: true }, 't');
    const criterion = rt.roadmap.addCriterion(projectId, part.id, 'Saves a note', 't');
    const displayedVersion = rt.roadmap.plan(projectId).version;
    expect((await call('POST', `${roadmap()}/items/${part.id}/confirm`, {})).status).toBe(400);
    rt.roadmap.updateCriterion(projectId, criterion.id, { text: 'Saves after reload', expectedVersion: criterion.version }, 't');
    const stale = await call('POST', `${roadmap()}/items/${part.id}/confirm`, { expectedVersion: displayedVersion });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('version_conflict');
    expect(rt.roadmapEvidence.verifications(projectId)).toEqual([]);
    expect((await call('POST', `${roadmap()}/items/${part.id}/confirm`, { expectedVersion: rt.roadmap.plan(projectId).version })).body).toEqual({ confirmed: 1 });
    expect(rt.roadmapEvidence.verifications(projectId)[0]?.criterionVersion).toBe(2);
  });

  it("hides other projects' items", async () => {
    const other = (await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 't')).id;
    const foreign = (await call('POST', `${roadmap(other)}/items`, { parentId: null, title: 'Foreign' })).body;
    expect((await call('PATCH', `${roadmap()}/items/${foreign.id}`, { title: 'Mine', expectedVersion: 1 })).status).toBe(404);
    expect((await call('POST', `${roadmap()}/items/${foreign.id}/archive`, { expectedVersion: 1 })).status).toBe(404);
  });

  it('suggests the goal from the brief while the goal is empty', async () => {
    rt.knowledge.createDocument({ projectId, docType: 'spec', title: 'Brief', content: '# Brief\n\nEgy ügyfélnyilvántartó. Kis irodáknak készül. Harmadik mondat.', canonicalKey: BRIEF_KEY }, 'user');
    expect((await call('GET', roadmap())).body.goalSuggestion).toBe('Egy ügyfélnyilvántartó. Kis irodáknak készül.');
    await call('PATCH', `${roadmap()}/plan`, { goal: 'Saját cél.', expectedVersion: 0 });
    expect((await call('GET', roadmap())).body.goalSuggestion).toBeNull();
  });

  it('moves, archives, restores, notes and ideas through the API', async () => {
    const a = (await call('POST', `${roadmap()}/items`, { parentId: null, title: 'A', committed: true })).body;
    const b = (await call('POST', `${roadmap()}/items`, { parentId: null, title: 'B' })).body;
    expect((await call('POST', `${roadmap()}/items/${b.id}/move`, { parentId: a.id, position: 0, expectedVersion: 1 })).body.parentId).toBe(a.id);
    const note = await call('POST', `${roadmap()}/items/${a.id}/notes`, { text: 'Jegyzet' });
    expect(note.status).toBe(201);
    expect((await call('PATCH', `${roadmap()}/notes/${note.body.id}`, { text: 'Más', expectedVersion: 1 })).body.text).toBe('Más');
    expect((await call('POST', `${roadmap()}/notes/${note.body.id}/archive`, {})).status).toBe(200);
    expect((await call('POST', `${roadmap()}/items/${b.id}/keep-as-note`, { expectedVersion: 2 })).body.itemId).toBe(a.id);
    expect((await call('POST', `${roadmap()}/items/${a.id}/archive`, { expectedVersion: 1 })).body).toEqual({ archived: [a.id], eventId: expect.any(Number) });
    expect((await call('GET', roadmap())).body.archived).toEqual([expect.objectContaining({ id: a.id, count: 1 })]);
    expect((await call('POST', `${roadmap()}/items/${a.id}/restore`, {})).body).toEqual({ restored: [a.id] });
    const [idea] = rt.roadmap.proposeIdeas(projectId, [{ title: 'Ötlet', anchorItemId: a.id }], { chatMessageId: null, actor: 'Leo' });
    expect((await call('GET', roadmap())).body.proposals).toHaveLength(1);
    expect((await call('POST', `${roadmap()}/proposals/${idea!.id}/accept`, {})).body).toEqual(expect.objectContaining({ title: 'Ötlet', committed: false }));
    expect((await call('POST', `${roadmap()}/proposals/${idea!.id}/dismiss`, {})).status).toBe(409);
  });

  it('confirms a part through the API', async () => {
    const item = (await call('POST', `${roadmap()}/items`, { parentId: null, title: 'Adatlap', committed: true })).body;
    expect((await call('POST', `${roadmap()}/items/${item.id}/confirm`, { expectedVersion: rt.roadmap.plan(projectId).version })).status).toBe(400);
    await call('POST', `${roadmap()}/items/${item.id}/criteria`, { text: 'A jegyzet megmarad' });
    expect((await call('POST', `${roadmap()}/items/${item.id}/confirm`, { expectedVersion: rt.roadmap.plan(projectId).version })).body).toEqual({ confirmed: 1 });
    expect((await call('GET', roadmap())).body.progress.total).toEqual({ percent: 100, verified: 1, count: 1, unassessed: [] });
  });

  it("serves a work item's Roadmap parts", async () => {
    const item = (await call('POST', `${roadmap()}/items`, { parentId: null, title: 'Adatlap', committed: true })).body;
    const work = rt.workItems.create({ projectId, type: 'task', title: 'Jegyzet' }, 't');
    rt.roadmap.link(projectId, item.id, work.id, 't');
    expect((await call('GET', `/api/work-items/${work.id}/roadmap`)).body).toEqual({ parts: [{ itemId: item.id, path: ['Adatlap'] }] });
  });

  it('criteria and links through the API', async () => {
    const item = (await call('POST', `${roadmap()}/items`, { parentId: null, title: 'Ügyféladatlap', committed: true })).body;
    const created = await call('POST', `${roadmap()}/items/${item.id}/criteria`, { text: 'A jegyzet megmarad' }, { 'Idempotency-Key': 'roadmap:c1abcdef' });
    expect(created.status).toBe(201);
    expect((await call('PATCH', `${roadmap()}/criteria/${created.body.id}`, { text: 'A jegyzet újratöltés után megmarad', expectedVersion: 1 })).body.version).toBe(2);
    expect((await call('PATCH', `${roadmap()}/criteria/${created.body.id}`, { weight: 2, expectedVersion: 2 })).status).toBe(400);
    const work = rt.workItems.create({ projectId, type: 'task', title: 'Jegyzet' }, 't');
    expect((await call('POST', `${roadmap()}/items/${item.id}/links`, { workItemId: work.id })).status).toBe(200);
    expect((await call('GET', roadmap())).body.links).toEqual([expect.objectContaining({ itemId: item.id, workItemId: work.id })]);
    expect((await call('DELETE', `${roadmap()}/items/${item.id}/links/${work.id}`)).status).toBe(200);
    expect((await call('POST', `${roadmap()}/criteria/${created.body.id}/archive`, {})).status).toBe(200);
    expect((await call('GET', roadmap())).body.criteria).toEqual([]);
  });

  it('serves the leftovers', async () => {
    const res = await call('GET', `${roadmap()}/leftovers`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ branches: [], uncommitted: [], unmapped: { files: [], total: 0 }, checkedAt: expect.any(String) });
  });

  it('refuses bodies outside the limits', async () => {
    expect((await call('POST', `${roadmap()}/items`, { parentId: null, title: 'x'.repeat(201) })).status).toBe(400);
    expect((await call('POST', `${roadmap()}/items`, { parentId: null, title: 'A', extra: 1 })).status).toBe(400);
    expect((await call('PATCH', `${roadmap()}/plan`, { goal: 'x'.repeat(401), expectedVersion: 0 })).status).toBe(400);
  });

  it('undoes an add through the route', async () => {
    const created = await call('POST', `${roadmap()}/items`, { parentId: null, title: 'Ügyfelek' });
    expect(typeof created.body.eventId).toBe('number');
    const undone = await call('POST', `${roadmap()}/undo`, { eventId: created.body.eventId });
    expect(undone.status).toBe(200);
    expect(undone.body).toEqual({ undone: 'roadmap.item_created', itemIds: [created.body.id] });
    const again = await call('POST', `${roadmap()}/undo`, { eventId: created.body.eventId });
    expect(again.status).toBe(409);
  });
});
