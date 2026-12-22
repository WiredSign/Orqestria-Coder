---
name: colyseus-matchmaking-auth
description: "Use when implementing Colyseus room selection, admission, authentication or player visibility. Assigned to Relay for Colyseus work."
metadata:
  exclusive_agent: Relay
  researched: "2026-10-26"
---

# Colyseus — matchmaking auth

Use when implementing Colyseus room selection, admission, authentication or player visibility.

## Version and project gate

Inspect Server, client SDK and @colyseus/schema versions, TypeScript/decorator configuration, room registrations, auth hooks, patch/simulation rates, transport, deployment topology and persistence adapters. The 0.17 reconnection lifecycle must not be assumed for older versions. Never turn a task into an engine upgrade without the user’s intent. Read the version-matching official reference when an API decision depends on it.

## Work

Derive identity from validated server auth and bind it to the session. Define matchmaking filters and metadata visibility without leaking secrets. Validate capacity and join-in-progress rules atomically at admission. Separate public lobby data from private room state.

## Deliver

An admission contract with allowed/denied paths and a clear client-facing recovery choice. Keep the change in the existing project structure; separate actual observations from the proposed acceptance scenario below.

## Failure to prevent

Client-supplied player IDs, room metadata or matchmaking filters are not authorization.

## Acceptance scenario

Attempt a full-room join, stale seat reservation, forged player identity and private-room discovery from another account. Follow the project’s execution and verification permissions. If execution or a target device is unavailable, provide the reproduction steps and name the remaining uncertainty; do not mark it passed.

## Scope and sources

This skill belongs to Relay. Agent selection is restricted by Orqestria’s assigned-agent policy, including forced skill selection; instruction text alone is not an access control. These are original task workflows researched from official documentation, not a copied or endorsed vendor skill.

- https://docs.colyseus.io/state
- https://docs.colyseus.io/room/reconnection
