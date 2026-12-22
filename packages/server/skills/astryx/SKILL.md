---
name: astryx
description: Use when a React 19 web interface uses the Astryx design system (@astryxdesign/core), or when choosing a component system for a new React interface such as a CRM, admin panel or dashboard.
---

# Astryx design system

Astryx is Meta's open source React design system (MIT, in beta): 150+ accessible components, CSS custom property themes, dark mode, page templates for table pages, detail pages and form wizards, and a CLI that documents the installed version for people and agents alike.

## When it fits

- Use it when the project already depends on `@astryxdesign/core`; follow the version installed there.
- For a new interface, propose it only when the screens are built with React 19 or later and the project has no component system yet. Dense operational screens (records, lists, filters, detail pages, multi-step forms) fit best.
- Keep a component system the project already has. Do not mix Astryx with another component library on the same screens.
- Not for Vue, Angular, Svelte, server-rendered templates or native mobile. Charts (`@astryxdesign/charts`, `@astryxdesign/vega`) are canary releases only: do not rely on them for a release.

## Working with it

1. Install into the project, not globally: `@astryxdesign/core`, one theme package (for example `@astryxdesign/theme-neutral`), `@stylexjs/stylex`, and `@astryxdesign/cli` as a dev dependency. Then run `npx @astryxdesign/cli init` once; it adds the Astryx guide to the project's agent instructions. Never run the bare `npx astryx`: that name is an unrelated package.
2. Read the API from the installed CLI instead of memory: `npx @astryxdesign/cli search <need>`, `component <Name>`, `docs <topic>` (for example `tokens`, `theme`, `layout`). Add `--json` when a script reads it.
3. Start a page from a template: `template --list`, and `build <query>` for the page workflow. Prefer the table page, detail page and form wizard patterns for records and lists over hand-built layouts.
4. Style through the theme, not around it. A theme is a set of CSS custom property overrides; author or switch it with `npx @astryxdesign/cli theme` (read `theme --help` first). Use `className` only for one-off layout, never to restyle every component.
5. Eject a component with `swizzle` only when composition cannot reach the need, and record that the project now owns that file.
6. After an Astryx version upgrade, run the `upgrade` command and check the changed screens.

## Accepted project design

When the project has an accepted design (design.md), carry its colours, type scale, spacing, radii and elevation into one Astryx theme, mapping each value to the theme's documented tokens (`docs tokens`, `docs theme`). Every screen then follows the design through the theme. Record any design value that has no matching token, and how it was handled, rather than dropping it silently.

## Evidence

- The installed Astryx version, the theme used and the CLI commands that answered the API questions.
- Screens checked in light and dark mode, with keyboard focus and the empty, loading and error states.
- A gap Astryx cannot cover is named, with the local workaround, instead of a silent fork.

## References

Checked 2026-12-13. Recheck against the installed version.

- https://github.com/meta/astryx
- https://astryx.atmeta.com
