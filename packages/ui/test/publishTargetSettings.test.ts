/**
 * An environment's settings (the overview card's Settings): the account, the region and the value
 * names with Set or Not set, and the standing rules with Add a Rule… and Remove (design §6.3).
 */
import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openTargetSettings } from '../app/publish/targetSettings';
import { aRule, aTarget, aTestTarget, LOCALES, setLocale, settle, stubClient } from './publishFixtures';

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
});

function open(target = aTarget(), over: Record<string, unknown> = {}) {
  const client = stubClient({
    createPublishRule: vi.fn(async (input: { costLimit: { amount: number; currency: string } }) => aRule({ id: 'rule-2', costLimit: { ...input.costLimit, period: 'month' } })),
    revokePublishRule: vi.fn(async () => aRule({ revokedAt: '2026-10-21T11:00:00.000Z' })),
    ...over,
  });
  const onChanged = vi.fn();
  const dialog = openTargetSettings({ client, target, onChanged, reducedMotion: true });
  const button = (label: string, within: ParentNode = dialog) => [...within.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label);
  return { client, onChanged, dialog, button };
}

describe('the target settings', () => {
  it('secrets show only Set or Not set', () => {
    const { dialog } = open(aTarget({ secrets: [{ name: 'STRIPE_KEY', set: true }, { name: 'SENTRY_DSN', set: false }] }));

    const rows = [...dialog.querySelectorAll<HTMLElement>('.pub-settings__value')];
    expect(rows.map((row) => [row.querySelector('.pub-value__name')?.textContent, row.querySelector('.pub-value__state')?.textContent])).toEqual([
      ['STRIPE_KEY', 'Set'], ['SENTRY_DSN', 'Not set'],
    ]);
    expect(dialog.querySelectorAll('input[type=password], input[type=text]')).toHaveLength(0);
  });

  it('shows the account and the region', () => {
    const vercel = open(aTarget({ account: { name: 'Acme' }, region: null }));
    expect(vercel.dialog.querySelector('.pub-settings__account')?.textContent).toContain('Acme');
    expect(vercel.dialog.querySelector('.pub-settings__region')?.textContent).toContain(m.publish_settings_region_host({ provider: 'Vercel' }));
    vercel.dialog.remove();
    const own = open(aTarget({ region: 'fra1' }));
    expect(own.dialog.querySelector('.pub-settings__region')?.textContent).toContain('fra1');
  });

  it('adding a rule sends the cost limit and requireTestFirst', async () => {
    const { client, dialog, button, onChanged } = open();

    button('Add a Rule…')!.click();
    const amount = dialog.querySelector<HTMLInputElement>('#pub-rule-amount')!;
    const currency = dialog.querySelector<HTMLSelectElement>('#pub-rule-currency')!;
    const testFirst = dialog.querySelector<HTMLInputElement>('#pub-rule-test-first')!;
    expect(dialog.querySelector('label[for="pub-rule-amount"]')).not.toBeNull();
    expect(dialog.querySelector('label[for="pub-rule-test-first"]')?.textContent).toBe('Only versions that worked on Test');
    amount.value = '25';
    currency.value = 'EUR';
    testFirst.checked = true;
    button('Add Rule')!.click();
    await settle();

    expect(client.createPublishRule).toHaveBeenCalledWith({ targetId: 'target-live', costLimit: { amount: 25, currency: 'EUR', period: 'month' }, requireTestFirst: true });
    expect(onChanged).toHaveBeenCalled();
    expect(dialog.querySelectorAll('.pub-rule')).toHaveLength(1);
  });

  it('refuses a cost limit that is not a number, without asking the server', async () => {
    const { client, dialog, button } = open();
    button('Add a Rule…')!.click();
    dialog.querySelector<HTMLInputElement>('#pub-rule-amount')!.value = '-3';
    button('Add Rule')!.click();
    await settle();

    expect(client.createPublishRule).not.toHaveBeenCalled();
    expect(dialog.querySelector('.pub-settings__error')?.textContent).toBe(m.publish_rule_amount_invalid());
  });

  it('a rule never covers the first Live publish, and the dialog says so next to the button', () => {
    const live = open(aTarget());
    const note = live.dialog.querySelector('.pub-settings__first-live');
    expect(note?.textContent).toBe(m.publish_rule_first_live());
    expect(note?.parentElement).toBe(live.button('Add a Rule…')!.parentElement);
    live.dialog.remove();

    // On Test there is no first-Live note and no "Only versions that worked on Test".
    const test = open(aTestTarget());
    expect(test.dialog.querySelector('.pub-settings__first-live')).toBeNull();
    test.button('Add a Rule…')!.click();
    expect(test.dialog.querySelector('#pub-rule-test-first')).toBeNull();
  });

  it('removing a rule asks first', async () => {
    const { client, dialog, button, onChanged } = open(aTarget({ rules: [aRule()] }));

    const rule = dialog.querySelector<HTMLElement>('.pub-rule')!;
    expect(rule.textContent).toContain(new Intl.NumberFormat('en', { style: 'currency', currency: 'EUR' }).format(20));
    expect(rule.textContent).toContain(m.publish_rule_test_first());
    button('Remove', rule)!.click();
    await settle();

    const confirm = document.querySelector<HTMLElement>('dialog[role="alertdialog"]')!;
    expect(confirm).not.toBeNull();
    expect(client.revokePublishRule).not.toHaveBeenCalled();
    [...confirm.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === m.publish_rule_remove_confirm())!.click();
    await settle();

    expect(client.revokePublishRule).toHaveBeenCalledWith('rule-1');
    expect(onChanged).toHaveBeenCalled();
    expect(dialog.querySelectorAll('.pub-rule')).toHaveLength(0);
  });

  it('a revoked rule is not listed', () => {
    const { dialog } = open(aTarget({ rules: [aRule({ revokedAt: '2026-10-20T00:00:00.000Z' })] }));
    expect(dialog.querySelectorAll('.pub-rule')).toHaveLength(0);
    expect(dialog.textContent).toContain(m.publish_rules_none());
  });

  it('no text contains the word Deploy', () => {
    for (const locale of LOCALES) {
      setLocale(locale);
      const { dialog, button } = open(aTarget({ rules: [aRule()] }));
      button(m.publish_rule_add())!.click();
      expect(dialog.textContent, locale).not.toMatch(/deploy/i);
      dialog.remove();
    }
  });
});

