import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FileSetupAction, FileSetupView } from '../app/publish/types';
import { renderPlanSummary } from '../app/publish/planSummary';
import { publishedUrl } from '../app/publish/overview';
import { RunView } from '../app/publish/runView';
import { PublishWizard } from '../app/publish/wizard';
import { aDraft, aPlan, aQuestion, aRelease, aRunView, aTarget, LOCALES, setLocale, settle, stubClient } from './publishFixtures';

const CONNECTION = { protocol: 'sftp' as const, host: 'hosting.example', port: 22, username: 'website', auth: 'password' as const, root: '', publicUrl: '', allowPlainFtp: false };
const KEY = { publicKey: 'ssh-ed25519 AAAAtest website-key', fingerprint: 'SHA256:public', filename: 'website.pub' };
function setup(over: Partial<FileSetupView> = {}): FileSetupView {
  return { targetId: 'target-live', stage: 'server', connection: null, credentialSet: false, key: null, hostKey: null,
    check: { state: 'unchecked', checkedAt: null }, folders: [], policy: { version: 1, publish: 'ask', overwrite: 'ask', rollback: 'ask' },
    guide: { steps: [], browserAvailable: false }, ...over };
}
function mount(view: FileSetupView, over: Record<string, unknown> = {}) {
  const draft = aDraft(aQuestion({ id: 'connect.files', phase: 'connect', kind: 'file_setup' }));
  const client = stubClient({ publishDraft: vi.fn(async () => draft), publishFileSetup: vi.fn(async () => view),
    publishFileAction: vi.fn(async () => view), answerPublishQuestion: vi.fn(async () => draft), ...over });
  const go = vi.fn(); const wizard = new PublishWizard({ client, go }); document.body.append(wizard.el);
  const el = wizard.el;
  const next = () => el.querySelector<HTMLButtonElement>('#publish-next')!;
  const button = (label: string) => [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label)!;
  return { client, go, wizard, el, next, button, show: async () => { await wizard.show('p1', 'live'); await settle(); } };
}
function fill(id: string, value: string, event = 'input') {
  const input = document.getElementById(id) as HTMLInputElement;
  input.value = value; input.dispatchEvent(new Event(event, { bubbles: true }));
}
function check(id: string) { const input = document.getElementById(id) as HTMLInputElement; input.checked = true; input.dispatchEvent(new Event('change', { bubbles: true })); }
afterEach(() => { document.body.replaceChildren(); localStorage.clear(); vi.restoreAllMocks(); });

