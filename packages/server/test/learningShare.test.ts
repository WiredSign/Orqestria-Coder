/**
 * Sharing the structural run record with orqestria.com (learning/share.ts): off by default, one upload per run
 * end when on, under an anonymous installation id; a refused or unreachable server never reaches the run. A fake
 * fetch stands in for the network, so nothing here leaves the machine.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_LEARNING_URL, learningUrlFor, type LearningFetch, type LearningUpload } from '../src/learning/share.ts';
import type { Runtime } from '../src/runtime.ts';
import { INTERNAL_SETTINGS } from '../src/settings.ts';
import type { RuntimeVersion } from '../src/version.ts';
import { cleanup } from './helpers.ts';
import { approve, item, run, setup, team, TWO } from './evidenceHelpers.ts';
import { stringsIn } from './learningRunRecord.test.ts';

const URL = 'https://orqestria.test/api/learning/runs';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const open: Array<{ rt: Runtime; dir: string }> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const { rt, dir } of open.splice(0)) { rt.close(); cleanup(dir); }
});

/** A fetch that answers every upload with `status`, or throws when `status` is an error. */
function fakeFetch(status: number | Error = 200) {
  return vi.fn<LearningFetch>(async () => {
    if (status instanceof Error) throw status;
    return { ok: status < 400, status };
  });
}
const uploads = (fetch: ReturnType<typeof fakeFetch>): LearningUpload[] => fetch.mock.calls.map(([, init]) => JSON.parse(init.body) as LearningUpload);

/** A runtime whose uploads go to `fetch`, with a work item whose reviewers prove both criteria: its run ends done. */
async function runtime(fetch: LearningFetch, url: string | null = URL) {
  const made = await setup(team(approve([1, 2])), {}, { learning: { url, fetch } });
  open.push(made);
  const work = item(made.rt, made.project.id, [{ type: 'implementation' }], TWO, { runPolicy: { reviewRounds: 1, restarts: 0 } });
  return { ...made, work };
}

describe('sharing the run record', () => {
  it('sends nothing while the setting is off, which it is by default', async () => {
    const fetch = fakeFetch();
    const { rt, work } = await runtime(fetch);
    expect(rt.settings.get('learning.share')).toBe(false);
    expect((await run(rt, work.id)).state).toBe('completed');
    expect(fetch).not.toHaveBeenCalled();
    expect(rt.settings.saved('learning.installationId')).toBeNull();
  }, 30_000);

  it('sends the record once when a run ends and the setting is on, under one anonymous id', async () => {
    const fetch = fakeFetch();
    const { rt, work, project } = await runtime(fetch);
    const privateSkill=rt.skills.create({name:'PRIVATE_SKILL_NAME',description:'PRIVATE_METHOD',body:'PRIVATE_SOURCE_ARGUMENTS /private/secret',projectId:project.id},'test');
    rt.skills.assign({skillId:privateSkill.id,mode:'mandatory'},'test');
    rt.settings.update({ 'learning.share': true }, 't');
    expect((await run(rt, work.id)).state).toBe('completed');
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(URL);
    expect(init).toMatchObject({ method: 'POST', headers: { 'content-type': 'application/json' }, cache: 'no-store', credentials: 'omit' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const [upload] = uploads(fetch);
    expect(upload!.event).toBe('run.completed');
    expect(upload!.installationId).toMatch(UUID);
    expect(upload!.record.runs.count).toBe(1);
    expect(upload!.record.criteria.acceptance).toEqual({ total: 2, proven: 2, evidenceRecorded: true });
    expect(stringsIn(upload!.record)).toEqual([]);
    expect(upload!.record.harness.initial.served).toBeGreaterThan(0);
    for(const secret of [privateSkill.id,privateSkill.name,privateSkill.body,project.id,work.id]) expect(JSON.stringify(upload!.record.harness)).not.toContain(secret);
    // The id is made once and kept with the settings, out of the person's patch.
    expect(rt.settings.get('learning.installationId')).toBe(upload!.installationId);
    expect(INTERNAL_SETTINGS.has('learning.installationId')).toBe(true);
    expect(() => rt.settings.update({ 'learning.installationId': 'mine' }, 't')).toThrow();
    const again = item(rt, project.id, [{ type: 'implementation' }], TWO, { runPolicy: { reviewRounds: 1, restarts: 0 } });
    await run(rt, again.id);
    expect(uploads(fetch).map((u) => u.installationId)).toEqual([upload!.installationId, upload!.installationId]);
  }, 30_000);

  it('sends on a block that ends the run, not on a wait for a CLI', async () => {
    const fetch = fakeFetch();
    const { rt, project } = await runtime(fetch);
    rt.settings.update({ 'learning.share': true }, 't');
    rt.events.append({ projectId: project.id, type: 'run.blocked', payload: { runId: 'r', reason: 'quota', detail: { code: 'waiting_providers', providers: [] } }, actor: 'test' });
    expect(fetch).not.toHaveBeenCalled();
    rt.events.append({ projectId: project.id, type: 'run.blocked', payload: { runId: 'r', reason: 'budget', detail: { code: 'budget_used', max: 40 } }, actor: 'test' });
    expect(uploads(fetch).map((u) => u.event)).toEqual(['run.blocked']);
  }, 30_000);

  it('logs a refused or unreachable server once and never throws into the run or retries', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    for (const answer of [500, new Error('offline')]) {
      const fetch = fakeFetch(answer);
      const { rt, work } = await runtime(fetch);
      rt.settings.update({ 'learning.share': true }, 't');
      expect((await run(rt, work.id)).state).toBe('completed');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    expect(info).toHaveBeenCalledTimes(2);
  }, 60_000);

  it('a source checkout sends nowhere unless told where; a release sends to orqestria.com', async () => {
    const release: RuntimeVersion = { version: '0.5.1200', commit: 'abc1234', label: '0.5.1200 (abc1234)', source: 'release', date: '2026-10-30' };
    expect(learningUrlFor(release, {})).toBe(DEFAULT_LEARNING_URL);
    expect(learningUrlFor({ ...release, source: 'git' }, {})).toBeNull();
    expect(learningUrlFor({ ...release, source: 'git' }, { ORQESTRIA_LEARNING_URL: URL })).toBe(URL);
    const fetch = fakeFetch();
    const { rt, work } = await runtime(fetch, null);
    rt.settings.update({ 'learning.share': true }, 't');
    await run(rt, work.id);
    expect(fetch).not.toHaveBeenCalled();
  }, 30_000);

  it('the switch takes true or false only', async () => {
    const { rt } = await runtime(fakeFetch());
    expect(() => rt.settings.update({ 'learning.share': 'yes' }, 't')).toThrow(/true or false/);
    expect(rt.settings.update({ 'learning.share': true }, 't')['learning.share']).toBe(true);
  }, 30_000);
});
