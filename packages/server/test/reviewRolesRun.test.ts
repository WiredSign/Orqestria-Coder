import { afterEach, describe, expect, it } from 'vitest';
import type { ScriptFn } from '../src/execution/backend.ts';
import { Orchestrator } from '../src/orchestrator.ts';
import type { Runtime } from '../src/runtime.ts';
import { approve, item, run, setup, team } from './evidenceHelpers.ts';
import { cleanup } from './helpers.ts';

const open: Array<{ rt: Runtime; dir: string }> = [];
afterEach(() => { for (const { rt, dir } of open.splice(0)) { rt.close(); cleanup(dir); } });

const CHECKS = [[{ kind: 'review' as const, role: 'Nova', confirm: 'Records stay private' }, { kind: 'review' as const, role: 'Accounting', confirm: 'Totals balance' }]];

async function reviewed(reviewerCount: number) {
  const prompts = new Map<string, string>();
  const script: ScriptFn = async (req) => {
    if (req.role === 'reviewer') prompts.set(req.agent.name, req.prompt);
    return team(approve([1]))(req);
  };
  const made = await setup(script);
  open.push(made);
  const { rt, project } = made;
  const work = item(rt, project.id, [{ type: 'implementation', reviewerCount }, { type: 'testing' }], ['The ledger is right']);
  rt.workItems.update(work.id, { acceptanceChecks: CHECKS }, 'u');
  const done = await run(rt, work.id);
  return { done, prompts, evidence: rt.workItems.get(work.id).evidence.filter((e) => e.kind === 'review') };
}

describe('expert checks of one criterion in a run', () => {
  it('gives each reviewer its own expert check, and both reviews together prove the criterion', async () => {
    const { done, prompts, evidence } = await reviewed(2);
    expect(done.state).toBe('completed');
    expect(Object.fromEntries(evidence.map((e) => [e.by, e.roles]))).toEqual({ Nova: ['Nova'], [[...prompts.keys()].find((name) => name !== 'Nova')!]: ['Accounting'] });
    const block = (name: string) => prompts.get(name)!.slice(prompts.get(name)!.indexOf('YOUR EXPERT CHECKS')).slice(0, 400);
    expect(block('Nova')).toContain('Records stay private');
    expect(block('Nova')).not.toContain('Totals balance');
  });

  it('tells the only reviewer to do both checks, so a small team does not stall', async () => {
    const { done, prompts, evidence } = await reviewed(1);
    expect(done.state).toBe('completed');
    expect(evidence.at(-1)!.roles!.toSorted()).toEqual(['Accounting', 'Nova']);
    expect([...prompts.values()][0]).toContain('YOUR EXPERT CHECKS');
  });

  it('seats as many Dynamic reviewers as a criterion names roles, unless the reviewers are named', () => {
    const seats = (extra: object) => Orchestrator.prototype.dynamicReviewSeats.call(null as never, { step: {} } as never,
      { template: 'dynamic', type: 'task', allocationMode: 'auto', manualReviewerIds: [], runPolicy: {}, acceptanceChecks: CHECKS, ...extra } as never).count;
    expect(seats({})).toBe(2);
    expect(seats({ acceptanceChecks: [[{ kind: 'test' }]] })).toBe(1);
    expect(seats({ allocationMode: 'manual', manualReviewerIds: ['a'] })).toBe(1);
  });
});
