/**
 * The agent's presence on a page it controls: a cursor with its portrait and name, a see-through
 * bubble that types out what it says, and a badge in the corner of the tab. The script runs in an
 * isolated world, so page scripts cannot see it, and renders into a closed shadow root that lets
 * every click through to the page.
 */

// The server is built without DOM types; the page-side code below gets loose local ones.
declare const document: any;
declare const window: any;
type HTMLElement = any;
type ShadowRoot = any;

export interface OverlayInit {
  agentName: string;
  /** A base64 data URL of a PNG, JPEG or WebP; the page cannot load the runtime's own image URLs. */
  portrait: string | null;
  /** The translated "waiting for you" label. */
  waitingLabel: string;
}

export type OverlayCommand =
  | { kind: 'move'; x: number; y: number }
  | { kind: 'click'; x: number; y: number }
  | { kind: 'say'; text: string }
  | { kind: 'point'; x: number; y: number; text: string }
  | { kind: 'waiting'; on: boolean }
  | { kind: 'hidden'; on: boolean };

export const OVERLAY_WORLD = 'orqestria-overlay';

const GLIDE_MS = 420;
const TYPE_MS = 35;
const FADE_AFTER_MS = 3000;

const STYLE = `
:host { all: initial; }
.cursor { position: fixed; left: 0; top: 0; display: flex; align-items: flex-start; gap: 0;
  transition: transform ${GLIDE_MS}ms cubic-bezier(.22,.8,.3,1); will-change: transform; }
.arrow { width: 22px; height: 24px; margin: -2px 0 0 -2px; overflow: visible;
  filter: drop-shadow(0 2px 5px rgba(76,52,230,.45)) drop-shadow(0 1px 1px rgba(0,0,0,.25)); }
/* The name card is the Orqestria app's own AI cursor card (packages/ui/src/aiGuide.css). */
.chip, .badge { display: inline-flex; align-items: center; gap: 8px; padding: 4px 16px 4px 4px; white-space: nowrap;
  background: rgba(255,255,255,.85); -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px);
  border: 1px solid rgba(255,255,255,.5); border-radius: 12px;
  box-shadow: 0 8px 30px rgba(0,0,0,.08), 0 0 0 1px rgba(139,92,246,.1) inset; }
.chip { margin: 22px 0 0 2px; }
.name { font: 700 13px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif; letter-spacing: -.3px;
  background: linear-gradient(135deg, #4f46e5 0%, #7c3aed 100%); -webkit-background-clip: text; background-clip: text;
  -webkit-text-fill-color: transparent; color: #4f46e5; }
.face { width: 26px; height: 26px; border-radius: 8px; object-fit: cover; flex: none; overflow: hidden;
  background: #fff; box-shadow: 0 2px 8px rgba(139,92,246,.15); color: #6d28d9;
  display: inline-grid; place-items: center; font: 700 12px/1 system-ui, -apple-system, "Segoe UI", sans-serif; }
.bubble, .waiting { position: absolute; left: 24px; top: 64px; width: max-content; max-width: 280px; padding: 9px 13px;
  border-radius: 4px 14px 14px 14px; color: #1e1b4b; background: rgba(255,255,255,.82);
  -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px);
  border: 1px solid rgba(255,255,255,.5); box-shadow: 0 8px 30px rgba(0,0,0,.1), 0 0 0 1px rgba(139,92,246,.12) inset;
  font: 13px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; white-space: pre-wrap;
  transition: opacity 400ms ease; }
.waiting { background: linear-gradient(135deg, #6366f1, #7c3aed); color: #fff; font-weight: 600;
  animation: breathe 1.8s ease-in-out infinite; }
@keyframes breathe { 50% { box-shadow: 0 0 0 6px rgba(118,96,255,.18), 0 8px 24px rgba(0,0,0,.18); } }
[hidden] { display: none !important; }
.ripple { position: fixed; width: 30px; height: 30px; margin: -15px 0 0 -15px; border-radius: 50%;
  border: 2px solid rgba(118,96,255,.95); animation: ripple 420ms ease-out forwards; }
@keyframes ripple { from { transform: scale(.3); opacity: 1; } to { transform: scale(1.7); opacity: 0; } }
.badge { position: fixed; right: 14px; bottom: 14px; margin: 0; opacity: .94; }
`;

/** Source for the isolated world. It defines `globalThis.__orqOverlay(command)` once. */
export function overlayScript(init: OverlayInit): string {
  return `(${overlayMain.toString()})(${JSON.stringify(init)}, ${JSON.stringify(STYLE)}, ${GLIDE_MS}, ${TYPE_MS}, ${FADE_AFTER_MS});`;
}

