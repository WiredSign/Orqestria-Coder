/**
 * Epistemic Crystallization card (`orqestria-learn`) in the Agent Hub: lets the person inspect,
 * inline-edit, scope (project vs team skill library), and approve or dismiss a proposed repository
 * rule, project decision, brief-writing rule, or reusable non-executable skill.
 *
 * Inline edits recompute the canonical SHA-256 `approvalHash` via Web Crypto so the server verifies
 * byte-for-byte parity with what the person reviewed.
 */
import { m } from '@orqestria/i18n';
import type { ChatMessage, LearnTarget, OrqestriaClient } from '../src/client/api';
import { h, icon } from '../src/dom';
import { documentHref } from './appLinks';

export interface LearnProposalDeps {
  client: OrqestriaClient;
  onChange: (message: ChatMessage) => void;
  openSkill: (skillId: string) => void;
  toast: (text: string) => void;
}

const DEFAULT_AUTHOR = 'cortex'; // i18n-ignore: machine author key
const ROOT_MODULE = 'root'; // i18n-ignore: machine module path

/** Exact browser mirror of server `canonicalLearnTarget` (`packages/server/src/learning/crystallize.ts`). */
export function canonicalLearnTarget(target: LearnTarget): Record<string, unknown> {
  switch (target.kind) {
    case 'repo_rule':
      return {
        kind: 'repo_rule', // i18n-ignore
        title: target.title.trim(),
        why: target.why.trim(),
        modulePath: target.modulePath.trim() || ROOT_MODULE,
        rule: target.rule.trim(),
        files: (target.files ?? []).map((f) => f.trim()).filter(Boolean),
        replaceRuleId: target.replaceRuleId?.trim() || null,
      };
    case 'decision':
      return {
        kind: 'decision', // i18n-ignore
        title: target.title.trim(),
        why: target.why.trim(),
        questionId: target.questionId.trim(),
        decisionClass: target.decisionClass,
        choice: target.choice.trim(),
        supersedes: target.supersedes
          ? { decisionId: target.supersedes.decisionId.trim(), version: target.supersedes.version }
          : null,
      };
    case 'author_rule':
      return {
        kind: 'author_rule', // i18n-ignore
        title: target.title.trim(),
        why: target.why.trim(),
        author: target.author.trim() || DEFAULT_AUTHOR,
        briefKind: target.briefKind,
        rule: target.rule.trim(),
        example: target.example?.trim() || null,
      };
    case 'skill':
      return {
        kind: 'skill', // i18n-ignore
        title: target.title.trim(),
        why: target.why.trim(),
        name: target.name.trim(),
        description: target.description.trim(),
        body: target.body,
        agents: (target.agents ?? []).map((a) => a.trim()).filter(Boolean),
        updateSkillId: target.updateSkillId?.trim() || null,
      };
  }
}

export async function computeLearnApprovalHash(target: LearnTarget): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(canonicalLearnTarget(target)));
  const digest = await crypto.subtle.digest('SHA-256', bytes); // i18n-ignore: Web Crypto algorithm identifier
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join(''); // i18n-ignore
}

function kindLabel(kind: LearnTarget['kind']): string {
  switch (kind) {
    case 'repo_rule':
      return m.hub_learn_kind_repo_rule();
    case 'decision':
      return m.hub_learn_kind_decision();
    case 'author_rule':
      return m.hub_learn_kind_author_rule();
    case 'skill':
      return m.hub_learn_kind_skill();
  }
}

function kindIcon(kind: LearnTarget['kind']): string {
  switch (kind) {
    case 'repo_rule':
      return 'bx-shield-quarter';
    case 'decision':
      return 'bx-git-branch';
    case 'author_rule':
      return 'bx-edit';
    case 'skill':
      return 'bx-extension';
  }
}

function applyLabel(kind: LearnTarget['kind']): string {
  switch (kind) {
    case 'decision':
      return m.hub_learn_apply_decision();
    case 'skill':
      return m.hub_learn_apply_skill();
    case 'repo_rule':
    case 'author_rule':
      return m.hub_learn_apply_rule();
  }
}

function updatesExisting(target: LearnTarget): boolean {
  switch (target.kind) {
    case 'repo_rule':
      return Boolean(target.replaceRuleId);
    case 'decision':
      return Boolean(target.supersedes);
    case 'skill':
      return Boolean(target.updateSkillId);
    case 'author_rule':
      return false;
  }
}

