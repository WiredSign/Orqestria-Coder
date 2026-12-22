import { afterEach, describe, expect, it } from 'vitest';
import { openWebhookGuide } from '../app/sentryWebhookGuide';

afterEach(() => {
  document.querySelectorAll('dialog').forEach((d) => d.remove());
});

const FORM = 'https://acme.sentry.io/settings/developer-settings/new-internal/';

describe('Sentry webhook guide', () => {
  it('opens a modal that links to the form and says what every field needs', () => {
    const dialog = openWebhookGuide({ integrationUrl: FORM, webhookPath: '/hooks/sentry/p1', localOrigin: 'http://127.0.0.1:4317' });
    expect(dialog.open).toBe(true);
    expect(document.body.contains(dialog)).toBe(true);
    expect(dialog.querySelector('a[target="_blank"]')!.getAttribute('href')).toBe(FORM);

    const rows = Object.fromEntries([...dialog.querySelectorAll('.wh-fields tr')].map((tr) => [tr.querySelector('th')!.textContent, tr.querySelector('td')!.textContent]));
    expect(Object.keys(rows)).toEqual(['Name', 'Webhook URL', 'Webhook Headers', 'Alert Action', 'Schema, Overview, Authorized JavaScript Origins', 'Permissions', 'Webhooks']);
    expect(rows.Permissions).toContain('Issue & Event: Read');
    expect(rows.Permissions).toContain('No Access');
    expect(rows.Webhooks).toContain('Issues: Created, Resolved, Unresolved, Archived');
    expect(rows.Webhooks).toContain('Errors: Created');
    expect(rows['Webhook Headers']).toContain('Leave empty');
    expect(dialog.textContent).toContain('cloudflared tunnel --url http://127.0.0.1:4317');
    expect(dialog.textContent).toContain('Client Secret');
  });

  it('builds the webhook URL from the public address of the tunnel', () => {
    const dialog = openWebhookGuide({ integrationUrl: FORM, webhookPath: '/hooks/sentry/p1', localOrigin: 'http://127.0.0.1:4317' });
    const url = () => dialog.querySelector('.wh-webhook-url')!.textContent;
    expect(url()).toBe('https://<your tunnel address>/hooks/sentry/p1');
    const input = dialog.querySelector('input[type="url"]') as HTMLInputElement;
    input.value = ' https://abc-def.trycloudflare.com/ ';
    input.dispatchEvent(new Event('input'));
    expect(url()).toBe('https://abc-def.trycloudflare.com/hooks/sentry/p1');
  });

  it('asks to save the connection first when there is no webhook path yet, and closes cleanly', () => {
    const dialog = openWebhookGuide({ integrationUrl: FORM, webhookPath: null, localOrigin: 'http://127.0.0.1:4317' });
    expect(dialog.querySelector('.wh-webhook-url')).toBeNull();
    expect(dialog.textContent).toContain('Save the Sentry connection first');
    (dialog.querySelector('.cai-dialog__actions .cai-button') as HTMLButtonElement).click();
    expect(document.body.contains(dialog)).toBe(false);
  });
});
