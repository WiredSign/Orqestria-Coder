---
name: unity-jobs-burst-optimization
description: "Use when evaluating or implementing Unity Jobs, Burst, NativeContainers or data-layout changes for a measured CPU bottleneck."
license: MIT
metadata:
  source: https://github.com/nice-wolf-studio/unity-claude-skills/blob/a149d3e995420432f52b0899092daa4b069f441f/skills/unity-ecs-dots/SKILL.md
  adaptation: Condensed and scoped for Orqestria; external helper dependencies removed.
---

# Jobs, Burst and Data Layout

Inspect installed Burst/Collections/Entities versions, target backend and a measured CPU workload. Jobs, Burst and Entities are separate choices; do not migrate the whole project to DOTS for a local hot loop.

- Identify data ownership, dependencies and the computation that can safely run away from Unity's main-thread object APIs. Keep unsupported managed references and APIs out of job code.
- Prefer reducing work and improving contiguous access before parallelizing. Choose data layout from access patterns and measure cache behavior, scheduling and synchronization overhead.
- Declare job dependencies and NativeContainer access correctly. Do not disable safety restrictions merely to suppress a conflict; resolve the actual ownership/race contract.
- Choose allocators and disposal by lifetime, including cancellation, scene unload and exception paths. Complete outstanding work before disposing memory it uses.
- Preserve numeric and gameplay requirements when changing vectorization, floating-point settings or parallel reduction order. A fixed random seed alone does not establish cross-platform determinism.
- Compare a sufficiently large representative workload; small jobs and immediate Complete calls can add overhead without useful concurrency.

Verify outputs against the existing implementation, dependency/lifetime behavior and target-player timing when tooling permits. Report package/backend constraints and what remained on the main thread.

References: installed [C# Job System](https://docs.unity3d.com/6000.0/Documentation/Manual/JobSystem.html) and [Burst](https://docs.unity3d.com/Packages/com.unity.burst@1.8/manual/index.html) documentation.
