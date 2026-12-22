import { describe, expect, it, vi } from 'vitest';
import { renderKnowledgePage } from '../app/knowledge';
import { bounds, drawDocumentThumbnail, mountKnowledgeGraph, neighbourhood, nodeColor, seedLayout, settle } from '../app/knowledgeGraph';
import type { OrqestriaClient, KnowledgeDocument, KnowledgeGraph } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));

/** happy-dom has no 2D canvas: a context that accepts every call lets the thumbnails draw. */
function fakeCanvas() {
  const gradient = { addColorStop: () => undefined };
  const context = new Proxy({}, { get: (_t, key) => (key === 'createRadialGradient' || key === 'createLinearGradient' ? () => gradient : () => undefined), set: () => true });
  return vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => context) as never);
}

const GRAPH: KnowledgeGraph = {
  projectId: 'p1',
  documents: 2,
  nodes: [
    { id: 'project', kind: 'project', label: 'Shop', size: 32, meta: { documents: 2 } },
    { id: 'type:spec', kind: 'doc_type', label: 'spec', size: 16, docType: 'spec', meta: { documents: 1 } },
    { id: 'type:adr', kind: 'doc_type', label: 'adr', size: 16, docType: 'adr', meta: { documents: 1 } },
    { id: 'doc:d1', kind: 'document', label: 'Specification: Login', size: 12, ref: 'd1', docType: 'spec', meta: { version: 2, status: 'approved', updatedAt: new Date().toISOString() } },
    { id: 'doc:d2', kind: 'document', label: 'ADR 1: Sessions in Redis', size: 10, ref: 'd2', docType: 'adr', meta: { version: 1, status: 'approved' } },
    { id: 'topic:session', kind: 'topic', label: 'session', size: 6, meta: { documents: 2 } },
    { id: 'wi:w1', kind: 'work_item', label: 'Login', size: 6, ref: 'w1', meta: { type: 'task', state: 'done', archived: false } },
  ],
  edges: [
    { from: 'project', to: 'type:spec', relation: 'has_type', strength: 1 },
    { from: 'project', to: 'type:adr', relation: 'has_type', strength: 1 },
    { from: 'type:spec', to: 'doc:d1', relation: 'contains', strength: 0.9 },
    { from: 'type:adr', to: 'doc:d2', relation: 'contains', strength: 0.9 },
    { from: 'doc:d1', to: 'topic:session', relation: 'mentions', strength: 0.45 },
    { from: 'doc:d2', to: 'topic:session', relation: 'mentions', strength: 0.45 },
    { from: 'doc:d1', to: 'wi:w1', relation: 'written_for', strength: 0.8 },
    { from: 'doc:d2', to: 'wi:w1', relation: 'read_by', strength: 0.5, stale: true },
    { from: 'doc:d2', to: 'doc:missing', relation: 'built_on', strength: 0.6 },
  ],
};

const doc = (over: Partial<KnowledgeDocument> = {}): KnowledgeDocument => ({
  id: 'd1', projectId: 'p1', canonicalKey: 'spec:w1', docType: 'spec', title: 'Specification: Login', status: 'approved', currentVersion: 2,
  humanProtected: false, workItemId: 'w1', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), pendingProposals: 0, staleWorkItems: 0, ...over,
});

