/**
 * The look before the reviews (orchestrator/earlyLook.ts): what is visibly wrong on the running change goes back to the
 * lead before a reviewer reads it, and a small fix after a late send-back is read by one reviewer.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { git } from '../src/git.ts';
import type { Capturer } from '../src/preview.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { approvalsKeptAfterCheck, SMALL_FIX_LINES, type StoredReview } from '../src/workflow/reviews.ts';
import { cleanup, fakeProbe, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const SERVER = `
import { createServer } from 'node:http';
createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<h1>Tides</h1>'); }).listen(Number(process.env.PORT), '127.0.0.1');
`;
const RECIPE = { url: 'http://localhost:{port}', services: [{ id: 'web', run: [process.execPath, 'server.mjs'], kind: 'web', ready: { http: '/' } }] };
const SCREENS = '\n```orqestria-screens\n[{"path":"/tides","title":"Tide table"}]\n```';
const ledger = (status: string) => `\n\`\`\`orqestria-design-fidelity\n${JSON.stringify([{ decision: 'High water in navy', status, evidence: 'High water is drawn in red.' }])}\n\`\`\``;

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) { await rt.chat.idle(); await rt.orchestrator.waitForIdle(); rt.close(); }
  if (dir) cleanup(dir);
  dir = undefined;
});

/** A Dynamic task on a harbour's tide table with two reviewers; `broken` is the page's uncaught error at the nth try-out. */
async function run(input: { broken?: (call: number) => string | undefined; judge?: (n: number) => string; design?: boolean }) {
  dir = scratchDir();
  const order: string[] = [];
  let shots = 0, judged = 0, written = 0;
  const capture: Capturer = async (c) => {
    const n = shots++;
    order.push('look');
    return c.viewports.flatMap((viewport) => c.screens.map((screen) => ({ screen, viewport, url: new URL(screen.path, c.baseUrl).href, png: PNG,
      status: 200, error: null, consoleErrors: [], pageErrors: [input.broken?.(n) ?? []].flat() })));
  };
  const script: ScriptFn = async (req) => {
    if (req.prompt.includes('DESIGN FIDELITY CHECK')) { order.push('judge'); return { answer: input.judge?.(judged++) ?? ledger('matches') }; }
    if (req.role === 'reviewer') { order.push('review'); return { answer: JSON.stringify({ verdict: 'approved', summary: 'The table lists the tides.', findings: [], verified: [1] }) }; }
    if (req.mode === 'workspace_write') { order.push('lead'); writeFileSync(join(req.cwd, `tides-${++written}.txt`), 'high water 04:12\n'); return { answer: `Done.${SCREENS}` }; }
    return { answer: '# doc' };
  };
  const backend = new ScriptedBackend({ script });
  const listModelsFn: ConstructorParameters<typeof ProviderHealthService>[0]['listModelsFn'] = async (adapter) => ({
    provider: adapter.id, models: [...adapter.knownModels], source: 'live', reason: 'test',
    options: adapter.modelOptions([...adapter.knownModels]).map((option) => ({ ...option, inputModalities: ['text', 'image'] })),
  });
  const rt = makeRuntime(dir, {}, { backend, previewCapture: capture, providers: new ProviderHealthService({ cwd: dir, probeFn: fakeProbe!, listModelsFn }) });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  writeFileSync(join(repo, 'server.mjs'), SERVER);
  await git(repo, ['add', 'server.mjs']);
  await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'server']);
  const project = await rt.projects.register({ repoPath: repo, name: 'Harbour', settings: { preview: { paths: ['/'] }, launch: RECIPE } }, 'test');
  for (const [name, provider, roleKinds] of [['Leo', 'claude-code', ['developer']], ['Maya', 'codex', ['reviewer']], ['Nova', 'antigravity', ['reviewer', 'tester']]] as const) {
    rt.agents.create({ name, role: roleKinds[0] === 'developer' ? 'Developer' : 'Code reviewer', provider, roleKinds: [...roleKinds] }, 'test');
  }
  if (input.design) rt.knowledge.createDocument({ projectId: project.id, canonicalKey: 'project:design', docType: 'ux', title: 'design.md', content: '# Harbour\n\nHigh water in navy.' }, 'user');
  const item = rt.workItems.create({ projectId: project.id, type: 'task', template: 'dynamic', title: 'Tide table', description: 'List the tides.', acceptance: ['The table lists high water'], acceptanceChecks: [[{ kind: 'review', role: 'Navigator' }, { kind: 'review', role: 'Hydrographer' }]], runPolicy: { weight: 'heavy', restarts: 0 } }, 'test');
  await rt.orchestrator.start(item.id, 'test', { maxExecutions: 40 });
  await rt.orchestrator.waitForIdle();
  const latest = rt.orchestrator.latestRun(item.id)!;
  return { rt, item, run: latest, order, attempts: rt.orchestrator.attempts(latest.id) };
}

