# @orqestria/ui

The board, AI cursor presence and sidebar project switcher originated in ContentTrail. The UI uses framework-neutral TypeScript and CSS.

```bash
npm install            # from the repository root
npm start              # runtime on http://127.0.0.1:4317 (serves the built app at / after npm run build -w @orqestria/ui)
npm run dev:ui         # dev server: app at http://localhost:5178/app/ (proxied to the runtime), demo at /demo/
npm test -w @orqestria/ui
npm run typecheck -w @orqestria/ui
```

## The app (`app/`)

`app/main.ts` connects the board to the runtime:
1. It loads the board snapshot (`/api/projects/:id/board`).
2. It reads the event stream from the snapshot's `lastEventId` (`src/client/stream.ts`). The stream is read with `fetch()`, so the token is sent as a header. It reconnects with `Last-Event-ID`.
3. `src/client/mapping.ts` maps runtime events to board events: runs, attempts, executions and reviews become status changes, working badges, progress strips, comments and card updates.
4. Dragging a card to Running starts a run. Backlog and Ready moves are plain transitions. Every other column belongs to the agents.
5. Clicking a card opens the work item modal (`app/taskModal.ts`), described below.

Pages (hash routes):
- **Board** (`#/board`).
- **Dashboard** (`#/dashboard`): projects, what each agent is doing, approvals waiting for you, the usage limits the CLIs actually reported (or "unknown"), and recent activity.
- **Agent Hub** (`#/hub`): ContentTrail's "Ügynökközpont" (`app/agentHub.ts`, `src/agentHub.css`). Chat with Cortex or one agent of the team about the active project: the Cortex blob, an agent's portrait with the fanned team, suggestion pills and agent heads, action cards, the history sidebar, the agent and skill drop-ups, a model drop-up for Cortex (ContentTrail's Thinking drop-up: Auto, or a CLI with its default or one of its model versions, plus a stepped effort slider with that version's own levels), @-mentions (the agent popup on @ with arrow keys, mention pills, the guest badge on a reply an agent was brought in for), copy, retry and quick replies. Tasks: the speaker recognises a task you give, a card asks how to carry it through (Auto, Autonomous or Approval, the composer's level first), teammates give planning views, the specification and acceptance criteria are pinned at the top of the chat (closable), the work runs on the board with a chat mark as one task or an epic with subtasks, and notes follow it to the merge. A work item that stays blocked gets an unblock round: the speaker says what went wrong, may ask up to two teammates, and decides; in Autonomous mode it carries its recommended way out unless it is serious, otherwise the card asks you with its ways forward and "Stop this task". The Agent Hub menu item counts the conversations an agent works in (blue) and those waiting for you (red); the history marks them with a dot and a red icon. The gear next to send opens the task settings (`app/hubSettings.ts`), each with its explanation; the autonomy drop-up (Auto, Autonomous, Approval) decides what needs your approval and what a reply may ask you, and is remembered. A reply runs read-only in the repository and may propose work items; "Add to the board" creates one, "Add all to the board (n)" every card of the reply, and titles past a reply's limit are named under the cards. A speaker that consults teammates shows its draft with whom it asked, their views ("asked by …"), and a status line while they run; once its one answer is in, the draft and views fold under a "How this came together" toggle. A view's own Stop skips that view, the composer's Stop ends the round, and a round left without an answer offers "Finish the answer". Cortex runs on the first available CLI. Left out with ContentTrail's MCP tools: voice, TTS, attachments and tool cards.
- **AI team** (`#/team`): the agent editor, with ContentTrail's form tabs (General, Personality, Goals & rules, Avatar, Skills), 28 preset portraits from ContentTrail (`assets/agents/portraits`), and the agent CLI, preferred model and fallback models.
- **Roadmap** (`#/roadmap`, `app/roadmap.ts` with `app/roadmap/`, `src/roadmap.css`): the project's plan in plain words, right under the Task Manager. The goal ("What are we building?"), who it is for and the first version's goal, edited in place; a fold-out tree of parts (main part → page or feature → expected behaviour, at most four levels) with thin lines along each level, the open branches remembered per project; "+ Add here" adds an idea, "+ New main part" a part in the plan; titles edit in place (Enter saves, Escape restores) and a failed save keeps the text; the "⋯" menu opens Details (description, "Done when…" criteria edited in place, linked work, notes), Add to the plan, Keep as a note, Help me work it out, Move… and Archive; archived parts can be restored. "Put the plan together" (an empty plan) or "Update the plan from the conversations" asks an agent for a draft from the conversations, the board and the code; the draft opens as a review in place of the tree (tick, rename, planned or idea, answer the agent's questions, then Insert). Pictures from the part's checks and its linked work's latest try-out sit at the end of a title. The strip says how much of the first version is proven (only a check on the default branch after the merge, or the person's "I tried it, it works", counts), what is not assessed and what stopped counting, with "How do we count?" and "Check now"; each row carries its chip, a mini bar and its percentage, and each criterion in Details its mark, why, and its weight. Agents' ideas from the Agent Hub show as dashed rows to add or dismiss, and the strip lists branches not merged and uncommitted changes with whose they are. Agents see the plan in every Hub reply and the goal in every work item run.
- **Knowledge Base** (`#/knowledge`): ContentTrail's KB list and document card (`src/knowledge.css`):
  - live search;
  - each document's revisions with diffs, and provenance;
  - editing with version checks;
  - agent proposals to accept or reject;
  - the consistency check.
- **Integrations** (`#/integrations`): Sentry settings for the project (credentials write-only), the three modes, the webhook path, reconciliation, and the linked issues.
- **Workflows** (`#/workflows`, `#/workflows/<key>` for one; `app/workflows.ts` with `app/workflows/`, `src/workflows.css`): the steps a work item goes through, drawn on a canvas as cards from Start to Done, one tab per workflow with the work type it is the default for. The step library adds steps and drops agents, skills and documents on them; the inspector sets a step up (lead and reviewers, model level, instructions, Test first, skills, knowledge, rubric, approval gate, revision rounds, how a check tests). The runtime checks every edit, Save stores a new version, built-ins can be reset and custom workflows archived. The task modal picks a work item's workflow and takes its gates.
- **System** (`#/system`): version, integrity, backups, the scheduling state of each CLI, the quota, concurrency and backup settings, and the **Model levels** card: the model each level (light, balanced, strong) means on each CLI, which workflow steps ask for.
- **Skills** (`#/skills`):
  - the catalog with origin, trust, executables and possible duplicates;
  - trust review;
  - mandatory / dynamic / disabled rules;
  - skill folders;
  - import and new skills;
  - whether each CLI's own skills are switched off.

Board cards show "KB changed" when work built on an older document version, and the Sentry issue id for bugs that came from Sentry.

The work item modal is ContentTrail's task detail modal, one to one (`src/taskModal.css`):
- the parent strip behind the header, the click-to-edit title, the type badge and the priority dropdown;
- the status dropdown, which offers only the moves a person makes (Backlog and Ready, start, pause, resume or retry, cancel); the columns the agents own are shown disabled;
- the "…" menu: create a subtask, cancel the work item;
- banners: blocked or waiting for providers (with Retry), approval needed (Approve or Request changes), knowledge changed (Re-validate);
- the meta grid: **Assignee** (the lead), **Reporter**, **Reviewers** and **Allocation**, then the workflow and phase, dependencies, approval gates to switch on per phase, and the skills and knowledge the latest phase used;
- subtasks, the description (rendered markdown, edited with the same Quill editor as skills), acceptance criteria and the created row;
- tabs: **Conversation** (ContentTrail's round comment box, with comment, change request or stop), **Git** (the branch, commits with diffs, the whole-branch diff, integration) and **Activity** (phases, leads and why they were picked, knowledge and skills used, blind reviews).

Agents are assigned in the same modal. Clicking Assignee, Reviewers or Allocation opens the editor with the three PRD modes: **Auto** (the default: the rules pick the lead by role and independent reviewers from other providers), **Preferred lead** (that agent when available, the rules otherwise) and **Manual** (only the chosen lead and, optionally, reviewers; the run waits for them rather than handing over). The lead is never offered as a reviewer. Agents are picked with ContentTrail's chip picker (`src/agentPicker.ts`), shared with the skill editor.

The skill editor (`app/skillEditor.ts`, `src/skillEditor.css`) is ContentTrail's Create / Edit Skill modal: name, short description, assigned agents, the instructions in Quill with a Markdown view that keeps the SKILL.md text exactly (front matter included), and the Active switch. Markdown that the visual editor would lose (tables, images, rules, nested lists, HTML) opens in the Markdown view. Descriptions, comments and agent summaries are shown through `renderMarkdown` (`src/markdown.ts`), which rebuilds the HTML from an allowlist and keeps only http(s) and mailto links.

The dashboard also shows how the scheduler treats each CLI (available, near its limit, held until a time, degraded), plus agent runs and reported tokens over 7 days.

Accessibility, checked in Chrome by `npm run test:browser` (see `packages/e2e`):
- text and chips meet 4.5:1 contrast (darker text in the same hues as ContentTrail);
- lists keep list semantics, with real buttons for row titles;
- the work item modal takes focus when it opens, closes with Escape (an open menu first) and returns focus to the card;
- relative times are `<time datetime>` elements.

When several events are queued for one card, the board catches up without animation. Every animation also has a timer fallback, so a page that renders no frames (a hidden pane or tab) can never hold the board behind the server.

## What came from where

| Here | ContentTrail source | Change |
| --- | --- | --- |
| `src/tokens.css` | Inline styles in `task-board/partials/card.blade.php`, `task-board/index.blade.php`, `sidebar.blade.php`, `task-board-replay-safe.css` | Collected into CSS variables. Webadmin-derived values are marked `[wa]` (licence decision D2). |
| `src/board.css`, `src/render/card.ts`, `src/render/column.ts` | `task-board/index.blade.php` 267–475 and 5193–5330, `partials/card.blade.php`, `partials/task-avatars.blade.php` | Classes instead of inline styles. The due-date slot shows the workflow phase. Asset covers and recurring templates are dropped. DOM is built without `innerHTML`. Cards are focusable. Empty columns show an empty state. |
| `src/presence/ai-presence.ts`, `src/presence.css` | `partials/presence/engine.blade.php`, `task-board/partials/multiplayer-cursors.blade.php` | One module driven by orchestrator events, with no Echo whispers. Reduced-motion handling on every animation. Neighbouring cards slide into place (FLIP) and the carried clone drops into its slot. Promise-based animations, where a newer animation cancels an older one. |
| `src/board/controller.ts` | `task-board/index.blade.php` realtime handlers 6000–6385 | Event sequence numbers deduplicate replays. Events for the same card are applied in order. Comments are deduplicated by comment id. Agent actions are announced through `aria-live`. |
| `src/render/projectSwitcher.ts`, `src/sidebar.css` | Workspace selector in `sidebar.blade.php` 90–210 and `initSidebarWorkspaceSearch` | Renamed to Projects (decision D3). No Bootstrap. Live running/blocked status replaces the member count. Labelled search, `aria-current` and arrow-key navigation added. |
| `assets/agents/*.webp` | `public/img/agents/<name>/avatar.webp` | First-party portraits, copied as-is. |
| `baseline/*.png` | Screenshots in `~/Documents/stock/contenttrail/screenshot` (2026-09-20) | Visual reference for later regression tests. |

## Event contract

`BoardController.apply(event)` takes the events in `src/types.ts` (`BoardEvent`). Their names match ContentTrail's broadcast events: `task.created`, `task.updated`, `task.removed`, `status.changed`, `work.state`, `comment.posted`, `agent.progress`. Each event carries the orchestrator's durable `sequence` number. Backend events are authoritative: animations only decorate a change that has already happened, and a move is applied to the DOM even when motion is reduced or the tab is hidden.

## Human moves

Pass `onMoveRequest` to `BoardController` to turn on drag and drop and keyboard moves.

- **Drag and drop** uses SortableJS with ContentTrail's options: group `kanban`, 250 ms, fallback mode, 150 ms touch delay, ghost and drag classes.
- **Keyboard moves:** Alt+←/→ moves a card to the neighbouring column, and Alt+↑/↓ reorders it within its column. ContentTrail had no keyboard alternative.
- **A drop is only a request.** The card waits in its new place, marked pending, until the host answers.
  - On `{ ok: true }` the card stays.
  - On `{ ok: false, reason }`, or when the request throws, it slides back to its exact origin and the reason is announced. ContentTrail reloaded the page here.
- **Other events wait for the answer.** Orchestrator events for a card whose move is pending are held until the host answers. Cards the AI is animating cannot be grabbed.
- **`canMove(card, column)`** blocks drops client-side. The host still has the final word.
- **Dragged card styling.** It uses the `rotate`/`scale` properties rather than `transform: … !important`. ContentTrail's `!important` pinned SortableJS's own positioning, which is why ContentTrail added a second clone that follows the cursor.

## Not done yet

- Typewriter replies fed from CLI stream-json.
- Avatar upload, the KB graph view and dark mode.
- Visual regression tests against `baseline/`.
