/**
 * What the try-out measures on a page it photographs, without a model: the layout problems a
 * person sees at once whatever the project, field or language. Blocking ones (the page scrolls
 * sideways, an image is broken, text is unreadable) can send a named screen back to the developer
 * (tryout.ts); the others are only reported. Contrast is lenient on purpose: below 3:1 for body text
 * and 2:1 for large text, so muted text that falls short of WCAG AA's 4.5:1 is left to the reviewers.
 * Rule names and details are English machine text for the report and the developer.
 */

export interface LayoutFinding {
  rule: 'horizontal-overflow' | 'broken-image' | 'low-contrast' | 'tiny-text' | 'clipped-text';
  blocking: boolean;
  /** The elements it was found on, with their text: `"Sign in" (button.primary) 1.6:1`. */
  detail: string;
}

/**
 * Runs in the page (Playwright `evaluate`), so it is plain JavaScript source: a bundler's helpers in
 * a serialized function would not exist there. Returns LayoutFinding[].
 */
export const LAYOUT_PROBE = String.raw`(() => {
  // A phone zooms out to fit what is too wide, so its screen is the measure, not the zoomed viewport.
  const MAX = 4, vw = Math.min(window.innerWidth, screen.width || window.innerWidth), out = [];
  const label = (el) => {
    const text = (el.innerText || el.getAttribute('alt') || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).map((c) => '.' + c).join('') : '';
    return (text ? '"' + text + '" ' : '') + '(' + el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + cls + ')';
  };
  const add = (rule, blocking, items) => { if (items.length) out.push({ rule, blocking, detail: items.slice(0, MAX).join('; ') + (items.length > MAX ? '; and ' + (items.length - MAX) + ' more' : '') }); };
  const shown = (el) => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && Number(s.opacity) > 0; };

  // Sideways scrolling: the deepest elements that reach past the viewport's right edge.
  if (document.scrollingElement && document.scrollingElement.scrollWidth > vw + 1) {
    const wide = [...document.body.querySelectorAll('*')].filter((el) => el.getBoundingClientRect().right > vw + 1 && shown(el));
    add('horizontal-overflow', true, wide.filter((el) => !wide.some((other) => other !== el && el.contains(other))).map((el) => label(el) + ' reaches ' + Math.round(el.getBoundingClientRect().right) + 'px of ' + vw + 'px'));
  }

  add('broken-image', true, [...document.images].filter((img) => img.complete && img.naturalWidth === 0 && img.currentSrc && shown(img)).map(label));

  // Any CSS colour (oklch, color-mix, hsl) as sRGB bytes, through a canvas.
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const rgba = (css) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#000'; ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1); const d = ctx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
  // The colour behind an element; null when an image or gradient is behind it (not measurable).
  const ground = (el) => {
    const layers = [];
    for (let node = el; node; node = node.parentElement) {
      const s = getComputedStyle(node);
      if (s.backgroundImage !== 'none') return null;
      const c = rgba(s.backgroundColor);
      if (c[3] > 0) { layers.push(c); if (c[3] >= 1) break; }
    }
    return layers.reduceRight((under, top) => over(top, under), [255, 255, 255, 1]);
  };
  const lum = (c) => { const [r, g, b] = c.slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const texts = new Set();
  for (let n = walker.nextNode(); n && texts.size < 1500; n = walker.nextNode()) if (n.textContent.trim() && n.parentElement) texts.add(n.parentElement);
  const low = [], tiny = [], clipped = [];
  for (const el of texts) {
    if (!shown(el) || el.closest('[aria-hidden="true"],:disabled,script,style,noscript')) continue;
    const s = getComputedStyle(el), size = parseFloat(s.fontSize), bold = Number(s.fontWeight) >= 700;
    const color = rgba(s.color), behind = ground(el);
    if (color[3] > 0 && behind) {
      const r = ratio(over(color, behind), behind), large = size >= 24 || (bold && size >= 18.66);
      if (r < (large ? 2 : 3)) low.push(label(el) + ' ' + r.toFixed(1) + ':1');
    }
    if (size < 11) tiny.push(label(el) + ' ' + size + 'px');
    if (/hidden|clip/.test(s.overflowX) && el.scrollWidth > el.clientWidth + 1 && s.textOverflow !== 'ellipsis' && s.webkitLineClamp === 'none') clipped.push(label(el));
  }
  add('low-contrast', true, low);
  add('tiny-text', false, tiny);
  add('clipped-text', false, clipped);
  return out;
})()`;
