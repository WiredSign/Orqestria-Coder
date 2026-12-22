/**
 * Context7, the documentation server built into every agent run (packages/server/src/context7.ts):
 * its tile on the Integrations page, right after Sentry's, and its settings page
 * (#/integrations/context7). Both read and save through GET/POST /api/integrations/context7. The
 * settings are Orqestria's own, the same for every project.
 *
 * - The switch works like Sentry's: it flips at once and goes back, with the reason, when the save fails.
 * - A save can take a while, since the runtime sets Context7 up in Antigravity (or takes it back there)
 *   before it answers. Meanwhile its controls are disabled and aria-busy (the switch on the tile, the
 *   form on the page), and a live line outside them says it is saving. Each live line is in the page
 *   from the start, empty while there is nothing to say, so what it says next is announced. A control
 *   that is disabled loses the focus in Chromium; it gets it back once the save is done, unless the
 *   person put it somewhere else meanwhile.
 * - The API key is write-only, like Sentry's token: the field is never filled from the runtime, and is
 *   emptied after a save and when the person leaves the page (which stays in the document, hidden, when
 *   another page opens); the page only says whether a key is set. Remove sends `apiKey: null`.
 * - The Antigravity line: being set up, switched off there, the reason of a failure (the runtime's own
 *   text, already in the page's language), or, muted, that Antigravity is not installed, which is no
 *   failure. Ready and off need no line.
 * - Opened while Antigravity is pending, failed or not installed, the tile and the page ask again in
 *   the background (an empty save), so an agy installed since is set up without a restart. Nothing
 *   waits for that answer, and a save of the person's that starts meanwhile wins over it.
 * - The Codex line, muted: the person's own `context7` is switched off in Codex, as the project's last
 *   Codex list says (the tile has it from the Codex tile's list; the page reads the stored lists, which
 *   asks no CLI), so Codex runs get no Context7. Only while Context7 is on for Codex.
 * - The pill: on, off, or, while it is on with every CLI unticked, that no CLI is selected.
 */
import { m } from '@orqestria/i18n';
import type { Context7Input, Context7View, McpSnapshot, OrqestriaClient, ProviderId } from '../src/client/api';
import { h, icon } from '../src/dom';
import { CLI_NAME, errorMessage, MCP_CLIS } from './mcpClis';

/** The settings page. */
export const CONTEXT7_SETTINGS = '#/integrations/context7';
/** A product name, the same in every language. */
export const CONTEXT7_NAME = 'Context7'; // i18n-ignore: a product name

/** The Antigravity states that may have changed without Orqestria noticing: they are asked about again when the page opens. */
const RECHECK: ReadonlyArray<Context7View['antigravity']['state']> = ['pending', 'failed', 'not_installed'];

/** The server's name in every CLI. */
const CONTEXT7_SERVER = 'context7'; // i18n-ignore: an MCP server name

/** Whether the project's Codex list has the person's own context7 switched off there (null: no list). */
export function codexContext7Off(snapshot: McpSnapshot | null | undefined): boolean {
  return snapshot?.servers.some((server) => server.name === CONTEXT7_SERVER && server.status === 'off') ?? false;
}

/** The longest key the runtime takes. */
const MAX_KEY_LENGTH = 500;

/** The key field and its hint, which it is described by (one settings page is shown at a time). */
const KEY_FIELD_ID = 'int-c7-key';
const KEY_HINT_ID = 'int-c7-key-hint';

/**
 * Gives the focus back to `target` when it was lost meanwhile: Chromium moves the focus of a control
 * that becomes disabled to the body. Focus the person moved elsewhere stays where it is.
 */
function focusBack(target: HTMLElement): void {
  const active = document.activeElement;
  if (target.isConnected && !target.hidden && (active === null || active === document.body)) target.focus();
}

/**
 * Context7's view as a page shows it, and the saves that change it. `busy` while a save of the
 * person's runs; `checking` while the background re-check runs. Only the newest request's answer
 * changes the view, so a re-check that answers after a save cannot undo it.
 */
interface Context7Session {
  readonly view: Context7View;
  readonly busy: boolean;
  readonly checking: boolean;
  /** Saves a change; false when it failed, with the reason given to `failed`. */
  save(input: Context7Input): Promise<boolean>;
  /** Asks again in the background when Antigravity's state may have changed since. */
  recheck(): void;
}

