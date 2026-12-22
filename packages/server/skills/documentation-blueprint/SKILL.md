---
name: documentation-blueprint
description: Use when setting up or reorganizing documentation, deciding which document owns a fact, structuring a showcase or developer README.md, laying out per-feature documents, adding the documentation part of AGENTS.md, or stamping docs with sources and last-verified dates.
---
# Documentation Blueprint

Give every fact one home, so an agent finds what to build, how it works now and which rules hold. When the project already has a documentation layout, keep it and map these roles onto its files.

## 1. Where each fact lives
| File | Owns |
|---|---|
| `README.md` | Front-page showcase (hero banner, verified status/parity/gap/platform/license badges, quick-navigation bar, two-sentence pitch, 1-hero + 2-column gallery), how to start it, links to the rest |
| `docs/product.md` | Audience, problem, main capabilities, business rules, what is out of scope |
| `docs/architecture.md` | Modules, technologies, data flow, external dependencies |
| `docs/development.md` | Environment, install, configuration by variable name (never values), commands, conventions |
| `docs/design.md` | Colors, logos, typography, spacing, radii, backgrounds, components, responsive rules |
| `docs/data-model.md` | Entities, relations, field meaning, constraints, migration rules |
| `docs/api.md` | Endpoints, authentication, request/response formats, errors, webhooks, versioning |
| `docs/security.md` | Roles, permissions, tenant and project data isolation, secrets, sensitive data |
| `docs/testing.md` | Test commands, differential/conformance harnesses, critical flows, test data, done criteria |
| `docs/deployment.md` | Environments, build, release, database migration, domains, configuration, rollback |
| `docs/operations.md` | Logs, monitoring, background jobs, backup, restore, common failures |
| `docs/decisions/NNNN-title.md` | One decision each (see documentation-and-adrs) |
| `docs/features/<feature>.md` | One feature each (section 2) |

- Create a file when it has verified content. A young project starts with `README.md`, `AGENTS.md` and its first feature documents.
- Keep `README.md` focused as the front door: its quick-navigation bar (`Website · Download · Documentation · Release notes · Roadmap · Project status · Contributing`) routes readers to owner files instead of duplicating reference tables.
- A fact whose owner file exists is linked from other documents, never copied into them; until then, the feature document holds it (`Moves to docs/api.md`).
- Reference the code can produce (OpenAPI schema, schema dump, CLI help) comes from its generator: link the output and command.

## 2. Feature document
```markdown
# <Feature>
Status: implemented | partly implemented | planned
Last verified: YYYY-MM-DD against <commit or branch>

## What it does
## Business rules
## States and transitions
## Edge cases and limits
## Acceptance criteria
## Planned changes
## Open questions
## Related
- API: [api.md#<anchor>](../api.md#<anchor>)
- Data model: [data-model.md#<anchor>](../data-model.md#<anchor>)
- UI components: `path/to/component`
- Code and tests: `path/to/file`, `path/to/test`
```
- Status, Last verified and Related are required; each section ends with a `Sources:` line of repository paths checked.
- Acceptance criteria are observable checks from tests or the accepted spec, each with its source; uncovered criteria end with `(not covered by a test)`.
- States and transitions lists each transition with its trigger (`Unknown, needs <role>` when unknown, never a guess).
- Planned changes holds accepted specs and roadmap items the code does not run yet.

## 3. Verification dates
- `Last verified` changes only after re-checking content against code, never for wording edits. Write the date and commit/branch checked; mark unchecked claims `Unverified`.

## 4. The documentation section of AGENTS.md
Add one `## Documentation` section or update the existing one; name only files that exist and commands from the manifests:
```markdown
## Documentation
| Before you | Read |
|---|---|
| Plan or change a feature | `docs/features/<feature>.md`, `docs/product.md` |
| Add a module or dependency | `docs/architecture.md` |
| Change endpoints, data or permissions | `docs/api.md`, `docs/data-model.md`, `docs/security.md` |

- Checks: `<test command>`, `<lint command>`, `<docs generator command>`.
- Current and planned stay apart: specs in `<spec folder>` describe work the code does not run yet.
- A task is done when the documents its change touches are updated in the same change, with a new Last verified line.
```

## Before you finish
- [ ] Every fact has one owner file; others link to it.
- [ ] Each feature document has Status, Last verified, Related and per-section Sources.
- [ ] Acceptance criteria and transitions name their source or are marked unknown.
- [ ] Planned work sits under Planned changes, not under What it does.
- [ ] AGENTS.md has one Documentation section: read-before table, checks, done rule.
