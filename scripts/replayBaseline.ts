/**
 * The coffee runs replayed in the harness in seconds: their shapes of trouble, scripted instead of
 * modelled, so a version of Orqestria is measured before a real run spends a quota
 * (docs/coffee-baseline-2026-10-30.md, "The harness replay"). One home, the hub tests' team and
 * settings, supervision on as a server runs it, one message from the person, and four projects:
 *   Stuck loop        every round the reviewer names a new major finding and the lead hands in
 *                     the same work again: run 0's forty executions on one work item;
 *   Decided question  the speaker decides a technical point in its first reply, then the
 *                     reviewer asks that same question as a decision finding: run 0's decisions,
 *                     lost between the chat and the review;
 *   Finish line       two seats on the code, one asking for changes with only a note, and tests
 *                     that need a build output Git ignores: run 6's completion gate, which held
 *                     an approved item, and its merge, whose tests lacked the worktree's outputs;
 *   Board merge       the task's own merge meets the person's unsaved work in the checkout; the
 *                     person sets it aside and merges the item from the board: run 6's and run
 *                     7's tasks, which kept reading failed after the board merged their items;
 *   Named closer      the description names Cleo for the closing but no seat holds her, and the
 *                     reviewer asks for her closing every round: the 2026-11-03 Tárhely loop, which
 *                     the runtime now ends by seating her at the start (recovery autonomy design).
 * Afterwards `npm run metrics -- <dir>/home "<project>"` prints the numbers, from any version's
 * metrics script.
 *
 * Usage: node --disable-warning=ExperimentalWarning scripts/replayBaseline.ts [dir]
 * dir defaults to .scratch/replay/<time> under the repository; not a temp dir, the runtime
 * refuses one for projects and worktrees.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ScriptedBackend, type ExecutionRequest, type ScriptFn } from '../packages/server/src/execution/backend.ts';
import { git } from '../packages/server/src/git.ts';
import type { Runtime } from '../packages/server/src/runtime.ts';
import { makeRepo, makeRuntime } from '../packages/server/test/helpers.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dir = resolve(process.argv[2] ?? join(ROOT, '.scratch', 'replay', new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')));

type Scenario = 'stuck' | 'decided' | 'finish' | 'board' | 'closer';
const TITLES: Record<Scenario, string> = { stuck: 'Stuck loop', decided: 'Decided question', finish: 'Finish line', board: 'Board merge', closer: 'Named closer' };
/** The projects whose tests pass only with the build output the lead writes and Git ignores, as a Vite manifest. */
const BUILT: Scenario[] = ['finish'];
const MANIFEST = join('build', 'manifest.json');
/** Run 0's six acceptance criteria, in short. */
const CRITERIA = [
  'Orders are listed with a state timeline',
  'Stock is kept in kg and an order reserves it',
  'Customers are kept with their orders',
  'The reports page sums sales per roast',
  'A warehouse task appears below the minimum stock',
  'The three roles see only their own pages',
];
const ALL = CRITERIA.map((_, i) => i + 1);
/** What the speaker decides in the chat, and what the reviewer asks again. */
const DECIDED = {
  questionId: 'order-timeline-storage', class: 'technical_direction', basis: 'goals', reversible: true,
  choice: 'The order state timeline is rows in order_events, one per transition',
  why: 'Reports and the warehouse task read it; a JSON column would be parsed on every report',
};
const ASKED_AGAIN = {
  severity: 'major', kind: 'decision', location: 'app.ts:1', questionId: DECIDED.questionId,
  evidence: 'The order state timeline could be rows in order_events or a JSON column on orders; the brief does not say which',
  fix: 'Decide: rows in order_events, or a JSON column on orders',
};

const fence = (name: string, value: unknown) => `\n\`\`\`${name}\n${JSON.stringify(value)}\n\`\`\``;
const approve = (verified?: number[]) => JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [], ...(verified ? { verified } : {}) });
/** The phase where the scenario's trouble happens: the code of a fixed workflow, or the one phase of a Dynamic item (the hub's default since 0.5.1300). */
const building = (req: ExecutionRequest) => req.phase === 'implementation' || req.phase === 'dynamic';
/** The closer scenario's obligation, as planning wrote it on 2026-11-03: named in the text, not seated. */
const CLOSING = 'A rész végén Cleo vezeti a dokumentációs lezárást.';
const spec = (scenario: Scenario) => ({
  title: TITLES[scenario], description: `The order system of the brief, for the coffee roaster.${scenario === 'closer' ? ` ${CLOSING}` : ''}`, acceptance: CRITERIA,
  lead: { agent: 'Leo' }, reviewers: scenario === 'finish' ? [{ agent: 'Maya' }, { agent: 'Yara' }] : [{ agent: 'Maya' }],
  subtasks: [], askBeforeStart: false, askBeforeMerge: false, reason: '', ...(scenario === 'closer' ? { workflow: 'dynamic' } : {}),
});
/** Maya's finding about the closer who holds no seat, as Dex worded it on 2026-11-03; a round later it repeats. */
const CLOSER_MISSING = (repeat: boolean) => JSON.stringify({ verdict: 'changes_requested', summary: 'The closing is missing', findings: [
  { severity: 'major', kind: 'fix', requirement: 'task_description', location: 'docs/contract.md §13', evidence: `The obligation: "${CLOSING}" Cleo's own closing is not in the document.`, fix: 'Attach Cleo\'s closing.', ...(repeat ? { repeats: 'F1' } : {}) },
] });
/** Yara's review of the code in the finish line: changes requested, with only a note to back it. */
const NOTE_ONLY = JSON.stringify({ verdict: 'changes_requested', summary: 'One small thing', findings: [
  { severity: 'minor', location: 'app.ts:1', evidence: 'The orders list has no comment saying what it holds', fix: 'Add a one-line comment' },
] });

