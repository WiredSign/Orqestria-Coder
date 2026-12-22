/**
 * Images, the tool agents make pictures with (packages/server/src/images/service.ts): its tile on the
 * Integrations page, right after Context7's. It has no settings page: one switch, a pill, one line on
 * whether Codex can make the pictures through the person's ChatGPT plan now, and a line on Antigravity.
 * Both read and save through GET/POST /api/integrations/images. The setting is Orqestria's own, the same
 * for every project.
 *
 * - The switch works like Sentry's and Context7's: it flips at once and goes back, with the reason, when
 *   the save fails. A save asks Codex's state again, so the answer carries a fresh look at it, and it
 *   answers once the runtime has set the tool up in Antigravity (or taken it back there).
 * - While a save runs the switch is disabled and aria-busy and the state line says it is saving. A control
 *   that is disabled loses the focus in Chromium; it gets it back once the save is done, unless the
 *   person put it somewhere else meanwhile.
 * - The pill is green when Images is on and Codex can make the pictures, gray when it is off or Codex
 *   cannot; the state line says which. The switch keeps what the person chose either way.
 * - The Antigravity line, like Context7's: agents there get it too, it is being set up, it is switched off
 *   there, a server of the person's has its name, another Orqestria on the computer set it up there (a
 *   scratch server's bridge, which only the person's own Orqestria takes over), the reason of a failure
 *   (the runtime's own text, already in the page's language), or, muted, that Antigravity is not
 *   installed. Nothing while Images is off. The line is in the page from the start, empty while it says
 *   nothing, so what it says next is announced.
 * - Opened while Antigravity is pending, failed or not installed, the tile asks again in the background (an
 *   empty save), so an agy installed since is set up without a restart. Nothing waits for that answer, and
 *   a save of the person's that starts meanwhile wins over it.
 */
import { m } from '@orqestria/i18n';
import type { ImagesState, ImagesView, OrqestriaClient } from '../src/client/api';
import { h, icon } from '../src/dom';
import { errorMessage } from './mcpClis';

/** What Codex's state says: that it works, or what keeps it from working. */
const STATE_LINE: Record<ImagesState, () => string> = {
  ready: () => m.integrations_images_state_ready(),
  not_installed: () => m.integrations_images_state_not_installed(),
  not_signed_in: () => m.integrations_images_state_not_signed_in(),
  check_failed: () => m.setup_auth_check_failed_note(),
  api_key: () => m.integrations_images_state_api_key(),
  unknown: () => m.integrations_images_state_unknown(),
};

type AgyState = ImagesView['antigravity']['state'];

/** The Antigravity states that may have changed without Orqestria noticing: they are asked about again when the tile opens. */
const RECHECK: readonly AgyState[] = ['pending', 'failed', 'not_installed'];

/** On and working (green), or off, or on but Codex cannot make the pictures (gray). */
function statusPill(view: ImagesView): HTMLElement {
  const [tone, text] = !view.enabled ? ['gray', m.integrations_images_status_off()]
    : view.state === 'ready' ? ['green', m.integrations_images_status_on()]
      : ['gray', m.integrations_images_status_on()];
  return h('span', { class: `kb-pill kb-pill--${tone}` }, text);
}

/** What the Antigravity line says, if anything: the state, or "being set up" while the re-check runs. */
function antigravityLine(view: ImagesView, checking: boolean): { text: string; tone: 'plain' | 'muted' | 'failed'; iconName: string } | null {
  // A runtime older than the line has no Antigravity part.
  const { state, error } = view.antigravity ?? { state: 'off' };
  if (checking || state === 'pending') return { text: m.integrations_images_agy_pending(), tone: 'plain', iconName: 'bx-time-five' };
  switch (state) {
    case 'ready': return { text: m.integrations_images_agy_ready(), tone: 'plain', iconName: 'bx-check-circle' };
    case 'switched_off': return { text: m.integrations_images_agy_switched_off(), tone: 'plain', iconName: 'bx-power-off' };
    case 'name_taken': return { text: m.integrations_images_agy_name_taken(), tone: 'plain', iconName: 'bx-info-circle' };
    case 'other_orqestria': return { text: m.integrations_images_agy_other_orqestria(), tone: 'plain', iconName: 'bx-info-circle' };
    case 'not_installed': return { text: m.integrations_images_agy_not_installed(), tone: 'muted', iconName: 'bx-info-circle' };
    case 'failed': return { text: error || m.integrations_images_agy_failed(), tone: 'failed', iconName: 'bx-error-circle' };
    // Off, or a state this page does not know (a newer runtime).
    default: return null;
  }
}

