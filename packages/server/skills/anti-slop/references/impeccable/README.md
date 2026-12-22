# Impeccable design playbooks

Playbooks from [pbakaus/impeccable](https://github.com/pbakaus/impeccable/tree/28f5b646621cecfd9b632d0064ca1f1bd9cb5076/skill/reference) (Apache License 2.0, see [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md)), copied unchanged. Read the one your job needs; nothing here loads by itself.

## Reading them in Orqestria

These files were written for Impeccable's own command-line tool and hooks. Here:

- **No `impeccable` command exists.** Skip every `{{scripts_path}}/impeccable …` step, `.impeccable/` file, storage, hook and live mode. Where a playbook takes a screenshot or a measurement with it, use your browser tool or the try-out's pictures; the try-out already measures layout problems on its own (horizontal overflow, broken images, unreadable text).
- **PRODUCT.md** means the project's goals, foundations and the task's acceptance criteria. **DESIGN.md** means the project's accepted `design.md` and its tokens. Never create either file because a playbook names it.
- **Do not ask the person** what a playbook says to ask. Decide design and technical matters yourself from the brief, `design.md` and the code; a business question goes through Orqestria's own question route.
- **No sub-agents and no degraded banners.** Run every step yourself.
- A link to a file that is not here (`new-work.md`, `live.md`, `init.md`) is Impeccable's tooling: skip it.
- The person's brief and `design.md` win over any default here ("the brief wins").

## Which playbook

| Job | Read |
|---|---|
| Any UI edit, before you start | [craft-floor.md](craft-floor.md) |
| Plan a screen or flow before code | [shape.md](shape.md) |
| Review a design with scores | [critique-rubric.md](critique-rubric.md) |
| Accessibility, performance, responsive audit | [audit.md](audit.md), native: [audit.native.md](audit.native.md) |
| Final pass before shipping | [polish.md](polish.md) |
| Too safe or bland / too loud | [bolder.md](bolder.md) / [quieter.md](quieter.md) |
| Too much on the screen | [distill.md](distill.md) |
| Color, type, spacing and hierarchy | [colorize.md](colorize.md), [typeset.md](typeset.md), [layout.md](layout.md) |
| Personality, ambitious effects, motion | [delight.md](delight.md), [overdrive.md](overdrive.md), [animate.md](animate.md) |
| Labels, messages, errors | [clarify.md](clarify.md) |
| Screen sizes and devices | [adapt.md](adapt.md), native: [adapt.native.md](adapt.native.md) |
| Errors, i18n, edge cases | [harden.md](harden.md) |
| First run and empty states | [onboard.md](onboard.md) |
| Slow UI | [optimize.md](optimize.md) |
| Tokens and components out of existing code | [extract.md](extract.md), [document.md](document.md) |
| Apps and tools / landing pages / reading | [operate.md](operate.md), [mode-operate.md](mode-operate.md), [mode-persuade.md](mode-persuade.md), [mode-read.md](mode-read.md) |
| iOS / Android conventions | [ios.md](ios.md) / [android.md](android.md) |
