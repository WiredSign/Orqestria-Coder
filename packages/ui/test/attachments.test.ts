import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileVisual, formatSize, openAttachment, pastedFiles, trackFileDrag } from '../app/attachments';
import { ComposerAttachments, renderMessageFiles } from '../app/hubAttachments';
import { TaskAttachments } from '../app/taskAttachments';
import type { Attachment, OrqestriaClient } from '../src/client/api';

// The shared-dialog tests cover its shell; pdfPreview.test.ts covers PDF loading and rendering.
vi.mock('pdfjs-dist', () => ({ GlobalWorkerOptions: {}, getDocument: () => ({ promise: new Promise(() => undefined), destroy: async () => undefined }) }));

const tick = () => new Promise((r) => setTimeout(r, 0));

function attachment(over: Partial<Attachment> = {}): Attachment {
  return { id: 'f1', projectId: 'p1', name: 'design.png', mime: 'image/png', size: 2048, kind: 'image', textChars: 0, createdBy: 'gabor', createdAt: '2026-10-19T08:05:00Z', ...over };
}

function png(name = 'shot.png', size = 10): File {
  return new File([new Uint8Array(size)], name, { type: 'image/png' });
}

/** A DataTransfer-like object: happy-dom's drag events carry what they are given. */
function drag(type: string, files: File[] = []): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files, dropEffect: 'none' } });
  return event;
}

