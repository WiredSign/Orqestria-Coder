/**
 * The card for a workflow Cortex proposed in the Agent Hub: shows the workflow's name, "when to use"
 * description, default work types, budget, and step sequence, with "Save & open", "Save workflow",
 * and "Dismiss" buttons (or "Open workflow" once saved).
 */
import { m } from '@orqestria/i18n';
import type { ChatMessage, OrqestriaClient } from '../src/client/api';
import { h, icon } from '../src/dom';
import { cardTitle, nameList } from './workflows/model';

export interface WorkflowProposalDeps {
  client: OrqestriaClient;
  onChange: (message: ChatMessage, openKey?: string) => void;
  openWorkflow: (key: string) => void;
  toast: (text: string) => void;
}

const WORK_TYPE_LABEL: Record<string, () => string> = {
  task: () => m.board_type_task(),
  subtask: () => m.board_type_subtask(),
  bug: () => m.board_type_bug(),
  spike: () => m.board_type_spike(),
  epic: () => m.board_type_epic(),
};

export function renderWorkflowProposal(message: ChatMessage, deps: WorkflowProposalDeps): HTMLElement {
  const proposal = message.workflowProposal!;
  if (proposal.dismissed) {
    return h('div', { class: 'hub-agent hub-workflow-proposal is-dismissed', role: 'status' }, icon('bx-x-circle'), m.hub_workflow_proposal_dismissed({ name: proposal.workflow.name }));
  }

  const { workflow } = proposal;
  const chips: HTMLElement[] = [
    h('span', { class: 'hub-agent__chip' }, icon('bx-git-branch'), m.hub_workflow_proposal_steps({ count: workflow.steps.length })),
  ];
  if (workflow.defaultFor?.length) {
    const types = nameList(workflow.defaultFor.map((t) => WORK_TYPE_LABEL[t]?.() ?? t));
    chips.push(h('span', { class: 'hub-agent__chip' }, icon('bx-tag'), m.hub_workflow_proposal_default_for({ types })));
  }
  if (workflow.budget !== undefined && workflow.budget !== null) {
    chips.push(h('span', { class: 'hub-agent__chip' }, icon('bx-tachometer'), m.hub_workflow_proposal_budget({ count: workflow.budget })));
  }

  const header = h('div', { class: 'hub-agent__id' },
    h('div', { class: 'hub-agent__title' },
      h('div', { class: 'hub-agent__name-row' },
        h('strong', { class: 'hub-agent__name' }, workflow.name),
        ...chips)));

  const stepFlow = workflow.steps.map((s) => cardTitle(s.type)).join(' → '); // i18n-ignore
  const section = (title: string, lines: string[]) => (
    lines.length ? h('div', { class: 'hub-agent__section' }, h('div', { class: 'hub-agent__label' }, title), ...lines.map((line) => h('p', {}, line))) : null
  );

  if (proposal.savedKey) {
    const open = h('button', { type: 'button', class: 'cai-button cai-button--small hub-agent__open hub-workflow-proposal__open' }, icon('bx-git-branch'), m.hub_workflow_proposal_open());
    open.addEventListener('click', () => deps.openWorkflow(proposal.savedKey!));
    return h('div', { class: 'hub-agent hub-workflow-proposal is-created' },
      header,
      workflow.description ? section(m.workflow_insp_when_to_use(), [workflow.description]) : null,
      section(m.workflow_library_steps(), [stepFlow]),
      h('div', { class: 'hub-agent__done', role: 'status' }, icon('bxs-check-circle'), h('span', {}, m.hub_workflow_proposal_saved()), open));
  }

  const fail = (error: unknown) => deps.toast(error instanceof Error ? error.message : String(error));
  const dismiss = h('button', { type: 'button', class: 'cai-button hub-agent__dismiss hub-workflow-proposal__dismiss' }, m.hub_agent_dismiss());
  const save = h('button', { type: 'button', class: 'cai-button hub-workflow-proposal__save' }, icon('bx-check'), m.hub_workflow_proposal_save());
  const saveAndOpen = h('button', { type: 'button', class: 'cai-button cai-button--dark hub-agent__create hub-workflow-proposal__save-open' }, icon('bx-git-branch'), m.hub_workflow_proposal_save_open());

  const apply = async (openAfter: boolean) => {
    save.disabled = true;
    saveAndOpen.disabled = true;
    dismiss.disabled = true;
    try {
      const result = await deps.client.applyWorkflowProposal(message.id);
      deps.onChange(result.message, openAfter ? result.workflow.key : undefined);
    } catch (error) {
      save.disabled = false;
      saveAndOpen.disabled = false;
      dismiss.disabled = false;
      fail(error);
    }
  };

  save.addEventListener('click', () => void apply(false));
  saveAndOpen.addEventListener('click', () => void apply(true));
  dismiss.addEventListener('click', async () => {
    dismiss.disabled = true;
    try {
      deps.onChange(await deps.client.dismissWorkflowProposal(message.id));
    } catch (error) {
      dismiss.disabled = false;
      fail(error);
    }
  });

  const kickerText = proposal.key
    ? m.hub_workflow_proposal_kicker_update({ key: proposal.key })
    : m.hub_workflow_proposal_kicker_new();

  return h('div', { class: 'hub-agent hub-workflow-proposal' },
    h('div', { class: 'hub-agent__band' }, h('span', { class: 'hub-agent__kicker' }, icon('bx-git-branch'), kickerText)),
    header,
    workflow.description ? section(m.workflow_insp_when_to_use(), [workflow.description]) : null,
    section(m.workflow_library_steps(), [stepFlow]),
    h('div', { class: 'hub-agent__actions' }, dismiss, save, saveAndOpen));
}
