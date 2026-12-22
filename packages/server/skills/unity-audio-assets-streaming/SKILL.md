---
name: unity-audio-assets-streaming
description: "Use when choosing Unity audio import, compression, streaming, preload or clip residency settings for target memory and playback latency."
license: MIT
metadata:
  source: https://github.com/nice-wolf-studio/unity-claude-skills/blob/a149d3e995420432f52b0899092daa4b069f441f/skills/unity-audio/SKILL.md
  adaptation: Condensed and scoped for Orqestria; external helper dependencies removed.
---

# Audio Assets, Import and Streaming

Record source formats, clip duration, repetition, simultaneous voices, target platform and current import overrides. Preserve source/licensing provenance and scope importer changes to the relevant assets.

- Choose Decompress On Load, Compressed In Memory or Streaming from duration, concurrency, memory, decoder CPU and latency requirements. A short UI cue and a long music stem need different trade-offs.
- Verify the effective platform compression/sample-rate/channel settings; source file size alone does not describe player memory or decode cost.
- Coordinate preload/background loading and actual load-state checks with scheduling. Do not report playback readiness merely because an asynchronous request was started.
- For streamed/adaptive music, prepare enough data before the musical boundary and handle I/O stalls/cancellation. Compare memory savings with per-stream and decoder overhead.
- Preserve seamless-loop boundaries and transition alignment when resampling or recompressing. Listen after import and in a target player; waveform markers alone are insufficient.
- Use repeatable scoped rules or previews for batch changes, keeping authored overrides and GUIDs intact. Avoid reimporting the entire library to repair one clip.

Verify first playback, repeated use, scene unload/reload, many simultaneous voices and memory return. Report target format, load type, measured residency and audible results separately.

Reference: [Unity audio import settings](https://docs.unity3d.com/6000.0/Documentation/Manual/class-AudioClip.html).
