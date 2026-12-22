---
name: unity-game-performance-profiling
description: "Use when diagnosing Unity frame rate, hitches, CPU/GPU bottlenecks, loading stalls or target-player performance regressions."
license: MIT
metadata:
  source: https://github.com/scenario-labs/skills/blob/5429dea302ccc7edbce8ace9d5c1fb6852499540/skills/game-engines/unity/scenario-unity-performance/SKILL.md
  adaptation: Condensed and scoped for Orqestria; external helper dependencies removed.
---

# Target-Player Performance Diagnosis

Inspect Unity/package versions, pipeline, device, resolution, quality tier, build/backend and representative scene. Declare frame, loading and memory budgets and a repeatable baseline.

1. Attribute the limiting resource: main thread, render thread, GPU, I/O, synchronization or memory pressure. Wait markers and draw counts alone are not complete timing evidence.
2. Profile a representative player on target hardware where available. Use the Editor for iteration and label its overhead; account for Development Build, Deep Profile and instrumentation costs.
3. Capture steady state and spikes separately. Record warm-up, first-use compilation/loading, actor counts and identical camera/input paths.
4. Add scoped markers around expensive work and identify the largest attributable cost before changing architecture or assets.
5. Compare equivalent before/after captures, including distributions and worst-frame behavior. Preserve gameplay and visual acceptance criteria and document any deliberate quality trade-off.
6. State unavailable device/tool evidence. Do not reuse the upstream author's example speedups as measurements of this project.

Reference: [Unity Profiler](https://docs.unity3d.com/6000.0/Documentation/Manual/Profiler.html). The upstream profiling toolkit is not installed by this skill.
