/**
 * The delete and archive drop zones that rise from the bottom of the screen while a card is
 * dragged — ported from ContentTrail task-board/index.blade.php (markup 1310-1325, showDropZones /
 * hideDropZones / checkDropZonesHit / onDragMouseMove 4546-4605). The zones are hit-tested by the
 * pointer position, as in ContentTrail, so dropping on one never reorders a list.
 */
import { eventPoint as pointOf, h, icon } from '../dom';
import type { Messages } from '../i18n';

export type DropZone = 'trash' | 'archive';

interface Zone {
  el: HTMLElement;
  label: HTMLElement;
  text: () => { idle: string; hover: string };
}

export class DropZones {
  readonly el: HTMLElement;
  private readonly zones = new Map<DropZone, Zone>();
  private over: DropZone | null = null;
  private readonly onMove = (event: Event) => {
    const point = pointOf(event);
    if (point) this.check(point.x, point.y);
  };

  constructor(private readonly messages: () => Messages, enabled: { trash: boolean; archive: boolean }) {
    this.el = h('div', { class: 'drop-zones-container', 'aria-hidden': 'true' });
    const make = (kind: DropZone, iconName: string, text: Zone['text']) => {
      const label = h('span', { class: `${kind}-label` }, text().idle);
      const el = h('div', { class: `${kind}-drop-zone`, 'data-zone': kind }, h('div', { class: `${kind}-icon` }, icon(iconName)), label);
      this.zones.set(kind, { el, label, text });
      this.el.appendChild(el);
    };
    if (enabled.trash) make('trash', 'bx-trash', () => ({ idle: this.messages().removal.trashLabel, hover: this.messages().removal.trashHover }));
    if (enabled.archive) make('archive', 'bx-archive-in', () => ({ idle: this.messages().removal.archiveLabel, hover: this.messages().removal.archiveHover }));
  }

  get visible(): boolean {
    return this.el.classList.contains('visible');
  }

  /** onStart: the zones rise and follow the pointer. */
  show(): void {
    this.reset();
    this.el.classList.add('visible');
    document.addEventListener('pointermove', this.onMove);
    document.addEventListener('mousemove', this.onMove);
    document.addEventListener('touchmove', this.onMove, { passive: true });
  }

  /** onEnd: the zones sink; returns the zone the card was released over, if any. */
  release(event?: Event | null): DropZone | null {
    if (!this.visible) return null;
    const point = pointOf(event);
    if (point) this.check(point.x, point.y);
    const zone = this.over;
    this.hide();
    return zone;
  }

  hide(): void {
    document.removeEventListener('pointermove', this.onMove);
    document.removeEventListener('mousemove', this.onMove);
    document.removeEventListener('touchmove', this.onMove);
    this.el.classList.remove('visible');
    this.reset();
  }

  /** Re-reads the labels after a language change. */
  refreshTexts(): void {
    for (const [kind, zone] of this.zones) zone.label.textContent = this.over === kind ? zone.text().hover : zone.text().idle;
  }

  private check(x: number, y: number): void {
    let hit: DropZone | null = null;
    for (const [kind, zone] of this.zones) {
      const r = zone.el.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) hit = kind;
    }
    if (hit === this.over) return;
    this.over = hit;
    for (const [kind, zone] of this.zones) {
      zone.el.classList.toggle('drag-over', kind === hit);
      zone.label.textContent = kind === hit ? zone.text().hover : zone.text().idle;
    }
    if (hit && typeof navigator.vibrate === 'function') navigator.vibrate(50);
  }

  private reset(): void {
    this.over = null;
    for (const zone of this.zones.values()) {
      zone.el.classList.remove('drag-over');
      zone.label.textContent = zone.text().idle;
    }
  }
}
