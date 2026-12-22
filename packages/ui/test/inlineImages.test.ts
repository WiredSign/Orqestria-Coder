import Quill from 'quill';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskModal } from '../app/taskModal';
import type { Attachment, OrqestriaClient, ServerCard, WorkItemDetail } from '../src/client/api';
import { locales } from '../src/index';
import { attachmentImageMarkdown, htmlToMarkdown, markdownToHtml, renderMarkdown, visualEditorLoses } from '../src/markdown';
import { createRichEditor } from '../src/richEditor';

const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => {
  for (let i = 0; i < 6; i++) await tick();
};

function png(name = 'image.png'): File {
  return new File([new Uint8Array(8)], name, { type: 'image/png' });
}

/** A paste of files, as the browser's ClipboardEvent carries a screenshot (no text, one image item). */
function paste(files: File[], text = ''): Event {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: {
      items: files.map((f) => ({ kind: 'file', type: f.type, getAsFile: () => f })),
      files,
      types: files.length ? ['Files'] : ['text/plain'],
      getData: (type: string) => (type === 'text/plain' ? text : ''),
    },
  });
  return event;
}

function drag(type: string, files: File[] = []): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files, dropEffect: 'none' } });
  return event;
}

/** An upload the test lets finish (or fail) when it wants to. */
function deferredUpload() {
  const calls: Array<{ file: File; resolve: (a: { id: string; name: string }) => void; reject: (e: Error) => void }> = [];
  const upload = vi.fn((file: File) => new Promise<{ id: string; name: string }>((resolve, reject) => calls.push({ file, resolve, reject })));
  return { upload, calls };
}

afterEach(() => {
  document.body.replaceChildren();
  document.querySelectorAll('dialog').forEach((d) => d.remove());
});

describe('pictures in markdown', () => {
  it('writes an uploaded picture as a reference to its attachment', () => {
    expect(attachmentImageMarkdown('a-1', 'Pasted image.png')).toBe('![Pasted image.png](attachment:a-1)');
    expect(attachmentImageMarkdown('a-1', 'odd [name].png')).toBe('![odd \\[name\\].png](attachment:a-1)');
  });

  it('round-trips an attachment picture through the visual editor markup', () => {
    const html = markdownToHtml('See this:\n\n![shot.png](attachment:a-1)');
    const img = new DOMParser().parseFromString(html, 'text/html').querySelector('img')!;
    expect(img.className).toBe('cai-attachment-image');
    expect(img.getAttribute('data-attachment-id')).toBe('a-1');
    expect(img.getAttribute('alt')).toBe('shot.png');
    expect(img.hasAttribute('src')).toBe(false);
    // Once shown, the editor's picture has a local object URL; the markdown keeps the reference.
    expect(htmlToMarkdown('<p>See this:</p><p><img class="cai-attachment-image" data-attachment-id="a-1" alt="shot.png" src="blob:local/1"></p>'))
      .toBe('See this:\n\n![shot.png](attachment:a-1)');
    expect(htmlToMarkdown('<p>a<span class="cai-uploading" data-upload="u1">Uploading image…</span>b</p>')).toBe('ab');
  });

  it('keeps attachment pictures in the visual editor, but not pictures from elsewhere', () => {
    expect(visualEditorLoses('Look: ![shot.png](attachment:a-1)')).toBeNull();
    expect(visualEditorLoses('Look: ![logo](https://example.com/logo.png)')).toBe('images');
  });

  it('renders attachment pictures through the page, and other pictures as their alt text', () => {
    const image = vi.fn((id: string, alt: string) => Object.assign(document.createElement('img'), { alt, title: id }));
    const out = document.createElement('div');
    out.appendChild(renderMarkdown('![shot.png](attachment:a-1) and ![logo](https://example.com/logo.png)', document, { image }));
    expect(image).toHaveBeenCalledWith('a-1', 'shot.png');
    expect(out.querySelectorAll('img')).toHaveLength(1);
    expect(out.textContent).toContain('and logo');
    const plain = document.createElement('div');
    plain.appendChild(renderMarkdown('![shot.png](attachment:a-1)'));
    expect(plain.querySelector('img')).toBeNull();
    expect(plain.textContent?.trim()).toBe('shot.png');
  });
});

