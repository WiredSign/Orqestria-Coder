/** A foundation judged by eye: three rendered directions, an independent comparison with the references, only the winner built. */
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ExecutionRequest } from '../src/execution/backend.ts';
import { git } from '../src/git.ts';
import { DIRECTIONS_FENCE, LOOK_DOCUMENT_FENCE, VERDICT_FENCE, parseDirections, directionsDue, parseVerdict, workingDesign } from '../src/orchestrator/directionRound.ts';
import type { Runtime } from '../src/runtime.ts';
import type { WorkItem } from '../src/workItems.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) { await rt.chat.idle(); await rt.orchestrator.waitForIdle(); rt.close(); }
  if (dir) cleanup(dir);
  dir = undefined;
});

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const fence = (name: string, value: unknown) => `\n\`\`\`${name}\n${JSON.stringify(value)}\n\`\`\``;
const NAMES = ['Woodcut', 'Market board', 'Grandmother’s notebook'];

function draw(cwd: string): string {
  const directions = NAMES.map((name, i) => {
    const folder = join(cwd, '.orqestria', 'directions', String(i + 1));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'page.png'), PNG);
    return { name, idea: `${name} idea`, pictures: [`.orqestria/directions/${i + 1}/page.png`] };
  });
  return `Three directions.${fence(DIRECTIONS_FENCE, directions)}`;
}

/** A printed menu, not a screen: the round belongs to whatever is judged by looking at it. */
async function setup(judge: (round: number) => string, lead?: (req: ExecutionRequest, turn: number) => string, runPolicy: WorkItem['runPolicy'] = { foundation: true, judgedByEye: true }) {
  dir = scratchDir();
  const repoPath = await makeRepo(dir);
  const leads: ExecutionRequest[] = [], judges: ExecutionRequest[] = [];
  const backend = new ScriptedBackend({ script: (req: ExecutionRequest) => {
    if (req.role === 'lead' && req.mode === 'workspace_write') {
      leads.push(req);
      if (lead) return { answer: lead(req, leads.length) };
      if (req.prompt.includes('DIRECTIONS FIRST')) return { answer: draw(req.cwd) };
      writeFileSync(join(req.cwd, 'menu.html'), '<h1>Menu</h1>\n');
      writeFileSync(join(req.cwd, 'look.md'), '# Look\nInk on kraft paper, hand-cut letters.\n');
      return { answer: `Built.${fence('orqestria-look-document', { path: 'look.md' })}` };
    }
    if (req.prompt.includes('DIRECTION COMPARISON')) { judges.push(req); return { answer: judge(judges.length) }; }
    return { answer: JSON.stringify({ verdict: 'approved', summary: 'Verified.', findings: [], verified: [1] }) };
  } });
  const rt = makeRuntime(dir, {}, { backend });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath, name: 'Trattoria menu' }, 'test');
  const ida = rt.agents.create({ name: 'Ida', role: 'Print designer', provider: 'claude-code', roleKinds: ['developer'] }, 'test');
  rt.agents.create({ name: 'Rev', role: 'Art reviewer', provider: 'codex', roleKinds: ['reviewer'] }, 'test');
  const picture = await rt.attachments.upload(project.id, { name: 'ref.png', mime: 'image/png', bytes: PNG }, 'test');
  rt.moodboard.addReference(project.id, { title: 'A printed menu in Bologna', attachmentId: picture.id, note: 'Its linocut', requestId: 'r1' }, 'test');
  // An earlier sketch of the team's own, which nobody chose, is no yardstick; a page it found is.
  const sketch = (name: string) => rt.attachments.upload(project.id, { name, mime: 'image/png', bytes: PNG }, ida.id);
  rt.moodboard.addReference(project.id, { title: 'Our old sketch', attachmentId: (await sketch('old.png')).id, note: '', requestId: 'r2' }, `agent:${ida.id}`);
  rt.moodboard.addReference(project.id, { title: 'A type foundry', sourceUrl: 'https://example.com/type', attachmentId: (await sketch('found.png')).id, note: '', requestId: 'r3' }, `agent:${ida.id}`);
  const item = rt.workItems.create({
    projectId: project.id, type: 'task', template: rt.workflows.get('small').key, title: 'Design the printed menu', description: 'The look of the menu.',
    acceptance: ['The menu has its look'], runPolicy,
  }, 'user');
  await rt.orchestrator.start(item.id, 'user');
  await rt.orchestrator.waitForIdle();
  const events = () => rt.events.readAfter({ projectId: project.id, limit: 5000 });
  return { rt, project, item, repoPath, leads, judges, events };
}

