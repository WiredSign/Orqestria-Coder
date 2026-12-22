/**
 * The checks every deployment adapter must pass, whatever the provider. A test file registers them
 * with `adapterContract('vercel', make)`; the fake adapter does it today and the Vercel adapter
 * will. Not a test file itself. Each check is also exported as a plain function in `contractChecks`
 * (empty list means fine), so a test can show that it catches a broken plan.
 *
 * Not checked here: that `applyStep` with `ctx.step.providerOperationId` set only collects the
 * result and starts no new provider action. Whether an action started shows only in the
 * provider's own call log, so each adapter's tests show it (Vercel: no second `deploy`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Capabilities, DeployAdapter } from '../../src/publish/adapters/contract.ts';
import type { ProjectAnalysis } from '../../src/publish/analysis/types.ts';
import type { DeploymentTarget, PlanDraft, SourceRevision, StepKind } from '../../src/publish/types.ts';

/** Every StepKind, so the vocabulary check has a list to read. The compiler refuses a missing or an extra key. */
const STEP_KINDS = {
  preflight: true, build: true, prepare_resources: true, backup: true, upload: true, push: true, settings: true,
  migrate: true, release: true, verify_app: true, domain_dns: true, verify_https: true,
} satisfies Record<StepKind, true>;

/** The steps that put new code in front of people; the last of them must be followed by a check. */
const RELEASING: ReadonlySet<StepKind> = new Set<StepKind>(['upload', 'push', 'release']);

const quoted = (names: string[]): string => names.map((name) => `"${name}"`).join(', ');

export const contractChecks = {
  /** Step keys are unique within the plan, and every kind is one of the vocabulary's. */
  stepVocabulary(draft: PlanDraft): string[] {
    const problems: string[] = [];
    const seen = new Set<string>();
    for (const step of draft.steps) {
      if (seen.has(step.key)) problems.push(`step key "${step.key}" is used more than once`);
      seen.add(step.key);
      if (!Object.hasOwn(STEP_KINDS, step.kind)) problems.push(`step "${step.key}" has kind "${step.kind}", which is not a StepKind`);
    }
    return problems;
  },

  /**
   * After the last upload, push or release step comes a verify_app step. A plan that is not blocked
   * has such a step at all: without one it publishes nothing, and this check would pass by having
   * nothing to look at.
   */
  verifyAfterRelease(draft: PlanDraft): string[] {
    const last = draft.steps.findLastIndex((step) => RELEASING.has(step.kind));
    if (last === -1) {
      return draft.blockers.length > 0 ? [] : ['the plan has no upload, push or release step, so it publishes nothing'];
    }
    if (draft.steps.slice(last + 1).some((step) => step.kind === 'verify_app')) return [];
    return [`no verify_app step follows the last releasing step "${draft.steps[last]?.key}"`];
  },

  /**
   * A paid step creates something billable, so the resourceDiff names it with paid: true. The two
   * lists share no key to join on, so this counts: at least one paid create or change per paid step.
   * (One step may create several resources; two steps do not create the same one.)
   */
  paidStepsListed(draft: PlanDraft): string[] {
    const paidSteps = draft.steps.filter((step) => step.effect === 'paid');
    const paidResources = draft.resourceDiff.filter((change) => change.paid && change.action !== 'remove');
    if (paidResources.length >= paidSteps.length) return [];
    return [`paid steps ${quoted(paidSteps.map((step) => step.key))} need ${paidSteps.length} paid resourceDiff entries, found ${paidResources.length}`];
  },

  /** No M1 adapter implements a domain registrar, so none may claim it can buy a domain. */
  noPurchaseClaim(caps: Capabilities): string[] {
    return caps.purchase ? ['capabilities claims purchase: true, but no adapter implements a registrar yet'] : [];
  },
};

interface Subject { adapter: DeployAdapter; target: DeploymentTarget; analysis: ProjectAnalysis; revision: SourceRevision }

/**
 * `make` returns a fresh adapter plus a connected target, and an analysis and revision the adapter
 * can publish. It runs before every check, so no check sees another one's state.
 */
export function adapterContract(name: string, make: () => Promise<Subject>): void {
  describe(name, () => {
    let subject: Subject;
    beforeEach(async () => {
      subject = await make();
    });

    const draftPlan = () => subject.adapter.plan({ target: subject.target, analysis: subject.analysis, revision: subject.revision, kind: 'publish' });

    it('plans steps whose keys are unique and whose kinds come from StepKind', async () => {
      expect(contractChecks.stepVocabulary(await draftPlan())).toEqual([]);
    });

    it('plans a verify_app step after the last release-related step', async () => {
      expect(contractChecks.verifyAfterRelease(await draftPlan())).toEqual([]);
    });

    it('lists every paid step in the resourceDiff as paid', async () => {
      expect(contractChecks.paidStepsListed(await draftPlan())).toEqual([]);
    });

    it('never claims it can purchase a domain', async () => {
      const { adapter, target } = subject;
      expect(contractChecks.noPurchaseClaim(await adapter.capabilities())).toEqual([]);
      expect(contractChecks.noPurchaseClaim(await adapter.capabilities(target))).toEqual([]);
    });

    it('validates the connection without applying a step', async () => {
      const { adapter, target } = subject;
      const apply = vi.spyOn(adapter, 'applyStep');
      const rollback = vi.spyOn(adapter, 'rollback');

      const check = await adapter.validateConnection(target);

      expect(typeof check.ok).toBe('boolean');
      expect(apply).not.toHaveBeenCalled();
      expect(rollback).not.toHaveBeenCalled();
    });
  });
}
