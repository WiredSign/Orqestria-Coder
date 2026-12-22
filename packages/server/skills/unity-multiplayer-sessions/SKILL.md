---
name: unity-multiplayer-sessions
description: "Use when implementing Unity multiplayer session discovery, lobby/relay integration, join readiness, cancellation, reconnect or session cleanup."
license: MIT
metadata:
  source: https://github.com/nice-wolf-studio/unity-claude-skills/blob/a149d3e995420432f52b0899092daa4b069f441f/skills/unity-multiplayer/SKILL.md
  adaptation: Condensed and scoped for Orqestria; external helper dependencies removed.
---

# Sessions, Joining and Cleanup

Inspect installed Multiplayer Services SDK, authentication and transport packages, existing environments and hosting model. Use configured service abstractions rather than adding another account/backend by assumption.

- Model create/search/join/leave and their cancellation as explicit states. A lobby entry is not proof that the gameplay server is ready or reachable.
- Bind asynchronous results to a request/session lifetime. A cancelled join returning later must not reconnect the user or overwrite a newer session.
- Define retries, timeouts, stale listings, full/closed sessions, duplicate join requests and authorization failures. Avoid unbounded retry loops or silently changing the selected region/server.
- Preserve user/session identity across supported reconnect paths; validate resume credentials and state freshness through the configured backend.
- On disconnect/leave/shutdown, release listeners, heartbeats, transport state and owned session resources. Distinguish membership cleanup from destroying an entire shared session.
- Treat Relay, Lobby and session APIs as versioned and potentially billable. Inspect quotas and environment configuration; do not create cloud resources, accept terms or enable paid capacity without authorization.

Verify cancel-during-join, a stale/full session, transport failure after lobby success, repeated leave and reconnect. Record which services were real, mocked or unavailable.

Reference: [Unity multiplayer documentation](https://docs.unity.com/en-us/multiplayer), matched to installed SDKs.