beforeEach(() => {
  let n = 0;
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => `blob:local/${++n}`), revokeObjectURL: vi.fn() }));
});
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('attachment helpers', () => {
  it('opens a PDF inside an accessible preview dialog and removes it on close', async () => {
    const client = { attachmentBytes: vi.fn(async () => new Uint8Array()), attachmentUrl: vi.fn(async () => 'blob:local/report') } as unknown as OrqestriaClient;
    await openAttachment(client, attachment({ id: 'pdf1', name: 'Report.pdf', kind: 'pdf', mime: 'application/pdf' }));
    const dialog = document.querySelector<HTMLDialogElement>('dialog[aria-label="Report.pdf"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.querySelector('.cai-pdf')?.getAttribute('aria-label')).toBe('Report.pdf');
    expect(client.attachmentBytes).toHaveBeenCalledWith('pdf1');
    expect(dialog!.querySelector('[aria-label="Download Report.pdf"]')).not.toBeNull();
    (dialog!.querySelector('[aria-label="Close"]') as HTMLButtonElement).click();
    await tick(); expect(document.querySelector('dialog')).toBeNull();
  });

  it('switches between adjacent images in the lightbox with the bottom arrows, keyboard arrows and cursor swipe', async () => {
    const client = { attachmentUrl: vi.fn(async (id: string) => `blob:server/${id}`) } as unknown as OrqestriaClient;
    const files = [
      attachment({ id: 'i1', name: 'first.png', size: 1024 }),
      attachment({ id: 'doc', name: 'spec.pdf', kind: 'pdf', mime: 'application/pdf' }),
      attachment({ id: 'i2', name: 'second.png', size: 2048 }),
      attachment({ id: 'i3', name: 'third.png', size: 3072 }),
    ];
    await openAttachment(client, files[0]!, files);
    await tick();
    const dialog = document.querySelector<HTMLDialogElement>('dialog.cai-lightbox')!;
    const prev = dialog.querySelector<HTMLButtonElement>('[aria-label="Previous"]')!;
    const next = dialog.querySelector<HTMLButtonElement>('[aria-label="Next"]')!;
    expect(prev).not.toBeNull();
    expect(next).not.toBeNull();
    expect(prev.disabled).toBe(true);
    expect(next.disabled).toBe(false);
    expect(dialog.querySelector('.cai-lightbox__count')?.textContent).toBe('1 / 3');
    expect(dialog.querySelector('.cai-lightbox__name')?.textContent).toBe('first.png');

    // Bottom right arrow moves to the next image (skipping non-image attachments).
    next.click();
    await tick();
    expect(dialog.querySelector('.cai-lightbox__name')?.textContent).toBe('second.png');
    expect(dialog.querySelector('.cai-lightbox__count')?.textContent).toBe('2 / 3');
    expect(prev.disabled).toBe(false);
    expect(next.disabled).toBe(false);

    // Keyboard ArrowRight / ArrowLeft.
    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await tick();
    expect(dialog.querySelector('.cai-lightbox__name')?.textContent).toBe('third.png');
    expect(dialog.querySelector('.cai-lightbox__count')?.textContent).toBe('3 / 3');
    expect(next.disabled).toBe(true);

    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    await tick();
    expect(dialog.querySelector('.cai-lightbox__name')?.textContent).toBe('second.png');

    // Cursor drag / swipe left on the figure advances to the next image; swipe right goes back.
    const figure = dialog.querySelector<HTMLElement>('.cai-lightbox__figure')!;
    figure.dispatchEvent(new MouseEvent('pointerdown', { clientX: 300, clientY: 200, button: 0, bubbles: true }));
    figure.dispatchEvent(new MouseEvent('pointerup', { clientX: 180, clientY: 205, button: 0, bubbles: true }));
    await tick();
    expect(dialog.querySelector('.cai-lightbox__name')?.textContent).toBe('third.png');

    figure.dispatchEvent(new MouseEvent('pointerdown', { clientX: 180, clientY: 200, button: 0, bubbles: true }));
    figure.dispatchEvent(new MouseEvent('pointerup', { clientX: 310, clientY: 205, button: 0, bubbles: true }));
    await tick();
    expect(dialog.querySelector('.cai-lightbox__name')?.textContent).toBe('second.png');
    expect(dialog.open).toBe(true);
  });

  it('sizes and types files as ContentTrail does', () => {
    expect(formatSize(12)).toBe('12 B');
    expect(formatSize(340 * 1024)).toBe('340 KB');
    expect(formatSize(1.25 * 1024 * 1024)).toBe('1.3 MB');
    expect(fileVisual('Spec.PDF')).toMatchObject({ tone: 'pdf', label: 'PDF' });
    expect(fileVisual('brief.docx')).toMatchObject({ tone: 'doc', label: 'DOCX', icon: 'bxs-file-doc' });
    expect(fileVisual('prices.xlsx').tone).toBe('sheet');
    expect(fileVisual('deck.pptx').tone).toBe('slide');
    expect(fileVisual('photo', 'image').tone).toBe('image');
    expect(fileVisual('archive.zip')).toMatchObject({ tone: 'file', label: 'ZIP' });
  });

  it('names a pasted screenshot, and keeps a pasted file its own name', () => {
    const shot = new File([new Uint8Array(4)], 'image.png', { type: 'image/png' });
    const doc = new File([new Uint8Array(4)], 'notes.pdf', { type: 'application/pdf' });
    const event = { clipboardData: { items: [{ kind: 'file', getAsFile: () => shot }, { kind: 'string', getAsFile: () => null }, { kind: 'file', getAsFile: () => doc }] } } as unknown as ClipboardEvent;
    const files = pastedFiles(event);
    expect(files.map((f) => f.name)).toEqual([expect.stringMatching(/^Pasted image \d{4}-\d\d-\d\d-\d\d-\d\d-\d\d\.png$/), 'notes.pdf']);
  });

  it('keeps the drop overlay up while files are over any child (ContentTrail\'s drag counter)', () => {
    const root = document.createElement('div');
    const child = root.appendChild(document.createElement('span'));
    const states: boolean[] = [];
    const dropped: File[][] = [];
    trackFileDrag(root, { onDragging: (d) => states.push(d), onDrop: (files) => dropped.push(files) });
    root.dispatchEvent(drag('dragenter'));
    child.dispatchEvent(drag('dragenter'));
    root.dispatchEvent(drag('dragleave'));
    expect(states).toEqual([true, true]);
    child.dispatchEvent(drag('dragleave'));
    expect(states.at(-1)).toBe(false);
    const file = png();
    root.dispatchEvent(drag('dragenter'));
    const drop = drag('drop', [file]);
    root.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true);
    expect(dropped).toEqual([[file]]);
    expect(states.at(-1)).toBe(false);
  });
});