function context7Session(client: OrqestriaClient, initial: Context7View, hooks: { render: () => void; failed: (text: string) => void }): Context7Session {
  let view = initial;
  let busy = false;
  let checking = false;
  let latest = 0;
  return {
    get view() { return view; },
    get busy() { return busy; },
    get checking() { return checking; },
    async save(input) {
      const mine = ++latest;
      busy = true;
      checking = false;
      hooks.failed('');
      hooks.render();
      try {
        const next = await client.saveContext7(input);
        if (mine === latest) view = next;
        return true;
      } catch (err) {
        hooks.failed(errorMessage(err));
        return false;
      } finally {
        busy = false;
        hooks.render();
      }
    },
    recheck() {
      if (!RECHECK.includes(view.antigravity.state)) return;
      const mine = ++latest;
      checking = true;
      hooks.render();
      void (async () => {
        let next: Context7View | null = null;
        try {
          next = await client.saveContext7({});
        } catch {
          // The line stays as it was; the next visit asks again.
        }
        if (mine !== latest) return;
        if (next) view = next;
        checking = false;
        hooks.render();
      })();
    },
  };
}

/** What the Antigravity line says, if anything: the state, or "being set up" while the re-check runs. */
function antigravityLine(view: Context7View, checking: boolean): { text: string; tone: 'plain' | 'muted' | 'failed'; iconName: string } | null {
  const { state, error } = view.antigravity;
  if (checking || state === 'pending') return { text: m.integrations_context7_agy_pending(), tone: 'plain', iconName: 'bx-time-five' };
  if (state === 'switched_off') return { text: m.integrations_context7_agy_switched_off(), tone: 'plain', iconName: 'bx-power-off' };
  if (state === 'failed') return { text: error || m.integrations_context7_agy_failed(), tone: 'failed', iconName: 'bx-error-circle' };
  if (state === 'not_installed') return { text: m.integrations_context7_agy_not_installed(), tone: 'muted', iconName: 'bx-info-circle' };
  return null;
}

/** Fills the Antigravity line (empty when there is nothing to say); with `saving`, "Saving…" while a save runs (the tile has no other line for it). */
function fillNote(note: HTMLElement, session: Context7Session, saving: boolean): void {
  const line = saving && session.busy ? { text: m.common_saving(), tone: 'plain' as const, iconName: 'bx-loader-alt' } : antigravityLine(session.view, session.checking);
  note.classList.toggle('int-c7__agy--muted', line?.tone === 'muted');
  note.classList.toggle('int-c7__agy--failed', line?.tone === 'failed');
  if (line) note.replaceChildren(icon(line.iconName), h('span', {}, line.text));
  else note.replaceChildren();
}

/** On (green), off, or on with every CLI unticked, which gives no run Context7 (both gray). */
function statusPill(view: Context7View): HTMLElement {
  const anyCli = MCP_CLIS.some((provider) => view.providers[provider]);
  const [tone, text] = !view.enabled ? ['gray', m.integrations_context7_status_off()]
    : anyCli ? ['green', m.integrations_context7_status_on()]
      : ['gray', m.integrations_context7_status_no_cli()];
  return h('span', { class: `kb-pill kb-pill--${tone}` }, text);
}

/** The Codex line, empty and hidden unless the person's own context7 is off in Codex while Context7 is on for it. */
function codexNote(): HTMLElement {
  return h('p', { class: 'int-tile__detail int-c7__codex', hidden: true });
}

function fillCodexNote(note: HTMLElement, view: Context7View, switchedOff: boolean): void {
  const shown = switchedOff && view.enabled && view.providers.codex;
  note.hidden = !shown;
  if (shown) note.replaceChildren(icon('bx-power-off'), h('span', {}, m.integrations_context7_codex_switched_off()));
  else note.replaceChildren();
}

const keyText = (view: Context7View): string => (view.hasApiKey ? m.integrations_context7_key_set() : m.integrations_context7_key_none());

/** The switch, with Sentry's look. */
function context7Switch(enabled: boolean): HTMLInputElement {
  return h('input', { type: 'checkbox', role: 'switch', class: 'int-switch', checked: enabled, 'aria-label': m.integrations_context7_enabled() });
}

/** Sets the switch from the session: as the person flipped it while the save runs, else as the runtime says. */
function syncSwitch(toggle: HTMLInputElement, session: Context7Session): void {
  toggle.disabled = session.busy;
  toggle.setAttribute('aria-busy', String(session.busy));
  if (!session.busy) toggle.checked = session.view.enabled;
  toggle.title = toggle.checked ? m.common_on() : m.common_off();
}