// Runs inside the page's isolated world: it may use only the DOM, nothing from this module.
function overlayMain(init: OverlayInit, style: string, glideMs: number, typeMs: number, fadeAfterMs: number): void {
  const g = globalThis as unknown as { __orqOverlay?: (command: OverlayCommand) => Promise<void> };
  // The script reaches every frame, but commands go only to the top one: an embedded frame's
  // copy would sit still as a second cursor.
  if (g.__orqOverlay || window.top !== window) return;

  let host: HTMLElement | null = null;
  let root: ShadowRoot | null = null;
  let cursor: HTMLElement;
  let bubble: HTMLElement;
  let waiting: HTMLElement;
  let typing: ReturnType<typeof setInterval> | undefined;
  let fading: ReturnType<typeof setTimeout> | undefined;
  let x = Math.round((window.innerWidth || 800) / 2);
  let y = Math.round((window.innerHeight || 600) / 2);

  const el = (tag: string, cls: string, text?: string): HTMLElement => {
    const node = document.createElement(tag);
    node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const face = (): HTMLElement => {
    const node = el('span', 'face', (init.agentName.trim()[0] ?? '?').toUpperCase());
    // Drawn from its bytes: a page's img-src blocks an <img>, even with a data URL.
    // Until it is drawn, or if it cannot be, the initial stays.
    if (init.portrait) void draw(init.portrait).then((canvas) => node.replaceWith(canvas), () => {});
    return node;
  };
  const draw = async (dataUrl: string): Promise<HTMLElement> => {
    const bytes = Uint8Array.from(window.atob(dataUrl.slice(dataUrl.indexOf(',') + 1)), (c: string) => c.charCodeAt(0));
    // Three times the 26px face, for sharp screens; the height follows the picture.
    const bitmap = await window.createImageBitmap(new Blob([bytes]), { resizeWidth: 78, resizeQuality: 'high' });
    const canvas = el('canvas', 'face');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    return canvas;
  };
  const person = (cls: string): HTMLElement => {
    const chip = el('span', cls);
    chip.append(face(), el('span', 'name', init.agentName));
    return chip;
  };

  const mount = (): void => {
    if (host?.isConnected) return;
    if (!host) {
      host = document.createElement('orqestria-overlay');
      // Not part of the page the agent reads: its name and bubble stay out of the snapshot.
      host.setAttribute('aria-hidden', 'true');
      host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;visibility:visible;';
      root = host.attachShadow({ mode: 'closed' });
      // A page's style-src blocks inline <style> even inside a closed shadow root.
      // Keep our styles in a constructed sheet: the page's CSP stays intact and
      // the entire presence (not just the SVG) keeps its layout on restrictive pages.
      const css = new window.CSSStyleSheet();
      css.replaceSync(style);
      root.adoptedStyleSheets = [css];
      cursor = el('div', 'cursor');
      const arrow = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      arrow.setAttribute('class', 'arrow');
      arrow.setAttribute('viewBox', '0 0 22 24');
      arrow.setAttribute('width', '22');
      arrow.setAttribute('height', '24');
      // No innerHTML: pages that require Trusted Types would refuse it.
      const svg = (tag: string, attrs: Record<string, string>) => {
        const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
        for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
        return node;
      };
      const gradient = svg('linearGradient', { id: 'orq-cursor-fill', x1: '0', y1: '0', x2: '1', y2: '1' });
      gradient.append(svg('stop', { offset: '0', 'stop-color': '#9a8cff' }), svg('stop', { offset: '1', 'stop-color': '#4c34e6' }));
      const defs = svg('defs', {});
      defs.append(gradient);
      // A rounded pointer: the tip at the top left is where the agent acts.
      arrow.append(defs, svg('path', {
        d: 'M2.6 1.4 C1.8 1 .9 1.6 1 2.5 L2.9 20.6 C3 21.6 4.3 22 4.9 21.2 L9.3 15.6 C9.6 15.2 10.1 15 10.6 15 L17.7 15.1 C18.7 15.1 19.2 13.9 18.5 13.2 Z',
        fill: 'url(#orq-cursor-fill)', stroke: '#fff', 'stroke-width': '1.6', 'stroke-linejoin': 'round',
      }));
      bubble = el('div', 'bubble');
      bubble.hidden = true;
      waiting = el('div', 'waiting', init.waitingLabel);
      waiting.hidden = true;
      cursor.append(arrow, person('chip'), bubble, waiting);
      cursor.style.transform = `translate(${x}px, ${y}px)`;
      root.append(cursor, person('badge'));
    }
    (document.documentElement ?? document).appendChild(host);
  };

  const glide = (toX: number, toY: number): Promise<void> => {
    mount();
    x = Math.round(toX);
    y = Math.round(toY);
    cursor.style.transform = `translate(${x}px, ${y}px)`;
    return new Promise((done) => setTimeout(done, glideMs));
  };

  const say = (text: string, sticky: boolean): void => {
    mount();
    clearInterval(typing);
    clearTimeout(fading);
    bubble.textContent = '';
    bubble.hidden = false;
    let shown = 0;
    typing = setInterval(() => {
      shown += 1;
      bubble.textContent = text.slice(0, shown);
      if (shown < text.length) return;
      clearInterval(typing);
      if (!sticky) fading = setTimeout(() => (bubble.hidden = true), fadeAfterMs);
    }, typeMs);
  };

  g.__orqOverlay = async (command: OverlayCommand): Promise<void> => {
    mount();
    switch (command.kind) {
      case 'move':
        return glide(command.x, command.y);
      case 'click': {
        await glide(command.x, command.y);
        const ripple = el('div', 'ripple');
        ripple.style.left = `${x}px`;
        ripple.style.top = `${y}px`;
        root!.append(ripple);
        setTimeout(() => ripple.remove(), 400);
        return;
      }
      case 'say':
        say(command.text, false);
        return;
      case 'point':
        say(command.text, true);
        return glide(command.x, command.y);
      case 'waiting':
        waiting.hidden = !command.on;
        if (command.on) bubble.hidden = true;
        return;
      case 'hidden':
        host!.style.visibility = command.on ? 'hidden' : 'visible';
        return;
    }
  };

  if (document.documentElement) mount();
  else document.addEventListener('DOMContentLoaded', mount, { once: true });
}
