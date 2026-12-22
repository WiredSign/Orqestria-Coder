---
name: unity-spatial-audio
description: "Use when configuring Unity 3D sound, attenuation, listener/source relationships, occlusion, reverb zones, Doppler or an installed spatializer."
license: MIT
metadata:
  source: https://github.com/nice-wolf-studio/unity-claude-skills/blob/a149d3e995420432f52b0899092daa4b069f441f/skills/unity-audio/SKILL.md
  adaptation: Condensed and scoped for Orqestria; external helper dependencies removed.
---

# Spatial Sound and Environmental Cues

Inspect target output/headphones, world scale, listener ownership, installed spatializer and the intended acoustic behavior. Spatial blend, panning, attenuation and HRTF spatialization are distinct controls.

- Define source dimensions and motion, distance range, rolloff and category. Verify attenuation at near/far boundaries; maxDistance is not a universal hard cutoff for every rolloff mode.
- Choose mono/stereo import and spread from the authored signal and playback purpose; do not globally force all audio to mono or assume every stereo effect needs an HRTF plugin.
- Coordinate listeners with camera/character changes and additive scenes. Check actual listener position/orientation and avoid accidentally hearing two competing world perspectives.
- Implement occlusion/reverb through the installed system with bounded scene queries and smoothing. A single ray or volume transition is an approximation; test doors, walls and multiple sources.
- Use Doppler and velocity updates deliberately for the target game and motion scale. Teleports, pooled reuse and mismatched update timing can produce unintended pitch shifts.
- Preserve essential gameplay cues across speaker/headphone and accessibility settings; position alone should not be the only way to understand a required event.

Listen while moving/rotating through representative scenes and check CPU/voice counts. Distinguish a simulated acoustic approximation from measured/approved spatial output.

Reference: [Unity AudioSource](https://docs.unity3d.com/6000.0/Documentation/Manual/class-AudioSource.html) and the installed spatializer documentation.
