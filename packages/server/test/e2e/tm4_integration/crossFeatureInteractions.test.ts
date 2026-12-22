/**
 * Mechanisms working together: interface contracts across a generational succession, contract versions against each
 * other, and the contract messages' Hungarian and German texts.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WorkItem } from '../../../src/workItems.ts';
import { evidenceGaps } from '../../../src/workflow/evidence.ts';
import {
  createE2ERuntimeContext,
  createDynamicTaskService,
  createContractFixture,
  createConsumerBindingFixture,
  validateContractCompatibility,
  validateInterfaceCompatibility,
  ladderVerdict,
  ladderStepped,
  isHeavyweightMachineryEnabled,
  type E2ERuntimeContext,
  type TaskInterfaceContract,
  type LadderState,
  type LadderClass,
} from '../harness.ts';
import { makeRepo } from '../../helpers.ts';

describe('Tier 3: Cross-Feature Interactions & Pairwise Combinations', () => {
  let ctx: E2ERuntimeContext;
  let repoPath: string;
  let projectId: string;

  beforeEach(async () => {
    ctx = createE2ERuntimeContext();
    repoPath = await makeRepo(ctx.dir);
    const project = await ctx.runtime.projects.register(
      { repoPath, name: 'Cross Feature Interactions Test Project' },
      'test-actor',
    );
    projectId = project.id;
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  // -------------------------------------------------------------------------
  // Pair 1: Contracts + Succession
  // -------------------------------------------------------------------------

  it('TC-T3-PAIR-02: Successor contract invariant mutation rejection', () => {
    const producerGen0 = createContractFixture({
      contractId: 'ledger-invariants',
      version: '1.0.0',
      outputs: [{ name: 'balance', type: 'number', required: true, description: 'Ledger account balance' }],
      invariants: ['balance >= 0'],
    });

    // Gen1 matches input types but attempts to relax invariant to 'balance >= -100'
    const consumerGen1 = createConsumerBindingFixture('ledger-invariants', '1.0.0', [
      {
        inputName: 'accountBalance',
        expectedType: 'number', // Exact type match to producer output
        sourceContractId: 'ledger-invariants',
        sourceOutputName: 'balance',
      },
    ]);
    consumerGen1.invariants = ['balance >= -100'];

    // Authentic invariant mutation rejection (without compatibility flag)
    const compat = validateContractCompatibility(consumerGen1, producerGen0);
    expect(compat.compatible).toBe(false);
    expect(compat.mismatches.length).toBeGreaterThan(0);
    expect(compat.mismatches[0]).toContain(
      "Contract invariant mutation: consumer invariant 'balance >= -100' mutates producer invariant 'balance >= 0'",
    );

    // With explicit relaxation flag, compatibility succeeds
    const compatRelaxed = validateContractCompatibility(consumerGen1, producerGen0, {
      allowInvariantRelaxation: true,
    });
    expect(compatRelaxed.compatible).toBe(true);
    expect(compatRelaxed.mismatches).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // Pair 5: Weight-Gating + i18n Parity
  // -------------------------------------------------------------------------

  it('TC-T3-PAIR-10: Hungarian and German special characters in gate diagnostics', () => {
    const i18nRoot = fileURLToPath(new URL('../../../../i18n/messages/srv-work', import.meta.url));
    const hu = JSON.parse(readFileSync(join(i18nRoot, 'hu.json'), 'utf8'));
    const de = JSON.parse(readFileSync(join(i18nRoot, 'de.json'), 'utf8'));

    const huVal = hu.srv_work_contract_validation_failed;
    const deVal = de.srv_work_contract_validation_failed;

    // Hungarian double acute and accented characters
    expect(huVal).toMatch(/[őűáéíóöúüŐŰÁÉÍÓÖÚÜ]/);
    // German umlauts
    expect(deVal).toMatch(/[äöüßÄÖÜ]/);
  });

  // -------------------------------------------------------------------------
  // Pair 6: Contracts + Dual-Track
  // -------------------------------------------------------------------------

  it('TC-T3-PAIR-12: Backward compatibility validation between contract v1 and v2', () => {
    const producerV1 = createContractFixture({
      contractId: 'billing-api',
      version: '1.0.0',
      outputs: [
        { name: 'invoiceId', type: 'string', required: true, description: 'Invoice identifier' },
        { name: 'totalAmount', type: 'number', required: true, description: 'Invoice total amount' },
      ],
    });

    const producerV2 = createContractFixture({
      contractId: 'billing-api',
      version: '2.0.0',
      outputs: [
        { name: 'invoiceId', type: 'string', required: true, description: 'Invoice identifier' },
        { name: 'totalAmount', type: 'number', required: true, description: 'Invoice total amount' },
        { name: 'taxExempt', type: 'boolean', required: false, description: 'Tax exemption status' },
      ],
    });

    const consumerV1 = createConsumerBindingFixture('billing-api', '^1.0.0', [
      { inputName: 'inv', expectedType: 'string', sourceContractId: 'billing-api', sourceOutputName: 'invoiceId' },
    ]);

    expect(validateContractCompatibility(consumerV1, producerV1).compatible).toBe(true);
    expect(validateContractCompatibility(consumerV1, producerV2).compatible).toBe(true);
  });

});
