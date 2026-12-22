# Reading chat.ts and orchestrator.ts

The two largest server files are each one class: `ChatService` (`src/chat.ts`) and `Orchestrator`
(`src/orchestrator.ts`). This page says what each part does and where to start reading. Methods are
named instead of line numbers, which drift: search for `  methodName(` in the file.

Their big topics live in modules beside them: `src/chat/*.ts` and `src/orchestrator/*.ts` (the
tables name the file). A topic module holds plain functions that take the class as their first
argument, `o`, and read its members through it; the class imports the functions it calls and keeps
a one-line delegate for each public method and for those tests reach, so callers did not change.

They may not grow: `test/fileSizeCeiling.test.ts` fails when either goes past its current size. New
behaviour goes into its own module, the way `chatRound.ts`, `chatTasks.ts`, `chatFrame.ts`,
`runRecovery.ts`, `workflow/*` and the topic modules already took parts out. When you move a group of
methods out, lower the ceiling in that test to the new size.

## Who does what

- **Orchestrator** is the deterministic engine of one work item: run → attempts → lead execution →
  reviews → tests → preview → approval → board move. It knows nothing about conversations.
- **ChatService** is the Agent Hub: conversations, chat replies (Cortex and team agents), Hub tasks
  built from them, and everything that keeps a task moving when its run stops: unblocking, recovery,
  completion, merge and handoff. It drives the orchestrator through `this.d.orchestrator`.

A request usually flows: person's message → `ChatService.send` → `reply` → a proposal or task →
`applySpec` / `startWork` → `Orchestrator.start` → `processAttempt` → run events → `ChatService.onEvent`
→ `finishTask` / `reconcileCompletion` / `merge` / `handoff`.

## ChatService (src/chat.ts and src/chat/), in file order

| Part | Starts at | What it does |
| --- | --- | --- |
| Restart and supervision | `recover`, `supervise`, `superviseTasks` | After a restart, picks up tasks and runs; the periodic check (README "Project supervision") |
| Project runs | `continueRoadmaps` … `continueProjectRun` | The autonomous project run: stages, slices, brief, scope |
| Coordination budget | `renewCoordinationBudget` … `retakeOf` | Allowances and waiting of the lead's coordination |
| Conversations | `cortex`, `list`, `get`, `messages` … `send`, `cancel`, `stopRound` | Reading and sending Hub messages, voice, queued messages |
| Proposals (`chat/proposals.ts`) | `createProposal` … `storeProposals` | Work-item, agent, launch-recipe, workflow, settings and learning proposals from a reply: apply or dismiss |
| Lead and authority | `projectLead` … `holdLeadBudget` | Who leads a task and what they may decide; expert and recovery job bindings |
| Person's answers | `choose`, `answer`, `approveTaskRoadmap` … `dismiss` | A person picks a choice, answers or approves |
| Task steps | `cancelTask` … `runStep`, `stepEnded`, `failTask` | Starting and advancing a Hub task's steps |
| Unblocking (`chat/unblock.ts`, to Notes) | `startUnblock` … `settleUnblock` | A blocked run: who answers (lead, teammate, person) and what happens next. `settleUnblock` is the decision point |
| Recovery | `recoveryCause` … `undoRecoveryStep` | Recovery ladder, staffing, consults, explaining a stuck run (`explainStuck`, `continueStuck`) |
| Parking and allowances | `parkStuck` … `answerStuckFromChat`, `unblock` | Leaving open points, renewing an allowance, answering a stuck card from chat |
| Notes | `activity` … `note` | System notes in the conversation |
| Specification to work | `applySpec` … `startWork` | A spec becomes work items and runs; design choices |
| Run events (`chat/completion.ts`, to Merge) | `onEvent`, `followRun` | Reacts to orchestrator events; previews and business checks of Dynamic runs |
| Completion | `workDone` … `reconcileCompletion` | When a task is done: evidence, held merges, recovering a lost completion |
| Merge and handoff | `integratedOn` … `merge`, `bringUpToDate` | Handoff card, go-live note, merge into the default branch |
| Writing a reply (`reply` on: `chat/reply.ts`) | `resolveCortexModel` … `reply`, `ready`, `runOnce`, `finish` | One chat reply: rounds with teammates, model choice, CLI run, waiting for quota or licence |
| … its steps | `reply` → `walkReplyEngines`, then `settleReplyAnswer` or `settleFailedReply` | The steps share one `ReplyWork` (`s`); a step that returns true has finished the reply |
| | `settleReplyAnswer` → `readFoundationRouting`, `installFromCatalog`, `applyDesignAction`, `readReplyBlocks`, `persistReply`, `continueAfterReply` | An answer's blocks are read (`p`), saved in one transaction, then the task or conversation goes on |
| Prompt (`chat/reply.ts`) | `workflowProposalRule` … `prompt` | The text the reply model gets |

