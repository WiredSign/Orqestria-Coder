import { afterEach, describe, expect, it, vi } from 'vitest';
import { openNewDocument } from '../app/knowledge';
import type { OrqestriaClient, KnowledgeDocument, KnowledgeHit } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));
const doc = (over: Partial<KnowledgeDocument> = {}) => ({ id: 'd9', projectId: 'p1', docType: 'note', title: 'Doc', ...over }) as KnowledgeDocument;

afterEach(() => {
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  localStorage.clear();
});

function setup(over: Partial<OrqestriaClient> = {}) {
  const createDocument = vi.fn(async (_projectId: string, input: { title: string }) => ({ document: doc({ title: input.title }) }));
  const searchKnowledge = vi.fn(async (): Promise<KnowledgeHit[]> => []);
  const client = { createDocument, searchKnowledge, ...over } as unknown as OrqestriaClient;
  const open = vi.fn();
  const dialog = openNewDocument({ client, projectId: 'p1', openWorkItem: () => undefined, openConversation: () => undefined, openAgent: () => undefined }, open);
  const q = <T extends Element>(selector: string) => dialog.querySelector(selector) as T;
  const button = (label: string) => [...dialog.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
  const pickType = (id: string) => {
    const radio = q<HTMLInputElement>(`.kb-type-card__input[value="${id}"]`);
    radio.checked = true;
    radio.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const markdown = () => {
    button('Markdown').click();
    return q<HTMLTextAreaElement>('.rich-editor__source');
  };
  const submit = async () => {
    q('form').dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
  };
  return { dialog, q, button, pickType, markdown, submit, createDocument, searchKnowledge, open };
}

describe('New project document', () => {
  it('is the wide modal with type cards and the rich editor, and the type brings its outline', async () => {
    const { dialog, q, pickType, markdown, submit, createDocument, open } = setup();
    expect(dialog.classList.contains('kb-new-doc')).toBe(true);
    expect([...dialog.querySelectorAll('.kb-type-card__label')].map((l) => l.textContent)).toEqual(['Note', 'Architecture', 'ADR', 'UX notes', 'Specification']);
    expect(q<HTMLInputElement>('.kb-type-card__input:checked').value).toBe('note');
    expect(q('.rich-editor .ql-toolbar')).not.toBeNull();

    pickType('adr');
    pickType('spec'); // the untouched outline follows the type
    const source = markdown();
    expect(source.value).toBe('## Goal\n\n## Requirements\n\n## Out of scope\n\n## Acceptance criteria');
    source.value = '## Goal\n\nOne login for every shop.';
    source.dispatchEvent(new Event('input'));
    pickType('adr'); // written text stays
    expect(source.value).toBe('## Goal\n\nOne login for every shop.');

    q<HTMLInputElement>('#kb-new-doc-title').value = '  Single sign-on ';
    await submit();
    expect(createDocument).toHaveBeenCalledWith('p1', { docType: 'adr', title: 'Single sign-on', content: '## Goal\n\nOne login for every shop.' });
    expect(open).toHaveBeenCalledWith('d9');
    expect(document.querySelector('dialog')).toBeNull();
    expect(localStorage.getItem('orqestria.knowledge.draft.p1')).toBeNull();
  });

  it('names an untitled document after its first heading and refuses an empty outline', async () => {
    const { q, pickType, markdown, submit, createDocument } = setup();
    await submit();
    expect(q('.cai-error').textContent).toBe('Give the document a title, or start the text with a # heading.');

    pickType('architecture');
    q<HTMLInputElement>('#kb-new-doc-title').value = 'Deployment';
    await submit();
    expect(q('.cai-error').textContent).toBe('Write the content of the document; headings alone give the agents nothing to go on.');
    expect(createDocument).not.toHaveBeenCalled();

    q<HTMLInputElement>('#kb-new-doc-title').value = '';
    const source = markdown();
    source.value = '# Release process\n\nTag, then deploy.';
    source.dispatchEvent(new Event('input'));
    await submit();
    expect(createDocument).toHaveBeenCalledWith('p1', { docType: 'architecture', title: 'Release process', content: '# Release process\n\nTag, then deploy.' });
  });

  it('keeps a closed document as a draft, and starts over on request', () => {
    const first = setup();
    first.pickType('ux');
    first.q<HTMLInputElement>('#kb-new-doc-title').value = 'Checkout flow';
    const source = first.markdown();
    source.value = '## Flows\n\nCart, address, payment.';
    source.dispatchEvent(new Event('input'));
    first.button('Cancel').click();
    expect(document.querySelector('dialog')).toBeNull();

    const second = setup();
    expect(second.q('.kb-alert').textContent).toContain('Your unsaved draft is back.');
    expect(second.q<HTMLInputElement>('#kb-new-doc-title').value).toBe('Checkout flow');
    expect(second.q<HTMLInputElement>('.kb-type-card__input:checked').value).toBe('ux');
    expect(second.q<HTMLTextAreaElement>('.rich-editor__source').value).toBe('## Flows\n\nCart, address, payment.');

    second.button('Start over').click();
    expect(second.q<HTMLInputElement>('#kb-new-doc-title').value).toBe('');
    expect(second.q('.kb-alert')).toBeNull();
    expect(second.markdown().value).toBe('## Users and goals\n\n## Flows\n\n## Interface rules');
    second.button('Cancel').click(); // an untouched outline is not a draft
    expect(localStorage.getItem('orqestria.knowledge.draft.p1')).toBeNull();
  });

  it('points to existing documents that match every word of the title', async () => {
    vi.useFakeTimers();
    try {
      const searchKnowledge = vi.fn(async (): Promise<KnowledgeHit[]> => [
        { document: doc({ id: 'd1', title: 'Coding conventions', docType: 'note' }), score: -3, snippet: '' },
        { document: doc({ id: 'd2', title: 'Payments spec', docType: 'spec' }), score: 998, snippet: '' },
        { document: doc({ id: 'd3', title: 'Release notes', docType: 'note' }), score: 1002, snippet: '' }, // matched one word only
      ]);
      const { q, open } = setup({ searchKnowledge });
      const title = q<HTMLInputElement>('#kb-new-doc-title');
      title.value = 'co';
      title.dispatchEvent(new Event('input'));
      await vi.advanceTimersByTimeAsync(300);
      expect(searchKnowledge).not.toHaveBeenCalled();

      title.value = 'coding conventions';
      title.dispatchEvent(new Event('input'));
      await vi.advanceTimersByTimeAsync(300);
      expect(searchKnowledge).toHaveBeenCalledWith('p1', 'coding conventions');
      const matches = [...q('.kb-new-doc__similar').querySelectorAll<HTMLButtonElement>('.kb-new-doc__match')];
      expect(matches.map((m) => m.textContent)).toEqual(['Coding conventions', 'Payments spec']);
      matches[0]!.click();
      expect(open).toHaveBeenCalledWith('d1');
      expect(document.querySelector('dialog')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
