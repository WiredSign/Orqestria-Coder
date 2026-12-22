/**
 * Markdown <-> editor HTML, as in ContentTrail's skill editor (marked to load, turndown to save),
 * plus the parts ContentTrail left out:
 * - raw HTML in markdown is shown as text, never parsed into the page;
 * - Quill 2's own list and code-block markup converts back correctly;
 * - YAML front matter of a SKILL.md is kept aside and put back unchanged;
 * - markdown the visual editor cannot keep (tables, images, rules, nested lists, raw HTML) is
 *   detected, so the editor can open in markdown view instead of losing it;
 * - a picture pasted into a task (ContentTrail's inline image upload) is an attachment of the work
 *   item, written as ![name](attachment:ID). The API needs the token for its bytes, so the page
 *   loads it (renderMarkdown's image option, the editor's picture blot) instead of an <img src>.
 */
import { m } from '@orqestria/i18n';
import { isPublishRoute } from './publishLinks';
import { Marked } from 'marked';
import TurndownService from 'turndown';

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const ATTACHMENT_SCHEME = 'attachment:';
/** The class of an attachment picture in editor markup (the editor's blot matches it). */
export const ATTACHMENT_IMAGE_CLASS = 'cai-attachment-image';
/** The class of the "Uploading image…" stand-in, which never reaches the markdown. */
export const UPLOADING_CLASS = 'cai-uploading';

/** The markdown of an uploaded picture: ![name](attachment:ID). */
export function attachmentImageMarkdown(id: string, name: string): string {
  return `![${name.replace(/([[\]])/g, '\\$1')}](${ATTACHMENT_SCHEME}${id})`;
}

/** The attachment a picture's address refers to, or null for any other address. */
function attachmentIdOf(href: string | null | undefined): string | null {
  return href?.startsWith(ATTACHMENT_SCHEME) ? href.slice(ATTACHMENT_SCHEME.length) || null : null;
}

const marked = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    // Raw HTML stays visible text: the editor never receives markup from a skill file.
    html({ text }) {
      return escapeHtml(text);
    },
    // An attachment picture has no address the browser could load; the page fills it in.
    image({ href, text }) {
      const id = attachmentIdOf(href);
      if (!id) return false;
      return `<img class="${ATTACHMENT_IMAGE_CLASS}" data-attachment-id="${escapeHtml(id)}" alt="${escapeHtml(text)}">`;
    },
  },
});

export function markdownToHtml(markdown: string): string {
  return marked.parse(markdown, { async: false }) as string;
}

const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-', emDelimiter: '*' });

turndown.addRule('strikethrough', {
  filter: ['s', 'del', 'strike'] as Array<keyof HTMLElementTagNameMap>,
  replacement: (content) => `~~${content}~~`,
});

