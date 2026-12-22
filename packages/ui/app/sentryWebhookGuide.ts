/**
 * Guide for the optional instant delivery: Sentry's "New internal integration" form, field by
 * field, with what Orqestria needs in each (most stay empty). The webhook URL is built from the
 * public address of a tunnel to this machine, since Sentry cannot reach 127.0.0.1.
 *
 * The events match what the runtime handles: issue created (new Bug), unresolved (reopen),
 * resolved and archived (status), and error created. Issue & Event: Read is the only permission
 * those webhooks need.
 */
import { m } from '@orqestria/i18n';
import { h, icon } from '../src/dom';

/** Opens a link in a new tab without handing it this page. */
const NEW_TAB_REL = 'noopener noreferrer'; // i18n-ignore: a rel value

export interface WebhookGuideOptions {
  /** Sentry's new internal integration form for the organization. */
  integrationUrl: string;
  /** The runtime's webhook path; null until the connection is saved. */
  webhookPath: string | null;
  /** What the tunnel forwards to. */
  localOrigin: string;
}

/**
 * A message whose {inputs} are nodes (a bold Sentry label, a link, code): it is rendered with markers
 * in their place and split back into text and those nodes, so a translation can reorder them.
 */
function compose<K extends string>(render: (marks: Record<K, string>) => string, parts: Record<K, Node>): Array<Node | string> {
  const marks = Object.fromEntries(Object.keys(parts).map((key) => [key, `\u0001${key}\u0001`])) as Record<K, string>;
  return render(marks).split('\u0001').map((piece, i) => (i % 2 ? parts[piece as K] : piece)).filter((piece) => piece !== '');
}

function copyButton(text: () => string, label: string): HTMLButtonElement {
  const button = h('button', { type: 'button', class: 'cai-button cai-button--small', 'aria-label': label }, icon('bx-copy'), m.common_copy());
  button.addEventListener('click', () => {
    void navigator.clipboard?.writeText(text()).then(() => {
      button.replaceChildren(icon('bx-check'), m.common_copied());
      setTimeout(() => button.replaceChildren(icon('bx-copy'), m.common_copy()), 1500);
    }, () => undefined);
  });
  return button;
}

export function openWebhookGuide(options: WebhookGuideOptions): HTMLDialogElement {
  const dialog = h('dialog', { class: 'cai-dialog cai-dialog--wide wh-guide', 'aria-labelledby': 'wh-guide-title' });
  const tunnel = `cloudflared tunnel --url ${options.localOrigin}`; // i18n-ignore: a shell command

  const publicUrl = h('input', { type: 'url', placeholder: 'https://abc-def.trycloudflare.com', 'aria-label': m.integrations_guide_tunnel_address(), autocomplete: 'off', spellcheck: 'false' });
  let webhookUrl = () => '';
  let urlStep: HTMLElement;
  if (options.webhookPath) {
    const path = options.webhookPath;
    const shown = h('code', { class: 'wh-code wh-webhook-url' });
    webhookUrl = () => `${publicUrl.value.trim().replace(/\/+$/, '') || m.integrations_guide_tunnel_placeholder()}${path}`;
    const sync = () => { shown.textContent = webhookUrl(); };
    publicUrl.addEventListener('input', sync);
    sync();
    urlStep = h('div', {},
      h('label', { class: 'cai-field' }, m.integrations_guide_paste_address(), publicUrl),
      h('div', { class: 'wh-copy' }, shown, copyButton(webhookUrl, m.integrations_guide_copy_webhook_url())));
  } else {
    urlStep = h('p', { class: 'kb-alert' }, m.integrations_guide_save_first());
  }

  // Field names and bold labels are Sentry's own, as its form shows them.
  const field = (name: string, ...value: Array<Node | string>) => h('tr', {}, h('th', { scope: 'row' }, name), h('td', {}, ...value));
  const fields = h('table', { class: 'wh-fields' },
    h('tbody', {},
      field(m.integrations_guide_sentry_name(), ...compose((x) => m.integrations_guide_name_value(x), { name: h('b', {}, 'Orqestria') })),
      field(m.integrations_guide_sentry_webhook_url(), ...compose((x) => m.integrations_guide_webhook_url_value(x), { path: h('code', {}, options.webhookPath ?? '/hooks/sentry/…') })),
      field(m.integrations_guide_sentry_webhook_headers(), m.integrations_guide_webhook_headers_value()),
      field(m.integrations_guide_sentry_alert_action(), m.integrations_guide_leave_off()),
      field(m.integrations_guide_sentry_schema(), m.integrations_guide_leave_empty()),
      field(m.integrations_guide_sentry_permissions(), ...compose((x) => m.integrations_guide_permissions_value(x), { permission: h('b', {}, m.integrations_guide_sentry_issue_event_read()) })),
      field(m.integrations_guide_sentry_webhooks(), ...compose((x) => m.integrations_guide_webhooks_value(x), {
        issues: h('b', {}, m.integrations_guide_sentry_issues_events()),
        errors: h('b', {}, m.integrations_guide_sentry_errors_events()),
      }))));

  const close = h('button', { type: 'button', class: 'cai-button' }, m.common_close());
  close.addEventListener('click', () => {
    dialog.close();
    dialog.remove();
  });
  dialog.addEventListener('close', () => dialog.remove());

  dialog.append(
    h('h2', { id: 'wh-guide-title' }, icon('bx-bolt-circle'), ` ${m.integrations_guide_title()}`),
    h('p', { class: 'dash-muted' }, m.integrations_guide_intro()),
    h('ol', { class: 'wh-steps' },
      h('li', {},
        h('h3', {}, m.integrations_guide_step1_title()),
        h('p', {}, m.integrations_guide_step1_text()),
        h('div', { class: 'wh-copy' }, h('code', { class: 'wh-code' }, tunnel), copyButton(() => tunnel, m.integrations_guide_copy_tunnel_command())),
        urlStep),
      h('li', {},
        h('h3', {}, m.integrations_guide_step2_title()),
        h('p', {}, ...compose((x) => m.integrations_guide_step2_text(x), {
          link: h('a', { href: options.integrationUrl, target: '_blank', rel: NEW_TAB_REL, class: 'cai-button cai-button--small' }, icon('bx-link-external'), m.integrations_open_form()),
        })),
        fields),
      h('li', {},
        h('h3', {}, m.integrations_guide_step3_title()),
        h('p', {}, ...compose((x) => m.integrations_guide_step3_text(x), {
          save: h('b', {}, m.integrations_guide_sentry_save_changes()),
          secret: h('b', {}, m.integrations_guide_sentry_client_secret()),
          field: h('b', {}, m.integrations_webhook_secret()),
        })))),
    h('div', { class: 'cai-dialog__actions' }, close));
  document.body.appendChild(dialog);
  dialog.showModal();
  return dialog;
}
