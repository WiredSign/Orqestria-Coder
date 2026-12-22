/**
 * An environment's settings (the card's Settings, design §9.2 and §6.3), as a `cai-dialog`:
 *
 * - the connection: the account and the region (a host that picks its own says so);
 * - the values the app needs, each only "Set" or "Not set": a value never comes back;
 * - the standing rules: each with its cost limit per month and, on Live, whether only versions that
 *   worked on Test are covered, with **Remove**, which asks first (`confirmAction`) and revokes it;
 *   **Add a Rule…** opens a short form. A rule never covers the first publish to Live, and the
 *   dialog says so next to the button.
 */
import { getLocale, m } from '@orqestria/i18n';
import { ApiError, type GoLiveStatus, type OrqestriaClient } from '../../src/client/api';
import { h, icon } from '../../src/dom';
import { confirmAction } from '../../src/render/confirmDialog';
import { envName } from './overview';
import { providerName } from './texts';
import type { DeploymentRule, TargetView } from './types';

export interface TargetSettingsOptions {
  client: OrqestriaClient;
  target: TargetView;
  /** A rule was added or removed: the page reads the overview again. */
  onChanged?: () => void;
  reducedMotion?: boolean;
  /** Automatic go-live of the project: its switch shows on Live once there is a Live release. */
  goLive?: { projectId: string; status: GoLiveStatus };
}

/** The currencies a cost limit is given in; the plan's costs are compared in the same one. */
const CURRENCIES = ['EUR', 'USD', 'GBP', 'HUF'] as const; // i18n-ignore: currency codes

const errorText = (error: unknown): string => (error instanceof ApiError || error instanceof Error ? error.message : String(error));

function money(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat(getLocale(), { style: 'currency', currency }).format(amount);
  } catch {
    return `${new Intl.NumberFormat(getLocale()).format(amount)} ${currency}`;
  }
}

/** The currency a new rule starts with: the page's language's usual one. */
function defaultCurrency(): string {
  return getLocale() === 'hu' ? 'HUF' : 'EUR';
}

