/** A resumable, evidence-driven own-server setup. Only the API can say a connection or setup succeeded. */
import { getLocale, m } from '@orqestria/i18n';
import { ApiError } from '../../src/client/api';
import { h, icon } from '../../src/dom';
import { copyField } from './copyField';
import { renderPlanSummary } from './planSummary';
import { recommendedSshPolicy, renderSshPermissions } from './sshPermissions';
import type { QuestionContext, Screen } from './questions';
import type { DeploymentPlan, RunView, SshOperationPolicy, SshSetupAction, SshSetupStage, SshSetupView } from './types';

const STAGES: SshSetupStage[] = ['server', 'access', 'permissions', 'setup', 'ready'];
const stageNames: Record<SshSetupStage, () => string> = {
  server: () => m.publish_ssh_stage_server(), access: () => m.publish_ssh_stage_access(),
  permissions: () => m.publish_ssh_stage_permissions(), setup: () => m.publish_ssh_stage_setup(), ready: () => m.publish_ssh_stage_ready(),
};
const titles: Record<SshSetupStage, () => string> = {
  server: () => m.publish_ssh_server_title(), access: () => m.publish_ssh_access_title(),
  permissions: () => m.publish_ssh_permissions_title(), setup: () => m.publish_ssh_setup_title(), ready: () => m.publish_ssh_ready_title(),
};
const bodies: Record<SshSetupStage, () => string> = {
  server: () => m.publish_ssh_server_body(), access: () => m.publish_ssh_access_body(),
  permissions: () => m.publish_ssh_permissions_body(), setup: () => m.publish_ssh_setup_body(), ready: () => m.publish_ssh_ready_body(),
};
const ended = new Set(['succeeded', 'partially_succeeded', 'failed', 'cancelled', 'rolled_back', 'needs_decision']);
const POLL_WINDOW_MS = 2 * 60 * 1000;
interface Memo {
  requested?: boolean; busy?: boolean; data?: SshSetupView; stage?: SshSetupStage; error?: string;
  form?: { host: string; username: string; port: string }; policy?: SshOperationPolicy;
  applicationPort?: string; applicationPortOpen?: boolean;
  trusted?: boolean; guideStep?: number; guideOpen?: boolean;
  plan?: DeploymentPlan; run?: RunView; polling?: boolean; checkedRun?: string; pollError?: boolean; pollStartedAt?: number;
}
const messageOf = (error: unknown): string => error instanceof Error ? error.message : m.publish_ssh_request_failed();

/** Parses a small, explicit SSH syntax. Never executes a pasted command or accepts shell syntax/options. */
export function parseSshAddress(value: string, username: string, port: string): { host: string; username: string; port: number } | null {
  const text = value.trim();
  const command = text.startsWith('ssh ') ? /^ssh\s+(?:-p\s+(\d+)\s+)?(?:(\w[\w.-]*)@)?(\[[a-fA-F0-9:]+\]|[a-zA-Z0-9][a-zA-Z0-9.:-]*)(?:\s+-p\s+(\d+))?$/.exec(text) : null;
  if (text.startsWith('ssh ') && !command) return null;
  const host = (command ? command[3]! : text).replace(/^\[|\]$/g, '');
  const user = command?.[2] ?? username.trim();
  const number = Number(command?.[1] ?? command?.[4] ?? port);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.:-]*$/.test(host) || !/^[a-z_][a-z0-9_.-]*[$]?$/i.test(user) || !Number.isInteger(number) || number < 1 || number > 65535) return null;
  return { host, username: user, port: number };
}

function button(label: string, fn: () => void, disabled = false): HTMLButtonElement {
  const el = h('button', { type: 'button', class: 'pub-btn', disabled }, label);
  el.addEventListener('click', fn); return el;
}

/** Commands are multiline, selectable even without clipboard access, and never evaluated in the browser. */
export function sshCommandField(label: string, command: string, id: string): HTMLElement {
  const value = h('textarea', { id, class: 'pub-ssh-command', readonly: true, rows: String(Math.min(10, command.split('\n').length + 1)), spellcheck: 'false' });
  value.value = command;
  const status = h('span', { role: 'status', class: 'pub-copy__status' });
  const copy = button(m.common_copy(), () => {
    if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(command).then(() => { status.textContent = m.common_copied(); }, () => { value.focus(); value.select(); });
    else { value.focus(); value.select(); }
  });
  return h('div', { class: 'pub-ssh-command-field' }, h('label', { for: id }, label), value, copy, status);
}