let scenario: Scenario = 'stuck';
let findings = 0;
let asked = false;
let yaraNoted = false;

/** The speaker, Orion's view and the recovery round: the same words whatever the version under test does with them. */
function chat(req: ExecutionRequest): string {
  const p = req.prompt;
  if (p.includes('Now write the specification')) return `Here is the plan.${fence('orqestria-task-spec', spec(scenario))}`;
  if (p.includes('asks for your view before writing its specification')) return `${req.agent.name}: build the orders first; the stock edge cases need tests.`;
  if (p.includes('is stuck:')) return 'The reviewer finds something new in every round and the lead hands in the same work.';
  if (p.includes('is deciding how the stuck work item')) return `${req.agent.name}: fix the findings in the order the reviewer gave them.`;
  if (p.includes('Now decide how the stuck work item')) {
    const choice = scenario === 'decided'
      ? { label: 'Rows in order_events', instruction: DECIDED.choice }
      : { label: 'Fix the findings first', instruction: 'Fix every open finding before anything else, then hand the work in' };
    return `${choice.label}.${fence('orqestria-unblock', { choices: [choice], serious: false, why: 'A technical point: the lead can settle it.' })}`;
  }
  const task = { title: TITLES[scenario], summary: 'The order system of the brief', consult: ['Orion'] };
  return `Understood.${fence('orqestria-task', task)}${scenario === 'decided' ? fence('orqestria-decisions', [DECIDED]) : ''}`;
}

/** Maya approves every document; in the code she brings the scenario's trouble. */
function review(req: ExecutionRequest): string {
  if (scenario === 'closer') {
    // Cleo approves her own check; Maya asks for Cleo's closing until Cleo holds a seat on the same artifact.
    if (req.agent.name === 'Cleo') return approve(ALL);
    if (/Assigned final reviewers:[^\n]*\bCleo\b/.test(req.prompt)) return approve(ALL);
    findings += 1;
    return CLOSER_MISSING(findings > 1);
  }
  if (!building(req)) return approve();
  // Yara's note-only objection once: a required final reviewer must approve the result she objected to (0.5.1517), so she does the next round.
  if (scenario === 'finish') return req.agent.name === 'Yara' && !yaraNoted ? (yaraNoted = true, NOTE_ONLY) : approve(ALL);
  if (scenario === 'board') return approve(ALL);
  if (scenario === 'decided') {
    if (asked) return approve(ALL);
    asked = true;
    return JSON.stringify({ verdict: 'approved', summary: "Fine; one point is not the lead's to decide", findings: [ASKED_AGAIN], verified: ALL });
  }
  findings += 1;
  return JSON.stringify({ verdict: 'changes_requested', summary: 'Not yet', findings: [
    { severity: 'major', location: `app.ts:${findings}`, evidence: `Problem ${findings}: the reservation total is unrounded at line ${findings}`, fix: 'Round the kilograms to three decimals' },
  ] });
}

const script: ScriptFn = async (req) => {
  if (req.phase === 'chat') return { answer: chat(req) };
  if (req.role === 'reviewer') return { answer: review(req) };
  if (req.mode === 'workspace_write') {
    // Leo: in the code the same work every round; elsewhere a file per phase.
    const file = building(req) ? 'app.ts' : `${req.phase}.txt`;
    writeFileSync(join(req.cwd, file), building(req) ? 'export const orders = [];\n' : `${req.phase} by ${req.agent.name}\n`);
    // The build the tests read, which Git ignores: it stays in the worktree, as a Vite manifest does.
    if (building(req) && BUILT.includes(scenario)) {
      mkdirSync(join(req.cwd, 'build'), { recursive: true });
      writeFileSync(join(req.cwd, MANIFEST), '{"app.ts":{"file":"assets/app.js"}}\n');
    }
    return { answer: 'LEAD-SELF-SUMMARY: changed files' };
  }
  return { answer: `# ${req.phase}\n\nContent.` };
};

