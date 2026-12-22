/** Four small steps; only checked server evidence advances connection readiness. */
import { getLocale, m } from '@orqestria/i18n';
import { ApiError } from '../../src/client/api';
import { h, icon } from '../../src/dom';
import { copyField } from './copyField';
import { sshCommandField } from './sshSetup';
import type { QuestionContext, Screen } from './questions';
import type { FilePolicy, FileProtocol, FileSetupAction, FileSetupStage, FileSetupView } from './types';

const STEPS = ['server', 'access', 'folder', 'permissions'] as const;
const names = { server: m.publish_files_stage_server, access: m.publish_files_stage_access, folder: m.publish_files_stage_folder, permissions: m.publish_files_stage_permissions };
const titles = { server: m.publish_files_server_title, access: m.publish_files_access_title, folder: m.publish_files_folder_title, permissions: m.publish_files_permissions_title, ready: m.publish_files_ready_title };
const bodies = { server: m.publish_files_server_body, access: m.publish_files_access_body, folder: m.publish_files_folder_body, permissions: m.publish_files_permissions_body, ready: m.publish_files_ready_body };
interface ConnectionForm { protocol: FileProtocol; host: string; username: string; port: string; auth: 'password' | 'key'; allowPlainFtp: boolean }
interface Memo {
  requested?: boolean; busy?: boolean; redirecting?: boolean; error?: string; data?: FileSetupView; stage?: FileSetupStage;
  form?: ConnectionForm; folder?: { root: string; publicUrl: string }; policy?: FilePolicy;
  trusted?: boolean; guideStep?: number; guideOpen?: boolean;
}
function button(label: string, fn: () => void, disabled = false): HTMLButtonElement {
  const el = h('button', { type: 'button', class: 'pub-btn', disabled }, label); el.addEventListener('click', fn); return el;
}
function field(label: string, input: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement): HTMLElement {
  return h('div', { class: 'pub-files-field' }, h('label', { for: input.id }, label), input);
}

