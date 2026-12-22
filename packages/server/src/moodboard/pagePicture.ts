/** A reference's picture: the page as a visitor sees it, or the image its site shares when the page cannot be shown. */
import { findChrome } from '../preview.ts';
import { assertPublicUrl, previewReference, type ReferencePreview } from './preview.ts';

export type ReferencePicture = (sourceUrl: string, signal?: AbortSignal) => Promise<ReferencePreview['image'] | undefined>;

const TIMEOUT_MS = 35_000;
const SIZE = { width: 1280, height: 960 };
/** Two screens: a page that presents someone's work opens with its own heading, and the work comes below. */
const PICTURE_HEIGHT = 1920;

/**
 * Takes away what lies over the page: a layer fixed to the window that does not belong to its top edge (a consent box,
 * a chat bubble, a newsletter), and one that covers most of it. Judged by place and size, so it holds in any language.
 */
const CLEAR_OVERLAYS = `(() => {
  const all = (root) => [...root.querySelectorAll('*')].flatMap((el) => [el, ...(el.shadowRoot ? all(el.shadowRoot) : [])]);
  for (const el of all(document)) {
    const style = getComputedStyle(el);
    if (style.position !== 'fixed' || Number(style.zIndex) < 1) continue;
    const box = el.getBoundingClientRect();
    const bar = box.top <= 1 && box.height < innerHeight * 0.3;
    if (!bar) el.style.setProperty('display', 'none', 'important');
  }
})()`;

/** The page in a fresh headless browser: no stored sign-in, and no request to an address outside the public web. */
export async function capturePage(sourceUrl: string, signal: AbortSignal): Promise<Buffer | null> {
  const executablePath = findChrome();
  if (!executablePath) return null;
  const { chromium } = await import('playwright-core');
  signal.throwIfAborted();
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--hide-scrollbars', '--mute-audio'] });
  const close = () => void browser.close().catch(() => undefined);
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    const context = await browser.newContext({ viewport: SIZE, reducedMotion: 'reduce', colorScheme: 'light', serviceWorkers: 'block', acceptDownloads: false });
    const hosts = new Map<string, Promise<boolean>>();
    const isPublic = (url: string) => {
      const { host } = new URL(url);
      const known = hosts.get(host) ?? assertPublicUrl(url).then(() => true, () => false);
      hosts.set(host, known);
      return known;
    };
    // shortcut: a redirected subresource is not checked again; route each hop through a checking proxy if pages ever get private data.
    await context.route(/^(?!data:|blob:)/, async (route) => (await isPublic(route.request().url()) ? route.continue() : route.abort()).catch(() => undefined));
    await context.routeWebSocket(/.*/, (socket) => socket.close());
    const page = await context.newPage();
    const response = await page.goto(sourceUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 });
    // A refusal, an error page or a page that led elsewhere is not a picture of the reference.
    if (!response?.ok() || !(await isPublic(page.url()))) return null;
    await page.waitForLoadState('load', { timeout: 6000 }).catch(() => undefined);
    await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(800);
    await page.evaluate(CLEAR_OVERLAYS).catch(() => undefined);
    // Pictures below the first screen load when they come into view.
    await page.evaluate(`scrollTo(0, ${SIZE.height})`).catch(() => undefined);
    await page.waitForTimeout(1200);
    await page.evaluate('scrollTo(0, 0)').catch(() => undefined);
    await page.waitForTimeout(300);
    const height = await page.evaluate<number>('document.documentElement.scrollHeight').catch(() => SIZE.height);
    return await page.screenshot({ type: 'jpeg', quality: 85, animations: 'disabled', fullPage: true,
      clip: { x: 0, y: 0, width: SIZE.width, height: Math.max(SIZE.height, Math.min(height, PICTURE_HEIGHT)) } });
  } finally {
    signal.removeEventListener('abort', close);
    await browser.close().catch(() => undefined);
  }
}

export const referencePicture: ReferencePicture = async (sourceUrl, signal) => {
  const limit = signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS);
  await assertPublicUrl(sourceUrl);
  const bytes = await capturePage(sourceUrl, limit).catch(() => null);
  signal?.throwIfAborted();
  if (bytes) return { bytes, name: `${new URL(sourceUrl).hostname.replace(/^www\./, '')}.jpg`, mime: 'image/jpeg' };
  return (await previewReference(sourceUrl, signal ? { signal } : {}).catch(() => undefined))?.image;
};