// Quill 2 writes both list kinds as <ol><li data-list="bullet|ordered" class="ql-indent-N">.
turndown.addRule('quillListItem', {
  filter: (node) => node.nodeName === 'LI' && node.hasAttribute('data-list'),
  replacement: (content, node) => {
    const li = node as HTMLElement;
    const indent = Number(/ql-indent-(\d)/.exec(li.className)?.[1] ?? 0);
    let marker = '-';
    if (li.getAttribute('data-list') === 'ordered') {
      let n = 1;
      for (let prev = li.previousElementSibling; prev; prev = prev.previousElementSibling) {
        const prevIndent = Number(/ql-indent-(\d)/.exec(prev.className)?.[1] ?? 0);
        if (prevIndent < indent) break;
        if (prevIndent === indent && prev.getAttribute('data-list') === 'ordered') n++;
      }
      marker = `${n}.`;
    }
    return `${'   '.repeat(indent)}${marker} ${content.trim()}\n`;
  },
});
turndown.addRule('quillList', {
  filter: (node) => (node.nodeName === 'OL' || node.nodeName === 'UL') && Boolean(node.querySelector(':scope > li[data-list]')),
  replacement: (content) => `\n\n${content.replace(/\n+$/, '')}\n\n`,
});
// Quill 2 code blocks: <div class="ql-code-block-container"><div class="ql-code-block">line</div>…
turndown.addRule('quillCodeBlock', {
  filter: (node) => node.nodeName === 'DIV' && (node as HTMLElement).classList.contains('ql-code-block-container'),
  replacement: (_content, node) => {
    const lines = [...(node as HTMLElement).querySelectorAll('.ql-code-block')].map((l) => l.textContent ?? '');
    return `\n\n\`\`\`\n${lines.join('\n')}\n\`\`\`\n\n`;
  },
});
// An attachment picture keeps its reference; the object URL it shows is the page's own.
turndown.addRule('attachmentImage', {
  filter: (node) => node.nodeName === 'IMG' && (node as HTMLElement).classList.contains(ATTACHMENT_IMAGE_CLASS),
  replacement: (_content, node) => {
    const id = (node as HTMLElement).getAttribute('data-attachment-id');
    return id ? attachmentImageMarkdown(id, (node as HTMLElement).getAttribute('alt') ?? '') : '';
  },
});
// Editor-only UI elements carry no content, nor does a picture still uploading.
turndown.remove((node) => node.nodeName === 'SPAN' && ((node as HTMLElement).classList.contains('ql-ui') || (node as HTMLElement).classList.contains(UPLOADING_CLASS)));

/** Editor HTML to markdown. Parsed with DOMParser, which runs no scripts and loads nothing. */
export function htmlToMarkdown(html: string): string {
  const body = new DOMParser().parseFromString(html, 'text/html').body;
  return turndown.turndown(body).replace(/ /g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

export interface FrontMatterSplit {
  frontMatter: string;
  body: string;
}

/** Separates a leading YAML front matter block (kept verbatim) from the markdown body. */
export function splitFrontMatter(text: string): FrontMatterSplit {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  if (!match) return { frontMatter: '', body: text };
  return { frontMatter: match[0].endsWith('\n') ? match[0] : `${match[0]}\n`, body: text.slice(match[0].length).replace(/^\n/, '') };
}

export function joinFrontMatter(parts: FrontMatterSplit): string {
  return parts.frontMatter ? `${parts.frontMatter}\n${parts.body}` : parts.body;
}

/**
 * Markdown the visual editor would change or drop on save; such text opens in markdown view. The
 * result names those features for the person, in the current locale ("tables, images").
 */
export function visualEditorLoses(markdown: string): string | null {
  const body = splitFrontMatter(markdown).body;
  const checks: Array<[RegExp, () => string]> = [
    [/^\s*\|.*\|\s*$/m, m.knowledge_editor_feature_tables],
    [/!\[[^\]]*\]\((?!attachment:)[^)]*\)/, m.knowledge_editor_feature_images],
    [/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/m, m.knowledge_editor_feature_horizontal_rules],
    [/^ {2,}(?:[-*+]|\d+\.)\s/m, m.knowledge_editor_feature_nested_lists],
    [/<\/?[a-z][\s\S]*?>/i, () => 'HTML'],
    [/^\s*- \[[ x]\]/im, m.knowledge_editor_feature_task_lists],
    [/\[\^[^\]]+\]/, m.knowledge_editor_feature_footnotes],
  ];
  const found = checks.filter(([re]) => re.test(body)).map(([, name]) => name());
  return found.length ? found.join(', ') : null;
}

const RENDER_TAGS = new Set(['P', 'BR', 'STRONG', 'B', 'EM', 'I', 'U', 'DEL', 'S', 'CODE', 'PRE', 'BLOCKQUOTE', 'UL', 'OL', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'A', 'HR', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'INPUT']);

/**
 * An absolute web or mail link, which opens in a new tab; null for anything else (javascript:,
 * data:, relative paths). The app's own routes are not web links: `isAppRoute` lets the renderer
 * keep the few it links, in this tab; any other stays plain text.
 */
export function safeHref(href: string | null): string | null {
  if (!href || !/^(https?:\/\/|mailto:)/i.test(href.trim())) return null;
  return href.trim();
}

