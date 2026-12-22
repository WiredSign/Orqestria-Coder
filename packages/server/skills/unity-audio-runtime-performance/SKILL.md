---
name: unity-audio-runtime-performance
description: "Use when diagnosing Unity audio CPU, voice virtualization, DSP timing, streaming dropouts, latency or pooled sound lifetime under load."
license: MIT
metadata:
  source: https://github.com/nice-wolf-studio/unity-claude-skills/blob/a149d3e995420432f52b0899092daa4b069f441f/skills/unity-audio/SKILL.md
  adaptation: Condensed and scoped for Orqestria; external helper dependencies removed.
---

# Audio Runtime Timing and Performance

Record Unity/audio stack version, target output, buffer settings and a representative worst-case encounter. Distinguish DSP work, decoding, streaming, source/voice management and main-thread scheduling.

- Attribute cost with supported Audio Profiler/device tools; profiling itself can add overhead. Compare identical voice counts, assets, output and scene conditions.
- Budget real and virtual voices by audible importance, distance and category. A missing sound may be a priority/virtualization issue rather than a failed gameplay event.
- Bound repeated one-shots and pooled sources, reset state on reuse and avoid per-event object creation where measurement shows churn.
- Use supported DSP scheduling for musical timing and measure end-to-end latency on the actual device where possible. Smaller buffers can trade latency for CPU and underrun risk.
- Trace dropouts through readiness, streaming/decode work, device changes and CPU contention. Do not hide a missed deadline by repeatedly restarting the clip.
- Keep audio callbacks free of unsupported main-thread Unity APIs, blocking I/O and avoidable allocation. Follow the installed middleware's threading contracts.

Verify dense overlapping events, transitions, pause/resume, output changes and sustained playback. Report listening observations, CPU/memory evidence and latency limitations honestly.

Reference: [Unity Audio Profiler](https://docs.unity3d.com/6000.0/Documentation/Manual/ProfilerAudio.html), using the project's Editor version.