describe('Agent Hub composer files', () => {
  function composer(upload = vi.fn(async (_p: string, file: File) => attachment({ id: `id-${file.name}`, name: file.name, kind: file.type.startsWith('image/') ? 'image' : 'pdf', mime: file.type }))) {
    const client = {
      uploadAttachment: upload,
      discardAttachment: vi.fn(async () => ({ removed: 'x' })),
      rememberAttachmentUrl: vi.fn(),
      attachmentUrl: vi.fn(async () => 'blob:server/1'),
    };
    const toasts: string[] = [];
    const changes = vi.fn();
    const files = new ComposerAttachments({ client: client as unknown as OrqestriaClient, projectId: () => 'p1', onChange: changes, toast: (t) => toasts.push(t) });
    document.body.append(files.strip, files.button, files.input);
    return { files, client, toasts, changes };
  }

  it('opens the hidden file input from the paperclip, as ContentTrail\'s "Fájl csatolása"', () => {
    const { files } = composer();
    expect(files.button.title).toBe('Attach file');
    expect(files.button.querySelector('i')?.className).toContain('bx-paperclip');
    expect(files.input.multiple).toBe(true);
    expect(files.input.accept).toContain('.pdf,.doc,.docx,.txt,.md,.csv,.png,.jpg,.jpeg,.webp,.gif');
    const click = vi.spyOn(files.input, 'click');
    files.button.click();
    expect(click).toHaveBeenCalled();
  });

  it('uploads files one after the other and shows pictures as thumbnails and documents as cards', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const upload = vi.fn(async (_p: string, file: File) => {
      if (file.name === 'a.png') await gate;
      return attachment({ id: `id-${file.name}`, name: file.name, kind: file.type.startsWith('image/') ? 'image' : 'pdf', mime: file.type });
    });
    const { files, client } = composer(upload);
    files.add([png('a.png'), new File([new Uint8Array(2048)], 'spec.pdf', { type: 'application/pdf' })]);
    await tick();
    const items = [...files.strip.querySelectorAll<HTMLElement>('.hub-attach')];
    expect(files.strip.hidden).toBe(false);
    expect(items.map((i) => i.dataset.state)).toEqual(['uploading', 'waiting']);
    expect(items[0]!.querySelector('img')?.getAttribute('src')).toBe('blob:local/1');
    expect(items[1]!.dataset.tone).toBe('pdf');
    expect(items[1]!.querySelector('.hub-attach__name')?.textContent).toBe('spec.pdf');
    expect(files.blocking()).toBe(true);
    expect(upload).toHaveBeenCalledTimes(1);

    release();
    await tick();
    await tick();
    expect(upload).toHaveBeenCalledTimes(2);
    expect(files.blocking()).toBe(false);
    expect(files.ids()).toEqual(['id-a.png', 'id-spec.pdf']);
    expect(files.strip.querySelector('.hub-attach--file .hub-attach__meta')?.textContent).toBe('PDF · 2 KB');

    // × takes a file off and deletes its upload.
    files.strip.querySelector<HTMLButtonElement>('.hub-attach--file .hub-attach__remove')!.click();
    expect(files.ids()).toEqual(['id-a.png']);
    expect(client.discardAttachment).toHaveBeenCalledWith('id-spec.pdf');

    // Sent: the strip empties, the picture's preview serves the sent message, nothing is deleted.
    files.sent();
    expect(files.strip.hidden).toBe(true);
    expect(client.rememberAttachmentUrl).toHaveBeenCalledWith('id-a.png', 'blob:local/1');
    expect(client.discardAttachment).toHaveBeenCalledTimes(1);
  });

  it('refuses files over 10 MB and more than ten per message, and keeps a failed upload visible', async () => {
    const upload = vi.fn(async () => {
      throw new Error('disk full');
    });
    const { files, toasts } = composer(upload as never);
    files.add([new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'huge.mov', { type: 'video/quicktime' })]);
    expect(toasts).toEqual(['huge.mov is larger than 10 MB.']);
    files.add([png('x.png')]);
    await tick();
    await tick();
    expect(files.strip.querySelector<HTMLElement>('.hub-attach')?.dataset.state).toBe('failed');
    expect(toasts.at(-1)).toBe('x.png could not be uploaded: disk full');
    expect(files.blocking()).toBe(true);
    files.add(Array.from({ length: 12 }, (_, i) => png(`p${i}.png`)));
    expect(files.count()).toBe(10);
    expect(toasts.at(-1)).toBe('A message can carry at most 10 files; the first 9 were added.');
  });
});

