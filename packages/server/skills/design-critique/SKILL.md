---
name: design-critique
description: Use when reviewing UI/UX designs, mockups or changed screens for usability, hierarchy, consistency and accessibility before handoff or during scoped design review.
source: https://github.com/anthropics/knowledge-work-plugins/blob/2d6f7e22dd25593f0f748010430ef86f19659735/design/skills/design-critique/SKILL.md
license: Apache-2.0
---
# Design Critique

Inspect the supplied design before handoff and the affected screens after UI changes. Designers use findings to refine the design; reviewers report them without silently editing; developers address agreed findings and verify the affected flow. Match review depth to the task and design stage.

## Evidence first
- Identify the user goal, audience, design stage, scope and source/version. Inspect supplied files, screenshots, code or a running UI using available tools. Access a design service only when its tool is available; record inaccessible sources and continue with usable evidence.
- Separate observed facts, measured values, inferences and unknowns. A screenshot cannot prove keyboard behavior, contrast ratios or touch dimensions. Do not invent measurements, user research, accessibility compliance or design approval.

## Review
1. First impression: what draws attention, whether the purpose and next action are clear.
2. Usability: task completion, navigation, feedback, error recovery and unnecessary steps.
3. Hierarchy: reading order, emphasis, typography and whitespace.
4. Consistency: existing components, tokens, spacing, colors and interaction conventions.
5. Accessibility: semantics, accessible names, keyboard/focus order, contrast, targets and readable text. Report what was tested and what still needs verification.
6. Relevant states and widths: loading, empty, error, disabled, long/missing content, responsive layout and motion/reduced motion. Check localized UI against project requirements; Orqestria uses EN/HU/DE and @orqestria/i18n.

## Deliver
State what works. For each actionable finding give location/evidence, severity, user impact, a concrete improvement and an acceptance check. Prioritize blocking usability defects before polish; avoid expanding the task. List inspected states/viewports and known unknowns. Carry decisions and unresolved items into the design handoff; review findings alone do not approve a design.

Modified for Orqestria: condensed Anthropic's critique framework; added role boundaries, evidence limits, scoped verification and localization. Licensed under [Apache-2.0](LICENSE).
