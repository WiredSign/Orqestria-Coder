<p align="center">
  <a href="https://orqestria.com"><img src="img/readme/cover.jpg" alt="Orqestria. Your AI dev team, in concert. Autonomous development, on your own computer." width="100%"></a>
</p>

<p align="center">
  <b>An autonomous software development environment that runs on your own computer.</b><br>
  100+ AI specialists and 580+ skills, with Git, testing, deployment and debugging built in.<br>
  You say what you want. The team plans it, builds it, checks it and gets it ready to ship. Free for one person.
</p>

<p align="center">
  <a href="#download"><b>Download for macOS, Windows and Linux</b></a> ·
  <a href="#run-from-source">Run from source</a> ·
  <a href="https://orqestria.com/features?lang=en">See the features</a> ·
  <a href="https://orqestria.com/learn?lang=en">Learning Center</a> ·
  <a href="#build-it-with-us">Contribute</a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="Licence: AGPL v3" src="https://img.shields.io/badge/licence-AGPL_v3-7c5cff"></a>
  <img alt="Runs on macOS, Windows and Linux" src="https://img.shields.io/badge/runs_on-macOS_%7C_Windows_%7C_Linux-2f81f7">
  <img alt="Interface in English, Hungarian and German" src="https://img.shields.io/badge/interface-EN_%7C_HU_%7C_DE-ff6ad5">
  <img alt="Status: beta" src="https://img.shields.io/badge/status-beta-ff9a76">
</p>

<p align="center">
  <img src="img/readme/demo.gif" alt="A task moves across the board: specialists write the spec, design and plan, a developer writes the code, a reviewer sends it back because searching jose does not find José, the developer fixes it, the review passes and the task is done." width="100%"><br>
  <sub>The real interface with a demo project. The agents' replies are scripted and the recording is sped up.</sub>
</p>

## Download

Ready-made packages, built and published by us, the makers of Orqestria. No build step, no Orqestria account and no licence key.