const ENDS = new Set(['done', 'awaiting_unblock', 'failed']);

/** Lets the chat steps, the runs and the merge settle; a question to the person ends the project. */
async function settle(rt: Runtime, conversationId: string): Promise<string> {
  const started = Date.now();
  let seen = 0;
  for (;;) {
    await rt.chat.idle();
    await rt.orchestrator.waitForIdle();
    const status = rt.chat.tasks.list(conversationId)[0]?.status ?? '';
    // A status that stays through twenty idle cycles is where the project ends.
    seen = ENDS.has(status) ? seen + 1 : 0;
    if (seen >= 20) return status;
    if (Date.now() - started > 600_000) return `${status} (still going after ten minutes)`;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Where the project ends, with what holds a card for the person by its machine reason when it has one. */
async function ending(rt: Runtime, conversationId: string): Promise<string> {
  const status = await settle(rt, conversationId);
  const held = rt.chat.tasks.list(conversationId)[0]?.question;
  return status === 'awaiting_unblock' && held?.kind === 'unblock' && held.machineReason ? `${status} (${held.machineReason.kind})` : status;
}

const commit = (repo: string, message: string) => git(repo, ['-c', 'user.name=replay', '-c', 'user.email=replay@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);

/** The person after a failed task merge: sets the unsaved work aside and merges every item from the board (POST /api/work-items/:id/integrate). */
async function mergeFromBoard(rt: Runtime, repo: string, conversationId: string): Promise<boolean> {
  const task = rt.chat.tasks.list(conversationId)[0];
  if (task?.failure?.kind !== 'merge_failed') return false;
  rmSync(join(repo, 'app.ts'));
  for (const id of task.workItemIds) await rt.integration.integrate(id, 'person', { targetBranch: task.failure.branch });
  return true;
}

async function main(): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const backend = new ScriptedBackend({ script });
  const rt = makeRuntime(dir, {}, { backend });
  // A server supervises its tasks from the start (main.ts): what the board does reaches them that way.
  rt.chat.recover();
  for (const [name, role, provider] of [['Cleo', 'Documentation reviewer', 'codex'], ['Leo', 'Lead developer', 'claude-code'], ['Maya', 'Code reviewer', 'codex'], ['Orion', 'Software architect and planner', 'claude-code'], ['Yara', 'Code reviewer', 'codex']] as const) {
    rt.agents.create({ name, role, provider }, 'replay');
  }
  for (const s of Object.keys(TITLES) as Scenario[]) {
    scenario = s;
    const repo = await makeRepo(dir, s);
    if (s === 'decided' || s === 'board' || s === 'closer') {
      // A project with tests, as the brief's has: the testing step runs them.
      writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: s, scripts: { test: 'node -e "console.log(42 + \' tests passed\')"' } }));
      await git(repo, ['add', 'package.json']);
      await commit(repo, 'tests');
    }
    if (BUILT.includes(s)) {
      // Tests that read the build, which Git ignores: they pass where the build was made, and at the merge only if it comes along.
      writeFileSync(join(repo, '.gitignore'), 'build/\n');
      writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: s, scripts: { test: `node -e "require('fs').accessSync('build/manifest.json'); console.log(6 + ' tests passed')"` } }));
      await git(repo, ['add', '.gitignore', 'package.json']);
      await commit(repo, 'tests that read the build');
    }
    // The person's unsaved work in the checkout, in the file the task's code goes to: no merge may touch it.
    if (s === 'board') writeFileSync(join(repo, 'app.ts'), '// the person has not saved this yet\n');
    const project = await rt.projects.register({ repoPath: repo, name: TITLES[s] }, 'replay');
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'replay');
    const started = Date.now();
    const sent = await rt.chat.send(project.id, { message: 'Build the order system of the brief for the coffee roaster: plan it, then the team builds, checks and tests it.', autonomy: 'autonomous' }, 'replay');
    let status = await ending(rt, sent.conversation.id);
    if (s === 'board') {
      const merged = await mergeFromBoard(rt, repo, sent.conversation.id);
      status = merged ? `${await ending(rt, sent.conversation.id)}; the task merge had failed, the person merged from the board` : `${status}; the task merge did not fail`;
    }
    console.log(`${TITLES[s]}: ${status} after ${Math.round((Date.now() - started) / 1000)} s, ${backend.calls.length} executions so far`);
  }
  rt.close();
  console.log(`home: ${join(dir, 'home')}`);
  for (const title of Object.values(TITLES)) console.log(`npm run metrics -- ${join(dir, 'home')} "${title}"`);
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