describe('knowledge graph layout', () => {
  it('lands the same graph the same way, spreads the nodes and drops links to unknown nodes', () => {
    const first = seedLayout(GRAPH);
    const second = seedLayout(GRAPH);
    settle(first.nodes, first.edges);
    settle(second.nodes, second.edges);
    expect(first.nodes.map((n) => [n.x, n.y])).toEqual(second.nodes.map((n) => [n.x, n.y]));
    expect(first.edges).toHaveLength(GRAPH.edges.length - 1);
    for (const n of first.nodes) expect(Number.isFinite(n.x) && Number.isFinite(n.y)).toBe(true);
    for (const a of first.nodes) for (const b of first.nodes) if (a !== b) expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(20);
    const project = first.nodes.find((n) => n.kind === 'project')!;
    const b = bounds(first.nodes);
    expect(project.x).toBeGreaterThan(b.minX);
    expect(project.x).toBeLessThan(b.maxX);
  });

  it("colors by kind and document type, and cuts out a document's own graph for its thumbnail", () => {
    expect(nodeColor({ kind: 'project' })).toBe('#6366f1');
    expect(nodeColor({ kind: 'doc_type', docType: 'adr' })).toBe(nodeColor({ kind: 'document', docType: 'adr' }));
    expect(nodeColor({ kind: 'doc_type', docType: 'adr' })).not.toBe(nodeColor({ kind: 'doc_type', docType: 'spec' }));
    const own = neighbourhood(GRAPH, 'doc:d1');
    expect(own.nodes.map((n) => n.id).sort()).toEqual(['doc:d1', 'topic:session', 'type:spec', 'wi:w1']);
    expect(own.edges.every((e) => own.nodes.some((n) => n.id === e.from) && own.nodes.some((n) => n.id === e.to))).toBe(true);
    expect(neighbourhood(GRAPH, 'doc:nope').nodes).toEqual([]);

    const canvas = document.createElement('canvas');
    expect(drawDocumentThumbnail(canvas, GRAPH, 'd1')).toBe(false); // no 2D context
    const spy = fakeCanvas();
    try {
      expect(drawDocumentThumbnail(canvas, GRAPH, 'd1')).toBe(true);
      expect(drawDocumentThumbnail(canvas, GRAPH, 'nope')).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('builds the map with a legend, stats and a text alternative for every link', () => {
    const view = mountKnowledgeGraph(GRAPH, { typeLabel: (t) => ({ spec: 'Specification', adr: 'ADR' })[t] ?? t, onOpenDocument: vi.fn(), onOpenWorkItem: vi.fn(), onShowType: vi.fn(), onSearchTopic: vi.fn() });
    const legend = view.element.querySelector('.kg-legend')!.textContent;
    for (const text of ['Project', 'Specification', 'ADR', 'Topic', 'Work item', 'Built on an older version']) expect(legend).toContain(text);
    expect(view.element.querySelector('.kg-stats')!.textContent).toMatch(/7nodes.*8links.*2documents/);
    const relations = [...view.element.querySelectorAll('.visually-hidden li')].map((li) => li.textContent);
    expect(relations).toContain('Specification: Login was written for Login');
    expect(relations).toContain('ADR 1: Sessions in Redis is read, at an older version, by Login');
    expect(relations).toContain('Shop has documents of type Specification');
    expect(view.element.querySelector('canvas')!.getAttribute('aria-describedby')).toBe(view.element.querySelector('ul.visually-hidden')!.id);
    expect(() => view.filter('login', 'spec')).not.toThrow();
    view.destroy();
  });

  it('runs one animation loop while on the page and stops once removed', () => {
    const callbacks: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => callbacks.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    const run = (time: number) => {
      for (const cb of callbacks.splice(0)) cb(time);
      return callbacks.length;
    };
    try {
      const view = mountKnowledgeGraph(GRAPH, { typeLabel: (t) => t, onOpenDocument: vi.fn(), onOpenWorkItem: vi.fn(), onShowType: vi.fn(), onSearchTopic: vi.fn() });
      view.element.getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 800, bottom: 500, width: 800, height: 500, toJSON: () => ({}) });
      document.body.appendChild(view.element);
      // The first frame sizes the canvas and fits the graph (which asks for a frame itself): still one loop.
      expect(run(16)).toBe(1);
      expect(run(33)).toBe(1);
      expect(run(50)).toBe(1);
      view.element.remove();
      expect(run(66)).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Knowledge Base page graph view', () => {
  const client = (graph: () => Promise<KnowledgeGraph>) => ({
    knowledge: async () => [doc(), doc({ id: 'd2', docType: 'adr', title: 'ADR 1: Sessions in Redis' })],
    searchKnowledge: async () => [],
    knowledgeGraph: graph,
  }) as unknown as OrqestriaClient;

  it("shows each document's own graph in place of its icon; a click centres the map on it", async () => {
    const spy = fakeCanvas();
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      await renderKnowledgePage(root, { client: client(async () => GRAPH), projectId: 'graph-p1', openWorkItem: () => undefined, openConversation: () => undefined, openAgent: () => undefined });
      await tick();
      expect(root.querySelector('.kb-graph-thumb')).toBeNull();
      const thumbs = [...root.querySelectorAll<HTMLButtonElement>('.kb-row .kb-doc-thumb')];
      expect(thumbs.map((b) => b.getAttribute('aria-label'))).toEqual(['Show “Specification: Login” in the knowledge graph', 'Show “ADR 1: Sessions in Redis” in the knowledge graph']);
      expect(root.querySelectorAll('.kb-row .kb-icon:not(.kb-doc-thumb)')).toHaveLength(0);

      thumbs[0]!.click();
      await tick();
      await tick();
      expect(root.querySelector('.kb-doc__header')).toBeNull(); // the thumbnail does not open the document
      expect(root.querySelector('.kg-stage canvas')).not.toBeNull();
      expect(root.querySelector('.kb-view-switch [aria-pressed="true"]')!.textContent).toBe('Graph');
      expect(root.querySelector('.kg-stage [role="status"]')!.textContent).toBe('Centred on Specification: Login and its 3 neighbours.');

      [...root.querySelectorAll('.kb-view-switch button')].find((b) => b.textContent === 'List')!.dispatchEvent(new MouseEvent('click'));
      await tick();
      await tick();
      expect(root.querySelectorAll('.kb-row')).toHaveLength(2);
    } finally {
      spy.mockRestore();
      root.remove();
    }
  });

  it('keeps the type icon when the graph cannot be drawn', async () => {
    const root = document.createElement('div');
    await renderKnowledgePage(root, { client: client(async () => GRAPH), projectId: 'graph-p3', openWorkItem: () => undefined, openConversation: () => undefined, openAgent: () => undefined });
    await tick();
    expect(root.querySelectorAll('.kb-row .kb-icon')).toHaveLength(2);
    expect(root.querySelector('.kb-doc-thumb')).toBeNull();
  });

  it('explains an empty map and a failed read, and keeps the list working without the graph', async () => {
    const root = document.createElement('div');
    await renderKnowledgePage(root, { client: client(async () => ({ ...GRAPH, documents: 0, nodes: GRAPH.nodes.slice(0, 1), edges: [] })), projectId: 'graph-p2', openWorkItem: () => undefined, openConversation: () => undefined, openAgent: () => undefined });
    await tick();
    [...root.querySelectorAll('.kb-view-switch button')].find((b) => b.textContent === 'Graph')!.dispatchEvent(new MouseEvent('click'));
    await tick();
    await tick();
    expect(root.querySelector('.kg-empty h3')!.textContent).toBe('No documents yet');

    const failing = document.createElement('div');
    await renderKnowledgePage(failing, { client: client(async () => { throw new Error('offline'); }), projectId: 'graph-p2', openWorkItem: () => undefined, openConversation: () => undefined, openAgent: () => undefined });
    await tick();
    expect(failing.querySelector('.kg-empty h3')!.textContent).toBe('The knowledge graph could not be loaded');
  });
});
