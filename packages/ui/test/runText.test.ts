import { describe, expect, it } from 'vitest';
import { m } from '@orqestria/i18n';
import { blockParts, blockText, defaultRecoveryChoices } from '../app/runText';
import { engineStateText, waitingText } from '../app/hub/noteFormatters';
import type { BlockDetail } from '../src/client/api';

it('explains a manual pause separately from an exhausted quota', () => {
  expect(engineStateText('paused')).toBe('paused by you');
  expect(blockText('', { code: 'no_engine', agent: 'Reviewer', engines: [{ provider: 'codex', state: 'paused' }] })).toContain('paused by you');
});

it('explains a failed check and a manually paused alternative without promising to resume the paused provider', () => {
  const providers = [{ provider: 'codex', hold: null, until: null, checkFailed: true as const }, { provider: 'claude-code', hold: null, until: null, paused: true as const }];
  const text = waitingText({ waitUntil: null, waitProviders: providers });
  expect(text).toContain(m.task_block_provider_check_waiting({ provider: 'Codex CLI' }));
  expect(text).toContain(m.task_block_provider_paused({ provider: 'Claude Code' }));
});

describe('typed verification blockers', () => {
  it('keeps a roadmap verification failure distinct from a missing test command', () => {
    const detail = { code: 'verification_failed', check: 'roadmap', outcome: 'failed', reason: 'The source does not support the recorded outcome', artifactId: 'evidence-1' } as const;
    expect(blockText('Legacy reason', detail)).toBe(m.execution_policy_verification_unavailable({ reason: detail.reason }));
    expect(defaultRecoveryChoices(detail)[0]?.label).toBe(m.task_recovery_choice_fix_checks());
  });
});

describe('a block the machine has to fix, not the task', () => {
  const noCli: BlockDetail = { code: 'no_engine', agent: 'Leo', engines: [{ provider: 'claude-code', state: 'not_installed' }, { provider: 'codex', state: 'not_installed' }] };

  it('offers no way that changes the task, only going on as it is', () => {
    for (const detail of [noCli, { code: 'licence' } satisfies BlockDetail]) {
      const choices = defaultRecoveryChoices(detail);
      expect(choices.map((c) => c.label)).toEqual([m.task_recovery_choice_retry_step()]);
      expect(choices[0]!.instruction).toBe('');
    }
  });

  it('says what going on from a token limit allows', () => {
    const task = defaultRecoveryChoices({ code: 'token_budget_used', scope: 'task', used: 30.2, max: 30 });
    expect(task).toEqual([{ label: m.task_recovery_choice_more_tokens({ max: 30 }), hint: m.task_recovery_choice_more_tokens_hint(), instruction: '' }]);
    expect(task[0]!.label).toContain('30');
    // The project's own limit is raised on the Board or waited out: no click grants it more.
    expect(defaultRecoveryChoices({ code: 'token_budget_used', scope: 'project', used: 60, max: 60 })[0]!.label).toBe(m.task_recovery_choice_retry_step());
  });

  it('says where to set up a CLI and that the work goes on by itself', () => {
    expect(blockParts('', noCli).summary).toBe(m.task_block_summary_no_engine());
  });
});

it('renders a missing completion observation in the page language', () => {
  expect(blockText('Stored runtime text', { code: 'completion_verification_missing', title: 'Export' }))
    .toBe(m.srv_chat_completion_evidence({ title: 'Export' }));
});

it('says which providers could not run the work when it waits for another one', () => {
  const text = blockText('', { code: 'waiting_providers', agent: 'Bram', providers: [{ provider: 'codex', hold: 'quota', until: null }],
    refused: [{ provider: 'claude-code', state: 'model_unsupported' }, { provider: 'antigravity', state: 'model_unsupported' }] });
  expect(text).not.toContain(m.task_block_waiting_providers({ providers: '' }).trim());
  expect(text).toContain('Claude Code: model not available');
  expect(text).toContain('Antigravity: model not available');
});

it('shows the host replay hold without suggesting an ineffective retry', () => {
  const detail = { code: 'verification_replay_blocked' } as const;
  expect(blockText('Stored text', detail)).toBe(m.execution_policy_verification_repeat_effect());
  expect(defaultRecoveryChoices(detail)).toEqual([]);
});
