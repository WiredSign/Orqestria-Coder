import { describe, expect, it, vi } from 'vitest';
import { renderWorkflowProposal } from '../app/hubWorkflowProposal';
import type { ChatMessage, OrqestriaClient, WorkflowProposal } from '../src/client/api';

const proposal = (over: Partial<WorkflowProposal> = {}): WorkflowProposal => ({
  kind: 'workflow',
  key: null,
  workflow: { name: 'Fast Hotfix', description: 'Use for urgent production fixes.', defaultFor: [], budget: 25, steps: [] },
  savedKey: null,
  dismissed: false,
  ...over,
});

const message = (workflowProposal: WorkflowProposal): ChatMessage => ({
  id: 'm1', conversationId: 'c1', role: 'assistant', author: 'Cortex', agentId: null, content: 'I prepared a workflow.', status: 'done', error: null,
  provider: 'claude-code', model: null, skillId: null, proposals: [], workflowProposal, invitedBy: null, effort: null, createdAt: '', completedAt: '',
}) as ChatMessage;

const deps = () => ({ client: {} as OrqestriaClient, onChange: vi.fn(), openWorkflow: vi.fn(), toast: vi.fn() });

describe('workflow proposal card in the Agent Hub', () => {
  it('names the workflow a person dismissed', () => {
    const card = renderWorkflowProposal(message(proposal({ dismissed: true })), deps());
    expect(card.getAttribute('role')).toBe('status');
    expect(card.textContent).toBe('Proposed workflow dismissed: Fast Hotfix');
  });
});
