/**
 * The phone's view of the agents' live browsers, after the desktop's browser preview (ui/app/browserPreview.ts):
 * a small pill under the header while an agent uses a browser; tapped, a card with a still picture that refreshes.
 * Look only: nothing here brings the computer's window forward or sends input to it.
 */
import { m } from '@orqestria/i18n';
import type { RemoteBrowserSession, RemoteClientLike } from '../host.ts';
import { h } from './dom.ts';

const POLL_MS = 4_000;
const titleOf = (s: RemoteBrowserSession) => (s.kind === 'app' ? m.shell_app_preview_title() : m.shell_browser_preview_title());

export interface PhoneBrowserView {
  el: HTMLElement;
  start(): void;
  stop(): void;
}

type Client = Required<Pick<RemoteClientLike, 'browserSessions' | 'browserPreview'>>;

export function createBrowserView(client: Client): PhoneBrowserView {
  let sessions: RemoteBrowserSession[] = [];
  let selected: string | null = null;
  let open = false;
  let busy = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const el = h('aside', { class: 'rui-m-browser', hidden: true, 'aria-label': m.shell_browser_preview_title() });
  const pill = h('button', { type: 'button', class: 'rui-m-browser__pill' });
  const close = h('button', { type: 'button', class: 'rui-m-browser__close', 'aria-label': m.shell_browser_preview_hide() }, '×'); // i18n-ignore: close glyph
  const agents = h('div', { class: 'rui-m-browser__agents', role: 'group' });
  const image = h('img', { class: 'rui-m-browser__image', alt: '' });
  const expand = h('button', { type: 'button', class: 'rui-m-browser__expand', hidden: true }, image);
  const fullImage = h('img', { class: 'rui-m-browser__full-image', alt: '' });
  const fullClose = h('button', { type: 'button', class: 'rui-m-browser__close', 'aria-label': m.shell_browser_preview_full_close() }, '×'); // i18n-ignore: close glyph
  const fullTitle = h('strong', {});
  const full = h('div', { class: 'rui-m-browser__full', role: 'dialog', 'aria-modal': 'true', hidden: true },
    h('div', { class: 'rui-m-browser__head' }, fullTitle, fullClose), fullImage);
  const note = h('p', { class: 'rui-m-browser__note' });
  const heading = h('strong', {}, m.shell_browser_preview_title());
  const card = h('div', { class: 'rui-m-browser__card', hidden: true },
    h('div', { class: 'rui-m-browser__head' }, heading, close), agents, expand, note);
  el.append(pill, card, full);
  expand.addEventListener('click', () => { full.hidden = false; fullImage.src = image.src; fullClose.focus(); });
  fullClose.addEventListener('click', () => { full.hidden = true; });

  pill.addEventListener('click', () => { open = true; draw(); void capture(); });
  close.addEventListener('click', () => { open = false; draw(); });

  const current = () => sessions.find((s) => s.id === selected);
  const label = (s: RemoteBrowserSession) => (s.title && s.title !== s.agentName ? `${s.agentName}: ${s.title}` : s.agentName);

  function draw(): void {
    const session = current();
    el.hidden = !session;
    if (!session) { full.hidden = true; return; }
    pill.hidden = open;
    card.hidden = !open;
    if (!open) full.hidden = true;
    fullTitle.textContent = `${titleOf(session)} · ${label(session)}`; // i18n-ignore: separator
    expand.setAttribute('aria-label', m.shell_browser_preview_expand({ title: label(session) }));
    heading.textContent = titleOf(session);
    pill.textContent = `${titleOf(session)} · ${sessions.length > 1 ? sessions.length : session.agentName}`; // i18n-ignore: separator
    pill.setAttribute('aria-label', m.shell_browser_preview_restore({ count: String(sessions.length) }));
    fullImage.alt = image.alt = session.kind === 'app' ? m.shell_app_preview_image({ title: label(session) }) : m.shell_browser_preview_image({ title: label(session) });
    agents.replaceChildren(...sessions.map((s) => {
      const b = h('button', { type: 'button', class: 'rui-m-browser__agent', 'aria-pressed': String(s.id === selected) }, label(s));
      b.addEventListener('click', () => { selected = s.id; draw(); void capture(); });
      return b;
    }));
  }

  async function capture(): Promise<void> {
    const id = selected;
    if (!open || !id || document.hidden) return;
    try {
      const shot = await client.browserPreview(id);
      if (id !== selected) return;
      if (shot.image) {
        image.src = `data:image/png;base64,${shot.image}`;
        expand.hidden = false;
        if (!full.hidden) fullImage.src = image.src;
        note.textContent = '';
      } else {
        expand.hidden = true;
        note.textContent = shot.starting ? m.shell_browser_preview_starting() : shot.loading ? m.shell_browser_preview_loading() : m.shell_browser_preview_unavailable();
      }
    } catch {
      if (id !== selected) return;
      expand.hidden = true;
      note.textContent = m.shell_browser_preview_unavailable();
    }
  }

  async function refresh(): Promise<void> {
    if (busy || document.hidden) return;
    busy = true;
    try {
      sessions = await client.browserSessions();
      if (!current()) selected = sessions[0]?.id ?? null;
      if (!sessions.length) open = false;
    } catch {
      // An unknown state must not keep claiming that a browser is active.
      sessions = [];
      selected = null;
    } finally {
      busy = false;
    }
    draw();
    await capture();
  }

  const wake = () => { if (!document.hidden) void refresh(); };

  return {
    el,
    start() {
      if (timer !== undefined) return;
      void refresh();
      timer = setInterval(() => void refresh(), POLL_MS);
      document.addEventListener('visibilitychange', wake);
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
      document.removeEventListener('visibilitychange', wake);
    },
  };
}