Exported helpers at the end of the file: `cortexAgent`, `replyFailure`, `stuckReason`.

## Orchestrator (src/orchestrator.ts and src/orchestrator/), in file order

| Part | Starts at | What it does |
| --- | --- | --- |
| Recovery state | `startFailedAgain` … `reconcileRecoveryWaits` | Open points, interrupted checks, recovery waits |
| Restart | `recover`, `reconcile`, `restartBudget` | Re-queues interrupted attempts after a crash without repeating work |
| Starting and stopping runs | `start`, `pause`, `resume`, `cancel`, `requestChanges`, `stopNow` | The public run controls |
| Read access | `latestRun`, `getRun`, `attempts`, `reviews`, `approvals` … | State the API and ChatService read |
| Scheduler | `scheduleFollowup`, `tick`, `fillSlots`, `startOrQueue` | Which attempt runs next, capacity |
| One attempt (`orchestrator/attempt.ts`) | `processAttempt` | The phase machine of an attempt, as named steps in order; start here. The steps share one `AttemptWork` (`s`) and a step that returns true has settled the attempt |
| … its steps | `prepareAttemptSource`, `settleWithoutAgents`, `prepareLead` | Source and worktree ready; steps that need no agent; lead, seats and knowledge |
| | `runLead` → `executeLead`, `handleLeadStop`, `readLeadBlocks`, `settleLeadReadsAndDecisions`, `freezeAndReplan` | The lead's turn up to the frozen artifact |
| | `gateFrozenArtifact`, `reviewArtifact` → `preReviewFastGate`, `noteDiffSignals`, `runReviewers`, `judgeReviews` | Gates before review, then the review and its verdict |
| | `approveAttempt`, `settleFailedAttempt` | The approval point; an attempt that threw |
| Executing an agent (`orchestrator/execution.ts`) | `executeWithFallback`, `executeAgent`, `runOnce` | One CLI execution with provider fallback |
| … `executeAgent`'s steps | `finishedAgentStep`, `readEngineHandoff`, `chooseAgentEngines`, `applyLeadAllocation`, `prepareAgentScope` | The stored answer of a finished step; what the next engine picks up; engine chain, model level and the project lead's allocation; mode, goal, seat and tool scope. They share one `AgentExecution` (`s`) |
| | `walkAgentEngines` → `prepareEngine`, `noteAgentWalk` | The walk over the engines, each readied with its MCP servers and prompt; what the walk leaves on record |
| … `runOnce`'s steps | `admitExecution`, `takeExecutionSlot`, `dispatchExecution`, `settleExecution` | One run on one engine and model: may it start (allowance, limits, licence, inputs); a CLI slot; the recorded CLI run; its outcome, and whether a failure may be followed or is held for a person. They share one `OneExecution` (`s`) |
| Review (`orchestrator/review.ts`) | `freezeArtifact`, `review`, `carryForwardReview` | Freezing the artifact and the reviewers' verdicts |
| … `review`'s steps | `prepareReview`, `runReviewer`, `readReviewAnswer`, `judgeReview`, `recordReview` | One seat's review: an earlier one of the seat, or skills, documents, prompt and folder; the run; the answer read (asked again or converted); settled, brief and challenge findings checked; stored. They share one `ReviewWork` (`s`); `review` keeps the error handling |
| Lead execution (tournament: `orchestrator/tournament.ts`) | `executeLeadWithOptionalTournament` (`tournamentChallenger`, `speculativeWorktree`, `tournamentWinner`), `revise` | The lead's build, optionally beside a challenger on another provider in its own worktree; the better result is adopted |
| Approval | `requestApproval`, `approve`, `writeApproved`, `applyUpdate` | Approval points, Knowledge Base writes |
| Advancing the board | `applyPlan`, `advance`, `afterItemFinished`, `launch` | What follows when a work item finishes |
| Backlog | `ownerSelectsBacklog` … `selectBacklogItem` | Which backlog item comes next |
| Tests and preview (`orchestrator/checks.ts`; `executeTestCheck` stays on the class) | `executeTestCheck`, `runTests`, `runPreview`, `recordChecks` | Running the project's tests and the try-out |
| Agent selection | `trySelectLead`, `selectLead`, `selectReviewers` | Choosing lead and reviewers |
| Waiting for agents | `leadWaiting` … `resumeWaitingRow` | Quota, licence and reviewer-route waits |
| Persistence | `createAttempt`, `setAttempt`, `setRun`, `emit`, `syncWorkItem` | Every state change and its event in one transaction |

## Biggest single methods

`processAttempt`, `ChatService.reply`, `executeAgent`, `runOnce`, `executeLeadWithOptionalTournament` and `review` are
cut into named steps now.