/**
 * The app's own deep links, which a development log uses (app/appLinks.ts, app/gitLinks.ts): a
 * development or a commit on the Git page, a task, an Agent Hub conversation (or one of its
 * messages), a Knowledge Base document. One id segment of URL-safe characters (a conversation may
 * add its message's), nothing after it; any other route stays text.
 */
const APP_ROUTE = /^#\/(?:(?:git\/(?:item|commit)|board\/item)\/[\w.~%-]+|knowledge\/doc\/[\w.~%-]+(?:\/v\/[1-9][0-9]*)?|hub\/chat\/[\w.~%-]+(?:\/[\w.~%-]+)?)$/;

/** Public review/setup routes only: never a session pairing URL, credentials or arbitrary actions. */
export { isPublishRoute } from './publishLinks';

/** A catalog suggestion can open a preview only; the runtime owns the source and the team. */
export function isRepositoryProjectRoute(href: string | null): boolean {
  return href !== null && /^#\/catalog\?repository=[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/.test(href);
}

export function isAppRoute(href: string | null): boolean {
  return href !== null && (APP_ROUTE.test(href) || isPublishRoute(href) || isRepositoryProjectRoute(href));
}

/**
 * Markdown for reading (task descriptions, comments, agent summaries). The markup marked produces
 * is rebuilt element by element from an allowlist into nodes of the page, so no attribute, handler
 * or tag the allowlist does not name reaches the DOM; images show their alt text, except attachment
 * pictures when the page gives `image` to show them. Links are web and mail addresses (a new tab)
 * and the app's own deep links (`isAppRoute`, this tab).
 */
export function renderMarkdown(markdown: string, doc: Document = document, options: { image?: (attachmentId: string, alt: string) => Node } = {}): DocumentFragment {
  const parsed = new DOMParser().parseFromString(markdownToHtml(markdown), 'text/html');
  const out = doc.createDocumentFragment();
  const copy = (from: Node, to: Node) => {
    for (const child of [...from.childNodes]) {
      if (child.nodeType === 3) {
        to.appendChild(doc.createTextNode(child.textContent ?? ''));
        continue;
      }
      if (child.nodeType !== 1) continue;
      const el = child as Element;
      if (!RENDER_TAGS.has(el.tagName)) {
        const attachmentId = el.tagName === 'IMG' && el.classList.contains(ATTACHMENT_IMAGE_CLASS) ? el.getAttribute('data-attachment-id') : null;
        if (attachmentId && options.image) to.appendChild(options.image(attachmentId, el.getAttribute('alt') ?? ''));
        else if (el.tagName === 'IMG') to.appendChild(doc.createTextNode(el.getAttribute('alt') ?? ''));
        else copy(el, to);
        continue;
      }
      const clean = doc.createElement(el.tagName.toLowerCase());
      if (el.tagName === 'A') {
        const href = safeHref(el.getAttribute('href'));
        if (href) {
          clean.setAttribute('href', href);
          clean.setAttribute('target', '_blank');
          clean.setAttribute('rel', 'noopener noreferrer nofollow'); // i18n-ignore (rel value)
        } else if (isAppRoute(el.getAttribute('href'))) {
          // An app route opens in this tab, as the app's own links do.
          clean.setAttribute('href', el.getAttribute('href')!);
        }
      } else if (el.tagName === 'INPUT') {
        // GFM task list item
        if (el.getAttribute('type') !== 'checkbox') continue;
        clean.setAttribute('type', 'checkbox');
        clean.setAttribute('disabled', '');
        if (el.hasAttribute('checked')) clean.setAttribute('checked', '');
      } else if (el.tagName === 'OL' && el.hasAttribute('start')) {
        clean.setAttribute('start', String(Math.max(0, Math.floor(Number(el.getAttribute('start')) || 1))));
      }
      copy(el, clean);
      to.appendChild(clean);
    }
  };
  copy(parsed.body, out);
  return out;
}
