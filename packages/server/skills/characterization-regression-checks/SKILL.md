---
name: characterization-regression-checks
description: Use when locking down existing legacy or reference behavior with characterization tests, golden-master snapshots, multi-harness differential parity suites and invariant assertions before and during refactoring, ports or rewrites.
---

# Characterization, Differential Parity & Regression Checks

When legacy code lacks reliable tests—or when porting/rewriting a system against a reference implementation—changing code blind risks breaking subtle edge cases that users or downstream systems depend on. Build a targeted safety net that records **what the reference code actually does** before changing how it is structured or implemented.

## 1. Characterization Tests (Michael Feathers)

A characterization test documents actual current behavior, even when that behavior looks idiosyncratic:

1. **Invoke the unit through its stable boundary** (public function, service method, HTTP handler or CLI runner) using representative inputs.
2. **Observe the actual output, state changes and side effects** produced by the current implementation.
3. **Assert those exact outcomes** in the test suite so any unintended deviation during refactoring fails immediately.
4. **Cover the critical matrix**:
   - Typical happy-path inputs.
   - Empty, `null`, `undefined`, zero and boundary-length inputs.
   - Malformed inputs, validation failures and thrown error types/messages.
   - Ordering, rounding, timezone, locale and duplicate-item behavior.

If a characterization test uncovers an obvious bug, **do not silently alter the behavior during a structural refactoring**. Mark the test clearly, record the finding, and confirm with the product analyst or a reviewer/tester whether fixing it is in scope.

## 2. Golden Masters & Multi-Harness Differential Testing

For complex outputs (large JSON payloads, rendered templates, SQL query builders, financial calculation tables, world/terrain generation, protocol packets or language/engine ports):

- **Golden Master Baselines**: Capture deterministic baseline outputs across curated input fixtures before touching the implementation, and compare outputs byte-for-byte or structure-for-structure after each step.
- **Subsystem Differential Harnesses**: When porting or modernizing a system against a reference implementation (e.g., Java → Rust engine rewrite, legacy pricing/tax calculator → modernized service, reference parser → new runtime), build dedicated differential harnesses partitioned by subsystem (rules, terrain/math, state transitions, serialization, edge errors) that feed identical deterministic seeds and inputs into both implementations and assert exact parity.
- **Controlled Normalization**: Normalize only explicitly documented non-deterministic fields (timestamps, random UUIDs, unordered set keys) via injected clocks/ID generators or deterministic serializers—never weaken assertions with arbitrary tolerances.
- **Parity & Gap Accounting**: Track verified reference parity percentage and open `user-visible gaps` explicitly so neither code reviews nor README badges claim `100%` parity while unverified slices or known divergences remain.

## 3. Testing Behavior, Not Implementation Details

- **Assert at stable boundaries**: test public module contracts, HTTP/IPC responses, persisted records and emitted domain events — not private helper calls or internal call counts.
- **Avoid over-mocking internal collaborators**: mock only true external boundaries (third-party APIs, payment gateways, clock, filesystem).
- **Check side-effect parity**: verify that database writes, cache invalidations, emitted events and error codes occur in the expected order and transaction scope.

## 4. Verification Cadence & Handoff

- Run the characterization and differential harness suite **before** the first structural edit and **after every step**, alongside typecheck, linter and build.
- At handoff, report what characterization or differential harnesses were added, the verified parity coverage, any open `user-visible gaps`, and areas that could not be exercised automatically.
