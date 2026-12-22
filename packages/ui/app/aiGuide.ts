/**
 * ContentTrail's AI ghost cursor (partials/ai-ghost-cursor.blade.php): when a reply ends a
 * sentence with a magic tag such as `[>#nav-git]`, a cursor carrying the speaker's portrait and
 * name flies from the composer to that element on an S-curve, opens the folded menu group (or All
 * functions, for an item the sidebar hides) on its way, highlights the element and circles it with
 * a "C". The tags and the element list come from
 * the reply's prompt (server chatFrame.ts UI_GUIDE_RULES).
 */

const GUIDE_TAG = /\[>([^\]]+)\]/g;
/** Only an element id: the tag comes from model output and goes to querySelector. */
const ID_SELECTOR = /^#[A-Za-z][\w-]*$/;
const NARROW = '(max-width: 760px)';
const OFFSCREEN = -200;

/** The elements a reply points at, in order, as `#id` selectors. */
export function guideTargets(content: string): string[] {
  return [...content.matchAll(GUIDE_TAG)].map((match) => match[1]!.trim()).filter((selector) => ID_SELECTOR.test(selector));
}

/** Protocol markers are not reply content: hide them in display, copy and read-aloud alike. */
export function stripReplyControlTags(content: string): string {
  return content.replace(GUIDE_TAG, '').replace(/<!--\s*GOAL_[A-Z_]*\s*(?:-->|$)/g, ''); // keyword-ok: native reply protocol markers, not interpretation of prose.
}

interface GuideTask {
  selector: string;
  agentName: string;
  agentAvatarUrl: string | null;
}

export class AiGuide {
  private cursor: HTMLElement | null = null;
  private avatarImg: HTMLImageElement | null = null;
  private nameSpan: HTMLElement | null = null;
  private currentX = OFFSCREEN;
  private currentY = OFFSCREEN;
  private isAnimating = false;
  private readonly queue: GuideTask[] = [];

  constructor(private readonly o: { fallbackAvatar: string }) {}

  /** Adds a UI navigation request to the queue, when its element is on the screen. */
  showMeWhere(selector: string, agentName: string, agentAvatarUrl: string | null): void {
    if (!ID_SELECTOR.test(selector) || !document.querySelector(selector)) return;
    this.queue.push({ selector, agentName, agentAvatarUrl });
    void this.processQueue();
  }

  private async processQueue(): Promise<void> {
    if (this.isAnimating || this.queue.length === 0) return;
    this.isAnimating = true;
    const task = this.queue.shift()!;
    await this.executeShowMeWhere(task);
    this.isAnimating = false;
    if (this.queue.length > 0) {
      // Wait briefly before moving to the next element.
      setTimeout(() => void this.processQueue(), 600);
    } else {
      setTimeout(() => {
        if (this.queue.length === 0) this.hideCursor();
      }, 1500);
    }
  }

  private async executeShowMeWhere({ selector, agentName, agentAvatarUrl }: GuideTask): Promise<void> {
    const cursor = this.ensureCursor();
    this.nameSpan!.textContent = agentName;
    this.avatarImg!.src = agentAvatarUrl ?? this.o.fallbackAvatar;
    this.avatarImg!.classList.toggle('is-portrait', Boolean(agentAvatarUrl));
    cursor.style.opacity = '1';

    const found = document.querySelector<HTMLElement>(selector);
    if (!found) return;
    // A menu item hidden from the sidebar is listed in All functions: the cursor opens it and points there.
    const allFunctions = found.closest('[hidden]') ? document.querySelector<HTMLElement>('#all-functions') : null;
    // On a small screen the menu is a drawer: open it first.
    const drawer = (allFunctions ?? found).closest('#cai-sidebar') && window.matchMedia?.(NARROW).matches && document.querySelector<HTMLElement>('.cai-app')?.dataset.sidebarSize === 'sm'
      ? document.querySelector<HTMLElement>('.cai-menu-btn--topbar[data-sidebar-toggle]')
      : null;
    if (drawer) await this.clickOn(drawer);
    if (allFunctions) await this.clickOn(allFunctions);
    const targetEl = allFunctions
      ? [...document.querySelectorAll<HTMLElement>('.cai-functions[open] a')].find((a) => a.getAttribute('href') === found.getAttribute('href'))
      : found;
    if (!targetEl) return;
    // The hidden menu opens itself: a target in a folded menu group opens that group.
    const groupToggle = targetEl.closest('.cai-nav__group')?.querySelector<HTMLElement>('.cai-nav__title');
    if (groupToggle?.getAttribute('aria-expanded') === 'false') await this.clickOn(groupToggle);

    targetEl.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    await sleep(300);
    await this.moveToElement(targetEl);

    targetEl.classList.add('ai-guide-target');
    await this.drawCShape(this.currentX, this.currentY);
    setTimeout(() => targetEl.classList.remove('ai-guide-target'), 2500);
  }

