import { describe, expect, it } from 'vitest';
import { compareRepairLeadCandidates, modelInputRequirements, preferredRepairProviders, selectTaskModel, shouldBoostLeadReasoning, verifiedQualityFailure, type RepairLeadCandidate } from '../src/modelSelection.ts';

describe('deterministic task model selection', () => {
  it('requires image input only for images actually attached to the provider prompt', () => {
    const pathReference = { kind: 'image', withPrompt: false };
    expect(modelInputRequirements('Read the generated file if needed', [pathReference])).not.toHaveProperty('images');
    expect(modelInputRequirements('Describe this picture', [{ kind: 'image' }])).toMatchObject({ images: true });
    expect(modelInputRequirements('Describe this picture', [{ kind: 'image', withPrompt: true }])).toMatchObject({ images: true });
  });
  it('varies by the task shape without reading an agent name or calling a model', () => {
    expect(selectTaskModel('auto', { phase: 'implementation' })?.tier).toBe('balanced');
    expect(selectTaskModel('auto', { phase: 'design' })?.tier).toBe('strong');
    expect(selectTaskModel('auto', { phase: 'documentation' })?.tier).toBe('light');
    expect(selectTaskModel('auto', { phase: 'review', weight: 'light' })?.tier).toBe('light');
    expect(selectTaskModel('auto', { phase: 'implementation', weight: 'light', contextChars: 4000, contextDocuments: 1, dependencies: 1 })?.tier).toBe('light');
    expect(selectTaskModel('auto', { phase: 'implementation', weight: 'light', contextChars: 4000, contextDocuments: 3, dependencies: 1 })?.tier).toBe('balanced');
    expect(selectTaskModel('auto', {})?.tier).toBe('balanced');
  });
  it('never reads the words of the task: the same shape gets the same tier in every language', () => {
    for (const text of ['Summarize why checkout charges some customers twice and what we should change',
      'Diseña la arquitectura de seguridad y la migración de datos', 'Design the security architecture and the data migration',
      'Rename the prefix option', 'Fasse den Status zusammen']) {
      const words = { text };
      expect(selectTaskModel('auto', { ...words, dependencies: 0 })?.tier, text).toBe('balanced');
      expect(selectTaskModel('auto', { ...words, phase: 'implementation' })?.tier, text).toBe('balanced');
      expect(selectTaskModel('auto', { ...words, phase: 'review', weight: 'light' })?.tier, text).toBe('light');
    }
  });
  it('uses structured risk and context', () => {
    for (const risk of [{ weight: 'heavy' as const }, { source: 'security' }, { type: 'epic' }, { dependencies: 4 }, { contextChars: 100_000 }]) {
      expect(selectTaskModel('auto', { weight: 'light', ...risk })?.tier).toBe('strong');
    }
    expect(selectTaskModel('auto', { weight: 'light', contextChars: 30_000 })?.tier).toBe('balanced');
  });
  it('keeps legacy models and manual models; explicit tier precedes workflow and evidence', () => {
    expect(selectTaskModel(null, { phase: 'design' })).toBeNull();
    expect(selectTaskModel('manual', { phase: 'design', verifiedFailure: true })).toBeNull();
    expect(selectTaskModel('light', { phase: 'design', verifiedFailure: true, previousTier: 'light' }, 'strong'))
      .toMatchObject({ tier: 'light', source: 'agent', reason: 'manual_tier', escalated: false });
    expect(selectTaskModel('auto', { weight: 'light' }, 'strong'))?.toMatchObject({ tier: 'strong', source: 'workflow' });
  });
  it('escalates only after verified evidence, one tier per existing revision and at most strong', () => {
    expect(selectTaskModel('auto', { weight: 'light', previousTier: 'light' })?.tier).toBe('light');
    expect(selectTaskModel('auto', { weight: 'light', previousTier: 'light', verifiedFailure: true }))
      .toMatchObject({ tier: 'balanced', reason: 'verified_failure', escalated: true });
    expect(selectTaskModel('auto', { weight: 'light', previousTier: 'balanced', verifiedFailure: true })?.tier).toBe('strong');
    expect(selectTaskModel('auto', { weight: 'light', previousTier: 'strong', verifiedFailure: true }))
      .toMatchObject({ tier: 'strong', escalated: false });
  });
  it('retains the evidenced reason when keeping a higher level from the prior execution', () => {
    for (const previousReason of ['verified_failure', 'critical_task'] as const) {
      expect(selectTaskModel('auto', { weight: 'light', previousTier: 'strong', previousReason }))
        .toMatchObject({ tier: 'strong', reason: previousReason, escalated: false });
    }
  });
  it('returns to the task tier after a verified repair, while fresh failure and pinned choices still win', () => {
    const repaired = { phase: 'implementation', previousTier: 'strong', previousReason: 'verified_failure', previousVerifiedSuccess: true } as const;
    expect(selectTaskModel('auto', repaired)).toMatchObject({ tier: 'balanced', reason: 'development_task', escalated: false });
    expect(selectTaskModel('auto', { ...repaired, verifiedFailure: true })).toMatchObject({ tier: 'strong' });
    expect(selectTaskModel('auto', { ...repaired, weight: 'heavy' })).toMatchObject({ tier: 'strong', reason: 'critical_task' });
    expect(selectTaskModel('strong', repaired)).toMatchObject({ tier: 'strong', reason: 'manual_tier' });
    expect(selectTaskModel('auto', repaired, 'strong')).toMatchObject({ tier: 'strong', reason: 'workflow_choice' });
  });
  it('allocates a stronger planner for a structured replan without overriding explicit model choices', () => {
    const planning = { phase: 'planning', weight: 'light', replanning: true } as const;
    expect(selectTaskModel('auto', planning)).toMatchObject({ tier: 'strong', reason: 'replanning', source: 'auto' });
    expect(selectTaskModel('auto', { ...planning, replanning: false })).toMatchObject({ tier: 'light', reason: 'simple_task' });
    expect(selectTaskModel('manual', planning)).toBeNull();
    expect(selectTaskModel('balanced', planning)).toMatchObject({ tier: 'balanced', reason: 'manual_tier' });
    expect(selectTaskModel('auto', planning, 'light')).toMatchObject({ tier: 'light', reason: 'workflow_choice' });
  });
  it('steps up only on blocking evidence the reviewer says the code causes', () => {
    const f = (evidence: string, cause?: 'code' | 'environment' | 'uncertain', severity = 'major', location = 'src/orders.ts:42') =>
      [{ severity, location, evidence, ...(cause ? { cause } : {}) }];
    expect(verifiedQualityFailure(f('Duplicate charge is submitted when the callback retries', 'code'))).toBe(true);
    // Real defects whose words once read as setup problems.
    expect(verifiedQualityFailure(f('GET /orders/42 returns 404 Not Found because the route is never registered', 'code'))).toBe(true);
    expect(verifiedQualityFailure(f('The DB connection is opened per request and never closed', 'code'))).toBe(true);
    expect(verifiedQualityFailure(f('Prefer a clearer name', 'code', 'minor'))).toBe(false);
    expect(verifiedQualityFailure(f('Die Testumgebung fehlt', 'environment'))).toBe(false);
    expect(verifiedQualityFailure(f('Lehet, hogy versenyhelyzet', 'uncertain'))).toBe(false);
    // A reviewer who did not say the cause verified nothing about the model.
    expect(verifiedQualityFailure(f('Duplicate charge is submitted when the callback retries'))).toBe(false);
    expect(verifiedQualityFailure(f('', 'code', 'major', ''))).toBe(false);
  });

  it('extracts cross-provider repair families from verified code findings with challenge seats first', () => {
    const seats = [
      { agentId: 'rev-verify', mode: 'verify' as const },
      { agentId: 'rev-challenge', mode: 'challenge' as const },
      { agentId: 'rev-same', mode: 'challenge' as const },
    ];
    const reviews = [
      {
        reviewerAgentId: 'rev-verify',
        provider: 'antigravity',
        findings: [{ severity: 'major', cause: 'code', location: 'src/a.ts:10', evidence: 'Null deref on empty list', repeats: 'F1' }],
      },
      {
        reviewerAgentId: 'rev-challenge',
        provider: 'codex',
        findings: [{ severity: 'critical', cause: 'code', location: 'src/a.ts:12', evidence: 'Race condition in lock release', repeats: 'F2' }],
      },
      {
        reviewerAgentId: 'rev-same',
        provider: 'claude-code',
        findings: [{ severity: 'major', cause: 'code', location: 'src/a.ts:15', evidence: 'Same provider reviewer', repeats: 'F1' }],
      },
    ];
    // Challenge seat's provider (codex) comes ahead of verify seat's provider (antigravity), and avoidProvider (claude-code) is excluded.
    expect(preferredRepairProviders(reviews, seats, 'claude-code', true)).toEqual(['codex', 'antigravity']);
    // When onlyRepeated is true, a review without a repeated finding is ignored.
    const nonRepeated = [
      {
        reviewerAgentId: 'rev-challenge',
        provider: 'codex',
        findings: [{ severity: 'major', cause: 'code', location: 'src/a.ts:12', evidence: 'New finding' }],
      },
      {
        reviewerAgentId: 'rev-verify',
        provider: 'antigravity',
        findings: [{ severity: 'major', cause: 'code', location: 'src/a.ts:10', evidence: 'Still broken', repeats: 'F1' }],
      },
    ];
    expect(preferredRepairProviders(nonRepeated, seats, 'claude-code', true)).toEqual(['antigravity']);
    expect(preferredRepairProviders(nonRepeated, seats, 'claude-code', false)).toEqual(['codex', 'antigravity']);
  });

  it('orders repair lead candidates by role match, challenger provider family, other cross-provider family, and native CLI', () => {
    const cand = (name: string, provider: string, overrides: Partial<RepairLeadCandidate<{ id: string; name: string }>> = {}): RepairLeadCandidate<{ id: string; name: string }> => ({
      agent: { id: name.toLowerCase(), name },
      provider,
      primaryUsable: true,
      roleScore: 4,
      rank: 4,
      held: 0,
      load: 0,
      general: 1,
      ...overrides,
    });
    const sameProviderAlpha = cand('Alpha', 'claude-code');
    const otherCrossBeta = cand('Beta', 'antigravity');
    const challengerFallback = cand('Gamma', 'codex', { primaryUsable: false });
    const challengerNative = cand('Zeta', 'codex', { primaryUsable: true });
    const nonDevReviewer = cand('Aaron', 'codex', { roleScore: 0, rank: 0 });

    const sorted = [sameProviderAlpha, otherCrossBeta, challengerFallback, challengerNative, nonDevReviewer]
      .sort((a, b) => compareRepairLeadCandidates(a, b, { avoidProvider: 'claude-code', preferredProviders: ['codex'] }));
    expect(sorted.map((c) => c.agent.name)).toEqual(['Zeta', 'Gamma', 'Beta', 'Alpha', 'Aaron']);
  });
});

