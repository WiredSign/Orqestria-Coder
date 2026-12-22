---
name: unity-game-rendering-budgets
description: "Use when diagnosing Unity render-thread/GPU time, overdraw, batching, shader variants, texture residency or quality-tier rendering budgets."
license: MIT
metadata:
  source: https://github.com/scenario-labs/skills/blob/5429dea302ccc7edbce8ace9d5c1fb6852499540/skills/game-engines/unity/scenario-unity-performance/SKILL.md
  adaptation: Condensed and scoped for Orqestria; external helper dependencies removed.
---

# Rendering Budgets and Cost Attribution

Inspect pipeline/renderer versions, active quality assets, graphics API, resolution, target GPU and representative viewpoints. Separate CPU submission cost from GPU work.

- Use Frame Debugger for pass/batch structure and appropriate GPU tools for timings. A lower draw count does not automatically mean a faster GPU frame.
- Classify pixel/fill, geometry, shadow, lighting, bandwidth, synchronization and shader-variant costs. Compare controlled changes such as resolution only to answer a specific bottleneck question.
- Verify actual batching/instancing eligibility and coverage in the installed pipeline. SRP Batcher, GPU instancing and GPU Resident Drawer have distinct constraints; a checkbox is not proof of use.
- Inspect transparent overlap, extra passes, depth/opaque copies and camera stacking. Preserve necessary visual/gameplay signals when proposing reductions.
- Budget texture formats/residency, mesh/LOD transitions, shadows and post-processing for target tiers. Coordinate asset changes with the relevant art role rather than globally rewriting content.
- Separate shader compilation/warm-up hitches from steady-state GPU cost. Keep variant stripping tied to supported content and graphics APIs.

Compare identical camera, scene, device and quality settings before/after, including image output. Report CPU/GPU timings and remaining target limitations.

Reference: [Unity rendering optimization](https://docs.unity3d.com/6000.0/Documentation/Manual/OptimizingGraphicsPerformance.html). Version-specific upstream examples require verification in the actual pipeline.
