/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted field by field */
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { fold, matchRank, RESULTS_PER_KIND, SearchService, snippetAround } from '../src/search.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;

afterEach(() => {
  rt?.close();
  if (dir) cleanup(dir);
});

async function setup() {
  dir = scratchDir();
  rt = makeRuntime(dir);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Demo' }, 'test');
  const search = new SearchService({ db: rt.db, projects: rt.projects, knowledge: rt.knowledge });
  return { project, search };
}

/** A conversation with one message, written the way the chat service stores them. */
function conversation(projectId: string, title: string, message: string, agentId: string | null = null): string {
  const id = randomUUID();
  const at = new Date().toISOString();
  rt.db.prepare('INSERT INTO chat_conversations (id, project_id, agent_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, projectId, agentId, title, 'user', at, at);
  rt.db.prepare("INSERT INTO chat_messages (id, conversation_id, role, author, content, status, created_at) VALUES (?, ?, 'user', 'user', ?, 'done', ?)")
    .run(randomUUID(), id, message, at);
  return id;
}

describe('matching', () => {
  it('folds accents and case', () => {
    expect(fold('Kereső SÁV')).toBe('kereso sav');
    expect(matchRank('A keresősáv a topbarban', 'KERESO')).toBe(1);
  });

  it('ranks a title that starts with the query over a word start, over a match inside a word', () => {
    expect(matchRank('Login page', 'log')).toBe(0);
    expect(matchRank('Fix the login page', 'log')).toBe(1);
    expect(matchRank('Blogpost', 'log')).toBe(2);
    expect(matchRank('Fix the login page', 'page login')).toBe(1);
    expect(matchRank('Fix the login page', 'login checkout')).toBeNull();
  });

  it('cuts a one-line snippet around the first word', () => {
    const text = `${'word '.repeat(40)}the needle\nis here ${'tail '.repeat(40)}`;
    const snippet = snippetAround(text, 'needle');
    expect(snippet).toContain('the needle is here');
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
    expect(snippet).not.toContain('\n');
  });
});

describe('SearchService', () => {
  it('finds work items, conversations, documents, skills and agents by name', async () => {
    const { project, search } = await setup();
    const leo = rt.agents.create({ name: 'Leo', role: 'Payment reviewer', provider: 'claude-code' }, 'test');
    rt.workItems.create({ projectId: project.id, type: 'bug', title: 'Payment form rejects valid cards' }, 'test');
    rt.workItems.create({ projectId: project.id, type: 'task', title: 'Unrelated work' }, 'test');
    const chatId = conversation(project.id, 'Payment provider choice', 'Which one?', leo.id);
    rt.knowledge.createDocument({ projectId: project.id, docType: 'spec', title: 'Payment flow', content: 'Cards and transfers.' }, 'test');
    rt.skills.create({ name: 'payment-testing', description: 'Tests payment providers', body: '# Payments' }, 'test');

    const results = search.search('payment', { projectId: project.id });
    expect(results.workItems.map((w) => w.title)).toEqual(['Payment form rejects valid cards']);
    expect(results.workItems[0]).toMatchObject({ type: 'bug', state: 'backlog', snippet: null });
    expect(results.conversations).toEqual([expect.objectContaining({ id: chatId, title: 'Payment provider choice', agent: { id: leo.id, name: 'Leo', avatarUrl: null } })]);
    expect(results.documents).toEqual([expect.objectContaining({ title: 'Payment flow', docType: 'spec', snippet: null })]);
    expect(results.skills).toEqual([expect.objectContaining({ title: 'payment-testing', usable: true })]);
    // Matched on the role: an agent is found by what it does, too.
    expect(results.agents).toEqual([expect.objectContaining({ id: leo.id, title: 'Leo', role: 'Payment reviewer', active: true })]);
  });

  it('reads descriptions and messages only when the names found too little, and says where it matched', async () => {
    const { project, search } = await setup();
    rt.workItems.create({ projectId: project.id, type: 'task', title: 'Checkout page', description: 'The coupon field must accept lowercase codes.' }, 'test');
    const chatId = conversation(project.id, 'Release planning', 'We still need the coupon rules before the release.');

    const results = search.search('coupon', { projectId: project.id });
    expect(results.workItems).toEqual([expect.objectContaining({ title: 'Checkout page', snippet: 'The coupon field must accept lowercase codes.' })]);
    expect(results.conversations).toEqual([expect.objectContaining({ id: chatId, snippet: 'We still need the coupon rules before the release.' })]);
  });

  it('finds a document by its text through the full-text index', async () => {
    const { project, search } = await setup();
    rt.knowledge.createDocument({ projectId: project.id, docType: 'adr', title: 'ADR 7', content: 'We keep the sessions in SQLite, not in Redis.' }, 'test');
    const [doc] = search.search('redis', { projectId: project.id }).documents;
    expect(doc).toMatchObject({ title: 'ADR 7', docType: 'adr' });
    expect(doc!.snippet).toContain('Redis');
  });

  it('keeps archived work items out, and at most five results of a kind, best matches first', async () => {
    const { project, search } = await setup();
    const archived = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Report export (old)' }, 'test');
    rt.workItems.archive(archived.id, 'test');
    for (let i = 1; i <= 6; i++) rt.workItems.create({ projectId: project.id, type: 'task', title: `Weekly report ${i}` }, 'test');
    rt.workItems.create({ projectId: project.id, type: 'task', title: 'Report layout' }, 'test');

    const items = search.search('report', { projectId: project.id }).workItems;
    expect(items).toHaveLength(RESULTS_PER_KIND);
    expect(items[0]!.title).toBe('Report layout');
    expect(items.map((i) => i.id)).not.toContain(archived.id);
  });

  it('searches only the team and the skills without a project, and nothing for a one-letter query', async () => {
    const { project, search } = await setup();
    rt.agents.create({ name: 'Iris', role: 'Designer', provider: 'codex' }, 'test');
    rt.workItems.create({ projectId: project.id, type: 'task', title: 'Iris onboarding' }, 'test');
    const results = search.search('iris');
    expect(results.workItems).toEqual([]);
    expect(results.agents.map((a) => a.title)).toEqual(['Iris']);
    expect(search.search('i', { projectId: project.id }).agents).toEqual([]);
  });
});

describe('GET /api/search', () => {
  let server: Server | undefined;
  afterEach(async () => {
    server?.closeAllConnections();
    if (server) await new Promise((resolve) => server!.close(resolve));
    server = undefined;
  });

  it('answers with the project-scoped results and refuses an unknown project', async () => {
    const { project } = await setup();
    rt.workItems.create({ projectId: project.id, type: 'task', title: 'Search bar in the topbar' }, 'test');
    const token = loadOrCreateToken(rt.config.tokenPath);
    server = createHttpServer(rt, { token });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const get = (path: string) => fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } });

    const ok = await get(`/api/search?q=${encodeURIComponent('search bar')}&projectId=${project.id}`);
    expect(ok.status).toBe(200);
    const body = await ok.json() as any;
    expect(body.query).toBe('search bar');
    expect(body.workItems.map((w: any) => w.title)).toEqual(['Search bar in the topbar']);
    expect((await get('/api/search?q=bar&projectId=nope')).status).toBe(404);
  });
});
