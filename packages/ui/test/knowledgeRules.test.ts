/**
 * The go-live rules in the Knowledge Base (go-live design §4.1): over the rules document a fixed note
 * says what always asks the person and how Orqestria works, which the text cannot change.
 */
import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDocument, renderKnowledgePage } from '../app/knowledge';
import type { KnowledgeDocument, KnowledgeDocumentDetail, OrqestriaClient } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));

const doc = (over: Partial<KnowledgeDocument> = {}): KnowledgeDocument => ({
  id: 'd1', projectId: 'p1', canonicalKey: 'project:operations', docType: 'note', title: 'Go-live and operations rules', status: 'approved', currentVersion: 1,
  humanProtected: true, workItemId: null, createdAt: '2026-10-22T10:00:00Z', updatedAt: '2026-10-22T10:00:00Z', pendingProposals: 0, staleWorkItems: 0, outdatedFlags: 0, ...over,
});

function setup(document_: KnowledgeDocument) {
  const detail: KnowledgeDocumentDetail = {
    document: document_,
    revisions: [{ id: 'v1', version: 1, content: '## Go-live\n\n- Finished work goes live on its own.', contentHash: 'h', provenance: {}, createdAt: '2026-10-22T10:00:00Z' }],
    proposals: [],
    outdated: [],
  };
  const client = {
    knowledge: vi.fn(async () => [document_]),
    searchKnowledge: vi.fn(async () => []),
    knowledgeGraph: vi.fn(async () => {
      throw new Error('no graph');
    }),
    document: vi.fn(async () => detail),
    documentDiff: vi.fn(),
    setProtection: vi.fn(async () => ({ ...document_, humanProtected: true })),
  };
  const root = document.createElement('div');
  document.body.appendChild(root);
  const deps = { client: client as unknown as OrqestriaClient, projectId: 'p1', openWorkItem: vi.fn(), openConversation: vi.fn(), openAgent: vi.fn() };
  return { root, deps, client };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('the go-live rules document', () => {
  it('the rules document shows its fixed limits, and other documents do not', async () => {
    const rules = setup(doc());
    openDocument('p1', 'd1');
    await renderKnowledgePage(rules.root, rules.deps);
    await tick();
    const note = rules.root.querySelector<HTMLElement>('.kb-alert--rules')!;
    expect(note.getAttribute('role')).toBe('note');
    expect(note.textContent).toContain(m.knowledge_rules_limits_title());
    for (const line of [m.knowledge_rules_limit_money(), m.knowledge_rules_limit_dns(), m.knowledge_rules_limit_data(), m.knowledge_rules_limit_first_live()]) expect(note.textContent).toContain(line);
    expect(note.textContent).toContain(m.knowledge_rules_mechanics_title());
    expect(note.textContent).toContain(m.knowledge_rules_mechanic_test_first());
    // Watching the live app comes with a later milestone: the note promises nothing of it yet.
    expect(note.querySelectorAll('li')).toHaveLength(5);
    expect(note.textContent).not.toMatch(/outage|watched closely/);
    // It comes before the document's own text and is not part of what can be edited.
    expect(note.nextElementSibling?.textContent).not.toContain(m.knowledge_rules_limits_title());
    rules.root.remove();

    const other = setup(doc({ canonicalKey: 'note:abc', title: 'Meeting notes' }));
    openDocument('p1', 'd1');
    await renderKnowledgePage(other.root, other.deps);
    await tick();
    expect(other.root.querySelector('.kb-alert--rules')).toBeNull();
  });

  it('the team\'s goals draft says what confirming means and is confirmed with one button', async () => {
    const goals = setup(doc({ canonicalKey: 'project:goals', title: 'Project goals', humanProtected: false }));
    openDocument('p1', 'd1');
    await renderKnowledgePage(goals.root, goals.deps);
    await tick();
    expect([...goals.root.querySelectorAll('.kb-alert')].map((a) => a.textContent)).toContain(m.knowledge_goals_draft_note());
    const confirm = [...goals.root.querySelectorAll('button')].find((b) => b.textContent === m.knowledge_goals_confirm())!;
    expect([...goals.root.querySelectorAll('button')].some((b) => b.textContent === m.knowledge_doc_protect())).toBe(false);
    confirm.click();
    await tick();
    expect(goals.client.setProtection).toHaveBeenCalledWith('d1', true);
  });
});
