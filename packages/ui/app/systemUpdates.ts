/**
 * The Updates card on the System page (Mac app design, "Looking for updates"): the running version,
 * when Orqestria last looked on orqestria.com, Check for updates, and the update button when a newer
 * version is out.
 */
import { m } from '@orqestria/i18n';
import type { OrqestriaClient, UpdateState } from '../src/client/api';
import { h, icon } from '../src/dom';
import { textAround, timeAgo } from './dashboard';
import { actionLabel, type UpdateAction } from './updateActions';
import { RENEW_URL, sourceLinks } from './updateBanner';

export function updatesCard(client: Pick<OrqestriaClient, 'checkUpdates'>, initial: UpdateState, action: UpdateAction, onState?: (state: UpdateState) => void, openUrl: (url: string) => void = (url) => void window.open(url, '_blank', 'noopener')): HTMLElement {
  const card = h('section', { class: 'int-card sys-updates', 'aria-label': m.update_card_title() });
  let checking = false;

  const render = (state: UpdateState) => {
    const lines: Array<HTMLElement | null> = [
      h('p', { class: 'dash-muted' }, m.update_card_current({ version: state.currentLabel })),
    ];
    if (!state.enabled) {
      lines.push(h('p', { class: 'dash-muted' }, m.update_card_disabled()));
    } else {
      lines.push(h('p', { class: 'dash-muted' }, ...(state.checkedAt ? textAround((when) => m.update_card_checked({ when }), timeAgo(state.checkedAt)) : [m.update_card_never_checked()])));
      if (state.failed) lines.push(h('p', { class: 'dash-muted' }, m.update_card_failed()));
      else if (state.available && state.latest) lines.push(h('p', {}, state.covered === false ? m.update_renew_text({ version: state.latest.version }) : m.update_available({ version: state.latest.version })));
      else if (state.checkedAt) lines.push(h('p', { class: 'dash-muted' }, m.update_card_up_to_date()));
    }
    const buttons: HTMLElement[] = [];
    if (state.enabled) {
      const check = h('button', { type: 'button', class: 'cai-button cai-button--small' }, checking ? m.update_card_checking() : m.update_card_check()) as HTMLButtonElement;
      check.disabled = checking;
      check.addEventListener('click', () => void checkNow(state));
      buttons.push(check);
    }
    if (state.available && state.latest) {
      // Past the licence's updates: renewal, never the update itself.
      const renew = state.covered === false;
      const update = h('button', { type: 'button', class: 'cai-button cai-button--small cai-button--dark' }, renew ? m.update_renew() : actionLabel(action, m));
      update.addEventListener('click', () => (renew ? openUrl(state.renewUrl ?? RENEW_URL) : action.run(state)));
      buttons.push(update, ...sourceLinks(state.latest));
    }
    card.replaceChildren(
      h('h2', {}, icon('bx-refresh'), m.update_card_title()),
      ...lines.filter((line): line is HTMLElement => line !== null),
      ...(buttons.length ? [h('div', { class: 'sys-updates__actions' }, ...buttons)] : []),
    );
  };

  const checkNow = async (before: UpdateState) => {
    checking = true;
    render(before);
    let next: UpdateState;
    try {
      next = await client.checkUpdates();
      // What the runtime answered goes to the banner too, so it shows a new version at once.
      onState?.(next);
    } catch {
      next = { ...before, failed: true };
    }
    checking = false;
    render(next);
  };

  render(initial);
  return card;
}
