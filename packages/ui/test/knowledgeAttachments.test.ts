import { afterEach, expect, it, vi } from 'vitest';
import { openDocument, renderKnowledgePage } from '../app/knowledge';
import type { KnowledgeDocumentDetail, OrqestriaClient } from '../src/client/api';

vi.mock('pdfjs-dist', () => ({ GlobalWorkerOptions: {}, getDocument: () => ({ promise: new Promise(() => undefined), destroy: async () => undefined }) }));

afterEach(() => document.body.replaceChildren());
it('shows a knowledge PDF and opens it without leaving the document', async () => {
  const detail = {
    document: { id: 'd1', projectId: 'p1', canonicalKey: 'pdf:f1', docType: 'note', title: 'Quarterly report', status: 'approved', currentVersion: 1, humanProtected: false, workItemId: null, createdAt: '', updatedAt: '', pendingProposals: 0, staleWorkItems: 0 },
    revisions: [{ id: 'v1', version: 1, content: 'Revenue reached 42.', contentHash: 'hash', provenance: {}, createdAt: '' }], proposals: [],
    attachments: [{ id: 'f1', projectId: 'p1', name: 'Report.pdf', kind: 'pdf', mime: 'application/pdf', size: 1200, textChars: 42, createdBy: 'Iris', createdAt: '' }],
  } as unknown as KnowledgeDocumentDetail;
  const client = { document: vi.fn(async () => detail), attachmentBytes: vi.fn(async () => new Uint8Array()), attachmentUrl: vi.fn(async () => 'blob:local/report'), documentDevelopments: vi.fn(async () => ({ wrote: [], usedBy: [] })) } as unknown as OrqestriaClient;
  const root = document.createElement('div'); document.body.append(root); openDocument('p1', 'd1');
  await renderKnowledgePage(root, { client, projectId: 'p1', openWorkItem: vi.fn(), openConversation: vi.fn(), openAgent: vi.fn() });
  await new Promise(resolve => setTimeout(resolve, 0));
  const card = [...root.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Report.pdf'));
  expect(card).toBeDefined(); card!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(document.querySelector('dialog[aria-label="Report.pdf"] .cai-pdf')).not.toBeNull();
  expect(client.attachmentBytes).toHaveBeenCalledWith('f1');
  expect(root.textContent).toContain('Revenue reached 42.');
});
