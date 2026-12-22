/**
 * The rich text editor of ContentTrail's skill and task forms (Quill, Snow theme, the same
 * toolbar), storing markdown. Shared by the skill editor and the task description.
 *
 * A "Markdown" view edits the text exactly as stored. It is the default when the text uses
 * markdown the visual editor would not keep (tables, images, rules, nested lists, HTML). The
 * front matter of a SKILL.md is never shown in the visual view and never changed by it.
 *
 * Given `images`, a picture pasted or dropped in is uploaded as ContentTrail's task description
 * does (uploadAndInsertImage): "Uploading image…" stands where it goes, then the picture itself,
 * stored as ![name](attachment:ID) and shown through the API.
 */
import { m } from '@orqestria/i18n';
import Quill, { Parchment, type Range } from 'quill';
import Embed from 'quill/blots/embed';
import 'quill/dist/quill.snow.css';
import { h } from './dom';
import { imageFiles, INLINE_IMAGE_TYPES, insertImageUploads, uploadErrorText, type InlineImage, type UploadImage } from './imagePaste';
import { ATTACHMENT_IMAGE_CLASS, htmlToMarkdown, joinFrontMatter, markdownToHtml, splitFrontMatter, UPLOADING_CLASS, visualEditorLoses } from './markdown';

/** ContentTrail's toolbar: resources/views/agents/index.blade.php 819–828. */
const TOOLBAR = [
  [{ header: [1, 2, 3, 4, 5, 6, false] }],
  ['bold', 'italic', 'underline', 'strike'],
  ['blockquote', 'code-block'],
  [{ list: 'ordered' }, { list: 'bullet' }],
  ['link', 'clean'],
];

/** An uploaded picture; its bytes come through the API, so the editor sets src once they are loaded. */
class AttachmentImage extends Parchment.EmbedBlot {
  static override blotName = 'attachment-image';
  static override tagName = 'IMG';
  static override className = ATTACHMENT_IMAGE_CLASS;

  static override create(value: InlineImage): HTMLElement {
    const node = super.create(value) as HTMLElement;
    node.setAttribute('data-attachment-id', value.id);
    node.setAttribute('alt', value.name);
    return node;
  }

  static override value(node: HTMLElement): InlineImage {
    return { id: node.getAttribute('data-attachment-id') ?? '', name: node.getAttribute('alt') ?? '' };
  }
}

/** ContentTrail's "[Kép feltöltése...]" where a picture goes while it uploads. */
class UploadingImage extends Embed {
  static override blotName = 'uploading-image';
  static override tagName = 'SPAN';
  static override className = UPLOADING_CLASS;

  static override create(token: string): HTMLElement {
    const node = super.create(token) as HTMLElement;
    node.setAttribute('data-upload', token);
    node.textContent = m.knowledge_editor_uploading();
    return node;
  }

  static override value(node: HTMLElement): string {
    return node.getAttribute('data-upload') ?? '';
  }
}

Quill.register({ 'formats/attachment-image': AttachmentImage, 'formats/uploading-image': UploadingImage }, true);

/** Quill's toolbar buttons have no accessible names of their own; each label is read in the current locale. */
const BUTTON_LABELS: Array<[string, () => string]> = [
  ['.ql-bold', m.knowledge_editor_bold], ['.ql-italic', m.knowledge_editor_italic], ['.ql-underline', m.knowledge_editor_underline], ['.ql-strike', m.knowledge_editor_strike],
  ['.ql-blockquote', m.knowledge_editor_quote], ['.ql-code-block', m.knowledge_editor_code_block], ['.ql-list[value="ordered"]', m.knowledge_editor_numbered_list],
  ['.ql-list[value="bullet"]', m.knowledge_editor_bulleted_list], ['.ql-link', m.knowledge_editor_link], ['.ql-clean', m.knowledge_editor_clear_formatting],
];

export interface RichEditor {
  el: HTMLElement;
  /** The Visual / Markdown switch; inside el unless the form moves it next to its label. */
  modes: HTMLElement;
  getMarkdown(): string;
  setMarkdown(markdown: string): void;
  /** True once the person changed the text (programmatic loads do not count). */
  readonly dirty: boolean;
  mode(): 'visual' | 'markdown';
  setReadOnly(readOnly: boolean): void;
  focus(): void;
  /** True while a pasted or dropped picture is still uploading. */
  uploading(): boolean;
}

