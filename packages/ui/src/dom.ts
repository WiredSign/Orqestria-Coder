/**
 * Minimal DOM builder. All text goes through textContent, never innerHTML, so card titles,
 * agent names and project names cannot inject markup (ContentTrail needed dedicated XSS
 * tests for its string-built board HTML: BoardAvatarNameXssTest, board-inline-handler-xss).
 */
type Attrs = Record<string, string | number | boolean | null | undefined>;
type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') el.className = String(value);
    else if (key === 'style') el.setAttribute('style', String(value));
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  append(el, ...children);
  return el;
}

export function append(parent: Node, ...children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    parent.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
}

export function icon(name: string, extraClass = ''): HTMLElement {
  return h('i', { class: `bx ${name}${extraClass ? ` ${extraClass}` : ''}`, 'aria-hidden': 'true' });
}

/** Viewport position of a mouse, pointer or touch event, or null when it has none. */
export function eventPoint(event: Event | null | undefined): { x: number; y: number } | null {
  if (!event) return null;
  const touch = 'touches' in event ? ((event as TouchEvent).touches[0] ?? (event as TouchEvent).changedTouches[0]) : undefined;
  const source = touch ?? (event as MouseEvent);
  return typeof source.clientX === 'number' ? { x: source.clientX, y: source.clientY } : null;
}

export function initial(name: string): string {
  return (name.trim().charAt(0) || '?').toUpperCase();
}

/** Accent-insensitive normalisation used by the project search (ported from initSidebarWorkspaceSearch). */
export function normalizeText(text: string): string {
  return (text || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}
