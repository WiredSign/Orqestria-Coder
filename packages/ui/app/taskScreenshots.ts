/**
 * The task modal's Screenshots tab: what the Preview phase photographed of the work item's dev
 * server after the tests (packages/server/src/preview.ts), so the person sees what was made
 * without starting the app. The latest preview is a grid of pictures, each with what it shows,
 * its path and the screen size; a click opens it full size in the lightbox. Screens that could
 * not be taken are listed with the reason, the full report folds out below, and the previews
 * before a revision fold away under "Earlier previews".
 */
import { m } from '@orqestria/i18n';
import type { OrqestriaClient, Preview, PreviewShot } from '../src/client/api';
import { h, icon } from '../src/dom';
import { attachmentImage, showLightbox } from './attachments';
import { timeAgo } from './dashboard';

export interface TaskScreenshotsOptions {
  client: OrqestriaClient;
  /** The latest preview's number of pictures (the tab's badge); null while there is no preview. */
  onCount: (count: number | null) => void;
}

export class TaskScreenshots {
  readonly el = h('div', { class: 'td-shots' });
  private readonly o: TaskScreenshotsOptions;
  private workItemId: string | null = null;
  private previews: Preview[] = [];
  /** What is shown, so a live refresh that brings nothing new does not load the pictures again. */
  private shown = '';
  private loadToken = 0;

  constructor(options: TaskScreenshotsOptions) {
    this.o = options;
    this.paint();
  }

  setTarget(workItemId: string): void {
    if (this.workItemId === workItemId) return;
    this.workItemId = workItemId;
    this.previews = [];
    this.render();
  }

  /** Whether the work item has a preview (the tab shows for it even when the run has no Preview phase now). */
  get any(): boolean {
    return this.previews.length > 0;
  }

  async load(): Promise<void> {
    const id = this.workItemId;
    if (!id) return;
    const token = ++this.loadToken;
    try {
      const previews = await this.o.client.previews(id);
      if (token !== this.loadToken || this.workItemId !== id) return;
      this.previews = previews;
      this.render();
    } catch {
      // An older runtime takes no screenshots; the tab stays empty.
    }
  }

  private render(): void {
    this.o.onCount(this.previews[0]?.shots.length ?? null);
    this.paint();
  }

  private paint(): void {
    const [latest, ...earlier] = this.previews;
    const key = `${this.workItemId}:${this.previews.map((p) => `${p.id}/${p.shots.length}`).join(',')}`;
    if (key === this.shown) return;
    this.shown = key;
    if (!latest) {
      this.el.replaceChildren(h('div', { class: 'td-shots__empty' },
        h('span', { class: 'td-shots__empty-icon' }, icon('bx-camera')),
        h('p', { class: 'td-shots__empty-title' }, m.task_shots_empty_title()),
        h('p', { class: 'td-shots__empty-hint' }, m.task_shots_empty_hint())));
      return;
    }
    this.el.replaceChildren(
      this.preview(latest, m.task_shots_latest()),
      earlier.length
        ? h('details', { class: 'td-shots__earlier' }, h('summary', {}, icon('bx-history'), m.task_shots_earlier({ count: earlier.length })), ...earlier.map((p) => this.preview(p, m.task_shots_preview())))
        : '');
  }

  private preview(preview: Preview, label: string): HTMLElement {
    const count = preview.shots.length;
    const head = h('div', { class: 'td-shots__head' },
      icon('bx-camera'),
      h('span', { class: 'td-shots__label' }, label),
      h('span', { class: 'td-shots__count' }, m.task_shots_count({ count })),
      h('span', { class: 'td-shots__time' }, timeAgo(preview.createdAt)));
    // The report's own lines for what went wrong: a screen not taken, or the dev server itself.
    const problems = preview.report.split('\n').filter((line) => /^(✗|⚠|No screenshots:)/.test(line.trim()));
    const notes = problems.length || !count
      ? h('ul', { class: 'td-shots__problems', role: 'list' }, ...(problems.length ? problems : [preview.report.split('\n')[0] ?? '']).map((line) => h('li', {}, icon('bx-error'), line.replace(/^(✗|⚠)\s*/, ''))))
      : '';
    const attachments = preview.shots.map((shot) => shot.attachment);
    return h('section', { class: 'td-shots__preview', 'aria-label': `${label}, ${m.task_shots_count({ count })}` },
      head,
      count ? h('div', { class: 'td-shots__grid', role: 'list' }, ...preview.shots.map((shot) => this.shot(shot, attachments))) : '',
      notes,
      h('details', { class: 'td-shots__report' }, h('summary', {}, m.task_shots_report()), h('pre', {}, preview.report)));
  }

  private shot(shot: PreviewShot, gallery: readonly PreviewShot['attachment'][]): HTMLElement {
    const mobile = shot.viewport === 'mobile';
    const size = mobile ? m.task_shots_phone() : m.task_shots_desktop();
    const open = h('button', { type: 'button', class: 'td-shot__open', title: shot.url, 'aria-label': m.task_shots_show({ title: shot.title, size: mobile ? m.task_shots_phone_inline() : m.task_shots_desktop_inline() }) },
      attachmentImage(this.o.client, shot.attachment, 'td-shot__img'),
      h('span', { class: 'td-shot__zoom' }, icon('bx-zoom-in')));
    open.addEventListener('click', () => showLightbox(this.o.client, shot.attachment, gallery));
    const warning = shot.error ?? (shot.status !== null && shot.status >= 400 ? m.task_shots_http({ status: shot.status }) : null);
    return h('figure', { class: `td-shot td-shot--${shot.viewport}`, role: 'listitem' },
      open,
      h('figcaption', { class: 'td-shot__caption' },
        h('span', { class: 'td-shot__title', title: shot.title }, shot.title),
        h('span', { class: 'td-shot__meta' },
          h('code', { class: 'td-shot__path', title: shot.url }, shot.path),
          h('span', { class: 'td-shot__size' }, icon(shot.viewport === 'mobile' ? 'bx-mobile' : 'bx-desktop'), size)),
        warning ? h('span', { class: 'td-shot__warning' }, icon('bx-error'), warning) : ''));
  }
}