describe('automatic go-live in the settings', () => {
  it('the switch row turns automatic publishing off and on', async () => {
    const target = aTarget();
    const client = stubClient({
      setGoLive: vi.fn(async (_projectId: string, on: boolean) => ({ state: on ? 'on' : 'off', documentId: 'doc-1', testAccessKey: false })),
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [{ ...target, rules: [aRule({ id: 'rule-golive' })] }] })),
    });
    const onChanged = vi.fn();
    const dialog = openTargetSettings({ client, target, onChanged, reducedMotion: true, goLive: { projectId: 'p1', status: { state: 'off', documentId: 'doc-1', testAccessKey: false } } });
    const toggle = dialog.querySelector<HTMLInputElement>('.pub-golive-switch input[type=checkbox]')!;
    expect(dialog.querySelector('.pub-golive-switch')!.textContent).toContain(m.publish_golive_switch_label());
    expect(dialog.querySelector('.pub-golive-switch')!.textContent).toContain(m.publish_golive_switch_off());
    expect(toggle.checked).toBe(false);
    toggle.click();
    await settle();
    expect(client.setGoLive).toHaveBeenCalledWith('p1', true);
    expect(dialog.querySelector('.pub-golive-switch')!.textContent).toContain(m.publish_golive_switch_on());
    expect(onChanged).toHaveBeenCalled();
    // The rules the switch made show at once.
    expect(dialog.querySelectorAll('.pub-rules li')).toHaveLength(1);
    toggle.click();
    await settle();
    expect(client.setGoLive).toHaveBeenLastCalledWith('p1', false);
  });

  it('no switch before the first Live publish, and none on Test', () => {
    const unavailable = openTargetSettings({ client: stubClient({}), target: aTarget(), goLive: { projectId: 'p1', status: { state: 'unavailable', documentId: null, testAccessKey: false } } });
    expect(unavailable.querySelector('.pub-golive-switch')).toBeNull();
    unavailable.remove();
    const test = openTargetSettings({ client: stubClient({}), target: aTestTarget(), goLive: { projectId: 'p1', status: { state: 'on', documentId: null, testAccessKey: false } } });
    expect(test.querySelector('.pub-golive-switch')).toBeNull();
  });
});
