import { m } from '@orqestria/i18n';
import { ApiError } from '../src/client/api';
import { h, icon } from '../src/dom';
import { readMenus, matchMenus } from './globalSearch';

/** Read the complete navigation, independent of collapsed/hidden sidebar groups. */
export function openAllFunctions(nav: ParentNode): HTMLDialogElement {
  const previousFocus = document.activeElement as HTMLElement | null;
  const dialog = h('dialog', { class: 'cai-functions', 'aria-labelledby': 'all-functions-title' });
  const close = h('button', { type: 'button', class: 'cai-functions__close', 'aria-label': m.common_close() }, icon('bx-x'));
  const search = h('input', { type: 'search', placeholder: m.shell_functions_search(), 'aria-label': m.shell_functions_search() });
  const grid = h('div', { class: 'cai-functions__grid' });
  const empty = h('p', { class: 'cai-functions__empty', role: 'status', hidden: true }, m.shell_functions_empty());
  const groups = [...nav.querySelectorAll<HTMLElement>('[data-nav-group]')].map(group => {
    const entries = readMenus(group);
    const section = h('section', {}, h('h3', {}, group.querySelector('.cai-nav__title span')?.textContent ?? ''));
    const rows = entries.map(entry => {
      const link = h('a', { href: entry.href }, icon(entry.icon), h('span', {}, entry.title));
      link.addEventListener('click', () => dialog.close());
      section.append(link);
      return { entry, link };
    });
    grid.append(section);
    return { section, entries, rows };
  });
  search.addEventListener('input', () => {
    let count = 0;
    for (const group of groups) {
      const matches = new Set(matchMenus(group.entries, search.value));
      for (const { entry, link } of group.rows) link.hidden = !matches.has(entry);
      group.section.hidden = matches.size === 0;
      count += matches.size;
    }
    empty.hidden = count !== 0;
  });
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', e => { if (e.target === dialog) { const r = dialog.getBoundingClientRect(); if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close(); } });
  dialog.addEventListener('close', () => { dialog.remove(); previousFocus?.focus(); });
  dialog.append(h('header', {}, h('div', {}, h('h2', { id: 'all-functions-title' }, m.shell_functions_title()), h('p', {}, m.shell_functions_description())), close), h('div', { class: 'cai-functions__search' }, icon('bx-search'), search), grid, empty);
  document.body.append(dialog);
  dialog.showModal();
  search.focus();
  return dialog;
}

type PowerApi = { power(): Promise<{ enabled: boolean }>; setPower(enabled: boolean): Promise<{ enabled: boolean }> };
type StreamStatus = 'open' | 'reconnecting' | 'closed';
/** A drop the stream heals by itself within this time never shows. */
const CONNECTION_GRACE_MS = 4_000;
/** How soon a read the runtime missed is made again. */
const READ_RETRY_MS = 5_000;

const unreachable = (cause: unknown) => cause instanceof ApiError && cause.code === 'runtime_unreachable';

/**
 * The automation switch, which also carries the one connection signal: while live updates stay
 * lost, or the runtime misses a read, it shows a warning with what to do and switches nothing,
 * since the runtime may not hear it. A missed read is made again by itself, never by the person.
 */
export function initPowerButton(app: HTMLElement, api: PowerApi): { refresh(): Promise<void>; setConnection(status: StreamStatus): void } {
  const button = app.querySelector<HTMLButtonElement>('#runtime-power')!;
  const error = app.querySelector<HTMLElement>('#runtime-power-error')!;
  let enabled: boolean | undefined;
  let changing = false;
  let revision = 0;
  let streamLost = false;
  let readLost = false;
  let lostTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const lost = () => streamLost || readLost;
  const label = () => {
    const text = lost() ? m.shell_connection_lost() : enabled === undefined ? null : enabled ? m.shell_power_on() : m.shell_power_off();
    if (text === null) return;
    button.setAttribute('aria-label', text);
    button.title = text;
  };
  const apply = (value: boolean) => {
    enabled = value;
    app.dataset.power = value ? 'on' : 'off';
    button.setAttribute('aria-checked', String(value));
    label();
  };
  const showLost = () => {
    if (lost()) { button.dataset.connection = 'lost'; button.setAttribute('aria-disabled', 'true'); }
    else { delete button.dataset.connection; button.removeAttribute('aria-disabled'); }
    label();
  };
  const missedRead = () => {
    readLost = true;
    showLost();
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { retryTimer = undefined; void refresh(); }, READ_RETRY_MS);
  };
  const failed = (cause: unknown) => { error.textContent = cause instanceof Error ? cause.message : m.shell_power_error(); error.hidden = false; };
  const refresh = async () => {
    if (changing) return;
    const current = ++revision;
    try {
      const state = await api.power();
      if (current !== revision) return;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      readLost = false;
      apply(state.enabled);
      showLost();
      error.hidden = true;
    } catch (cause) {
      // Nobody asked for this read: a missed connection shows on the button, a real error as text.
      if (current === revision) { if (unreachable(cause)) missedRead(); else failed(cause); }
    } finally { if (current === revision) button.disabled = enabled === undefined && !lost(); }
  };
  button.addEventListener('click', async () => {
    if (lost() || changing || enabled === undefined) return;
    ++revision; changing = true; button.disabled = true; button.setAttribute('aria-busy', 'true'); error.hidden = true;
    try { apply((await api.setPower(!enabled)).enabled); }
    catch (cause) {
      // A lost response may follow a successful server-side stop; reconcile without hiding the error.
      try { apply((await api.power()).enabled); } catch (readCause) { if (unreachable(readCause)) missedRead(); }
      failed(cause);
    }
    finally { changing = false; button.disabled = false; button.removeAttribute('aria-busy'); }
  });
  const setConnection = (status: StreamStatus) => {
    if (status === 'reconnecting') {
      if (!streamLost && lostTimer === undefined) lostTimer = setTimeout(() => { lostTimer = undefined; streamLost = true; showLost(); }, CONNECTION_GRACE_MS);
      return;
    }
    clearTimeout(lostTimer);
    lostTimer = undefined;
    if (status === 'open' && lost()) { streamLost = false; showLost(); void refresh(); }
  };
  return { refresh, setConnection };
}
