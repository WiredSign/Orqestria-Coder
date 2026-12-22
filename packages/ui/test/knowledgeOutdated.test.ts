import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDocument, renderKnowledgePage } from '../app/knowledge';
import { ApiError, type KnowledgeDocument, type KnowledgeDocumentDetail, type OrqestriaClient, type OutdatedFlag } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));

const doc = (over: Partial<KnowledgeDocument> = {}): KnowledgeDocument => ({
  id: 'd1', projectId: 'p1', canonicalKey: 'architecture:a', docType: 'architecture', title: 'API design', status: 'approved', currentVersion: 2,
  humanProtected: false, workItemId: null, createdAt: '2026-10-18T10:00:00Z', updatedAt: '2026-10-18T10:00:00Z', pendingProposals: 0, staleWorkItems: 0, outdatedFlags: 0, ...over,
});
const flag = (over: Partial<OutdatedFlag> = {}): OutdatedFlag => ({
  id: 'f1', documentId: 'd1', canonicalKey: 'architecture:a', title: 'API design', version: 2, reason: 'The routes moved to /v2', workItemId: 'w1',
  workItemTitle: 'Move the API', runId: 'r1', step: 'knowledge_review', state: 'open', closedReason: null, flaggedAt: '2026-10-19T09:00:00Z', closedAt: null, closedBy: null, ...over,
});

function setup(over: Record<string, unknown> = {}) {
  const detail = (flags: OutdatedFlag[]): KnowledgeDocumentDetail => ({
    document: doc({ outdatedFlags: flags.length }),
    revisions: [{ id: 'v2', version: 2, content: '# API\n\nRoutes under /v1.', contentHash: 'h', provenance: {}, createdAt: '2026-10-18T10:00:00Z' }],
    proposals: [],
    outdated: flags,
  });
  let open = [flag(), flag({ id: 'f2', reason: 'Names a removed file', workItemTitle: 'Clean up', step: 'knowledge_update' })];
  const client = {
    knowledge: vi.fn(async () => [doc({ outdatedFlags: 2 }), doc({ id: 'd2', title: 'Clean doc', outdatedFlags: 0 })]),
    searchKnowledge: vi.fn(async () => []),
    knowledgeGraph: vi.fn(async () => {
      throw new Error('no graph');
    }),
    document: vi.fn(async () => detail(open)),
    dismissOutdated: vi.fn(async (id: string) => {
      open = open.filter((f) => f.id !== id);
      return flag({ id, state: 'closed', closedReason: 'dismissed' });
    }),
    documentDiff: vi.fn(),
    ...over,
  };
  const root = document.createElement('div');
  document.body.appendChild(root);
  const deps = { client: client as unknown as OrqestriaClient, projectId: 'p1', openWorkItem: vi.fn(), openConversation: vi.fn(), openAgent: vi.fn() };
  return { root, client, deps };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('Outdated documents on the Knowledge Base page', () => {
  it('marks a document that looks outdated in the list', async () => {
    const { root, deps } = setup();
    await renderKnowledgePage(root, deps);
    await tick();
    const rows = [...root.querySelectorAll('.kb-row')];
    expect(rows[0]!.querySelector('.kb-badges')!.textContent).toContain('Looks outdated');
    expect(rows[1]!.querySelector('.kb-badges')!.textContent).not.toContain('Looks outdated');
  });

  it('lists the reasons on the document, with who flagged it, and dismisses one', async () => {
    const { root, client, deps } = setup();
    openDocument('p1', 'd1');
    await renderKnowledgePage(root, deps);
    await tick();
    const banner = root.querySelector<HTMLElement>('.kb-outdated')!;
    expect(banner.getAttribute('role')).toBe('status');
    expect(banner.textContent).toContain('This document looks outdated');
    const items = [...banner.querySelectorAll('li')];
    expect(items.map((li) => li.querySelector('.kb-outdated__reason')!.textContent)).toEqual(['The routes moved to /v2', 'Names a removed file']);
    expect(items[0]!.textContent).toContain('Move the API’s knowledge review');
    expect(items[1]!.textContent).toContain('Clean up’s knowledge update');
    expect(items[0]!.querySelector('time')).not.toBeNull();
    const dismiss = items[0]!.querySelector<HTMLButtonElement>('button')!;
    expect(dismiss.textContent).toContain('Dismiss');
    expect(dismiss.getAttribute('aria-label')).toBe('Dismiss the flag: The routes moved to /v2');
    dismiss.click();
    await tick();
    await tick();
    expect(client.dismissOutdated).toHaveBeenCalledWith('f1');
    expect([...root.querySelectorAll('.kb-outdated li .kb-outdated__reason')].map((el) => el.textContent)).toEqual(['Names a removed file']);
  });

  it('keeps the flag and says why when dismissing fails', async () => {
    const alert = vi.fn();
    vi.stubGlobal('alert', alert);
    const { root, deps } = setup({ dismissOutdated: vi.fn(async () => { throw new ApiError(409, 'conflict', 'The outdated flag was already closed', null); }) });
    openDocument('p1', 'd1');
    await renderKnowledgePage(root, deps);
    await tick();
    root.querySelector<HTMLButtonElement>('.kb-outdated li button')!.click();
    await tick();
    expect(alert).toHaveBeenCalledWith('The outdated flag was already closed');
    expect(root.querySelectorAll('.kb-outdated li')).toHaveLength(2);
  });

  it('shows no banner when nothing is flagged', async () => {
    const { root, deps } = setup({ document: vi.fn(async () => ({ document: doc(), revisions: [], proposals: [], outdated: [] })) });
    openDocument('p1', 'd1');
    await renderKnowledgePage(root, deps);
    await tick();
    expect(root.querySelector('.kb-outdated')).toBeNull();
  });

  it('colours the banner with design tokens', () => {
    const read = (file: string) => readFileSync(join(__dirname, '../src', file), 'utf8');
    const tokens = read('tokens.css');
    const rules = [...read('knowledge.css').matchAll(/([^{}]+)\{([^}]*)\}/g)].filter(([, selector]) => selector!.includes('.kb-outdated'));
    expect(rules.length).toBeGreaterThan(0);
    for (const [, selector, body] of rules) {
      expect(body, selector).not.toMatch(/#[0-9a-f]{3,8}\b/i);
      for (const [, name] of body!.matchAll(/var\((--[\w-]+)/g)) expect(tokens, name).toContain(`${name}:`);
    }
  });
});
