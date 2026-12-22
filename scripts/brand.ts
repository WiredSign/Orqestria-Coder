/**
 * Writes the Orqestria logo, favicon and app icons into packages/ui/assets from the source images
 * in img/ (orqestria-logo.png: mark and wordmark; orqestria-fav.png: the round mark alone).
 * Run `npm run brand` after the logo changes, then build the UI.
 *
 * The sources are trimmed to what is visible, then scaled down by area averaging in premultiplied
 * alpha, which keeps edges clean at any ratio. pngjs comes from the e2e workspace.
 *
 *   assets/brand/orqestria-logo.png      wordmark for the sidebar, 2x of 36px tall
 *   assets/brand/orqestria-name.png      the name without the mark, for the start screen, 2x of 28px tall
 *   assets/brand/orqestria-mark.png      mark for the collapsed sidebar, 2x of 32px
 *   assets/brand/orqestria-splash.png    mark for the start screen (assets/splash.css), 2x of 96px
 *   assets/favicon.ico                   16, 32 and 48px
 *   assets/apple-touch-icon.png          180px on white (iOS and Safari's Add to Dock round it)
 *   assets/brand/icon-{192,512}.png      app icons (manifest.webmanifest, purpose "any")
 *   assets/brand/icon-maskable-*.png     app icons on white, mark inside the maskable safe zone
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS = join(ROOT, 'packages/ui/assets');
const BRAND = join(ASSETS, 'brand');
const WHITE: Rgb = [1, 1, 1];

type Rgb = [number, number, number];
/** Premultiplied RGBA, 0..1. */
interface Image { w: number; h: number; px: Float64Array }

function load(file: string): Image {
  const { width: w, height: h, data } = PNG.sync.read(readFileSync(file));
  const px = new Float64Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const a = data[i * 4 + 3]! / 255;
    for (let c = 0; c < 3; c++) px[i * 4 + c] = (data[i * 4 + c]! / 255) * a;
    px[i * 4 + 3] = a;
  }
  return { w, h, px };
}

function encode(img: Image): Buffer {
  const png = new PNG({ width: img.w, height: img.h });
  for (let i = 0; i < img.w * img.h; i++) {
    const a = Math.min(1, img.px[i * 4 + 3]!);
    for (let c = 0; c < 3; c++) png.data[i * 4 + c] = a > 0 ? Math.round(Math.min(1, img.px[i * 4 + c]! / a) * 255) : 0;
    png.data[i * 4 + 3] = Math.round(a * 255);
  }
  return PNG.sync.write(png, { colorType: 6 });
}

/** The box around every pixel that is more than faintly visible. */
function visibleBounds(img: Image): { x: number; y: number; w: number; h: number } {
  let minX = img.w, minY = img.h, maxX = -1, maxY = -1;
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      if (img.px[(y * img.w + x) * 4 + 3]! <= 0.03) continue;
      minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    }
  }
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/** A w×h window of img at (x0, y0); outside the image it is transparent. */
function crop(img: Image, x0: number, y0: number, w: number, h: number): Image {
  const px = new Float64Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sx = x + x0, sy = y + y0;
      if (sx < 0 || sy < 0 || sx >= img.w || sy >= img.h) continue;
      px.set(img.px.subarray((sy * img.w + sx) * 4, (sy * img.w + sx) * 4 + 4), (y * w + x) * 4);
    }
  }
  return { w, h, px };
}

/** Area-average resampling along one axis. */
function resampleAxis(img: Image, length: number, horizontal: boolean): Image {
  const inLength = horizontal ? img.w : img.h;
  const across = horizontal ? img.h : img.w;
  const w = horizontal ? length : img.w, h = horizontal ? img.h : length;
  const px = new Float64Array(w * h * 4);
  const scale = inLength / length;
  for (let o = 0; o < length; o++) {
    const start = o * scale, end = (o + 1) * scale;
    for (let k = 0; k < across; k++) {
      const out = horizontal ? (k * w + o) * 4 : (o * w + k) * 4;
      for (let i = Math.floor(start); i < Math.min(Math.ceil(end), inLength); i++) {
        const weight = (Math.min(end, i + 1) - Math.max(start, i)) / scale;
        const src = horizontal ? (k * img.w + i) * 4 : (i * img.w + k) * 4;
        for (let c = 0; c < 4; c++) px[out + c]! += img.px[src + c]! * weight;
      }
    }
  }
  return { w, h, px };
}

