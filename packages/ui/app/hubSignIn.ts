/**
 * Why a hub reply failed, in the page's language, and the way out when its CLI is not signed in: a
 * card in the chat that opens the CLI's own sign-in (cliSignIn.ts, shared with the topbar, the
 * Dashboard and System), notices when it is done and asks the question again.
 */
import { getLocale, m } from '@orqestria/i18n';
import type { ReplyFailure, SetupProviderId } from '../src/client/api';
import { h, icon } from '../src/dom';
import { drawLive, waitingActions, withCode, type CliSignIns } from './cliSignIn';
import { blockText } from './runText';

/** Why a reply failed, from its kind; `cli` is the CLI's name. */
export function replyFailureText(failure: ReplyFailure, cli: string): string {
  switch (failure.kind) {
    case 'provider_skipped': return blockText('', { code: 'waiting_providers', providers: failure.providers });
    case 'rate_limited': return m.hub_msg_failure_rate_limited({ cli });
    case 'quota_exhausted':
    // A consulted teammate skipped for quota: its round says so in its own words; elsewhere, as a quota failure.
    case 'quota_skipped': return m.hub_msg_failure_quota_exhausted({ cli });
    case 'auth': return m.hub_msg_failure_auth({ cli });
    case 'interrupted': return m.srv_chat_supervision_reply_interrupted();
    case 'check_failed': return m.hub_msg_failure_check_failed({ cli });
    case 'not_installed': return m.hub_msg_failure_not_installed({ cli });
    case 'timeout': return m.hub_msg_failure_timeout({ cli });
    case 'model_unsupported': return m.hub_msg_failure_model_unsupported({ cli, model: failure.model ?? m.hub_copy_default_model() });
    case 'permission_denied': return m.hub_msg_failure_permission_denied({ cli });
    case 'isolation_unavailable': return m.hub_msg_failure_isolation_unavailable({ cli });
    case 'network': return m.hub_msg_failure_network({ cli });
    case 'invalid_output': {
      const count = (n: number) => new Intl.NumberFormat(getLocale()).format(n);
      if (failure.reason === 'empty') return m.hub_msg_failure_invalid_output_empty({ cli });
      if (failure.reason === 'too_long') return m.hub_msg_failure_invalid_output_too_long({ cli, length: count(failure.length ?? 0), max: count(failure.limit ?? 0) });
      if (failure.reason === 'not_json') {
        const message = m.hub_msg_failure_invalid_output_not_json({ cli });
        return failure.detail ? m.hub_msg_failure_cli_said({ message, detail: failure.detail }) : message;
      }
      return m.hub_msg_failure_invalid_output({ cli });
    }
    case 'unknown': {
      if (failure.cause === 'run_setup') return m.hub_msg_failure_unknown_run_setup({ cli });
      if (failure.cause === 'workdir_missing') return m.hub_msg_failure_unknown_workdir_missing({ cli });
      const message = failure.exitCode === null ? m.hub_msg_failure_unknown({ cli }) : m.hub_msg_failure_unknown_exit({ cli, code: String(failure.exitCode) });
      // The CLI's own words, as it wrote them: what the person (or whoever helps) can act on.
      return failure.detail ? m.hub_msg_failure_cli_said({ message, detail: failure.detail }) : message;
    }
  }
}

/**
 * The sign-in card under a reply that failed at `failedAt` because `cli` is not signed in. A sign-in
 * that finished after it offers Ask Again (`askAgain`, null when there is no question to send).
 */
export function renderSignInCard(signIns: CliSignIns, provider: SetupProviderId, cli: string, failedAt: number, askAgain: (() => void) | null): HTMLElement {
  const card = h('div', { class: 'hub-signin', 'data-signin': provider, role: 'group', 'aria-label': m.hub_msg_failure_auth({ cli }) });
  const head = (glyph: string, text: string, status = false) => h('div', { class: 'hub-signin__head' },
    h('span', { class: 'hub-signin__icon' }, icon(glyph)),
    h('p', { class: 'hub-signin__title', ...(status ? { role: 'status' } : {}) }, text));
  return drawLive(signIns, provider, card, () => {
    const flow = signIns.flow(provider);
    const done = flow?.state === 'signed_in' && flow.at > failedAt;
    card.setAttribute('aria-label', done ? m.hub_signin_done({ cli }) : flow?.state === 'waiting' && flow.checkError ? m.setup_auth_check_failed() : m.hub_msg_failure_auth({ cli }));
    card.classList.toggle('is-done', done);
    if (done) {
      if (!askAgain) return [head('bxs-check-circle', m.hub_signin_done({ cli }), true)];
      const again = h('button', { type: 'button', class: 'hub-signin__primary' }, icon('bx-refresh'), m.hub_signin_ask_again());
      again.addEventListener('click', () => {
        signIns.forget(provider);
        askAgain();
      });
      return [head('bxs-check-circle', m.hub_signin_done({ cli }), true), h('div', { class: 'hub-signin__acts' }, again)];
    }
    if (flow?.state === 'waiting') {
      const { command, host, opened } = flow.result;
      return [
        head('bx-log-in-circle', flow.checkError ? m.setup_auth_check_failed() : m.hub_msg_failure_auth({ cli })),
        ...(flow.checkError ? [h('p', { class: 'hub-signin__error', role: 'alert' }, m.setup_auth_check_failed_note())] : []),
        h('p', { class: 'hub-signin__text', role: 'status' },
          h('span', { class: 'hub-signin__spinner', 'aria-hidden': 'true' }),
          ...withCode(opened ? m.hub_signin_waiting_terminal({ command, host }) : m.hub_signin_waiting_manual({ command, host }), command, host)),
        h('div', { class: 'hub-signin__acts' }, ...waitingActions(signIns, provider, flow.result,
          { again: m.hub_signin_open_terminal_again(), copy: m.hub_signin_copy_command(), copied: m.hub_signin_copied(), cancel: m.common_cancel() }, 'hub-signin__link')),
      ];
    }
    const opening = flow?.state === 'opening';
    const start = h('button', { type: 'button', class: 'hub-signin__primary' }, icon(opening ? 'bx-loader-alt' : 'bx-log-in', opening ? 'bx-spin' : ''), opening ? m.hub_signin_opening() : m.hub_signin_button());
    start.disabled = opening;
    start.addEventListener('click', () => void signIns.start(provider));
    return [
      head('bx-log-in-circle', m.hub_msg_failure_auth({ cli })),
      h('p', { class: 'hub-signin__text' }, m.hub_signin_text({ cli })),
      ...(flow?.state === 'expired' ? [h('p', { class: 'hub-signin__note', role: 'status' }, m.hub_signin_expired())] : []),
      ...(flow?.state === 'error' ? [h('p', { class: 'hub-signin__error', role: 'alert' }, flow.error)] : []),
      h('div', { class: 'hub-signin__acts' }, start),
    ];
  });
}