describe('sent message files', () => {
  it('shows pictures with ContentTrail\'s zoom overlay and documents as cards', async () => {
    const client = { attachmentUrl: vi.fn(async (id: string) => `blob:server/${id}`) };
    const box = renderMessageFiles(client as unknown as OrqestriaClient, [attachment(), attachment({ id: 'f2', name: 'brief.docx', kind: 'document', mime: '', size: 3 * 1024 * 1024, textChars: 900 })]);
    await tick();
    expect(box.querySelector('.hub-msg-image img')?.getAttribute('src')).toBe('blob:server/f1');
    expect(box.querySelector('.hub-msg-image__overlay i')?.className).toContain('bx-zoom-in');
    const card = box.querySelector<HTMLElement>('.hub-msg-file')!;
    expect(card.dataset.tone).toBe('doc');
    expect(card.querySelector('.hub-attach__meta')?.textContent).toBe('DOCX · 3.0 MB · read by the agents');
  });
});

describe('task attachments', () => {
  function panel(items: Attachment[] = []) {
    let stored = [...items];
    const client = {
      workItemAttachments: vi.fn(async () => stored),
      uploadAttachment: vi.fn(async (_p: string, file: File, options: { workItemId?: string; forWorkItem?: boolean }) => {
        const a = attachment({ id: `id-${file.name}`, name: file.name, kind: 'pdf' });
        if (options.workItemId) stored = [...stored, a];
        return a;
      }),
      removeWorkItemAttachment: vi.fn(async (_w: string, id: string) => {
        stored = stored.filter((a) => a.id !== id);
        return { removed: id };
      }),
      discardAttachment: vi.fn(async () => ({ removed: 'x' })),
      attachmentUrl: vi.fn(async () => 'blob:server/1'),
    };
    const counts: number[] = [];
    const attachments = new TaskAttachments({ client: client as unknown as OrqestriaClient, onCount: (n) => counts.push(n) });
    document.body.appendChild(attachments.el);
    return { attachments, client, counts };
  }

  it('lists a work item\'s files as ContentTrail\'s rows and counts them for the tab badge', async () => {
    const { attachments, counts } = panel([attachment(), attachment({ id: 'f2', name: 'spec.pdf', kind: 'pdf', mime: 'application/pdf', size: 1536, textChars: 400 })]);
    attachments.setTarget('p1', 'w1');
    await attachments.load();
    const rows = [...attachments.el.querySelectorAll('.td-attach__row')];
    expect(rows).toHaveLength(2);
    expect(attachments.el.querySelector('.td-attach__heading')?.textContent).toBe('Attached files');
    expect(rows[0]!.querySelector('.td-attach__thumb img')).not.toBeNull();
    expect(rows[1]!.querySelector('.td-attach__thumb--file')?.getAttribute('data-tone')).toBe('pdf');
    expect(rows[1]!.querySelector('.td-attach__meta')?.textContent).toMatch(/^2 KB•gabor•2026\.10\.19 \d\d:05text read$/);
    expect(counts.at(-1)).toBe(2);
    expect(attachments.el.querySelector('.td-attach__drop-title')?.textContent).toBe('Click or drag files here to attach');
  });

  it('uploads several dropped files straight to the work item', async () => {
    const { attachments, client, counts } = panel();
    attachments.setTarget('p1', 'w1');
    const drop = attachments.el.querySelector<HTMLElement>('.td-attach__drop')!;
    drop.dispatchEvent(drag('dragenter'));
    expect(drop.classList.contains('is-dragging')).toBe(true);
    drop.dispatchEvent(drag('drop', [new File(['a'], 'a.pdf'), new File(['b'], 'b.pdf')]));
    await tick();
    await tick();
    await tick();
    expect(client.uploadAttachment.mock.calls.map((c) => [c[1].name, c[2]])).toEqual([['a.pdf', { workItemId: 'w1' }], ['b.pdf', { workItemId: 'w1' }]]);
    expect(attachments.el.querySelectorAll('.td-attach__row')).toHaveLength(2);
    expect(counts.at(-1)).toBe(2);
    expect(drop.classList.contains('is-dragging')).toBe(false);
  });

  it('keeps a new work item\'s files until it is created, and deletes them when it is not', async () => {
    const { attachments, client } = panel();
    attachments.setTarget('p1', null);
    await attachments.add([new File(['a'], 'a.pdf')]);
    expect(client.uploadAttachment).toHaveBeenCalledWith('p1', expect.anything(), { forWorkItem: true });
    expect(attachments.draftIds()).toEqual(['id-a.pdf']);
    attachments.discardDraft();
    expect(client.discardAttachment).toHaveBeenCalledWith('id-a.pdf');
    expect(attachments.draftIds()).toEqual([]);
  });
});

