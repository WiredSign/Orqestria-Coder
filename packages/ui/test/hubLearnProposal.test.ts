import { describe, expect, it, vi } from 'vitest';
import { canonicalLearnTarget, computeLearnApprovalHash, renderLearnProposal } from '../app/hubLearnProposal';
import type { ChatMessage, LearnProposal, LearnTarget, OrqestriaClient } from '../src/client/api';

const repoRuleTarget = (over: Partial<Extract<LearnTarget, { kind: 'repo_rule' }>> = {}): Extract<LearnTarget, { kind: 'repo_rule' }> => ({
  kind: 'repo_rule',
  title: 'VAT ledger rounding convention',
  why: 'Hungarian NAV XML export rejects line items rounded with float arithmetic.',
  modulePath: 'ledger/vat',
  rule: 'Compute VAT per line item in integer fillér/cents using half-up rounding before summing.',
  files: ['ledger/vat/reconciliation.ts'],
  ...over,
});

const skillTarget = (over: Partial<Extract<LearnTarget, { kind: 'skill' }>> = {}): Extract<LearnTarget, { kind: 'skill' }> => ({
  kind: 'skill',
  title: 'NAV Online Invoice v3.0 reconciliation',
  why: 'Multi-currency VAT rounding requires matching exchange-rate conversion order.',
  name: 'nav-vat-reconciliation',
  description: 'Reconcile multi-currency VAT totals for NAV Online Invoice v3.0 XML payloads.',
  body: '## Steps\n1. Convert net amount using MNB daily rate.\n2. Round VAT in HUF integer units.',
  ...over,
});

const makeProposal = async (target: LearnTarget, over: Partial<LearnProposal> = {}): Promise<LearnProposal> => ({
  kind: 'learn',
  target,
  approvalHash: await computeLearnApprovalHash(target),
  applied: false,
  dismissed: false,
  ...over,
});

const makeMessage = (learnProposal: LearnProposal): ChatMessage =>
  ({
    id: 'msg-learn-1',
    conversationId: 'conv-1',
    role: 'assistant',
    author: 'Esztella',
    agentId: 'agent-1',
    content: 'I prepared an institutional memory card for this VAT rule.',
    status: 'done',
    error: null,
    provider: 'codex',
    model: null,
    skillId: null,
    proposals: [],
    learnProposal,
    invitedBy: null,
    effort: null,
    createdAt: '',
    completedAt: '',
  }) as ChatMessage;

const makeDeps = (client: Partial<OrqestriaClient> = {}) => ({
  client: client as OrqestriaClient,
  onChange: vi.fn(),
  openSkill: vi.fn(),
  toast: vi.fn(),
});

