import { describe, expect, it } from 'vitest';
import { canonicalJson, checkApproval, planExpiry, planHash, ruleCovers, ruleRefusal } from '../../src/publish/approvals.ts';
import type {
  CostLine,
  DeploymentApproval,
  DeploymentPlan,
  DeploymentRule,
  DeploymentTarget,
  PlanNotice,
  PlannedStep,
  StepEffect,
} from '../../src/publish/types.ts';

const AT = '2026-10-21T10:00:00.000Z';
const NOW = new Date('2026-10-21T10:30:00.000Z');
const SHA = 'a'.repeat(40);

type PlanInput = Parameters<typeof planHash>[0];
type TargetKey = Parameters<typeof planHash>[1];

function step(key: string, effect: StepEffect = 'none'): PlannedStep {
  return { key, kind: 'build', effect, retry: 'safe', abortable: true, input: { command: ['npm', 'run', key] } };
}

function aTarget(over: Partial<DeploymentTarget> = {}): DeploymentTarget {
  return {
    id: 'target-1', projectId: 'project-1', environment: 'live', component: 'web', provider: 'vercel', state: 'ready',
    accountRef: { teamId: 'team_1', teamName: 'Acme' }, remoteResourceId: 'prj_1', region: 'fra1', configuration: {},
    secretRefs: {}, capabilitySnapshot: {},
    wizard: { version: 1, answers: {}, history: [], current: null }, analysisId: null, createdAt: AT, updatedAt: AT,
    ...over,
  };
}

function aPlan(over: Partial<DeploymentPlan> = {}): DeploymentPlan {
  return {
    id: 'plan-1',
    targetId: 'target-1',
    kind: 'publish',
    sourceRevision: { sha: SHA, subject: 'Ship it', date: AT, treeHash: 'b'.repeat(40) },
    artifactHash: 'b'.repeat(40),
    planHash: 'placeholder',
    state: 'awaiting_approval',
    expiresAt: '2026-10-22T10:00:00.000Z',
    createdAt: AT,
    steps: [step('build'), step('release', 'remote')],
    resourceDiff: [{ action: 'change', item: 'deployment', name: 'web', paid: false }],
    dnsDiff: [],
    cost: [{ kind: 'fixed', item: 'Pro plan', amount: 20, currency: 'USD', period: 'month', source: 'vercel.com/pricing', fetchedAt: AT }],
    quoteRefs: [],
    migrationPlan: null,
    rollbackPlan: { capability: 'code', previousReleaseId: null },
    downtime: 'none',
    warnings: [],
    blockers: [],
    ...over,
  };
}

/** The fields planHash reads from a plan: everything but the plan's own bookkeeping. */
function hashInput(plan: DeploymentPlan): PlanInput {
  const { id: _id, planHash: _hash, state: _state, expiresAt: _expiresAt, createdAt: _createdAt, ...rest } = plan;
  return rest;
}

function hashOf(plan: DeploymentPlan, target: DeploymentTarget = aTarget()): string {
  return planHash(hashInput(plan), target);
}

function aRule(over: Partial<DeploymentRule> = {}): DeploymentRule {
  return {
    id: 'rule-1', projectId: 'project-1', targetId: 'target-1', environment: 'live', allowed: ['new_release'],
    costLimit: { amount: 10, currency: 'USD', period: 'month' }, requireTestFirst: false, createdBy: 'gabor',
    expiresAt: null, revokedAt: null,
    ...over,
  };
}

interface Covers { rule?: DeploymentRule; plan?: DeploymentPlan; isFirstLiveRun?: boolean; succeededOnTest?: (sha: string) => boolean; costDelta?: CostLine[]; seenWarnings?: PlanNotice[]; now?: Date }
function covers(over: Covers = {}): boolean {
  return ruleCovers({
    rule: aRule(), plan: aPlan(), isFirstLiveRun: false, succeededOnTest: () => true, costDelta: [], seenWarnings: [], now: NOW,
    ...over,
  });
}

function fixed(amount: number, over: Partial<Extract<CostLine, { kind: 'fixed' }>> = {}): CostLine {
  return { kind: 'fixed', item: 'Extra seat', amount, currency: 'USD', period: 'month', source: 'vercel.com/pricing', fetchedAt: AT, ...over };
}

/** The same value with every object's keys written in the opposite order. */
function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reverseKeys(v)]));
  }
  return value;
}

