---
name: unity-npc-behavior
description: "Use when implementing Unity NPC decisions, finite-state machines, behavior trees, utility AI, patrol/combat behavior, action interruption or difficulty rules."
---

# NPC Decisions and Behavior

## Choose the smallest decision model

Read project instructions, Unity/package versions, existing NPC code, movement/animation authority and networking rules. Define player-facing scenarios and what each NPC may know. Reuse the current architecture unless the task calls for replacing it. A small FSM is often sufficient; use behavior trees, utility scoring or planning when the actual decision complexity warrants them.

## Decision contracts

- Separate perception and memory from decision making, action execution, steering and locomotion. Actions consume known facts and issue motor commands instead of directly competing with the movement controller.
- Specify states/actions, entry and exit behavior, guards, priorities, interruption, cooldowns and failure results. A task that never completes or cancels can stall an entire behavior tree.
- For utility decisions, document considerations, normalization, invalid choices, tie handling and fallback. Add hysteresis/commitment where needed so small score changes do not cause rapid oscillation.
- Give targets explicit validity and memory expiry. Handle death, despawn, pooling, scene changes and stale references. Cancellation must release reservations, subscriptions and motor commands.
- Define fairness: reaction delay, line of sight, hearing, last-known position, attack telegraphs and permitted shared knowledge. Do not silently grant omniscient player tracking.
- Bound decision frequency and expensive work. Check the intended crowd size and avoid synchronized spikes; optimize from traces, not assumptions.
- Unity Behavior and other frameworks are optional dependencies. Check the installed version before choosing graph APIs; do not claim a graph exists or hand-edit its serialized representation without verified tooling.

## Verify and explain

Expose current state/action, transition reason, known target, memory age and relevant scores. Exercise idle/patrol, detection, pursuit, attack, target loss, interrupted action and recovery. Use controlled randomness for reproduction; do not claim fairness or believability from compilation alone.

References: version-matched [Unity Behavior](https://docs.unity3d.com/6000.0/Documentation/Manual/com.unity.behavior.html), Craig Reynolds's [action-selection/steering/locomotion model](https://www.red3d.com/cwr/steer/gdc99/) and Dave Mark's [utility architecture overview](https://www.intrinsicalgorithm.com/techs.php). These are design references, not required libraries. Inspect relevant [official Unity agent skills](https://github.com/Unity-Technologies/skills) before proposing additional tools. LLM inference or ML training is a separate explicitly authorized feature, not a prerequisite for NPC AI.