  private async clickOn(el: HTMLElement): Promise<void> {
    await this.moveToElement(el);
    await sleep(300);
    el.click();
    await sleep(400);
  }

  private moveToElement(el: HTMLElement): Promise<void> {
    return new Promise((resolve) => {
      const cursor = this.cursor!;
      // A modal dialog is drawn above the page, so the cursor moves into the dialog it points into.
      const layer = el.closest('dialog') ?? document.body;
      if (cursor.parentElement !== layer) layer.append(cursor);
      const rect = el.getBoundingClientRect();
      const targetX = rect.left + rect.width / 2;
      const targetY = rect.top + rect.height / 2;

      // Coming from off screen, it starts at the chat's composer.
      if (this.currentX === OFFSCREEN && this.currentY === OFFSCREEN) {
        const chatInput = document.querySelector('.hub-input__text');
        if (chatInput) {
          const chatRect = chatInput.getBoundingClientRect();
          this.currentX = chatRect.left + chatRect.width / 2;
          this.currentY = chatRect.top + chatRect.height / 2;
        } else {
          this.currentX = window.innerWidth * 0.5;
          this.currentY = window.innerHeight;
        }
        cursor.style.transform = `translate(${this.currentX}px, ${this.currentY}px)`;
      }

      const startX = this.currentX;
      const startY = this.currentY;
      // An S-curve (cubic Bézier) between the start and the target.
      const dx = targetX - startX;
      const dy = targetY - startY;
      const distance = Math.sqrt(dx * dx + dy * dy) || 1;
      // The perpendicular that bends the curve.
      const perpX = -dy / distance;
      const perpY = dx / distance;
      const curveStrength = Math.min(distance * 0.3, 150);
      const p1x = startX + dx * 0.33 + perpX * curveStrength;
      const p1y = startY + dy * 0.33 + perpY * curveStrength;
      const p2x = startX + dx * 0.66 - perpX * curveStrength;
      const p2y = startY + dy * 0.66 - perpY * curveStrength;

      const duration = reducedMotion() ? 0 : 1200;
      const startTime = performance.now();
      const animate = (now: number) => {
        const t = duration ? Math.min((now - startTime) / duration, 1) : 1;
        const e = ease(t);
        const mt = 1 - e;
        const x = mt * mt * mt * startX + 3 * mt * mt * e * p1x + 3 * mt * e * e * p2x + e * e * e * targetX;
        const y = mt * mt * mt * startY + 3 * mt * mt * e * p1y + 3 * mt * e * e * p2y + e * e * e * targetY;
        cursor.style.transform = `translate(${x}px, ${y}px)`;
        if (t < 1) requestAnimationFrame(animate);
        else {
          this.currentX = targetX;
          this.currentY = targetY;
          resolve();
        }
      };
      requestAnimationFrame(animate);
    });
  }

