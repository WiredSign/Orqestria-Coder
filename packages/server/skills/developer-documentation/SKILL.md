---
name: developer-documentation
description: Use when writing or restructuring developer documentation, showcase and repository front-page READMEs, task-oriented how-to guides, technical reference pages, module guides or implementation notes so developers and users can understand, evaluate, use and extend the system without undocumented prior knowledge.
license: MIT
metadata:
  source: [https://github.com/addyosmani/agent-skills/blob/main/skills/documentation-and-adrs/SKILL.md, https://github.com/github/awesome-copilot/blob/main/skills/documentation-writer/SKILL.md]
---
# Developer Documentation

Turn code and accepted decisions into clear, task-oriented documentation that lets readers understand, evaluate, run and extend the system without guesswork.

## 1. Answer five questions before writing
1. **Who is the reader?** (Evaluator on the repo front page, new contributor, integrating developer, operator, reviewer.)
2. **What concrete task or question do they have?**
3. **What prior knowledge, tools and access do they start with?**
4. **Which version and environment does this document apply to?**
5. **What observable result tells them they succeeded?**

## 2. Choose the right document type (Diátaxis)
Match structure to the reader's job instead of mixing everything into one wall of text:
- **Repository front-page / Showcase `README.md`**: fast identity, trust and visual proof above the fold (section 3), then quickstart and deep links.
- **Tutorial (learning)**: guided, end-to-end first experience with a repeatable outcome and no branching.
- **How-to guide (task)**: steps to solve a specific problem (`How to add a migration`, `How to register a webhook`) with prerequisites, ordered steps and verification.
- **Reference (information)**: exact facts mirrored to the interface—endpoints, parameters, types, config keys, defaults, CLI flags, error codes.
- **Explanation (understanding)**: why the system is built this way, data flow, trade-offs, invariants and constraints.

## 3. Repository Front-Page & Showcase `README.md` Architecture
When crafting a flagship repository `README.md` (for a game, engine, rewrite/port, CLI, SDK, desktop app or web product), structure the above-the-fold showcase cleanly:
1. **Centered hero banner**: wide visual header (`<p align="center"><img ...></p>` or `<picture>` for dark/light mode) with visual identity and a crisp 4–8 word tagline.
2. **Centered status & parity badge rows**: 1–2 rows of shields stating verifiable facts: CI `checks`, target compatibility/spec version, runtime edition, reference parity (`100%`), open `user-visible gaps` (`0 open`), supported `platform`s (`Linux | macOS | Windows`), and `license`. Never invent badge numbers.
3. **Centered quick-navigation link bar**: dot-separated index (`Website · Download · Documentation · Release notes · Roadmap · Project status · Contributing`) linking only to real targets.
4. **`# <Project Name>` + two-sentence proof pitch**: sentence 1 states what the project is and its target/language; sentence 2 states its behavioral guarantee, how it is verified (e.g. checked against the reference implementation by differential harnesses or e2e suites), and its open-source status.
5. **Visual showcase gallery grid**: 1 full-width hero capture of the running product, followed by a 2-column grid of secondary captures showing distinct views, settings or comparisons.

## 4. Procedural guides & style (Zinsser & Knuth)
- **Prerequisites & boundaries**: state runtime versions, services, permissions, working directory and env vars before step 1; separate mandatory vs. optional steps.
- **Examples & verification**: use realistic inputs and placeholders (`<PROJECT_ID>`, `example.com`), show glue steps, and show the command/output/UI state proving success. Warn before destructive commands with their target environment.
- **Clarity**: write short, active sentences; explain *why* boundaries and constraints exist, never a bare catalog of symbol names.

## Before you finish
- [ ] Reader, task, prerequisites, target version/environment and verification check are explicit.
- [ ] Showcase `README.md` uses a verified hero banner, badge rows, quick-navigation bar, two-sentence pitch and 2-column gallery where appropriate.
- [ ] Examples use safe test data and consistent placeholders—never real secrets or fabricated metrics.
