/** System shows local Solo access independently of optional and legacy service keys. */
import { getLocale, m } from '@orqestria/i18n';
import type { LicenceState } from '../src/client/api';
import { h, icon } from '../src/dom';
import { isCommunityEdition } from './planBadge';

/** A key's end date in the page's language: "December 31, 2026". */
export function licenceDate(iso: string): string {
  return new Date(iso).toLocaleDateString(getLocale(), { dateStyle: 'long' });
}

export function serviceTerm(plan: 'remote' | 'team', date: string): string {
  return plan === 'team' ? m.licence_team_until({ date }) : m.licence_remote_until({ date });
}

export function licenceCard(state: LicenceState, onChange: () => void, now: () => number = Date.now): HTMLElement {
  const card = h('section', { class: 'int-card sys-licence', 'aria-label': m.licence_card_title() }, h('h2', {}, icon('bx-key'), m.licence_card_title()));
  if (isCommunityEdition(state)) card.append(h('p', {}, h('span', { class: 'cai-plan-pill' }, m.licence_badge_free())));
  if (!state.required) {
    card.append(h('p', { class: 'dash-muted' }, m.licence_card_not_required()));
    if (state.status === 'ended' || state.status === 'withdrawn' || state.status === 'other_device') {
      card.append(h('p', {}, state.status === 'ended' ? m.licence_card_expired() : m.licence_card_inactive()));
    }
  }
  if (state.name) card.append(h('p', {}, m.licence_card_name({ name: state.name })));
  if (state.plan === 'lifetime') {
    card.append(h('p', { class: 'dash-muted' }, m.licence_card_lifetime()));
  } else if (state.plan === 'perpetual' && state.supportUntil && state.required) {
    card.append(h('p', { class: 'dash-muted' }, m.licence_card_updates_until({ date: licenceDate(state.supportUntil) })));
  } else if (state.plan === 'remote' || state.plan === 'team') {
    if (state.endsAt && (state.status === 'valid' || state.status === 'ending')) {
      card.append(h('p', { class: 'dash-muted' }, serviceTerm(state.plan, licenceDate(state.endsAt))));
    }
    card.append(h('a', { href: `https://orqestria.com/account/workspaces?lang=${getLocale()}`, target: '_blank', rel: 'noopener noreferrer' }, m.licence_manage())); // i18n-ignore: link attributes
  } else if (state.endsAt) {
    // Time-limited plans show their actual end and the days left.
    const days = Math.max(0, Math.ceil((Date.parse(state.endsAt) - now()) / 86_400_000));
    card.append(
      h('p', { class: 'dash-muted' }, state.plan === 'annual' ? m.licence_card_annual_until({ date: licenceDate(state.endsAt) }) : m.licence_card_trial_until({ date: licenceDate(state.endsAt) })),
      h('p', { class: 'dash-muted' }, m.licence_card_days({ count: days.toLocaleString(getLocale()) })),
    );
  }
  if (state.code4) card.append(h('p', { class: 'dash-muted' }, m.licence_card_code({ code4: state.code4 })));
  else if (state.serial) card.append(h('p', { class: 'dash-muted' }, m.licence_card_serial({ serial: state.serial })));
  const change = h('button', { type: 'button', class: 'cai-button cai-button--small' }, state.serial ? m.licence_card_change() : m.licence_card_activate());
  change.addEventListener('click', onChange);
  card.append(h('div', { class: 'sys-licence__actions' }, change));
  return card;
}
