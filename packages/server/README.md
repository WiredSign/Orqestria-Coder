# @orqestria/server

The Orqestria localhost runtime (DELIVERY-PLAN phase 1). It contains:

- the project registry;
- the global AI team;
- work items and their state machine;
- the durable SQLite event log;
- one Git worktree per work item;
- provider health;
- a token-protected HTTP API with an SSE event stream.

```bash
npm start                                  # from the repository root; http://127.0.0.1:4317
ORQESTRIA_HOME=~/.orqestria ORQESTRIA_PORT=4317 ORQESTRIA_UI_ORIGIN=http://localhost:5178 npm start
npm test -w @orqestria/server               # 106 tests against real Git repositories under .scratch/tests
node bin/orqestria.mjs doctor               # from the repository root: checks this machine and the data folder
```

`src/chat.ts` and `src/orchestrator.ts` are large; [CHAT-AND-ORCHESTRATOR.md](CHAT-AND-ORCHESTRATOR.md)
maps them.

## Storage

| | |
| --- | --- |
| Database | `$ORQESTRIA_HOME/orqestria.db` (default `~/.orqestria`). Node's built-in `node:sqlite`, so there is no native build step. WAL mode, foreign keys on. Migrations are in `src/migrations.ts`; a renumbered migration names its former ids in `replaces`, and a database that recorded one of them gets the new id recorded without the SQL running again |
| Event log | Table `events` is append-only, enforced by triggers. `id` is the global sequence. `project_seq` is gap-free per project. Optional `idempotency_key` |
| Write rule | Every state change and its event are written in one `BEGIN IMMEDIATE` transaction. Live subscribers only see an event after that transaction commits |
| API token | `$ORQESTRIA_HOME/token`, file mode 0600 |
| Worktrees | `$ORQESTRIA_WORKTREE_ROOT` (default `$ORQESTRIA_HOME/worktrees`), laid out as `<projectId>/<workItemId>` |

## Project supervision

The existing Agent Hub task supervisor responds to task/run events and checks durable commitments
every 30 seconds. `ORQESTRIA_SUPERVISION_INTERVAL_MS` changes that interval; `0` disables the timer
while retaining event reconciliation. Only the owning server starts supervision, after process and
publish recovery. Constructing a runtime for a CLI command does not take over live chat replies.

Checks read task/run/attempt state, not conversation transcripts, and healthy unchanged checks make
no model calls or chat messages. The existing scheduler repairs lost launches and safe continuations.
A live controller remains the owner during long quiet operations; streamed activity is not treated
as completed work. Existing operation timeouts still apply. Pauses, cancellation, approvals, provider
waits and archived projects retain their existing meaning.

A decision wakes the task's persisted speaker (`speakerAgentId`, otherwise Cortex), with its role,
authority, goal, affected work, bounded recent evidence and earlier recovery instructions. Every
actual unblock decision attempt uses the affected run's existing execution allowance, including
consultations and provider fallback. Pre-execution planning has no associated run allowance yet.
Retry does not silently increase it. Repeated normalized
instructions are fenced by the durable event log; semantic paraphrases still require owner judgment.

Interrupted work capable of writes or external tool calls without a durable successful result waits
for reconciliation; it is not automatically replayed. Planning and recovery decisions use isolated
tool settings. Their dispatch and process evidence is saved in the existing event log; old planning
calls without this proof require the person's reconciliation before continuing. Publish keeps its
existing external-operation reconciliation rules.
Completion requires completed runtime phases, current requirement/review evidence and a successfully
saved handoff in the same transaction as Done. A split specification must assign every overall
acceptance criterion to at least one child, so its existing reviewers actually check that promise.
The handoff reuses persisted tests, links, screenshots
when required by the preview, and acceptance steps. A lost card or a proven completed merge can be
recovered without another model call or merge. An evidence receipt ties the handoff to the current
requirements and results; a stale card is refreshed in place. Evidence consistency is checked mechanically; it does
not replace the configured reviewers' judgment about whether each requirement is satisfied.

## Safety rules enforced here

- **Locations.** Projects, worktrees and the data directory may not be inside temp directories (`/tmp`, `/private/tmp`, `/var/folders`, `$TMPDIR`). Agent sandboxes treat those as writable (`ai-dev-spec/PROVIDER-SMOKE-REPORT.md`).
- **What counts as a project.** It must be the root of a normal Git checkout: not a subfolder, not a linked worktree, and it must neither contain nor sit inside the Orqestria data directory.
- **Integration lock.** Adding or removing worktrees and making checkpoint commits is serialized per project.
- **Commits and worktrees.** The runtime makes checkpoint commits itself, as `Orqestria <noreply@orqestria.com>` (or `orqestria@localhost` with the setting `commits.linkAuthor` off), with commit trailers recording the work item and the actor. Every one of its own git commands that can run a repository hook (commits, merges, checkouts, staging, ref updates, new worktrees) runs with hooks switched off (`core.hooksPath=/dev/null` for every call, and on Windows an empty `hooks-empty` folder in the data folder; and `--no-verify` for commits; the one exception is main mode's commit in the person's own checkout, which runs their hooks, `launch/gitSteps.ts`), and every one runs with `core.fsmonitor=false`, so a hook or an fsmonitor program of a repository never runs from Orqestria's own git commands (`test/gitHooks.test.ts` fails when a call forgets the hooks setting). The patches it reads are made without the repository's textconv and external diff programs (`--no-textconv`, `--no-ext-diff`). The filters (clean, smudge and process), merge drivers and diff drivers a repository's config names, its submodules' included, are switched off too (`git.ts`); only a person's own commit from the Git page runs the content filters, so Git LFS keeps working there. What an agent runs, its own git commands included, is confined by the run's isolation and the CLI: on macOS and Linux by the OS sandbox around the run; on Windows Codex has its own sandbox, Claude Code has none and Antigravity's is not confirmed, so there the run guard (`src/runGuard.ts`) compares the person's project folder before and after every run that may change files and stops the task for approval when it changed.
- **A task worktree's `.git` pointer.** An agent run can rewrite it, so every git call in a task worktree gets `GIT_DIR` and `GIT_WORK_TREE` from the project's repository instead. After each run the pointer is checked: one the run changed is put back (event `worktree.git_pointer_restored`) and the run blocks.
- **Removing worktrees.** If a worktree has uncommitted changes, or commits that are not in the default branch, removing it needs an `approval`. Branches are never deleted.
- **Reconcile.** It only marks worktrees as missing and reports unknown ones. It deletes nothing.

