import { describe, expect, it } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { scopedExecutionPolicyBlock } from '../src/executionPolicy.ts';
import type { Project } from '../src/projects.ts';
import type { WorkItem } from '../src/workItems.ts';
import { buildLeadPrompt, buildReviewerPrompt } from '../src/workflow/prompts.ts';
import { resolveStep } from '../src/workflow/steps.ts';

const agent = { id: 'a1', name: 'Nova', role: 'Developer', persona: {}, avatarUrl: null, provider: 'codex', preferredModel: null, fallbackModels: [], fallbackEngines: [], preferredEffort: null, active: true, system: null, createdAt: '', updatedAt: '' } as unknown as Agent;
const item = { type: 'bug', title: 'Nightly backup skips the archive table', description: '', acceptance: ['The backup contains every archive row'], priority: 'high', source: 'user' } as unknown as WorkItem;
const project = { name: 'Archive' } as Project;
const files = { paths: ['backup.sh'], total: 1 };
const judgedOnPolicy = 'What can be removed while still meeting every requirement?';

describe('A lean policy: each obligation once', () => {
  // 2026-11-23: the policy block was 5,630 characters and a Dynamic lead prompt 11,282, with the policy repeated as its rubric.
  // 2026-12-09: 4,487 before three obligations came in (requested synthetic data, the person's own decisions and
  // proposed staffing, a reporter only from its contract); said briefly they bring it to 5,441 and the lead to 9,321.
  it('keeps the shared policy and a writing lead prompt short', () => {
    expect(scopedExecutionPolicyBlock({ phaseId: 'dynamic', assignedServers: ['context7'] }).length).toBeLessThan(5500);
    const lead = buildLeadPrompt({ agent, project, item, phase: resolveStep('dynamic'), attempt: 1, context: [], findings: [], humanNotes: [], files });
    expect(lead.length).toBeLessThan(9500);
  });

  it('does not repeat the shared policy to a lead as its rubric, while a reviewer still judges by it', () => {
    const lead = buildLeadPrompt({ agent, project, item, phase: resolveStep('dynamic'), attempt: 1, context: [], findings: [], humanNotes: [], files });
    expect(lead).toContain('Shared execution policy');
    expect(lead).not.toContain(judgedOnPolicy);
    const reviewer = buildReviewerPrompt({ agent, item, phase: resolveStep('implementation'), artifact: { kind: 'diff', content: 'diff --git a/backup.sh b/backup.sh', hash: 'abcdef1234567890' }, attempt: 1, context: [], files } as never);
    expect(reviewer).toContain(judgedOnPolicy);
  });

  // A known-limit shortcut is marked where it lives, and a reviewer weighs scale against the project's own load:
  // without both, a reviewer raises the same "will not scale" objection on every round of a one-person script.
  it('has a lead mark a deliberate shortcut and a reviewer judge scale against the project load', () => {
    const lead = buildLeadPrompt({ agent, project, item, phase: resolveStep('dynamic'), attempt: 1, context: [], findings: [], humanNotes: [], files });
    expect(lead).toContain('shortcut: <its limit>, <when to upgrade>');
    const reviewer = buildReviewerPrompt({ agent, item, phase: resolveStep('implementation'), artifact: { kind: 'diff', content: 'diff --git a/backup.sh b/backup.sh', hash: 'abcdef1234567890' }, attempt: 1, context: [], files } as never);
    expect(reviewer).toContain('name the load you assumed');
    expect(reviewer).toContain('is a decision, not a finding');
  });

  it('keeps every library obligation for a library decision in any language', () => {
    const policy = scopedExecutionPolicyBlock({ phaseId: 'planning' });
    for (const obligation of ['Every library or API decision', 'Context7', 'official documentation and release notes', 'installed or targeted version', 'source URLs, versions and the date checked', 'provisional'])
      expect(policy).toContain(obligation);
  });
});