/**
 * Gives the focus back to `target` when it was lost meanwhile: Chromium moves the focus of a control
 * that becomes disabled to the body. Focus the person moved elsewhere stays where it is.
 */
function focusBack(target: HTMLElement): void {
  const active = document.activeElement;
  if (target.isConnected && !target.hidden && (active === null || active === document.body)) target.focus();
}

/** Images' tile: the switch, whether it is on and working, why it is not, and what Antigravity agents get. */
export function renderImagesTile(client: OrqestriaClient, initial: ImagesView): HTMLElement {
  let view = initial;
  let busy = false;
  let checking = false;
  // Only the newest request's answer changes the view, so a re-check that answers after a save cannot undo it.
  let latest = 0;
  const toggle = h('input', { type: 'checkbox', role: 'switch', class: 'int-switch', checked: initial.enabled, 'aria-label': m.integrations_images_enabled() });
  const error = h('p', { class: 'int-tile__error', role: 'alert' });
  const status = h('div', { class: 'int-tile__status' });
  const state = h('p', { class: 'int-tile__detail', 'aria-live': 'polite' });
  const agy = h('p', { class: 'int-tile__detail int-images__agy', 'aria-live': 'polite' });
  const card = h('article', { class: 'int-tile int-images', 'aria-label': m.integrations_images_name() });

  function render(): void {
    card.classList.toggle('is-inactive', !view.enabled);
    toggle.disabled = busy;
    toggle.setAttribute('aria-busy', String(busy));
    // As the person flipped it while the save runs, else as the runtime says.
    if (!busy) toggle.checked = view.enabled;
    toggle.title = toggle.checked ? m.common_on() : m.common_off();
    status.replaceChildren(statusPill(view));
    if (busy) state.replaceChildren(icon('bx-loader-alt', 'bx-spin'), h('span', {}, m.common_saving()));
    // A state this page does not know (a newer runtime) reads as one it could not check.
    else state.replaceChildren(icon(view.state === 'ready' ? 'bx-check-circle' : 'bx-info-circle'), h('span', {}, (STATE_LINE[view.state] ?? STATE_LINE.unknown)()));
    const line = antigravityLine(view, checking);
    agy.classList.toggle('int-images__agy--muted', line?.tone === 'muted');
    agy.classList.toggle('int-images__agy--failed', line?.tone === 'failed');
    if (line) agy.replaceChildren(icon(line.iconName), h('span', {}, line.text));
    else agy.replaceChildren();
  }

  toggle.addEventListener('change', async () => {
    const focused = document.activeElement === toggle;
    const { checked } = toggle;
    const mine = ++latest;
    busy = true;
    checking = false;
    error.textContent = '';
    render();
    try {
      const next = await client.saveImages({ enabled: checked });
      if (mine === latest) view = next;
    } catch (err) {
      error.textContent = errorMessage(err);
    } finally {
      busy = false;
      render();
    }
    if (focused) focusBack(toggle);
  });

  /** Asks again in the background when Antigravity's state may have changed since; a failure leaves the line as it was. */
  function recheck(): void {
    if (!RECHECK.includes(view.antigravity?.state)) return;
    const mine = ++latest;
    checking = true;
    render();
    void (async () => {
      let next: ImagesView | null = null;
      try {
        next = await client.saveImages({});
      } catch {
        // The line stays as it was; the next visit asks again.
      }
      if (mine !== latest) return;
      if (next) view = next;
      checking = false;
      render();
    })();
  }

  card.append(
    h('div', { class: 'int-tile__head' },
      h('div', { class: 'int-tile__logo int-images__logo', 'aria-hidden': 'true' }, icon('bx-image')),
      h('div', { class: 'int-tile__title' }, h('h3', {}, m.integrations_images_name()), h('span', {}, m.integrations_images_kind())),
      toggle),
    h('p', { class: 'int-tile__description' }, m.integrations_images_description()),
    status,
    state,
    agy,
    error);
  render();
  recheck();
  return card;
}
