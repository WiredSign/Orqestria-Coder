/** The free community edition mark (app/planBadge.ts): shown without a working plan, gone while one runs. */
import { describe, expect, it, vi } from 'vitest';
import { isCommunityEdition, mountPlanBadge, plansUrl } from '../app/planBadge';
import type { LicenceState } from '../src/client/api';

const state = (status: LicenceState['status'], extra: Partial<LicenceState> = {}): LicenceState => ({
  status, required: false, serial: null, name: null, channel: null, endsAt: null, plan: null, ...extra,
});

describe('community edition badge', () => {
  it('counts every state without a working plan as the free edition', () => {
    for (const status of ['not_required', 'ended', 'withdrawn', 'other_device'] as const) expect(isCommunityEdition(state(status)), status).toBe(true);
    expect(isCommunityEdition(state('valid', { plan: 'remote' }))).toBe(false);
    expect(isCommunityEdition(state('ending', { plan: 'perpetual' }))).toBe(false);
    // An older runtime that still asks for a key is not the free edition.
    expect(isCommunityEdition(state('missing', { required: true }))).toBe(false);
    expect(isCommunityEdition(null)).toBe(false);
  });

  it('stays hidden until the plan is known, opens the plans, and leaves when a plan starts', () => {
    const el = document.createElement('button');
    el.hidden = true;
    const open = vi.fn();
    const update = mountPlanBadge(el, open);
    expect(el.hidden).toBe(true);
    update(state('not_required'));
    expect(el.hidden).toBe(false);
    el.click();
    expect(open).toHaveBeenCalledOnce();
    update(state('valid', { plan: 'team' }));
    expect(el.hidden).toBe(true);
  });

  it('links to the plans for a person\'s own computer, in the page\'s language', () => {
    expect(plansUrl('https://orqestria.com/price')).toBe('https://orqestria.com/price?plans=self&lang=en');
    expect(plansUrl('https://orqestria.com/price?x=1')).toBe('https://orqestria.com/price?x=1&plans=self&lang=en');
  });
});
