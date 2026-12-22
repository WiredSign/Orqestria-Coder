---
name: doc-verification
description: Use when verifying commands, code snippets, configuration examples, README badges, quick-navigation links, visual assets, API requests/responses and step-by-step instructions in documentation before handing them over or approving a documentation change.
license: MIT
metadata:
  source: [https://github.com/obra/superpowers/blob/main/skills/verification-before-completion/SKILL.md, https://github.com/addyosmani/agent-skills/blob/main/skills/documentation-and-adrs/SKILL.md]
---
# Examples & Instructions Verification

Every command, code block, configuration snippet, front-page badge, link and procedural step in documentation must work as written for the version and environment it targets—or be explicitly marked as unverified when it cannot be run safely.

## 1. Verify commands and step order safely
- Check the exact working directory each command expects (root vs. package folder) and state it in the text or command block.
- Walk steps in the exact order written to confirm no hidden prerequisites (missing install, unstarted service, unset env var, uncreated directory or migration).
- Run safe, read-only or local test commands (`--help`, build, typecheck, dry-run, unit tests) to confirm flags, script names and output match prose.
- **Safety boundary**: never run destructive, state-mutating or production-affecting commands (`DROP`, `rm -rf`, live webhooks, paid calls, deploys) to test docs. Verify those against source code and tests instead, and note how they were checked.

## 2. Check internal consistency of code, API examples and showcase elements
- **Imports, types and payloads**: ensure every import path, function name, option key, return shape and JSON request/response field in a snippet matches the current codebase, validator schema and serializer.
- **Identifiers**: keep placeholders (`project_123`, `item_456`, `$API_TOKEN`) consistent from first step to last.
- **Version and badge alignment**: confirm syntax, flags, and README badge claims (CI status, target/runtime versions, reference parity percentages, open user-visible gap counts, harness counts, platforms and license) match repository manifests, test suites and `LICENSE`.
- **Quick-navigation links and visual assets**: verify every link in a README quick-navigation bar (`Website · Download · Documentation · Release notes · Roadmap · Project status · Contributing`) and every hero banner or gallery image path resolves to a real file, anchor or route.

## 3. Sanitize secrets and state what was tested
- Replace any real token, API key, password, private URL, cookie or personal data with clearly fake placeholders (`<YOUR_API_TOKEN>`, `sk-test-placeholder`, `user@example.com`). Never present synthetic numbers as measured benchmark or parity results.
- Never claim you executed an example if you only inspected code. In your handoff, list: (1) commands, links and examples executed locally; (2) examples and badge metrics verified statically against schemas, routes and tests; (3) steps that could not be verified locally and why.

## Before you finish
- [ ] Step order checked for hidden dependencies, working directory and prerequisites.
- [ ] Safe commands run; destructive commands verified from code without unsafe execution.
- [ ] Snippets, CLI flags, payloads, README badges, quick-navigation links and image paths match source.
- [ ] Placeholders consistent; zero real secrets or personal data; verified vs. unverified items reported.
