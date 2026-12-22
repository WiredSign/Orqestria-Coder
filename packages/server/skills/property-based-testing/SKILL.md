---
name: property-based-testing
description: Use when designing domain-faithful input generators, boundary-weighted distributions, composite dependent data, deterministic differential property checks, and fast-versus-deep execution budgets in the existing test setup.
---

# Property-Based Testing

Use this skill when implementing property-based tests, custom generators (`Arbitrary` / `Strategy` / `Gen`), input distributions, and differential property assertions.

## Ecosystem & Tooling Alignment

- Adapt to the repository's language and existing test runner before proposing dependencies:
  - **TypeScript / JavaScript**: `fast-check` with Vitest or Jest.
  - **Python**: `Hypothesis` with `pytest`.
  - **PHP / Laravel**: PHPUnit data providers / Eris / QuickCheck-style generators with Pest or PHPUnit.
  - **Rust / Go / JVM**: `proptest` or `quickcheck` (Rust), `rapid` (Go), `jqwik` or `ScalaCheck` (JVM).
- Do not introduce a new testing framework without clear justification when the project already has one.

## Generator Design Principles (Hughes & Claessen)

1. **Construct Valid States by Design, Not by Filtering**:
   - Build domain objects compositionally (`fc.record`, `st.composite`, `prop_compose!`) so generated values satisfy structural constraints by construction.
   - Avoid heavy `.filter()` / `assume()` chains that discard most samples and starve deep paths.
2. **Generate Dependent Entities Coherently**:
   - Use monadic chaining (`chain` / `flatMap` / `@st.composite`) when one input depends on another: e.g., generate a payment first, then a partial refund in $[1, \text{payment.capturedAmount}]$, or generate a workspace first, then draw actors and resources from its membership pool.
3. **Weight Boundary and Adversarial Values Explicitly**:
   - Bias generators toward domain boundaries: zero, $1$ minor unit, $\text{threshold} - 1$, $\text{threshold}$, $\text{threshold} + 1$, maximum limit, exact expiration timestamps, empty/single-element collections, duplicate items, and batches with identical keys.
4. **Pin Seeds & Support Cross-Implementation Differential Checks**:
   - Preserve shrinkability by composing library primitives rather than calling unseeded `Math.random()` / `random.randint()`.
   - When verifying a port, rewrite, parser, serializer or engine against a reference implementation, feed identical generated inputs and PRNG seeds into both implementations in a differential property harness and assert exact output/state equivalence.

## Execution Budgets: CI vs. Exploratory Profiles

- **Fast CI Profile**: Configure a deterministic or bounded run budget (`numRuns: 100–250`, explicit timeout, zero external network calls) so the suite runs in seconds on every PR.
- **Deep Exploratory Profile**: Expose an environment override (`PBT_RUNS=5000` or `HYPOTHESIS_PROFILE=deep`) for stress-testing complex state spaces during investigation.
- **Strict Test Isolation**: Reset in-memory stores, DB transactions, fake clocks, and queues between every generated sample (`beforeEach` / per-iteration setup) so sample $N$ never leaks state into sample $N+1$.

## Checklist

- [ ] Do generators construct valid domain structures directly instead of relying on high-rejection `.filter()` / `assume()` predicates?
- [ ] Are dependent values chained from their parent entities and boundary values ($0$, $1$, $\text{limit}\pm 1$) explicitly weighted?
- [ ] For ports, rewrites or reference specs, do differential property harnesses compare target vs. reference outputs on shared seeds?
- [ ] Is state isolated between iterations, with bounded runtime suitable for CI?