describe('shouldBoostLeadReasoning', () => {
  it('boosts leads reactively on verified quality failure regardless of weight or phase', () => {
    expect(shouldBoostLeadReasoning({ role: 'lead', phase: 'implementation', weight: 'normal', modelQualityFailure: true })).toBe(true);
    expect(shouldBoostLeadReasoning({ role: 'lead', phase: 'fix', weight: 'light', modelQualityFailure: true })).toBe(true);
  });

  it('proactively boosts only the single heavy premise phase per workflow and skips downstream phases', () => {
    for (const phase of ['diagnosis', 'design', 'investigation'] as const) {
      expect(shouldBoostLeadReasoning({ role: 'lead', phase, weight: 'heavy', modelQualityFailure: false }), phase).toBe(true);
    }
    for (const phase of ['fix_plan', 'specification', 'implementation_plan', 'implementation', 'fix', 'dynamic', 'planning', 'documentation'] as const) {
      expect(shouldBoostLeadReasoning({ role: 'lead', phase, weight: 'heavy', modelQualityFailure: false }), phase).toBe(false);
    }
  });

  it('never proactively boosts normal/light items or reviewers', () => {
    expect(shouldBoostLeadReasoning({ role: 'lead', phase: 'design', weight: 'normal', modelQualityFailure: false })).toBe(false);
    expect(shouldBoostLeadReasoning({ role: 'lead', phase: 'diagnosis', weight: 'light', modelQualityFailure: false })).toBe(false);
    expect(shouldBoostLeadReasoning({ role: 'reviewer', phase: 'design', weight: 'heavy', modelQualityFailure: true })).toBe(false);
    expect(shouldBoostLeadReasoning({ role: 'reviewer', phase: 'diagnosis', weight: 'heavy', modelQualityFailure: false })).toBe(false);
  });
});