  /** Draws a "C" with the cursor: from top right (-45°) round the left to bottom right (-315°). */
  private drawCShape(startX: number, startY: number): Promise<void> {
    if (reducedMotion()) return Promise.resolve();
    return new Promise((resolve) => {
      const cursor = this.cursor!;
      const radius = 25;
      const duration = 700;
      const startTime = performance.now();
      const startAngle = -Math.PI / 4;
      const endAngle = -Math.PI * 1.75;
      // The circle's centre, so the line starts at startX, startY.
      const cx = startX - radius * Math.cos(startAngle);
      const cy = startY - radius * Math.sin(startAngle);
      const animateC = (now: number) => {
        const t = Math.min((now - startTime) / duration, 1);
        const angle = startAngle + ease(t) * (endAngle - startAngle);
        const x = cx + Math.cos(angle) * radius;
        const y = cy + Math.sin(angle) * radius;
        cursor.style.transform = `translate(${x}px, ${y}px)`;
        if (t < 1) requestAnimationFrame(animateC);
        else {
          this.currentX = x;
          this.currentY = y;
          resolve();
        }
      };
      requestAnimationFrame(animateC);
    });
  }

  private hideCursor(): void {
    if (!this.cursor) return;
    this.cursor.style.opacity = '0';
    setTimeout(() => {
      this.currentX = OFFSCREEN;
      this.currentY = OFFSCREEN;
      this.cursor!.style.transform = `translate(${OFFSCREEN}px, ${OFFSCREEN}px)`;
    }, 300);
  }

  private ensureCursor(): HTMLElement {
    if (this.cursor) return this.cursor;
    const cursor = document.createElement('div');
    cursor.className = 'ai-ghost-cursor';
    cursor.setAttribute('aria-hidden', 'true');
    cursor.style.transform = `translate(${OFFSCREEN}px, ${OFFSCREEN}px)`;
    cursor.style.opacity = '0';
    const inner = document.createElement('div');
    inner.className = 'ai-ghost-cursor__inner';
    inner.appendChild(arrow());
    const badge = document.createElement('div');
    badge.className = 'ai-ghost-cursor__badge';
    const avatar = document.createElement('div');
    avatar.className = 'ai-ghost-cursor__avatar';
    const img = document.createElement('img');
    img.alt = '';
    avatar.appendChild(img);
    const name = document.createElement('span');
    name.className = 'ai-ghost-cursor__name';
    badge.append(avatar, name);
    inner.appendChild(badge);
    cursor.appendChild(inner);
    document.body.appendChild(cursor);
    this.cursor = cursor;
    this.avatarImg = img;
    this.nameSpan = name;
    return cursor;
  }
}

/** ContentTrail's violet cursor arrow with its gradient. */
function arrow(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'ai-ghost-cursor__arrow');
  svg.setAttribute('width', '32');
  svg.setAttribute('height', '32');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  const defs = document.createElementNS(ns, 'defs');
  const gradient = document.createElementNS(ns, 'linearGradient');
  gradient.setAttribute('id', 'aiGhostCursorGradient');
  for (const [key, value] of Object.entries({ x1: '4', y1: '2', x2: '20', y2: '22', gradientUnits: 'userSpaceOnUse' })) gradient.setAttribute(key, value);
  for (const [offset, color] of [['0', '#8b5cf6'], ['1', '#6366f1']] as const) {
    const stop = document.createElementNS(ns, 'stop');
    stop.setAttribute('offset', offset);
    stop.setAttribute('stop-color', color);
    gradient.appendChild(stop);
  }
  defs.appendChild(gradient);
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M4 2L20 10.5L12.5 13.5L10 22L4 2Z');
  path.setAttribute('fill', 'url(#aiGhostCursorGradient)');
  path.setAttribute('stroke', 'white');
  path.setAttribute('stroke-width', '1.5');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path, defs);
  return svg;
}

function ease(t: number): number {
  return t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t;
}

function reducedMotion(): boolean {
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches); // i18n-ignore: a media query
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