const resize = (img: Image, w: number, h: number): Image => resampleAxis(resampleAxis(img, w, true), h, false);

/** img scaled to `size` and centred on a canvas×canvas square, over a solid colour if given. */
function icon(img: Image, canvas: number, size: number, background?: Rgb): Image {
  const offset = Math.round((canvas - size) / 2);
  const out = crop(resize(img, size, size), -offset, -offset, canvas, canvas);
  if (background) {
    for (let i = 0; i < canvas * canvas; i++) {
      const a = out.px[i * 4 + 3]!;
      for (let c = 0; c < 3; c++) out.px[i * 4 + c]! += background[c]! * (1 - a);
      out.px[i * 4 + 3] = 1;
    }
  }
  return out;
}

/** An .ico with PNG-compressed entries (every current browser reads them). */
function ico(entries: Array<{ size: number; png: Buffer }>): Buffer {
  const header = Buffer.alloc(6 + 16 * entries.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  let offset = header.length;
  entries.forEach(({ size, png }, i) => {
    const at = 6 + 16 * i;
    header.writeUInt8(size % 256, at);
    header.writeUInt8(size % 256, at + 1);
    header.writeUInt16LE(1, at + 4);
    header.writeUInt16LE(32, at + 6);
    header.writeUInt32LE(png.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...entries.map((e) => e.png)]);
}

function write(file: string, data: Buffer, note: string): void {
  writeFileSync(file, data);
  console.log(`${file.slice(ROOT.length + 1)}  ${note}`);
}

mkdirSync(BRAND, { recursive: true });

// Wordmark: 4 source pixels of room on each side so no edge is cut while scaling.
const logo = load(join(ROOT, 'img/orqestria-logo.png'));
const lb = visibleBounds(logo);
const wordmark = crop(logo, lb.x - 4, lb.y - 4, lb.w + 8, lb.h + 8);
const wordmarkWidth = Math.round((wordmark.w * 72) / wordmark.h);
write(join(BRAND, 'orqestria-logo.png'), encode(resize(wordmark, wordmarkWidth, 72)), `${wordmarkWidth}×72`);

// Name: the wordmark right of the first clear column after the mark.
const clear = (x: number) => Array.from({ length: logo.h }, (_, y) => logo.px[(y * logo.w + x) * 4 + 3]!).every((a) => a <= 0.03);
let gap = lb.x;
while (!clear(gap)) gap++;
const text = crop(logo, gap, 0, logo.w - gap, logo.h);
const tb = visibleBounds(text);
const name = crop(text, tb.x - 4, tb.y - 4, tb.w + 8, tb.h + 8);
const nameWidth = Math.round((name.w * 56) / name.h);
write(join(BRAND, 'orqestria-name.png'), encode(resize(name, nameWidth, 56)), `${nameWidth}×56`);

// Mark: the square around the circle.
const fav = load(join(ROOT, 'img/orqestria-fav.png'));
const fb = visibleBounds(fav);
const side = Math.max(fb.w, fb.h);
const mark = crop(fav, Math.round(fb.x + fb.w / 2 - side / 2), Math.round(fb.y + fb.h / 2 - side / 2), side, side);
write(join(BRAND, 'orqestria-mark.png'), encode(resize(mark, 64, 64)), '64×64');
write(join(BRAND, 'orqestria-splash.png'), encode(resize(mark, 192, 192)), '192×192');

write(join(ASSETS, 'favicon.ico'), ico([16, 32, 48].map((size) => ({ size, png: encode(resize(mark, size, size)) }))), '16, 32, 48');
write(join(ASSETS, 'apple-touch-icon.png'), encode(icon(mark, 180, 144, WHITE)), '180×180 on white');
for (const size of [192, 512]) {
  // A little room around the circle, as desktop icons have; the maskable safe zone is the middle 80%.
  write(join(BRAND, `icon-${size}.png`), encode(icon(mark, size, Math.round(size * 0.88))), `${size}×${size}`);
  write(join(BRAND, `icon-maskable-${size}.png`), encode(icon(mark, size, Math.round(size * 0.7), WHITE)), `${size}×${size} maskable on white`);
}