export function renderFileSetup(ctx: QuestionContext): Screen {
  const state = (ctx.memo.files ??= {}) as Memo;
  const stage = state.stage ?? state.data?.stage ?? 'server';
  const data = state.data;
  const changeStage = (next: FileSetupStage): void => {
    if (state.busy) return;
    state.stage = next; state.error = undefined; state.trusted = false; ctx.redraw();
    document.getElementById('publish-q-title')?.focus();
  };
  const apply = (view: FileSetupView): void => {
    state.data = view; state.stage = view.stage; state.policy = structuredClone(view.policy); state.trusted = false;
    if (view.reloadRequired) {
      state.redirecting = true;
      if (view.ownerSessionPath && /^\/owner-session\?ticket=[a-f0-9]{64}$/.test(view.ownerSessionPath)) window.location.replace(view.ownerSessionPath + window.location.hash);
      else window.location.reload();
    }
  };
  const work = async (fn: () => Promise<void>): Promise<boolean> => {
    if (state.busy || state.redirecting) return false;
    state.busy = true; state.error = undefined; ctx.redraw();
    try { await fn(); return ctx.live() && !state.redirecting; }
    catch (error) {
      if (ctx.live() && error instanceof ApiError && (error.code === 'conflict' || error.code === 'version_conflict')) {
        try { const view = await ctx.client.publishFileSetup(ctx.view.targetId); if (ctx.live()) apply(view); } catch { /* Keep the original refusal. */ }
      }
      if (ctx.live()) state.error = error instanceof ApiError ? error.message : m.publish_files_request_failed();
      return false;
    } finally { state.busy = false; if (ctx.live() && !state.redirecting) ctx.redraw(); }
  };
  const action = async (input: FileSetupAction): Promise<void> => {
    const view = await ctx.client.publishFileAction(ctx.view.targetId, input);
    if (!ctx.live()) return;
    if (input.action === 'configure') { state.form = undefined; state.folder = undefined; }
    apply(view);
  };
  const act = (input: FileSetupAction): void => { void work(() => action(input)); };
  if (!state.requested) {
    state.requested = true;
    void work(async () => { const view = await ctx.client.publishFileSetup(ctx.view.targetId); if (ctx.live()) apply(view); });
  }
  const position = stage === 'ready' ? STEPS.length : STEPS.indexOf(stage);
  const progress = h('ol', { class: 'pub-ssh-progress pub-files-progress', 'aria-label': m.publish_files_progress() }, ...STEPS.map((step, index) =>
    h('li', { 'aria-current': stage === step ? 'step' : undefined, 'aria-label': names[step](), title: names[step](), class: index < position ? 'is-done' : '' },
      h('span', { class: 'pub-ssh-progress__number', 'aria-hidden': 'true' }, index < position ? icon('bx-check') : new Intl.NumberFormat(getLocale()).format(index + 1)), h('span', {}, names[step]()))));
  const content = h('div', { class: 'pub-ssh pub-files', 'data-file-stage': stage, 'aria-busy': state.busy ? 'true' : 'false' }, progress);
  const screen: Screen = {
    glyph: 'bx-folder', title: titles[stage](), sentence: stage === 'ready' && data?.check.state !== 'ready' ? m.srv_files_setup_required() : bodies[stage](), body: [content],
    back: position > 0 ? () => changeStage(STEPS[position - 1]!) : undefined, backDisabled: state.busy || state.redirecting,
  };
  const primary = (label: string, run: () => void, disabled = false): void => {
    screen.primary = { label: state.busy ? m.publish_ssh_working() : label, onClick: () => { if (!state.busy && !state.redirecting) run(); }, disabled: disabled || !!state.busy || !!state.redirecting };
  };
  if (!data) {
    content.append(h('p', { role: 'status' }, state.error ?? m.common_loading()));
    if (state.error) primary(m.publish_ssh_retry(), () => { void work(async () => { const view = await ctx.client.publishFileSetup(ctx.view.targetId); if (ctx.live()) apply(view); }); });
    return screen;
  }
  if (state.error) content.append(h('p', { role: 'alert', class: 'pub-problem' }, state.error));
  const guide = (required = false): void => {
    const panel = required ? h('section', { class: 'pub-ssh-guide pub-files-key-guide', 'aria-label': m.publish_files_key_task() }, h('h3', {}, m.publish_files_key_task()))
      : h('details', { class: 'pub-ssh-details', open: state.guideOpen }, h('summary', {}, m.publish_files_help()));
    if (panel instanceof HTMLDetailsElement) panel.addEventListener('toggle', () => { state.guideOpen = panel.open; });
    panel.append(h('p', { class: 'pub-ssh-note' }, m.publish_files_browser_unavailable()));
    const steps = data.guide.steps;
    const keyStep = required ? steps.find((item) => item.id === 'key') : undefined;
    const index = Math.min(state.guideStep ?? 0, Math.max(0, steps.length - 1));
    const item = keyStep ?? steps[index];
    if (item) {
      panel.append(h('h4', {}, item.title), h('p', {}, item.body));
      if (item.command) panel.append(sshCommandField(m.publish_ssh_copy_command(), item.command, 'pub-files-guide-command'));
      if (!keyStep && steps.length > 1) {
        const controls = h('div', { class: 'pub-ssh-actions' });
        if (index > 0) controls.append(button(m.publish_wizard_back(), () => { state.guideStep = index - 1; ctx.redraw(); }, !!state.busy));
        if (index < steps.length - 1) controls.append(button(m.publish_ssh_guide_next(), () => { state.guideStep = index + 1; ctx.redraw(); }, !!state.busy));
        panel.append(h('p', { class: 'pub-ssh-guide-count' }, m.publish_ssh_guide_step({ current: index + 1, total: steps.length })), controls);
      }
    }
    content.append(panel);
  };
  const status = (): void => {
    if (stage === 'access' && data.hostKey && !data.hostKey.trusted && ['needs_trust', 'host_changed'].includes(data.check.state)) return;
    if (data.check.message) content.append(h('p', { role: 'status', class: 'pub-ssh-note' }, data.check.message));
  };

  if (stage === 'server') {
    const form = state.form ??= { protocol: data.connection?.protocol ?? 'sftp', host: data.connection?.host ?? '', username: data.connection?.username ?? '',
      port: String(data.connection?.port ?? 22), auth: data.connection?.auth ?? 'password', allowPlainFtp: data.connection?.allowPlainFtp ?? false };
    const protocol = h('select', { id: 'pub-files-protocol', class: 'pub-input', disabled: state.busy },
      h('option', { value: 'sftp' }, m.publish_files_sftp()), h('option', { value: 'ftps' }, m.publish_files_ftps()), h('option', { value: 'ftp' }, m.publish_files_ftp())); protocol.value = form.protocol;
    const host = h('input', { id: 'pub-files-host', class: 'pub-input', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: m.publish_files_host_placeholder(), 'aria-describedby': 'pub-files-host-hint', disabled: state.busy }); host.value = form.host;
    const user = h('input', { id: 'pub-files-user', class: 'pub-input', type: 'text', autocomplete: 'username', spellcheck: 'false', disabled: state.busy }); user.value = form.username;
    const port = h('input', { id: 'pub-files-port', class: 'pub-input', type: 'number', min: '1', max: '65535', inputmode: 'numeric', disabled: state.busy }); port.value = form.port;
    const auth = h('select', { id: 'pub-files-auth', class: 'pub-input', disabled: state.busy }, h('option', { value: 'password' }, m.publish_files_auth_password()), h('option', { value: 'key' }, m.publish_files_auth_key())); auth.value = form.auth;
    const remember = (): void => { form.host = host.value; form.username = user.value; form.port = port.value; };
    for (const input of [host, user, port]) input.addEventListener('input', remember);
    protocol.addEventListener('change', () => {
      remember(); const oldPort = form.protocol === 'sftp' ? '22' : '21'; form.protocol = protocol.value as FileProtocol;
      if (form.port === oldPort) form.port = form.protocol === 'sftp' ? '22' : '21';
      if (form.protocol !== 'sftp') form.auth = 'password';
      form.allowPlainFtp = false; ctx.redraw();
    });
    auth.addEventListener('change', () => { form.auth = auth.value as ConnectionForm['auth']; });
    const fields = h('div', { class: 'pub-ssh-fields' }, field(m.publish_files_host(), host), h('p', { id: 'pub-files-host-hint', class: 'pub-ssh-note' }, m.publish_files_host_hint()),
      field(m.publish_files_username(), user), field(m.publish_files_protocol(), protocol), h('p', { class: 'pub-ssh-note' }, m.publish_files_protocol_hint()));
    const advanced = h('details', { class: 'pub-ssh-details' }, h('summary', {}, m.publish_files_advanced()), field(m.publish_files_port(), port));
    if (form.protocol === 'sftp') advanced.append(field(m.publish_files_auth(), auth));
    fields.append(advanced);
    if (form.protocol === 'ftp') {
      const consent = h('input', { id: 'pub-files-plain', type: 'checkbox', disabled: state.busy }); consent.checked = form.allowPlainFtp;
      consent.addEventListener('change', () => { form.allowPlainFtp = consent.checked; ctx.setPrimaryDisabled(!consent.checked || !!state.busy); });
      fields.append(h('label', { class: 'pub-ssh-check pub-ssh-warning', for: consent.id }, consent, h('span', {}, m.publish_files_plain_confirm())));
    }
    content.append(fields); guide();
    const save = async (): Promise<boolean> => {
      remember(); const numericPort = Number(form.port);
      if (!form.host.trim() || !form.username.trim() || !Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535 || (form.protocol === 'ftp' && !form.allowPlainFtp)) {
        state.error = m.srv_files_invalid(); ctx.redraw(); return false;
      }
      return work(() => action({ action: 'configure', protocol: form.protocol, host: form.host.trim(), username: form.username.trim(), port: numericPort, auth: form.auth, allowPlainFtp: form.allowPlainFtp }));
    };
    primary(m.publish_wizard_continue(), () => { void save(); }, form.protocol === 'ftp' && !form.allowPlainFtp);
    screen.saveLater = () => { void save().then((saved) => { if (saved) ctx.saveLater(); }); };
  } else if (stage === 'access') {
    const password = h('input', { id: 'pub-files-password', class: 'pub-input', type: 'password', autocomplete: 'new-password', disabled: state.busy });
    const key = h('textarea', { id: 'pub-files-private-key', class: 'pub-input pub-files-private-key', rows: '5', autocomplete: 'off', spellcheck: 'false', disabled: state.busy });
    const passphrase = h('input', { id: 'pub-files-passphrase', class: 'pub-input', type: 'password', autocomplete: 'new-password', disabled: state.busy });
    const saveCredential = async (value: string, phrase?: string, checkAfter = true): Promise<boolean> => {
      if (state.busy || state.redirecting) return false;
      // Clear every secret before a request redraw or any await. Secrets never enter memo or draft answers.
      password.value = ''; key.value = ''; passphrase.value = '';
      if (!value) { state.error = m.srv_files_credential_required(); ctx.redraw(); return false; }
      return work(async () => {
        await action({ action: 'credential', value, ...(phrase ? { passphrase: phrase } : {}) });
        if (checkAfter && ctx.live() && !state.redirecting && !state.data?.hostKey?.changed && (!state.data?.hostKey || state.data.hostKey.trusted)) await action({ action: 'check' });
      });
    };
    if (data.connection?.auth === 'key') {
      if (data.key) {
        content.append(h('p', { class: 'pub-ssh-note' }, m.publish_files_key_about()), copyField(m.publish_ssh_public_key(), data.key.publicKey));
        content.append(button(m.publish_ssh_download_key(), () => {
          const url = URL.createObjectURL(new Blob([data.key!.publicKey + '\n'], { type: 'text/plain' }));
          h('a', { href: url, download: data.key!.filename.replace(/[^a-zA-Z0-9._-]/g, '_') }).click(); setTimeout(() => URL.revokeObjectURL(url), 0);
        }, !!state.busy));
        guide(true);
      } else if (data.credentialSet) content.append(h('p', { class: 'pub-ssh-note' }, m.publish_files_saved()));
      const importPanel = h('details', { class: 'pub-ssh-details' }, h('summary', {}, m.publish_files_use_existing_key()), h('p', { class: 'pub-ssh-note' }, m.publish_files_key_import_about()),
        field(m.publish_files_private_key(), key), field(m.publish_files_passphrase(), passphrase), button(m.publish_files_import_key(), () => { void saveCredential(key.value, passphrase.value); }, !!state.busy));
      content.append(importPanel);
    } else {
      content.append(field(m.publish_files_password(), password));
      if (data.credentialSet) content.append(h('p', { class: 'pub-ssh-note' }, m.publish_files_saved()));
    }
    if (data.hostKey && !data.hostKey.trusted) {
      content.append(h('p', { class: data.hostKey.changed ? 'pub-problem' : 'pub-ssh-note' }, data.hostKey.changed ? m.srv_files_host_changed() : m.srv_files_trust_required()),
        copyField(m.publish_ssh_server_fingerprint(), data.hostKey.fingerprint));
      const trust = h('input', { id: 'pub-files-trust', type: 'checkbox', disabled: state.busy }); trust.checked = !!state.trusted;
      trust.addEventListener('change', () => { state.trusted = trust.checked; ctx.setPrimaryDisabled(!trust.checked || !!state.busy); });
      content.append(h('label', { class: 'pub-ssh-check', for: trust.id }, trust, h('span', {}, m.publish_ssh_trust_confirm())));
      primary(m.publish_ssh_trust(), () => {
        if (!state.trusted) return;
        void work(async () => { await action({ action: 'trust', fingerprint: data.hostKey!.fingerprint });
          if (ctx.live() && !state.redirecting && state.data?.hostKey?.trusted && state.data.credentialSet) await action({ action: 'check' }); });
      }, !state.trusted);
    } else if (data.connection?.auth === 'key' && !data.credentialSet) primary(m.publish_files_generate_key(), () => act({ action: 'generate_key' }));
    else primary(data.credentialSet ? m.publish_files_check_connection() : m.publish_files_save_access(), () => {
      if (password.value) void saveCredential(password.value);
      else if (data.credentialSet) act({ action: 'check' });
      else { state.error = m.srv_files_credential_required(); ctx.redraw(); }
    });
    status();
    content.append(button(m.publish_files_edit_connection(), () => changeStage('server'), !!state.busy));
    if (!data.key) guide();
    screen.saveLater = () => {
      if (state.busy || state.redirecting) return;
      const value = data.connection?.auth === 'key' ? key.value : password.value;
      if (!value) { if (!state.busy) ctx.saveLater(); return; }
      void saveCredential(value, data.connection?.auth === 'key' ? passphrase.value : undefined, false).then((saved) => { if (saved) ctx.saveLater(); });
    };
  } else if (stage === 'folder') {
    const form = state.folder ??= { root: data.connection?.root ?? '', publicUrl: data.connection?.publicUrl ?? '' };
    const root = h('input', { id: 'pub-files-root', class: 'pub-input', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: m.publish_files_folder_placeholder(), disabled: state.busy }); root.value = form.root;
    const url = h('input', { id: 'pub-files-url', class: 'pub-input', type: 'url', autocomplete: 'url', spellcheck: 'false', placeholder: m.publish_files_url_placeholder(), disabled: state.busy }); url.value = form.publicUrl;
    const remember = (): void => { form.root = root.value; form.publicUrl = url.value; };
    root.addEventListener('input', remember); url.addEventListener('input', remember);
    const fields = h('div', { class: 'pub-ssh-fields' }, field(m.publish_files_folder(), root));
    if (data.folders.length) fields.append(h('div', { class: 'pub-files-folders', role: 'group', 'aria-label': m.publish_files_folder_choices() },
      ...data.folders.map((path) => button(path, () => { form.root = path; root.value = path; root.focus(); }, !!state.busy))));
    fields.append(h('p', { class: 'pub-ssh-note' }, m.publish_files_folder_hint()), field(m.publish_files_public_url(), url), h('p', { class: 'pub-ssh-note' }, m.publish_files_folder_check_about())); content.append(fields); status(); guide();
    const save = async (): Promise<boolean> => {
      remember(); let validUrl = false;
      try { const parsed = new URL(form.publicUrl); validUrl = ['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password && !parsed.hash && !parsed.search; } catch { /* Explain the field below. */ }
      if (!form.root.trim() || !validUrl) { state.error = m.publish_files_folder_invalid(); ctx.redraw(); return false; }
      return work(() => action({ action: 'folder', root: form.root.trim(), publicUrl: form.publicUrl.trim() }));
    };
    primary(m.publish_files_folder_check(), () => { void save(); });
    screen.saveLater = () => { void save().then((saved) => { if (saved) ctx.saveLater(); }); };
  } else if (stage === 'permissions') {
    const policy = state.policy ??= structuredClone(data.policy);
    const labels = { publish: m.publish_files_op_publish, overwrite: m.publish_files_op_overwrite, rollback: m.publish_files_op_rollback };
    const warning = h('p', { class: 'pub-ssh-note pub-ssh-warning', role: 'status' });
    const syncWarning = (): void => { warning.textContent = [Object.values(policy).includes('allow') ? m.publish_files_automatic_about() : '',
      policy.overwrite === 'deny' ? m.publish_files_overwrite_denied() : ''].filter(Boolean).join(' '); }; syncWarning();
    const rows = h('div', { class: 'pub-ssh-permission-rows' }, ...(['publish', 'overwrite', 'rollback'] as const).map((operation) => {
      const select = h('select', { class: 'pub-input', id: `pub-files-${operation}`, disabled: state.busy },
        h('option', { value: 'ask' }, m.publish_files_permission_ask()), h('option', { value: 'allow' }, m.publish_files_permission_allow()), h('option', { value: 'deny' }, m.publish_files_permission_deny()));
      select.value = policy[operation]; select.addEventListener('change', () => { policy[operation] = select.value as FilePolicy[typeof operation]; syncWarning(); });
      return h('div', { class: 'pub-ssh-permission-row' }, h('label', { for: select.id }, labels[operation]()), select);
    }));
    content.append(rows, warning, h('p', { class: 'pub-ssh-note' }, m.publish_files_scope()), h('p', { class: 'pub-ssh-note' }, m.publish_files_account_scope()));
    primary(m.publish_wizard_continue(), () => act({ action: 'policy', policy }));
    screen.saveLater = () => { void work(() => action({ action: 'policy', policy })).then((saved) => { if (saved) ctx.saveLater(); }); };
  } else {
    if (data.check.state === 'ready') content.append(h('p', { class: 'pub-ssh-success', role: 'status' }, icon('bx-check-circle'), m.publish_files_ready_verified()));
    if (data.connection) content.append(h('p', { class: 'pub-ssh-connection' }, h('strong', {}, data.connection.host), h('span', {}, data.connection.root), h('span', {}, data.connection.publicUrl)));
    primary(m.publish_files_finish(), () => void work(async () => {
      if (data.check.state !== 'ready') return;
      await ctx.reload();
      if (ctx.live() && ctx.current()?.question.id === 'connect.files') await ctx.answer(true);
    }), data.check.state !== 'ready');
  }
  return screen;
}