const verdict = (winner: number | null) => `Compared.${fence(VERDICT_FENCE, { winner, why: winner ? 'Its ink carries the kitchen' : 'Each could be any restaurant', directions: [1, 2, 3].map((n) => ({ direction: n, strength: 's', weakness: `weak ${n}` })) })}`;

describe('direction round', () => {
  it('sends three generic directions back once, builds only the winner and keeps it as the working design', async () => {
    const { rt, project, item, repoPath, leads, judges, events } = await setup((round) => verdict(round === 1 ? null : 2));
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(leads).toHaveLength(3); // two rounds of directions, one build
    expect(leads[1]!.prompt).toContain('Each could be any restaurant');
    expect(leads[2]!.prompt).toContain('Market board');
    expect(leads[2]!.prompt).not.toContain('DIRECTIONS FIRST');
    // The judge sees the directions and the reference, not the lead's own opinion of them.
    expect(judges[0]!.attachments!.filter((a) => a.kind === 'image')).toHaveLength(5);
    expect(judges[0]!.prompt).toContain('A type foundry');
    expect(judges.map((j) => j.prompt).join()).not.toContain('Our old sketch');
    expect(judges[0]!.mode).toBe('read_only');
    const rounds = events().filter((e) => e.type === 'design.directions_compared').map((e) => e.payload as { winner: string | null; attachmentIds: string[] });
    expect(rounds.map((r) => r.winner)).toEqual([null, 'Market board']);
    expect(rounds[1]!.attachmentIds).toHaveLength(3);
    const design = await workingDesign(rt, project.id);
    expect(design!.prompt).toContain('Ink on kraft paper');
    expect(design!.prompt).toContain('not accepted by the person');
    expect(directionsDue(rt.orchestrator, rt.orchestrator.latestRun(item.id)!, rt.orchestrator.attempts(rt.orchestrator.latestRun(item.id)!.id)[0]!, rt.workItems.get(item.id))).toBe(false);
    expect(design!.files.filter((f) => f.kind === 'image')).toHaveLength(1);
    expect(rt.moodboard.snapshot(project.id).design).toBeNull(); // the person still decides
    expect((await git(repoPath, ['log', '--all', '--name-only', '--format='])).stdout).not.toContain('.orqestria/');
    // A person who turns the proposal down ends it.
    rt.moodboard.decideProposal(project.id, design!.id, 'reject', 'user');
    expect(await workingDesign(rt, project.id)).toBeNull();
  });

  it('gives the later parts the working design and records which one they read', async () => {
    const { rt, project, leads } = await setup(() => verdict(1));
    const next = rt.workItems.create({ projectId: project.id, type: 'task', template: rt.workflows.get('small').key, title: 'Wine list', description: 'One more page.', acceptance: ['The wine list is there'] }, 'user');
    await rt.orchestrator.start(next.id, 'user');
    await rt.orchestrator.waitForIdle();
    expect(leads.at(-1)!.prompt).toContain('Ink on kraft paper');
    const attempt = rt.orchestrator.attempts(rt.orchestrator.latestRun(next.id)!.id)[0]!;
    expect(attempt.selection.workingDesign).toBe((await workingDesign(rt, project.id))!.id);
  });

  it('builds as usual when no directions come, and never blocks on the comparison', async () => {
    const { rt, project, item, leads, judges, events } = await setup(() => 'no block', (req, turn) => {
      if (turn <= 2) return 'Done.';
      writeFileSync(join(req.cwd, 'menu.html'), '<h1>Menu</h1>\n');
      writeFileSync(join(req.cwd, 'look.md'), '# Look\nInk on kraft paper, hand-cut letters.\n');
      return `Done.${fence(LOOK_DOCUMENT_FENCE, { path: 'look.md', why: 'It is the kitchen\'s own hand' })}`;
    });
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(leads).toHaveLength(3); // asked once more, then built
    expect(judges).toHaveLength(0);
    expect(events().some((e) => e.type === 'design.directions_skipped')).toBe(true);
    // The look the lead then chose alone is still recorded for the work that follows.
    expect((await workingDesign(rt, project.id))!.prompt).toContain('Ink on kraft paper');
  });

  it('lets the designer choose when the judge gives no verdict', async () => {
    const { rt, item, leads } = await setup(() => 'no block');
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(leads).toHaveLength(2);
    expect(leads[1]!.prompt).toContain('choose');
  });
});