describe('file hosting setup', () => {
  it('links an explicitly configured and verified file-host HTTP address without accepting other schemes', () => {
    for (const environment of ['test', 'live'] as const) {
      const target = aTarget({ provider: 'sftp', environment });
      expect(publishedUrl('http://website.example/', target, true)).toBe('http://website.example/');
      expect(publishedUrl('http://website.example/', target, false)).toBeNull();
      expect(publishedUrl('javascript:alert(1)', target, true)).toBeNull();
      expect(publishedUrl('ftp://website.example/', target, true)).toBeNull();
    }
    expect(publishedUrl('http://website.example/', aTarget(), true)).toBeNull();
    expect(publishedUrl('http://website.example/', aTarget({ provider: 'ssh_docker' }), true)).toBeNull();
  });

  it.each(LOCALES)('reports file-host HTTPS only when the actual HTTPS address was verified in %s', async (locale) => {
    setLocale(locale);
    for (const [url, verified, protectedAddress] of [['http://website.example/', true, false], ['https://website.example/', false, false], ['https://website.example/', true, true]] as const) {
      const run = aRunView({ verification: { ok: verified, verifiedBy: 'app', checks: [] } });
      const target = aTarget({ provider: 'sftp', liveRelease: aRelease({ runId: run.id, url }) });
      const client = stubClient({ publishRun: vi.fn(async () => run), publishPlan: vi.fn(async () => aPlan()),
        publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [target] })), publishRunLog: vi.fn(async () => ({ lines: [], next: 0 })) });
      const view = new RunView({ client, go: vi.fn(), projectId: () => 'p1' }); document.body.append(view.el); await view.show(run.id);
      const https = view.el.querySelector<HTMLElement>('.pub-run__https')!;
      expect(https.dataset.tone).toBe(protectedAddress ? 'ok' : 'warn');
      expect(https.textContent).toContain(protectedAddress ? m.publish_domain_tls_ok() : m.publish_ssh_https_unverified());
      expect(https.textContent).not.toContain(m.publish_files_provider_name());
      view.hide(); view.el.remove();
    }
  });

  it('does not advertise existing file hosting as free while retaining other resource cost badges', () => {
    const plan = aPlan({ resourceDiff: [{ action: 'change', item: 'file_hosting', name: 'host:/www', paid: false }, { action: 'create', item: 'vercel_project', name: 'web', paid: false }],
      cost: [{ kind: 'billed_elsewhere', item: 'file_hosting' }] });
    const summary = renderPlanSummary(plan, { primaryLabel: m.publish_approve_live(), onApprove: async () => {}, onCancel: () => {}, provider: 'sftp' });
    expect(summary.querySelector('.pub-plan__list li')?.querySelector('.pub-mark')).toBeNull();
    expect(summary.querySelectorAll('.pub-mark--free')).toHaveLength(1);
    expect(summary.textContent).toContain(m.publish_cost_billed_elsewhere());
  });
  it.each(LOCALES)('starts with four simple localized steps and SFTP defaults in %s', async (locale) => {
    setLocale(locale); const w = mount(setup()); await w.show();
    expect(w.el.querySelectorAll('.pub-files-progress li')).toHaveLength(4);
    expect(w.el.querySelector<HTMLInputElement>('#pub-files-port')?.value).toBe('22');
    expect(w.el.querySelector<HTMLSelectElement>('#pub-files-protocol')?.value).toBe('sftp');
    expect(w.el.querySelector('label[for=pub-files-host]')?.textContent).toBe(m.publish_files_host());
    expect(w.el.textContent).toContain(m.publish_files_browser_unavailable());
    expect(w.client.publishFileAction).not.toHaveBeenCalled(); w.wizard.hide();
  });

  it('requires plain FTP consent, changes default ports, and never downgrades automatically', async () => {
    const w = mount(setup(), { publishFileAction: vi.fn(async () => setup({ stage: 'access', connection: { ...CONNECTION, protocol: 'ftp', port: 21, allowPlainFtp: true } })) }); await w.show();
    fill('pub-files-host', CONNECTION.host); fill('pub-files-user', CONNECTION.username);
    fill('pub-files-protocol', 'ftps', 'change');
    expect(w.el.querySelector<HTMLInputElement>('#pub-files-port')?.value).toBe('21');
    fill('pub-files-protocol', 'ftp', 'change');
    expect(w.next().disabled).toBe(true);
    check('pub-files-plain'); w.next().click(); await settle();
    expect(w.client.publishFileAction).toHaveBeenCalledExactlyOnceWith('target-live', { action: 'configure', host: CONNECTION.host, username: CONNECTION.username, auth: 'password', protocol: 'ftp', port: 21, allowPlainFtp: true });
    expect(w.client.answerPublishQuestion).not.toHaveBeenCalled(); w.wizard.hide();
  });

  it('saves connection fields before leaving and resumes the saved access step', async () => {
    const saved = setup({ stage: 'access', connection: CONNECTION });
    const w = mount(setup(), { publishFileAction: vi.fn(async () => saved) }); await w.show();
    fill('pub-files-host', CONNECTION.host); fill('pub-files-user', CONNECTION.username);
    w.button(m.publish_wizard_later()).click(); await settle();
    expect(w.client.publishFileAction).toHaveBeenCalledTimes(1); expect(w.go).toHaveBeenCalledWith('#/publish'); w.wizard.hide();
    const resume = mount(saved); await resume.show();
    expect(resume.el.querySelector('[data-file-stage]')?.getAttribute('data-file-stage')).toBe('access'); resume.wizard.hide();
  });

  it('sends a password once, clears it from the screen, and checks after saving', async () => {
    const view = setup({ stage: 'access', connection: CONNECTION });
    let finish!: (view: FileSetupView) => void;
    const publishFileAction = vi.fn((_id: string, action: FileSetupAction) => action.action === 'credential'
      ? new Promise<FileSetupView>((resolve) => { finish = resolve; }) : Promise.resolve({ ...view, credentialSet: true }));
    const w = mount(view, { publishFileAction }); await w.show();
    fill('pub-files-password', 'private password'); const next = w.next(); next.click(); next.click();
    expect(publishFileAction).toHaveBeenCalledTimes(1);
    expect(w.el.querySelector<HTMLInputElement>('#pub-files-password')?.value).toBe('');
    finish({ ...view, credentialSet: true }); await settle();
    expect(publishFileAction.mock.calls.map(([, action]) => action.action)).toEqual(['credential', 'check']);
    expect(w.el.textContent).not.toContain('private password'); expect(w.client.answerPublishQuestion).not.toHaveBeenCalled(); w.wizard.hide();
  });

  it('generates a key and keeps the provider-panel task visible before checking', async () => {
    const view = setup({ stage: 'access', connection: { ...CONNECTION, auth: 'key' }, guide: { browserAvailable: false, steps: [{ id: 'key', title: 'Add public key', body: 'Paste into hosting panel', command: 'safe connection test' }] } });
    const w = mount(view, { publishFileAction: vi.fn(async () => ({ ...view, key: KEY, credentialSet: true })) }); await w.show();
    w.next().click(); await settle();
    expect(w.client.publishFileAction).toHaveBeenCalledExactlyOnceWith('target-live', { action: 'generate_key' });
    expect(w.el.querySelector<HTMLInputElement>('.pub-copy__value')?.value).toBe(KEY.publicKey); expect(w.el.querySelector('.pub-files-key-guide')?.closest('details')).toBeNull();
    expect(w.client.answerPublishQuestion).not.toHaveBeenCalled(); w.wizard.hide();
  });

  it('imports a private key only in an action and clears it before waiting for the server', async () => {
    const view = setup({ stage: 'access', connection: { ...CONNECTION, auth: 'key' } });
    const w = mount(view, { publishFileAction: vi.fn(async () => ({ ...view, credentialSet: true })) }); await w.show();
    fill('pub-files-private-key', 'private-key-content'); fill('pub-files-passphrase', 'key-passphrase');
    w.button(m.publish_files_import_key()).click(); await settle();
    expect(w.client.publishFileAction).toHaveBeenCalledWith('target-live', { action: 'credential', value: 'private-key-content', passphrase: 'key-passphrase' });
    expect(w.el.querySelector<HTMLTextAreaElement>('#pub-files-private-key')?.value).toBe('');
    expect(w.el.querySelector<HTMLInputElement>('#pub-files-passphrase')?.value).toBe(''); w.wizard.hide();
  });

  it('requires exact host fingerprint approval before checking and resets the checkbox on new evidence', async () => {
    const view = setup({ stage: 'access', connection: CONNECTION, credentialSet: true, hostKey: { fingerprint: 'SHA256:server', trusted: false, changed: true }, check: { state: 'host_changed', checkedAt: null } });
    const w = mount(view); await w.show(); expect(w.next().disabled).toBe(true);
    check('pub-files-trust'); w.next().click(); await settle();
    expect(w.client.publishFileAction).toHaveBeenCalledWith('target-live', { action: 'trust', fingerprint: 'SHA256:server' });
    expect(w.next().disabled).toBe(true); expect(w.client.answerPublishQuestion).not.toHaveBeenCalled(); w.wizard.hide();
  });

  it('uses real discovered folder choices and saves both folder and public address before checking', async () => {
    const view = setup({ stage: 'folder', connection: CONNECTION, credentialSet: true, folders: ['/public_html', '/www'], check: { state: 'connected', checkedAt: 'now' } });
    const w = mount(view); await w.show();
    w.button('/public_html').click(); fill('pub-files-url', 'https://example.test');
    w.next().click(); await settle();
    expect(w.client.publishFileAction).toHaveBeenCalledWith('target-live', { action: 'folder', root: '/public_html', publicUrl: 'https://example.test' });
    expect(w.client.publishFileAction).toHaveBeenCalledTimes(1); w.wizard.hide();
  });

  it('allows per-operation approval choices and persists them when saving for later', async () => {
    const view = setup({ stage: 'permissions', connection: CONNECTION });
    const w = mount(view); await w.show();
    expect(w.el.querySelector<HTMLSelectElement>('#pub-files-overwrite')?.value).toBe('ask');
    expect(w.el.querySelector<HTMLSelectElement>('#pub-files-rollback')?.value).toBe('ask');
    fill('pub-files-publish', 'allow', 'change'); fill('pub-files-overwrite', 'deny', 'change');
    expect(w.el.textContent).toContain(m.publish_files_overwrite_denied());
    w.button(m.publish_wizard_later()).click(); await settle();
    expect(w.client.publishFileAction).toHaveBeenCalledWith('target-live', { action: 'policy', policy: { version: 1, publish: 'allow', overwrite: 'deny', rollback: 'ask' } });
    expect(w.go).toHaveBeenCalledWith('#/publish'); w.wizard.hide();
  });

  it('shows connection failure help and allows editing details without changing protocol', async () => {
    const view = setup({ stage: 'access', connection: { ...CONNECTION, protocol: 'ftps', port: 21 }, credentialSet: true,
      check: { state: 'tls_failed', checkedAt: 'now', message: 'Check certificate with your provider' } });
    const w = mount(view); await w.show(); expect(w.el.textContent).toContain('Check certificate with your provider');
    w.button(m.publish_files_edit_connection()).click();
    expect(w.el.querySelector<HTMLSelectElement>('#pub-files-protocol')?.value).toBe('ftps');
    expect(w.client.publishFileAction).not.toHaveBeenCalled(); w.wizard.hide();
  });

  it('advances only on backend readiness and ignores double Finish clicks', async () => {
    const view = setup({ stage: 'ready', connection: { ...CONNECTION, root: '/www', publicUrl: 'https://example.test' }, credentialSet: true, check: { state: 'ready', checkedAt: 'now' } });
    const w = mount(view); await w.show(); const next = w.next(); next.click(); next.click(); await settle();
    expect(w.client.answerPublishQuestion).toHaveBeenCalledExactlyOnceWith('p1', 'live', 'app', 'connect.files', true, 1); w.wizard.hide();
    const invalid = mount({ ...view, check: { state: 'unchecked', checkedAt: null } }); await invalid.show(); expect(invalid.next().disabled).toBe(true); invalid.wizard.hide();
  });

  it('refreshes the draft version after setup saves before answering Finish once', async () => {
    const draft = aDraft(aQuestion({ id: 'connect.files', phase: 'connect', kind: 'file_setup' }));
    const publishDraft = vi.fn().mockResolvedValueOnce(draft).mockResolvedValue({ ...draft, version: 9 });
    const view = setup({ stage: 'ready', connection: CONNECTION, credentialSet: true, check: { state: 'ready', checkedAt: 'now' } });
    const w = mount(view, { publishDraft }); await w.show();
    const next = w.next(); next.click(); next.click(); await settle();
    expect(publishDraft).toHaveBeenCalledTimes(2);
    expect(w.client.answerPublishQuestion).toHaveBeenCalledExactlyOnceWith('p1', 'live', 'app', 'connect.files', true, 9);
    w.wizard.hide();
  });

  it('ignores a late credential response and does not check after leaving', async () => {
    let finish!: (view: FileSetupView) => void;
    const view = setup({ stage: 'access', connection: CONNECTION });
    const w = mount(view, { publishFileAction: vi.fn(() => new Promise<FileSetupView>((resolve) => { finish = resolve; })) }); await w.show();
    fill('pub-files-password', 'private'); w.next().click(); w.wizard.hide(); finish({ ...view, credentialSet: true }); await settle();
    expect(w.client.publishFileAction).toHaveBeenCalledTimes(1); expect(w.client.answerPublishQuestion).not.toHaveBeenCalled();
  });

  it('uses a localized recovery message for a browser failure instead of showing raw error contents', async () => {
    const view = setup({ stage: 'access', connection: CONNECTION, credentialSet: true });
    const w = mount(view, { publishFileAction: vi.fn(async () => { throw new Error('raw transport contents'); }) }); await w.show();
    w.next().click(); await settle();
    expect(w.el.textContent).toContain(m.publish_files_request_failed()); expect(w.el.textContent).not.toContain('raw transport contents');
    expect(w.next().disabled).toBe(false); w.wizard.hide();
  });

  it.each(LOCALES)('completes the FTPS password journey with one clear next action in %s', async (locale) => {
    setLocale(locale); let current = setup();
    const publishFileAction = vi.fn(async (_id: string, input: FileSetupAction): Promise<FileSetupView> => {
      if (input.action === 'configure') current = { ...current, stage: 'access', connection: { ...input, root: '/', publicUrl: '' } };
      if (input.action === 'credential') current = { ...current, credentialSet: true };
      if (input.action === 'check') current = { ...current, stage: 'folder', folders: ['/public_html'], check: { state: 'connected', checkedAt: 'now' } };
      if (input.action === 'folder') current = { ...current, stage: 'permissions', connection: { ...current.connection!, root: input.root, publicUrl: input.publicUrl } };
      if (input.action === 'policy') current = { ...current, stage: 'ready', policy: input.policy, check: { state: 'ready', checkedAt: 'now' } };
      return current;
    });
    const w = mount(current, { publishFileAction }); await w.show();
    fill('pub-files-host', 'ftp.example.test'); fill('pub-files-user', 'my-site'); fill('pub-files-protocol', 'ftps', 'change');
    w.next().click(); await settle();
    expect(w.el.querySelector('#publish-q-title')?.textContent).toBe(m.publish_files_access_title());
    fill('pub-files-password', 'test-password'); w.next().click(); await settle();
    expect(w.el.querySelector('#publish-q-title')?.textContent).toBe(m.publish_files_folder_title());
    w.button('/public_html').click(); fill('pub-files-url', 'https://example.test/'); w.next().click(); await settle();
    expect(w.el.querySelector('#publish-q-title')?.textContent).toBe(m.publish_files_permissions_title());
    expect(w.el.textContent).toContain(m.publish_files_scope());
    w.next().click(); await settle(); expect(w.el.textContent).toContain(m.publish_files_ready_verified());
    w.next().click(); await settle();
    expect(publishFileAction.mock.calls.map(([, input]) => input.action)).toEqual(['configure', 'credential', 'check', 'folder', 'policy']);
    expect(w.client.answerPublishQuestion).toHaveBeenCalledExactlyOnceWith('p1', 'live', 'app', 'connect.files', true, 1);
    expect(w.el.textContent).not.toContain('test-password'); w.wizard.hide();
  });

  it('reloads through the owner-session handoff and never checks with the old authority', async () => {
    const replace = vi.spyOn(window.location, 'replace').mockImplementation(() => {});
    const ownerSessionPath = `/owner-session?ticket=${'a'.repeat(64)}`;
    const view = setup({ stage: 'access', connection: CONNECTION });
    const w = mount(view, { publishFileAction: vi.fn(async () => ({ ...view, credentialSet: true, reloadRequired: true, ownerSessionPath })) }); await w.show();
    fill('pub-files-password', 'private'); w.next().click(); await settle();
    expect(replace).toHaveBeenCalledExactlyOnceWith(ownerSessionPath + window.location.hash);
    expect(w.client.publishFileAction).toHaveBeenCalledTimes(1); expect(w.client.answerPublishQuestion).not.toHaveBeenCalled(); w.wizard.hide();
  });

  it('rejects an external owner-session redirect and uses a local reload', async () => {
    const replace = vi.spyOn(window.location, 'replace').mockImplementation(() => {});
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
    const view = setup({ stage: 'access', connection: CONNECTION });
    const w = mount(view, { publishFileAction: vi.fn(async () => ({ ...view, credentialSet: true, reloadRequired: true, ownerSessionPath: 'https://external.example/owner-session' })) }); await w.show();
    fill('pub-files-password', 'private'); w.next().click(); await settle();
    expect(replace).not.toHaveBeenCalled(); expect(reload).toHaveBeenCalledTimes(1); expect(w.client.publishFileAction).toHaveBeenCalledTimes(1); w.wizard.hide();
  });

  it('preserves a failed address for correction and does not turn a folder failure into readiness', async () => {
    const view = setup({ stage: 'folder', connection: { ...CONNECTION, root: '/www', publicUrl: 'https://wrong.example/' }, credentialSet: true,
      check: { state: 'address_mismatch', checkedAt: 'now', message: m.srv_files_address_mismatch() } });
    const w = mount(view); await w.show();
    expect(w.el.querySelector<HTMLInputElement>('#pub-files-url')?.value).toBe('https://wrong.example/');
    expect(w.el.textContent).toContain(m.srv_files_address_mismatch()); expect(w.el.textContent).not.toContain(m.publish_files_ready_verified());
    fill('pub-files-url', 'https://correct.example/'); w.next().click(); await settle();
    expect(w.client.publishFileAction).toHaveBeenCalledWith('target-live', { action: 'folder', root: '/www', publicUrl: 'https://correct.example/' });
    expect(w.client.answerPublishQuestion).not.toHaveBeenCalled(); w.wizard.hide();
  });
});