// Each case starts a real server several times.
describe('the look before the reviews', { timeout: 240_000 }, () => {
  it('sends a design deviation back before anyone reviews, and compares the approved screens only once', async () => {
    const { run: done, order, attempts } = await run({ design: true, judge: (n) => ledger(n === 0 ? 'deviates' : 'matches') });
    expect(done.state).toBe('completed');
    expect(attempts.map((a) => `${a.phase}:${a.state}`)).toEqual(['dynamic:complete', 'dynamic:complete', 'testing:complete', 'preview:complete']);
    expect(attempts[1]!.findings).toMatchObject([{ location: 'accepted design', evidence: '- High water in navy: High water is drawn in red.' }]);
    // Lead, look, judge; the fix, look, judge; only then the reviewers; the Preview takes over the pictures and the comparison.
    expect(order.slice(0, 6)).toEqual(['lead', 'look', 'judge', 'lead', 'look', 'judge']);
    expect(order.filter((step) => step === 'judge')).toHaveLength(2);
    expect(order.filter((step) => step === 'look')).toHaveLength(2);
    expect(order.slice(6).length).toBeGreaterThan(1);
    expect(order.slice(6).every((step) => step === 'review')).toBe(true);
  });

  it('compares again at the end when nobody could judge the design before the reviews', async () => {
    const { run: done, order } = await run({ design: true, judge: (n) => (n === 0 ? 'I could not open the pictures.' : ledger('matches')) });
    expect(done.state).toBe('completed');
    expect(order.filter((step) => step === 'judge')).toHaveLength(2);
    expect(order.at(-1)).toBe('judge');
  });

  it('sends back at most twice, leaves the last word to the Preview, and has one reviewer read the small fix that follows', async () => {
    // Every look at the screen is followed by one at the control page, so the screen is shown on the even calls.
    const { rt, item, run: done, attempts } = await run({ broken: (call) => ({ 0: 'alpha is not defined', 2: 'bravo is not a function', 4: 'charlie is null' })[call] });
    expect(done.state).toBe('completed');
    const early = rt.events.matching(item.projectId, 'preview.finished', 'workItemId', item.id).filter((e) => e.payload.moment === 'early');
    expect(early.map((e) => e.payload.verdict)).toEqual(['sent_back', 'sent_back']);
    expect(attempts.map((a) => `${a.phase}:${a.state}`)).toEqual([
      'dynamic:complete', 'dynamic:complete', 'dynamic:complete', 'testing:complete', 'preview:failed', 'dynamic:complete', 'testing:complete', 'preview:complete',
    ]);
    const reviews = attempts.filter((a) => a.phase === 'dynamic').map((a) => rt.orchestrator.reviews(a.id).length);
    expect(reviews).toEqual([0, 0, 2, 2]);
    const last = attempts.filter((a) => a.phase === 'dynamic').at(-1)!;
    expect(last.selection.carriedForwardReviewers).toHaveLength(1);
    expect(rt.orchestrator.reviews(last.id).every((r) => r.verdict === 'approved')).toBe(true);
  });
});

describe('approvals kept after a check sent work back', () => {
  const review = (id: string, over: Partial<StoredReview> = {}): StoredReview => ({ reviewerAgentId: id, provider: 'codex', verdict: 'approved', summary: '', findings: [], artifactHash: 'h', verified: [1], ...over });
  const kept = (reviews: StoredReview[], changes = '--- a/x\n+++ b/x\n+one\n-two\n') => [...approvalsKeptAfterCheck({ reviewerIds: ['a', 'b'], previousReviews: reviews, previousArtifactHash: 'h', changes }).keys()];

  it('has the reviewer who verified the most read the fix', () => {
    expect(kept([review('a'), review('b', { verified: [1, 2] })])).toEqual(['a']);
  });
  it('keeps nothing when the fix is large or empty, or a reviewer had not approved this version', () => {
    expect(kept([review('a'), review('b')], '+line\n'.repeat(SMALL_FIX_LINES + 1))).toEqual([]);
    expect(kept([review('a'), review('b')], '')).toEqual([]);
    expect(kept([review('a'), review('b', { verdict: 'changes_requested' })])).toEqual([]);
    expect(kept([review('a'), review('b', { artifactHash: 'older' })])).toEqual([]);
    expect(kept([review('a')])).toEqual([]);
  });
});
