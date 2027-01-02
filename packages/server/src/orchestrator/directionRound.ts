/**
 * The lead step of a foundation judged by looking at it (a product's look, a printed page, a game's art): before
 * anything is built, its lead renders three directions of the same key view, an independent teammate sets them beside
 * the references, and only the winner is built. When every one could belong to any other product of its kind, the lead
 * makes new ones, once. The winner goes to the Moodboard as a proposal and is the working design the later parts follow
 * and are checked against until the person accepts, changes or rejects it. Nothing here can block the work: without
 * usable directions or a verdict, the lead goes on and chooses itself. Work that settles the look without a round
 * (the Hub's quick work mode) records it instead, and that record is the working design in the same way.
 */
import { lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, extname, join, sep } from 'node:path';
import type { Agent } from '../agents.ts';
import type { Attachment, AttachmentFile, AttachmentStore } from '../attachments.ts';
import type { Db } from '../db.ts';
import type { ExecutionResult } from '../execution/backend.ts';
import type { KnowledgeStore } from '../knowledge.ts';
import type { MoodboardStore } from '../moodboard/store.ts';
import { DESIGN_CONTEXT_CHARS, DESIGN_MAX_CHARS, type MoodboardReference } from '../moodboard/types.ts';
import { AbortedError, type Attempt, type Orchestrator, type Run } from '../orchestrator.ts';
import { data } from '../workflow/prompts.ts';
import type { ResolvedStep } from '../workflow/steps.ts';
import type { WorkItem } from '../workItems.ts';
import type { Worktree } from '../worktrees.ts';
import { executeAgent, executeWithFallback } from './execution.ts';

export const DIRECTIONS_FENCE = 'orqestria-directions';
export const VERDICT_FENCE = 'orqestria-direction-verdict';
export const LOOK_DOCUMENT_FENCE = 'orqestria-look-document';
const FOLDER = '.orqestria/directions';
/** Direction turns number their runs from here, apart from the retries a missing block gets (attempt.ts retryLead); a numbered run gets no CLI goal loop. */
const TURN_BASE = 2000;
const ROUNDS = 2;
/** Both rounds, each with a retry and a comparison, and the build with its reviews. */
const MIN_EXECUTIONS_LEFT = 10;
const PICTURES_PER_DIRECTION = 2;
const MAX_REFERENCES = 6;
const MAX_PICTURE_BYTES = 10 * 1024 * 1024;
const PICTURE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

export interface Direction { name: string; idea: string; pictures: string[] }
export interface DirectionVerdict { winner: number | null; why: string; directions: Array<{ direction: number; strength: string; weakness: string }> }

