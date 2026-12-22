---
name: motionmaxxing
description: Use when creating, rendering, storyboarding or reviewing motion graphics, promo videos, animated titles, kinetic typography, product films or reklámfilm / animált videó / Werbefilm. Build seek-safe HTML films with local Chrome and FFmpeg; combine existing Flow clips and Gemini narration when available.
source: https://github.com/Tejashmakwana/motionmaxxing/tree/8c8ec0f2a6f6c9a0da15cd24f7b1298ab298368c
license: Apache-2.0 (bundled components retain their own licenses; see NOTICE)
---
# Motionmaxxing for Orqestria

Modified for Orqestria: this compact entry point keeps the production protocol outside the prompt budget and uses the project's selected media providers. Resolve every path below from this skill's folder, not the shell working directory. Write outputs inside the current project, never inside the installed skill.

1. Read [Orqestria integration](references/orqestria.md) first, then [the production protocol](references/upstream-skill.md). All paths inside the upstream protocol are relative to this skill's root, even though the protocol is stored in references/. Upstream taste notes describe the author's examples, not this user's preferences; the user's brief and project instructions take precedence.
2. Inspect the actual brief, duration, aspect ratio, brand assets and available media. Read references/judgment.md and references/tools.md as needed. Do not invent proof, brand assets, metrics, provider availability or approvals.
3. Write film/STORYBOARD.md: idea, real evidence, shot sequence, frame timing, transitions and audio sources. Preserve the user's existing approval and budget; ask only for missing decisions that materially block production.
4. Copy templates/film.html and the runtime/ folder into an owned project output folder. GSAP is not shipped: fetch it into the copy with `npm pack gsap@3.12.5` and extract package/dist/gsap.min.js to runtime/vendor/. Build a deterministic timeline with runtime/motion.js; use local assets. Render a short sample before the full film with scripts/render.mjs. This is a local renderer, not an MCP server.
5. Use the built-in orqestria_media MCP for Flow footage, Flow Music and Gemini speech. Check connection status and request the secure setup card when needed. Mix the downloaded audio with scripts/mix.py or a separately connected audio mixer. Existing audio files also work. No ElevenLabs key is needed to render or to use Gemini audio. Never silently replace a requested provider or generate a silent final when narration was requested.
6. Run scripts/look.py on the rendered movie and scripts/lint.mjs on the composition. Inspect contact sheets and representative frames. Report computed gates and visual judgments separately; scripts alone do not prove design quality. See references/upstream-skill.md for gate definitions.
7. Deliver the playable MP4, editable HTML/assets, storyboard and film/NOTE.md with actual checks, provenance and remaining limitations. Preserve source inputs and earlier outputs in versioned project folders.

Runtime prerequisites: Node.js 22+, Chrome, FFmpeg/ffprobe and Python 3; NumPy/Pillow for tools that import them. CHROME_PATH can select a Chrome executable. macOS/Linux are upstream targets; do not claim Windows support without running its prerequisites and render checks. Do not install dependencies or modify provider accounts just because an upstream example suggests doing so.

See UPSTREAM.md, LICENSE and NOTICE for the pinned source and third-party notices. The rendering runtime needs GSAP (fetched per project under GreenSock's terms) and contains Three.js, opentype.js and Inter with their respective licenses.
