/**
 * The in-app side of the runtime's notices (packages/server/src/notices.ts): when an agent's work
 * parks for a quota, continues, or finds no CLI to run on, an Agent Hub task waits for the
 * person, or an agent CLI's new version fails Orqestria's check, the page that follows the project's
 * events shows it as a toast, in one line and in the page's language. The macOS Notification Center
 * gets the same notice from the runtime.
 */
import { getLocale, m } from '@orqestria/i18n';
import type { Notice } from '../src/client/api';
import { h, icon } from '../src/dom';
import { renderAvatar } from '../src/render/card';
import type { AgentRef } from '../src/types';
import { documentHref } from './appLinks';
import { PROVIDER_LABEL } from './modelPicker';

/** How long a notice stays; the time stops while the pointer rests on it or it has the focus. */
const SHOWN_MS = 15_000;
/** At least this long is left after the pointer leaves, so a notice does not vanish under the eye. */
const LINGER_MS = 3_000;

/** CLIs by their product names, each once, as a list in the page's language. */
function cliList(providers: string[]): string {
  const names = [...new Set(providers.map((p) => PROVIDER_LABEL[p as keyof typeof PROVIDER_LABEL] ?? p))];
  return new Intl.ListFormat(getLocale(), { type: 'conjunction' }).format(names);
}

/** The notice in one line: who, where (the task, or the Agent Hub), which CLIs and when it continues. */
export function noticeText(notice: Notice): string {
  if (notice.type === 'security') return m.srv_core_notice_security_body({ project: notice.subject.title, packageName: notice.packageName, advisoryId: notice.advisoryId });
  if (notice.type === 'error_task') return m.srv_core_notice_error_task_body({ project: notice.subject.title, ticket: notice.ticket });
  if (notice.type === 'moodboard') {
    const project = notice.title;
    if (notice.what === 'stale') return m.moodboard_notice_stale({ project });
    if (notice.what === 'failed') return notice.kind === 'search' ? m.moodboard_notice_search_failed({ project }) : m.moodboard_notice_distill_failed({ project });
    if (notice.kind === 'distill') return m.moodboard_notice_distill_completed({ project });
    const numbers = new Intl.NumberFormat(getLocale());
    const count = numbers.format(notice.count), requestedCount = numbers.format(notice.requestedCount);
    return notice.count < notice.requestedCount ? m.moodboard_notice_search_partial({ project, count, requestedCount }) : m.moodboard_notice_search_completed({ project, count });
  }
  if (notice.type === 'cli') {
    const names = { cli: notice.subject.title, version: notice.version };
    if (notice.what === 'rolled_back') return m.srv_core_notice_cli_rolled_back_body(names);
    return notice.what === 'went_forward' ? m.srv_core_notice_cli_went_forward_body(names) : m.srv_core_notice_cli_broken_body(names);
  }
  if (notice.type === 'model_successor') return m.srv_core_notice_model_successor_body({ cli: notice.subject.title, from: notice.from, to: notice.to });
  if (notice.type === 'sign_in_ending') return m.srv_core_notice_sign_in_ending_body({ cli: cliList([notice.provider]),
    when: new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(notice.endsAt)) });
  if (notice.type === 'disk') return m.srv_core_notice_disk_body({ free: new Intl.NumberFormat(getLocale()).format(notice.freeGb) });
  if (notice.type === 'known_limit') return m.srv_core_notice_limit_access_body({ project: notice.subject.title, text: notice.text });
  if (notice.type === 'project_review') return [`${m.srv_project_review_notice_title({ project: notice.subject.title })}.`, notice.blocking ? m.srv_project_review_notice_blocking({ count: notice.blocking }) : '', notice.asks ? m.srv_project_review_notice_asks({ count: notice.asks }) : ''].filter(Boolean).join(' ');
  if (notice.type === 'golive') {
    const project = notice.title;
    if (notice.what === 'published') return notice.url ? m.shell_notice_golive_published({ project, url: notice.url }) : m.shell_notice_golive_published_no_url({ project });
    return notice.what === 'waiting' ? m.shell_notice_golive_waiting({ project }) : m.shell_notice_golive_failed({ project });
  }
  const { agent, subject } = notice;
  const where = subject.kind === 'chat' ? m.shell_notice_where_chat() : subject.title;
  switch (notice.type) {
    case 'parked': {
      const quota = notice.providers.filter(p => !p.paused && !p.checkFailed);
      const reasons = notice.providers.flatMap(p => p.paused ? [m.task_block_provider_paused({ provider: cliList([p.provider]) })]
        : p.checkFailed ? [m.task_block_provider_check_waiting({ provider: cliList([p.provider]) })] : []);
      if (reasons.length) return [m.srv_core_notice_parked_title({ agent }), where, ...reasons,
        ...(quota.length ? [noticeText({ ...notice, providers: quota })] : [])].join(' · ');
      const clis = cliList(quota.map((p) => p.provider));
      const until = quota.map((p) => (p.until ? new Date(p.until) : null)).filter((d): d is Date => d !== null && !Number.isNaN(d.getTime())).sort((a, b) => a.getTime() - b.getTime())[0];
      if (!until) return m.shell_notice_parked_later({ agent, where, clis });
      const time = new Intl.DateTimeFormat(getLocale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(until);
      return m.shell_notice_parked({ agent, where, clis, time });
    }
    case 'resumed':
      return m.shell_notice_resumed({ agent, where });
    case 'no_engine': {
      // A CLI that refused the model is there and signed in: it is not told as missing.
      const refused = notice.engines.filter((e) => e.state === 'model_unsupported').map((e) => e.provider);
      const missing = notice.engines.filter((e) => e.state !== 'model_unsupported').map((e) => e.provider);
      if (!refused.length) return m.shell_notice_no_engine({ agent, where, clis: cliList(missing) });
      if (!missing.length) return m.shell_notice_no_engine_refused({ agent, where, clis: cliList(refused) });
      return m.shell_notice_no_engine_mixed({ agent, where, refused: cliList(refused), missing: cliList(missing) });
    }
    case 'sign_in':
      return m.shell_notice_sign_in({ agent, cli: cliList([notice.provider]), ranOn: cliList([notice.ranOn]) });
    case 'needs_you': {
      const { title } = notice;
      if (notice.what === 'stuck') return m.shell_notice_needs_you_stuck({ agent, title });
      if (notice.what === 'browser') return m.shell_notice_needs_you_browser({ agent, title });
      return notice.what === 'start' ? m.shell_notice_needs_you_start({ agent, title }) : m.shell_notice_needs_you_merge({ agent, title });
    }
  }
}