| Your computer | Package | |
| --- | --- | --- |
| 🍎 **macOS** 13.5 or later, Apple Silicon and Intel | `.dmg`, signed and notarized by Apple | **[Download for macOS](https://orqestria.com/downloads?lang=en)** |
| 🪟 **Windows 11**, x64 and ARM64 | `.exe` installer, signed by Wiredsign Zrt. | **[Download for Windows](https://orqestria.com/downloads?lang=en)** |
| 🐧 **Linux**, x64 and ARM64 | AppImage, an early build with little desktop testing so far | **[Download for Linux](https://github.com/WiredSign/Orqestria-Coder/releases/latest)** |

On Linux, pick the file ending in `x64.AppImage` for Intel and AMD or `arm64.AppImage` for ARM, then allow it to run:
`chmod +x Orqestria-*.AppImage`. The [release page](https://github.com/WiredSign/Orqestria-Coder/releases/latest) also has the macOS and Windows installers, with checksums.

## A whole development department, on your own machine

Orqestria is not another chat window for code. It brings everything a software team needs into one local app, and
the combination is what makes it autonomous: the output of each step is the input of the next.

| Built in | What it does for you |
| --- | --- |
| 🧠 **100+ AI specialists** | Architects, developers, designers, testers, debuggers, DevOps engineers, writers and more, powered by your own Claude Code, Codex CLI or Antigravity |
| 🧰 **580+ skills** | Ready-made know-how the agents load when a task needs it, from accessible forms to payment integration. You choose what is on in each project |
| 🌿 **Its own Git environment** | A separate branch and folder for every task, a visual history, and a merge only after the checks |
| 🧪 **Testing and review** | Agents write and run tests, look at the running app in a browser and review each other's work |
| 🚀 **Deployment** | Publish to Vercel, DigitalOcean, your own server over SSH or classic web hosting. Connect a domain and follow the app's status |
| 🩺 **Error diagnosis** | Errors from your app or from Sentry become tickets. The team finds the cause, plans the fix and tests against a repeat |
| 🧭 **A coach for your idea** | Cortex asks the right questions, one at a time, and turns a rough idea into a goal, a first version and a roadmap |
| 📚 **Documentation that writes itself** | Decisions, architecture and development notes land in a searchable Knowledge Base as the work goes on |
| 🎛️ **Autonomy you control** | Four levels, from "ask me before every decision" to full autonomy. Set workflows, limits, models and approval points |

<img src="img/readme/workflow.jpg" alt="Five steps: describe what you want, plan with specs and design, build each task on its branch, check with an independent review, ship by merging when tests pass." width="100%">

## Why Orqestria: finished work, not just more code

AI already writes code fast. What still lands on you is everything around it: splitting up the work, checking it,
testing it and keeping five terminal windows in your head. One coding agent is a soloist. This is the orchestra.

- **You get your time back.** The team plans, builds, tests and documents. Several tasks move forward at once, while you do something else.
- **You get results you can trust.** A different agent reviews the work before it counts as done. Small, low-risk tasks can skip this, and you can always add a reviewer.
- **You stay in charge.** You set the goal and how much the team may decide alone. You can try the result before you merge it.

## Who it is for

| You are | What changes for you |
| --- | --- |
| **A founder or business owner with an idea** | Describe the product in your own words. You get questions about your business, not about frameworks |
| **A solo developer** | Hand over the backlog, the tests and the documentation. Keep the decisions and the parts you enjoy |
| **A small team or agency** | Move several features or client projects forward at once, each project on its own board |
| **Already using Claude Code, Codex or Antigravity** | Keep your subscriptions and your repositories. Your agents start to work together and check each other |

It is not a one-click app generator. It works best when you know what you want to achieve and are ready to judge the result.

## The principles behind it

These are the working rules the agents get, backed by checks in the app.

1. **People decide what matters.** The team settles technical details. Goals, money and live data stay with you, unless you give it more freedom.
2. **Review is a separate role.** The agent that builds something is never its reviewer. Tasks marked Light run without a reviewer unless you choose one.
3. **Proof before "done".** Behaviour changes start with a failing test where one can run safely. A skipped check never counts as a pass.
4. **The smallest complete solution.** Reuse what the project already has. No placeholders, no invented data, no failure dressed up as success.
5. **Every task is isolated.** Each one has its own Git branch and folder, so agents do not overwrite each other or your files. It reaches your default branch only after the tests pass on the merged result.
6. **There is a way back.** The team plans recovery before it changes code, a release or data. Deleting a database needs your explicit approval.
7. **Your computer is home.** Projects, history and the database stay on your machine, and agents run in a sandbox. The AI providers you connect still process the requests their agents send.

<img src="img/readme/isolation.jpg" alt="Four glass capsules, each with its own work in progress, connected by gated branches to one glowing main line." width="100%">

## Meet the team: 101 specialists, nine departments

<img src="img/readme/team.jpg" alt="Eight of the AI specialists, illustrated as people in a dark studio." width="100%">

Each one has a role, a personality, working rules, skills and an AI engine with fallbacks. For each task, the lead
picks the people whose expertise fits. A payment feature gets the billing developer. A slow page gets the performance tester.

| Department | What they do | People |
| --- | --- | --- |
| **Product, research and documentation** | Find out what is worth building, check the market and the law, and write it all down | 8 |
| **Architecture and backend** | Design the system and build the server side: accounts, permissions, billing, files and workflows | 10 |
| **Design and design systems** | Shape the user experience and keep every screen consistent | 8 |
| **Web, mobile and desktop** | React, Next.js, Vue, Nuxt, Angular, SvelteKit, mobile and desktop apps, charts and accessible interfaces | 13 |
| **AI engineering** | Agents, RAG, MCP security, model choice, evaluation and AI cost control | 10 |
| **Review, testing and debugging** | Review the change, reproduce the fault, find its cause and test under load | 6 |
| **DevOps, upgrades and recovery** | Releases, dependency upgrades, open-source checks, backups and disaster recovery | 10 |
| **Business systems** | CRM and ERP: Salesforce, HubSpot, Dynamics 365, Odoo, ERPNext and custom systems, plus learning and recruitment platforms | 14 |
| **Game studio** | Unity, Godot, Bevy, Three.js, Phaser and more, with multiplayer, physics, audio and game design | 22 |

<img src="img/readme/team-wall.jpg" alt="Portraits of all 101 specialists that come with Orqestria, around the Orqestria mark." width="100%">

<details>
<summary><b>See all 101 specialists and their roles</b></summary>
<br>

**Product, research and documentation**

- **Focus**: Analyst, planner, reviewer
- **Radar**: Researcher, analyst, architect
- **Inno**: Product innovation and opportunity strategist
- **Oren**: Customer discovery and jobs-to-be-done researcher
- **Iris**: Company operating-model and needs analyst
- **Sable**: Cross-source opportunity and idea scout
- **Lexa**: Legal researcher, privacy analyst, writer
- **Cleo**: Technical writer, writer, analyst

**Architecture and backend**

- **Orion**: Architect, planner, backend developer
- **Leo**: Backend developer, developer
- **Quinn**: Developer, architect, reviewer
- **Lara**: Laravel developer, backend developer, reviewer
- **Tenant**: Multi-tenant SaaS developer, backend developer, architect
- **Permit**: Authorization developer, backend developer, reviewer
- **Sync**: File storage developer, media developer, backend developer
- **Blake**: Billing developer, backend developer, architect
- **Meter**: Usage metering developer, cost analyst, backend developer
- **Flow**: Workflow developer, frontend developer, architect

**Design and design systems**

- **Aria**: UI/UX designer and design engineer
- **Clara**: UI/UX designer, analyst, reviewer
- **Mira**: Mobile app designer, UI/UX designer
- **Prism**: Design system developer, frontend developer, reviewer
- **Basil**: Design token governance specialist
- **Cora**: Accessible headless component engineer
- **Dorian**: Enterprise design system integration specialist
- **Maeve**: Design system migration specialist

**Web, mobile and desktop**

- **Pixel**: Frontend developer, UI/UX designer, animation developer
- **Vera**: Vue developer, frontend developer, reviewer
- **Ada**: Angular developer, frontend developer, reviewer
- **Elara**: React and Next.js server-boundary engineer
- **Henrik**: Vue and Nuxt SSR isolation engineer
- **Iona**: Angular business form specialist
- **Leif**: SvelteKit progressive workflow engineer
- **Craft**: Visual editor developer, frontend developer, architect
- **Graph**: Data visualization developer, frontend developer, analyst
- **Remy**: CRM data-grid interaction engineer
- **A11y**: Accessibility developer, frontend developer, reviewer
- **Finn**: Mobile developer, developer
- **Dex**: Desktop developer, developer, architect

**AI engineering**

- **Echo**: AI agent developer, backend developer, architect
- **Selene**: AI provider and model selection specialist
- **Oswin**: Tenant-aware RAG evidence engineer
- **Alina**: Durable AI automation engineer
- **Freya**: MCP tool security engineer
- **Ellis**: AI evaluation and release specialist
- **Zora**: AI execution tracing and recovery engineer
- **Noel**: AI context and cache efficiency specialist
- **Cato**: AI token and spending limit engineer
- **Nia**: AI usage and billing reconciliation specialist

**Review, testing and debugging**

- **Maya**: Reviewer, analyst, architect
- **Nova**: Tester, reviewer, researcher
- **Proof**: Tester, developer, analyst
- **Repro**: Debugger, tester, analyst
- **Atlas**: Debugger, tester, reviewer
- **Pulse**: Performance tester, capacity analyst, developer

**DevOps, upgrades and recovery**

- **Otto**: DevOps engineer, release engineer, developer
- **Patch**: Dependency upgrade developer, developer, reviewer
- **Bram**: Open-source extension and modernization specialist
- **Yara**: Open-source adoption and supply-chain reviewer
- **Bruno**: Backup coverage and immutability specialist
- **Eira**: Restore verification and rehearsal engineer
- **Ivo**: Database point-in-time recovery engineer
- **Lyra**: Clean-room cyber recovery specialist
- **Stellan**: Resilience game-day engineer
- **Thea**: Service continuity and SLO specialist

**Business systems**

- **Axel**: CRM ERP developer, backend developer, analyst
- **Milan**: Custom CRM framework and domain specialist
- **Keir**: CRM selection and total-cost analyst
- **Nila**: Salesforce CRM and platform engineer
- **Hugo**: HubSpot CRM and revenue integration engineer
- **Celia**: Dynamics 365 and Dataverse CRM engineer
- **Bastian**: Frappe and ERPNext CRM framework specialist
- **Edda**: Odoo CRM and business-module specialist
- **Rami**: CRM synchronization and integration reliability specialist
- **Elin**: CRM migration and customer-data reconciliation specialist
- **Cedric**: Customer-service and retention workflow specialist
- **Maren**: Revenue operations and sales-lifecycle specialist
- **Liora**: Learning management system (LMS) developer
- **Silas**: Recruitment and applicant tracking system (ATS) developer

**Game studio**

- **Max**: Unity 6 game engine developer
- **Jett**: Gameplay programmer, Unity developer
- **Lumi**: Technical Artist, Unity graphics developer
- **Soren**: NPC/AI programmer, Unity developer
- **Tessa**: Game designer and balance specialist
- **Niko**: Multiplayer networking developer
- **Vega**: Game performance and platform engineer
- **Riff**: Game audio developer
- **Rune**: Godot scene and gameplay engineer
- **Ziva**: Babylon.js browser 3D game engineer
- **Kip**: Phaser 2D gameplay engineer
- **Vex**: Three.js rendering and interaction engineer
- **Cyra**: PlayCanvas browser game engineer
- **Relay**: Colyseus authoritative multiplayer engineer
- **Kairo**: Nakama game backend engineer
- **Vector**: Rapier physics integration engineer
- **Talon**: Bevy Rust ECS gameplay engineer
- **Flint**: raylib C/C++ game engineer
- **Mox**: MonoGame C# gameplay engineer
- **Strider**: Stride C# scene and gameplay engineer
- **Keiko**: libGDX Java game engineer
- **Lilt**: LÖVE Lua 2D game engineer

</details>

**Make the team yours.** Turn people on or off, change their rules, skills and models, or create your own specialist.
You can add more agents, complete teams, skills and project foundations from the [online catalog](https://orqestria.com/en/catalog).

<sub>The agents are AI. Their portraits are AI-generated illustrations, not real people.</sub>

## See it work

**Follow every task on one board.** See who is working, which step they are on and what is waiting for you.

<img src="img/readme/board.png" alt="The Orqestria task board with tasks in Backlog, Ready, Running, Validating and Done, and the agents working on them." width="100%">

**Talk to the team in the Agent Hub.** Ask Cortex, the coordinator, about your project, plan a feature or @-mention a
specialist for a second opinion.

<img src="img/readme/hub.png" alt="The Agent Hub, where Cortex coordinates the AI team, with a message box and the portraits of the agents." width="100%">

<sub>The real interface with sample data.</sub>

## Get started

1. **[Download Orqestria](#download)** for macOS, Windows or Linux and open it.
2. **Connect your AI tools.** Sign in to at least one of Claude Code, Codex CLI or Antigravity.
3. **Add a project**, or start one from an idea, and describe the first thing you want built.

Only want to look around? [Run it from source](#run-from-source) with `--scripted`: demo agents do the work, with no model calls.

## Plans

| | Solo | Remote | Team |
| --- | --- | --- | --- |
| **Price** | **Free** | **USD 12 / month** | **USD 49 / month** |
| **For** | One person, on their own computer | Your own work, from your phone and other devices | One shared workspace on one host |
| **Includes** | The full local app, installer and updates | Everything in Solo, plus hosted remote access | Everything in Remote, plus unlimited invitees |

All plans allow unlimited projects and agents. Prices exclude applicable taxes, and another Team host needs its own
subscription. Model providers have their own charges and terms. A Team invitation does not give access to the owner's
model account.

## Build it with us

Orqestria is open source, and we want to develop it together with the people who use it. If you feel like it, fix a bug,
add the feature you miss or improve a translation. You do not have to be an expert, and small changes are welcome.

| | |
| --- | --- |
| 🐞 **Something is broken** | [Report a bug](https://github.com/WiredSign/Orqestria-Coder/issues/new?template=bug.yml) |
| 💡 **Something is missing** | [Suggest a feature](https://github.com/WiredSign/Orqestria-Coder/issues/new?template=feature.yml) |
| 🛠️ **You want to build it** | [Read how to contribute](https://github.com/WiredSign/Orqestria-Coder/blob/main/CONTRIBUTING.md), then send a pull request |
| 🔒 **You found a security problem** | [Report it privately](https://github.com/WiredSign/Orqestria-Coder/security/advisories/new) |

The [contribution guide](https://github.com/WiredSign/Orqestria-Coder/blob/main/CONTRIBUTING.md) covers the setup, what a good change looks like and how a pull
request gets into the app.

---

## Run from source

You need the [requirements](#requirements) below. For a bundled runtime, extract the runtime archive and open its directory. Run:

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

### Commands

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

### Requirements

- macOS, Linux, or Windows 10 (2004 or newer) or 11, with **Node.js 24** or newer. The built-in SQLite module is used, and TypeScript runs without a build step.
  - On Windows, Orqestria runs in WSL 2: agents and the project's programs run only in a sandbox, and native Windows has none. The Windows app sets up and uses its own WSL distribution by itself. From source, clone and start it in a WSL terminal (Ubuntu or Debian) as on Linux, and open it in your Windows browser. Started natively in PowerShell it opens, but refuses every agent run and project program.
- **Git 2.38** or newer (on Windows, Git for Windows).
- At least one agent CLI, installed and signed in: `claude`, `codex` or `agy`. Without one you can still try everything with demo agents (`--scripted`).

## Data and safety

| What | Where |
| --- | --- |
| Data folder | `~/.orqestria` (change with `ORQESTRIA_HOME`). A `~/.codersai` folder from before the rename stays in use, database name included. It is owner-only and must not be inside a temp directory, because agent sandboxes can write there |
| Database | SQLite, `~/.orqestria/orqestria.db`. Backed up daily to `~/.orqestria/backups`. To restore, stop Orqestria and copy a backup over the database |
| Task worktrees | `~/.orqestria/worktrees`, one Git worktree and branch per work item. Orqestria never deletes a branch. A task reaches your default branch only when you integrate it, and only after its tests pass on the merge |
| API | `127.0.0.1` only. A bearer token, stored in a 0600 file, is required. Host and Origin are checked. The token is never accepted in URLs |
| Agent CLIs | They run with their own sandbox, permission and skill settings, never with bypass flags. Usage limits are shown only as the CLIs report them |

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

## Licensing

Orqestria uses [AGPLv3 only](LICENSE) with [origin and distribution notices](LICENSING.md).
You can keep the original artwork in your own installation. Independent releases
must use their own branding under the [separate logo policy](TRADEMARKS.md).
