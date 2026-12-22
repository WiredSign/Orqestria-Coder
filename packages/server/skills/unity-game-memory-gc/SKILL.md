---
name: unity-game-memory-gc
description: "Use when diagnosing Unity managed allocations, garbage collection, native/asset memory, leaked references, pooling or memory growth across scene transitions."
license: MIT
metadata:
  source: https://github.com/nice-wolf-studio/unity-claude-skills/blob/a149d3e995420432f52b0899092daa4b069f441f/skills/unity-performance/SKILL.md
  adaptation: Condensed and scoped for Orqestria; external helper dependencies removed.
---

# Memory Lifetime and Garbage Collection

Record Unity version, scripting backend, target memory budget and a representative load/play/unload sequence. Distinguish managed heap, native objects, texture/mesh/audio residency and reserved versus committed/resident memory.

- Attribute allocation sites and collection spikes; GC.Alloc sample duration is not the full later collection cost. Avoid treating every allocation outside a hot path as a defect.
- Compare memory snapshots at equivalent lifecycle points and inspect retainers/ownership. Repeated scene loads or pooled reuse should return to a justified steady state.
- Keep pools bounded and reset references, callbacks and async work. Pooling can reduce churn while retaining too much memory; measure both effects.
- Release resources through the APIs of their actual ownership system: Unity objects, NativeContainers, Addressables handles and external buffers have different contracts.
- Investigate event subscriptions, static collections, async continuations and domain-reload-disabled state before forcing collections or unloading assets globally.
- Use supported Memory Profiler and allocation tools and label Editor/player differences. Preserve serialized and gameplay state while changing lifetime.

Check repeated open/close, scene unload, death/respawn, pool growth and cancellation under representative load. Report bytes, ownership evidence and actual target conditions.

Reference: [Unity memory management](https://docs.unity3d.com/6000.0/Documentation/Manual/performance-memory-overview.html), using the installed Editor version.
