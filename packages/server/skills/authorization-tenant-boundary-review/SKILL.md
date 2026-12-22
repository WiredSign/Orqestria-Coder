---
name: authorization-tenant-boundary-review
description: Use when auditing code changes for server-side authentication, role/ownership authorization, field-level access control, and strict workspace/tenant isolation across queries and mutations.
---

# Authorization & Tenant Boundary Review

Use this skill during specification and code review to verify that every read, write, list, export, and background operation enforces identity, workspace membership, and action permissions on the server.

## Workflow

1. **Check the three-part access control invariant on every entry point**:
   - Verify that every new or modified route, RPC handler, or job checks:
     1. **Authentication**: Who is the caller?
     2. **Tenant / Workspace scope**: Does the caller belong to the active workspace, and does the target resource belong to that exact same workspace (`WHERE id = ? AND workspace_id = ?`)?
     3. **Action & resource permission**: Does the caller's role, ownership, or approval state permit this specific operation on this specific resource state?
2. **Spot Indirect Object Reference (IDOR) and cross-tenant leaks**:
   - Check nested IDs in request bodies (`projectId`, `assigneeId`, `parentId`, `attachmentId`, `templateId`): never verify only the top-level URL parameter while allowing the body to link or copy a record belonging to another tenant!
   - Check list, search, aggregation, and export queries to ensure every query is scoped by `tenant_id` / `workspace_id`.
   - Check cache keys, pub/sub channels, and SSE/WebSocket streams to ensure events for Tenant A are never broadcast to connections held by Tenant B.
3. **Verify field-level and state-dependent restrictions**:
   - Confirm that read-only or restricted fields (e.g., `role`, `status`, `approvedBy`, `internalNotes`, `priceOverride`) cannot be mass-assigned by standard users on create/update endpoints, and sensitive fields are stripped from unauthorized responses.
   - Route deep policy-engine or cryptographic security questions to the authorization and security specialists.
