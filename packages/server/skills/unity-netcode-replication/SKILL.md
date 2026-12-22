---
name: unity-netcode-replication
description: "Use when implementing Unity RPCs, replicated state, network spawning, ownership changes, interpolation or client prediction/reconciliation."
license: MIT
metadata:
  source: https://github.com/nice-wolf-studio/unity-claude-skills/blob/a149d3e995420432f52b0899092daa4b069f441f/skills/unity-multiplayer/SKILL.md
  adaptation: Condensed and scoped for Orqestria; external helper dependencies removed.
---

# Replication and Player Responsiveness

Identify installed netcode APIs, topology, network tick rate and the authority for each field/action. Do not assume full rollback prediction exists in a chosen package.

- Choose persistent state replication for facts a late joiner must reconstruct; use events for transient actions with explicit replay/deduplication semantics.
- Validate sender and target before applying an RPC. Keep authoritative resource/damage changes separate from speculative local effects.
- Make network spawn/despawn, ownership changes and callback registration explicit. Initial state and change notifications may follow different lifecycle paths.
- For snapshots, define timestamp/tick, interpolation delay and stale/out-of-order handling. Presentation smoothing must not overwrite authoritative physics state.
- If prediction is required and supported, retain numbered pending inputs, acknowledge processed inputs and reconcile from authoritative state. Handle non-reversible effects without replaying rewards, sounds or damage twice.
- Bound update frequency and payload size; measure actual traffic and interest/visibility behavior at intended actor counts.

Exercise a late join, changing owner, packet loss/reorder, a fast movement correction and a duplicate request. Distinguish expected visual delay from simulation divergence.

Reference: [Gabriel Gambetta's prediction/reconciliation explanation](https://www.gabrielgambetta.com/client-side-prediction-server-reconciliation.html) plus the installed Unity package documentation. Conceptual examples are not proof of a particular package feature.
