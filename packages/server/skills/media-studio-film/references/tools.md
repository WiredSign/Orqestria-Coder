# Current Orqestria tool routing

The current run's MCP tool list and input schemas are authoritative. Skill names describe guidance; MCP tool names are callable operations. A skill does not install or grant access to a tool.

| Need | Tool or capability | How to use the result |
| --- | --- | --- |
| Check setup | orqestria_media: media_connections | Read safe status; enabled Flow does not prove login. |
| Missing provider | media_request_connection with provider gemini, flow or flow-music | Show the secure chat card; never ask for a key in chat. Recheck after setup. |
| Narration | speech_generate with text, voice and optional style/languageCode | Use the returned local WAV; do not invent word timings. |
| Video | flow_open with provider video | Keep its returned tab reference. |
| Music | flow_open with provider music | Use the same scoped browser workflow on Flow Music. |
| Inspect | flow_snapshot with tab | Use current element refs from the visible page. |
| Fill or operate | flow_action with tab, action and relevant fields | Follow the schema and built-in approvals; refresh the snapshot after changes. |
| Login or challenge | flow_handover with tab and reason | The person handles authentication; never enter credentials. |
| Save media | flow_download with tab, current ref and reason | Use the returned local path, bytes and MIME type, not a guessed asset URL. |
| Graphics, mix, render | Motionmaxxing local scripts, if installed | Read its skill and script help; preserve its seek/render contract. |
| Still images or transcription | Separately available tools only | These are not supplied by this media MCP; check actual capabilities. |

Never translate legacy examples into nonexistent flow_chat, flow_list_media, music_generate or media_assemble calls. Do not use credentials, arbitrary page evaluation or old CDP helpers to work around unavailable tools. Provider operations and approvals use existing runtime controls; this guide adds no extra approval ceremony.
