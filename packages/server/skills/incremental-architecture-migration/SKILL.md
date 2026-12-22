---
name: incremental-architecture-migration
description: Use when executing multi-step architectural migrations, language/engine ports or subsystem replacements using Strangler Fig, Branch by Abstraction, Anti-Corruption Layers, differential parity harnesses and dual-run verification without unverified big-bang rewrites.
---

# Incremental Architecture Migration

Large structural changes — replacing a legacy persistence layer, extracting a bounded context, migrating a state-management pattern, or porting/rewriting a core engine or subsystem — fail when attempted as an unverified "big-bang" cutover. Migrate incrementally and verify parity against the reference implementation at every seam.

## 1. Core Migration Patterns

Choose the migration topology that matches where the seam sits:

- **Branch by Abstraction**:
  1. Introduce an abstraction interface in front of the legacy subsystem and route existing callers through it.
  2. Implement the legacy adapter behind the interface and verify zero regressions.
  3. Build the new implementation behind the same interface, tested against the shared contract and differential parity suite.
  4. Switch callers or configuration from the legacy implementation to the new one incrementally.
  5. Remove the legacy implementation and, if no longer needed, simplify the abstraction.
- **Strangler Fig (Edge / Routing Seam)**:
  - Intercept requests, commands, routes or events at the perimeter.
  - Route one vertical slice (a single endpoint, command type, subsystem or feature flow) to the modernized module while all remaining slices continue through the legacy path.
  - Expand migrated slices until the legacy path has zero traffic and can be retired.
- **Anti-Corruption Layer (ACL)**:
  - Prevent legacy data shapes, naming quirks and mutability assumptions from leaking into the modernized module by translating inside a dedicated boundary adapter.

## 2. Coexistence, Differential Harnesses & Dual-Run Verification

During an incremental transition or cross-language/engine port, prove behavioral equivalence before shifting authority:

- **Single source of truth**: designate clearly whether the old store/engine or the new store/engine is authoritative at each stage.
- **Differential testing harnesses**: partition verification into focused differential harnesses per subsystem (domain rules, calculations, state transitions, wire formats, deterministic simulation/world generation). Feed identical deterministic seeds, fixtures and command sequences into both the reference implementation and the modernized implementation, and assert exact output and state parity.
- **Dual-read / Shadow verification**: where high confidence is required in live or staging flows, run the new calculation/read path alongside the legacy path, return the authoritative result to callers, and record any divergence.
- **Explicit parity & user-visible gap tracking**: maintain an explicit count of passing differential harnesses, verified parity percentage, and open `user-visible gaps`. Never cut over a slice or claim `100%` parity while open user-visible gaps remain unverified.
- **Safe cutover**: make the switch between legacy and new paths controllable at a single enabling point so rollback is immediate if an unexpected edge case surfaces.

## 3. Preventing Half-Migrated Limbo

- **Define explicit stage gates**: for every migration phase, state what is introduced, which callers move, what temporary adapter exists, and the exact parity condition that triggers adapter removal.
- **Run contract and differential tests against both implementations**: verify both the legacy/reference adapter and the modernized implementation against identical expectations.
- **Finish a vertical slice end-to-end**: migrate one complete capability (and retire its legacy branch) before opening migrations across five unrelated areas simultaneously.
- **Coordinate structural boundaries**: align any cross-module architectural shift with the architect and relevant technology specialists before widening scope.
