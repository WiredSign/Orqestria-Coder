---
name: doc-fact-checking
description: Use when researching a codebase, configuration, schema, test suite or decision records to write, review or update documentation, READMEs, implementation notes or knowledge base documents: tracing actual behavior from source files, separating current behavior from planned changes and historical decisions, and backing every claim with verifiable evidence.
license: MIT
metadata:
  source: [https://github.com/github/awesome-copilot/blob/main/skills/acquire-codebase-knowledge/SKILL.md, https://github.com/addyosmani/agent-skills/blob/main/skills/documentation-and-adrs/SKILL.md]
---
# Codebase Research & Fact Checking

Write only what the code, configuration, tests, command output and accepted decisions actually prove. Never invent endpoints, commands, config keys, defaults, badges, parity percentages or product capabilities, and never repeat an older document's claim without checking the source that runs today.

## 1. Establish the existing documentation map first
- Inspect the repository layout before drafting or editing: root `README.md`, `CONTRIBUTING.md`, `AGENTS.md`, `CLAUDE.md`, package READMEs, `docs/`, ADRs, OpenAPI specs and module comments.
- Identify which document owns which subject so you update the canonical file instead of creating a parallel explanation.
- Match the language, formatting, heading structure and link style the project already uses.

## 2. Verify every claim against the primary source in the repo
- **Commands and scripts**: check `package.json` scripts (root and workspaces), `Makefile`, `Cargo.toml`, `composer.json`, CLI entry points and CI workflows (`.github/workflows/*`). Record the working directory and prerequisites.
- **Showcase README badges, parity metrics and quick-links**: trace every front-page badge and claim to repository proof—CI workflows for `checks`, manifests/toolchains for runtime and target versions, actual differential harness or conformance test counts and trackers for reference parity percentages and `user-visible gaps` counters, build targets for `platform` support, `LICENSE` for license badges, and real files/routes for every quick-navigation link and screenshot asset.
- **Configuration and environment variables**: find where the setting is parsed in code, its type, its default value, and when it takes effect (build, startup, per request). Cross-check `.env.example` against code.
- **Endpoints, data model and jobs**: read route registrations, validators, handlers, serializers, migrations, schemas and job handlers for status codes, error shapes, constraints, allowed states, retries, idempotency guards and side effects.
- **Tests as executable evidence**: read unit, integration, e2e and differential harness suites to confirm edge cases, inputs, error responses and invariants.

## 3. Separate present truth, planned work and history
- Keep three distinct buckets:
  1. **Current behavior**: what the code on the current branch actually executes.
  2. **Planned behavior**: specs, open RFCs, unimplemented roadmap items or feature-flagged stubs. Label them as planned; never present them as working features or `100%` parity.
  3. **Historical context**: superseded ADRs, legacy migration notes or deprecated paths, with why they existed and what replaced them.
- When docs and code disagree, the code shows what runs. Surface the discrepancy clearly; never enshrine a known bug as an intended requirement.

## 4. Handle unknowns honestly
- Separate verified facts, unverified assumptions, and open questions needing an architect or product decision. Never guess in prose; cite both sides with file paths.

## Before you finish
- [ ] Canonical files mapped before creating or editing.
- [ ] Every command, path, config key, badge, parity/gap metric, differential harness count and route checked against code.
- [ ] Current behavior, planned changes and history separated; unverified claims marked.
