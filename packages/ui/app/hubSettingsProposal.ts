/**
 * The card for a change to the project's Dynamic settings or Board switches that an agent asked for without the project
 * lead's mandate: nothing has changed yet. It shows each setting from its value now to the one proposed, and why; "Apply"
 * makes the change as the person, "Dismiss" folds the card away.
 */
import { getLocale, m } from '@orqestria/i18n';
import type { BoardSwitches, ChatMessage, DynamicSettings, OrqestriaClient } from '../src/client/api';
import { h, icon } from '../src/dom';

export interface SettingsProposalDeps {
  client: OrqestriaClient;
  onChange: (message: ChatMessage) => void;
  toast: (text: string) => void;
}

const number = (value: number) => new Intl.NumberFormat(getLocale()).format(value);
const change = (label: string, from: string, to: string) => h('p', {}, `${label}: ${from} → ${to}`); // i18n-ignore: punctuation between translated parts

/** The Dynamic numbers a person reads in the workflow editor, each with its label; the reserve as a percentage, as there. */
const NUMBERS: Array<[() => string, (settings: DynamicSettings) => number]> = [
  [() => m.dynamic_rounds(), (s) => s.maxRoundsPerQuestion],
  [() => m.dynamic_consults_light(), (s) => s.consultsByWeight.light],
  [() => m.dynamic_consults_normal(), (s) => s.consultsByWeight.normal],
  [() => m.dynamic_consults_heavy(), (s) => s.consultsByWeight.heavy],
  [() => m.dynamic_reserve(), (s) => Math.round(s.reserveShare * 100)],
];

const SWITCHES: Array<[keyof BoardSwitches, () => string]> = [
  ['reviewColumn', () => m.system_board_review_column_label()],
  ['deployColumn', () => m.system_board_deploy_column_label()],
];
const onOff = (value: boolean | undefined) => (value ? m.hub_settings_proposal_on() : m.hub_settings_proposal_off());

export function renderSettingsProposal(message: ChatMessage, deps: SettingsProposalDeps): HTMLElement {
  const proposal = message.settingsProposal!;
  if (proposal.dismissed) {
    return h('div', { class: 'hub-agent hub-settings-proposal is-dismissed', role: 'status' }, icon('bx-x-circle'), m.hub_settings_proposal_dismissed());
  }
  const band = h('div', { class: 'hub-agent__band' }, h('span', { class: 'hub-agent__kicker' }, icon('bx-slider-alt'), m.hub_settings_proposal_kicker()));
  const section = (title: string, lines: HTMLElement[]) => (lines.length ? h('div', { class: 'hub-agent__section' }, h('div', { class: 'hub-agent__label' }, title), ...lines) : null);

  const { dynamic, board, errorTicket } = proposal;
  const ticketStatus = { open: m.integrations_errors_status_open, resolved: m.integrations_errors_status_resolved, ignored: m.integrations_errors_status_ignored };
  const dynamicLines: HTMLElement[] = [];
  if (dynamic) {
    if (dynamic.reset) dynamicLines.push(h('p', {}, m.dynamic_reset()));
    for (const [label, value] of NUMBERS) {
      if (value(dynamic.before) !== value(dynamic.after)) dynamicLines.push(change(label(), number(value(dynamic.before)), number(value(dynamic.after))));
    }
    if (dynamic.before.ownRules !== dynamic.after.ownRules) {
      dynamicLines.push(h('p', {}, `${m.dynamic_own_rules()}:`), h('p', { class: 'hub-settings-proposal__rules' }, dynamic.after.ownRules || '—')); // i18n-ignore: punctuation
    }
  }
  const boardLines = board
    ? SWITCHES.filter(([key]) => board.changes[key] !== undefined).map(([key, label]) => change(label(), onOff(board.before[key]), onOff(board.changes[key])))
    : [];
  const body = [
    errorTicket ? section(m.hub_settings_proposal_ticket({ id: errorTicket.ticketId }), [change(m.hub_settings_proposal_ticket_status(), ticketStatus[errorTicket.before](), ticketStatus[errorTicket.after]()), h('p', {}, errorTicket.reason)]) : null,
    section(m.dynamic_name(), dynamicLines),
    section(m.hub_settings_proposal_board(), boardLines),
    dynamic?.reason ? section(m.hub_settings_proposal_why(), [h('p', {}, dynamic.reason)]) : null,
  ];

  if (proposal.applied) {
    return h('div', { class: 'hub-agent hub-settings-proposal is-created' }, band, ...body,
      h('div', { class: 'hub-agent__done', role: 'status' }, icon('bxs-check-circle'), h('span', {}, m.hub_settings_proposal_applied())));
  }

  const fail = (error: unknown) => deps.toast(error instanceof Error ? error.message : String(error));
  const dismiss = h('button', { type: 'button', class: 'cai-button hub-agent__dismiss' }, m.hub_agent_dismiss());
  const apply = h('button', { type: 'button', class: 'cai-button cai-button--dark hub-agent__create' }, icon('bx-check'), m.hub_settings_proposal_apply());
  const act = async (call: () => Promise<ChatMessage>) => {
    apply.disabled = true;
    dismiss.disabled = true;
    try {
      deps.onChange(await call());
    } catch (error) {
      apply.disabled = false;
      dismiss.disabled = false;
      fail(error);
    }
  };
  apply.addEventListener('click', () => void act(() => errorTicket ? deps.client.applySettingsProposal(message.id, { errorTicket: { ticketId: errorTicket.ticketId, status: errorTicket.after, expectedFingerprint: errorTicket.expectedFingerprint } }) : deps.client.applySettingsProposal(message.id)));
  dismiss.addEventListener('click', () => void act(() => deps.client.dismissSettingsProposal(message.id)));

  return h('div', { class: 'hub-agent hub-settings-proposal' }, band,
    h('p', { class: 'hub-settings-proposal__lead' }, m.hub_settings_proposal_lead({ author: message.author })),
    ...body,
    h('div', { class: 'hub-agent__actions' }, dismiss, apply));
}
