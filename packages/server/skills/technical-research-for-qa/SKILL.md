---
name: technical-research-for-qa
description: Use when researching official documentation, RFCs, platform/browser specifications, and version-specific library behavior to distinguish genuine defects from documented platform limits.
---

# Technical Research for QA

When testing touches external APIs, browser Web APIs, framework lifecycle hooks, or version-specific libraries, check authoritative sources so QA findings distinguish real application bugs from documented platform behavior.

## Workflow

1. **Formulate a focused QA research question**:
   - Keep research strictly scoped to the testing question at hand (e.g., *"How does SQLite handle concurrent `BEGIN IMMEDIATE` transactions under WAL mode?"* or *"Does Safari support `ClipboardItem` with async Promises inside user gesture handlers?"*).
2. **Consult primary, version-matched sources**:
   - Check the exact version installed in the project (`package.json`, lockfiles, runtime version) against:
     - Official framework/library documentation and changelogs.
     - MDN / W3C / WHATWG / IETF specifications for web, HTTP, and browser behavior.
     - Upstream GitHub issue trackers for known platform bugs or version-specific edge cases.
3. **Apply findings to test design and bug triage**:
   - **Known upstream / browser quirk**: If a browser or external SDK has a documented limitation (e.g., iOS Safari viewport resize behavior on virtual keyboard open, or a third-party webhook delivering events at-least-once), design a targeted test case to verify our application handles that reality gracefully.
   - **Cite primary evidence**: When reporting a version-specific or spec-compliance bug, include the exact specification rule or official documentation reference so developers can see immediately why the current behavior is invalid.
   - For deep multi-repo technology evaluations or architectural replacements, coordinate with the technology researcher (`Radar`).
