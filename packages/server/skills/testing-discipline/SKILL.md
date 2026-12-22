---
name: testing-discipline
description: Use when writing, updating or running tests, unit test, integration test, regression test, differential test harness, failing test, flaky test, mocks, fixtures, coverage or the test suite, with Jest, Vitest, PHPUnit, Pest, cargo test or pytest.
---
# Testing Discipline

## Find the existing setup
- Locate the test runner, its config and existing tests before writing any (`package.json` scripts, `Cargo.toml`, `phpunit.xml`, `pytest.ini`, `Makefile`, CI workflow).
- Use the repo's framework, file layout, naming and helpers. Do not introduce a second test framework.
- Learn the exact command CI runs and use it.

## Write or update tests
- Every behavior change gets a test: new behavior is covered, changed behavior has its tests updated to the new expectation.
- Test observable behavior through public interfaces, not private internals.
- Cover the edge cases the change touches: empty, null, boundaries, error paths, permissions.
- One behavior per test, with a name that says what it proves.
- A pure refactor keeps existing tests green without editing their assertions. If an assertion must change, the behavior changed: say so.
- **Ports, rewrites and reference-backed subsystems**: when reimplementing behavior that has an authoritative reference or spec (an engine port, parser, serializer, pricing calculator), prove equivalence with a deterministic **differential testing harness**: feed both the same seeds, fixtures and operation sequences and assert exact output and state parity.

## Bugs: reproduce first
- Write a test that fails for the reported bug before fixing it. Run it and confirm it fails for the right reason.
- Fix the code, then see the same test pass.
- If the bug cannot be reproduced in a test, say so and explain how you verified the fix instead.

## Keep tests deterministic
- No dependence on wall clock, timezone, locale, unseeded randomness, network, test order or shared global state. Freeze or inject time, pin PRNG seeds, stub external services.
- No arbitrary sleeps; wait for a condition or use fake timers.
- Each test creates and cleans up its own data (temp dirs, transactions, fresh databases).
- A flaky test is a bug: fix the cause, do not retry until green.

## Never fake green
- Do not skip, delete, comment out, mark as expected-failure or loosen a test to make the suite pass.
- Do not weaken assertions (truthy instead of an exact value, or loose tolerances masking parity drift) or update snapshots blindly. Review every snapshot diff.
- Do not mock the unit under test, and avoid blanket internal module mocks (`vi.mock` / `jest.mock`) when a real dependency seam, parameter or boundary adapter can be tested instead.
- If a test fails for reasons unrelated to your task, leave it as is and report it with the error.

## Run and report
- Run the tests you wrote, then the relevant wider suite; run the full suite when it is reasonably fast.
- Report the real result: the command, pass/fail counts and failures verbatim. Never claim tests or parity harnesses pass without running them now.
- If tests cannot run (missing service, credentials, tooling), say exactly that and what remains unverified.

## Before you finish
- [ ] Every behavior change has a new or updated test (and a differential harness where reference parity applies).
- [ ] Bug fixes have a test that failed before the fix and passes after it.
- [ ] Tests ran in this session with the repo's own command; results reported as observed.
- [ ] No skipped, deleted or weakened tests.
- [ ] New tests are deterministic and independent of each other.