/** Where a click on the notice leads: a page (a publish run, security, errors, Roadmap), a task, an Agent Hub reply, or nowhere. */
export type NoticeTarget =
  | { kind: 'hash'; hash: string }
  | { kind: 'task'; projectId: string; workItemId: string }
  | { kind: 'chat'; conversationId: string; messageId: string };

export function noticeTarget(notice: Notice): NoticeTarget | null {
  const { subject } = notice;
  // The CLIs are signed in from the Dashboard's CLI cards.
  if (notice.type === 'sign_in' || notice.type === 'sign_in_ending') return { kind: 'hash', hash: '#/dashboard' };
  // An agent CLI's versions are on the System screen's Agent programs card.
  if (subject.kind === 'cli' || subject.kind === 'disk') return { kind: 'hash', hash: '#/system' };
  // A known limit is a line of its project's Knowledge document, where the person can also reword or delete it.
  if (subject.kind === 'limit') return { kind: 'hash', hash: documentHref(subject.documentId) };
  if (subject.kind === 'security') return { kind: 'hash', hash: '#/project-security' };
  if (subject.kind === 'error_task') return { kind: 'hash', hash: '#/errors' };
  if (subject.kind === 'moodboard' || subject.kind === 'project_review') return { kind: 'hash', hash: '#/roadmap' };
  if (subject.kind === 'publish') return { kind: 'hash', hash: subject.runId ? `#/publish/runs/${encodeURIComponent(subject.runId)}` : '#/publish' };
  if (subject.kind === 'chat') return { kind: 'chat', conversationId: subject.conversationId, messageId: subject.messageId };
  return { kind: 'task', projectId: subject.projectId, workItemId: subject.workItemId };
}

/** The link's words: the task, the chat, or the page it opens. */
export function noticeActionLabel(target: NoticeTarget): string {
  if (target.kind === 'task') return m.shell_notice_open_task();
  return target.kind === 'chat' ? m.shell_notice_open_chat() : m.shell_notice_open();
}

/**
 * Up to four independent, dismissible notices at the bottom right, each with its agent's portrait
 * when it has one. The content and its link open the subject; the separate close button dismisses
 * it without navigating. Each notice goes after 15 seconds, not while the pointer or focus is on it.
 */
export function showNotice(text: string, options: { agent?: AgentRef | null; action?: { label: string; onClick: () => void } } = {}): void {
  let stack = document.querySelector<HTMLElement>('.notice-toasts');
  if (!stack) {
    stack = h('div', { class: 'notice-toasts' });
    document.body.appendChild(stack);
  }
  const { agent, action } = options;
  const face = agent ? renderAvatar(agent, agent.name, 'notice-toast__avatar') : h('span', { class: 'notice-toast__icon' }, icon('bx-bell'));
  const words = h('span', { class: 'notice-toast__words' }, h('span', { class: 'notice-toast__text' }, text), action ? h('span', { class: 'notice-toast__action' }, action.label, icon('bx-right-arrow-alt')) : null);
  const body = action
    ? h('button', { type: 'button', class: 'notice-toast__body notice-toast__body--link' }, face, words)
    : h('div', { class: 'notice-toast__body' }, face, words);
  const dismiss = h('button', { type: 'button', class: 'notice-toast__dismiss', 'aria-label': m.moodboard_notice_dismiss() }, icon('bx-x'));
  const toast = h('div', { class: 'notice-toast', role: 'status' }, body, dismiss);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let left = SHOWN_MS;
  let since = 0;
  let pointed = false;
  let focused = false;
  const remove = () => {
    clearTimeout(timer);
    toast.remove();
    if (!stack.children.length) stack.remove();
  };
  // The clock runs only while nobody looks at the notice; it goes on with what was left.
  const sync = () => {
    if (pointed || focused) {
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      left = Math.max(left - (Date.now() - since), LINGER_MS);
    } else if (timer === undefined) {
      since = Date.now();
      timer = setTimeout(remove, left);
    }
  };
  toast.addEventListener('mouseenter', () => { pointed = true; sync(); });
  toast.addEventListener('mouseleave', () => { pointed = false; sync(); });
  toast.addEventListener('focusin', () => { focused = true; sync(); });
  toast.addEventListener('focusout', (event) => { focused = toast.contains(event.relatedTarget as Node | null); sync(); });
  dismiss.addEventListener('click', remove);
  if (action) {
    body.addEventListener('click', () => {
      remove();
      action.onClick();
    });
  }
  stack.appendChild(toast);
  while (stack.children.length > 4) stack.firstElementChild?.remove();
  sync();
}
