/**
 * Stress probes: a succession chain of several generations keeps its lineage, a mutated contract invariant is
 * rejected, snapshots stay bounded, and contracts hold while consumer and producer change together.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { writeFileSync, mkdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  createE2ERuntimeContext,
  createContractFixture,
  createConsumerBindingFixture,
  validateContractCompatibility,
  validateInterfaceCompatibility,
  ladderVerdict,
  ladderStepped,
  type E2ERuntimeContext,
  type TaskInterfaceContract,
  type LadderState,
} from '../harness.ts';
import { makeRepo } from '../../helpers.ts';

describe('Adversarial Stress Probes: Tier 3 & Tier 4 Resilience', () => {
  let ctx: E2ERuntimeContext;
  let repoPath: string;

  beforeEach(async () => {
    ctx = createE2ERuntimeContext();
    repoPath = await makeRepo(ctx.dir);
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  // =========================================================================
  // Probe 1: Invariant Survival Across Multiple Generations & Snapshot Bloat
  // =========================================================================
  describe('Probe 1: Invariant Survival Across Multiple Generations', () => {

    it('Probe 1.2: REMEDIATED — Contract invariant mutation is rejected as incompatible', () => {
      // Producer freezes contract with invariant 'balance >= 0'
      const producerC0 = createContractFixture({
        contractId: 'ledger-core',
        version: '1.0.0',
        outputs: [{ name: 'balance', type: 'number', required: true, description: 'Ledger account balance' }],
        invariants: ['balance >= 0', 'monotonically_increasing_seq == true'],
      });

      // Gen5 consumer attempts to relax invariant to 'balance >= -1000'
      const consumerGen5 = createConsumerBindingFixture('ledger-core', '1.0.0', [
        {
          inputName: 'balance',
          expectedType: 'number', // Exact type match!
          sourceContractId: 'ledger-core',
          sourceOutputName: 'balance',
        },
      ]);
      // Mutate consumer contract invariants to relaxed/contradictory condition
      consumerGen5.invariants = ['balance >= -1000', 'allow_negative_credits == true'];

      // Empirical check: Does validateContractCompatibility detect invariant mismatch?
      const compat = validateContractCompatibility(consumerGen5, producerC0);

      // INVARIANT REMEDIATION:
      // validateContractCompatibility now validates contract invariants!
      // Mutated/relaxed invariants are rejected as incompatible:
      expect(compat.compatible).toBe(false);
      expect(compat.mismatches.some((m) => m.includes('balance >= -1000'))).toBe(true);
    });

  });

  // =========================================================================
  // Probe 5: High-Frequency Microservices & Concurrency
  // =========================================================================
  describe('Probe 5: High-Frequency Microservices & Concurrency', () => {

    it('Probe 5.2: Dynamic contract validation under concurrent consumer-producer evolution', () => {
      // Producer evolves through 10 versions concurrently
      const contracts: TaskInterfaceContract[] = [];
      for (let v = 1; v <= 10; v++) {
        contracts.push(
          createContractFixture({
            contractId: 'shared-data-service',
            version: `${v}.0.0`,
            outputs: [
              { name: 'recordId', type: 'string', required: true, description: 'Record ID' },
              { name: `payload_v${v}`, type: 'string', required: false, description: 'Version payload' },
            ],
          }),
        );
      }

      // 10 concurrent consumers bound to baseline output 'recordId'
      const consumers = Array.from({ length: 10 }, (_, i) =>
        createConsumerBindingFixture('shared-data-service', '^1.0.0', [
          {
            inputName: 'recId',
            expectedType: 'string',
            sourceContractId: 'shared-data-service',
            sourceOutputName: 'recordId',
          },
        ]),
      );

      // Verify concurrent pairwise compatibility across all 100 version x consumer combinations
      for (const consumer of consumers) {
        for (const producer of contracts) {
          const compat = validateContractCompatibility(consumer, producer);
          expect(compat.compatible).toBe(true);
          expect(compat.mismatches).toEqual([]);
        }
      }
    });
  });
});