describe('Rich editor picture paste and drop', () => {
  function editor(markdown = '') {
    const { upload, calls } = deferredUpload();
    const url = vi.fn(async (id: string) => `blob:server/${id}`);
    const ed = createRichEditor({ placeholder: 'p', label: 'Description', markdown, images: { upload, url } });
    document.body.appendChild(ed.el);
    const root = ed.el.querySelector<HTMLElement>('.ql-editor')!;
    return { ed, root, upload, calls, url };
  }

  it('shows a placeholder while a pasted screenshot uploads, then the picture in its place', async () => {
    const { ed, root, upload, calls } = editor('Before');
    const event = paste([png()]);
    root.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(calls[0]!.file.type).toBe('image/png');
    // Quill's inline embeds sit between two zero-width guards.
    expect(root.querySelector('.cai-uploading')?.textContent?.replace(/\uFEFF/g, '')).toBe('Uploading image…');
    expect(ed.uploading()).toBe(true);
    expect(ed.getMarkdown()).toBe('Before');

    calls[0]!.resolve({ id: 'a-1', name: 'Pasted image.png' });
    await settle();
    expect(root.querySelector('.cai-uploading')).toBeNull();
    const img = root.querySelector<HTMLImageElement>('img.cai-attachment-image')!;
    expect(img.getAttribute('data-attachment-id')).toBe('a-1');
    expect(img.getAttribute('src')).toBe('blob:server/a-1');
    expect(ed.uploading()).toBe(false);
    expect(ed.dirty).toBe(true);
    expect(ed.getMarkdown()).toContain('![Pasted image.png](attachment:a-1)');
  });

  it('takes the placeholder out and says why when the upload fails', async () => {
    const { ed, root, calls } = editor('Text');
    root.dispatchEvent(paste([png()]));
    calls[0]!.reject(new Error('The file is too large'));
    await settle();
    expect(root.querySelector('.cai-uploading')).toBeNull();
    expect(root.querySelector('img')).toBeNull();
    expect(ed.uploading()).toBe(false);
    const note = ed.el.querySelector<HTMLElement>('.rich-editor__note')!;
    expect(note.hidden).toBe(false);
    expect(note.textContent).toBe('The picture could not be uploaded: The file is too large');
  });

  it('leaves pasted text to Quill', () => {
    const { root, upload } = editor('Text');
    const event = paste([], 'hello');
    root.dispatchEvent(event);
    expect(upload).not.toHaveBeenCalled();
  });

  it('uploads pictures dropped on the editor (Quill\'s uploader)', async () => {
    const { ed, root, upload, calls } = editor('Text');
    const quill = Quill.find(ed.el.querySelector('.ql-container')!) as Quill;
    const uploader = quill.getModule('uploader') as { upload: (range: { index: number; length: number }, files: File[]) => void };
    uploader.upload({ index: 0, length: 0 }, [new File(['x'], 'notes.pdf', { type: 'application/pdf' })]);
    expect(upload).not.toHaveBeenCalled();
    uploader.upload({ index: 0, length: 0 }, [png('photo.png')]);
    expect(upload).toHaveBeenCalledTimes(1);
    calls[0]!.resolve({ id: 'a-2', name: 'photo.png' });
    await settle();
    expect(root.querySelector('img.cai-attachment-image')?.getAttribute('data-attachment-id')).toBe('a-2');
    expect(ed.getMarkdown().startsWith('![photo.png](attachment:a-2)')).toBe(true);
  });

  it('opens a description with attachment pictures in the visual view and loads them', async () => {
    const { ed, root, url } = editor('Look:\n\n![shot.png](attachment:a-1)');
    expect(ed.mode()).toBe('visual');
    await settle();
    expect(url).toHaveBeenCalledWith('a-1');
    expect(root.querySelector('img.cai-attachment-image')?.getAttribute('src')).toBe('blob:server/a-1');
    expect(ed.getMarkdown()).toBe('Look:\n\n![shot.png](attachment:a-1)');
    expect(ed.dirty).toBe(false);
  });

  it('pastes into the markdown view as a reference', async () => {
    const { ed, calls } = editor('| a | b |\n|---|---|\n| 1 | 2 |');
    expect(ed.mode()).toBe('markdown');
    const source = ed.el.querySelector<HTMLTextAreaElement>('.rich-editor__source')!;
    source.setSelectionRange(source.value.length, source.value.length);
    source.dispatchEvent(paste([png()]));
    expect(source.value).toBe('| a | b |\n|---|---|\n| 1 | 2 |\n[Uploading image…]');
    expect(ed.uploading()).toBe(true);
    calls[0]!.resolve({ id: 'a-3', name: 'Pasted image.png' });
    await settle();
    expect(source.value).toBe('| a | b |\n|---|---|\n| 1 | 2 |\n![Pasted image.png](attachment:a-3)');
    expect(ed.dirty).toBe(true);
    expect(ed.uploading()).toBe(false);
  });

  it('leaves a paste alone when no upload is given (the skill editor)', () => {
    const ed = createRichEditor({ placeholder: 'p', label: 'Skill' });
    document.body.appendChild(ed.el);
    const source = ed.el.querySelector<HTMLTextAreaElement>('.rich-editor__source')!;
    const event = paste([png()]);
    source.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(ed.uploading()).toBe(false);
  });
});

