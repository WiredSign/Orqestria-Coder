import { describe, expect, it } from 'vitest';
import { htmlToMarkdown, joinFrontMatter, markdownToHtml, safeHref, splitFrontMatter, visualEditorLoses, renderMarkdown } from '../src/markdown';
import { createRichEditor } from '../src/richEditor';

describe('markdown for the skill editor', () => {
  it('renders markdown and shows raw HTML as text', () => {
    const html = markdownToHtml('# Title\n\n**bold** and `code`\n\n<img src=x onerror=alert(1)>');
    expect(html).toContain('<h1>Title</h1>');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });

  it('turns Quill 2 markup back into markdown', () => {
    const quillHtml = [
      '<h2>Rules</h2>',
      '<p><strong>Always</strong> use <em>nouns</em> and <s>verbs</s>.</p>',
      '<ol><li data-list="bullet"><span class="ql-ui" contenteditable="false"></span>first</li><li data-list="bullet"><span class="ql-ui"></span>second</li></ol>',
      '<ol><li data-list="ordered"><span class="ql-ui"></span>one</li><li data-list="ordered"><span class="ql-ui"></span>two</li></ol>',
      '<blockquote>quoted</blockquote>',
      '<div class="ql-code-block-container" spellcheck="false"><div class="ql-code-block">GET /users</div><div class="ql-code-block">POST /users</div></div>',
      '<p>see <a href="https://example.com">docs</a>&nbsp;now</p>',
    ].join('');
    expect(htmlToMarkdown(quillHtml)).toBe([
      '## Rules',
      '',
      '**Always** use *nouns* and ~~verbs~~.',
      '',
      '- first',
      '- second',
      '',
      '1. one',
      '2. two',
      '',
      '> quoted',
      '',
      '```',
      'GET /users',
      'POST /users',
      '```',
      '',
      'see [docs](https://example.com) now',
    ].join('\n'));
  });

  it('keeps front matter aside and detects markdown the visual editor would lose', () => {
    const file = '---\nname: api-design\ndescription: rules\n---\n\n# Body\n';
    const parts = splitFrontMatter(file);
    expect(parts.frontMatter).toBe('---\nname: api-design\ndescription: rules\n---\n');
    expect(parts.body).toBe('# Body\n');
    expect(joinFrontMatter(parts)).toBe(file);
    expect(visualEditorLoses('# Plain\n\n- a\n- b')).toBeNull();
    expect(visualEditorLoses('| a | b |\n|---|---|\n| 1 | 2 |')).toBe('tables');
    expect(visualEditorLoses('text\n\n---\n\nmore')).toBe('horizontal rules');
    expect(visualEditorLoses('- a\n  - nested')).toBe('nested lists');
    expect(visualEditorLoses('---\nname: x\n---\nbody')).toBeNull();
  });
});

describe('Rich editor', () => {
  it('opens markdown it cannot show in markdown view and returns it unchanged', () => {
    const md = '---\nname: x\n---\n\n| a | b |\n|---|---|\n| 1 | 2 |\n';
    const editor = createRichEditor({ placeholder: 'p', label: 'Skill instructions', markdown: md });
    expect(editor.mode()).toBe('markdown');
    expect(editor.getMarkdown()).toBe(md);
    expect(editor.dirty).toBe(false);
    expect(editor.el.querySelector('.rich-editor__note')!.textContent).toContain('tables');
  });

  it('round-trips simple markdown through the visual editor and keeps the front matter', () => {
    const editor = createRichEditor({ placeholder: 'p', label: 'Skill instructions', markdown: '---\nname: x\n---\n\n# Title\n\n**Use** nouns.' });
    expect(editor.mode()).toBe('visual');
    expect(editor.getMarkdown()).toBe('---\nname: x\n---\n\n# Title\n\n**Use** nouns.');
    expect(editor.el.querySelector('.ql-bold')!.getAttribute('aria-label')).toBe('Bold');
    expect(editor.el.querySelector('.ql-editor')!.getAttribute('aria-label')).toBe('Skill instructions');
  });
});

