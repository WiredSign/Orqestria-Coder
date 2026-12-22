---
name: test-oracle-generator-validation
description: Use when preventing vacuous truths, tautological oracles, and skewed generators via independent reference models, differential testing harnesses, distribution inspection, and fault-injection/mutation checks.
---

# Test Oracle, Differential Harness & Generator Validation

Use this skill to verify that property-based tests, reference models and differential harnesses genuinely catch bugs rather than passing vacuously or duplicating production defects.

## 1. Guarding Against Flawed Oracles (Feynman's Falsification Principle)

1. **Never Copy Production Implementation into the Oracle**:
   - Asserting `expect(calculateFee(x)).toBe(prodCalculateFeeCopy(x))` shares the same off-by-one or rounding bug on both sides.
   - Instead, verify using:
     - **Differential Testing Harnesses (Twin / Back-to-Back Execution)**: When porting, rewriting, or modernizing a system with an authoritative reference implementation (e.g., Java → Rust engine port, legacy pricing/tax calculator → modernized service, C reference parser → TypeScript/Go), drive both reference and target implementations side-by-side on identical deterministic seeds, state inputs, and command sequences. Assert exact output and state parity across subsystem-scoped differential harnesses, and track verified parity percentage and open `user-visible gaps` explicitly.
     - **A Radically Simpler Reference Model**: An in-memory, obviously-correct data structure (e.g., an append-only array of integer ledger entries compared against a SQL/cache service).
     - **Inverse & Algebraic Laws**: Reconstruct input from output or check conservation, bounds, idempotency, and state-transition invariants.
2. **Never Mask Failures with Loose Tolerances**:
   - Never use floating-point tolerances (`toBeCloseTo`, `abs(a - b) < 0.01`) for financial calculations, credit balances, inventory counts, deterministic terrain/physics ticks, or quota checks. Normalize only documented non-deterministic fields (timestamps, random UUIDs).

## 2. Eliminating Vacuous Truths & Starved Branches

A property test is **vacuously true** when it passes 1,000 runs only because the interesting branch was never entered.
- **Inspect Sample Distributions**: Collect classification statistics (`fc.statistics`, `event()` / `target()` in Hypothesis, or counters) to verify what percentage of runs hit approved vs. rejected transitions, boundary conditions (zero balance, quota exhaustion, partial refunds), and multi-actor conflict paths.
- **Assert Non-Trivial Reachability**: Require that a campaign exercises all targeted command types and transitions at least once; fail setup if 100% of generated operations are rejected by preconditions.

## 3. Validating Sensitivity via Fault Injection / Mutation

- Before trusting a new property or differential harness suite, perturb a boundary (`>` to `>=`, omit an idempotency check, drop a tenant filter, or alter a rounding mode) and confirm the harness fails quickly and shrinks to a minimal counterexample, then restore production code.
- State in test reports what the suite **proves within the tested domain**, the differential harness count and parity status, and what remains **outside its scope**.

## Checklist

- [ ] Is the oracle independent (differential reference harness, simpler reference model, algebraic law, or inverse check)?
- [ ] Have vacuous truths been ruled out by verifying generated samples reach target branches?
- [ ] Are financial, quota, and deterministic parity assertions exact (zero arbitrary tolerance)?
- [ ] Has sensitivity been validated against a known or injected fault?
