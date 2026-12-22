import { describe, expect, it } from 'vitest';
import { stoppedPage } from '../src/statusPage.ts';
import { shellTexts } from '../src/texts.ts';

const html = (url: string) => {
  expect(url.startsWith('data:text/html;charset=utf-8,')).toBe(true);
  return decodeURIComponent(url.slice('data:text/html;charset=utf-8,'.length));
};

describe('the window while the Orqestria it showed is gone', () => {
  it('says it stopped and comes back by itself, in the person’s language', () => {
    const page = html(stoppedPage('de'));
    const t = shellTexts('de');
    expect(page).toContain('<html lang="de">');
    expect(page).toContain(t.stopped);
    expect(page).toContain(t.stoppedDetail);
  });

  it('runs nothing and loads nothing', () => {
    const page = html(stoppedPage('hu'));
    expect(page).toContain("default-src 'none'; style-src 'unsafe-inline'");
    expect(page).not.toMatch(/<script|src=|href=/);
  });

  it('moves the window by any of it, as the window has no title bar', () => {
    expect(html(stoppedPage('en'))).toContain('-webkit-app-region:drag');
  });

  it('falls back to English', () => {
    expect(html(stoppedPage('fr'))).toContain('<html lang="en">');
  });
});