export function openTargetSettings(o: TargetSettingsOptions): HTMLDialogElement {
  const { client, target } = o;
  const live = target.environment === 'live';
  let rules: DeploymentRule[] = target.rules.filter((rule) => rule.revokedAt === null);
  const titleId = 'pub-settings-title';
  const dialog = h('dialog', { class: 'cai-dialog pub-settings', 'aria-labelledby': titleId });
  const close = h('button', { type: 'button', class: 'pub-settings__close', 'aria-label': m.common_close() }, icon('bx-x'));
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());

  const value = (name: string, set: boolean) => h('li', { class: 'pub-settings__value pub-value', 'data-state': set ? 'set' : 'not_set' },
    h('span', { class: 'pub-value__name' }, name), h('span', { class: 'pub-value__state' }, set ? m.publish_values_set() : m.publish_values_not_set()));

  const error = h('p', { class: 'cai-error pub-settings__error', role: 'alert' });
  const list = h('ul', { class: 'pub-rules' });
  const form = h('div', { class: 'pub-rule-form', hidden: true });
  const add = h('button', { type: 'button', class: 'cai-button', 'aria-expanded': 'false', 'aria-controls': 'pub-rule-form' }, icon('bx-plus'), m.publish_rule_add());
  form.id = 'pub-rule-form';

  // Automatic go-live (go-live design §3.1): on, the switch's standing rules show in the list below.
  const goLive = live && o.goLive && o.goLive.status.state !== 'unavailable' ? o.goLive : null;
  const goLiveRow = goLive ? (() => {
    const toggle = h('input', { type: 'checkbox', role: 'switch', id: 'pub-golive-switch' }) as HTMLInputElement;
    toggle.checked = goLive.status.state === 'on';
    const state = h('p', { class: 'pub-muted pub-golive-switch__state' });
    const show = () => {
      state.textContent = toggle.checked ? m.publish_golive_switch_on() : m.publish_golive_switch_off();
    };
    show();
    toggle.addEventListener('change', () => {
      const on = toggle.checked;
      toggle.disabled = true;
      error.textContent = '';
      void client.setGoLive(goLive.projectId, on)
        .then(async (status) => {
          toggle.checked = status.state === 'on';
          show();
          o.onChanged?.();
          const overview = await client.publishOverview(goLive.projectId);
          const now = overview.targets.find((candidate) => candidate.id === target.id);
          if (now) rules = now.rules.filter((rule) => rule.revokedAt === null);
          drawRules();
        })
        .catch((failure: unknown) => {
          toggle.checked = !on;
          show();
          error.textContent = errorText(failure);
        })
        .finally(() => {
          toggle.disabled = false;
        });
    });
    return h('div', { class: 'pub-golive-switch' },
      h('label', { for: 'pub-golive-switch' }, toggle, ' ', m.publish_golive_switch_label()), state);
  })() : null;

  const drawRules = (): void => {
    if (rules.length === 0) {
      list.replaceChildren(h('li', { class: 'pub-muted' }, m.publish_rules_none()));
      return;
    }
    list.replaceChildren(...rules.map((rule) => {
      const remove = h('button', { type: 'button', class: 'cai-button cai-button--small' }, m.common_remove());
      remove.addEventListener('click', async () => {
        const done = await confirmAction({
          tone: 'delete', iconName: 'bx-trash', title: m.publish_rule_remove_title(), body: m.publish_rule_remove_body(),
          confirmLabel: m.publish_rule_remove_confirm(), busyLabel: m.publish_rule_removing(), cancelLabel: m.common_cancel(),
          reducedMotion: o.reducedMotion,
          action: async () => {
            try {
              await client.revokePublishRule(rule.id);
              return { ok: true };
            } catch (failure) {
              return { ok: false, reason: errorText(failure) };
            }
          },
        });
        if (!done) return;
        rules = rules.filter((kept) => kept.id !== rule.id);
        drawRules();
        o.onChanged?.();
      });
      return h('li', { class: 'pub-rule' },
        h('div', { class: 'pub-rule__text' },
          h('span', {}, m.publish_rule_limit({ amount: money(rule.costLimit.amount, rule.costLimit.currency) })),
          rule.requireTestFirst ? h('span', { class: 'pub-muted' }, m.publish_rule_test_first()) : null),
        remove);
    }));
  };

  const drawForm = (): void => {
    const amount = h('input', { id: 'pub-rule-amount', class: 'pub-input', type: 'number', min: '0', step: '1', inputmode: 'decimal' });
    amount.value = '0';
    const currency = h('select', { id: 'pub-rule-currency', class: 'pub-input' }, ...CURRENCIES.map((code) => h('option', { value: code }, code)));
    currency.value = defaultCurrency();
    const testFirst = live ? h('input', { id: 'pub-rule-test-first', type: 'checkbox' }) : null;
    if (testFirst) testFirst.checked = true;
    const save = h('button', { type: 'button', class: 'cai-button cai-button--dark' }, m.publish_rule_save());
    const cancel = h('button', { type: 'button', class: 'cai-button' }, m.common_cancel());
    cancel.addEventListener('click', () => {
      form.hidden = true;
      add.setAttribute('aria-expanded', 'false');
      error.textContent = '';
      add.focus();
    });
    save.addEventListener('click', async () => {
      error.textContent = '';
      const limit = Number(amount.value);
      if (amount.value.trim() === '' || !Number.isFinite(limit) || limit < 0) {
        error.textContent = m.publish_rule_amount_invalid();
        amount.focus();
        return;
      }
      save.disabled = true;
      try {
        const made = await client.createPublishRule({
          targetId: target.id, costLimit: { amount: limit, currency: currency.value, period: 'month' }, requireTestFirst: testFirst?.checked ?? false,
        });
        rules = [...rules, made];
        drawRules();
        form.hidden = true;
        add.setAttribute('aria-expanded', 'false');
        o.onChanged?.();
        add.focus();
      } catch (failure) {
        error.textContent = errorText(failure);
      } finally {
        save.disabled = false;
      }
    });
    form.replaceChildren(
      h('div', { class: 'pub-rule-form__row' },
        h('div', { class: 'pub-field' }, h('label', { for: 'pub-rule-amount' }, m.publish_rule_amount_label()), amount),
        h('div', { class: 'pub-field' }, h('label', { for: 'pub-rule-currency' }, m.publish_rule_currency_label()), currency)),
      ...(testFirst ? [h('div', { class: 'pub-check-row' }, testFirst, h('label', { for: 'pub-rule-test-first' }, m.publish_rule_test_first()))] : []),
      h('div', { class: 'pub-rule-form__actions' }, cancel, save));
  };

  add.addEventListener('click', () => {
    drawForm();
    form.hidden = false;
    add.setAttribute('aria-expanded', 'true');
    form.querySelector<HTMLInputElement>('#pub-rule-amount')?.focus();
  });
  drawRules();

  const region = target.region ?? m.publish_settings_region_host({ provider: providerName(target.provider) });
  dialog.append(
    h('header', { class: 'pub-settings__head' }, h('h2', { id: titleId }, m.publish_settings_title({ environment: envName(target.environment) })), close),
    h('section', { class: 'pub-settings__section' },
      h('h3', {}, m.publish_settings_connection()),
      h('dl', { class: 'pub-settings__facts' },
        h('div', { class: 'pub-settings__account' }, h('dt', {}, m.publish_plan_account()), h('dd', {}, target.account?.name ?? m.publish_plan_account_unknown())),
        h('div', { class: 'pub-settings__region' }, h('dt', {}, m.publish_settings_region()), h('dd', {}, region)))),
    h('section', { class: 'pub-settings__section' },
      h('h3', {}, m.publish_settings_values()),
      target.secrets.length
        ? h('ul', { class: 'pub-values pub-settings__values' }, ...target.secrets.map((secret) => value(secret.name, secret.set)))
        : h('p', { class: 'pub-muted' }, m.publish_settings_no_values())),
    h('section', { class: 'pub-settings__section' },
      h('h3', {}, m.publish_rules_title()),
      goLiveRow,
      h('p', { class: 'pub-muted' }, m.publish_rules_intro()),
      list,
      h('div', { class: 'pub-settings__add' }, add, live ? h('p', { class: 'pub-settings__first-live' }, m.publish_rule_first_live()) : null),
      form,
      error),
    h('div', { class: 'cai-dialog__actions' }, (() => {
      const done = h('button', { type: 'button', class: 'cai-button cai-button--dark' }, m.common_close());
      done.addEventListener('click', () => dialog.close());
      return done;
    })()));
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}