describe('institutional learning proposal card in the Agent Hub', () => {
  it('renders repo_rule details, allows inline editing with canonical SHA-256 approvalHash, and applies via client', async () => {
    const initial = repoRuleTarget({ replaceRuleId: 'RR-OLD1' });
    const appliedMsg = makeMessage(await makeProposal(initial, { applied: true, savedDocumentId: 'doc-repo-1' }));
    const client = {
      applyLearnProposal: vi.fn(async () => ({ message: appliedMsg, documentId: 'doc-repo-1', skillId: null })),
      dismissLearnProposal: vi.fn(),
    };
    const deps = makeDeps(client);
    const card = renderLearnProposal(makeMessage(await makeProposal(initial)), deps);

    expect(card.textContent).toContain('Remember for this project');
    expect(card.textContent).toContain('Project rule');
    expect(card.textContent).toContain('Updates existing');
    expect(card.textContent).toContain('ledger/vat');
    expect(card.textContent).toContain('Compute VAT per line item');

    // Open inline editor and refine modulePath + rule before saving
    const editBtn = [...card.querySelectorAll('button')].find((b) => b.textContent?.includes('Edit'))!;
    expect(editBtn).toBeTruthy();
    editBtn.click();

    const moduleInput = card.querySelector<HTMLInputElement>('[data-learn-field="modulePath"]')!;
    const ruleInput = card.querySelector<HTMLTextAreaElement>('[data-learn-field="rule"]')!;
    moduleInput.value = 'ledger/vat/nav';
    moduleInput.dispatchEvent(new Event('input'));
    ruleInput.value = 'Compute VAT in integer HUF units with half-up rounding and include MNB rate metadata.';
    ruleInput.dispatchEvent(new Event('input'));

    const applyBtn = card.querySelector<HTMLButtonElement>('.hub-agent__create')!;
    applyBtn.click();

    await vi.waitFor(() => expect(deps.onChange).toHaveBeenCalledWith(appliedMsg));
    expect(client.applyLearnProposal).toHaveBeenCalledTimes(1);
    const [calledMessageId, payload] = client.applyLearnProposal.mock.calls[0]! as unknown as [
      string,
      { approvalHash: string; target?: LearnTarget; scope?: 'project' | 'team' },
    ];
    expect(calledMessageId).toBe('msg-learn-1');
    expect(payload.target).toMatchObject({
      kind: 'repo_rule',
      modulePath: 'ledger/vat/nav',
      rule: 'Compute VAT in integer HUF units with half-up rounding and include MNB rate metadata.',
      replaceRuleId: 'RR-OLD1',
    });
    expect(Object.keys(canonicalLearnTarget(payload.target!))).toEqual([
      'kind',
      'title',
      'why',
      'modulePath',
      'rule',
      'files',
      'replaceRuleId',
    ]);
    expect(payload.approvalHash).toHaveLength(64);
    expect(payload.approvalHash).toBe(await computeLearnApprovalHash(payload.target!));
  });

  it('offers project vs all-projects scope selector for skill targets and renders open links once applied', async () => {
    const target = skillTarget();
    const appliedSkillMsg = makeMessage(await makeProposal(target, { applied: true, savedSkillId: 'skill-nav-1' }));
    const client = {
      applyLearnProposal: vi.fn(async () => ({ message: appliedSkillMsg, documentId: null, skillId: 'skill-nav-1' })),
    };
    const deps = makeDeps(client);
    const card = renderLearnProposal(makeMessage(await makeProposal(target)), deps);

    expect(card.textContent).toContain('Learned skill');
    const scopeSelect = card.querySelector<HTMLSelectElement>('[data-learn-scope]')!;
    expect(scopeSelect).toBeTruthy();
    expect(scopeSelect.value).toBe('project');
    scopeSelect.value = 'team';
    scopeSelect.dispatchEvent(new Event('change'));

    card.querySelector<HTMLButtonElement>('.hub-agent__create')!.click();
    await vi.waitFor(() => expect(deps.onChange).toHaveBeenCalledWith(appliedSkillMsg));
    expect(client.applyLearnProposal).toHaveBeenCalledWith('msg-learn-1', {
      approvalHash: await computeLearnApprovalHash(target),
      scope: 'team',
    });

    // Render applied state for skill -> shows Open skill action
    const doneSkillCard = renderLearnProposal(appliedSkillMsg, deps);
    expect(doneSkillCard.textContent).toContain('Saved');
    const openSkillBtn = doneSkillCard.querySelector<HTMLButtonElement>('[data-open-skill]')!;
    expect(openSkillBtn).toBeTruthy();
    openSkillBtn.click();
    expect(deps.openSkill).toHaveBeenCalledWith('skill-nav-1');

    // Render applied state for document -> shows Open in Knowledge Base link
    const doneDocCard = renderLearnProposal(
      makeMessage(await makeProposal(repoRuleTarget(), { applied: true, savedDocumentId: 'doc-vat-99' })),
      deps,
    );
    const docLink = doneDocCard.querySelector<HTMLAnchorElement>('a[href*="doc-vat-99"]');
    expect(docLink).toBeTruthy();
  });

  it('dismisses the proposal cleanly', async () => {
    const dismissedMsg = makeMessage(await makeProposal(repoRuleTarget(), { dismissed: true }));
    const client = { dismissLearnProposal: vi.fn(async () => dismissedMsg) };
    const deps = makeDeps(client);
    const card = renderLearnProposal(makeMessage(await makeProposal(repoRuleTarget())), deps);
    card.querySelector<HTMLButtonElement>('.hub-agent__dismiss')!.click();
    await vi.waitFor(() => expect(deps.onChange).toHaveBeenCalledWith(dismissedMsg));
    expect(client.dismissLearnProposal).toHaveBeenCalledWith('msg-learn-1');

    const renderedDismissed = renderLearnProposal(dismissedMsg, deps);
    expect(renderedDismissed.getAttribute('role')).toBe('status');
    expect(renderedDismissed.textContent).toContain('Dismissed');
  });
});