describe('canonicalJson', () => {
  it('sorts keys at every depth, writes no whitespace and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: true, y: null }], c: 'x' }, gone: undefined }))
      .toBe('{"a":{"c":"x","d":[3,{"y":null,"z":true}]},"b":1}');
  });

  it('keeps the order of an array and writes an undefined element as null', () => {
    expect(canonicalJson([2, undefined, 1])).toBe('[2,null,1]');
  });
});

describe('planHash', () => {
  it('the hash changes with the account, the commit, a resource, the region or a price', () => {
    const plan = aPlan();
    const target = aTarget();
    const base = hashOf(plan, target);
    expect(base).toMatch(/^[0-9a-f]{64}$/);

    const changed: Record<string, string> = {
      account: hashOf(plan, aTarget({ accountRef: { teamId: 'team_2', teamName: 'Acme' } })),
      remoteResource: hashOf(plan, aTarget({ remoteResourceId: 'prj_2' })),
      region: hashOf(plan, aTarget({ region: 'iad1' })),
      commit: hashOf(aPlan({ sourceRevision: { ...plan.sourceRevision, sha: 'c'.repeat(40) } }), target),
      resource: hashOf(aPlan({ resourceDiff: [{ action: 'create', item: 'project', name: 'web', paid: false }] }), target),
      price: hashOf(aPlan({ cost: [fixed(21, { item: 'Pro plan' })] }), target),
    };
    for (const [what, hash] of Object.entries(changed)) expect(hash, what).not.toBe(base);
    expect(new Set([base, ...Object.values(changed)]).size).toBe(7);
  });

  it('is the same for the same plan with its keys in another order', () => {
    const plan = aPlan();
    const target = aTarget();
    expect(planHash(reverseKeys(hashInput(plan)) as PlanInput, reverseKeys(target) as TargetKey)).toBe(hashOf(plan, target));
  });

  it('does not depend on the plan identity, state, expiry, creation time or stored hash', () => {
    const base = hashOf(aPlan());
    const bookkeeping = aPlan({ id: 'plan-2', planHash: 'other', state: 'approved', expiresAt: '2030-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' });
    expect(hashOf(bookkeeping)).toBe(base);
    // a whole DeploymentPlan handed in instead of the stripped input gives the same hash
    expect(planHash(bookkeeping, aTarget())).toBe(base);
  });

  it('ignores the target fields that are not part of the hash', () => {
    expect(hashOf(aPlan(), aTarget({ state: 'archived', updatedAt: '2030-01-01T00:00:00.000Z' }))).toBe(hashOf(aPlan()));
  });
});

describe('planExpiry', () => {
  it('is 24 hours after creation when there are no quotes', () => {
    const createdAt = new Date('2026-10-21T10:00:00.000Z');
    expect(planExpiry(createdAt, []).toISOString()).toBe('2026-10-22T10:00:00.000Z');
  });

  it('takes the earliest quote', () => {
    const createdAt = new Date('2026-10-21T10:00:00.000Z');
    const quotes = [new Date('2026-10-21T10:10:00.000Z'), new Date('2026-10-21T12:00:00.000Z')];
    expect(planExpiry(createdAt, quotes).toISOString()).toBe('2026-10-21T10:10:00.000Z');
  });

  it('does not outlive 24 hours when every quote lasts longer', () => {
    const createdAt = new Date('2026-10-21T10:00:00.000Z');
    expect(planExpiry(createdAt, [new Date('2026-10-30T00:00:00.000Z')]).toISOString()).toBe('2026-10-22T10:00:00.000Z');
  });
});

