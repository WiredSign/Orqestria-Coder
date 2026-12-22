---
name: type-safety-contracts
description: Use when replacing untyped maps, any/mixed escapes and implicit runtime assumptions with explicit boundary parsing, discriminated unions and domain types.
---

# Type Safety & Contract Improvement

Legacy code often passes untyped dictionaries, `any`/`unknown`/`mixed` payloads, nullable flags and stringly-typed status codes through deep call chains, forcing every function to guess what shape its inputs have or to repeat defensive checks. Strengthening types and contracts turns implicit runtime assumptions into compile-time and boundary-enforced guarantees.

## 1. Parse, Don't Validate at System Boundaries

Follow Alexis King's principle: validate untrusted external data once at the perimeter and parse it into a precise, trusted internal representation.

- **Identify untrusted boundaries**: HTTP request bodies/queries, CLI arguments, environment variables, `JSON.parse` outputs, database JSON columns, webhook payloads, IPC messages and third-party API responses.
- **Validate at the edge**: use the project's established schema validator or boundary parser to check required fields, types, ranges and defaults immediately upon entry, returning a narrow, well-typed value or a structured validation error.
- **Eliminate redundant interior defensive clutter**: once core domain functions receive a validated type, they no longer need defensive `typeof x === 'string'` checks on every line.

## 2. Make Illegal States Unrepresentable

Replace ambiguous combinations of optional fields and boolean flags with explicit state modeling:

- **Discriminated (Tagged) Unions**: instead of `{ status: string; data?: T; error?: Error; isLoading?: boolean }` where `isLoading: true` and `error: Error` can coexist accidentally, model mutually exclusive states explicitly:
  - `{ status: 'idle' } | { status: 'loading' } | { status: 'success'; data: T } | { status: 'error'; error: AppError }`.
- **Replace Primitive Obsession at Key Seams**:
  - Distinguish domain identifiers (`UserId`, `WorkspaceId`, `TaskId`), units (`DurationMs`, `AmountCents`) and constrained enums so arguments cannot be swapped accidentally.
  - Replace magic strings and numeric flags with explicit literal unions, enums or named constants exported from a single source of truth.
- **Explicit Nullability**: distinguish clearly between "value not loaded yet", "value intentionally empty (`null`)" and "field omitted (`undefined`)".

## 3. Incremental Type Tightening & Anti-Slop Type Evidence

Never silence type errors with blanket `@ts-ignore`, `as any` or unchecked type assertions that lie to the compiler:

1. **Tighten from the leaves or boundaries inward**: start with leaf utilities, data parsers and return types — inferred return types naturally propagate stronger types to callers.
2. **Use function overloads or default type parameters temporarily**: when tightening a widely used shared helper, keep backward-compatible call signatures while migrating call sites in batches.
3. **Honest narrowing**: when dealing with genuinely dynamic or legacy values (`unknown`), write small, reusable type guards or assertion helpers that verify the runtime shape before narrowing the type.
4. **Preserve known type evidence (`no-widen-then-assert`)**: never widen a known value to `unknown`, `object` or `Record<string, unknown>` only to cast it back later; use `satisfies Record<...>` instead of broad type annotations so literal keys and narrow types survive. Keep `unknown` / `Promise<unknown>` returns and untyped `Record<string, unknown>` dictionaries at external boundaries rather than internal APIs.
5. **No chained casts & justify unavoidable assertions**: never chain assertions (`as unknown as T` or `as object as T`) to fabricate compiler evidence; when a single non-`const` assertion is genuinely required, document the invariant beside it (`// SAFETY: <why runtime shape holds>`).
6. **Verify runtime parity**: remember that static types are erased at runtime in TypeScript/Python/PHP hints; any contract crossing an external I/O boundary must pair static types with runtime validation if the input is not already guaranteed.
