import { m } from '@orqestria/i18n';
import type { OrqestriaClient } from '../src/client/api';

/** What the sidebar's call to action starts. */
export type NewAction = 'task' | 'chat' | 'voice' | 'dashboard' | 'projects';

export interface NewActionControl {
  setEnabled(action: NewAction, enabled: boolean, disabledReason?: string): void;
}

const KEY = 'orqestria.newAction';
const ORDER: readonly NewAction[] = ['task', 'chat', 'voice', 'dashboard', 'projects'];

const LOOK: Record<NewAction, { icon: string; key: string; label: () => string }> = {
  task: { icon: 'bx-plus-circle', key: 'shell_new_task', label: () => m.shell_new_task() },
  chat: { icon: 'bx-message-square-add', key: 'hub_history_new_chat', label: () => m.hub_history_new_chat() },
  voice: { icon: 'bx-microphone', key: 'shell_new_voice', label: () => m.shell_new_voice() },
  dashboard: { icon: 'bx-grid-alt', key: 'shell_nav_dashboard', label: () => m.shell_nav_dashboard() },
  projects: { icon: 'bx-folder', key: 'shell_nav_projects', label: () => m.shell_nav_projects() },
};

function remembered(): NewAction {
  try {
    const saved = localStorage.getItem(KEY);
    return saved === 'chat' || saved === 'voice' || saved === 'dashboard' || saved === 'projects' ? saved : 'task';
  } catch {
    return 'task';
  }
}

function remember(action: NewAction): void {
  try {
    if (action === 'chat' || action === 'voice' || action === 'dashboard' || action === 'projects') localStorage.setItem(KEY, action);
    else localStorage.removeItem(KEY);
  } catch {
    // storage unavailable: New task leads the button next time
  }
}

const LIVE_VOICE_PROVIDERS = ['codex', 'antigravity'] as const;

/** True when at least one supported live-voice CLI provider is installed and signed in. */
export function hasLiveVoiceProvider(
  health: ReadonlyArray<{ provider: string; installed: boolean; auth: { state: string } }> | undefined,
): boolean {
  return LIVE_VOICE_PROVIDERS.some((id) => {
    const provider = health?.find((entry) => entry.provider === id);
    return provider?.installed === true && provider.auth.state === 'logged_in';
  });
}

/** True when live voice is enabled and its configured provider CLI is installed and signed in. */
export async function isLiveVoiceAvailable(
  client: Partial<Pick<OrqestriaClient, 'request' | 'providerHealth'>>,
): Promise<boolean> {
  try {
    const state = await client.request?.<{ enabled: boolean; provider?: string }>('GET', '/api/live-voice');
    if (!state?.enabled) return false;
    const health = await client.providerHealth?.();
    return hasLiveVoiceProvider(health);
  } catch {
    return false;
  }
}

/**
 * The sidebar's New task button as a split button: the white chevron at its right edge opens a
 * menu of New task, New chat and Voice conversation. The one picked starts at once and leads the
 * button from then on, remembered in this browser, while any disabled action stays inactive and
 * falls back on the main button until its prerequisite is available.
 */
export function initNewAction(
  cta: HTMLElement,
  actions: Record<NewAction, () => void>,
  options?: { onOpen?: () => void },
): NewActionControl {
  const main = cta.querySelector<HTMLButtonElement>('.cai-cta__button')!;
  const more = cta.querySelector<HTMLButtonElement>('.cai-cta__more')!;
  const menu = cta.querySelector<HTMLElement>('.cai-cta__menu')!;
  const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[data-new-action]'));
  const itemFor = (action: NewAction) => items.find((item) => item.dataset.newAction === action);
  const isEnabled = (action: NewAction) => !itemFor(action)?.disabled;
  let current = remembered();

  const active = (): NewAction => (isEnabled(current) ? current : (ORDER.find(isEnabled) ?? 'task'));

  const render = () => {
    const picked = active();
    const look = LOOK[picked];
    main.querySelector('i')!.className = `bx ${look.icon}`;
    const label = main.querySelector('span')!;
    // The key too, so a later pass over the static texts keeps the picked label.
    label.dataset.i18n = look.key;
    label.textContent = look.label();
    for (const item of items) item.setAttribute('aria-checked', String(item.dataset.newAction === picked));
  };
  const onPointer = (event: Event) => {
    if (!(event.target instanceof Node && cta.contains(event.target))) close(false);
  };
  const open = () => {
    options?.onOpen?.();
    menu.hidden = false;
    more.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', onPointer);
    const enabledItems = items.filter((item) => !item.disabled);
    const picked = active();
    (enabledItems.find((item) => item.dataset.newAction === picked) ?? enabledItems[0])?.focus();
  };
  function close(returnFocus: boolean): void {
    menu.hidden = true;
    more.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onPointer);
    if (returnFocus) more.focus();
  }

  main.addEventListener('click', () => actions[active()]());
  more.addEventListener('click', () => (menu.hidden ? open() : close(true)));
  for (const item of items) {
    item.addEventListener('click', () => {
      const next = item.dataset.newAction as NewAction | undefined;
      if (!next || !(next in LOOK) || item.disabled) return;
      current = next;
      remember(current);
      render();
      close(false);
      actions[current]();
    });
  }
  menu.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      // Only the menu closes, not the sidebar drawer around it.
      event.stopPropagation();
      close(true);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const enabledItems = items.filter((item) => !item.disabled);
    if (!enabledItems.length) return;
    const at = enabledItems.indexOf(document.activeElement as HTMLButtonElement);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    enabledItems[(at + step + enabledItems.length) % enabledItems.length]?.focus();
  });
  render();

  return {
    setEnabled(action: NewAction, enabled: boolean, disabledReason?: string) {
      const item = itemFor(action);
      if (!item) return;
      item.disabled = !enabled;
      item.setAttribute('aria-disabled', String(!enabled));
      if (!enabled && disabledReason) item.title = disabledReason;
      else item.removeAttribute('title');
      render();
    },
  };
}
