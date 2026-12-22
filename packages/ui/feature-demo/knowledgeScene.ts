import { m } from '@orqestria/i18n';
import { openDocument, renderKnowledgePage } from '../app/knowledge';
import type { KnowledgeDocument, KnowledgeDocumentDetail, OrqestriaClient } from '../src/client/api';
import { orionPortrait } from './portraits';

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
/** Original knowledge page, search and version comparison with authored sample documents. */
export async function createKnowledgeDemo(host: HTMLElement) {
  let frame = 0;
  const show = async (phase: number) => {
    // A new sample project context resets the production page's in-memory selection/filter.
    const projectId = `website-knowledge-demo-${++frame}`;
    const doc = (id: string, docType: string, title: string): KnowledgeDocument => ({
      id, projectId, canonicalKey: `demo:${id}`, docType, title, status: 'approved', currentVersion: id === 'decision' ? 2 : 1,
      humanProtected: false, workItemId: null, createdAt: '2026-11-01T09:00:00Z', updatedAt: '2026-11-01T10:00:00Z',
    });
    const docs = [doc('decision', 'adr', m.demo_knowledge_decision()), doc('spec', 'spec', m.demo_knowledge_spec()),
      doc('log', 'devlog', m.demo_knowledge_log())];
    const detail: KnowledgeDocumentDetail = { document: docs[0]!, proposals: [], revisions: [2, 1].map(version => ({
      id: `revision-${version}`, version, content: `${m.demo_knowledge_context()}\n\n${version === 2 ? m.demo_knowledge_new() : m.demo_knowledge_old()}`,
      contentHash: `sample-${version}`, createdAt: `2026-11-01T0${version + 7}:00:00Z`,
      provenance: { phase: 'documentation', leadAgentId: 'orion' },
      links: { workItem: { id: 'demo-booking', title: m.demo_feature_booking() }, chat: null,
        leadAgent: { id: 'orion', name: 'Orion', avatarUrl: orionPortrait, provider: 'codex' } }, // i18n-ignore: agent name
    })) };
    const client = {
      knowledge: async () => docs,
      knowledgeGraph: async () => ({ projectId, documents: 0, nodes: [], edges: [] }),
      searchKnowledge: async (_project: string, query: string) => docs.filter(d => d.title.includes(query)).map(document => ({ document, score: 1, snippet: m.demo_knowledge_new() })),
      document: async () => detail, documentDevelopments: async () => null,
      documentDiff: async () => ({ added: 1, removed: 1, truncated: false,
        hunks: [{ oldStart: 1, newStart: 1, lines: [{ op: '-', text: m.demo_knowledge_old() }, { op: '+', text: m.demo_knowledge_new() }] }] }),
    };
    if (phase >= 2) openDocument(projectId, 'decision');
    await renderKnowledgePage(host, { client: client as unknown as OrqestriaClient, projectId,
      openWorkItem() {}, openConversation() {}, openAgent() {} });
    if (phase === 1) {
      const search = host.querySelector<HTMLInputElement>('input[type="search"]')!;
      search.value = m.demo_knowledge_decision();
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 270));
      await settle();
    }
    if (phase === 3) {
      host.querySelectorAll<HTMLButtonElement>('.cai-tab')[1]!.click();
      await settle();
      host.querySelector<HTMLButtonElement>('.kb-revision .cai-button')!.click();
      await settle();
    }
    window.scrollTo?.(0, 0);
  };
  await show(0);
  return { show, destroy: () => host.replaceChildren() };
}
