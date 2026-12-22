---
name: unity-interactive-audio
description: "Use when integrating Unity game audio events, AudioSources/Listeners, category routing, playback lifetime or an existing FMOD/Wwise stack."
license: MIT
metadata:
  source: https://github.com/nice-wolf-studio/unity-claude-skills/blob/a149d3e995420432f52b0899092daa4b069f441f/skills/unity-audio/SKILL.md
  adaptation: Condensed and scoped for Orqestria; external helper dependencies removed.
---

# Interactive Audio Integration

Inspect Unity version, installed middleware, output devices, audio settings, mixer hierarchy and gameplay event flow. Preserve the existing stack and distinguish authored sound assets from playback logic.

- Define event identity, source ownership, category, priority, spatial position, variation and cancellation. Avoid replaying a sound twice when an event is predicted, retried or restored from a save.
- Route playback deliberately to the existing mixer/bus structure. Preserve user category/mute preferences through scene changes and temporary effects.
- Bound simultaneous voices and source pools; reset clips, routing, spatial parameters and callbacks on reuse. A source from an old lifetime must not affect a later one.
- Coordinate listener ownership across cameras/scenes. Check pause/time-scale, background/resume, scene unload and output-device changes with the installed APIs.
- Use DSP scheduling for timing-sensitive transitions when needed. Render-frame timing and a delayed coroutine are not sample-accurate synchronization.
- Listen on representative outputs and inspect Audio Profiler evidence. Compilation and waveform metadata do not prove audible clarity or seamless transitions.

Report audible intent, routing, changed assets/settings and the exact playback/profiling evidence. Asset purchases, generation services and plugin installation require authorization.

Reference: [Unity audio](https://docs.unity3d.com/6000.0/Documentation/Manual/Audio.html), matched to the installed version.