describe('Work item modal picture paste', () => {
  function attachment(over: Partial<Attachment> = {}): Attachment {
    return { id: 'a-1', projectId: 'p1', name: 'Pasted image.png', mime: 'image/png', size: 2048, kind: 'image', textChars: 0, createdBy: 'gabor', createdAt: '2026-10-19T08:05:00Z', ...over };
  }
  function setup(description = 'Keep it fast.') {
    let current = {
      id: 'w1', projectId: 'p1', parentId: null, type: 'task', title: 'Cache the build status', description, acceptance: [], priority: 'medium', state: 'ready', template: null,
      preferredLeadAgentId: null, allocationMode: 'auto', manualReviewerIds: [], approvalPhases: [], source: 'user', version: 1, createdAt: '2026-10-17T00:00:00Z', updatedAt: '2026-10-17T00:00:00Z', createdBy: 'user',
    } as unknown as WorkItemDetail;
    const card = {
      id: 'w1', title: 'Cache the build status', type: 'task', priority: 'medium', state: 'ready', phase: null, parent: null, lead: null, reviewers: [], commentCount: 0,
      subtasks: [], workingAgent: null, reviewVerdict: null, dependsOn: [], runState: null, blockedReason: null, pendingApprovalId: null, progress: null,
    } as unknown as ServerCard;
    let stored: Attachment[] = [];
    let n = 0;
    const comments: Array<{ at: string; kind: string; author: string; body: string }> = [];
    const client = {
      workItem: vi.fn(async () => current),
      updateWorkItem: vi.fn(async (_id: string, patch: Record<string, unknown>) => (current = { ...current, ...patch } as WorkItemDetail)),
      run: vi.fn(async () => null),
      team: vi.fn(async () => []),
      stale: vi.fn(async () => []),
      conversation: vi.fn(async () => comments),
      postComment: vi.fn(async (_id: string, kind: string, body: string) => {
        comments.push({ at: '2026-10-19T00:00:00Z', kind, author: 'user', body });
        return { effect: 'The agents read it at their next step.' };
      }),
      workItemAttachments: vi.fn(async () => stored),
      uploadAttachment: vi.fn(async (_p: string, file: File, options: { workItemId?: string }) => {
        const a = attachment({ id: `a-${++n}`, name: file.name, mime: file.type });
        if (options.workItemId) stored = [...stored, a];
        return a;
      }),
      attachmentUrl: vi.fn(async (id: string) => `blob:server/${id}`),
      discardAttachment: vi.fn(async () => ({ removed: 'x' })),
    };
    const modal = new TaskModal({ client: client as unknown as OrqestriaClient, messages: locales.en, card: () => card });
    const dialog = () => document.querySelector('dialog.task-modal') as HTMLDialogElement;
    return { modal, client, dialog };
  }
  const button = (root: ParentNode, text: string) => [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text) as HTMLButtonElement;

  it('uploads a screenshot pasted into the description to the work item, shows it inline and lists it under Attachments', async () => {
    const { modal, client, dialog } = setup();
    await modal.open('w1');
    button(dialog().querySelector('.td-description')!.closest('section')!, 'Edit').click();
    const root = dialog().querySelector<HTMLElement>('.ql-editor')!;
    root.dispatchEvent(paste([png()]));
    await settle();
    expect(client.uploadAttachment).toHaveBeenCalledWith('p1', expect.any(File), { workItemId: 'w1' });
    const name = client.uploadAttachment.mock.calls[0]![1].name;
    expect(name).toMatch(/^Pasted image \d{4}-\d\d-\d\d-\d\d-\d\d-\d\d\.png$/);
    expect(root.querySelector('img.cai-attachment-image')?.getAttribute('src')).toBe('blob:server/a-1');
    expect(dialog().querySelector('#td-tab-attachments .td-tab__badge')?.textContent).toBe('1');

    button(dialog(), 'Save').click();
    await settle();
    expect(client.updateWorkItem).toHaveBeenCalledWith('w1', { description: expect.stringContaining(`![${name}](attachment:a-1)`) });
    const shown = dialog().querySelector<HTMLImageElement>('.td-description img.cai-attachment-image')!;
    expect(shown.getAttribute('src')).toBe('blob:server/a-1');
    expect(shown.alt).toBe(name);

    (dialog().querySelector('#td-tab-attachments') as HTMLButtonElement).click();
    await settle();
    expect([...dialog().querySelectorAll('.td-attach__name')].map((b) => b.textContent)).toEqual([name]);
  });

  it('does not save the description while a picture is still uploading', async () => {
    const { modal, client, dialog } = setup();
    let finish: (a: Attachment) => void = () => undefined;
    client.uploadAttachment.mockImplementationOnce(() => new Promise<Attachment>((resolve) => (finish = resolve)));
    await modal.open('w1');
    button(dialog().querySelector('.td-description')!.closest('section')!, 'Edit').click();
    dialog().querySelector<HTMLElement>('.ql-editor')!.dispatchEvent(paste([png()]));
    await settle();
    button(dialog(), 'Save').click();
    await settle();
    expect(client.updateWorkItem).not.toHaveBeenCalled();
    expect(dialog().querySelector('.td-description-error')?.textContent).toBe('Wait until the picture is uploaded.');
    finish(attachment());
    await settle();
    button(dialog(), 'Save').click();
    await settle();
    expect(client.updateWorkItem).toHaveBeenCalledWith('w1', { description: expect.stringContaining('(attachment:a-1)') });
  });

  it('puts a screenshot pasted into a comment in the message as a picture, and attaches it', async () => {
    const { modal, client, dialog } = setup();
    await modal.open('w1');
    await settle();
    const text = dialog().querySelector<HTMLTextAreaElement>('.td-composer__input')!;
    text.value = 'Look at this:';
    text.setSelectionRange(text.value.length, text.value.length);
    let finish: (a: Attachment) => void = () => undefined;
    client.uploadAttachment.mockImplementationOnce((_p: string, file: File) => new Promise<Attachment>((resolve) => (finish = (a) => resolve({ ...a, name: file.name }))));
    const event = paste([png()]);
    text.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(text.value).toBe('Look at this:\n[Uploading image…]');

    // Sending waits for the upload, so the agents never get the placeholder.
    text.closest('form')!.requestSubmit();
    await settle();
    expect(client.postComment).not.toHaveBeenCalled();
    expect(dialog().querySelector('.td-composer__result')?.textContent).toBe('Wait until the picture is uploaded.');

    finish(attachment({ id: 'a-7' }));
    await settle();
    expect(client.uploadAttachment).toHaveBeenCalledWith('p1', expect.any(File), { workItemId: 'w1' });
    const name = client.uploadAttachment.mock.calls[0]![1].name;
    expect(text.value).toBe(`Look at this:\n![${name}](attachment:a-7)`);
    expect(dialog().querySelector('#td-tab-attachments .td-tab__badge')?.textContent).toBe('1');

    text.closest('form')!.requestSubmit();
    await settle();
    expect(client.postComment).toHaveBeenCalledWith('w1', 'comment', `Look at this:\n![${name}](attachment:a-7)`);
    const img = dialog().querySelector<HTMLImageElement>('.td-comment img.cai-attachment-image')!;
    expect(img.getAttribute('src')).toBe('blob:server/a-7');
  });

  it('puts a picture dropped on the comment box in the message, and attaches other dropped files', async () => {
    const { modal, client, dialog } = setup();
    await modal.open('w1');
    await settle();
    const text = dialog().querySelector<HTMLTextAreaElement>('.td-composer__input')!;
    const drop = drag('drop', [png('diagram.png'), new File(['x'], 'spec.pdf', { type: 'application/pdf' })]);
    text.dispatchEvent(drag('dragenter'));
    expect(dialog().querySelector<HTMLElement>('.td-drop')!.hidden).toBe(true);
    text.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true);
    await settle();
    expect(client.uploadAttachment.mock.calls.map((c) => c[1].name).sort()).toEqual(['diagram.png', 'spec.pdf']);
    expect(text.value).toMatch(/^!\[diagram\.png\]\(attachment:a-\d\)$/);
    expect(dialog().querySelector('#td-tab-attachments .td-tab__badge')?.textContent).toBe('2');
  });
});
