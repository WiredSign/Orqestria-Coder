/**
 * The tab "Open project" will show the app in. A browser only lets a click open a window, and the
 * environment takes seconds to minutes to be ready, so the tab is opened right away, inside the
 * click, with a "Starting…" page, and sent to the app's address once the server has it.
 *
 * The window is opened without `noopener` (that would make `window.open` return null, and there
 * would be nothing to navigate later). `opener` is cleared just before the app is loaded instead,
 * so the started app cannot reach back into Orqestria. The page is built with DOM calls on the
 * tab's own document, with inline style only: nothing here is parsed as markup.
 */
import { getLocale, m } from '@orqestria/i18n';

export interface PendingTab {
  /** Loads the app's address in the tab. Anything but an http(s) address closes the tab instead. */
  navigate(url: string): void;
  /** Closes the tab, for when the environment failed or was stopped before it was ready. */
  close(): void;
}

const PAGE_STYLE = 'margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;'
  + 'font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f6f7f9;color:#1d2433;text-align:center;padding:24px;box-sizing:border-box';
const HEADING_STYLE = 'margin:0;font-size:22px;font-weight:600';
const HINT_STYLE = 'margin:0;font-size:14px;color:#5b6475';

function isWebAddress(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

function writePage(tab: Window): void {
  const doc = tab.document;
  const title = m.launch_pending_title();
  doc.documentElement.lang = getLocale();
  doc.title = title;
  doc.body.setAttribute('style', PAGE_STYLE);
  const heading = doc.createElement('h1');
  heading.setAttribute('style', HEADING_STYLE);
  heading.textContent = title;
  const hint = doc.createElement('p');
  hint.setAttribute('style', HINT_STYLE);
  hint.textContent = m.launch_pending_hint();
  doc.body.replaceChildren(heading, hint);
}

/**
 * Opens the blank tab and writes the "Starting…" page into it. Call it synchronously from the
 * click handler, before anything is awaited: a window opened later is blocked as a popup. Returns
 * null when the browser blocked it, and the caller then opens the address from a link instead.
 */
export function openPendingTab(win: Window = window): PendingTab | null {
  let tab: Window | null;
  try {
    tab = win.open('about:blank', '_blank');
  } catch {
    return null;
  }
  if (!tab) return null;
  const opened = tab;
  try {
    writePage(opened);
  } catch {
    // The page is only a courtesy: a tab that cannot be written to can still be navigated.
  }

  const close = (): void => {
    try {
      if (!opened.closed) opened.close();
    } catch {
      // Already gone.
    }
  };
  return {
    navigate(url) {
      if (opened.closed) return; // the person closed the tab while it waited
      if (!isWebAddress(url)) {
        close();
        return;
      }
      try {
        opened.opener = null;
        opened.location.href = url;
      } catch {
        close();
      }
    },
    close,
  };
}
