import { overwriteGetLocale } from '@orqestria/i18n';
import { afterEach, describe, expect, it } from 'vitest';
import { DOC_TYPES, renderKnowledgePage } from '../app/knowledge';
import type { KnowledgeDocument, OrqestriaClient } from '../src/client/api';

const devlog = (over: Partial<KnowledgeDocument> = {}): KnowledgeDocument => ({
  id: 'd9', projectId: 'p-devlog', canonicalKey: 'devlog:w1', docType: 'devlog', title: 'Development log: Cache the build status', status: 'approved', currentVersion: 1,
  humanProtected: false, workItemId: 'w1', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), pendingProposals: 0, staleWorkItems: 0, ...over,
});

const deps = (client: OrqestriaClient, projectId: string) => ({ client, projectId, openWorkItem: () => undefined, openConversation: () => undefined, openAgent: () => undefined });

afterEach(() => overwriteGetLocale(() => 'en'));

describe('Development log in the Knowledge Base', () => {
  it('lists the type with its name and icon, and filters by it', async () => {
    const asked: Array<string | undefined> = [];
    const client = {
      knowledge: async (_projectId: string, docType?: string) => {
        asked.push(docType);
        return [devlog()];
      },
      knowledgeGraph: async () => null,
    } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderKnowledgePage(root, deps(client, 'p-devlog'));

    const row = root.querySelector('.kb-row')!;
    expect(row.querySelector('.kb-icon--devlog .bx-receipt')).not.toBeNull();
    expect(row.querySelector('.kb-pill')!.textContent).toBe('Development log');
    const select = root.querySelector<HTMLSelectElement>('.kb-toolbar select')!;
    const option = [...select.options].find((o) => o.value === 'devlog')!;
    expect(option.textContent).toBe('Development log');
    select.value = 'devlog';
    select.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 0));
    expect(asked.at(-1)).toBe('devlog');
  });

  it('names the type in the reader’s language', () => {
    overwriteGetLocale(() => 'hu');
    expect(DOC_TYPES.devlog!.label).toBe('Fejlesztési napló');
    overwriteGetLocale(() => 'de');
    expect(DOC_TYPES.devlog!.label).toBe('Entwicklungsprotokoll');
  });
});
