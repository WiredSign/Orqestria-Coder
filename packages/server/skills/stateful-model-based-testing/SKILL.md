---
name: stateful-model-based-testing
description: Use when testing state machines, workflows, and multi-step business or engine lifecycles using generated command sequences, shadow reference models, twin-execution differential harnesses, and step-by-step invariant checks.
---

# Stateful & Model-Based Testing

Use this skill when bugs depend on the ordering, repetition, or interleaving of operations across stateful entities (credit wallets, subscriptions, orders, approvals, inventory reservations, world/simulation ticks, or cache/DB synchronization).

## State-Machine Command Architecture (Lamport & Hughes)

Model the system as an explicit state machine driven by generated sequences of **Commands** (`fc.commands` / `fc.asyncModelRun` in `fast-check`, `RuleBasedStateMachine` in `Hypothesis`, or `proptest-state-machine` in Rust):

1. **Shadow Model State ($M$) or Twin Reference Engine ($R$)**:
   - **Shadow Model**: Maintain a minimal, transparent in-memory representation of expected domain state (e.g., `Map<AccountId, { balance: bigint, reserved: bigint, seenKeys: Set<string> }>`), free of SQL, caching, or framework middleware.
   - **Differential Twin Execution**: When rewriting, porting, or replacing an existing engine or service (e.g., Java → Rust game/simulation rules, legacy billing engine → new service, or reference protocol state machine), run the exact same generated command sequence and deterministic seed against both the reference implementation $R$ and the target implementation $S$ step-by-step, asserting identical return values, state transitions, emitted events, and serialized snapshots after every command.
2. **Command Catalog ($C_1, C_2, \dots, C_k$)**:
   - Define a command for each domain action, including adversarial and duplicate actions:
     - Normal lifecycle actions (`GrantCredit`, `Reserve`, `Capture`, `Release`, `Refund`, `Cancel`, `Tick`).
     - Replay / duplicate actions (`ReplayLastRequestWithSameIdempotencyKey`, `DuplicateWebhookDelivery`).
     - Invalid / out-of-order actions (`CaptureAlreadyReleasedReservation`, `OverRefund`, `ApproveOwnRequest`).
3. **Command Contract (`check` + `run`)**:
   - **Precondition (`check(model)`)**: Determines whether the command is applicable in the current state. Include commands that test invalid state transitions so rejection behavior is verified too.
   - **Execution (`run(model, realSystem)`)**:
     1. Execute the operation against `realSystem` (and the reference twin $R$ in differential harnesses).
     2. If legal, update `model` and assert `realSystem`'s return value and observable state match `model` / $R$.
     3. If illegal (e.g., insufficient funds or terminal state), assert `realSystem` rejects it with the expected domain error and leaves state unchanged.
   - **Global Step Invariant**: After *every* command in the sequence, assert global cross-entity invariants (ledger conservation, no negative available balances, cache matches DB, zero state drift between reference and target).

## Designing Effective State-Space Exploration

- **Pool-Based Entity References**: Draw IDs, accounts, and reservations from bounded pools (`Bundles` in Hypothesis or shared model arrays in `fast-check`) so generated commands repeatedly collide on the *same* entities.
- **Test State Re-Entry & Loops**: Ensure command sequences cycle through `reserve -> release -> reserve -> partial capture -> refund` or `subscribe -> cancel -> reactivate -> upgrade` to expose stale flags or leaked locks.

## Checklist

- [ ] Does the shadow model or differential twin reference track essential state without copying target bugs?
- [ ] Do generated command sequences include replays, out-of-order calls, and rejected transitions alongside happy-path steps?
- [ ] Do commands draw from a shared pool of entities so multiple operations hit the same records?
- [ ] Are global state invariants and twin parity verified after every individual command step?
