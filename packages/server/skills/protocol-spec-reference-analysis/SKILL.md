---
name: protocol-spec-reference-analysis
description: Use when analyzing RFCs, open standards, wire protocols, and reference implementations to map normative requirements, state machines, edge cases, interoperability gaps, and differential conformance harnesses.
---

# Protocol, Specification & Reference Implementation Analysis

When integrating with a standard protocol or reimplementing an existing engine/system (e.g., OAuth/OIDC, WebSockets, SSE, JSON-RPC, MCP, LSP, OpenTelemetry, Git wire protocol, Webhook signatures, or a game/simulation/language runtime), reading a summary post is never enough. Combine the formal specification with battle-tested reference implementations and executable differential harnesses.

## Workflow

1. **Map normative requirements (`MUST`, `SHOULD`, `MAY`)**:
   - Read the primary specification (IETF RFC, W3C spec, official protocol schema, or canonical reference source) for the exact target version.
   - Extract:
     - **Message framing, binary layout & encoding**: Headers, byte order, content types, character encoding, delimiter rules, deterministic PRNG/seed rules, and maximum payload limits.
     - **State machine & handshake**: Connection setup, authentication/negotiation, tick/step ordering guarantees, heartbeats/keep-alives, and graceful teardown.
     - **Error & retry semantics**: Standard error codes, idempotency guarantees, backoff headers (`Retry-After`), and partial failure handling.
2. **Compare the spec against reference implementations**:
   - Real-world interoperability depends on de facto behaviors not obvious from prose. Inspect 1–2 canonical reference implementations and their conformance test suites:
     - How do they handle malformed frames, boundary overflows, half-open connections, clock skew, or out-of-order messages?
     - Where do popular clients, servers or engines deviate from strict prose compliance?
3. **Design Differential Testing Harnesses & Conformance Vectors**:
   - Extract golden test vectors and design subsystem-scoped **differential harnesses** that execute the reference implementation and the target implementation side-by-side on identical seeds, packets, and state transitions, asserting byte-for-byte or state-for-state parity and surfacing any open user-visible gaps.
4. **Evaluate library vs. direct protocol implementation**:
   - If the wire protocol is a simple subset over existing primitives (e.g., JSON-RPC 2.0 over `stdio` or HMAC-SHA256 webhook verification), a small typed implementation using standard runtime crypto/streams is often safer and easier to debug than a heavy third-party SDK.
   - If the protocol has complex cryptographic, state-machine, or edge-case surface (e.g., OAuth2 PKCE/OIDC token validation, HTTP/2 framing, CRDT sync), strongly prefer a vetted, conformance-tested library.
5. **Produce a protocol integration & parity contract**:
   - Document supported version(s), frame schemas, timeout/retry rules, security validations, differential harness coverage, and any intentional deviations or open gaps.