describe('checkApproval', () => {
  function anApproval(plan: DeploymentPlan, over: Partial<DeploymentApproval> = {}): DeploymentApproval {
    return {
      id: 'approval-1', planId: plan.id, planHash: plan.planHash, actor: 'gabor', scope: 'plan', ruleId: null,
      approvedAt: AT, expiresAt: plan.expiresAt, ...over,
    };
  }
  const target = aTarget();
  function readyPlan(over: Partial<DeploymentPlan> = {}): DeploymentPlan {
    const plan = aPlan(over);
    return { ...plan, planHash: hashOf(plan, target) };
  }

  it('accepts an approval of the current hash, before the plan and the approval expire', () => {
    const plan = readyPlan();
    expect(checkApproval({ plan, target, approval: anApproval(plan), now: NOW, recomputedHash: plan.planHash })).toEqual({ ok: true });
  });

  it('refuses a plan without an approval with not_approved', () => {
    const plan = readyPlan();
    expect(checkApproval({ plan, target, approval: null, now: NOW, recomputedHash: plan.planHash })).toEqual({ ok: false, reason: 'not_approved' });
  });

  it('an approval for another hash is refused with plan_changed', () => {
    const plan = readyPlan();
    const approval = anApproval(plan, { planHash: 'f'.repeat(64) });
    expect(checkApproval({ plan, target, approval, now: NOW, recomputedHash: plan.planHash })).toEqual({ ok: false, reason: 'plan_changed' });
  });

  it('a plan that no longer hashes to what was approved is refused with plan_changed', () => {
    const plan = readyPlan();
    const changedAfterwards = hashOf(aPlan({ sourceRevision: { ...plan.sourceRevision, sha: 'c'.repeat(40) } }), target);
    expect(checkApproval({ plan, target, approval: anApproval(plan), now: NOW, recomputedHash: changedAfterwards }))
      .toEqual({ ok: false, reason: 'plan_changed' });
  });

  it('an approval of another plan is refused with not_approved', () => {
    const plan = readyPlan();
    const approval = anApproval(plan, { planId: 'plan-2' });
    expect(checkApproval({ plan, target, approval, now: NOW, recomputedHash: plan.planHash })).toEqual({ ok: false, reason: 'not_approved' });
  });

  it('a plan of another target is refused with plan_changed', () => {
    const plan = readyPlan();
    const other = aTarget({ id: 'target-2' });
    expect(checkApproval({ plan, target: other, approval: anApproval(plan), now: NOW, recomputedHash: plan.planHash }))
      .toEqual({ ok: false, reason: 'plan_changed' });
  });

  it('an expired plan is refused with plan_expired', () => {
    const plan = readyPlan();
    const now = new Date(Date.parse(plan.expiresAt) + 1000);
    const approval = anApproval(plan, { expiresAt: '2030-01-01T00:00:00.000Z' });
    expect(checkApproval({ plan, target, approval, now, recomputedHash: plan.planHash })).toEqual({ ok: false, reason: 'plan_expired' });
  });

  it('a plan is expired at its expiry instant', () => {
    const plan = readyPlan();
    const now = new Date(plan.expiresAt);
    expect(checkApproval({ plan, target, approval: anApproval(plan), now, recomputedHash: plan.planHash })).toEqual({ ok: false, reason: 'plan_expired' });
  });

  it('an expired approval is refused with plan_expired', () => {
    const plan = readyPlan();
    const approval = anApproval(plan, { expiresAt: '2026-10-21T10:15:00.000Z' });
    expect(checkApproval({ plan, target, approval, now: NOW, recomputedHash: plan.planHash })).toEqual({ ok: false, reason: 'plan_expired' });
  });

  it('a date that cannot be read counts as expired', () => {
    const plan = readyPlan({ expiresAt: 'soon' });
    expect(checkApproval({ plan, target, approval: anApproval(plan), now: NOW, recomputedHash: plan.planHash })).toEqual({ ok: false, reason: 'plan_expired' });
  });
});