/** Context7's tile, and a way to say again whether its context7 is off in Codex (after the Codex list was refreshed). */
export interface Context7Tile {
  card: HTMLElement;
  setCodexSwitchedOff(switchedOff: boolean): void;
}

/**
 * Context7's tile: the switch, whether it is on and has a key, the Antigravity and Codex lines and
 * Configure. `codexSwitchedOff`: the project's Codex list has the person's own context7 off.
 */
export function renderContext7Tile(client: OrqestriaClient, initial: Context7View, options: { codexSwitchedOff?: boolean } = {}): Context7Tile {
  const error = h('p', { class: 'int-tile__error', role: 'alert' });
  const status = h('div', { class: 'int-tile__status' });
  const keyLine = h('p', { class: 'int-tile__detail' });
  const note = h('p', { class: 'int-tile__detail int-c7__agy', 'aria-live': 'polite' });
  const codex = codexNote();
  let codexSwitchedOff = options.codexSwitchedOff ?? false;
  const toggle = context7Switch(initial.enabled);
  const card = h('article', { class: 'int-tile int-c7', 'aria-label': CONTEXT7_NAME });
  const session = context7Session(client, initial, { render, failed: (text) => { error.textContent = text; } });
  function render(): void {
    const { view } = session;
    card.classList.toggle('is-inactive', !view.enabled);
    syncSwitch(toggle, session);
    status.replaceChildren(statusPill(view));
    keyLine.replaceChildren(icon('bx-key'), h('span', {}, keyText(view)));
    fillNote(note, session, true);
    fillCodexNote(codex, view, codexSwitchedOff);
  }
  toggle.addEventListener('change', async () => {
    const focused = document.activeElement === toggle;
    await session.save({ enabled: toggle.checked });
    if (focused) focusBack(toggle);
  });
  card.append(
    h('div', { class: 'int-tile__head' },
      h('div', { class: 'int-tile__logo int-c7__logo', 'aria-hidden': 'true' }, '7'),
      h('div', { class: 'int-tile__title' }, h('h3', {}, CONTEXT7_NAME), h('span', {}, m.integrations_context7_kind())),
      toggle),
    h('p', { class: 'int-tile__description' }, m.integrations_context7_description()),
    status,
    keyLine,
    note,
    codex,
    h('a', { href: CONTEXT7_SETTINGS, class: 'int-tile__configure' }, m.integrations_context7_configure()),
    error);
  render();
  session.recheck();
  return {
    card,
    setCodexSwitchedOff(switchedOff) {
      codexSwitchedOff = switchedOff;
      render();
    },
  };
}

/**
 * The settings page: the switch, the write-only key with Remove, which CLIs get it, Save and the way
 * back. The project's stored MCP lists say whether its context7 is off in Codex; the page does not wait
 * for them, and a list that cannot be read says nothing.
 */