export interface RichEditorImages {
  /** Uploads a pasted or dropped picture. */
  upload: UploadImage;
  /** An object URL of an uploaded picture's bytes. */
  url: (id: string) => Promise<string>;
}

export function createRichEditor(options: { placeholder: string; label: string; markdown?: string; readOnly?: boolean; minHeight?: number; images?: RichEditorImages }): RichEditor {
  let frontMatter = '';
  let dirty = false;
  let current: 'visual' | 'markdown' = 'visual';
  let readOnly = options.readOnly ?? false;
  const images = options.images;
  let uploads = 0;
  let uploadSeq = 0;

  const visualTab = h('button', { type: 'button', class: 'rich-editor__mode', 'aria-pressed': 'true' }, m.knowledge_editor_visual());
  const markdownTab = h('button', { type: 'button', class: 'rich-editor__mode', 'aria-pressed': 'false' }, 'Markdown');
  const host = h('div', { class: 'rich-editor__visual' });
  const editorEl = h('div', { class: 'rich-editor__quill', style: `min-height:${options.minHeight ?? 200}px` });
  host.appendChild(editorEl);
  const source = h('textarea', { class: 'rich-editor__source', spellcheck: 'false', 'aria-label': m.knowledge_editor_source_label({ label: options.label }), hidden: true, style: `min-height:${(options.minHeight ?? 200) + 42}px` });
  const note = h('p', { class: 'rich-editor__note', role: 'status', hidden: true });
  const modes = h('div', { class: 'rich-editor__modes', role: 'group', 'aria-label': m.knowledge_editor_view() }, visualTab, markdownTab);
  const el = h('div', { class: 'rich-editor' }, modes, host, source, note);

  const modules: Record<string, unknown> = { toolbar: TOOLBAR };
  // Quill's uploader takes pictures dropped on the text (at the drop point); pastes come below.
  if (images) modules.uploader = { mimetypes: INLINE_IMAGE_TYPES, handler: (range: Range, files: File[]) => uploadVisual(range, files) };
  const quill = new Quill(editorEl, { theme: 'snow', placeholder: options.placeholder, modules });
  const toolbar = host.querySelector('.ql-toolbar');
  for (const [selector, label] of BUTTON_LABELS) toolbar?.querySelector(selector)?.setAttribute('aria-label', label());
  toolbar?.querySelector('.ql-header .ql-picker-label')?.setAttribute('aria-label', m.knowledge_editor_text_style());
  toolbar?.setAttribute('aria-label', m.knowledge_editor_toolbar_label({ label: options.label }));
  toolbar?.setAttribute('role', 'toolbar');
  const root = quill.root;
  root.setAttribute('aria-label', options.label);
  root.setAttribute('role', 'textbox');
  root.setAttribute('aria-multiline', 'true');

  quill.on('text-change', (_delta, _old, sourceName) => {
    if (sourceName === 'user') dirty = true;
    showImages();
  });
  source.addEventListener('input', () => {
    dirty = true;
  });

  /** Loads the pictures that have no bytes yet; setting src changes no content, so it is no edit. */
  function showImages(): void {
    if (!images) return;
    for (const img of root.querySelectorAll<HTMLImageElement>(`img.${ATTACHMENT_IMAGE_CLASS}:not([src]):not([data-state])`)) {
      const id = img.getAttribute('data-attachment-id');
      if (!id) continue;
      img.setAttribute('data-state', 'loading');
      images.url(id).then((url) => {
        img.src = url;
        img.removeAttribute('data-state');
      }, () => {
        img.setAttribute('data-state', 'broken');
        img.title = m.knowledge_editor_image_failed({ name: img.alt });
      });
    }
  }

  const showUploadError = (message: string) => {
    note.textContent = message;
    note.hidden = false;
  };
  const track = (upload: Promise<unknown>) => {
    uploads++;
    void upload.finally(() => uploads--);
  };
  const placeholderIndex = (token: string): number | null => {
    const node = root.querySelector(`.${UPLOADING_CLASS}[data-upload="${token}"]`);
    const blot = node ? Quill.find(node) : null;
    return blot && !(blot instanceof Quill) ? quill.getIndex(blot) : null;
  };
  /** Each picture goes where the caret (or the drop) is, as "Uploading image…" until it is uploaded. */
  function uploadVisual(range: Range, files: File[]): void {
    if (!images || readOnly) return;
    let index = range.index;
    if (range.length) quill.deleteText(index, range.length, 'user');
    for (const file of files) {
      const token = `upload-${++uploadSeq}`;
      quill.insertEmbed(index, UploadingImage.blotName, token, 'user');
      index++;
      quill.setSelection(index, 'silent');
      track(images.upload(file).then((image) => {
        const at = placeholderIndex(token);
        // The person deleted the placeholder meanwhile: the file stays attached, the text is theirs.
        if (at === null) return;
        quill.deleteText(at, 1, 'api');
        quill.insertEmbed(at, AttachmentImage.blotName, image, 'api');
        dirty = true;
      }, (error: unknown) => {
        const at = placeholderIndex(token);
        if (at !== null) quill.deleteText(at, 1, 'api');
        showUploadError(uploadErrorText(error));
      }));
    }
  }
  // Ahead of Quill's own paste (it would put the picture in as a data: URL).
  host.addEventListener('paste', (event) => {
    const files = images && !readOnly ? imageFiles(event.clipboardData) : [];
    if (!files.length) return;
    event.preventDefault();
    event.stopPropagation();
    uploadVisual(quill.getSelection(true) ?? { index: Math.max(0, quill.getLength() - 1), length: 0 }, files);
  }, true);
  source.addEventListener('paste', (event) => {
    const files = images && !readOnly ? imageFiles(event.clipboardData) : [];
    if (!images || !files.length) return;
    event.preventDefault();
    track(insertImageUploads(source, files, images.upload, showUploadError));
  });

  const visualMarkdown = () => htmlToMarkdown(root.innerHTML);
  const loadVisual = (body: string) => {
    quill.setContents([], 'api');
    if (body.trim()) quill.clipboard.dangerouslyPasteHTML(markdownToHtml(body), 'api');
  };
  const show = (mode: 'visual' | 'markdown') => {
    current = mode;
    host.hidden = mode !== 'visual';
    source.hidden = mode !== 'markdown';
    visualTab.setAttribute('aria-pressed', String(mode === 'visual'));
    markdownTab.setAttribute('aria-pressed', String(mode === 'markdown'));
  };

  const setMarkdown = (markdown: string) => {
    const parts = splitFrontMatter(markdown);
    frontMatter = parts.frontMatter;
    source.value = markdown;
    // Setting the value puts the caret at the end; focusing would then open long text scrolled to its end.
    source.setSelectionRange(0, 0);
    const loses = visualEditorLoses(markdown);
    if (loses) {
      quill.setContents([], 'api');
      note.textContent = m.knowledge_editor_opens_markdown({ features: loses });
      note.hidden = false;
      show('markdown');
    } else {
      note.hidden = true;
      loadVisual(parts.body);
      show('visual');
    }
    dirty = false;
  };

  visualTab.addEventListener('click', () => {
    if (current === 'visual') return;
    const loses = visualEditorLoses(source.value);
    if (loses && !confirm(m.knowledge_editor_switch_confirm({ features: loses }))) return;
    const parts = splitFrontMatter(source.value);
    frontMatter = parts.frontMatter;
    loadVisual(parts.body);
    note.hidden = true;
    show('visual');
  });
  markdownTab.addEventListener('click', () => {
    if (current === 'markdown') return;
    source.value = joinFrontMatter({ frontMatter, body: visualMarkdown() });
    show('markdown');
    source.focus();
  });

  const setReadOnly = (value: boolean) => {
    readOnly = value;
    quill.enable(!value);
    source.readOnly = value;
    el.classList.toggle('is-readonly', value);
  };

  setMarkdown(options.markdown ?? '');
  setReadOnly(readOnly);

  return {
    el,
    modes,
    getMarkdown: () => (current === 'markdown' ? source.value : joinFrontMatter({ frontMatter, body: visualMarkdown() })),
    setMarkdown,
    get dirty() {
      return dirty;
    },
    mode: () => current,
    setReadOnly,
    focus: () => (current === 'markdown' ? source.focus() : quill.focus()),
    uploading: () => uploads > 0,
  };
}