function renderTargetSummary(target: LearnTarget): HTMLElement[] {
  const nodes: HTMLElement[] = [h('div', { class: 'hub-agent__name' }, target.title)];
  if (target.why) {
    nodes.push(h('p', { class: 'hub-settings-proposal__lead' }, target.why));
  }
  switch (target.kind) {
    case 'repo_rule':
      nodes.push(
        h('div', { class: 'hub-agent__label' }, m.hub_learn_module_label({ module: target.modulePath })),
        h('p', { class: 'hub-settings-proposal__rules' }, target.rule),
      );
      break;
    case 'decision':
      nodes.push(h('p', { class: 'hub-settings-proposal__rules' }, target.choice));
      break;
    case 'author_rule':
      nodes.push(h('p', { class: 'hub-settings-proposal__rules' }, target.rule));
      break;
    case 'skill':
      nodes.push(
        h('div', { class: 'hub-agent__label' }, target.name),
        h('p', {}, target.description),
        h('pre', { class: 'hub-settings-proposal__rules' }, target.body),
      );
      break;
  }
  return nodes;
}

export function renderLearnProposal(message: ChatMessage, deps: LearnProposalDeps): HTMLElement {
  const proposal = message.learnProposal!;
  if (proposal.dismissed) {
    return h(
      'div',
      { class: 'hub-agent hub-learn-proposal is-dismissed', role: 'status' },
      icon('bx-x-circle'),
      m.hub_learn_dismissed(),
    );
  }

  let draft: LearnTarget = structuredClone(proposal.target);
  let edited = false;
  let editing = false;
  let scope: 'project' | 'team' = 'project';

  const badges: HTMLElement[] = [
    h('span', { class: 'kb-pill kb-pill--indigo' }, kindLabel(draft.kind)),
  ];
  if (updatesExisting(draft)) {
    badges.push(h('span', { class: 'kb-pill kb-pill--yellow' }, m.hub_learn_replaces_badge()));
  }

  const band = h(
    'div',
    { class: 'hub-agent__band' },
    h('span', { class: 'hub-agent__kicker' }, icon(kindIcon(draft.kind)), m.hub_learn_kicker()),
    ...badges,
  );

  if (proposal.applied) {
    const doneActions: HTMLElement[] = [];
    if (proposal.savedDocumentId) {
      doneActions.push(
        h(
          'a',
          { class: 'cai-button cai-button--small', href: documentHref(proposal.savedDocumentId) },
          icon('bx-book-content'),
          m.hub_learn_open_doc(),
        ),
      );
    }
    if (proposal.savedSkillId) {
      const skillId = proposal.savedSkillId;
      const openBtn = h(
        'button',
        { type: 'button', class: 'cai-button cai-button--small', 'data-open-skill': skillId },
        icon('bx-extension'),
        m.hub_learn_open_skill(),
      );
      openBtn.addEventListener('click', () => deps.openSkill(skillId));
      doneActions.push(openBtn);
    }
    return h(
      'div',
      { class: 'hub-agent hub-learn-proposal is-created' },
      band,
      h('div', { class: 'hub-learn-proposal__body' }, ...renderTargetSummary(draft)),
      h(
        'div',
        { class: 'hub-agent__done', role: 'status' },
        icon('bxs-check-circle'),
        h('span', {}, m.hub_learn_applied()),
        ...doneActions,
      ),
    );
  }

  const bodyHost = h('div', { class: 'hub-learn-proposal__body' });
  const editToggle = h('button', { type: 'button', class: 'cai-button' }, icon('bx-edit-alt'), m.hub_learn_edit());

  const renderBody = () => {
    if (!editing) {
      bodyHost.replaceChildren(...renderTargetSummary(draft));
      editToggle.replaceChildren(icon('bx-edit-alt'), m.hub_learn_edit());
      return;
    }
    editToggle.replaceChildren(icon('bx-x'), m.hub_learn_cancel_edit());
    const fields: HTMLElement[] = [];
    const titleInput = h('input', {
      type: 'text',
      class: 'cai-input',
      value: draft.title,
      'aria-label': m.hub_learn_kicker(),
      'data-learn-field': 'title',
    }) as HTMLInputElement;
    titleInput.addEventListener('input', () => {
      draft = { ...draft, title: titleInput.value };
      edited = true;
    });
    fields.push(titleInput);

    if (draft.kind === 'repo_rule') {
      const moduleInput = h('input', {
        type: 'text',
        class: 'cai-input',
        value: draft.modulePath,
        'aria-label': m.hub_learn_kind_repo_rule(),
        'data-learn-field': 'modulePath',
      }) as HTMLInputElement;
      moduleInput.addEventListener('input', () => {
        if (draft.kind === 'repo_rule') {
          draft = { ...draft, modulePath: moduleInput.value };
          edited = true;
        }
      });
      const ruleInput = h(
        'textarea',
        {
          class: 'cai-input',
          rows: '3',
          'aria-label': m.hub_learn_kind_repo_rule(),
          'data-learn-field': 'rule',
        },
        draft.rule,
      ) as HTMLTextAreaElement;
      ruleInput.value = draft.rule;
      ruleInput.addEventListener('input', () => {
        if (draft.kind === 'repo_rule') {
          draft = { ...draft, rule: ruleInput.value };
          edited = true;
        }
      });
      fields.push(moduleInput, ruleInput);
    } else if (draft.kind === 'decision') {
      const choiceInput = h(
        'textarea',
        {
          class: 'cai-input',
          rows: '3',
          'aria-label': m.hub_learn_kind_decision(),
          'data-learn-field': 'choice',
        },
        draft.choice,
      ) as HTMLTextAreaElement;
      choiceInput.value = draft.choice;
      choiceInput.addEventListener('input', () => {
        if (draft.kind === 'decision') {
          draft = { ...draft, choice: choiceInput.value };
          edited = true;
        }
      });
      fields.push(choiceInput);
    } else if (draft.kind === 'author_rule') {
      const ruleInput = h(
        'textarea',
        {
          class: 'cai-input',
          rows: '3',
          'aria-label': m.hub_learn_kind_author_rule(),
          'data-learn-field': 'rule',
        },
        draft.rule,
      ) as HTMLTextAreaElement;
      ruleInput.value = draft.rule;
      ruleInput.addEventListener('input', () => {
        if (draft.kind === 'author_rule') {
          draft = { ...draft, rule: ruleInput.value };
          edited = true;
        }
      });
      fields.push(ruleInput);
    } else if (draft.kind === 'skill') {
      const descInput = h('input', {
        type: 'text',
        class: 'cai-input',
        value: draft.description,
        'aria-label': m.hub_learn_kind_skill(),
        'data-learn-field': 'description',
      }) as HTMLInputElement;
      descInput.addEventListener('input', () => {
        if (draft.kind === 'skill') {
          draft = { ...draft, description: descInput.value };
          edited = true;
        }
      });
      const bodyInput = h(
        'textarea',
        {
          class: 'cai-input',
          rows: '6',
          'aria-label': m.hub_learn_kind_skill(),
          'data-learn-field': 'body',
        },
        draft.body,
      ) as HTMLTextAreaElement;
      bodyInput.value = draft.body;
      bodyInput.addEventListener('input', () => {
        if (draft.kind === 'skill') {
          draft = { ...draft, body: bodyInput.value };
          edited = true;
        }
      });
      fields.push(descInput, bodyInput);
    }
    bodyHost.replaceChildren(...fields);
  };

  renderBody();
  editToggle.addEventListener('click', () => {
    if (editing) {
      draft = structuredClone(proposal.target);
      edited = false;
      editing = false;
    } else {
      editing = true;
    }
    renderBody();
  });

  let scopeRow: HTMLElement | null = null;
  if (draft.kind === 'skill') {
    const scopeSelect = h(
      'select',
      { 'aria-label': m.hub_learn_scope_label(), 'data-learn-scope': '' },
      h('option', { value: 'project' }, m.hub_learn_scope_project()),
      h('option', { value: 'team' }, m.hub_learn_scope_team()),
    ) as HTMLSelectElement;
    scopeSelect.value = scope;
    scopeSelect.addEventListener('change', () => {
      scope = scopeSelect.value === 'team' ? 'team' : 'project';
    });
    scopeRow = h(
      'div',
      { class: 'hub-agent__section' },
      h('label', { class: 'hub-agent__label' }, m.hub_learn_scope_label()),
      scopeSelect,
    );
  }

  const fail = (error: unknown) => deps.toast(error instanceof Error ? error.message : String(error));
  const dismiss = h('button', { type: 'button', class: 'cai-button hub-agent__dismiss' }, m.hub_learn_dismiss());
  const apply = h(
    'button',
    { type: 'button', class: 'cai-button cai-button--dark hub-agent__create' },
    icon('bx-check'),
    applyLabel(draft.kind),
  );

  const setBusy = (busy: boolean) => {
    apply.disabled = busy;
    dismiss.disabled = busy;
    editToggle.disabled = busy;
    apply.replaceChildren(icon('bx-check'), busy ? m.hub_learn_saving() : applyLabel(draft.kind));
  };

  apply.addEventListener('click', async () => {
    setBusy(true);
    try {
      const approvalHash = edited ? await computeLearnApprovalHash(draft) : proposal.approvalHash;
      const payload: { approvalHash: string; target?: LearnTarget; scope?: 'project' | 'team' } = {
        approvalHash,
        ...(edited ? { target: draft } : {}),
        ...(draft.kind === 'skill' ? { scope } : {}),
      };
      const result = await deps.client.applyLearnProposal(message.id, payload);
      deps.onChange('message' in result ? result.message : (result as ChatMessage));
    } catch (error) {
      setBusy(false);
      fail(error);
    }
  });

  dismiss.addEventListener('click', async () => {
    setBusy(true);
    try {
      deps.onChange(await deps.client.dismissLearnProposal(message.id));
    } catch (error) {
      setBusy(false);
      fail(error);
    }
  });

  return h(
    'div',
    { class: 'hub-agent hub-learn-proposal' },
    band,
    bodyHost,
    scopeRow,
    h('div', { class: 'hub-agent__actions' }, dismiss, editToggle, apply),
  );
}
