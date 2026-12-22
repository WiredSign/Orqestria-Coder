---
name: unity-audio-mixers-music
description: "Use when implementing Unity AudioMixer categories, snapshots, ducking, volume settings, adaptive music layers or beat-aligned segment transitions."
license: Apache-2.0
metadata:
  source: https://github.com/gamedev-skills/awesome-gamedev-agent-skills/blob/184b72be02884f782a0058f2eeae2ce4277453e4/skills/disciplines/audio-design/SKILL.md
  adaptation: Condensed and scoped for Orqestria; external helper dependencies removed.
---

# Mixers and Adaptive Music

Inspect the current mixer/middleware, exposed parameters, source routing and musical structure. Define how gameplay intensity and player settings combine.

- Separate stable player category gain from temporary ducking/snapshot/music automation. Returning from a transition must not erase the user's chosen volume.
- Use the documented linear-versus-decibel semantics and provide a real mute path. Choose gain curves from intended control behavior; avoid passing a raw slider value as dB by accident.
- Route voice, music, effects, ambience and UI according to the project's needs. Verify actual outputs so unassigned sources do not bypass category controls.
- For ducking, define trigger, attack/release and priority, checking overlapping dialogue and effects. Use the existing mixer's supported sends/effects or a clearly owned automation layer.
- Choose vertical stems, horizontal segments or a hybrid for adaptive music. Define musical boundaries and schedule against the supported audio clock, including preload and crossfade behavior.
- Handle rapid state changes, pause, scene handoff and cancellation without duplicated loops or abandoned sources. Preserve headroom and listen on intended devices.

Verify menu volume persistence, overlapping duck requests, repeated combat/exploration transitions and musical alignment. Loudness targets depend on project/platform requirements; copied example constants are not universal standards.

Reference: [Unity AudioMixer](https://docs.unity3d.com/6000.0/Documentation/Manual/AudioMixer.html). Upstream engine-neutral examples must be adapted to the installed audio stack.
