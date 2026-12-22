---
name: unity-network-authority-validation
description: "Use when implementing Unity multiplayer sender permissions, authoritative gameplay validation, object visibility or bounded network request handling."
license: MIT
metadata:
  source: https://github.com/nice-wolf-studio/unity-claude-skills/blob/a149d3e995420432f52b0899092daa4b069f441f/skills/unity-multiplayer/SKILL.md
  adaptation: Condensed and scoped for Orqestria; external helper dependencies removed.
---

# Multiplayer Authority Validation

Map trusted server/host and client responsibilities in the actual topology. Identify the authoritative owner of movement, inventory, combat, progression and spawning.

- Treat RPC/request payloads as untrusted. Validate sender identity, object ownership, session membership, target lifetime, legal state transition and permitted rate before applying an effect.
- Recompute or bound gameplay claims at the authority: distance, cooldown, resource cost, movement limits and damage eligibility. Client animation or a reported hit is not authorization by itself.
- Use supported serialization with size/count limits and reject malformed or stale requests safely. Define duplicate/sequence handling for operations that must happen once.
- Separate network visibility/interest from UI hiding; avoid sending private state to a participant merely because it is hidden visually.
- Handle ownership transfer and disconnect atomically according to the stack's lifecycle. A previous owner must not keep an effective capability after transfer.
- Keep credentials, join secrets and personal data out of diagnostic traces. Use existing platform/service authentication rather than inventing a credential scheme.

Check unauthorized sender, stale object, duplicate resource spend, excess rate, invalid state and late ownership transfer. Explain the exact enforced boundary and residual assumptions.

Reference: installed [Netcode for GameObjects](https://docs.unity3d.com/Packages/com.unity.netcode.gameobjects@2.7/manual/index.html) documentation. Network authority is a gameplay contract; never claim comprehensive anti-cheat from these checks alone.
