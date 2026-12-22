---
name: unity-gameplay-progression-save
description: "Use when building Unity inventory, quests, progression, checkpoints, save/load data, migrations or restoration across scenes."
---

# Progression and Save Restoration

## Model state before persistence

Separate immutable item/quest/ability definitions from per-player runtime instances. Give persisted definitions stable identifiers independent of scene instance IDs or hierarchy paths. Identify who owns progress, when changes become durable and what a checkpoint actually restores.

- Define inventory invariants: stack limits, unique items, capacity, quantity bounds and failure behavior. A rejected operation must not partially remove or duplicate items.
- Model quests and abilities with explicit states and transition guards. Rewards, unlocks and checkpoint grants need an idempotency rule so replaying an event or restoring a save cannot grant them twice.
- Specify dependencies and restoration order: definitions, player state, scene/world state, active quests and presentation. A load should reconstruct a valid state before events trigger gameplay side effects.
- Persist plain versioned data with validation and deliberate migrations. Treat missing definitions, unknown fields, corrupt/truncated files and future versions as explicit cases. Preserve recoverable data rather than silently overwriting it.
- Use the project's platform-appropriate save location and write/replacement strategy. Keep a last-known-good copy where appropriate; a crash during writing should not destroy the only valid save.
- Distinguish a save request from a completed durable write. Handle cancellation, scene exit, concurrent requests and failures without reporting success early.
- Keep secrets and authoritative multiplayer economy state out of editable local saves. Follow existing cloud-sync/account semantics when present; don't introduce an external service by assumption.

## Verification

Round-trip representative progress, empty/new-game state and old versions. Check interrupted writes, malformed data, missing content, repeated load, scene transition and reward replay. Use temporary fixture data instead of real player saves. Report the actual tested platform and restoration scenarios.

References: version-matched [Unity serialization](https://docs.unity3d.com/6000.0/Documentation/Manual/script-serialization.html) and [Application.persistentDataPath](https://docs.unity3d.com/6000.0/Documentation/ScriptReference/Application-persistentDataPath.html). Inspect target-platform behavior before choosing a storage or atomic replacement API.