describe('a look settled without a round', () => {
  it('keeps the document the lead names as the working design, and asks no later part for it again', async () => {
    const { rt, project, item, leads, judges, events } = await setup(() => verdict(1), undefined, { recordsLook: true });
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(leads).toHaveLength(1); // no directions, no comparison: one build
    expect(judges).toHaveLength(0);
    expect(leads[0]!.prompt).toContain(LOOK_DOCUMENT_FENCE);
    const design = await workingDesign(rt, project.id);
    expect(design!.prompt).toContain('Ink on kraft paper');
    expect(design!.prompt).toContain('not accepted by the person');
    expect(rt.moodboard.snapshot(project.id).design).toBeNull(); // the person still decides
    expect(events().filter((e) => e.type === 'design.working_chosen')).toHaveLength(1);
    const next = rt.workItems.create({ projectId: project.id, type: 'task', template: rt.workflows.get('small').key, title: 'Wine list', description: 'One more page.', acceptance: ['The wine list is there'], runPolicy: { recordsLook: true } }, 'user');
    await rt.orchestrator.start(next.id, 'user');
    await rt.orchestrator.waitForIdle();
    expect(leads.at(-1)!.prompt).toContain('Ink on kraft paper');
    expect(leads.at(-1)!.prompt).not.toContain(LOOK_DOCUMENT_FENCE);
    expect(events().filter((e) => e.type === 'design.working_chosen')).toHaveLength(1);
  });

  it('goes on without a design when the lead names no document', async () => {
    const { rt, project, item, leads } = await setup(() => verdict(1), (req) => {
      writeFileSync(join(req.cwd, 'menu.html'), '<h1>Menu</h1>\n');
      return 'Built.';
    }, { recordsLook: true });
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(leads).toHaveLength(1);
    expect(await workingDesign(rt, project.id)).toBeNull();
    expect(rt.moodboard.snapshot(project.id).proposals).toHaveLength(0);
  });
});

describe('direction blocks', () => {
  it('takes only pictures inside the round folder and at least two directions', () => {
    dir = scratchDir();
    const answer = draw(dir);
    expect(parseDirections(answer, dir)).toHaveLength(3);
    writeFileSync(join(dir, 'secret.png'), PNG);
    symlinkSync(join(dir, 'secret.png'), join(dir, '.orqestria', 'directions', '1', 'link.png'));
    const bad = (picture: string) => fence(DIRECTIONS_FENCE, [1, 2].map((n) => ({ name: `D${n}`, idea: 'x', pictures: [picture] })));
    expect(parseDirections(bad('secret.png'), dir)).toBeNull();
    expect(parseDirections(bad('.orqestria/directions/1/link.png'), dir)).toBeNull();
    expect(parseDirections(fence(DIRECTIONS_FENCE, [{ name: 'One', idea: 'x', pictures: ['.orqestria/directions/1/page.png'] }]), dir)).toBeNull();
  });

  it('refuses a winner that was not shown', () => {
    expect(parseVerdict(verdict(3), 3)?.winner).toBe(3);
    expect(parseVerdict(verdict(null), 3)?.winner).toBeNull();
    expect(parseVerdict(verdict(4), 3)).toBeNull();
    expect(parseVerdict('none', 3)).toBeNull();
  });
});
