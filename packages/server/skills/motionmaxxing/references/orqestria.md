# Orqestria media pipeline

This document is model input. Motionmaxxing adds motion design, deterministic HTML rendering and render review. Orqestria supplies the separate built-in orqestria_media MCP for Flow video, Flow Music and Gemini narration. The skill itself does not authenticate Google or supply credentials.

## Provider routing

- Discover tools actually assigned to the current agent/project before using them. A skill mentioning a tool is not evidence of an active MCP connection.
- Check orqestria_media.media_connections first. If Gemini, Flow or Flow Music is missing, call media_request_connection with gemini, flow or flow-music. The person can configure it in the secure chat card or Integrations; never ask them to paste credentials into chat. Recheck status after they connect.
- For Google Flow footage or Flow Music, use flow_open with provider video or music, then flow_snapshot and current element references with flow_action. Use flow_handover for Google authentication/challenges. Respect built-in approvals for generation and downloads, and explicit credit budgets. An enabled integration is not proof of a signed-in Google session. Use flow_download to capture a completed media file into the project; do not claim download success from a clicked button alone.
- For narration, use speech_generate (Gemini TTS), with text, voice and optional style/languageCode. Its Gemini API key stays in protected local connection storage, never in prompts, source files, generated HTML or logs. Keep the returned WAV as an input asset. Speech transcription/word timing is a separate step; do not invent timestamps.
- When a provider is unavailable, use supplied clips/audio or report the missing connection. Do not fabricate music_generate or any other tool that is absent from the current tool list.
- ElevenLabs scripts/voice.py is an optional alternative only when the user selected it and authorized generation. Missing ELEVENLABS_API_KEY does not block Gemini speech or existing audio. Provider availability is distinct from quota and billing availability.
- Use media_place_narration / media_mix_audio if connected, or scripts/mix.py on existing files. Choose one final audio mix; do not apply ducking/normalization twice. Read each tool's schema before calling it.

## Files and rendering

Create an owned folder such as film/<run-id> in the project. Preserve original clips/audio and previous exports. Copy the entire runtime/ directory beside index.html; its relative imports, fonts and license files must travel together.

Motionmaxxing exposes window.__seek(t), window.__duration and window.__timelines.main. Its scripts/render.mjs understands that contract:

```sh
node "$SKILL/scripts/render.mjs" film/<run-id>/index.html film/<run-id>/final.mp4 --audio film/<run-id>/audio/mix.wav
python3 "$SKILL/scripts/look.py" film/<run-id>/final.mp4 --expect 20 --expect-audio
node "$SKILL/scripts/lint.mjs" film/<run-id>/index.html
```

Replace the illustrative duration and paths with the actual plan. Read --help for output and review options. Omit --audio and --expect-audio only for a deliberately silent brief. The media-studio media_render_html tool instead expects window.frame(t); do not feed the composition to it without an explicit adapter and a verified sample. Use Motionmaxxing's own renderer by default, then media_assemble if separate footage needs assembly.

## Verification and limitations

Check Node, Python, Chrome, ffmpeg/ffprobe and required Python modules without printing credentials. Upstream scripts/providers.sh probes other optional CLIs and local configuration; it is not necessary to run it just to render supplied assets.

Treat upstream references/taste as examples, never as stored preferences of the current user. Do not use upstream showcase brands in a real advertisement. Do not copy references to unavailable private study material as evidence.

Upstream render scripts may overwrite output paths: use fresh output folders. G1/G4 require human/visual inspection. Never turn a missing tool, failed generation, missing audio or skipped gate into a passing result. Keep actual errors and the next required action visible.