function lastBlock(answer: string, fence: string): unknown {
  const text = [...answer.matchAll(new RegExp('```' + fence + '\\s*\\n([\\s\\S]*?)```', 'g'))].at(-1)?.[1];
  if (text === undefined) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

/** A regular file inside `root`, never one a link leads out to. */
function fileInside(root: string, path: string, maxBytes: number): string | null {
  try {
    const full = realpathSync(path), stat = lstatSync(path);
    return stat.isFile() && stat.size > 0 && stat.size <= maxBytes && full.startsWith(realpathSync(root) + sep) ? full : null;
  } catch { return null; }
}

/** The directions an answer shows, their pictures as absolute paths; null unless there are 2 or 3, each with a picture that exists. */
export function parseDirections(answer: string, cwd: string): Direction[] | null {
  const value = lastBlock(answer, DIRECTIONS_FENCE);
  if (!Array.isArray(value) || value.length < 2) return null;
  const directions = value.slice(0, 3).map((entry: Partial<Direction> | null): Direction | null => {
    if (!entry || typeof entry.name !== 'string' || !entry.name.trim() || typeof entry.idea !== 'string' || !Array.isArray(entry.pictures)) return null;
    const pictures = entry.pictures.filter((p): p is string => typeof p === 'string' && extname(p).toLowerCase() in PICTURE_TYPES)
      .map((p) => fileInside(join(cwd, FOLDER), join(cwd, p), MAX_PICTURE_BYTES)).filter((p): p is string => p !== null).slice(0, PICTURES_PER_DIRECTION);
    return pictures.length ? { name: entry.name.trim().slice(0, 120), idea: entry.idea.trim().slice(0, 1000), pictures } : null;
  });
  return directions.every((d): d is Direction => d !== null) ? directions : null;
}

export function parseVerdict(answer: string, count: number): DirectionVerdict | null {
  const value = lastBlock(answer, VERDICT_FENCE) as Partial<DirectionVerdict> | null | undefined;
  if (!value || typeof value !== 'object' || typeof value.why !== 'string' || !value.why.trim() || !Array.isArray(value.directions)) return null;
  const winner = value.winner;
  if (winner !== null && !(Number.isInteger(winner) && winner! >= 1 && winner! <= count)) return null;
  const directions = value.directions.filter((d) => d && Number.isInteger(d.direction) && typeof d.strength === 'string' && typeof d.weakness === 'string');
  return { winner: winner as number | null, why: value.why.trim().slice(0, 2000), directions };
}

const verdictText = (verdict: DirectionVerdict): string =>
  [verdict.why, ...verdict.directions.map((d) => `- Direction ${d.direction}: strength: ${d.strength} Weakness: ${d.weakness}`)].join('\n');

const directionsTurn = (round: number, rejected: DirectionVerdict | null): string => [
  'DIRECTIONS FIRST. This turn makes directions only: change no product file and build nothing further. Another teammate compares them with your references before anything is built.',
  ...(rejected ? [data('WHY THE DIRECTIONS OF THE LAST ROUND WERE NOT GOOD ENOUGH', verdictText(rejected)),
    'Start again from a different idea each time; do not polish the old ones. Look at the references again, or find stronger ones, and take what makes them good.'] : []),
  'First put your references where the person sees them (the design reference tools when you have them), each with what its design does well. Then make 3 genuinely different directions of the SAME key view with the real content of this project, so they can be compared: they differ in idea, composition, type, colour and imagery, not only in colours. When the person brought an identity or named a direction, all three stay within it and differ in how they carry it. Each must come from something true only of this project, its place, people, material or work, and need its own key imagery; drop the first idea anyone has for this field. Use only typefaces and imagery that can ship with the work: one that is merely installed on this computer would be replaced on other devices. Finish each to the standard you would show a client.',
  `Write each direction's source to ${FOLDER}/${round}-1, ${round}-2 and ${round}-3, render it at the sizes it is really used in (for screens: phone and desktop), look at the pictures yourself and correct what is weak. Keep at most ${PICTURES_PER_DIRECTION} pictures per direction there.`,
  `End with a fenced block tagged ${DIRECTIONS_FENCE}: a JSON array of 3 {"name": string, "idea": one or two sentences on what it comes from, "pictures": [paths relative to the repository root, under ${FOLDER}]}. State no favourite.`,
].join('\n\n');

function comparisonPrompt(item: WorkItem, directions: readonly Direction[], references: ReadonlyArray<{ title: string; note: string; attachment: Attachment }>, pictures: readonly Attachment[][], last: boolean): string {
  return [
    'DIRECTION COMPARISON. You are an independent teammate. You change no file. Look at every attached picture before you judge.',
    data('WORK ITEM', [item.title, item.description, ...item.acceptance.map((line) => `- ${line}`)].filter(Boolean).join('\n')),
    data('DIRECTIONS (attached)', directions.map((d, i) => `${i + 1}. ${d.name}: ${d.idea}\n   pictures: ${pictures[i]!.map((p) => p.name).join(', ')}`).join('\n')),
    references.length ? data('REFERENCES (attached)', references.map((r) => `- ${r.attachment.name}: ${r.title}. ${r.note}`).join('\n'))
      : 'No reference has a picture: judge against the best published work of this kind that you know.',
    'Put each direction beside the references and answer from what the pictures show, not from what its idea claims: does it stand next to them in imagery, type, colour, composition and finish, and would it stop being right if another product of this kind put its name on it? A direction that any competitor could carry unchanged does not hold, however tidy it is. A direction that leaves an identity or direction the work item says the person fixed does not hold either. Name one real strength and the most important weakness of each.',
    last ? 'Choose the strongest direction; this is the last round, so "winner" is a number, and "why" also says what the build must still change to reach the references.'
      : 'Choose the winner, or null when none of them holds beside the references; then "why" says what all of them lack and where a better idea could come from.',
    `End with a fenced block tagged ${VERDICT_FENCE}: {"winner": number or null, "why": string, "directions": [{"direction": number, "strength": string, "weakness": string}]}.`,
  ].join('\n\n');
}

/** What a lead is asked when its work settles the look without a round (model input): the look it chose still gets its document. */
export const RECORD_LOOK = `THE LOOK: nobody has chosen how this product looks yet, and this work settles it on the way, without a separate design round. Where your work shows people anything, decide its look for this product rather than by a framework's defaults (imagery, type, colour, spacing, composition, components), write those decisions and why they fit this product into a short document in the repository, and end your answer with a fenced block tagged ${LOOK_DOCUMENT_FENCE}: {"path": that document's path from the repository root, "why": one sentence on why this look fits}. The document goes to the Moodboard as a proposal the person can accept or change, and later work follows it. Leave the block out when this part shows people nothing.`;

/** Due while a part that settles the look on the way (chatTasks.ts foundationPolicy) runs in a project with no design yet, accepted or working. */
export async function lookRecordDue(o: Orchestrator, run: Run, item: WorkItem): Promise<boolean> {
  return item.runPolicy.recordsLook === true && Boolean(o.d.attachments && o.d.moodboard) && !o.d.knowledge.design(run.projectId) && !(await workingDesign(o.d, run.projectId));
}

/** The document a lead's answer names for the look it settled, kept like a round's winner; an answer that names none keeps nothing. */
export function keepRecordedLook(o: Orchestrator, run: Run, attempt: Attempt, item: WorkItem, agent: Agent, answer: string, dir: string): void {
  const block = lastBlock(answer, LOOK_DOCUMENT_FENCE) as { path?: unknown; why?: unknown } | undefined;
  const document = typeof block?.path === 'string' ? fileInside(dir, join(dir, block.path), DESIGN_MAX_CHARS * 4) : null;
  if (!document) return;
  const why = typeof block?.why === 'string' ? block.why.trim().slice(0, 1000) : '';
  const proposalId = keepWorkingDesign(o.d.moodboard!, run.projectId, attempt.id, `agent:${agent.id}`, { name: item.title, idea: why }, [], readFileSync(document, 'utf8'), null);
  if (proposalId) o.emit(run.id, 'design.working_chosen', { attemptId: attempt.id, workItemId: item.id, proposalId, name: item.title });
}

/** Due until it ended or something was built: a first attempt that waited for a CLI goes on in a later one. */
export function directionsDue(o: Orchestrator, run: Run, attempt: Attempt, item: WorkItem): boolean {
  if (!item.runPolicy.judgedByEye || !o.d.attachments || !o.d.moodboard) return false;
  if (o.attempts(run.id).some((a) => a.id !== attempt.id && a.phase === attempt.phase && a.artifactId)) return false;
  return !['design.working_chosen', 'design.directions_skipped'].some((type) => o.d.events.matching(run.projectId, type, 'workItemId', item.id).length);
}

export async function executeLeadWithDirections(o: Orchestrator, run: Run, attempt: Attempt, phase: ResolvedStep, item: WorkItem, lead: Agent,
  prompt: (runsAs: Agent, assignedServers?: readonly string[]) => Promise<string>, worktree: Worktree, signal: AbortSignal, taskFp: string,
): Promise<{ result: ExecutionResult; agent: Agent }> {
  const dir = worktree.path, attachments = o.d.attachments!, moodboard = o.d.moodboard!;
  let agent = lead, turns = 0;
  const turn = async (addendum: string) => {
    const done = await executeWithFallback(o, run, attempt, phase, agent, 'lead', async (runsAs) => (
      o.hasAttemptSession(attempt.id, 'lead', runsAs) ? addendum : `${await prompt(runsAs)}\n\n${addendum}`
    ), dir, signal, taskFp, undefined, TURN_BASE + turns++);
    if (signal.aborted) throw new AbortedError();
    agent = done.agent;
    return done.result.answer ?? '';
  };
  const build = async (addendum: string) => {
    const done = await executeWithFallback(o, run, attempt, phase, agent, 'lead', async (runsAs) => `${await prompt(runsAs)}\n\n${addendum}`, dir, signal, taskFp);
    if (signal.aborted) throw new AbortedError();
    return done;
  };
  const room = () => { const fresh = o.getRun(run.id); return fresh.budget.maxExecutions - fresh.executionCount; };
  const skip = (reason: string) => o.emit(run.id, 'design.directions_skipped', { attemptId: attempt.id, workItemId: item.id, reason });

  try {
    let directions: Direction[] | null = null, verdict: DirectionVerdict | null = null, pictures: Attachment[][] = [];
    for (let round = 1; round <= ROUNDS; round++) {
      if (round === 1 && room() < MIN_EXECUTIONS_LEFT) { skip('allowance'); break; }
      let shown = parseDirections(await turn(directionsTurn(round, verdict)), dir);
      shown ??= parseDirections(await turn(`Your last answer had no usable ${DIRECTIONS_FENCE} block: it needs 2 or 3 directions, each with at least one existing PNG, JPEG or WebP picture of at most 10 MB under ${FOLDER}. Make what is missing and give the block again.`), dir);
      if (!shown) { skip('no_directions'); break; }
      directions = shown;
      pictures = [];
      for (const [index, direction] of shown.entries()) {
        const kept: Attachment[] = [];
        for (const [n, path] of direction.pictures.entries()) {
          const type = extname(path).toLowerCase();
          kept.push(await attachments.upload(run.projectId, { name: `direction-${index + 1}-${n + 1}${type}`, mime: PICTURE_TYPES[type]!, bytes: readFileSync(path) }, agent.id));
        }
        pictures.push(kept);
      }
      const compared = await compare(o, run, attempt, phase, item, agent, dir, signal, taskFp, round, directions, pictures);
      verdict = compared.verdict;
      const again = verdict?.winner === null && round < ROUNDS && room() >= MIN_EXECUTIONS_LEFT;
      o.emit(run.id, 'design.directions_compared', { attemptId: attempt.id, workItemId: item.id, round, agentId: agent.id, judgeId: compared.judge?.id ?? null,
        names: directions.map((d) => d.name), winner: verdict?.winner ? directions[verdict.winner - 1]!.name : null, again,
        why: verdict?.why ?? '', attachmentIds: pictures.map((p) => p[0]!.id) });
      if (!again) break;
    }
    if (!directions) {
      const built = await build(`No separate direction round took place. Make and weigh the alternatives yourself, as the foundation rule says.\n\n${RECORD_LOOK}`);
      keepRecordedLook(o, run, attempt, item, built.agent, built.result.answer ?? '', dir);
      return built;
    }

    const winner = verdict?.winner ? directions[verdict.winner - 1]! : null;
    const list = directions.map((d, i) => `${i + 1}. ${d.name}: ${d.idea} (${d.pictures.map((p) => p.slice(realpathSync(dir).length + 1)).join(', ')})`).join('\n');
    const built = await build([
      winner ? `THE DIRECTION IS CHOSEN: "${winner.name}". The references, the alternatives and the comparison are done; do not repeat them. Build this direction only, carry its idea, imagery, type and composition through the whole work rather than only its colours, and put right the weakness the comparison names.`
        : 'Your directions are made, and no comparison named a winner. Set them beside your references yourself, choose the one that could belong to no other product of its kind, strengthen it, and build only that one.',
      data('YOUR DIRECTIONS', list),
      ...(verdict ? [data('THE INDEPENDENT COMPARISON', verdictText(verdict))] : []),
      `The folder ${FOLDER} is removed after this turn: copy what the product needs out of it. Record the chosen direction, its decisions (imagery, type, colour, spacing, composition, components), the alternatives and why it won in the foundation's document, and end your answer with a fenced block tagged ${LOOK_DOCUMENT_FENCE}: {"path": that document's path from the repository root${winner ? '' : ', "chosen": the number of the direction you built'}}.`,
    ].join('\n\n'));
    const block = lastBlock(built.result.answer ?? '', LOOK_DOCUMENT_FENCE) as { path?: unknown; chosen?: unknown } | undefined;
    const index = verdict?.winner ?? (Number.isInteger(block?.chosen) ? block!.chosen as number : 0);
    const chosen = directions[index - 1];
    if (chosen) {
      const document = typeof block?.path === 'string' ? fileInside(dir, join(dir, block.path), DESIGN_MAX_CHARS * 4) : null;
      const proposalId = keepWorkingDesign(moodboard, run.projectId, attempt.id, `agent:${built.agent.id}`, chosen, pictures[index - 1]!, document ? readFileSync(document, 'utf8') : null, verdict);
      if (proposalId) {
        o.mergeSelection(attempt.id, (selection) => ({ ...selection, workingDesign: proposalId }));
        o.emit(run.id, 'design.working_chosen', { attemptId: attempt.id, workItemId: item.id, proposalId, name: chosen.name });
      }
    }
    return built;
  } finally {
    // An interrupted round keeps its folder: its finished turns are not run again, and they name these pictures.
    if (!signal.aborted) rmSync(join(dir, FOLDER), { recursive: true, force: true });
  }
}

/** A picture an agent made itself and nobody chose, an earlier direction included: no yardstick, or weak work measures itself. */
const ownSketch = (r: MoodboardReference): boolean => r.state === 'candidate' && !r.sourceUrl && r.createdBy.startsWith('agent:');

async function compare(o: Orchestrator, run: Run, attempt: Attempt, phase: ResolvedStep, item: WorkItem, lead: Agent, dir: string, signal: AbortSignal, taskFp: string,
  round: number, directions: readonly Direction[], pictures: readonly Attachment[][]): Promise<{ judge: Agent | null; verdict: DirectionVerdict | null }> {
  const judge = o.selectReviewers(phase, lead, item, { count: 1, fill: false, modes: ['verify'], skipSilent: false }).agents[0];
  if (!judge) return { judge: null, verdict: null };
  const liked = (state: string) => (state === 'candidate' ? 1 : 0);
  const references = o.d.moodboard!.snapshot(run.projectId).references.flatMap((r) => (r.attachment && !r.archivedAt && !ownSketch(r) ? [{ title: r.title, note: r.note, state: r.state, at: r.createdAt, attachment: r.attachment }] : []))
    .sort((a, b) => liked(a.state) - liked(b.state) || b.at.localeCompare(a.at)).slice(0, MAX_REFERENCES);
  const files = o.d.attachments!.files([...pictures.flat(), ...references.map((r) => r.attachment)]);
  // The judge reads these with the prompt, the way a reviewer reads a change's sheets (execution.ts).
  o.mergeSelection(attempt.id, (selection) => ({ ...selection, reviewSheets: { key: `directions-${round}`, images: files.length, files } }));
  try {
    const outcome = await executeAgent(o, run, attempt, { ...phase, mode: 'read_only' }, judge, 'reviewer',
      async () => comparisonPrompt(item, directions, references, pictures, round === ROUNDS), dir, signal, taskFp, 'blind_judge', round);
    if (signal.aborted) throw new AbortedError();
    return { judge, verdict: outcome.ok && outcome.result?.answer ? parseVerdict(outcome.result.answer, directions.length) : null };
  } finally {
    o.mergeSelection(attempt.id, ({ reviewSheets: _pictures, ...selection }) => selection);
  }
}

/** The winner on the Moodboard, as a proposal the person decides on; null when it could not be kept there. */
function keepWorkingDesign(moodboard: MoodboardStore, projectId: string, attemptId: string, actor: string, chosen: Pick<Direction, 'name' | 'idea'>, pictures: readonly Attachment[], document: string | null, verdict: DirectionVerdict | null): string | null {
  try {
    const referenceIds = pictures.map((picture) => moodboard.addReference(projectId, { title: chosen.name, attachmentId: picture.id, note: chosen.idea, requestId: `${attemptId}:${picture.id}` }, actor).id);
    const content = (document?.trim() || [`# ${chosen.name}`, chosen.idea, verdict?.why ?? ''].filter(Boolean).join('\n\n')).slice(0, DESIGN_MAX_CHARS - 5000);
    return moodboard.saveDesign(projectId, { content, expectedVersion: moodboard.snapshot(projectId).design?.document.currentVersion ?? 0,
      requestId: `${attemptId}:working-design`, reason: verdict?.why || chosen.idea || chosen.name, referenceIds }, actor).proposal?.id ?? null;
  } catch (error) {
    console.error('working design:', basename(String(projectId)), error instanceof Error ? error.message : error);
    return null;
  }
}

export interface WorkingDesign { id: string; prompt: string; files: AttachmentFile[] }

/**
 * The design the team chose, in a direction round or while building without one, while the person has accepted none and
 * the proposal still waits for them. An accepted design always stands above it, and one whose work item was cancelled binds nobody.
 */
export async function workingDesign(d: { db: Db; knowledge: Pick<KnowledgeStore, 'design'>; moodboard?: MoodboardStore; attachments?: AttachmentStore }, projectId: string): Promise<WorkingDesign | null> {
  if (!d.moodboard || !d.attachments || d.knowledge.design(projectId)) return null;
  const row = d.db.prepare(`SELECT json_extract(e.payload, '$.proposalId') AS id FROM events e JOIN work_items w ON w.id = json_extract(e.payload, '$.workItemId')
    WHERE e.project_id = ? AND e.type = 'design.working_chosen' AND w.state <> 'cancelled' AND w.deleted_at IS NULL ORDER BY e.id DESC LIMIT 1`).get(projectId) as { id: string } | undefined;
  if (!row) return null;
  const snapshot = d.moodboard.snapshot(projectId);
  const proposal = snapshot.proposals.find((p) => p.id === row.id && p.state === 'pending');
  if (!proposal) return null;
  const pictures = snapshot.references.flatMap((r) => (proposal.referenceIds.includes(r.id) && r.attachment ? [r.attachment] : []));
  const files = d.attachments.files(pictures).map((file) => ({ ...file, withPrompt: false }));
  return { id: proposal.id, files, prompt: [
    'WORKING DESIGN: the team chose this look for the product; it is not accepted by the person yet. Follow it wherever this work touches what people see, so that the product stays one piece: a departure needs a reason you record. It limits nothing else.',
    data('WORKING DESIGN', `${proposal.content.slice(0, DESIGN_CONTEXT_CHARS)}${files.length ? `\n\nIts pictures: ${files.map((f) => f.path).join(', ')}` : ''}`),
  ].join('\n\n') };
}