describe('ruleCovers', () => {
  it('covers a plain new release', () => {
    expect(covers()).toBe(true);
  });

  it('a rule never covers the first Live run', () => {
    expect(covers({ isFirstLiveRun: true })).toBe(false);
  });

  it('a rule never covers a dns, paid or destructive step', () => {
    for (const effect of ['dns', 'paid', 'destructive'] as const) {
      const plan = aPlan({ steps: [step('build'), step('act', effect), step('release', 'remote')] });
      expect(covers({ plan }), effect).toBe(false);
    }
    // the effects a new release does have stay covered
    expect(covers({ plan: aPlan({ steps: [step('build'), step('upload', 'remote'), step('release', 'none')] }) })).toBe(true);
  });

  it('a rule covers only a publish plan', () => {
    for (const kind of ['rollback', 'bootstrap', 'dns', 'settings'] as const) {
      expect(covers({ plan: aPlan({ kind }) }), kind).toBe(false);
    }
  });

  it('a rule does not cover a plan that adds a paid resource', () => {
    const plan = aPlan({ resourceDiff: [{ action: 'change', item: 'deployment', name: 'web', paid: false }, { action: 'create', item: 'database', name: 'db', paid: true }] });
    expect(covers({ plan })).toBe(false);
  });

  it('a rule does not cover a plan with a DNS change or a destructive migration', () => {
    expect(covers({ plan: aPlan({ dnsDiff: [{ type: 'CNAME', name: 'www', value: 'cname.vercel-dns.com' }] }) })).toBe(false);
    expect(covers({ plan: aPlan({ migrationPlan: { command: ['php', 'artisan', 'migrate'], position: 'before_switch', class: 'destructive' } }) })).toBe(false);
    expect(covers({ plan: aPlan({ migrationPlan: { command: ['php', 'artisan', 'migrate'], position: 'before_switch', class: 'backward_compatible' } }) })).toBe(true);
  });

  it('a rule covers only its own target', () => {
    expect(covers({ plan: aPlan({ targetId: 'target-2' }) })).toBe(false);
  });

  it('a rule never covers a plan with a warning the person has not seen, such as a Vercel project that already exists (Ruling 104)', () => {
    for (const code of ['vercel_project_exists', 'provider_deploys_on_push', 'provider_link_unknown', 'runtime_unpinned', 'a_warning_from_the_future']) {
      expect(covers({ plan: aPlan({ warnings: [{ code }] }) }), code).toBe(false);
      expect(covers({ plan: aPlan({ warnings: [{ code: 'uncommitted_changes' }, { code, params: { name: 'shop' } }] }) }), code).toBe(false);
    }
  });

  it('a rule covers a plan whose only warning is about changes that are not committed: they are not published anyway', () => {
    expect(covers({ plan: aPlan({ warnings: [{ code: 'uncommitted_changes' }] }) })).toBe(true);
  });

  it('a rule covers a warning the last published plan of the target already carried, with the same details (Ruling 108)', () => {
    const seen = [{ code: 'runtime_unpinned' }, { code: 'provider_deploys_on_push', params: { provider: 'Vercel', branch: 'main' } }];
    expect(covers({ seenWarnings: seen, plan: aPlan({ warnings: [{ code: 'runtime_unpinned' }] }) })).toBe(true);
    expect(covers({ seenWarnings: seen, plan: aPlan({ warnings: [{ code: 'provider_deploys_on_push', params: { branch: 'main', provider: 'Vercel' } }, { code: 'uncommitted_changes' }] }) })).toBe(true);
    // The same warning about something else is new to the person.
    expect(covers({ seenWarnings: seen, plan: aPlan({ warnings: [{ code: 'provider_deploys_on_push', params: { provider: 'Vercel', branch: 'release' } }] }) })).toBe(false);
    expect(covers({ seenWarnings: [{ code: 'vercel_project_exists', params: { name: 'shop' } }], plan: aPlan({ warnings: [{ code: 'vercel_project_exists', params: { name: 'blog' } }] }) })).toBe(false);
    expect(covers({ seenWarnings: seen, plan: aPlan({ warnings: [{ code: 'runtime_unpinned' }, { code: 'no_lockfile' }] }) })).toBe(false);
  });

  describe('cost', () => {
    it('covers a cost up to the limit and refuses one above it', () => {
      expect(covers({ costDelta: [fixed(10)] })).toBe(true);
      expect(covers({ costDelta: [fixed(4), fixed(6)] })).toBe(true);
      expect(covers({ costDelta: [fixed(10.01)] })).toBe(false);
      expect(covers({ costDelta: [fixed(4), fixed(7)] })).toBe(false);
    });

    it('a rule treats an unknown cost as over the limit', () => {
      for (const costDelta of [
        [{ kind: 'unknown', item: 'Domain' }],
        [{ kind: 'usage_based', item: 'Bandwidth' }],
        [{ kind: 'billed_elsewhere', item: 'Vercel Pro' }],
        [fixed(1), { kind: 'unknown', item: 'Domain' }],
      ] as CostLine[][]) {
        expect(covers({ costDelta }), JSON.stringify(costDelta)).toBe(false);
      }
    });

    it('counts a yearly cost by the month, and a one-off cost in full', () => {
      expect(covers({ costDelta: [fixed(120, { period: 'year' })] })).toBe(true);
      expect(covers({ costDelta: [fixed(132, { period: 'year' })] })).toBe(false);
      expect(covers({ costDelta: [fixed(10, { period: 'once' })] })).toBe(true);
      expect(covers({ costDelta: [fixed(11, { period: 'once' })] })).toBe(false);
    });

    it('refuses a cost in another currency than the limit', () => {
      expect(covers({ costDelta: [fixed(1, { currency: 'EUR' })] })).toBe(false);
    });

    it('counts a cost that goes down against the cost that goes up', () => {
      expect(covers({ costDelta: [fixed(12), fixed(-3)] })).toBe(true);
    });

    it('refuses an amount that is not a number', () => {
      expect(covers({ costDelta: [fixed(Number.NaN)] })).toBe(false);
    });
  });

  describe('requireTestFirst', () => {
    it('needs the commit to have succeeded on Test', () => {
      const rule = aRule({ requireTestFirst: true });
      const asked: string[] = [];
      expect(covers({ rule, succeededOnTest: (sha) => { asked.push(sha); return false; } })).toBe(false);
      expect(asked).toEqual([SHA]);
      expect(covers({ rule, succeededOnTest: (sha) => sha === SHA })).toBe(true);
      expect(covers({ rule, succeededOnTest: (sha) => sha === 'c'.repeat(40) })).toBe(false);
    });

    it('does not ask about Test when the rule does not require it', () => {
      expect(covers({ rule: aRule({ requireTestFirst: false }), succeededOnTest: () => false })).toBe(true);
    });
  });

  describe('lifetime', () => {
    it('a revoked or expired rule covers nothing', () => {
      expect(covers({ rule: aRule({ revokedAt: '2026-10-21T09:00:00.000Z' }) })).toBe(false);
      expect(covers({ rule: aRule({ expiresAt: '2026-10-21T10:29:59.000Z' }) })).toBe(false);
      expect(covers({ rule: aRule({ expiresAt: NOW.toISOString() }) })).toBe(false);
    });

    it('covers while the rule has no expiry or has not reached it', () => {
      expect(covers({ rule: aRule({ expiresAt: null }) })).toBe(true);
      expect(covers({ rule: aRule({ expiresAt: '2026-10-21T10:30:01.000Z' }) })).toBe(true);
    });

    it('an expiry that cannot be read counts as expired', () => {
      expect(covers({ rule: aRule({ expiresAt: 'later' }) })).toBe(false);
    });
  });
});