describe('Agent Hub with files', () => {
  it('sends files with the message, also without text, and shows them above the bubble', async () => {
    const { AgentHub } = await import('../app/agentHub');
    const sent: Array<{ message: string; attachmentIds?: string[] }> = [];
    const client = {
      team: vi.fn(async () => []),
      skills: vi.fn(async () => []),
      cortex: vi.fn(async () => ({ provider: 'claude-code', label: 'Claude Code', candidates: [] })),
      chats: vi.fn(async () => []),
      chat: vi.fn(async () => ({ conversation: { id: 'c1' }, messages: [], tasks: [] })),
      uploadAttachment: vi.fn(async (_p: string, file: File) => attachment({ id: `id-${file.name}`, name: file.name })),
      discardAttachment: vi.fn(async () => ({ removed: 'x' })),
      rememberAttachmentUrl: vi.fn(),
      attachmentUrl: vi.fn(async () => 'blob:server/1'),
      sendChat: vi.fn(async (_p: string, input: { message: string; attachmentIds?: string[] }) => {
        sent.push(input);
        const files = (input.attachmentIds ?? []).map((id) => attachment({ id, name: id.slice(3) }));
        return {
          conversation: { id: 'c1', projectId: 'p1', agentId: null, title: 'x', createdBy: 'user', createdAt: '', updatedAt: '', lastMessage: '', running: true },
          messages: [
            { id: 'u1', conversationId: 'c1', role: 'user', author: 'user', agentId: null, content: input.message, status: 'done', error: null, provider: null, model: null, skillId: null, proposals: [], invitedBy: null, effort: null, attachments: files, createdAt: '', completedAt: null },
            { id: 'r1', conversationId: 'c1', role: 'assistant', author: 'Cortex', agentId: null, content: '', status: 'running', error: null, provider: 'claude-code', model: null, skillId: null, proposals: [], invitedBy: null, effort: null, createdAt: '', completedAt: null },
          ],
        };
      }),
    };
    const hub = new AgentHub({ client: client as unknown as OrqestriaClient, openWorkItem: () => undefined, workingAgentIds: () => new Set() });
    document.body.appendChild(hub.el);
    await hub.show('p1', 'Demo');
    const send = hub.el.querySelector<HTMLButtonElement>('.hub-send')!;
    expect(send.disabled).toBe(true);
    expect(hub.el.querySelector('.hub-input__right .hub-icon-btn[title="Attach file"]')).not.toBeNull();

    // Dragged over the chat: ContentTrail's overlay on the input box; dropped: a thumbnail.
    hub.el.querySelector('.hub-main')!.dispatchEvent(drag('dragenter'));
    expect(hub.el.querySelector<HTMLElement>('.hub-input .hub-drop')!.hidden).toBe(false);
    hub.el.querySelector('.hub-main')!.dispatchEvent(drag('drop', [png('screen.png')]));
    expect(hub.el.querySelector<HTMLElement>('.hub-drop')!.hidden).toBe(true);
    await tick();
    await tick();
    expect(hub.el.querySelectorAll('.hub-attachments .hub-attach--image')).toHaveLength(1);
    expect(send.disabled).toBe(false);

    send.click();
    await tick();
    await tick();
    expect(sent).toEqual([expect.objectContaining({ message: '', attachmentIds: ['id-screen.png'] })]);
    expect(hub.el.querySelector<HTMLElement>('.hub-attachments')!.hidden).toBe(true);
    const user = hub.el.querySelector('.hub-msg--user .hub-msg__group')!;
    expect(user.querySelector('.hub-msg-files .hub-msg-image')).not.toBeNull();
    // Only files: no empty bubble.
    expect(user.querySelector('.hub-bubble')).toBeNull();
    hub.hide();
  });
});
