// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { overlayScript, type OverlayCommand, type OverlayInit } from '../src/browser/overlay.ts';

// The server is built without DOM types; happy-dom provides these at run time.
declare const document: any;
declare const Element: any;
declare const window: any;
type ShadowRoot = any;
type ShadowRootInit = any;
type HTMLElement = any;
type HTMLImageElement = any;

type Overlay = (command: OverlayCommand) => Promise<void>;
const INIT: OverlayInit = { agentName: 'Mira', portrait: null, waitingLabel: 'Waiting for you' };

let roots: ShadowRoot[];
let realAttach: typeof Element.prototype.attachShadow;

function load(init: OverlayInit = INIT): { overlay: Overlay; root: () => ShadowRoot; host: () => HTMLElement } {
  new Function(overlayScript(init))();
  const overlay = (globalThis as unknown as { __orqOverlay: Overlay }).__orqOverlay;
  return { overlay, root: () => roots[0]!, host: () => roots[0]!.host as HTMLElement };
}
const bubble = (root: ShadowRoot) => root.querySelector('.bubble')!;

beforeEach(() => {
  vi.useFakeTimers();
  roots = [];
  realAttach = Element.prototype.attachShadow;
  // The overlay's root is closed; keep a handle on it so the test can look inside.
  Element.prototype.attachShadow = function (this: unknown, options: ShadowRootInit) {
    const root = realAttach.call(this, options);
    roots.push(root);
    return root;
  };
  document.documentElement.innerHTML = '<head></head><body><p>page</p></body>';
  delete (globalThis as Record<string, unknown>).__orqOverlay;
});
afterEach(() => {
  Element.prototype.attachShadow = realAttach;
  vi.useRealTimers();
});

describe('the overlay', () => {
  it('renders in a closed shadow root that ignores the mouse', () => {
    const { host } = load();
    expect(roots).toHaveLength(1);
    expect(host().shadowRoot).toBeNull();
    expect(host().style.pointerEvents).toBe('none');
    expect(host().style.zIndex).toBe('2147483647');
    // Not part of the page the agent reads: no name or bubble in its snapshot.
    expect(host().getAttribute('aria-hidden')).toBe('true');
  });

  it('shows the name, and the initial while the portrait cannot be drawn', async () => {
    // The drawn portrait needs a real browser: browserOverlay.e2e.test.ts.
    const { root } = load({ ...INIT, portrait: 'data:image/png;base64,AAAA' });
    await vi.advanceTimersByTimeAsync(0);
    expect(root().querySelector('.cursor .name')!.textContent).toBe('Mira');
    expect(root().querySelector('.cursor .face')!.textContent).toBe('M');
    expect(root().querySelector('img')).toBeNull();
  });

  it('a name with markup stays text', () => {
    const { root } = load({ ...INIT, agentName: '<b>x</b>' });
    expect(root().querySelector('.cursor b')).toBeNull();
    expect(root().querySelector('.cursor')!.textContent).toContain('<b>x</b>');
  });

  it('a message types in and then fades', async () => {
    const { overlay, root } = load();
    await overlay({ kind: 'say', text: 'Hello there' });
    const shown: string[] = [];
    for (let i = 0; i < 11; i++) {
      vi.advanceTimersByTime(40);
      shown.push(bubble(root()).textContent ?? '');
    }
    expect(shown[0]!.length).toBeLessThan(shown[10]!.length);
    expect(bubble(root()).textContent).toBe('Hello there');
    expect(bubble(root()).hidden).toBe(false);
    vi.advanceTimersByTime(6000);
    expect(bubble(root()).hidden).toBe(true);
  });

  it('a new message replaces the current one', async () => {
    const { overlay, root } = load();
    await overlay({ kind: 'say', text: 'First message' });
    vi.advanceTimersByTime(100);
    await overlay({ kind: 'say', text: 'Second' });
    vi.advanceTimersByTime(2000);
    expect(bubble(root()).textContent).toBe('Second');
  });

  it('pointing keeps the bubble shown', async () => {
    const { overlay, root } = load();
    const moved = overlay({ kind: 'point', x: 100, y: 80, text: 'Click Create' });
    vi.advanceTimersByTime(1000);
    await moved;
    vi.advanceTimersByTime(30_000);
    expect(bubble(root()).hidden).toBe(false);
    expect(bubble(root()).textContent).toBe('Click Create');
  });

  it('a move finishes when the glide has', async () => {
    const { overlay } = load();
    let done = false;
    void overlay({ kind: 'move', x: 10, y: 10 }).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(done).toBe(true);
  });

  it('waiting shows the label until it ends', async () => {
    const { overlay, root } = load();
    await overlay({ kind: 'waiting', on: true });
    vi.advanceTimersByTime(60_000);
    expect(root().querySelector('.waiting')!.hidden).toBe(false);
    expect(root().querySelector('.waiting')!.textContent).toBe('Waiting for you');
    await overlay({ kind: 'waiting', on: false });
    expect(root().querySelector('.waiting')!.hidden).toBe(true);
  });

  it('hides everything for a screenshot', async () => {
    const { overlay, host } = load();
    await overlay({ kind: 'hidden', on: true });
    expect(host().style.visibility).toBe('hidden');
    await overlay({ kind: 'hidden', on: false });
    expect(host().style.visibility).toBe('visible');
  });

  it('the corner badge stays after a message fades', async () => {
    const { overlay, root } = load();
    await overlay({ kind: 'say', text: 'Hi' });
    vi.advanceTimersByTime(10_000);
    expect(root().querySelector('.badge')!.textContent).toContain('Mira');
  });

  it('stays out of embedded frames, which never get its commands', () => {
    const top = Object.getOwnPropertyDescriptor(window, 'top');
    Object.defineProperty(window, 'top', { value: {}, configurable: true });
    try {
      new Function(overlayScript(INIT))();
    } finally {
      if (top) Object.defineProperty(window, 'top', top);
      else delete window.top;
    }
    expect(roots).toHaveLength(0);
    expect((globalThis as Record<string, unknown>).__orqOverlay).toBeUndefined();
  });

  it('loading twice keeps one overlay', () => {
    load();
    load();
    expect(roots).toHaveLength(1);
  });
});
