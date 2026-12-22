---
name: anti-slop
description: Use when designing, building, writing copy for, or reviewing web and mobile UI, layouts, components, dashboards or landing pages to eliminate generic AI slop patterns and enforce purposeful visual hierarchy, liveliness dials, real content, responsive reflow and accessibility.
source: https://github.com/miqdadbadjuber/anti-slop/blob/9504989f162a92b1996853eccbb3d8a86e73df68/skills/antislop/SKILL.md
license: MIT
---
# Anti-Slop UI, UX & Frontend Craftsmanship

## Role Boundaries in Orqestria

Designers set the Design Read, hierarchy, tokens and states; engineers build semantic, responsive, accessible UI in the project's tokens and run the Delivery Gate; reviewers audit against `C-1`–`C-5` and `R-01`–`R-47` with evidence.

## Craftsmanship Standard (`C-1`–`C-5`)

- **C-1 Intentionality**: Every color, font, spacing, layout, and motion choice has a one-line reason (`R-31`).
- **C-2 Functional Completeness**: Controls work (`R-26`), links resolve (`R-24`), dynamic views cover `empty`, `loading`, `error`, `success` (`R-27`).
- **C-3 Content-Driven Composition**: Content dictates layout (`R-05`), rhythm varies (`R-14`), copy is concrete (`R-16`), nothing fabricated (`R-17`, `R-18`, `R-36`, `R-38`).
- **C-4 Resilience**: Holds at `375px` (`R-03`), `200%` zoom, localized text, keyboard, `prefers-reduced-motion` (`R-32`, `R-39`).
- **C-5 Evidence Over Claims**: Verify in the running app or tests (`R-35`); never invent metrics, quotes, or scores (`R-40`).

## Design Read & Liveliness Toolkit

Set three `1–3` dials from the surface (not the product) and existing tokens (`R-37`):
- **ENERGY**: `1` Calm (admin, analytics, docs) | `2` Confident (SaaS, product UI) | `3` Expressive (launches, showcases)
- **RHYTHM**: `1` Uniform (tables, forms, settings) | `2` Varied | `3` Dramatic (asymmetric, full-bleed)
- **MOTION**: `1` Static | `2` Functional (hover, focus, transitions) | `3` Choreographed (staggered, scroll)

Levers: one focal point per viewport, scale/weight contrast, structural whitespace, one accent (`R-20`: 2–3 core colors + 1 accent), one identity motif.

## Mandatory Rules (`R-01`–`R-47`)

1. **Visual & Layout**: No unmotivated purple/blue/cyan dark glows (`R-01`); glass/glow on 1–2 elements max (`R-10`); max 2 font families (`R-06`, `R-11`), 2 radius steps (`R-12`); soft shadows over harsh borders (`R-13`); no stock `Hero -> 3 icon cards -> CTA` (`R-05`), unrequested bento grids, fake terminals, 3-step strips (`R-14`); no dot/grid backgrounds (`R-07`), automatic `->` on buttons (`R-08`), capsule badges above headings (`R-09`), KPI/sparkline filler (`R-29`), Linear/Stripe/Vercel clones (`R-30`); no stripe down one side of a rounded box (`R-41`); real icon set, never emoji or glyphs as icons (`R-42`); monospace only for code and data (`R-43`); a modal only for interruption or protected focus (`R-44`).
2. **Copy & Integrity**: No em dashes in UI copy (`R-02`); no buzzwords (`Unlock`, `Seamless`, `Supercharge`, `Elevate`, `Game-changer`) (`R-16`); specific CTAs (`R-15`); no fabricated stats, quotes, compliance badges or template FAQs (`R-17`, `R-18`, `R-28`, `R-36`, `R-38`); real data or `[REAL DATA]`/`[LOGO]` (`R-23`).
3. **Accessibility & Mobile**: WCAG AA contrast (`R-25`); native `<button>`/`<a href>`, `:focus-visible`, accessible names, landmarks, single `<h1>`, `<html lang>`, `prefers-reduced-motion` (`R-32`, `R-39`); no overflow at `375px`, `44x44px` targets, responsive nav (`R-03`); media dimensions, hero `fetchpriority="high"` (`R-40`); clean edits across themes (`R-33`, `R-34`).
4. **Craft Floor**: Light or dark from the use scene (who, where, what light), not the category (`R-45`); theme selection, caret, scrollbars and focus rings instead of browser defaults (`R-46`); more space above a heading than below, body measure 65–75ch (`R-47`).

**Refinement keeps, redesign replaces.** A refinement keeps identity, copy and behaviour outside its scope; a redesign keeps function and replaces the whole look. The brief and the accepted `design.md` win over every default here.

## Playbooks

For a specific move (critique, audit, polish, bolder, quieter, distill, type, layout, color, motion, copy, responsive, hardening, onboarding, iOS/Android) first read its file from `references/impeccable/README.md`, under its Orqestria rules.

## Delivery Gate

- **Hard Gate**: Zero fabricated data, em dashes, dead controls, contrast/keyboard/focus failures, `375px` overflow, or broken themes.
- **Verification**: Observed in browser or tests across `empty`, `loading`, `error`, `success`.

Modified for Orqestria from Miqdad Badjuber's anti-slop suite and Addy Osmani's web-quality-skills baseline. Licensed under [MIT](LICENSE).
