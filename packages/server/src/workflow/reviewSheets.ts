import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';
import type { AttachmentFile } from '../attachments.ts';
import { findChrome } from '../preview.ts';

/**
 * Contact sheets of the images a change adds: a reviewer reads a few small labelled sheets instead
 * of every full-size picture, which ran a visual reviewer out of room (ugyfelkapu-letolto,
 * 2026-11-06: 18 screenshots). Built once per change with the browser Orqestria already uses.
 */
export const SHEET_MIN_IMAGES = 4;
const PER_SHEET = 9;
const CELL_WIDTH = 420;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE = /\.(?:png|jpe?g|webp)$/i;
const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

export interface ReviewSheets { key: string; images: number; files: AttachmentFile[] }

/** The images among a change's files, grouped by the width their name gives (shot-1440.png), else by folder. */
export function sheetGroups(paths: readonly string[]): Array<{ label: string; paths: string[] }> {
  const groups = new Map<string, string[]>();
  for (const path of paths.filter((p) => IMAGE.test(p)).sort()) {
    const width = /(?:^|[^0-9])(\d{3,4})(?:px)?(?=[^0-9]*\.[a-z]+$)/i.exec(path.split('/').at(-1) ?? '')?.[1];
    const label = width ? `${width} px` : path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.';
    groups.set(label, [...(groups.get(label) ?? []), path]);
  }
  return [...groups].flatMap(([label, list]) => Array.from({ length: Math.ceil(list.length / PER_SHEET) }, (_, i) => ({
    label: list.length > PER_SHEET ? `${label} (${i + 1})` : label, paths: list.slice(i * PER_SHEET, (i + 1) * PER_SHEET),
  })));
}

/** Builds the sheets into `dir`; null when the change adds too few images, or no browser is installed. */
export async function buildReviewSheets(root: string, changed: readonly string[], dir: string): Promise<ReviewSheets | null> {
  const images = changed.filter((p) => IMAGE.test(p));
  if (images.length < SHEET_MIN_IMAGES) return null;
  const executablePath = findChrome();
  if (!executablePath) return null;
  const key = createHash('sha256').update(images.join('\n')).digest('hex').slice(0, 16);
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--hide-scrollbars', '--mute-audio'] });
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const page = await browser.newPage({ viewport: { width: CELL_WIDTH * 3 + 64, height: 800 } });
    const files: AttachmentFile[] = [];
    for (const [index, group] of sheetGroups(images).entries()) {
      const cells: string[] = [];
      for (const path of group.paths) {
        const full = join(root, path);
        if (relative(root, full).startsWith('..')) continue;
        const size = await stat(full).then((s) => (s.isFile() ? s.size : 0)).catch(() => 0);
        if (!size || size > MAX_IMAGE_BYTES) continue;
        const data = (await readFile(full)).toString('base64');
        cells.push(`<figure><img src="data:${MIME[extname(path).toLowerCase()]};base64,${data}"><figcaption>${escapeHtml(path)}</figcaption></figure>`);
      }
      if (!cells.length) continue;
      await page.setContent(`<!doctype html><meta charset="utf-8"><style>
        body{margin:0;padding:24px;background:#f1f5f9;font:13px system-ui,sans-serif;color:#0f172a}
        h1{font-size:16px;margin:0 0 16px} main{display:grid;grid-template-columns:repeat(3,${CELL_WIDTH}px);gap:16px;align-items:start}
        figure{margin:0;background:#fff;border:1px solid #cbd5e1;border-radius:8px;padding:8px}
        img{display:block;width:100%;height:auto;max-height:640px;object-fit:contain;object-position:top}
        figcaption{margin-top:6px;color:#475569;overflow-wrap:anywhere}
      </style><h1>${escapeHtml(group.label)}</h1><main>${cells.join('')}</main>`, { waitUntil: 'load' });
      const path = join(dir, `sheet-${key}-${index + 1}.jpg`);
      await writeFile(path, await page.screenshot({ fullPage: true, type: 'jpeg', quality: 80 }), { mode: 0o600 });
      files.push({ path, dir, kind: 'image', mime: 'image/jpeg' });
    }
    return files.length ? { key, images: images.length, files } : null;
  } finally { await browser.close().catch(() => {}); }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
