import { afterEach, describe, expect, it, vi } from 'vitest';
import { autoLayout, dotGrid, edgePath, fitCamera, mountCanvas, zoomAt, type Box, type CanvasCard } from '../app/workflows/canvas';

const INSETS = { top: 70, bottom: 124, side: 24 };

afterEach(() => {
  document.body.replaceChildren();
});

describe('the dotted background', () => {
  it('draws a fine grid every 16 px with a stronger dot every fourth, moving with the camera', () => {
    expect(dotGrid({ x: 10, y: -4, k: 1 })).toEqual({ minor: 16, major: 64, x: 10, y: -4, majorX: -14, majorY: -28 });
  });

  it('keeps the fine dots apart when zoomed out, and the strong ones on fine ones', () => {
    for (const k of [0.25, 0.4, 0.63, 1, 1.6]) {
      const grid = dotGrid({ x: 0, y: 0, k });
      expect(grid.minor).toBeGreaterThanOrEqual(10);
      expect(grid.major).toBe(grid.minor * 4);
      // A strong dot sits where a fine one does: the centres differ by whole fine steps.
      expect(((grid.major / 2 + grid.majorX) - (grid.minor / 2 + grid.x)) % grid.minor).toBeCloseTo(0);
    }
    expect(dotGrid({ x: 0, y: 0, k: 0.5 }).minor).toBe(16);
  });
});

describe('workflow canvas geometry', () => {
  it('lays out four per row', () => {
    const at = autoLayout(6);
    expect(at).toHaveLength(6);
    expect(at[0]).toEqual({ x: 0, y: 0 });
    expect(at[3]).toEqual({ x: 762, y: 0 });
    expect(at[5]).toEqual({ x: 254, y: 252 });
  });

  it('joins neighbours in a row with a curve from port to port', () => {
    // Out 5 px right of the first card, in 8 px left of the next, both 27 px below the top.
    expect(edgePath({ x: 0, y: 0, w: 196, h: 150 }, { x: 254, y: 0, w: 196, h: 150 })).toBe('M201 27 C229 27 218 27 246 27');
  });

  it('routes an arrow to the next row through the gap above it', () => {
    const path = edgePath({ x: 762, y: 0, w: 196, h: 150 }, { x: 0, y: 252, w: 196, h: 150 });
    // Out to the right (x = 963 + 22), down, along the gap at 252 − 34 = 218, and in from the left
    // (x = −8 − 22), each corner rounded with a radius of 14.
    expect(path).toBe('M963 27 H971 Q985 27 985 41 V204 Q985 218 971 218 H-16 Q-30 218 -30 232 V265 Q-30 279 -16 279 H-8');
  });

  it('bends an arrow to a card behind it on the same row', () => {
    expect(edgePath({ x: 254, y: 0, w: 196, h: 150 }, { x: 0, y: 20, w: 196, h: 150 })).toBe('M455 27 C595 27 -148 47 -8 47');
  });

  it('fits the boxes inside the insets', () => {
    const boxes: Box[] = autoLayout(10).map((p) => ({ ...p, w: 196, h: 150 }));
    for (const [width, height] of [[1000, 700], [1600, 900], [700, 1200]] as const) {
      const camera = fitCamera(boxes, width, height, INSETS);
      expect(camera.k).toBeGreaterThanOrEqual(0.4);
      expect(camera.k).toBeLessThanOrEqual(1.05);
      for (const box of boxes) {
        expect(box.y * camera.k + camera.y).toBeGreaterThanOrEqual(INSETS.top - 1e-9);
        expect((box.y + box.h) * camera.k + camera.y).toBeLessThanOrEqual(height - INSETS.bottom + 1e-9);
        expect(box.x * camera.k + camera.x).toBeGreaterThanOrEqual(INSETS.side - 1e-9);
        expect((box.x + box.w) * camera.k + camera.x).toBeLessThanOrEqual(width - INSETS.side + 1e-9);
      }
    }
    // One small card is not blown up past 105 %.
    expect(fitCamera([{ x: 0, y: 0, w: 196, h: 60 }], 1600, 900, INSETS).k).toBe(1.05);
  });

  it('zooms around the pointer', () => {
    const camera = { x: 40, y: 30, k: 1 };
    const next = zoomAt(camera, 300, 200, 1.5);
    expect(next.k).toBe(1.5);
    // The point of the drawing under the pointer stays under it.
    expect((300 - next.x) / next.k).toBeCloseTo((300 - camera.x) / camera.k);
    expect((200 - next.y) / next.k).toBeCloseTo((200 - camera.y) / camera.k);
    expect(camera).toEqual({ x: 40, y: 30, k: 1 });
    expect(zoomAt(camera, 0, 0, 10).k).toBe(1.8);
    expect(zoomAt(camera, 0, 0, 0.01).k).toBe(0.35);
  });
});