describe('ruleRefusal', () => {
  const refusal = (over: Covers = {}) => ruleRefusal({
    rule: aRule(), plan: aPlan(), isFirstLiveRun: false, succeededOnTest: () => true, costDelta: [], seenWarnings: [], now: NOW,
    ...over,
  });

  it('is null exactly where ruleCovers covers', () => {
    expect(refusal()).toBeNull();
    expect(covers()).toBe(true);
  });

  it('names a rule that no longer stands', () => {
    expect(refusal({ rule: aRule({ revokedAt: AT }) })).toBe('revoked');
    expect(refusal({ rule: aRule({ expiresAt: AT }) })).toBe('expired');
  });

  it('names a plan the rule is not for', () => {
    expect(refusal({ plan: aPlan({ kind: 'rollback' }) })).toBe('not_publish');
    expect(refusal({ plan: aPlan({ targetId: 'target-2' }) })).toBe('other_target');
  });

  it("says 'first_live' before anything else after the target checks", () => {
    const plan = aPlan({ warnings: [{ code: 'vercel_project_exists' }], dnsDiff: [{ type: 'CNAME' }] });
    expect(refusal({ plan, isFirstLiveRun: true })).toBe('first_live');
  });

  it('names a warning the person has not seen', () => {
    expect(refusal({ plan: aPlan({ warnings: [{ code: 'vercel_project_exists' }] }) })).toBe('new_warning');
  });

  it('names a paid resource or step, a DNS change and a destructive step or migration', () => {
    expect(refusal({ plan: aPlan({ resourceDiff: [{ action: 'create', item: 'database', name: 'db', paid: true }] }) })).toBe('paid');
    expect(refusal({ plan: aPlan({ steps: [step('buy', 'paid')] }) })).toBe('paid');
    expect(refusal({ plan: aPlan({ steps: [step('records', 'dns')] }) })).toBe('dns');
    expect(refusal({ plan: aPlan({ dnsDiff: [{ type: 'CNAME' }] }) })).toBe('dns');
    expect(refusal({ plan: aPlan({ steps: [step('wipe', 'destructive')] }) })).toBe('destructive');
    expect(refusal({ plan: aPlan({ migrationPlan: { command: ['php', 'artisan', 'migrate'], position: 'before_switch', class: 'destructive' } }) })).toBe('destructive');
  });

  it("'cost' for an unknown cost line", () => {
    expect(refusal({ costDelta: [{ kind: 'unknown', item: 'Bandwidth' }] })).toBe('cost');
    expect(refusal({ costDelta: [fixed(11)] })).toBe('cost');
  });

  it('names a commit that did not succeed on Test first', () => {
    expect(refusal({ rule: aRule({ requireTestFirst: true }), succeededOnTest: () => false })).toBe('test_first');
  });
});
