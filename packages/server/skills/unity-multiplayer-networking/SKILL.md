---
name: unity-multiplayer-networking
description: "Use when planning or implementing Unity multiplayer topology, authority, network object lifetime and networking package integration."
license: MIT
metadata:
  source: https://github.com/nice-wolf-studio/unity-claude-skills/blob/a149d3e995420432f52b0899092daa4b069f441f/skills/unity-multiplayer/SKILL.md
  adaptation: Condensed and scoped for Orqestria; external helper dependencies removed.
---

# Multiplayer Networking Contracts

Inspect Unity version, installed netcode/transport packages, topology, platforms and hosting constraints. Preserve the current stack; GameObjects, Entities and distributed-authority solutions have different contracts.

1. Record who owns input, simulation, spawning, persistent state and presentation. Separate a client request from an accepted authoritative result.
2. Define network object identity, ownership transfer, visibility and despawn behavior. Clear callbacks and pending actions when objects disconnect, unload or return to a pool.
3. Distinguish connection, authentication, session membership, player spawn and scene readiness. Each can succeed or fail independently; avoid reporting readiness from transport connection alone.
4. Use supported package APIs and serialization types. Read installed package docs before choosing RPC attributes, network variables or prediction features; version-2 examples are not universal across releases.
5. State delivery, ordering, frequency and payload limits for each message. Keep continuous state separate from one-shot events and define late-join reconstruction.
6. Check multiple participants under representative latency/loss, reconnect and server/host termination. Label local-host evidence and report what actually ran.

References: [Unity NGO](https://docs.unity3d.com/Packages/com.unity.netcode.gameobjects@2.7/manual/index.html) and [Gaffer on Games](https://gafferongames.com/). Select package documentation matching the project. Cloud setup, paid servers and public exposure require the user's authorization.