describe('mountCanvas', () => {
  const card = (id: string, title: string, automatic = false): CanvasCard => ({
    id,
    title,
    kind: automatic ? 'change' : 'document',
    automatic,
    render: () => {
      const el = document.createElement('div');
      el.className = 'wf-card';
      el.setAttribute('role', 'button');
      el.setAttribute('aria-label', title);
      return el;
    },
  });
  const options = () => ({
    cards: [card('start', 'Start'), card('merge_resolution', 'Merge resolution', true), card('design', 'Design'), card('done', 'Done')],
    layout: { design: { x: 600, y: 300 } },
    selected: null,
    showAutomatic: true,
    onSelect: vi.fn(),
    onMove: vi.fn(),
    onInsertAt: vi.fn(),
    onShowAutomatic: vi.fn(),
    onTidy: vi.fn(),
  });

  it('draws the cards in flow order with an arrow and a + button between each pair', () => {
    const host = document.createElement('section');
    document.body.appendChild(host);
    const o = options();
    mountCanvas(host, o);
    const focusable = [...host.querySelectorAll<HTMLElement>('.wf-card, .wf-plus')].map((el) => el.getAttribute('aria-label'));
    expect(focusable).toEqual(['Start', 'Add a step after Start', 'Merge resolution', 'Add a step after Merge resolution', 'Design', 'Add a step after Design', 'Done']);
    expect([...host.querySelectorAll('.wf-card')].every((el) => el.getAttribute('tabindex') === '0')).toBe(true);
    // A saved position wins over the rows; the others are laid out four per row.
    expect(host.querySelector<HTMLElement>('[data-card="design"]')!.style.left).toBe('600px');
    expect(host.querySelector<HTMLElement>('[data-card="merge_resolution"]')!.style.left).toBe('254px');
    // Arrows touching an automatic step are dashed.
    expect([...host.querySelectorAll('.wf-edge')].map((edge) => edge.classList.contains('wf-edge--auto'))).toEqual([true, true, false]);

    host.querySelectorAll<HTMLButtonElement>('.wf-plus')[1]!.click();
    expect(o.onInsertAt).toHaveBeenCalledWith(1, expect.any(HTMLButtonElement));
    host.querySelector<HTMLElement>('[data-card="design"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(o.onSelect).toHaveBeenCalledWith('design');
  });

  it('drags a card to a new place, also when the canvas is redrawn meanwhile', () => {
    const host = document.createElement('section');
    document.body.appendChild(host);
    const o = options();
    const canvas = mountCanvas(host, o);
    const design = () => host.querySelector<HTMLElement>('[data-card="design"]')!;
    const fire = (target: Element, type: string, x: number, y: number) =>
      target.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0 }));
    fire(design(), 'pointerdown', 100, 100);
    fire(host, 'pointermove', 130, 110);
    expect(design().style.left).toBe('630px');
    // A check result redraws the cards: the dragged one stays under the pointer.
    canvas.update({ ...o });
    expect(design().style.left).toBe('630px');
    fire(host, 'pointermove', 160, 120);
    fire(host, 'pointerup', 160, 120);
    expect(o.onMove).toHaveBeenCalledWith('design', 660, 320);
    // The click that ends a drag chooses nothing.
    design().click();
    expect(o.onSelect).not.toHaveBeenCalled();
  });

  it('lets a card’s own button take the focus, and a click anywhere on the card choose it', () => {
    const host = document.createElement('section');
    document.body.appendChild(host);
    const o = options();
    const withButton = (id: string, title: string): CanvasCard => ({
      id, title, kind: 'document', automatic: false,
      render: () => {
        const el = document.createElement('div');
        el.className = 'wf-card';
        const name = document.createElement('button');
        name.dataset.cardFocus = '';
        name.textContent = title;
        el.append(name, document.createElement('small'));
        return el;
      },
    });
    const canvas = mountCanvas(host, { ...o, cards: [withButton('start', 'Start'), withButton('design', 'Design'), withButton('done', 'Done')] });
    const design = host.querySelector<HTMLElement>('[data-card="design"]')!;
    expect(design.hasAttribute('tabindex')).toBe(false);
    expect(design.hasAttribute('role')).toBe(false);
    design.querySelector('small')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(o.onSelect).toHaveBeenLastCalledWith('design');
    // The focus stays on the button when the canvas is drawn again, and the selected one says so.
    design.querySelector('button')!.focus();
    canvas.update({ ...o, cards: [withButton('start', 'Start'), withButton('design', 'Design'), withButton('done', 'Done')], selected: 'design' });
    expect(document.activeElement?.textContent).toBe('Design');
    expect(document.activeElement?.getAttribute('aria-current')).toBe('true');
  });

  it('switches the automatic steps, tidies up and zooms from its own controls', () => {
    const host = document.createElement('section');
    document.body.appendChild(host);
    const o = options();
    const canvas = mountCanvas(host, o);
    const toggle = host.querySelector<HTMLInputElement>('input[role="switch"]')!;
    expect(toggle.checked).toBe(true);
    toggle.click();
    expect(o.onShowAutomatic).toHaveBeenCalledWith(false);
    [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Tidy up')!.click();
    expect(o.onTidy).toHaveBeenCalled();
    const zoom = host.querySelector('.wf-zoom__value')!;
    const before = zoom.textContent;
    host.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!.click();
    expect(zoom.textContent).not.toBe(before);
    canvas.update({ ...o, selected: 'design' });
    expect(host.querySelector('[data-card="design"]')!.classList.contains('wf-card--selected')).toBe(true);
    canvas.destroy();
  });
});
