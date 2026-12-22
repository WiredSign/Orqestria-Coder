---
name: unity-platform-build-optimization
description: "Use when optimizing Unity target-player build size, loading, IL2CPP/stripping, mobile thermal budgets, Web constraints or platform quality configuration."
license: MIT
metadata:
  source: https://github.com/scenario-labs/skills/blob/5429dea302ccc7edbce8ace9d5c1fb6852499540/skills/game-engines/unity/scenario-unity-mobile/SKILL.md
  adaptation: Condensed and scoped for Orqestria; external helper dependencies removed.
---

# Platform and Build Budgets

Inspect Unity version, target platform/architecture, SDKs, scripting backend, quality tier and actual supported devices. Use current platform documentation for release-sensitive requirements; avoid copied fixed API-level or package pins.

- Measure a reproducible build and explain size by assets, duplicated dependencies, code, symbols and compression. Do not judge runtime memory from download size.
- Change stripping/code-generation settings with reflection, serialization and plugin requirements in mind. Preserve required types with the supported mechanism and check an actual target build.
- Budget startup to the first interactive frame; attribute synchronous I/O, initialization, decompression and upload work rather than simply delaying the same blocking work behind a spinner.
- For mobile, compare sustained frame time and memory on representative low-tier hardware, including thermal/background/resume behavior. A Device Simulator is not performance evidence.
- For Web, verify supported threading, graphics, memory, compression/server headers and load behavior for the actual browser/deployment setup.
- Keep signing credentials and store/environment changes separate from optimization. Do not upload, publish or modify paid platform settings without authorization.

Report build configuration, artifact sizes, startup evidence and target limitations. Preserve the agreed visuals and gameplay when changing quality tiers.

Reference: [Unity platform development](https://docs.unity3d.com/6000.0/Documentation/Manual/PlatformSpecific.html); upstream helper scripts and example target numbers are not assumed valid here.
