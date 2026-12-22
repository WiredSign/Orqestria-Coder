import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseSshAddress, sshCommandField } from '../app/publish/sshSetup';
import { recommendedSshPolicy } from '../app/publish/sshPermissions';
import type { SshSetupView } from '../app/publish/types';
import { PublishWizard } from '../app/publish/wizard';
import { aDraft, aPlan, aQuestion, aRun, LOCALES, setLocale, settle, stubClient } from './publishFixtures';

const KEY = { publicKey: 'ssh-ed25519 AAAAtest server-key', fingerprint: 'SHA256:public', filename: 'server.pub' };
function setup(over: Partial<SshSetupView> = {}): SshSetupView {
  return { targetId: 'target-live', stage: 'server', connection: null, key: null, hostKey: null,
    check: { state: 'unchecked', checkedAt: null }, policy: null, guide: null, ...over };
}
function mount(view: SshSetupView, over: Record<string, unknown> = {}) {
  const draft = aDraft(aQuestion({ id: 'connect.ssh', phase: 'connect', kind: 'ssh_setup' }));
  const client = stubClient({ publishDraft: vi.fn(async () => draft), publishSshSetup: vi.fn(async () => view),
    publishSshAction: vi.fn(async () => view), answerPublishQuestion: vi.fn(async () => draft), ...over });
  const go = vi.fn();
  const wizard = new PublishWizard({ client, go });
  document.body.append(wizard.el);
  const el = wizard.el;
  const next = () => el.querySelector<HTMLButtonElement>('#publish-next')!;
  const button = (label: string) => [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label)!;
  return { client, go, wizard, el, next, button, show: async () => { await wizard.show('p1', 'live'); await settle(); } };
}
function fill(id: string, value: string) {
  const input = document.getElementById(id) as HTMLInputElement;
  input.value = value; input.dispatchEvent(new Event('input', { bubbles: true }));
}
afterEach(() => { document.body.replaceChildren(); localStorage.clear(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('own-server setup', () => {
  it('parses a pasted SSH address without executing shell commands or accepting arbitrary options', () => {
    expect(parseSshAddress('ssh -p 2222 admin@example.com', '', '22')).toEqual({ host: 'example.com', username: 'admin', port: 2222 });
    expect(parseSshAddress('ssh admin@example.com -p 2200', '', '22')?.port).toBe(2200);
    expect(parseSshAddress('2001:db8::1', 'root', '22')?.host).toBe('2001:db8::1');
    for (const value of ['ssh root@host; rm -rf /', 'ssh -o ProxyCommand=whoami root@host', 'ssh root@host && echo done', '$(whoami)', 'ssh root@host\nwhoami']) {
      expect(parseSshAddress(value, 'root', '22')).toBeNull();
    }
    expect(parseSshAddress('example.com', '', '22')).toBeNull();
    expect(parseSshAddress('example.com', 'root', '65536')).toBeNull();
  });

  it.each(LOCALES)('has localized fields, progress, help and permissions in %s', async (locale) => {
    setLocale(locale);
    const w = mount(setup()); await w.show();
    expect(w.el.querySelector('#publish-q-title')?.textContent).toBe(m.publish_ssh_server_title());
    expect(w.el.querySelectorAll('.pub-ssh-progress li')).toHaveLength(5);
    expect(w.el.querySelector('label[for=pub-ssh-host]')?.textContent).toBe(m.publish_ssh_host());
    expect(w.el.textContent).toContain(m.publish_ssh_browser_unavailable());
    expect(w.el.textContent).toContain(m.publish_ssh_username_hint());
    expect(w.el.querySelector<HTMLInputElement>('#pub-ssh-user')?.value).toBe('');
    expect(w.button(m.publish_ssh_show_guide())).toBeUndefined();
    expect(w.client.publishSshAction).not.toHaveBeenCalled();
    w.wizard.hide();
  });

  it('saves entered connection details before leaving and resumes the server-owned access stage', async () => {
    const configured = setup({ stage: 'access', connection: { host: 'example.com', port: 2222, username: 'admin' } });
    const w = mount(setup(), { publishSshAction: vi.fn(async () => configured) }); await w.show();
    fill('pub-ssh-host', 'ssh -p 2222 admin@example.com');
    w.button(m.publish_wizard_later()).click(); await settle();
    expect(w.client.publishSshAction).toHaveBeenCalledWith('target-live', { action: 'configure', host: 'example.com', port: 2222, username: 'admin' });
    expect(w.go).toHaveBeenCalledWith('#/publish');
    w.wizard.hide();
    const resume = mount(configured); await resume.show();
    expect(resume.el.querySelector('[data-ssh-stage]')?.getAttribute('data-ssh-stage')).toBe('access');
    expect(resume.next().textContent).toBe(m.publish_ssh_generate_key());
    resume.wizard.hide();
  });

  it('generating a public key does not claim a successful connection or answer the wizard', async () => {
    const view = setup({ stage: 'access' });
    const w = mount(view, { publishSshAction: vi.fn(async () => ({ ...view, key: KEY })) }); await w.show();
    w.next().click(); w.next().click(); await settle();
    expect(w.client.publishSshAction).toHaveBeenCalledTimes(1);
    expect(w.el.textContent).toContain(m.publish_ssh_download_key());
    expect(w.el.textContent).not.toContain(m.publish_ssh_ready_verified());
    expect(w.client.answerPublishQuestion).not.toHaveBeenCalled();
    expect(w.next().textContent).toBe(m.publish_ssh_check_connection());
    w.wizard.hide();
  });

  it('requires an explicit fingerprint confirmation and submits exactly the displayed fingerprint', async () => {
    const view = setup({ stage: 'access', key: KEY, hostKey: { fingerprint: 'SHA256:server', trusted: false, changed: true }, check: { state: 'needs_trust', checkedAt: null } });
    const w = mount(view); await w.show();
    expect(w.next().disabled).toBe(true);
    expect(w.el.textContent).toContain(m.publish_ssh_host_changed());
    const checkbox = w.el.querySelector<HTMLInputElement>('#pub-ssh-trust')!;
    checkbox.checked = true; checkbox.dispatchEvent(new Event('change'));
    expect(w.next().disabled).toBe(false);
    w.next().click(); await settle();
    expect(w.client.publishSshAction).toHaveBeenCalledWith('target-live', { action: 'trust', fingerprint: 'SHA256:server' });
    expect(w.client.answerPublishQuestion).not.toHaveBeenCalled();
    w.wizard.hide();
  });

  it('starts with collapsed recommended permissions and truly allows automatic database deletion and no backup', async () => {
    const w = mount(setup({ stage: 'permissions' })); await w.show();
    expect(w.el.querySelector<HTMLDetailsElement>('.pub-ssh-permissions details')?.open).toBe(false);
    expect(w.el.querySelector<HTMLSelectElement>('#pub-ssh-preset')?.value).toBe('recommended');
    const select = w.el.querySelector<HTMLSelectElement>('[data-operation="db.drop"]')!;
    expect(select.value).toBe('deny');
    select.value = 'allow'; select.dispatchEvent(new Event('change'));
    const backup = w.el.querySelector<HTMLInputElement>('#pub-ssh-backup')!;
    backup.checked = false; backup.dispatchEvent(new Event('change'));
    expect(w.el.textContent).toContain(m.publish_ssh_automatic_sensitive());
    w.next().click(); await settle();
    expect(w.client.publishSshAction).toHaveBeenCalledWith('target-live', { action: 'save_policy', policy: { ...recommendedSshPolicy(), operations: { ...recommendedSshPolicy().operations, 'db.drop': 'allow' }, backupBeforeMutation: false } });
    w.wizard.hide();
  });

  it('keeps required console tasks visible and selects installation only after trusting the server fingerprint', async () => {
    const view = setup({ stage: 'access', key: KEY, hostKey: { fingerprint: 'SHA256:server', trusted: false }, check: { state: 'needs_trust', checkedAt: null, message: 'Confirm the server fingerprint first' }, guide: { browserAvailable: false, steps: [
      { id: 'fingerprint', title: 'Verify this server', executionPlace: 'Provider server console', command: 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub' },
      { id: 'access', title: 'Install restricted access', executionPlace: 'Provider server console', command: 'install-reviewed-access' },
    ] } });
    const w = mount(view, { publishSshAction: vi.fn(async () => ({ ...view, hostKey: { ...view.hostKey!, trusted: true } })) }); await w.show();
    const guide = w.el.querySelector<HTMLElement>('.pub-ssh-guide')!;
    expect(guide.closest('details')).toBeNull();
    expect(guide.textContent).toContain(m.publish_ssh_console_task_about());
    expect(guide.textContent).toContain(m.publish_ssh_console_fingerprint_next());
    expect(guide.querySelector('textarea')?.value).toContain('ssh-keygen');
    expect(w.el.textContent).toContain('Confirm the server fingerprint first');
    expect(w.button(m.publish_ssh_guide_next())).toBeUndefined();
    expect(w.next().disabled).toBe(true);
    const checkbox = w.el.querySelector<HTMLInputElement>('#pub-ssh-trust')!;
    checkbox.checked = true; checkbox.dispatchEvent(new Event('change'));
    w.next().click(); await settle();
    expect(w.el.querySelector<HTMLTextAreaElement>('.pub-ssh-guide textarea')?.value).toBe('install-reviewed-access');
    expect(w.el.textContent).not.toContain('Confirm the server fingerprint first');
    // The owner's login is the main path; the console command and its own check stay as the alternative.
    expect(w.next().textContent).toBe(m.publish_ssh_provision_button());
    expect(w.button(m.publish_ssh_check_again())).toBeDefined();
    expect(w.client.answerPublishQuestion).not.toHaveBeenCalled();
    w.wizard.hide();
  });

  it('installs access with a typed password or pasted key, clears both, and asks for one when none is given', async () => {
    const view = setup({ stage: 'access', connection: { host: 'server.example', port: 22, username: 'admin', accessUsername: 'oq-x' }, key: KEY,
      hostKey: { fingerprint: 'SHA256:server', trusted: true }, check: { state: 'needs_trust', checkedAt: null } });
    const w = mount(view); await w.show();
    expect(w.el.textContent).toContain(m.publish_ssh_provision_about({ username: 'admin' }));
    w.next().click(); await settle();
    expect(w.el.textContent).toContain(m.publish_ssh_provision_missing());
    expect(w.client.publishSshAction).not.toHaveBeenCalled();
    fill('pub-ssh-provision-password', 'Hunter2-secret');
    w.next().click(); await settle();
    expect(w.client.publishSshAction).toHaveBeenCalledWith('target-live', { action: 'provision', password: 'Hunter2-secret' });
    expect((document.getElementById('pub-ssh-provision-password') as HTMLInputElement).value).toBe('');
    fill('pub-ssh-provision-key', ' OWNER-KEY \n'); fill('pub-ssh-provision-passphrase', 'phrase');
    w.next().click(); await settle();
    expect(w.client.publishSshAction).toHaveBeenLastCalledWith('target-live', { action: 'provision', privateKey: 'OWNER-KEY', passphrase: 'phrase' });
    expect(JSON.stringify(localStorage)).not.toContain('Hunter2-secret');
    w.wizard.hide();
  });

  it('goes back within setup without discarding the wizard connection', async () => {
    const w = mount(setup({ stage: 'permissions', connection: { host: 'example.com', port: 22, username: 'admin' } })); await w.show();
    w.button(m.publish_wizard_back()).click(); await settle();
    expect(w.el.querySelector('[data-ssh-stage]')?.getAttribute('data-ssh-stage')).toBe('access');
    expect(w.client.publishBack).not.toHaveBeenCalled();
    w.button(m.publish_wizard_back()).click();
    expect(w.el.querySelector<HTMLInputElement>('#pub-ssh-host')?.value).toBe('example.com');
    w.wizard.hide();
  });

  it('shows manual commands one at a time with the place to run them, and requires a server check', async () => {
    const view = setup({ stage: 'access', key: KEY, guide: { browserAvailable: false, steps: [
      { id: 'one', title: 'Open the console', executionPlace: 'Provider web console', command: 'first\ncommand' },
      { id: 'two', title: 'Install the key', executionPlace: 'Provider web console', command: 'second command' },
    ] } });
    const w = mount(view); await w.show();
    expect(w.el.querySelectorAll('textarea')).toHaveLength(1);
    expect(w.el.querySelector('textarea')?.value).toBe('first\ncommand');
    expect(w.el.textContent).toContain('Provider web console');
    w.button(m.publish_ssh_guide_next()).click();
    expect(w.el.querySelector('textarea')?.value).toBe('second command');
    expect(w.client.answerPublishQuestion).not.toHaveBeenCalled();
    w.button(m.publish_ssh_check_again()).click(); await settle();
    expect(w.client.publishSshAction).toHaveBeenCalledWith('target-live', { action: 'check' });
    w.wizard.hide();
  });

  it('approves the exact reviewed bootstrap hash and follows its run before advancing', async () => {
    const plan = aPlan({ kind: 'bootstrap' });
    const view = setup({ stage: 'setup', key: KEY });
    const w = mount(view, {
      publishSshAction: vi.fn(async () => ({ ...view, bootstrapPlanId: plan.id })), publishPlan: vi.fn(async () => plan),
      approvePublishPlan: vi.fn(async () => ({})), startPublishRun: vi.fn(async () => aRun({ state: 'running' })),
      publishRun: vi.fn(async () => ({ ...aRun({ state: 'needs_decision' }), steps: [] })),
    }); await w.show();
    w.next().click(); await settle();
    expect(w.client.approvePublishPlan).not.toHaveBeenCalled();
    expect(w.next()).toBeNull();
    w.button(m.publish_ssh_setup_approve()).click(); await settle();
    expect(w.client.approvePublishPlan).toHaveBeenCalledWith(plan.id, plan.planHash);
    expect(w.client.startPublishRun).toHaveBeenCalledWith(plan.id, plan.planHash);
    expect(w.client.answerPublishQuestion).not.toHaveBeenCalled();
    expect(w.el.textContent).toContain(m.publish_ssh_setup_stopped());
    expect(w.next().textContent).toBe(m.publish_ssh_resolve_setup());
    w.next().click();
    expect(w.go).toHaveBeenCalledWith('#/publish/runs/run-1');
    w.wizard.hide();
  });

  it.each(['failed', 'cancelled'] as const)('can review a fresh plan after %s setup and observes the new run', async (state) => {
    const plan = aPlan({ id: 'fresh-plan', kind: 'bootstrap' });
    const view = setup({ stage: 'setup', key: KEY, bootstrapRunId: 'old-run' });
    const w = mount(view, {
      publishRun: vi.fn(async (id: string) => ({ ...aRun({ id, state: id === 'old-run' ? state : 'needs_decision' }), steps: [] })),
      publishSshAction: vi.fn(async () => ({ ...view, bootstrapPlanId: plan.id })), publishPlan: vi.fn(async () => plan),
      approvePublishPlan: vi.fn(async () => ({})), startPublishRun: vi.fn(async () => aRun({ id: 'new-run', state: 'running' })),
    }); await w.show();
    expect(w.next().textContent).toBe(m.publish_ssh_restart_setup());
    expect(w.button(m.publish_ssh_show_guide())).toBeUndefined();
    w.next().click(); await settle();
    expect(w.client.publishSshAction).toHaveBeenCalledWith('target-live', { action: 'bootstrap_plan' });
    expect(w.client.publishPlan).toHaveBeenCalledWith(plan.id);
    expect(w.client.startPublishRun).not.toHaveBeenCalled();
    expect(w.next()).toBeNull();
    w.button(m.publish_ssh_setup_approve()).click(); await settle();
    expect(w.client.approvePublishPlan).toHaveBeenCalledWith(plan.id, plan.planHash);
    expect(w.client.startPublishRun).toHaveBeenCalledWith(plan.id, plan.planHash);
    expect(w.client.publishRun).toHaveBeenLastCalledWith('new-run');
    expect(w.next().textContent).toBe(m.publish_ssh_resolve_setup());
    w.wizard.hide();
  });

  it('discards the old bootstrap plan after Back to permissions and Continue, then approves only a fresh plan', async () => {
    const oldPlan = aPlan({ id: 'old-plan', kind: 'bootstrap' });
    const freshPlan = aPlan({ id: 'fresh-plan', kind: 'bootstrap', planHash: 'b'.repeat(64) });
    const view = setup({ stage: 'setup', key: KEY, policy: recommendedSshPolicy() });
    let plans = 0;
    const w = mount(view, {
      publishSshAction: vi.fn(async (_targetId: string, input: { action: string }) => {
        if (input.action === 'bootstrap_plan') return { ...view, bootstrapPlanId: ++plans === 1 ? oldPlan.id : freshPlan.id };
        // The backend supersedes the plan but retains its id in the stored SSH settings.
        return { ...view, bootstrapPlanId: oldPlan.id, policy: { ...recommendedSshPolicy(), version: 2 } };
      }),
      publishPlan: vi.fn(async (id: string) => id === oldPlan.id ? oldPlan : freshPlan),
      approvePublishPlan: vi.fn(async () => ({})), startPublishRun: vi.fn(async () => aRun({ state: 'running' })),
      publishRun: vi.fn(async () => ({ ...aRun({ state: 'needs_decision' }), steps: [] })),
    }); await w.show();
    w.next().click(); await settle();
    expect(w.button(m.publish_ssh_setup_approve())).toBeDefined();
    w.button(m.publish_wizard_back()).click();
    expect(w.el.querySelector('[data-ssh-stage]')?.getAttribute('data-ssh-stage')).toBe('permissions');
    w.next().click(); await settle();
    expect(w.button(m.publish_ssh_setup_approve())).toBeUndefined();
    expect(w.next().textContent).toBe(m.publish_ssh_prepare_plan());
    expect(w.client.approvePublishPlan).not.toHaveBeenCalled();
    w.next().click(); await settle();
    expect(w.client.publishPlan).toHaveBeenLastCalledWith(freshPlan.id);
    w.button(m.publish_ssh_setup_approve()).click(); await settle();
    expect(w.client.approvePublishPlan).toHaveBeenCalledExactlyOnceWith(freshPlan.id, freshPlan.planHash);
    expect(w.client.startPublishRun).toHaveBeenCalledExactlyOnceWith(freshPlan.id, freshPlan.planHash);
    w.wizard.hide();
  });

  it('stops polling on a status error until an explicit status retry', async () => {
    const publishRun = vi.fn().mockRejectedValueOnce(new Error('Connection interrupted')).mockResolvedValue({ ...aRun({ state: 'failed' }), steps: [] });
    const w = mount(setup({ stage: 'setup', bootstrapRunId: 'run-1' }), { publishRun }); await w.show();
    await settle();
    expect(publishRun).toHaveBeenCalledTimes(1);
    expect(w.el.textContent).toContain(m.publish_ssh_status_unavailable());
    expect(w.next().textContent).toBe(m.publish_ssh_retry_status());
    w.next().click(); await settle();
    expect(publishRun).toHaveBeenCalledTimes(2);
    expect(w.next().textContent).toBe(m.publish_ssh_restart_setup());
    expect(w.client.publishSshAction).not.toHaveBeenCalled();
    w.wizard.hide();
  });

  it('can retry verification when the setup run succeeded but the follow-up connection check failed', async () => {
    const view = setup({ stage: 'setup', bootstrapRunId: 'run-1' });
    const w = mount(view, {
      publishRun: vi.fn(async () => ({ ...aRun(), steps: [] })),
      publishSshAction: vi.fn().mockRejectedValueOnce(new Error('Connection interrupted')).mockResolvedValue({ ...view, stage: 'ready', check: { state: 'ready', checkedAt: 'now' } }),
    }); await w.show();
    expect(w.next().textContent).toBe(m.publish_ssh_retry_status());
    expect(w.client.publishRun).toHaveBeenCalledTimes(1);
    w.next().click(); await settle();
    expect(w.client.publishRun).toHaveBeenCalledTimes(2);
    expect(w.client.publishSshAction).toHaveBeenCalledTimes(2);
    expect(w.el.textContent).toContain(m.publish_ssh_ready_verified());
    expect(w.client.answerPublishQuestion).not.toHaveBeenCalled();
    w.wizard.hide();
  });

  it('bounds status polling and checks the same run on retry without starting a new operation', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const publishRun = vi.fn(async () => { now += 120_001; return { ...aRun({ state: 'running' }), steps: [] }; });
    const w = mount(setup({ stage: 'setup', bootstrapRunId: 'run-1' }), { publishRun }); await w.show();
    expect(publishRun).toHaveBeenCalledTimes(1);
    expect(w.el.textContent).toContain(m.publish_ssh_status_timeout());
    expect(w.next().textContent).toBe(m.publish_ssh_retry_status());
    w.next().click(); await settle();
    expect(publishRun).toHaveBeenCalledTimes(2);
    expect(publishRun).toHaveBeenLastCalledWith('run-1');
    expect(w.client.publishSshAction).not.toHaveBeenCalled();
    w.wizard.hide();
  });

  it('advances only when ready comes with verified backend readiness', async () => {
    const w = mount(setup({ stage: 'ready', connection: { host: 'example.com', port: 22, username: 'root', accessUsername: 'orq_restricted' }, check: { state: 'ready', checkedAt: '2026-10-24T10:00:00Z' } })); await w.show();
    expect(w.el.textContent).toContain(m.publish_ssh_ready_next());
    expect(w.el.textContent).toContain(m.publish_ssh_connected_as({ username: 'orq_restricted' }));
    expect(w.el.textContent).not.toContain(m.publish_ssh_connected_as({ username: 'root' }));
    w.next().click(); await settle();
    expect(w.client.answerPublishQuestion).toHaveBeenCalledWith('p1', 'live', 'app', 'connect.ssh', true, 1);
    w.wizard.hide();
    const bad = mount(setup({ stage: 'ready' })); await bad.show();
    expect(bad.next().disabled).toBe(true);
    bad.wizard.hide();
  });

  it('ignores a late action result after leaving the setup', async () => {
    let finish!: (view: SshSetupView) => void;
    const w = mount(setup({ stage: 'access' }), { publishSshAction: vi.fn(() => new Promise<SshSetupView>((resolve) => { finish = resolve; })) }); await w.show();
    w.next().click(); w.wizard.hide();
    finish(setup({ stage: 'ready', check: { state: 'ready', checkedAt: 'now' } })); await settle();
    expect(w.client.answerPublishQuestion).not.toHaveBeenCalled();
    expect(w.el.querySelector('[data-ssh-stage]')?.getAttribute('data-ssh-stage')).toBe('access');
  });

  it.each(['setup', 'ready'] as const)('keeps an existing application port editable and clearable from %s without reconnecting', async (stage) => {
    const view = setup({ stage, check: { state: 'ready', checkedAt: 'now' }, applicationPort: { value: 3000, detected: 8080, override: 3000 } });
    const w = mount(view, { publishSshAction: vi.fn(async () => ({ ...view, applicationPort: { value: 8080, detected: 8080, override: null } })) }); await w.show();
    const input = w.el.querySelector<HTMLInputElement>('#pub-ssh-application-port')!;
    expect(input.value).toBe('3000');
    expect(input.closest('details')?.open).toBe(false);
    input.value = ''; input.dispatchEvent(new Event('input'));
    w.button(m.common_save()).click(); await settle();
    expect(w.client.publishSshAction).toHaveBeenCalledExactlyOnceWith('target-live', { action: 'save_app_port', port: null });
    expect(w.el.querySelector('[data-ssh-stage]')?.getAttribute('data-ssh-stage')).toBe(stage);
    expect(w.client.answerPublishQuestion).not.toHaveBeenCalled();
    w.wizard.hide();
  });

  it('keeps multiline commands selectable when clipboard permission is unavailable', () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    const el = sshCommandField('Run in console', 'line one\nline two', 'command-copy'); document.body.append(el);
    el.querySelector('button')!.click();
    const value = el.querySelector('textarea')!;
    expect(document.activeElement).toBe(value);
    expect(value.selectionStart).toBe(0);
    expect(value.selectionEnd).toBe(value.value.length);
  });

  it('keeps a long installer in a bounded command field while copying every byte', async () => {
    const command = Array.from({ length: 600 }, (_, index) => `reviewed-installer-line-${index} ${'x'.repeat(80)}`).join('\n');
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const el = sshCommandField('Run in console', command, 'long-command-copy'); document.body.append(el);
    expect(Number(el.querySelector('textarea')!.rows)).toBe(10);
    expect(el.querySelector('textarea')!.value).toBe(command);
    el.querySelector('button')!.click(); await settle();
    expect(writeText).toHaveBeenCalledWith(command);
    expect(el.textContent).toContain(m.common_copied());
  });
});