export function renderSshSetup(ctx: QuestionContext): Screen {
  const state = (ctx.memo.ssh ??= {}) as Memo;
  const stage = state.stage ?? state.data?.stage ?? 'server';
  const data = state.data;
  const changeStage = (next: SshSetupStage): void => {
    state.stage = next; state.error = undefined; ctx.redraw();
    document.getElementById('publish-q-title')?.focus();
  };
  const apply = (view: SshSetupView, preserve = false): void => {
    if (state.plan && view.bootstrapPlanId !== state.plan.id) state.plan = undefined;
    state.data = view;
    if (!preserve) { state.stage = view.stage; state.policy = view.policy ? structuredClone(view.policy) : undefined; }
    state.trusted = false;
    if (view.reloadRequired) {
      if (view.ownerSessionPath && /^\/owner-session\?ticket=[a-f0-9]{64}$/.test(view.ownerSessionPath)) window.location.replace(view.ownerSessionPath + window.location.hash);
      else window.location.reload();
    }
  };
  const work = async (fn: () => Promise<void>): Promise<void> => {
    if (state.busy) return;
    state.busy = true; state.error = undefined; ctx.redraw();
    try { await fn(); } catch (error) {
      if (ctx.live() && error instanceof ApiError && (error.code === 'conflict' || error.code === 'version_conflict')) {
        try { const fresh = await ctx.client.publishSshSetup(ctx.view.targetId); if (ctx.live()) { apply(fresh); state.plan = undefined; } } catch { /* Keep the original useful refusal. */ }
      }
      if (ctx.live()) state.error = messageOf(error);
    }
    finally { state.busy = false; if (ctx.live()) ctx.redraw(); }
  };
  const action = async (input: SshSetupAction, preserve = false): Promise<void> => {
    const view = await ctx.client.publishSshAction(ctx.view.targetId, input);
    if (ctx.live()) {
      // These settings supersede pending plans even when the response still references their old id.
      if (['configure', 'generate_key', 'trust', 'save_policy', 'save_app_port'].includes(input.action)) state.plan = undefined;
      apply(view, preserve);
    }
  };
  const act = (input: SshSetupAction, preserve = false): void => { void work(() => action(input, preserve)); };
  if (!state.requested) {
    state.requested = true;
    void work(async () => { const view = await ctx.client.publishSshSetup(ctx.view.targetId); if (ctx.live()) apply(view); });
  }
  const step = STAGES.indexOf(stage);
  const progress = h('ol', { class: 'pub-ssh-progress', 'aria-label': m.publish_ssh_progress() }, ...STAGES.map((item, index) =>
    h('li', { 'aria-current': item === stage ? 'step' : undefined, 'aria-label': stageNames[item](), title: stageNames[item](), class: index < step ? 'is-done' : '' },
      h('span', { class: 'pub-ssh-progress__number', 'aria-hidden': 'true' }, index < step ? icon('bx-check') : new Intl.NumberFormat(getLocale()).format(index + 1)),
      h('span', {}, stageNames[item]()))));
  const content = h('div', { class: 'pub-ssh', 'aria-busy': state.busy ? 'true' : 'false', 'data-ssh-stage': stage }, progress);
  const screen: Screen = {
    glyph: 'bx-server', title: titles[stage](), sentence: bodies[stage](), body: [content],
    back: step > 0 ? () => { if (!state.busy) changeStage(STAGES[step - 1]!); } : undefined,
    backDisabled: state.busy,
  };
  if (!data) {
    content.append(h('p', { role: 'status' }, state.error ?? m.common_loading()));
    if (state.error) screen.primary = { label: m.publish_ssh_retry(), onClick: () => void work(async () => { const view = await ctx.client.publishSshSetup(ctx.view.targetId); if (ctx.live()) apply(view); }) };
    return screen;
  }
  if (state.error) content.append(h('p', { class: 'pub-problem', role: 'alert' }, state.error));
  const primary = (label: string, fn: () => void, disabled = false): void => { screen.primary = { label: state.busy ? m.publish_ssh_working() : label, onClick: fn, disabled: disabled || state.busy }; };
  const guide = (): void => {
    if (!data.guide?.steps.length) return;
    const required = stage === 'access' && !!data.key;
    const panel = required
      ? h('section', { class: 'pub-ssh-guide', 'aria-label': m.publish_ssh_console_task() }, h('h3', {}, m.publish_ssh_console_task()), h('p', { class: 'pub-ssh-note' }, m.publish_ssh_console_task_about()))
      : h('details', { class: 'pub-ssh-details', open: state.guideOpen }, h('summary', {}, m.publish_ssh_help()));
    if (panel instanceof HTMLDetailsElement) panel.addEventListener('toggle', () => { state.guideOpen = panel.open; });
    if (!required) panel.append(h('p', { class: 'pub-ssh-note' }, m.publish_ssh_browser_unavailable()));
    {
      // The server's current trust state selects the mandatory task, without treating a guide click as success.
      const currentTask = required && data.hostKey ? data.guide.steps.findIndex(item => item.id === (data.hostKey!.trusted ? 'access' : 'fingerprint')) : -1;
      const index = currentTask >= 0 ? currentTask : Math.min(state.guideStep ?? 0, data.guide.steps.length - 1);
      const item = data.guide.steps[index]!;
      panel.append(h('p', { class: 'pub-ssh-guide-count' }, m.publish_ssh_guide_step({ current: index + 1, total: data.guide.steps.length })),
        h(required ? 'h4' : 'h3', {}, item.title), h('p', { class: 'pub-ssh-execution-place' }, item.executionPlace));
      if (item.body) panel.append(h('p', {}, item.body));
      if (item.command) panel.append(sshCommandField(m.publish_ssh_copy_command(), item.command, `pub-ssh-command-${index}`));
      const controls = h('div', { class: 'pub-ssh-actions' });
      if (currentTask < 0) {
        if (index > 0) controls.append(button(m.publish_wizard_back(), () => { state.guideStep = index - 1; ctx.redraw(); }));
        if (index < data.guide.steps.length - 1) controls.append(button(m.publish_ssh_guide_next(), () => { state.guideStep = index + 1; ctx.redraw(); }));
        else controls.append(button(m.publish_ssh_check_again(), () => act({ action: 'check' }), state.busy));
      } else if (item.id === 'access') controls.append(button(m.publish_ssh_check_again(), () => act({ action: 'check' }), state.busy)); // The primary installs with the owner's login.

      panel.append(controls, h('p', { class: 'pub-ssh-note' }, currentTask >= 0 && item.id === 'fingerprint' ? m.publish_ssh_console_fingerprint_next() : m.publish_ssh_manual_verify()));
    }
    content.append(panel);
  };
  if (stage === 'server') {
    const form = state.form ??= { host: data.connection?.host ?? '', username: data.connection?.username ?? '', port: String(data.connection?.port ?? 22) };
    const fields = h('div', { class: 'pub-ssh-fields' });
    const host = h('input', { id: 'pub-ssh-host', class: 'pub-input', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: m.publish_ssh_host_placeholder() }); host.value = form.host;
    const user = h('input', { id: 'pub-ssh-user', class: 'pub-input', type: 'text', autocomplete: 'username', spellcheck: 'false' }); user.value = form.username;
    const port = h('input', { id: 'pub-ssh-port', class: 'pub-input', type: 'number', min: '1', max: '65535', inputmode: 'numeric' }); port.value = form.port;
    const remember = (): void => { form.host = host.value; form.username = user.value; form.port = port.value; };
    for (const input of [host, user, port]) input.addEventListener('input', remember);
    const save = async (): Promise<void> => {
      remember(); const connection = parseSshAddress(form.host, form.username, form.port);
      if (!connection) { state.error = m.publish_ssh_connection_invalid(); ctx.redraw(); return; }
      await work(() => action({ action: 'configure', ...connection }));
    };
    fields.append(h('label', { for: host.id }, m.publish_ssh_host()), host, h('p', { class: 'pub-ssh-note' }, m.publish_ssh_host_hint()),
      h('label', { for: user.id }, m.publish_ssh_username()), user, h('p', { class: 'pub-ssh-note', id: 'pub-ssh-user-help' }, m.publish_ssh_username_hint()),
      h('details', { class: 'pub-ssh-details' }, h('summary', {}, m.publish_ssh_advanced()), h('label', { for: port.id }, m.publish_ssh_port()), port));
    content.append(fields);
    user.setAttribute('aria-describedby', 'pub-ssh-user-help');
    content.append(h('details', { class: 'pub-ssh-details' }, h('summary', {}, m.publish_ssh_help()), h('p', { class: 'pub-ssh-note' }, m.publish_ssh_browser_unavailable())));
    primary(m.publish_wizard_continue(), () => void save());
    screen.saveLater = () => { void save().then(() => { if (!state.error && ctx.live()) ctx.saveLater(); }); };
  } else if (stage === 'access') {
    if (data.key) {
      content.append(h('p', { class: 'pub-ssh-note' }, m.publish_ssh_public_key_about()), copyField(m.publish_ssh_public_key(), data.key.publicKey));
      const download = button(m.publish_ssh_download_key(), () => {
        const url = URL.createObjectURL(new Blob([data.key!.publicKey + '\n'], { type: 'text/plain' }));
        const anchor = h('a', { href: url, download: data.key!.filename.replace(/[^a-zA-Z0-9._-]/g, '_') });
        anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 0);
      });
      content.append(download);
      const advanced = h('details', { class: 'pub-ssh-details' }, h('summary', {}, m.publish_ssh_key_details()), copyField(m.publish_ssh_key_fingerprint(), data.key.fingerprint));
      content.append(advanced);
    }
    // Once the host is pinned, the owner's own login can install access instead of the console command.
    const provision = data.key && data.hostKey?.trusted ? (() => {
      const password = h('input', { id: 'pub-ssh-provision-password', class: 'pub-input', type: 'password', autocomplete: 'new-password', disabled: state.busy });
      const key = h('textarea', { id: 'pub-ssh-provision-key', class: 'pub-input pub-files-private-key', rows: '5', autocomplete: 'off', spellcheck: 'false', disabled: state.busy });
      const passphrase = h('input', { id: 'pub-ssh-provision-passphrase', class: 'pub-input', type: 'password', autocomplete: 'new-password', disabled: state.busy });
      content.append(h('section', { class: 'pub-ssh-fields', 'aria-labelledby': 'pub-ssh-provision-title' },
        h('h3', { id: 'pub-ssh-provision-title' }, m.publish_ssh_provision_title()),
        h('p', { class: 'pub-ssh-note' }, m.publish_ssh_provision_about({ username: data.connection?.username ?? 'root' })),
        h('label', { for: password.id }, m.publish_ssh_provision_password()), password,
        h('details', { class: 'pub-ssh-details' }, h('summary', {}, m.publish_ssh_provision_use_key()),
          h('label', { for: key.id }, m.publish_ssh_provision_private_key()), key,
          h('label', { for: passphrase.id }, m.publish_ssh_provision_passphrase()), passphrase)),
        h('p', { class: 'pub-ssh-note' }, m.publish_ssh_provision_or_console()));
      return (): void => {
        const privateKey = key.value.trim(); const secret = password.value; const phrase = passphrase.value;
        // Clear every secret before a redraw or request. Secrets never enter memo or draft answers.
        password.value = ''; key.value = ''; passphrase.value = '';
        if (!privateKey && !secret) { state.error = m.publish_ssh_provision_missing(); ctx.redraw(); return; }
        act(privateKey ? { action: 'provision', privateKey, ...(phrase ? { passphrase: phrase } : {}) } : { action: 'provision', password: secret });
      };
    })() : null;
    guide();
    if (data.hostKey && !data.hostKey.trusted) {
      content.append(h('p', { class: data.hostKey.changed ? 'pub-problem' : 'pub-ssh-note' }, data.hostKey.changed ? m.publish_ssh_host_changed() : m.publish_ssh_host_verify()),
        copyField(m.publish_ssh_server_fingerprint(), data.hostKey.fingerprint));
      const confirm = h('input', { type: 'checkbox', id: 'pub-ssh-trust' }); confirm.checked = state.trusted === true;
      confirm.addEventListener('change', () => { state.trusted = confirm.checked; ctx.setPrimaryDisabled(!confirm.checked || state.busy === true); });
      content.append(h('label', { class: 'pub-ssh-check', for: confirm.id }, confirm, h('span', {}, m.publish_ssh_trust_confirm())));
      primary(m.publish_ssh_trust(), () => { if (state.trusted) act({ action: 'trust', fingerprint: data.hostKey!.fingerprint }); }, !state.trusted);
    } else if (!data.key) primary(m.publish_ssh_generate_key(), () => act({ action: 'generate_key' }));
    else if (provision) primary(m.publish_ssh_provision_button(), provision);
    else primary(m.publish_ssh_check_connection(), () => act({ action: 'check' }));
    if (data.check.message && !(data.hostKey?.trusted && data.check.state === 'needs_trust')) content.append(h('p', { role: 'status', class: 'pub-ssh-note' }, data.check.message));
  } else if (stage === 'permissions') {
    const policy = state.policy ??= data.policy ? structuredClone(data.policy) : recommendedSshPolicy();
    content.append(renderSshPermissions(policy, (updated) => { state.policy = updated; }));
    primary(m.publish_wizard_continue(), () => act({ action: 'save_policy', policy: state.policy! }));
    screen.saveLater = () => { void work(async () => { await action({ action: 'save_policy', policy: state.policy! }); if (ctx.live()) ctx.saveLater(); }); };
  } else if (stage === 'setup') {
    if (data.connection) content.append(h('p', { class: 'pub-ssh-connection' }, h('strong', {}, data.connection.host), h('span', {}, m.publish_ssh_connected_as({ username: data.connection.accessUsername ?? data.connection.username }))));
    if (data.check.message) content.append(h('p', { role: 'status' }, data.check.message));
    if (data.check.checks?.length) content.append(h('ul', { class: 'pub-ssh-checks' }, ...data.check.checks.map((check) =>
      h('li', {}, icon(check.ok ? 'bx-check-circle' : 'bx-info-circle'), h('span', {}, checkLabel(check.code)), h('span', {}, check.ok ? m.publish_ssh_check_ok() : m.publish_ssh_check_needed())))));
    const preparePlan = (): void => { void work(async () => {
      await action({ action: 'bootstrap_plan' }, true);
      if (!ctx.live() || !state.data?.bootstrapPlanId) return;
      const plan = await ctx.client.publishPlan(state.data.bootstrapPlanId);
      if (ctx.live()) state.plan = plan;
    }); };
    const runId = data.bootstrapRunId;
    if (state.plan) {
      const plan = state.plan;
      content.append(renderPlanSummary(plan, {
        primaryLabel: m.publish_ssh_setup_approve(), environment: ctx.view.environment,
        onApprove: async () => {
          await ctx.client.approvePublishPlan(plan.id, plan.planHash);
          if (!ctx.live()) return;
          const run = await ctx.client.startPublishRun(plan.id, plan.planHash);
          if (!ctx.live()) return;
          state.data!.bootstrapRunId = run.id; state.plan = undefined;
          state.run = undefined; state.polling = false; state.checkedRun = undefined; state.pollError = false; state.pollStartedAt = undefined;
          ctx.redraw();
        },
        onCancel: () => { state.plan = undefined; ctx.redraw(); },
      }));
    } else if (runId) {
      content.append(h('a', { href: `#/publish/runs/${encodeURIComponent(runId)}`, class: 'pub-link' }, m.publish_ssh_setup_details()));
      if (!state.polling && !state.pollError && state.checkedRun !== runId && (!state.run || state.run.id !== runId || !ended.has(state.run.state))) {
        state.polling = true;
        state.pollStartedAt ??= Date.now();
        const poll = async (): Promise<void> => {
          try {
            const run = await ctx.client.publishRun(runId);
            if (!ctx.live()) return;
            state.run = run;
            if (ended.has(run.state)) {
              state.polling = false; state.checkedRun = runId;
              if (run.state === 'succeeded') await action({ action: 'check' });
            } else if (Date.now() - state.pollStartedAt! >= POLL_WINDOW_MS) {
              state.polling = false; state.pollError = true; state.error = m.publish_ssh_status_timeout();
            } else ctx.later(1500, () => void poll());
            ctx.redraw();
          } catch (error) { state.polling = false; state.pollError = true; if (ctx.live()) { state.error = messageOf(error); ctx.redraw(); } }
        };
        void poll();
      }
      if (state.pollError) {
        content.append(h('p', { class: 'pub-ssh-note', role: 'status' }, m.publish_ssh_status_unavailable()));
        primary(m.publish_ssh_retry_status(), () => { state.pollError = false; state.error = undefined; state.run = undefined; state.checkedRun = undefined; state.pollStartedAt = undefined; ctx.redraw(); });
      } else if (!state.run || !ended.has(state.run.state)) {
        content.append(h('p', { role: 'status' }, m.publish_ssh_setup_running()));
        primary(m.publish_ssh_check_again(), () => act({ action: 'check' }), true);
      } else {
        if (state.run.state !== 'succeeded') content.append(h('p', { class: 'pub-problem' }, m.publish_ssh_setup_stopped()));
        if (state.run.state === 'needs_decision') primary(m.publish_ssh_resolve_setup(), () => ctx.go(`#/publish/runs/${encodeURIComponent(runId)}`));
        else {
          content.append(button(m.publish_ssh_check_again(), () => act({ action: 'check' }), state.busy));
          primary(m.publish_ssh_restart_setup(), preparePlan);
        }
      }
    } else primary(m.publish_ssh_prepare_plan(), preparePlan);
  } else {
    const verified = data.check.state === 'ready';
    if (!verified) { screen.title = m.publish_ssh_setup_title(); screen.sentence = m.publish_ssh_setup_body(); }
    content.append(h('p', { class: verified ? 'pub-ssh-success' : 'pub-ssh-note', role: 'status' }, icon(verified ? 'bx-check-circle' : 'bx-info-circle'), verified ? m.publish_ssh_ready_verified() : m.publish_ssh_check_needed()));
    if (data.connection) content.append(h('p', { class: 'pub-ssh-connection' }, h('strong', {}, data.connection.host), h('span', {}, m.publish_ssh_connected_as({ username: data.connection.accessUsername ?? data.connection.username }))));
    content.append(h('p', { class: 'pub-ssh-note' }, m.publish_ssh_ready_next()));
    primary(m.publish_wizard_continue(), () => void work(async () => {
      if (data.check.state !== 'ready') return;
      await ctx.reload();
      if (ctx.live() && ctx.current()?.question.id === 'connect.ssh') await ctx.answer(true);
    }), data.check.state !== 'ready');
  }
  if (stage === 'setup' || stage === 'ready') guide();
  if ((stage === 'setup' || stage === 'ready') && data.applicationPort) {
    const settings = h('details', { class: 'pub-ssh-details', open: state.applicationPortOpen }, h('summary', {}, m.publish_ssh_app_port()));
    settings.addEventListener('toggle', () => { state.applicationPortOpen = settings.open; });
    const input = h('input', { id: 'pub-ssh-application-port', class: 'pub-input', type: 'number', inputmode: 'numeric', min: '1', max: '65535', step: '1', 'aria-describedby': 'pub-ssh-application-port-help' });
    input.value = state.applicationPort ??= data.applicationPort.override === null ? '' : String(data.applicationPort.override);
    input.addEventListener('input', () => { state.applicationPort = input.value; });
    settings.append(h('label', { for: input.id }, m.publish_ssh_app_port()), input,
      h('p', { id: 'pub-ssh-application-port-help', class: 'pub-ssh-note' }, m.publish_ssh_app_port_hint()),
      button(m.common_save(), () => {
        const text = state.applicationPort?.trim() ?? '';
        const port = text === '' ? null : Number(text);
        if (port !== null && (!/^\d+$/.test(text) || !Number.isInteger(port) || port < 1 || port > 65535)) { state.error = m.publish_ssh_app_port_invalid(); ctx.redraw(); return; }
        void work(async () => { await action({ action: 'save_app_port', port }, true); if (ctx.live()) state.plan = undefined; });
      }, state.busy));
    content.append(settings);
  }
  // While a request is out, inputs cannot race its captured connection or policy.
  if (state.busy) for (const input of content.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>('input, select, button')) input.disabled = true; // i18n-ignore: a CSS selector
  return screen;
}

function checkLabel(code: string): string {
  const labels: Record<string, () => string> = {
    linux: () => m.publish_ssh_check_linux(), docker: () => m.publish_ssh_check_docker(), compose: () => m.publish_ssh_check_compose(),
    disk: () => m.publish_ssh_check_disk(), space: () => m.publish_ssh_check_disk(), permissions: () => m.publish_ssh_check_permissions(), ports: () => m.publish_ssh_check_ports(),
    proxy: () => m.publish_ssh_check_proxy(), helper: () => m.publish_ssh_check_helper(),
  };
  return Object.hasOwn(labels, code) ? labels[code]!() : m.publish_ssh_check_server();
}
