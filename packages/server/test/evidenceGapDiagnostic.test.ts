import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Orchestrator, type Run } from '../src/orchestrator.ts';
import { backToCode } from '../src/orchestrator/checks.ts';
import type { WorkItem } from '../src/workItems.ts';
import type { AcceptanceCheck, Evidence } from '../src/workflow/evidence.ts';

vi.mock('../src/orchestrator/checks.ts', async (original) => ({ ...await original<typeof import('../src/orchestrator/checks.ts')>(), backToCode: vi.fn() }));
beforeEach(() => { vi.mocked(backToCode).mockReset(); });

const proof = (kind: Evidence['kind']): Evidence => ({ kind, criterion: 0, runId: 'current', ref: 'observed', by: 'checker', at: '2026-11-24T00:00:00.000Z' });

describe('the missing-evidence recovery diagnostic', () => {
  it.each([
    { acceptance: 'The customer can return to the saved journey', checks: [{ kind: 'test' }, { kind: 'review' }, { kind: 'preview', confirm: 'Observe the returning customer' }],
      available: ['test', 'review'], missing: [{ kind: 'preview', confirm: 'Observe the returning customer' }] },
    { acceptance: 'Access revocation has independent assurance', checks: [{ kind: 'review', role: 'Security engineer' }, { kind: 'audit', confirm: 'Trace the recorded access decision' }],
      available: ['test', 'preview'], missing: [{ kind: 'review', role: 'Security engineer' }, { kind: 'audit', confirm: 'Trace the recorded access decision' }] },
  ] satisfies Array<{ acceptance: string; checks: AcceptanceCheck[]; available: Evidence['kind'][]; missing: AcceptanceCheck[] }>)('preserves the exact unmet obligation: $acceptance', ({ acceptance, checks, available, missing }) => {
    const item = { id: 'item', template: 'dynamic', type: 'task', allocationMode: 'auto', manualReviewerIds: [],
      acceptance: [acceptance], acceptanceChecks: [checks], evidence: available.map(proof) } as unknown as WorkItem;
    // Exercise the actual completion gate without starting a runtime, model, Git operation or database.
    const gate = Object.assign(Object.create(Orchestrator.prototype), {
      d: { workItems: { get: () => item } }, unavailableProof: () => [], emit: vi.fn(),
    }) as { proveOrSendBack(run: Run): boolean };
    expect(gate.proveOrSendBack({ id: 'current', workItemId: item.id, phases: ['dynamic', 'preview'] } as Run)).toBe(false);
    expect(backToCode).toHaveBeenCalledOnce();
    const finding = vi.mocked(backToCode).mock.calls[0]![3].finding as { evidence: string; fix: string };
    expect(finding.evidence).toContain(JSON.stringify([{ criterion: 0, missing }]));
    expect(finding.fix).not.toContain('Add automated tests that cover them');
  });
});
