/**
 * The known limits in a run (learning/knownLimits.ts): a reviewer's named limit reaches the project's
 * document when its review is stored, the next run's lead and reviewer are told, a cited limit is counted by
 * its id, one the reviewer saw gone is closed, and the person hears of a limit once and can answer it.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecutionRequest, ScriptFn } from '../src/execution/backend.ts';
import { KNOWN_LIMITS_KEY, readLimits } from '../src/learning/knownLimits.ts';
import type { Notice } from '../src/notices.ts';
import type { Runtime } from '../src/runtime.ts';
import { parseReview } from '../src/workflow/reviews.ts';
import { cleanup } from './helpers.ts';
import { approve, item, run, setup } from './evidenceHelpers.ts';

const open: Array<{ rt: Runtime; dir: string }> = [];
afterEach(() => {
  for (const { rt, dir } of open.splice(0)) { rt.close(); cleanup(dir); }
});

const SCANNER = 'The barcode scanner emulator is not installed on this computer, so scan flows cannot be exercised.';
const VAULT = 'The customer’s document vault cannot be opened with the account this project has.';
const finding = (extra: Record<string, unknown>) => ({ severity: 'major', kind: 'fix', location: 'stock.sql', evidence: 'The scan step could not be run here.', fix: 'Install the emulator or show a recorded scan.', ...extra });
const review = (findings: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({ verdict: findings.length ? 'changes_requested' : 'approved', summary: 's', findings, ...extra });

/** The reviewer gives `answers` in order, then approves; every request is kept. */
function scripted(answers: string[]): { script: ScriptFn; requests: ExecutionRequest[] } {
  const requests: ExecutionRequest[] = [];
  let round = 0;
  const script: ScriptFn = async (req) => {
    requests.push(req);
    if (req.role === 'reviewer') return { answer: answers[round++] ?? approve() };
    writeFileSync(join(req.cwd, 'stock.sql'), `-- ${Date.now()} ${Math.random()}\n`);
    return { answer: 'LEAD-SELF-SUMMARY: changed files' };
  };
  return { script, requests };
}

async function project(answers: string[]) {
  const { script, requests } = scripted(answers);
  const made = await setup(script);
  open.push(made);
  const { rt, project } = made;
  const work = () => rt.workItems.update(item(rt, project.id, [{ type: 'implementation', reviewerCount: 1 }], ['Stock counts match the scans'], { runPolicy: { reviewRounds: 3, restarts: 0 } }).id,
    { description: 'Count the stock of the east warehouse from the scans.' }, 'u');
  const limits = () => readLimits(rt.knowledge, project.id).state.limits;
  const told = () => rt.notices.inbox.page({}).notices.map((n) => n.notice).filter((n): n is Extract<Notice, { type: 'known_limit' }> => n.type === 'known_limit');
  return { ...made, work, limits, told, requests };
}

const prompts = (requests: ExecutionRequest[], role: string) => requests.filter((r) => r.role === role).map((r) => r.prompt);

describe('a review’s structured limit fields', () => {
  it('are kept on the finding and the review', () => {
    const parsed = parseReview(review([finding({ cause: 'environment', limit: SCANNER }), finding({ cause: 'access', knownLimit: 'K4' })], { limitsGone: ['K2'] }))!;
    expect(parsed.findings[0]).toMatchObject({ limit: SCANNER });
    expect(parsed.findings[1]).toMatchObject({ knownLimit: 'K4' });
    expect(parsed.limitsGone).toEqual(['K2']);
  });

  it('do not cost the review when a reviewer writes them wrongly', () => {
    const parsed = parseReview(review([finding({ cause: 'environment', limit: 'short', knownLimit: 'the printer one' })], { limitsGone: 'none' }))!;
    expect(parsed.verdict).toBe('changes_requested');
    expect(parsed.findings[0]!.limit).toBeUndefined();
    expect(parsed.findings[0]!.knownLimit).toBeUndefined();
    expect(parsed.limitsGone).toBeUndefined();
  });
});

describe('the known limits in a run', () => {
  it('keeps the limit a reviewer names, and tells the next run’s lead and reviewer', async () => {
    const { rt, project: p, work, limits, requests } = await project([review([finding({ cause: 'environment', limit: SCANNER })])]);
    await run(rt, work().id);
    expect(limits()).toEqual([expect.objectContaining({ id: 'K1', text: SCANNER, cause: 'environment' })]);
    expect(rt.knowledge.documentByKey(p.id, KNOWN_LIMITS_KEY)).not.toBeNull();
    // The first round knew of none; the reviewer is still asked to name one.
    expect(prompts(requests, 'lead')[0]).not.toContain('Known limits of this project');
    expect(prompts(requests, 'reviewer')[0]).not.toContain('KNOWN LIMITS');
    expect(prompts(requests, 'reviewer')[0]).toContain('"limit"');

    const before = requests.length;
    await run(rt, work().id);
    const later = requests.slice(before);
    expect(prompts(later, 'lead')[0]).toContain('Known limits of this project');
    expect(prompts(later, 'lead')[0]).toContain(SCANNER);
    expect(prompts(later, 'reviewer')[0]).toContain(`K1: ${SCANNER}`);
    expect(prompts(later, 'reviewer')[0]).toContain('"knownLimit"');
    expect(prompts(later, 'reviewer')[0]).toContain('"limitsGone"');
  }, 90_000);

  it('counts a cited limit by its id across runs and closes one the reviewer saw gone', async () => {
    const { rt, work, limits } = await project([
      review([finding({ cause: 'environment', limit: SCANNER })]), approve(),
      review([finding({ cause: 'environment', knownLimit: 'K1', evidence: 'Scans still cannot be replayed on this machine.' })]), approve(),
      review([], { limitsGone: ['K1'] }),
    ]);
    await run(rt, work().id);
    await run(rt, work().id);
    expect(limits()).toHaveLength(1);
    expect(limits()[0]!.runs).toHaveLength(2);
    await run(rt, work().id);
    expect(limits()).toEqual([]);
  }, 120_000);

  it('still sends the work back for a finding that is a known limit', async () => {
    const { rt, work } = await project([
      review([finding({ cause: 'environment', limit: SCANNER })]), approve(),
      review([finding({ cause: 'environment', knownLimit: 'K1' })]),
    ]);
    await run(rt, work().id);
    const second = await run(rt, work().id);
    const rounds = rt.orchestrator.attempts(second.id).filter((a) => a.phase === 'implementation');
    expect(rounds.length).toBeGreaterThan(1);
    expect(rounds[0]!.state).toBe('revision_requested');
  }, 120_000);

  it('tells the person of an access limit once, with the document to open', async () => {
    const { rt, project: p, work, told } = await project([
      review([finding({ cause: 'access', limit: VAULT })]), approve(),
      review([finding({ cause: 'access', knownLimit: 'K1' })]),
    ]);
    await run(rt, work().id);
    const documentId = rt.knowledge.documentByKey(p.id, KNOWN_LIMITS_KEY)!.id;
    expect(told()).toEqual([expect.objectContaining({ text: VAULT, subject: expect.objectContaining({ kind: 'limit', projectId: p.id, limitId: 'K1', documentId }) })]);
    await run(rt, work().id);
    expect(told()).toHaveLength(1);
    const words = rt.notices.describe(told()[0]!);
    expect(words.body).toContain(VAULT);
  }, 120_000);

  it('does not tell the person of a limit of the computer: it is recorded and worked around', async () => {
    const { rt, work, told } = await project([review([finding({ cause: 'environment', limit: SCANNER })])]);
    await run(rt, work().id);
    expect(told()).toEqual([]);
  }, 90_000);
});
