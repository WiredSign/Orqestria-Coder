/**
 * The free community edition, said where people see it: the badge at the bottom of the sidebar, the welcome
 * step (setup.ts) and the Licence card. Also the plans' prices and address, one place for every screen.
 */
import { getLocale } from '@orqestria/i18n';
import type { LicenceState } from '../src/client/api';

/** US dollars a month, as sold on orqestria.com/price. */
const PLAN_USD = { remote: 12, team: 49 } as const;

/** Nothing paid is active here: Orqestria runs as the free Solo. An older runtime that still needs a key is not free. */
export function isCommunityEdition(state: LicenceState | null): boolean {
  return !!state && !state.required && ['not_required', 'missing', 'ended', 'withdrawn', 'other_device'].includes(state.status);
}

export function planPrice(plan: keyof typeof PLAN_USD): string {
  return new Intl.NumberFormat(getLocale(), { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(PLAN_USD[plan]);
}

/** The price page opened at the plans for a person's own computer; without this it may open at the business offers. */
export function plansUrl(base: string): string {
  const url = new URL(base);
  url.searchParams.set('plans', 'self');
  url.searchParams.set('lang', getLocale());
  return url.href;
}

/** Wires the sidebar's badge; it stays hidden until the runtime has said which plan this is. */
export function mountPlanBadge(el: HTMLElement, open: () => void): (state: LicenceState) => void {
  el.addEventListener('click', open);
  return (state) => { el.hidden = !isCommunityEdition(state); };
}
