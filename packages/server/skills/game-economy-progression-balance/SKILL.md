---
name: game-economy-progression-balance
description: "Use when modeling virtual game resources, sources/sinks, unlock costs, progression pacing, reward tables or safe changes to existing player progress."
---

# Resource Economies and Progression

Map virtual currencies/resources, sources, sinks, caps, unlock gates and intended session lengths. Separate authored definitions, per-player runtime state and persisted progress. This concerns game design rather than real-world investment advice.

- Express inflow/outflow with units and time assumptions. Check whether the economy reaches the intended equilibrium, inflation, scarcity or growth and identify self-reinforcing loops.
- Model representative new, returning and advanced player paths; include failure, optional activities and variance. An average reward rate can conceal impossible gates or extreme tails.
- Define reward idempotency, quantity bounds, overflow and transaction atomicity with the implementation role. Replaying events or loading saves must not grant rewards twice.
- Check unlock dependencies and soft locks with obtainable resources/abilities, including consumable keys or spendable resources. Model those as quantities when they can be consumed.
- Preserve existing saves and entitlements. For tuning changes, specify versioning/migration, grandfathering and the user-visible consequence before applying a destructive rebalance.
- Evaluate whether rewards support meaningful decisions and the core loop. Treat retention/conversion projections as hypotheses; changes to paid economies or store settings require explicit scope.

Deliver a source/sink table, progression scenarios, sensitivity analysis and known assumptions. Compare estimates with appropriately scoped play evidence before claiming the pace works.

References: Jesse Schell's [design lenses](https://schellgames.com/art-of-game-design/) and the publisher's [Game Balance overview](https://www.routledge.com/Game-Balance/Schreiber-Romero/p/book/9781315156422). This is original guidance and includes no copied book content.
