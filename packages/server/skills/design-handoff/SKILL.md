---
name: design-handoff
description: Use when creating or consuming developer specifications from supplied or approved designs: layout, tokens, components, states, interactions, responsive behavior and acceptance checks.
source: https://github.com/anthropics/knowledge-work-plugins/blob/2d6f7e22dd25593f0f748010430ef86f19659735/design/skills/design-handoff/SKILL.md
license: Apache-2.0
---
# Design Handoff

Designers turn supplied or approved designs into implementable specs after a scoped critique. Developers consume the handoff before implementation, reuse existing patterns and report conflicts or missing decisions. Reviewers compare the result with the spec without silently editing. Preserve known approval status; do not invent approval or impose a new approval step.

Use available files, screenshots, code and tools. Cite the design/version, user goal, scope, critique decisions and unresolved items. If a source is inaccessible, state the limitation. Exact measurements, token names/values and breakpoints require source evidence; label proposals and unknowns instead of fabricating precision from screenshots.

## Specification
1. Layout: screen flow, navigation/back/cancel, component hierarchy, grid, spacing and sizing. Reference existing tokens and source locations; state evidence-backed responsive breakpoints and behavior between them, including overflow and safe areas where relevant.
2. Components: reused/new components, variants, props/data and applicable default, hover, focus, active, disabled, loading, empty, populated and error states. Define triggers, validation, retry and recovery.
3. Interactions: click/tap, keyboard and gesture alternatives; transitions with evidenced duration/easing, interruption and reduced-motion behavior. Do not add motion without a purpose.
4. Content/edges: text limits and wrapping/truncation, long or missing data, large lists, slow/offline behavior and platform differences where relevant. UI text follows project localization; for Orqestria specify @orqestria/i18n keys and EN/HU/DE coverage, including labels and announcements.
5. Accessibility: semantics, names, focus order/restoration, keyboard behavior, screen-reader announcements, target/contrast checks. Distinguish requirements from verified results; a spec is not compliance proof.
6. Acceptance: observable checks for affected flows, states and viewports, with evidence needed for review. List known unknowns and decisions still needed; do not let developers guess critical behavior. After UI changes, compare against the handoff and repeat critique within scope.

Modified for Orqestria: condensed Anthropic's handoff framework; added producer/consumer roles, evidence limits, acceptance checks and localization. Licensed under [Apache-2.0](LICENSE).