## HTTP API

Every route except `GET /api/health` needs `Authorization: Bearer <token>`. Other rules:

- **Host and Origin.** The Host header must be `127.0.0.1:<port>` or `localhost:<port>`. A present Origin must be the server itself or `ORQESTRIA_UI_ORIGIN`.
- **Bodies.** JSON only, at most 1 MiB.
- **Idempotency.** `Idempotency-Key` replays the original response for a retried mutation (`POST`, `PUT`, `PATCH` or `DELETE`).
- **Actor.** `X-Orqestria-Actor` names the actor recorded on events.

| Method and path | Purpose |
| --- | --- |
| `GET /api/health` | Liveness and the last event id |
| `GET/POST /api/projects`, `GET/PATCH /api/projects/:id`, `POST /api/projects/:id/archive` | Project registry |
| `GET/POST /api/projects/:id/work-items`, `GET /api/work-items/:id` | Work items (the single item includes `createdBy`). A new item stores its workflow: `template` (a workflow key) or its type's default. Without `approvalPhases` it gets the gated steps of that workflow; a list, even an empty one, is used as sent |
| `PATCH /api/work-items/:id` `{title?, description?, acceptance?, priority?, template?, approvalPhases?, allocation?: {mode, leadAgentId?, reviewerAgentIds?}, expectedVersion?}` | Edit; `allocation.mode` is `auto`, `preferred` or `manual` (the last two need a lead, and a reviewer cannot be the lead). `template` picks another workflow while the item is in Backlog or Ready, and replaces its gates with that workflow's unless `approvalPhases` is sent too. Changes apply from the next phase; emits `work_item.updated` |
| `POST /api/work-items/:id/transition` `{to, reason?, expectedVersion?}` | State machine step |
| `POST /api/work-items/:id/archive` · `/restore`, `DELETE /api/work-items/:id`, `GET /api/projects/:id/archive` | Archive, restore or delete a work item with its subtasks; the archive view |
| `POST /api/projects/:id/archive-done` | Archive every done work item (the Done column's "archive all"); answers `{archived, kept}`, where `kept` are done items left on the board because a subtask is unfinished or a run is open |
| `POST /api/work-items/:id/worktree` `{baseRef?}` | Create (idempotent) the task worktree |
| `GET /api/projects/:id/worktrees`, `POST /api/projects/:id/worktrees/reconcile` | List and reconcile |
| `GET /api/worktrees/:id`, `GET /api/worktrees/:id/diff` | Status (changes, ahead, unmerged) and diff against base |
| `POST /api/worktrees/:id/checkpoint` `{message}`, `POST /api/worktrees/:id/remove` `{approval?}` | Milestone commit and removal |
| `GET/POST /api/agents`, `PATCH /api/agents/:id` | Global AI team |
| `GET /api/chat/cortex` | The CLI Cortex runs on now: the first one installed, signed in and not held, in the order Claude Code, Codex, Antigravity, with the reason for each one skipped |
| `GET/POST /api/projects/:id/chat` `{message, conversationId?, agentId?, skillId?, provider?, model?, effort?, autonomy?}` | Agent Hub conversations of a project (`provider`, `model` and `effort` pick Cortex's CLI, model version and effort level, checked against the CLI's own list; an agent always uses its own; `autonomy` (auto, autonomous, approval; default auto) also sets what a reply may ask the person: Autonomous never asks, Approval asks about decisions that change what gets built, Auto only about choices that cannot easily be undone); a post stores the message and a reply in progress, then runs one read-only CLI task in the repository (emits `chat.message_posted`, live-only `chat.activity`, then `chat.message_completed`). One reply at a time per conversation |
| `GET/DELETE /api/chat/:conversationId`, `POST /api/chat-messages/:id/cancel` | Load, delete, stop a reply. Stopping a round's draft, or its final answer while it runs, ends the whole round; stopping one view skips that view |
| (in a chat message) `@Name` | ContentTrail's @-mentions: a teammate the person mentions answers that turn as a guest (`invitedBy: "person"`), further teammates the person mentioned answer in turn; nobody twice. An agent's `@Name` in its own text brings nobody in |
| (in a speaker's reply) `orqestria-consult` | A consult round (`chatRound.ts`): the speaker names at most 2 teammates with a question each. Its reply becomes the round's draft (`round.step: "draft"`, proposes nothing). The teammates answer it at once (`"view"`, `invitedBy`: the speaker; no blocks, 10 minutes each, skipped when out of quota). Then the speaker writes one final answer (`"final"`) with up to 8 work items; titles past a reply's limit are kept in `proposalOverflow`. Later prompts and the summary see a round as its final answer. A task block wins over a consult block |
| `POST /api/chat-messages/:id/finish-round` | The final answer of a round that has none (stopped, failed, or cut off by a restart), from the views that came in; 409 while something of it runs, once it has an answer, or after a later message of the person |
| `GET/PATCH /api/projects/:id/hub-settings` | Agent Hub task settings: `onTask` (ask, chat or board), `planningOpinions` (0–5), `reviewRounds` (1–10), `restarts` (0–5), `strictness` (lenient, balanced, strict, maximalist), `mergeAtEnd`, `mergeBranch` (null: the main branch); the GET also gives the defaults, the ranges and the branches |
| `POST /api/chat-tasks/:id/choose` `{path}`, `/answer` `{answer: yes\|no}`, `/dismiss`, `/cancel` | An Agent Hub task: board or chat, the start or merge question, closing the pinned card, cancelling it before its work starts (while it is chosen, planned, specified or waits for the go: the step in progress stops; 409 after that). A task given in a message (`autonomy`: auto, autonomous, approval) gathers planning views, gets a specification (`orqestria-task-spec`), becomes work items with a run policy (chat mark on the board), starts, and is merged into the chosen branch; its notes are `kind: "note"` messages. A planning view that takes over 10 minutes, is stopped, or fails is skipped with a note and the task goes on; a specification block that is missing or not valid JSON is asked for again twice, saying what was wrong, before the task fails. Stopping the specification reply cancels the task |
| `GET /api/projects/:id/branches` | The branches a task can be merged into, and the main one (origin's default, main or master) |
| `POST /api/chat-messages/:id/proposals/:index` | Put a work item the reply proposed (a `orqestria-work-items` block) on the board; once per proposal (emits `chat.proposal_created`) |
| `GET /api/events?after=&projectId=&limit=` | Event log page |
| `GET /api/events/stream?projectId=` | SSE. Replays after `Last-Event-ID` (or `?after=`), then sends live events, with no gaps or duplicates. Read it with `fetch()`, because tokens are never accepted in URLs. With `projectId`, events of other projects and global events are left out, except `workflow.changed` (`projectId: null`), which reaches every client |
| `GET /api/providers/health?refresh=1` | CLI install, version and auth probes. Quota is always `unknown` here |
| `GET /api/projects/:id/launch`, `POST /api/projects/:id/launch/plan` `{target, choices?}` | Open project: the targets (finished tasks, `main`, the recipe's remote targets) and what runs; the Plan of one target (`target` is `{kind: "task", workItemId}` or `{kind: "main"}`; `choices` switches steps and services by id) |
| `POST /api/projects/:id/launch/start` `{target, choices?, commitMessage?, planDigest?}` | Start it; answers 202 with the environment `preparing`. A `planDigest` that no longer matches the Plan is refused with 409 and `details.reason: "plan_changed"` |
| `GET/PUT /api/projects/:id/launch/recipe`, `POST /api/projects/:id/launch/recipe/detect` | The recipe in charge, saving `settings.launch`, and detection now. While a repo file is in charge (`editable: false`) PUT is refused with 409 `conflict`, and an empty body (`{}` or none) with 400 `validation_error`. An invalid recipe is a 400 `validation_error` whose `details.issues` are `{path, message}` (`services.0.run`); an issue about an `env` key rather than its value also has `on: "key"` |
| `POST /api/launch/environments/:id/retry` · `/skip` · `/stop` · `/restart` · `/send-back`, `GET /api/launch/environments/:id/log?tab=` | Control one environment; `restart` stops and starts the services of a running environment again and runs no step (409 otherwise); `send-back` posts the failing log to the task as a change request when the task has an open run (`sentBack: true`), otherwise as a plain comment that its next run reads (`sentBack: false`); the log of one tab (`setup` or a service id) |

## Workflow engine (phase 2)

`src/orchestrator.ts` is ordinary deterministic code, not an AI. It drives each work item through the steps of its workflow. The step types (phase definitions, rubrics and knowledge write points) are in `src/workflow/templates.ts`; the workflows themselves are stored and editable (below). The built-in ones, under the old template names as keys:

| Workflow key | Steps |
| --- | --- |
| `task` | specification → design → implementation_plan → implementation → testing → documentation |
| `small` (default for subtasks) | implementation → testing → documentation |
| `bug` | diagnosis → fix_plan → fix → regression → documentation |
| `spike` | investigation → decision |
| `epic` | planning, which produces dependency-linked child work items (a validated DAG) |

Two more step types, `knowledge_review` (first) and `knowledge_update` (last), can be placed in any workflow; no built-in has them. A review reads the Knowledge Base's index, hands its relevant documents and notes to later steps, flags outdated documents and asks about contradictions; an update rewrites, proposes or flags the documents the change made out of date once its reviewers approve (see `src/workflow/knowledgeSteps.ts` and docs/superpowers/specs/2026-10-19-knowledge-steps-design.md).

**Stored workflows** (`src/workflow/store.ts`, migration 0025). The `workflows` table holds every workflow: a straight line of steps, at most one per step type, with each step's own settings (lead, reviewers, model level or exact model, instructions, TDD, skills, knowledge reads, gate, revision rounds, board column, texts, tests); `automatic` holds the settings of the engine-inserted steps (merge resolution, preview) by slot. Each work type has one default workflow. The built-ins are seeded at start-up and can be reset, never archived. `model_levels` says which model Light, Balanced and Strong mean on each CLI; it is read at each execution. A run stores `workflow_id`, `workflow_version` and a snapshot of its steps (`runs.steps`) at start, and `stepFor(run, phase)` lays that snapshot over the step type, so editing a workflow never changes a running run; a run without a snapshot uses the step types as they are. The work item's own settings win over the workflow's: its allocation mode and lead, its reviewers in manual mode, its per-agent models, its review rounds (then the step's, then the Board setting) and its approval gates. The budget is the start option, then the project's `maxExecutionsPerRun`, then the workflow's `budget`, then 40.

| Method and path | Purpose |
| --- | --- |
| `GET /api/workflows?archived=1` | The workflows in use, built-ins first; `archived=1` adds the archived ones |
| `GET /api/workflows/:key` | One workflow with its `problems` and `warnings` |
| `POST /api/workflows` `{fromKey, name?}` | A new custom workflow, copied from `fromKey` (201) |
| `POST /api/workflows/:key/check` `{name, defaultFor, steps, automatic?, layout?, budget?}` | Checks a draft without saving it: `{problems, warnings}`. Out-of-range numbers come back as `out_of_range` problems |
| `PUT /api/workflows/:key` `{…draft, version}` | Saves it as the next version. A stale `version` answers 409 `version_conflict`, before the draft's problems are looked at; a workflow with problems answers 400 `validation_error` with the list. Marking a work type as its default moves the type here from the workflow that had it |
| `POST /api/workflows/:key/reset` | A built-in back to the shipped one |
| `DELETE /api/workflows/:key` | Archives a custom workflow; refused for a built-in and while it is a work type's default |
| `GET /api/model-levels` | The model of each level on each CLI |
| `PUT /api/model-levels` `{"claude-code"?: {light?, balanced?, strong?}, codex?: …, antigravity?: …}` | Changes only the levels given and answers the whole table |
| `POST /api/knowledge/outdated/:flagId/dismiss` | A person closes one outdated flag of a document (`GET /api/knowledge/:documentId` lists the open ones under `outdated`) |
| `GET /api/work-items/:id/proposals` | The document changes of the item's Knowledge update that wait for a person |

Every change to a workflow (new, saved, reset, archived) and to the model levels emits `workflow.changed` with `projectId: null`; the event stream passes it to every client, and the Workflows page and an open task modal reload on it.

**One phase attempt**

Specification and planning do not start from a title alone: a work item with neither a description nor acceptance criteria blocks before any agent runs, and the person adds them and retries.

1. Pick the lead by the work item's allocation mode (MASTER-PRD "Allocation modes"):
   - **auto** (the default): the step's chosen lead when it is available and not near its quota, otherwise the agent whose role matches the phase best, or the least busy agent;
   - **preferred**: the named lead when it is available, otherwise as in auto;
   - **manual**: the named lead only. If it is inactive, the run blocks with that reason; if its provider is out of quota, the run waits for that provider. It is never handed to another agent, and the alternative-lead rule does not apply.
2. Pick the step's reviewer count (1–3, default 2). They are never the lead, and the engine prefers providers that differ from the lead's and from each other. With manual allocation the item's chosen reviewers are used (the available ones); otherwise the step's chosen reviewers who are available, minus any on the provider of the lead actually picked (recorded, and kept out of the fill for that attempt). The rules pick the rest.
3. Run the lead through the execution backend:
   - read-only phases produce a document;
   - write phases change files in the task worktree.
4. Freeze the artifact. For a write phase, the runtime makes a checkpoint commit, and the artifact is the branch diff without the lead's own summary.
5. Run the reviewers in parallel, blind to each other, on the same artifact hash. They get the approved documents the lead read, at the same versions, and may read the repository to check what a document says about the code.
6. Apply the review rules:
   - substantiated critical or major findings, a rejection, or an unparseable review all block. The reviewer prompt defines the severities: major means the next phase would build or ship the wrong thing; a typo or wording problem is minor even when quoted;
   - findings of taste alone do not block;
   - a rubric item about approved project knowledge is asked only when the attempt has some;
   - a blocked attempt gets the item's review rounds, else the step's, else the Board setting (3 unless changed). When another agent can take over, the last round is an alternative lead's: it takes over after the lead's second round and revises once. Then the run is explicitly `blocked`, with the reviewers named in the reason;
   - the next attempt gets the blocking findings and, apart from them, the smaller ones (minor, suggestion; at most 20);
   - a revision edits the previous version: a document or plan lead gets it in the prompt, a change lead finds it in the worktree;
   - a revision's reviewers get the previous round's findings and what changed since the previous version. They check those findings first, and raise a new critical or major finding only in what changed or when the next phase would build the wrong thing.
7. When the attempt is approved, the Knowledge Base write and the phase completion happen in one transaction: spec, architecture, implementation plan, implementation note, bug, spike or plan. Later phases receive the approved documents as context and record which revisions they used (`context_refs`).
8. If the work item or project lists the phase in `approvalPhases`, the run waits for `POST /api/approvals/:id/decision`.

**Testing phases.** These run the project's `settings.testCommand`, an argv array, with no shell and a timeout. A failure reopens the step's on-failure target, by default the latest earlier Implementation or Fix step, with the test output as a finding. `Affected` tests run `settings.testCommandAffected` where a project has one; the merge-time run is always the full `testCommand`. Fix attempts are capped by the item's review rounds, else the step's fix attempts (1–5), else the Board setting.

**Preview (screenshots of UI changes, `src/preview.ts`).** The person sees what was made without starting the app. On by default; the System page switch (`previews.enabled`) turns it off for every project, `settings.preview = false` for one project.
- A project is previewed when its `package.json` has a `dev` script of a known front-end tool (Vite, Next, Nuxt, Astro, Angular, SvelteKit and others; run with the project's package manager), or as `settings.preview` says: `{ "command": [...], "url": "http://localhost:{port}", "setup": [...], "paths": ["/"], "mobile": false, "readyTimeoutSeconds": 90 }`, every field optional. Pages that adapt to the screen (a viewport meta tag) are checked at 1440, 768 and 375 px; `mobile: false` keeps the desktop size only, `true` checks every page at every size. `{port}` is a free port, also given as `PORT`; without a url the first local address the server prints is used.
- Runs of a previewed project get a Preview phase right after the code change's tests. The change's lead ends its summary with an `orqestria-screens` block (path, title, what must be visible, and optionally clicks, steps, the sign-in role, the state with the answers that lead to it, and sizes; preview.ts `Screen`); without one the project's `paths` are taken, `[]` takes none.
- The orchestrator, not an agent, starts the dev server in the worktree (with the project's `node_modules` linked in and `BROWSER=none`), opens the screens in the installed Chrome through playwright-core (once per screen, resized through the sizes; the tablet size is measured, its picture is not kept), and stops it. Files the dev server wrote are removed and tracked files it changed are restored, so nothing of it is committed. The phase never blocks the run; a server that does not start is reported with its output.
- A code change that waits for a person (an approval gate, the Review column) is photographed before the question, so the decision is made with the pictures.
- The pictures are attachments owned by the report artifact (`preview_shots` says what each shows). They show on the task's Screenshots tab (every preview) and among its attachments (the latest one, given to later agents apart from the person's files), in the Agent Hub conversation of a task given there, and in the work item's implementation note in the Knowledge Base (`## Screenshots`, as `![title](attachment:ID)`). `GET /api/work-items/:id/previews` lists them.

**Open project (`src/launch/`).** The topbar's black Open project button runs a finished, not yet merged task's branch in its own worktree, so the person can review it live before merging. It first builds a Plan (the folder, the `.env` values written, every command, the URL), and only what the person starts from the Plan runs. The one command that runs earlier is main mode's `database.pendingCheck`, which is run to build the Plan (not when the recipe file's `database` section differs from the default branch's, and not when something already answers on the app port). Main mode runs the person's own checkout instead. When it is on another branch, the Plan offers the switch to the default branch, unticked; while it stays unticked the Plan warns which branch runs ("Runs feature, not main."). When that branch also has changes, Commit (with a message) and Stash are offered, both unticked, and in the dialog ticking one unticks the other; switching needs one of them. `git pull --ff-only` is offered ticked when the checkout is behind its upstream. An install is ticked when its lockfile changed since Orqestria's last install there, and offered unticked when Orqestria has not installed there yet. The migrate step is ticked when the recipe's pending check finds migrations, and offered unticked when there is no check, it could not run, or the branch changed it. Remote `targets` are only opened.

**The launch recipe.** It says how a project is prepared and started. The first source that exists wins, and a source that exists but is invalid is an error, never a fall-through:
1. `.orqestria/launch.json` in the folder being started: the task's worktree in task mode, the checkout in main mode. It is versioned with the branch, so a task can bring its own change.
2. `settings.launch`, next to `testCommand` and `preview`. The dialog's Edit recipe saves it (`PUT /api/projects/:id/launch/recipe`); it is read-only there while a repo file is in charge.
3. Detection: Laravel (`artisan` and `composer.json`: composer install, migrate, `artisan serve`, the front-end `dev` script, `queue:work`, and `schedule:work` when the app schedules jobs), else a Node front end (a `dev` script) with the configurations of `.claude/launch.json` and Prisma migrations. After the first successful start of a detected recipe, what detection gives in the main checkout is saved to `settings.launch` (never what a task's branch gives; nothing when the main checkout gives none).

The shape is strict (an unknown key is an error). Every top-level field is optional; inside them `run` is required, and so are `database.migrations`, `pendingCheck.run` and `pattern`, and a target's `name` and `url`:

```json
{
  "url": "http://localhost:{port}",
  "mainPort": 8000,
  "env": { "APP_URL": "http://localhost:{port}", "VITE_PORT": "{port:vite}" },
  "steps": [
    { "id": "composer", "run": ["composer", "install", "--no-interaction"], "when": "changed:composer.lock" },
    { "id": "migrate", "run": ["php", "artisan", "migrate", "--no-interaction"], "when": "migrations" }
  ],
  "services": [
    { "id": "serve", "kind": "web", "run": ["php", "artisan", "serve", "--port={port}"], "ready": { "http": "/" } },
    { "id": "vite", "run": ["npm", "run", "dev", "--", "--port", "{port:vite}"], "ready": { "log": "ready in" } },
    { "id": "queue", "kind": "queue", "run": ["php", "artisan", "queue:work"] },
    { "id": "scheduler", "kind": "scheduler", "run": ["php", "artisan", "schedule:work"] }
  ],
  "database": { "migrations": "database/migrations", "pendingCheck": { "run": ["php", "artisan", "migrate:status"], "pattern": "\\bPending\\b" } },
  "taskMode": { "blankEnv": ["EXAMPLE_SOCIAL_ACCESS_TOKEN"] },
  "targets": [{ "name": "Staging", "url": "https://staging.example.com" }],
  "readyTimeoutSeconds": 90
}
```

- `url`, `env`, `mainPort`: `url` is what opens (http or https, no credentials). `{port}` is the app's free port and `{port:<id>}` a port of its own; an environment keeps its ports while it runs, and once stopped it trades a port another program took meanwhile for a free one. `env` is written over the copied `.env` in task mode (single-line values). `mainPort` is the port the app has in main mode: when something already answers there, nothing is started and the URL just opens. Without `mainPort`, main mode uses 8000 when a service runs `artisan serve` (its default), and otherwise a free port of its own.
- `steps`: `id` and `run` are required, `label` and `when` optional. `id` is a lower-case letter followed by lower-case letters, digits and dashes, 31 characters at most, and unique across steps and services; `env`, `database` and `url` name sections of the recipe, so no step or service can have them. `when` is `always` (the default), `migrations` (the task brings migrations) or `changed:<file>` (that lockfile differs from the main checkout's, or from the one at the last install in this worktree). A step times out after 10 minutes.
- `services`: `id` and `run` as for steps, plus optional `label`, `kind` (`web`, `queue`, `scheduler` or `other`, the default) and `ready`: `http` (a path on the service's address), `port` (`true`) and `log` (a regular expression). Every check given has to pass. A `web` service with no `ready` of its own (the app, or one with a port of its own) is ready once `GET /` answers on its address: the recipe's `url`, else the address it prints, else its port; when it never answers within the timeout the start fails with "<id> did not answer at <url> within 90 s. Check its log in the <id> tab." Any other service with no check is ready once it has stayed alive 3 seconds. A service that exits before it is ready fails the start at once, with its log. `readyTimeoutSeconds` is 90 by default, clamped to 5–600.
- `database`: `migrations` is the migrations folder (inside the repo), `connection` is `sqlite`, `mysql` or `pgsql` (default: the `.env`'s `DB_CONNECTION`), `path` the SQLite file. `pendingCheck` is run in main mode: the output lines that match `pattern` count as pending migrations.
- `taskMode.blankEnv`: `.env` keys emptied in task mode. `targets`: `{ name, url }` remote addresses that are opened, never started.

**Refused commands.** Every command, from every source, is an argv list run without a shell in the target folder. The recipe is invalid if a command is one of these, and the error says which:
- `artisan` `migrate:fresh`, `migrate:reset`, `migrate:rollback`, `migrate:refresh` and `db:wipe`, also abbreviated the way artisan accepts it, in any case (`migrate:fr`, `mi:fresh`, `db:w`); `migrate`, `migrate:status` and `db:seed` stay allowed;
- `prisma migrate reset` and `prisma db push --force-reset`;
- `rails` or `rake` `db:drop`, `db:drop:all`, `db:reset`, `db:schema:load`, `db:structure:load`, `db:setup`, `db:migrate:reset`, `db:purge`, `db:truncate_all`, and the rollbacks `db:rollback`, `db:migrate:redo` and `db:migrate:down`, each also for one database of a multi-database app (`db:drop:primary`, `db:rollback:primary`).

They are found after any program name (`php artisan …`, `./vendor/bin/sail artisan …`, `npx prisma …`) and inside a word that holds a command line (`sh -c "…"`). This guards against accidents; it is not a sandbox. A task's branch may have written `.orqestria/launch.json` itself. The steps and services that differ from the default branch's file carry a "changed by this task" badge in the Plan, and so does the `.env` step in task mode when the `env` section differs; a changed `taskMode`, `database` or `url` section gives a warning line instead, the `url` one naming the address that opens now (in main mode only `database` and `url` do).

**Task mode.** Everything runs in the task's worktree, on its branch. The person's checkout is only read from (`.env`, `vendor/`, `node_modules/`, lockfiles), and nothing is written to it.
- `.env` is copied from the main checkout and the recipe's `env` is applied on top. The start is blocked when git does not ignore `.env` in the worktree. `vendor/` and `node_modules/` are cloned with `cp -c -R`, never symlinked, and an install step runs only when its lockfile changed.
- The worktree's `git status` is kept as it was: after each step (one that failed or was stopped too) and when the services stop, a changed tracked file is restored, and a new untracked file (a step's or a service's) is removed when the environment stops. A tracked change that cannot be restored (a staged one, for example) is never removed: the step fails, and the setup log and the environment's error name the file. When the agents pick the task up again (a run starts or resumes, or the task leaves its finished state), the `.env` and the clones Orqestria put there, and the files it had already recorded, are removed; nothing else in the folder is put back or removed, because it is the agents' work from then on.
- **Database.** The task gets its own copy only when its branch adds or changes files in `database.migrations`; the Plan names them and the copy can be switched off. With the copy off the migrate step is off and cannot be switched on ("Switch the database copy back on to run this task's migrations"), because a review never changes the shared database's schema. The same holds for any step that migrates (`artisan migrate`, `rails db:migrate`, `prisma migrate deploy`, `prisma db push` and the like, also inside `sh -c`), whatever its `when`: it runs only on the task's own copy, and is off and locked otherwise. Without migrations the task uses the shared database. The copy is named `<db>_t<first 8 characters of the task id>` (MySQL, PostgreSQL), or is `<home>/launch/<projectId>/<workItemId>/database.sqlite` made with SQLite's own backup, so rows that are only in the `-wal` file are in it. It is made once per task, offered again when the branch's migrations changed since, and dropped when the task is integrated, archived, deleted or its worktree removed (not on Stop all, a restart or a resumed run).
- **Queue and scheduler.** Services with `kind` `scheduler` are off by default; the person can switch them on in the Plan. On the shared database `QUEUE_CONNECTION=sync` is written and no `queue` service starts, so the task's code never takes jobs the person's own app queued. On a database copy the queue worker starts against the copy. The keys in `taskMode.blankEnv` are written empty. The Plan always warns that the environment uses the main `.env`'s live third-party keys, apart from the blanked ones.
- Passwords and every other value read from the main `.env` stay out of Orqestria's own logs, events and URLs. The one exception is the database name or SQLite path that the Plan names for the task. The Plan lists the values it writes over the `.env` (the recipe's `env`, the database, `QUEUE_CONNECTION=sync`) as `KEY=value`, and the blanked keys as `KEY=`; Orqestria's own log lines name keys without their values. A command's own output is shown as printed. MySQL and PostgreSQL passwords go through `MYSQL_PWD` and `PGPASSWORD`, never argv.
- At most 3 task environments prepare or run at once (main mode does not count). Every tab keeps the last 64 KiB of its log.

**Lifecycle.** A task environment stops when the task is integrated, its worktree is removed, it is archived or deleted, its run is cancelled or resumes (a send-back), the person clicks Stop all, or Orqestria shuts down (SIGTERM to the process groups, synchronously). At startup `recover()` stops the groups it left, but trusts a pid only when that process started within 15 s of the record, so a reused pid is never killed; it also tears down the environments of tasks that moved on while Orqestria was down. Approving a task in Review does not stop it.

**Executions.** Each agent run is recorded in `executions`: provider, model, state, usage and quota observations, plus a bounded log.
- On `model_unsupported`, the engine tries the agent's fallback models.
- On `rate_limited` or `quota_exhausted`, the agent is cooled down and the lead role is handed to another agent.
- Every run has an execution budget: `maxExecutions` on start, else the project setting `maxExecutionsPerRun`, else the workflow's `budget`, else 40.

**Controls and recovery**
- `pause`, `resume` and `cancel` abort the running CLIs through their process group. `resume` on a blocked run retries the current phase with a fresh revision budget, and with the findings it was blocked with.
- At startup `recover()` marks executions that were in flight as `interrupted` and re-queues their attempts. Lead executions that already succeeded, and reviews already stored, are reused.
- **Orphaned CLIs.** An agent CLI runs in its own process group, so it can outlive a runtime that was killed. Each execution records its process group (`executions.pgid`). Before re-running an attempt, `recover()` stops a group that is still alive (SIGTERM, then SIGKILL after 3 s), but only if that process started within 15 s of the execution, which protects against pid reuse. It emits `execution.orphan_stopped`.

**Epics and dependencies**
- **Planned items start by themselves.** Items the planning agent writes under an epic start once they are ready, either right after planning or when their dependencies finish. Independent items run in parallel within the concurrency limits. A project can turn this off with `settings.autoStartPlanned = false`, and a failed start emits `run.autostart_failed`.
- **Dependent work sees its dependencies.** A work item whose dependencies are done but not yet integrated starts from their branches: the first is the base, and the others are merged in (no fast-forward, hooks off).
  - The worktree's base is the result, so the item's own diff, commits and reviews exclude its dependencies' changes.
  - `run.started` records `basedOn`.
- **Conflicting dependency branches are resolved by an agent.**
  - When a merge conflicts, it stays in progress, and the run starts with a **merge resolution** phase. This is a write phase with two blind reviewers. The lead gets the conflicted files and the rules: keep both sides' intent, remove every marker, change nothing else.
  - Reviewers judge the combined diff of the resolution. The resolution is committed as a merge commit with both parents. The worktree's base then moves to it, so later phases review only the item's own change.
  - Further dependency branches are merged after that, and each conflict gets its own resolution attempt.
  - Events: `worktree.merge_conflict`, `worktree.merge_resolved`, `worktree.dependency_merged`. The worktree keeps `merge_state` (migration 0007).
  - If resolution still fails after the revision rounds and an alternative lead, the run is blocked as usual. A planned item whose automatic start fails for any other reason moves to Blocked, with the reason on its card.
- **A phase that needs no changes can pass review.** If a write phase produces no diff, the artifact carries the lead's explanation, fenced as data. Reviewers are told to read the files and approve only if every acceptance criterion is already met; the work may already be done by the dependencies or a merge resolution.
- **Conflict markers are never committed.** Before any write phase commits, changed and unmerged files are scanned for conflict markers (`<<<<<<<` and `>>>>>>>` lines, plus `=======` lines in such files). Any marker found sends the attempt back with a major finding naming the file and line.

**Backends.** `ORQESTRIA_BACKEND=cli` (the default) runs the real CLIs through `@orqestria/providers`. `ORQESTRIA_BACKEND=scripted` runs no model; it is meant for demos and UI work and uses no quota.

| Method and path | Purpose |
| --- | --- |
| `POST /api/work-items/:id/start` `{template?, maxExecutions?, queue?}` | Start a run (from backlog or ready, with dependencies done); with `queue`, at the project's "tasks at once" limit the item waits in Ready instead (`{queued: true, workItem}`) |
| `POST /api/work-items/:id/pause` · `/resume` `{note?}` · `/cancel` | Run control |
| `GET /api/work-items/:id/run` | Run with attempts, reviews and executions |
| `GET /api/projects/:id/board` | Board snapshot (cards with phase, lead, reviewers, working agent, verdict, approval, `reviewPending`, `integrated`) and `lastEventId` |
| `GET /api/projects/:id/board-settings`, `PATCH` `{maxActiveRuns?, …, autoPullBacklog?, reviewColumn?, deployColumn?}` | Board settings (ContentTrail's guardrails plus Orqestria switches; see `src/boardSettings.ts` for where each applies). Only values that differ from the default are stored, in `settings.boardThresholds` and `settings.boardOptions` |
| `GET /api/projects/:id/approvals?state=pending`, `POST /api/approvals/:id/decision` `{decision, comment?}` | Approval gates |
| `GET /api/artifacts/:id` | Frozen artifact |
| `GET /api/projects/:id/knowledge`, `GET /api/knowledge/:docId` | Knowledge documents and revisions |
| `POST /api/agents/seed` | Default team (Leo, Orion, Maya, Nova, Cleo) when the team is empty |

While an agent works, the stream also carries `execution.activity` events. They are live-only: they have no id, are never stored and are never replayed.

## Conversation, Git timeline, integration, dashboard (phase 3)

| Method and path | Purpose |
| --- | --- |
| `POST /api/work-items/:id/comments` `{kind, body}` | `comment` (agents read it on their next run) · `change_request` (restarts the current phase with it) · `stop` (pauses the run; the instruction is given on resume) |
| `GET /api/work-items/:id/conversation` | Timeline of comments, lead summaries, reviews and milestones |
| `GET /api/work-items/:id/worktree` | Worktree status for the item |
| `GET /api/worktrees/:id/commits`, `GET /api/worktrees/:id/commits/:sha` | Task-branch commits and per-commit diff (only commits on that branch) |
| `POST /api/work-items/:id/integrate`, `GET /api/work-items/:id/integrations` | Integrate a done item into the default branch; history |
| `GET /api/dashboard` | Project counts, agent activity, pending approvals, reported quota, recent activity |
| `GET /api/projects` | Now includes `stats` (running, blocked, waiting, done) |

Integration happens in a separate worktree. The test command runs on the merge result. The default branch then moves only by compare-and-swap, or by fast-forward of a clean checkout. A dirty checkout is never touched: the merge stays on `cai/integrated/<id>`.

## Knowledge Base, skills, Sentry (phase 4)

| Method and path | Purpose |
| --- | --- |
| `GET /api/projects/:id/knowledge?docType=` · `POST` `{docType, title, content}` | Documents (with pending proposal and stale counts); a person's new project document |
| `GET /api/projects/:id/knowledge/search?q=&docType=` | FTS5 search; matches marked `[[ ]]` in the snippet |
| `GET /api/projects/:id/knowledge/consistency` | Documents against code and accepted requirements |
| `GET /api/knowledge/:docId` · `PATCH` `{content, title?, expectedVersion}` | Document, revisions, proposals · a person's edit, which protects the document |
| `GET /api/knowledge/:docId/diff?from=&to=` or `&proposal=` | Line diff between revisions or against a proposal |
| `POST /api/knowledge/:docId/protection` · `POST /api/knowledge/proposals/:id/decision` `{decision}` | Protection on or off · accept or reject an agent's proposal |
| `GET /api/work-items/:id/stale` · `POST /api/work-items/:id/revalidate` | Stale flags · a person confirms the work still holds |
| `GET /api/skills?projectId=` · `POST /api/skills/discover` · `GET /api/skills/sources` · `POST /api/skills/paths` | Catalog (with duplicates and rules) · scan · folders and whether each CLI's own skills are off · extra folders |
| `POST /api/skills` · `POST /api/skills/import` · `GET/PATCH /api/skills/:id` | Write (trusted), import (untrusted), read, edit. `agentIds` limits the skill to those agents (`agentScope: "assigned"`; empty means every agent); `active: false` blocks it. A discovered skill keeps its file content read-only |
| `POST /api/skills/:id/trust` `{trust, acknowledgeExecutable?}` | Trust, revoke or block; trusting executables needs the acknowledgement |
| `POST /api/skills/:id/assignments` `{agentId?, phase?, projectId?, mode}` · `POST /api/skill-assignments/:id/remove` | Mandatory / dynamic / disabled rules |
| `GET/POST /api/projects/:id/sentry` · `POST /api/projects/:id/sentry/reconcile` · `GET /api/work-items/:id/sentry` | Settings (credentials write-only), linked issues · pull unresolved issues · the issue behind a Bug |
| `POST /hooks/sentry/:projectId` | Sentry webhook. No token and no Host check: the HMAC signature of the body is the authentication; deliveries are deduplicated by `Request-ID` |

- **Knowledge.** Writes to a human-edited document become proposals; a new revision flags open work items built on the older one; agents get project-wide and related documents as context.
- **Skills.** A skill reaches a prompt only when trusted in its current version, fenced as reference data. The CLIs' own skill loading is off for Claude Code and Codex (agy has no switch).
- **Sentry.** One Bug per issue. Auto-investigate (the default) waits for approval after the fix plan; auto-fix is opt-in; a recurrence reopens the Bug. Personal data is not stored.

## Reliability, quota scheduling, settings (phase 5)

| Method and path | Purpose |
| --- | --- |
| `GET /api/system` | Version, uptime, data folder, database size, integrity, backups, provider scheduling state, settings |
| `POST /api/system/backup` · `POST /api/system/integrity` | Backup now (`VACUUM INTO`, mode 0600) · run `PRAGMA quick_check` |
| `GET/PATCH /api/settings` | `quota.holdPercent`, `quota.softPercent`, `providers.maxConcurrent`, `backups.intervalHours`, `backups.keep` (validated ranges) |
| `GET /api/providers/usage?days=` | Runs and reported tokens per CLI and UTC day, plus holds, degraded marks and process slots |

Scheduling:
- A CLI whose reported window is at the hold percentage, or that returned a rate-limit or quota error, is held for every agent using it.
- Runs that cannot find any agent because of a hold wait, then resume by themselves.
- A CLI with three unparseable outputs in a row is skipped for 15 minutes.
- Quota comes only from the CLIs' own reports: Claude Code in its run stream; Codex from its session files (agent runs keep them for this) and Antigravity from `agy -p /usage`, both read after each of their runs and every 5 minutes while an active agent uses them (`quotaPoller.ts`). Antigravity counts only the model groups the active agents' models belong to.

The `orqestria` command (`bin/orqestria.mjs`):

| Command | Purpose |
| --- | --- |
| `start [--port N] [--home DIR] [--scripted]` | Run the runtime |
| `doctor [--skip-providers]` | Check the machine and the data folder |
| `backup` | Database backup |
| `token [--rotate]` | Show where the API token is, or replace it |

## Git page

Behind the Git page (`#/git`; `ai-dev-spec/ENGINEERING.md` has the rules). The routes under a project read the project first, and an id of another project is a 404; the document route takes the project from the document. Git runs by argv with no prompts and a timeout; the only write is `POST …/git/commit`.

| Method and path | Purpose |
| --- | --- |
| `GET /api/projects/:id/git/graph?limit=&skip=` | A page of the commit graph (`limit` 300 by default, up to 1000) over all local branches and worktree HEADs, with the `developments` and `attribution` of its commits, `tips` and `hasMore` |
| `POST /api/projects/:id/git/graph` `{skip, limit, tips}` | "Load more": the first page's tips go back in the body |
| `GET /api/projects/:id/git/changes` | Uncommitted changes of the project folder and of each task worktree, with whether the work item is being worked on |
| `GET /api/projects/:id/git/changes/diff?scope=&path=` | An uncommitted file's diff, bounded at 512 KiB with `truncated` |
| `GET /api/projects/:id/git/commits/:sha` · `GET …/commits/:sha/diff?path=` | A commit's files, attribution, development and knowledge · one file's diff |
| `GET /api/projects/:id/git/developments/:workItemId` | A development's card: agents with CLI, model and tokens as reported, the chat, the documents |
| `POST /api/projects/:id/git/commit` `{scope, paths, seen, message}` | A person's commit of the selected files (`scope` is `checkout` or a worktree id). Refused for an entry that changed since `seen`, in a task worktree while its work item is being worked on, during a merge, cherry-pick, revert or rebase, with unmerged files, without a git identity, or with a work item or actor trailer in the message. Hooks are off; other staged changes stay |
| `GET /api/knowledge/:docId/developments` | The work items that wrote a document or were built on it |

## UI

When `packages/ui/dist` exists (`npm run build -w @orqestria/ui`), the runtime serves the app at `/`.
- The token is injected into the app page only, with a strict Content-Security-Policy and the same Host check as the API.
- For development, run the Vite dev server (`npm run dev:ui`). It proxies `/api` and injects the token from `$ORQESTRIA_HOME/token`.

## Not done yet

tmux-managed long interactive sessions, task-scoped permission rules for Antigravity, quota sources for Codex and Antigravity (none is reported).
