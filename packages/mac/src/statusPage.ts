/**
 * What the window shows while an Orqestria it showed is gone (a developer's `npm start` that
 * stopped), until it answers again: not Chromium's error page, but a page of its own on the start
 * screen's background (packages/ui/assets/splash.css), in the person's language, with nothing to
 * run or load.
 */
import { shellTexts } from './texts.ts';

const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function stoppedPage(language: string): string {
  const t = shellTexts(language);
  const lang = ['en', 'hu', 'de'].includes(language) ? language : 'en';
  const html = `<!doctype html><html lang="${lang}"><head><meta charset="utf-8">`
    + `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`
    + `<title>${escape(t.stopped)}</title><style>`
    + 'html,body{height:100%;margin:0}body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;'
    // The window has no title bar: it moves by any of this page.
    + 'font-family:-apple-system,BlinkMacSystemFont,sans-serif;color:#1e1b4b;-webkit-user-select:none;cursor:default;-webkit-app-region:drag;'
    + 'background:radial-gradient(circle at 92% -8%,rgb(224 231 255 / 75%),transparent 42%),radial-gradient(circle at 4% 104%,rgb(250 232 255 / 75%),transparent 40%),#f9f8ff}'
    + 'h1{font-size:20px;font-weight:600;margin:0}p{margin:0;color:#64748b;font-size:14px}'
    + `</style></head><body><h1>${escape(t.stopped)}</h1><p>${escape(t.stoppedDetail)}</p></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
