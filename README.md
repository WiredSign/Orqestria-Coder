# Orqestria

A local workspace where AI coding agents (Claude Code, Codex CLI and Antigravity) work on your software projects as one team:
- they plan and specify;
- they design and implement;
- independent agents review each other's work;
- they test and document.

You follow and steer the work on a local Kanban board at `127.0.0.1`.

Solo includes the desktop installer, local work and basic updates for free.
No Orqestria account or key is required. Remote adds hosted access from your
own devices for USD 12 per month. Team includes Remote and one shared workspace
on one host for USD 49 per month, with unlimited invitees. Another Team host
requires a separate subscription. Prices exclude applicable taxes. All plans allow unlimited projects and agents.
Model providers have their own charges and terms. A Team invitation does not
grant access to the owner's model account.

## Licensing

Orqestria uses [AGPLv3 only](LICENSE) with [origin and distribution notices](LICENSING.md).
You can keep the original artwork in your own installation. Independent releases
must use their own branding under the [separate logo policy](TRADEMARKS.md).

## Requirements

- macOS, Linux, or Windows 10 (2004 or newer) or 11, with **Node.js 24** or newer. The built-in SQLite module is used, and TypeScript runs without a build step.
  - On Windows, Orqestria runs in WSL 2: agents and the project's programs run only in a sandbox, and native Windows has none. The Windows app sets up and uses its own WSL distribution by itself. From source, clone and start it in a WSL terminal (Ubuntu or Debian) as on Linux, and open it in your Windows browser. Started natively in PowerShell it opens, but refuses every agent run and project program.
- **Git 2.38** or newer (on Windows, Git for Windows).
- At least one agent CLI, installed and signed in: `claude`, `codex` or `agy`. Without one you can still try everything with demo agents (`--scripted`).

## Install

For a bundled runtime, extract the runtime archive and open its directory. Run:

```bash
node bin/orqestria.mjs doctor
```

For a source archive or a Git checkout, run these commands from its root:

```bash
npm ci
npm run build -w @orqestria/ui
npm run build:phone -w @orqestria/remote-ui
npm run doctor -- --skip-providers
```

## Use

```bash
node bin/orqestria.mjs start              # http://127.0.0.1:4317
node bin/orqestria.mjs start --scripted   # demo agents, no model calls
node bin/orqestria.mjs doctor             # Node, SQLite, Git, data folder, agent CLIs
node bin/orqestria.mjs backup             # consistent database backup
node bin/orqestria.mjs token --rotate     # new API token (restart afterwards)
```

`npm link` makes these available as `orqestria …`.

Open the printed address, register a Git repository as a project and add the default AI team. Then drag a work item to Running.

When a task is finished, the black **Open project** button in the topbar runs its branch in its own worktree, with its own ports and, if the task brings migrations, its own database copy, so you can review it live before you merge. It shows what it will run first, and runs only what you start from that Plan (the one exception is main mode's check for pending migrations, which runs to build the Plan). How a project starts comes from `.orqestria/launch.json` in the repository, else `settings.launch`, else detection; see [Open project](packages/server/README.md#workflow-engine-phase-2) in the server README for the recipe, the task-mode rules and the commands it refuses.

Chrome and Edge can install the page as an app (the install icon in the address bar); Safari has File › Add to Dock.

## Data and safety

| What | Where |
| --- | --- |
| Data folder | `~/.orqestria` (change with `ORQESTRIA_HOME`). A `~/.codersai` folder from before the rename stays in use, database name included. It is owner-only and must not be inside a temp directory, because agent sandboxes can write there |
| Database | SQLite, `~/.orqestria/orqestria.db`. Backed up daily to `~/.orqestria/backups`. To restore, stop Orqestria and copy a backup over the database |
| Task worktrees | `~/.orqestria/worktrees`, one Git worktree and branch per work item. Orqestria never deletes a branch. A task reaches your default branch only when you integrate it, and only after its tests pass on the merge |
| API | `127.0.0.1` only. A bearer token, stored in a 0600 file, is required. Host and Origin are checked. The token is never accepted in URLs |
| Agent CLIs | They run with their own sandbox, permission and skill settings, never with bypass flags. Usage limits are shown only as the CLIs report them |

## Contributing

Start with a small change and a focused regression test. Keep user-facing text in English,
Hungarian and German in `packages/i18n/messages`. Include the commands you ran and any
platforms you could not check. Keep personal project data and credentials out of issues,
patches and screenshots. Report sensitive issues privately to the operator via
[orqestria.com](https://orqestria.com/).

## Develop

```bash
npm test               # unit and integration tests (providers, server, UI)
npm run typecheck
npm run test:browser   # Chrome: accessibility (axe-core), ContentTrail design parity, visual regression
npm run release -- --verify   # a release from a fresh clone of GitHub's main (--from-head: this branch, to check it)
npm run brand          # logo, favicon and app icons in packages/ui/assets from img/ (then build the UI)
```

Packages:

| Package | Purpose |
| --- | --- |
| [`packages/server`](packages/server/README.md) | The runtime: projects, the event log, worktrees, the orchestrator, the Knowledge Base, skills, Sentry and the HTTP API |
| [`packages/ui`](packages/ui/README.md) | The board and pages, adapted from ContentTrail |
| [`packages/providers`](packages/providers) | The CLI adapters |
| `packages/e2e` | The browser checks |
