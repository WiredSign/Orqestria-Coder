---
name: unity-network-latency-recovery
description: "Use when reproducing Unity multiplayer jitter, packet loss, desynchronization, reconnect failures, late-join bugs or host/server loss."
license: MIT
metadata:
  source: https://github.com/nice-wolf-studio/unity-claude-skills/blob/a149d3e995420432f52b0899092daa4b069f441f/skills/unity-multiplayer/SKILL.md
  adaptation: Condensed and scoped for Orqestria; external helper dependencies removed.
---

# Latency, Desync and Recovery

Record topology, client/server versions, scene, player count, transport settings and the observed timeline. Trace connection/session identity, ticks, input acknowledgements, replicated state and ownership changes without logging credentials.

- Vary latency, jitter, loss and disconnects deliberately with available network tooling; label simulation and real remote runs separately.
- Distinguish delayed presentation, an invalid authority change, a missing reliable event and persistent state divergence. Compare the same entity/tick rather than unrelated screenshots.
- Check stale/out-of-order data, timeouts, retransmission and buffered inputs. Bound reconciliation/retry work and retain actionable failure reasons.
- Reconnect only through the implemented resume contract. Prevent duplicate players, repeated rewards and leftover subscriptions from an earlier connection.
- Host migration and seamless recovery are features to verify in the chosen stack, not automatic properties of multiplayer. If unsupported, provide an explicit return/rejoin path.
- Measure bandwidth/CPU at realistic participant counts; server waiting or transport batching can dominate symptoms that look like gameplay lag.

Reproduce late join during a scene change, loss during an important action, cancelled reconnect and server/host exit. Report traces and actual recovered state.

Reference: [snapshot interpolation](https://gafferongames.com/post/snapshot_interpolation/) and the installed Unity transport/netcode tools. Do not claim production reliability from localhost alone.
