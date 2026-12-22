/**
 * The Roadmap's strip (Roadmap design §5.1, §6): how much of the first version is proven, a thin bar,
 * "Hogyan számoljuk?" (the formula in words, the plan version, what counts, the parts not assessed),
 * proof that stopped counting and why, and "Ellenőrizzük most" for the parts whose criteria are not
 * all proven. The runtime computes every number (progress.ts); the page only shows them.
 */
import { m } from '@orqestria/i18n';
import type { CheckRunSummary, OrqestriaClient, RoadmapItem, RoadmapProgress } from '../../src/client/api';
import { h } from '../../src/dom';

export interface StripContext {
  projectId: string;
  client: OrqestriaClient;
  items: RoadmapItem[];
  planVersion: number;
  progress: RoadmapProgress;
  checking: { running: string[]; last: CheckRunSummary | null };
  onChanged: () => void;
}

const LOST: Record<'changed' | 'failed' | 'bug', () => string> = {
  changed: () => m.roadmap_lost_changed(),
  failed: () => m.roadmap_lost_failed(),
  bug: () => m.roadmap_lost_bug(),
};

export function renderStrip(strip: HTMLElement, ctx: StripContext): void {
  const { total } = ctx.progress;
  const own = h('div', { class: 'rm-strip__own' });
  if (!total.count) {
    // Nothing to measure yet: one line, with the same explanation that names the parts not assessed.
    own.classList.add('rm-strip__own--compact');
    own.append(h('span', { class: 'rm-strip__title' }, m.roadmap_strip_unmeasured()));
    if (total.unassessed.length) own.append(h('span', { class: 'rm-strip__line' }, m.roadmap_strip_unassessed({ count: total.unassessed.length })));
    const how = howToggle(ctx);
    own.append(how.button, how.panel);
    strip.querySelector('.rm-strip__own')?.remove();
    strip.prepend(own);
    return;
  }
  const percent = total.percent ?? 0;
  const head = h('div', { class: 'rm-strip__head' },
    h('span', { class: 'rm-strip__title' }, m.roadmap_strip_percent({ percent })),
    h('span', { class: 'rm-strip__bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(percent), 'aria-label': m.roadmap_strip_percent({ percent }) },
      h('span', { class: 'rm-strip__fill', style: `width: ${percent}%` }))); // i18n-ignore: a CSS width
  const how = howToggle(ctx);
  head.append(how.button);
  const line = [m.roadmap_strip_counts({ verified: total.verified, count: total.count })];
  if (total.unassessed.length) line.push(m.roadmap_strip_unassessed({ count: total.unassessed.length }));
  own.append(head, h('p', { class: 'rm-strip__line' }, line.join(' · ')));
  if (total.verified === total.count && !total.unassessed.length) {
    own.append(h('p', { class: 'rm-strip__complete', role: 'status' }, m.roadmap_strip_complete_next()));
  }

  if (ctx.progress.lost.length) {
    const count = ctx.progress.lost.reduce((sum, l) => sum + l.count, 0);
    own.append(h('p', { class: 'rm-strip__lost', role: 'status' }, m.roadmap_strip_lost({ count, reasons: ctx.progress.lost.map((l) => LOST[l.reason]()).join(' · ') })));
  }
  own.append(how.panel);

  if (ctx.checking.running.length) {
    own.append(h('p', { class: 'rm-strip__checking', role: 'status' }, h('span', { class: 'rm-ai__spinner', 'aria-hidden': 'true' }), m.roadmap_checking()));
  } else {
    // The top parts with a criterion not proven yet: one press checks them all.
    const tops = ctx.items.filter((i) => i.parentId === null && i.committed && (ctx.progress.items[i.id]?.count ?? 0) > (ctx.progress.items[i.id]?.verified ?? 0));
    if (tops.length) {
      const error = h('span', { class: 'cai-error', role: 'alert' });
      const check = h('button', { type: 'button', class: 'cai-button' }, m.roadmap_check_now());
      check.addEventListener('click', async () => {
        check.disabled = true;
        try {
          await ctx.client.checkRoadmap(ctx.projectId, tops.map((i) => i.id));
          ctx.onChanged();
        } catch (failed) {
          error.textContent = failed instanceof Error ? failed.message : String(failed);
          check.disabled = false;
        }
      });
      own.append(h('div', { class: 'rm-strip__actions' }, check, error));
    }
    const last = ctx.checking.last;
    if (last) own.append(h('p', { class: 'rm-strip__last' }, m.roadmap_check_last({ passed: last.passed, failed: last.failed, notRun: last.notRun.length })));
  }
  strip.querySelector('.rm-strip__own')?.remove();
  strip.prepend(own);
}

/** "Hogyan számoljuk?": the button and the panel it opens. */
function howToggle(ctx: StripContext): { button: HTMLElement; panel: HTMLElement } {
  const how = h('button', { type: 'button', class: 'rm-link', 'aria-expanded': 'false' }, m.roadmap_how());
  const panel = h('div', { class: 'rm-strip__how', hidden: true });
  how.addEventListener('click', () => {
    const open = how.getAttribute('aria-expanded') !== 'true';
    how.setAttribute('aria-expanded', String(open));
    panel.hidden = !open;
    if (open) panel.replaceChildren(...explanation(ctx));
  });
  return { button: how, panel };
}

function explanation(ctx: StripContext): HTMLElement[] {
  const titles = new Map(ctx.items.map((i) => [i.id, i.title]));
  const out: HTMLElement[] = [
    h('p', {}, m.roadmap_how_formula()),
    h('p', {}, m.roadmap_how_evidence()),
    h('p', {}, m.roadmap_how_version({ version: ctx.planVersion })),
  ];
  if (ctx.progress.total.unassessed.length) {
    out.push(h('p', {}, m.roadmap_how_unassessed()), h('ul', {}, ...ctx.progress.total.unassessed.map((id) => h('li', {}, titles.get(id) ?? id))));
  }
  return out;
}
