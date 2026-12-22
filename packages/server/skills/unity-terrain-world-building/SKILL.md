---
name: unity-terrain-world-building
description: "Use when creating Unity terrain, procedural environment assets, modular level kits, foliage/LOD rules or additive world chunks with repeatable authoring."
license: MIT
metadata:
  source: https://github.com/scenario-labs/skills/blob/5429dea302ccc7edbce8ace9d5c1fb6852499540/skills/game-engines/unity/scenario-unity-world-building/SKILL.md
  adaptation: Condensed and scoped for Orqestria; external helper dependencies removed.
---

# Terrain and Repeatable World Building

Inspect Unity, Terrain/ProBuilder/Splines packages, target memory budget, traversal speed and the character/camera dimensions. Establish world scale, kit grid and terrain/texture resolutions before generating detailed content.

- Keep a reproducible recipe: seed, parameters, source assets and ordered generation stages. Regeneration should preserve authored layers/overrides intentionally and avoid replacing unrelated assets.
- Persist and reference generated TerrainData, materials and prefab assets through supported Editor APIs. Preserve GUIDs and instance overrides; preview bulk placement/replacement before applying it.
- Make blockout dimensions serve movement and cameras. Check doors, steps, slopes, headroom, jump gaps and connected traversal before adding decoration; rebake and query navigation where NPCs need it.
- Use placement rules for slope, height, spacing and exclusion zones. Validate the output rather than treating noise, erosion or WFC success as proof of a playable level.
- Choose foliage representation and LOD/culling from target captures. Check alpha overdraw, shadow cost, popping, terrain tree behavior and worst viewpoints; triangle count alone is insufficient.
- Add scene streaming only where memory/loading constraints justify it. Give persistent services and shared lighting a clear owner, and bound asynchronous load/unload, activation and asset-release work.

Verify regeneration with the same seed, preservation of authored content, navigation/connectivity, coastline/world-boundary recovery and a worst-viewpoint profiling tour. Test loading in a player before claiming streaming performance.

Reference: [Unity Terrain](https://docs.unity3d.com/6000.0/Documentation/Manual/terrain-UsingTerrains.html) and installed world-authoring package docs. The upstream generation scripts are not bundled or assumed present.