export async function renderContext7Settings(root: HTMLElement, client: OrqestriaClient, projectId: string): Promise<void> {
  const initial = await client.context7();
  let codexSwitchedOff = false;

  const toggle = context7Switch(initial.enabled);
  const pill = h('span', {});
  const note = h('p', { class: 'int-tile__detail int-c7__agy', 'aria-live': 'polite' });
  const codex = codexNote();
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const status = h('p', { class: 'dash-muted int-c7__status', 'aria-live': 'polite' });

  // "new-password": Chrome ignores "off" on a password field and would offer a saved password.
  const key = h('input', { type: 'password', id: KEY_FIELD_ID, class: 'int-c7__key', autocomplete: 'new-password', spellcheck: 'false', maxlength: MAX_KEY_LENGTH, 'aria-describedby': KEY_HINT_ID });
  const keyState = h('p', { class: 'int-tile__detail int-c7__key-state' });
  const remove = h('button', { type: 'button', class: 'cai-button', 'aria-label': m.integrations_context7_key_remove_label() }, icon('bx-trash'), m.common_remove());
  const ticks = new Map<ProviderId, HTMLInputElement>(MCP_CLIS.map((provider) => [provider, h('input', { type: 'checkbox', class: 'int-c7__cli', value: provider, checked: initial.providers[provider] })]));
  const save = h('button', { type: 'submit', class: 'cai-button cai-button--dark' }, icon('bx-save'), m.common_save());
  const back = h('a', { href: '#/integrations', class: 'cai-button int-c7__back' }, m.integrations_context7_back());

  const form = h('form', { class: 'int-c7__form' },
    h('div', { class: 'int-token' },
      h('div', { class: 'cai-field' },
        h('label', { for: KEY_FIELD_ID }, m.integrations_context7_key_label()),
        key,
        h('span', { class: 'cai-field__hint', id: KEY_HINT_ID }, m.integrations_context7_key_hint())),
      remove),
    keyState,
    h('fieldset', { class: 'int-c7__clis' },
      h('legend', {}, m.integrations_context7_clis_label()),
      h('div', { class: 'int-envs' }, ...MCP_CLIS.map((provider) => h('label', { class: 'int-env' }, ticks.get(provider)!, CLI_NAME[provider]))),
      h('span', { class: 'cai-field__hint' }, m.integrations_context7_clis_hint())),
    h('div', { class: 'kb-actions' }, save, back));

  const session = context7Session(client, initial, { render, failed: (text) => { error.textContent = text; } });
  function render(): void {
    const { view, busy } = session;
    form.setAttribute('aria-busy', String(busy));
    syncSwitch(toggle, session);
    pill.replaceChildren(statusPill(view));
    fillNote(note, session, false);
    fillCodexNote(codex, view, codexSwitchedOff);
    keyState.replaceChildren(icon('bx-key'), h('span', {}, keyText(view)));
    key.placeholder = view.hasApiKey ? m.integrations_token_saved_placeholder() : m.integrations_context7_key_placeholder();
    remove.hidden = !view.hasApiKey;
    for (const control of [key, remove, save, ...ticks.values()]) control.disabled = busy;
    if (busy) status.textContent = m.common_saving();
  }

  /**
   * Runs a save and says what it came to (`done`). The control the focus was on (`focused`, null when it
   * was on none of the page's) gets it back if disabling it lost it.
   */
  const run = async (input: Context7Input, done: string, focused: HTMLElement | null): Promise<boolean> => {
    const ok = await session.save(input);
    status.textContent = ok ? done : '';
    if (focused) focusBack(focused);
    return ok;
  };
  /** The page's control the focus is on now, or null. */
  const focusedControl = (): HTMLElement | null => {
    const active = document.activeElement;
    return active instanceof HTMLElement && (active === toggle || form.contains(active)) ? active : null;
  };

  // The flip itself shows the result, so the status line only says it is saving.
  toggle.addEventListener('change', () => void run({ enabled: toggle.checked }, '', focusedControl()));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const input: Context7Input = {};
    const changed = MCP_CLIS.filter((provider) => ticks.get(provider)!.checked !== session.view.providers[provider]);
    if (changed.length) input.providers = Object.fromEntries(changed.map((provider) => [provider, ticks.get(provider)!.checked]));
    const typed = key.value.trim();
    if (typed) input.apiKey = typed;
    // Only after a save the runtime took: a refused key stays, so it can be corrected, and so do the ticks.
    // Other answers (the switch, the re-check) leave the ticks alone, so a change not saved yet is kept.
    if (!(await run(input, m.integrations_saved(), focusedControl()))) return;
    key.value = '';
    for (const [provider, tick] of ticks) tick.checked = session.view.providers[provider];
  });
  remove.addEventListener('click', async () => {
    // Remove hides once the key is gone, so the focus goes to the key field; after a failure it comes back to Remove.
    if (await run({ apiKey: null }, m.integrations_context7_key_removed(), focusedControl())) {
      key.value = '';
      key.focus();
    }
  });

  root.replaceChildren(
    h('p', { class: 'page-lead' }, m.integrations_context7_settings_lead()),
    h('section', { class: 'int-card int-c7-settings' },
      h('h2', {}, h('span', { class: 'int-c7__mark', 'aria-hidden': 'true' }, '7'), CONTEXT7_NAME, pill, h('span', { class: 'kb-toolbar__spacer' }), toggle),
      error,
      note,
      codex,
      form,
      // Outside the form, which is aria-busy while a save runs: a live line in it would wait until the save is done.
      status));
  render();
  session.recheck();
  void (async () => client.mcp(projectId))().then(
    ({ snapshots }) => {
      codexSwitchedOff = codexContext7Off(snapshots.codex);
      render();
    },
    () => undefined,
  );

  // The page stays in the document, hidden, while another page is shown: a key typed and not saved goes once the person leaves.
  const onLeave = (): void => {
    if (location.hash === CONTEXT7_SETTINGS) return;
    key.value = '';
    window.removeEventListener('hashchange', onLeave);
  };
  window.addEventListener('hashchange', onLeave);
}
