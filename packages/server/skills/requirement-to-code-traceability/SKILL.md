---
name: requirement-to-code-traceability
description: Use when building and verifying explicit traceability between accepted requirements, the code paths that implement them, and the tests that prove them, spotting unbuilt rules or unrequested behavior changes.
---

# Requirement-to-Code Traceability

Use this skill to verify that the implemented code actually fulfills the accepted specification — neither dropping required business rules nor introducing unrequested behavior changes.

## The Three-Way Traceability Matrix

For every work item, map each requirement across three columns:
$$\text{Requirement / Acceptance Criterion} \longrightarrow \text{Implementing Code Path(s)} \longrightarrow \text{Verifying Test(s)}$$

## Workflow

1. **Map every acceptance criterion to its exact implementation**:
   - Walk through the brief and specification item by item:
     - **Fully implemented**: Identify the exact functions, handlers, UI states, and database queries enforcing the rule.
     - **Partially implemented**: E.g., enforced in the UI button state, but missing from the backend API endpoint or background worker.
     - **Missing / Stubbed**: Left unimplemented, hardcoded, or behind an unreachable branch.
2. **Trace reverse from the diff back to requirements**:
   - For every non-trivial behavioral change in the diff, ask: *"Which accepted requirement or bugfix requires this change?"*
   - Flag **unrequested behavioral changes** (silent changes to existing defaults, altered API response shapes, modified sorting/filtering semantics, or weakened validation) that were not authorized by the specification.
3. **Verify happy, error, and boundary paths in code**:
   - Confirm the code handles not only the nominal path, but also the specified rejection paths, permission denials, empty states, and boundary values.
4. **Link each requirement to its verification evidence**:
   - Check whether each acceptance criterion has a corresponding test assertion that exercises the real code path and would fail if that requirement were broken.
   - Explicitly list any acceptance criterion that is implemented in code but currently lacks automated test coverage.
