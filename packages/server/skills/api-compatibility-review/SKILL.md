---
name: api-compatibility-review
description: Use when auditing changes to HTTP/RPC endpoints, events, schemas, and shared TypeScript/module interfaces for backward compatibility, caller impact, and contract fidelity.
---

# API & Compatibility Review

Use this skill when reviewing changes that touch HTTP/REST/GraphQL/RPC endpoints, webhook/event payloads, CLI flags, configuration keys, or exported module signatures.

## Workflow

1. **Inventory all consumers of the modified interface**:
   - Search the entire monorepo or project (`grep` / symbol references) for every internal caller, UI client, SDK wrapper, background worker, and test fixture that consumes the changed interface.
   - Consider external or persisted consumers: saved webhooks, queued job payloads already in flight, browser tabs running slightly older frontend bundles, and external API clients.
2. **Check for breaking contract changes**:
   - **Request / Input contract**:
     - Making an optional field required without a default value.
     - Narrowing accepted enum values, types, or validation bounds without migrating existing callers.
     - Renaming or removing query parameters, headers, or body properties.
   - **Response / Output contract**:
     - Removing, renaming, or changing the type/nullability of returned fields.
     - Changing pagination structure, sorting defaults, or error status codes/codes that clients branch on.
   - **Configuration & environment defaults**:
     - Changing a default config value in a way that alters production behavior when the env var is unset.
3. **Verify error contracts and idempotency**:
   - Confirm that validation failures, missing resources, permission denials, and version conflicts return the project's standard structured error codes and HTTP statuses.
   - Verify that mutating endpoints preserve idempotency and concurrency guards (`expectedVersion`, `Idempotency-Key`).