describe('renderMarkdown (reading view)', () => {
  it('keeps only slug-based repository preview links without granting install actions', () => {
    const allowed = ['#/catalog?repository=laravel-react', '#/catalog?repository=kanboard'];
    const refused = ['#/catalog?repository=', '#/catalog?repository=../x', '#/catalog?repository=x&url=https://evil.test', '#/catalog?repository=x&repository=y', '#/catalog?repository=x&install=1', '#/catalog?repository=%2e%2e', 'orqestria://catalog/project?repository=x'];
    const host = document.createElement('div');
    host.append(renderMarkdown([...allowed, ...refused].map((href, i) => `[link ${i}](${href})`).join(' ')));
    expect([...host.querySelectorAll('a[href]')].map(a => a.getAttribute('href'))).toEqual(allowed);
    for (const link of host.querySelectorAll('a[href]')) expect(link.getAttribute('target')).toBeNull();
  });
  it('keeps exact publishing review, setup and result routes without opening another tab', () => {
    const allowed = ['#/publish', '#/publish/setup/test', '#/publish/setup/live', '#/publish/plans/p-1', '#/publish/runs/r-1', '#/publish/requests/q-1', '#/publish/mcp-requests/m-1', '#/publish/setup/test/web'];
    const refused = ['#/publish/plans/', '#/publish/plans/p/extra', '#/publish/plans/p?token=x', '#/publish/requests/%2e%2e', '#/publish/setup/other'];
    const host = document.createElement('div'); host.append(renderMarkdown([...allowed, ...refused].map((href, i) => `[link ${i}](${href})`).join(' ')));
    expect([...host.querySelectorAll('a[href]')].map(a => a.getAttribute('href'))).toEqual(allowed);
    for (const link of host.querySelectorAll('a[href]')) expect(link.getAttribute('target')).toBeNull();
  });
  it('keeps formatting and safe links, and drops scripts, handlers, images and unsafe hrefs', () => {
    const md = [
      '# Title', '', 'Text with **bold**, [site](https://example.com), [js](javascript:alert(1)), [route](#/system) and <img src=x onerror=alert(1)>.',
      '', '![logo](https://example.com/x.png)', '', '<script>alert(1)</script>', '', '- [x] done',
    ].join('\n');
    const host = document.createElement('div');
    host.appendChild(renderMarkdown(md));
    expect(host.querySelector('h1')!.textContent).toBe('Title');
    expect(host.querySelector('strong')!.textContent).toBe('bold');
    expect([...host.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['https://example.com', null, null]);
    expect(host.querySelector('a[href]')!.getAttribute('target')).toBe('_blank');
    expect(host.querySelector('img, script, [onerror]')).toBeNull();
    expect(host.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(host.textContent).toContain('logo');
    const box = host.querySelector('input') as HTMLInputElement;
    expect(box.type).toBe('checkbox');
    expect(box.disabled).toBe(true);
  });

  it("links the app's own routes in place (a development log's links), and no other route", () => {
    const routes = ['#/git/item/w-1', '#/git/commit/0123abc', '#/board/item/9f0e%2F1', '#/hub/chat/c1', '#/knowledge/doc/d_1.2~x'];
    const refused = ['#/system', '#/git/branch/main', '#/board/item/', '#/board/item/a/b', '#/hub/chat/c1?x=1', '#/knowledge/doc/a:b', '//#/git/item/w1'];
    const md = [...routes, ...refused].map((href, i) => `[link ${i}](${href})`).join(' ');
    const host = document.createElement('div');
    host.appendChild(renderMarkdown(md));
    const links = [...host.querySelectorAll('a')];
    expect(links.map((a) => a.getAttribute('href'))).toEqual([...routes, ...refused.map(() => null)]);
    // A route opens in this tab: no new window, nothing to protect against.
    for (const a of links.slice(0, routes.length)) expect([a.getAttribute('target'), a.getAttribute('rel')]).toEqual([null, null]);
    expect(safeHref('#/git/item/w-1')).toBeNull();
  });
});
