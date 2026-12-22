import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { createHttpServer } from '../src/http.ts';
import { buildKnowledgeGraph, type KnowledgeGraph } from '../src/knowledgeGraph.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const writer: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase}\n`);
  if (req.phase === 'specification') return { answer: '# Spec\n\nThe status endpoint returns the build status as JSON. The status is cached.' };
  if (req.phase === 'design') return { answer: '# Design\n\nThe status handler reads the cached status.\n\n## ADR: Cache the status\nThe status cache lives in SQLite.' };
  return { answer: `${req.phase} done` };
};

async function setup() {
  dir = scratchDir();
  const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: writer }), skillHomeDir: join(dir, 'skill-home') });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  (['Leo', 'Maya', 'Nova'] as const).forEach((name, i) => rt.agents.create({ name, role: i === 0 ? 'Lead developer' : 'Reviewer', provider: (['claude-code', 'codex', 'antigravity'] as const)[i]! }, 'test'));
  return { rt, project };
}

const node = (graph: KnowledgeGraph, id: string) => graph.nodes.find((n) => n.id === id);
const edge = (graph: KnowledgeGraph, from: string, to: string, relation: string) => graph.edges.find((e) => e.from === from && e.to === to && e.relation === relation);

describe('Knowledge graph', () => {
  it('has only the project for an empty knowledge base', async () => {
    const { rt, project } = await setup();
    const graph = buildKnowledgeGraph(rt, project.id);
    expect(graph).toMatchObject({ projectId: project.id, documents: 0, edges: [] });
    expect(graph.nodes).toEqual([expect.objectContaining({ id: 'project', kind: 'project', label: project.name, size: 32 })]);
  });

  it('links the project, document types, documents, the work item they were written for and what each phase read', async () => {
    const { rt, project } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Status endpoint', description: 'Return build status', acceptance: ['returns the build status as JSON'] }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const docs = rt.knowledge.list(project.id);
    const spec = docs.find((d) => d.docType === 'spec')!;
    const architecture = docs.find((d) => d.docType === 'architecture')!;

    const graph = buildKnowledgeGraph(rt, project.id);
    expect(graph.documents).toBe(docs.length);
    expect(edge(graph, 'project', 'type:spec', 'has_type')).toBeTruthy();
    expect(edge(graph, 'type:spec', `doc:${spec.id}`, 'contains')).toBeTruthy();
    expect(node(graph, `doc:${spec.id}`)).toMatchObject({ kind: 'document', ref: spec.id, docType: 'spec', label: spec.title, meta: { version: 1, status: 'approved' } });
    expect(node(graph, `wi:${item.id}`)).toMatchObject({ kind: 'work_item', ref: item.id, label: 'Status endpoint', meta: { type: 'task', state: 'done' } });
    expect(edge(graph, `doc:${spec.id}`, `wi:${item.id}`, 'written_for')).toBeTruthy();
    // The design phase read the specification: the work item read it, and the architecture is built on it.
    expect(edge(graph, `doc:${spec.id}`, `wi:${item.id}`, 'read_by')).toBeTruthy();
    expect(edge(graph, `doc:${architecture.id}`, `doc:${spec.id}`, 'built_on')).toBeTruthy();
    expect(graph.nodes.some(n => n.kind === 'topic')).toBe(false); // prose is not structured topic evidence
    // Every edge connects two nodes of the graph, and nodes are unique.
    const ids = new Set(graph.nodes.map((n) => n.id));
    expect(ids.size).toBe(graph.nodes.length);
    expect(graph.edges.every((e) => ids.has(e.from) && ids.has(e.to))).toBe(true);
  });

  it('shows pins, parents and stale links, and is served over HTTP', async () => {
    const { rt, project } = await setup();
    const cache = rt.knowledge.createDocument({ projectId: project.id, docType: 'note', title: 'Gyorsítótár', content: 'A gyorsítótár SQLite-ban van. A gyorsítótár túléli az újraindítást.' }, 'gabor').document;
    const deploy = rt.knowledge.createDocument({ projectId: project.id, docType: 'adr', title: 'Deploy through staging', content: 'Deploys go through staging. The staging gyorsítótár is warmed first; gyorsítótár misses page the team.' }, 'gabor').document;
    const epic = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Caching', description: '' }, 'gabor');
    const task = rt.workItems.create({ projectId: project.id, parentId: epic.id, type: 'task', title: 'Warm the cache', description: '' }, 'gabor');
    rt.workItems.update(task.id, { pinnedDocumentIds: [cache.id] }, 'gabor');
    rt.db.prepare(`INSERT INTO knowledge_stale (id, project_id, work_item_id, document_id, used_version, current_version, state, flagged_at) VALUES (?, ?, ?, ?, 1, 2, 'stale', ?)`)
      .run(randomUUID(), project.id, task.id, deploy.id, new Date().toISOString());

    const graph = buildKnowledgeGraph(rt, project.id);
    expect(edge(graph, `doc:${cache.id}`, `wi:${task.id}`, 'pinned_by')).toMatchObject({ strength: expect.any(Number) });
    expect(edge(graph, `doc:${cache.id}`, `wi:${task.id}`, 'pinned_by')!.stale).toBeUndefined();
    expect(edge(graph, `doc:${deploy.id}`, `wi:${task.id}`, 'read_by')).toMatchObject({ stale: true });
    expect(node(graph, `wi:${epic.id}`)).toMatchObject({ kind: 'work_item', size: 8, meta: { type: 'epic' } });
    expect(edge(graph, `wi:${epic.id}`, `wi:${task.id}`, 'parent')).toBeTruthy();
    expect(graph.nodes.some(n => n.kind === 'topic')).toBe(false);

    const token = loadOrCreateToken(rt.config.tokenPath);
    const server = createHttpServer(rt, { token });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const served = await (await fetch(`${base}/api/projects/${project.id}/knowledge/graph`, { headers: { Authorization: `Bearer ${token}` } })).json() as KnowledgeGraph;
    expect(served).toEqual(JSON.parse(JSON.stringify(graph)));
    expect((await fetch(`${base}/api/projects/nope/knowledge/graph`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(404);
  });
});

it('uses explicit topics and source edges without guessing meaning from prose', async () => {
  const { rt, project } = await setup();
  const a = rt.knowledge.writeRevision({ projectId:project.id, canonicalKey:'editorial', docType:'spec', title:'Review review', content:'review review repeated', provenance:{}, actor:'test', metadata:{purpose:'reference',sources:[],topics:['Approval']} }).document;
  const b = rt.knowledge.writeRevision({ projectId:project.id, canonicalKey:'stock', docType:'spec', title:'Stock', content:'Reservations', provenance:{}, actor:'test', metadata:{purpose:'reference',sources:[{kind:'document',documentId:a.id,version:1}],topics:['Approval']} }).document;
  const graph = buildKnowledgeGraph(rt,project.id);
  expect(graph.nodes.filter(n=>n.kind==='topic').map(n=>n.label)).toEqual(['Approval']);
  expect(edge(graph, `doc:${b.id}`, `doc:${a.id}`, 'source_of')).toBeTruthy();
});
