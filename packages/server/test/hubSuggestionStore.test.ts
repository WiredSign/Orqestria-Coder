import { afterEach, describe, expect, it } from 'vitest';
import { migrate } from '../src/db.ts';
import { DomainError } from '../src/errors.ts';
import { HubSuggestionStore, type NewIdea, type PoolKey } from '../src/hubSuggestionStore.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const START = Date.parse('2026-10-20T10:00:00.000Z');

async function setup() {
  dir = scratchDir();
  const rt = makeRuntime(dir);
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
  const agent = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 't');
  const clock = { at: START };
  const store = new HubSuggestionStore(rt.db, () => clock.at);
  const key: PoolKey = { projectId: project.id, agentId: agent.id, locale: 'en' };
  return { rt, project, agent, clock, store, key };
}

const ideas = (prefix: string, count: number): NewIdea[] =>
  Array.from({ length: count }, (_, i) => ({ kind: 'new_feature' as const, feature: null, icon: 'lightbulb', title: `${prefix} ${i + 1}`, why: `${prefix} why ${i + 1}`, prompt: `${prefix} prompt ${i + 1}` }));

const made = { headSha: 'abc123', overviewVersion: 3, briefVersion: 2, fingerprint: 'fp-1' };

describe('HubSuggestionStore', () => {
  it('upgrades the earlier Hub migration id without reapplying its SQL or losing stored failures', async () => {
    const { rt, store, key } = await setup();
    store.poolFailed(key, '2026-10-20T11:00:00.000Z', 'timeout');
    rt.db.prepare('UPDATE schema_migrations SET id = ? WHERE id = ?')
      .run('0049_hub_suggestion_failures', '0050_hub_suggestion_failures');
    const before = rt.db.prepare('SELECT * FROM hub_suggestion_pools').all();
    expect(migrate(rt.db)).toEqual([]);
    expect(rt.db.prepare('SELECT * FROM hub_suggestion_pools').all()).toEqual(before);
    expect(store.pool(key)).toMatchObject({ error: 'timeout', failures: 1 });
    expect(rt.db.prepare('SELECT id FROM schema_migrations WHERE id = ?').get('0050_hub_suggestion_failures'))
      .toEqual({ id: '0050_hub_suggestion_failures' });
    expect(migrate(rt.db)).toEqual([]);
    expect(rt.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('retains a safe failure category across store instances and clears it after success', async () => {
    const { rt, store, key } = await setup();
    store.poolFailed(key, '2026-10-20T11:00:00.000Z', 'timeout');
    const reopened = new HubSuggestionStore(rt.db);
    expect(reopened.pool(key)).toMatchObject({ error: 'timeout', failures: 1 });
    reopened.storeBatch(key, ideas('Recovered', 4), made);
    expect(store.pool(key)).toMatchObject({ error: null, failures: 0, retryAt: null });
  });

  it('prunes replaced ideas made before the title window, and keeps ready, used and newer ones', async () => {
    const { clock, store, key } = await setup();
    const first = store.storeBatch(key, ideas('Old', 2), made);
    store.use(key.projectId, first[0]!.id);
    store.storeBatch(key, ideas('Kept', 2), made);
    clock.at += 31 * 86_400_000;
    store.storeBatch(key, ideas('New', 2), made);
    clock.at += 1000;
    store.storeBatch(key, ideas('Newer', 1), made);
    expect(store.pruneReplaced()).toBe(3);
    const titles = store.recentTitles(key.projectId, key.agentId, new Date(0).toISOString());
    expect(titles).toEqual(['Old 1', 'New 1', 'New 2', 'Newer 1']);
  });

  it('stores a batch in order, and a new batch replaces what was still ready', async () => {
    const { rt, store, key } = await setup();
    const first = store.storeBatch(key, ideas('First', 8), made);
    expect(first.map((i) => i.title)).toEqual(ideas('First', 8).map((i) => i.title));
    expect(new Set(first.map((i) => i.id)).size).toBe(8);

    expect(store.ready(key, 4).map((i) => i.title)).toEqual(['First 1', 'First 2', 'First 3', 'First 4']);
    expect(store.ready(key)).toHaveLength(8);
    expect(store.ready(key, 4)[0]).toEqual(first[0]);
    expect(store.pool(key)).toEqual({
      madeAt: new Date(START).toISOString(), headSha: 'abc123', overviewVersion: 3, briefVersion: 2, fingerprint: 'fp-1',
      failures: 0, retryAt: null, bypassed: false, error: null,
    });

    const second = store.storeBatch(key, ideas('Second', 8), { ...made, headSha: 'def456', fingerprint: 'fp-2' });
    expect(store.ready(key).map((i) => i.id)).toEqual(second.map((i) => i.id));
    expect(store.pool(key)).toMatchObject({ failures: 0, headSha: 'def456', fingerprint: 'fp-2', overviewVersion: 3, briefVersion: 2 });
    const states = rt.db.prepare('SELECT state, COUNT(*) AS n FROM hub_suggestions GROUP BY state ORDER BY state').all();
    expect(states).toEqual([{ state: 'ready', n: 8 }, { state: 'replaced', n: 8 }]);
    const batches = rt.db.prepare('SELECT COUNT(DISTINCT batch_id) AS n FROM hub_suggestions').get();
    expect(batches).toEqual({ n: 2 });
  });

  it('use is true once and the next idea moves up', async () => {
    const { project, store, key } = await setup();
    const stored = store.storeBatch(key, ideas('Idea', 8), made);

    expect(store.use(project.id, stored[0]!.id)).toBe(true);
    expect(store.use(project.id, stored[0]!.id)).toBe(false);
    expect(store.ready(key, 4).map((i) => i.title)).toEqual(['Idea 2', 'Idea 3', 'Idea 4', 'Idea 5']);
    expect(store.use(project.id, 'no-such-idea')).toBe(false);
  });

  it('use only takes an idea of the project it is asked for', async () => {
    const { store, key } = await setup();
    const stored = store.storeBatch(key, ideas('Idea', 2), made);
    expect(store.use('another-project', stored[0]!.id)).toBe(false);
    expect(store.ready(key)).toHaveLength(2);
  });

  it('refresh replaces what is ready and counts it', async () => {
    const { store, key } = await setup();
    const stored = store.storeBatch(key, ideas('Idea', 5), made);
    store.use(key.projectId, stored[0]!.id);
    expect(store.replaceReady(key)).toBe(4);
    expect(store.ready(key)).toEqual([]);
    expect(store.replaceReady(key)).toBe(0);
  });

  it('gives only the taken up titles when asked, and knows a pool whose ideas are all taken up', async () => {
    const { rt, clock, store, key } = await setup();
    expect(store.usedUp(key)).toBe(false);
    const [one, two] = store.storeBatch(key, ideas('Idea', 2), made);
    store.use(key.projectId, one!.id);
    expect(store.recentTitles(key.projectId, key.agentId, new Date(0).toISOString(), true)).toEqual(['Idea 1']);
    expect(store.usedUp(key)).toBe(false);
    store.use(key.projectId, two!.id);
    expect(store.usedUp(key)).toBe(true);
    // An agent with no strong idea has an empty pool; that is an answer, not a used up one.
    clock.at += 1000;
    store.storeBatch(key, [], made);
    expect(store.usedUp(key)).toBe(false);
    expect(rt.db.prepare("SELECT COUNT(*) AS n FROM hub_suggestions WHERE state = 'ready'").get()).toEqual({ n: 0 });
  });

  it('gives the whole team\'s ready ideas in the page\'s language, and never one from the earlier rules', async () => {
    const { rt, project, store, key } = await setup();
    const maya = rt.agents.create({ name: 'Maya', role: 'Veterinarian', provider: 'claude-code' }, 't');
    store.opened(project.id, 'en');
    store.storeBatch(key, [{ ...ideas('Leo', 1)[0]!, kind: 'extends_feature', feature: 'Booking' }], made);
    store.storeBatch({ ...key, agentId: maya.id }, ideas('Maya', 1), made);
    store.storeBatch({ ...key, locale: 'hu' }, ideas('Magyar', 1), made);
    expect(store.teamReady(project.id, 10).map((i) => [i.agentId, i.title, i.kind, i.feature]).sort()).toEqual([
      [key.agentId, 'Leo 1', 'extends_feature', 'Booking'], [maya.id, 'Maya 1', 'new_feature', null],
    ].sort());
    rt.db.prepare('UPDATE hub_suggestions SET kind = NULL WHERE agent_id = ?').run(maya.id);
    expect(store.teamReady(project.id, 10).map((i) => i.title)).toEqual(['Leo 1']);
    expect(store.ready({ ...key, agentId: maya.id })).toEqual([]);
  });

  it('recentTitles covers every state within the window', async () => {
    const { clock, store, key } = await setup();
    const old = store.storeBatch(key, ideas('Old', 2), made);
    expect(old).toHaveLength(2);
    clock.at = START + 10 * 24 * 3600_000;
    const used = store.storeBatch(key, ideas('Used', 2), made);
    store.use(key.projectId, used[0]!.id);
    store.storeBatch(key, ideas('Replaced', 1), made);
    store.replaceReady(key);
    store.storeBatch(key, ideas('Ready', 2), made);
    store.storeBatch({ ...key, locale: 'hu' }, ideas('Magyar', 1), made);

    const since = new Date(START + 5 * 24 * 3600_000).toISOString();
    const titles = store.recentTitles(key.projectId, key.agentId, since);
    expect(titles.sort()).toEqual(['Magyar 1', 'Ready 1', 'Ready 2', 'Replaced 1', 'Used 1', 'Used 2']);
    expect(titles).not.toContain('Old 1');
    expect(store.recentTitles(key.projectId, 'another-agent', since)).toEqual([]);
  });

  it('failures count up, a batch resets them, and out-of-date clears made_at', async () => {
    const { rt, project, agent, store, key } = await setup();
    const retryAt = '2026-10-20T11:00:00.000Z';
    expect(store.pool(key)).toBeNull();
    expect(store.poolFailed(key, retryAt)).toBe(1);
    expect(store.poolFailed(key, retryAt)).toBe(2);
    store.setBypassed(key);
    expect(store.pool(key)).toMatchObject({ failures: 2, retryAt, bypassed: true, madeAt: null });

    store.storeBatch(key, ideas('Idea', 3), made);
    expect(store.pool(key)).toMatchObject({ failures: 0, retryAt: null, bypassed: false });
    expect(store.pool(key)?.madeAt).not.toBeNull();

    const hu: PoolKey = { ...key, locale: 'hu' };
    store.storeBatch(hu, ideas('Magyar', 3), made);
    const otherRepo = await makeRepo(dir!, 'other');
    const other = await rt.projects.register({ repoPath: otherRepo }, 't');
    const elsewhere: PoolKey = { projectId: other.id, agentId: agent.id, locale: 'en' };
    store.storeBatch(elsewhere, ideas('Elsewhere', 3), made);

    store.markProjectOutOfDate(project.id);
    expect(store.pool(key)?.madeAt).toBeNull();
    expect(store.pool(hu)?.madeAt).toBeNull();
    expect(store.pool(elsewhere)?.madeAt).not.toBeNull();
    expect(store.ready(key)).toHaveLength(3);
  });

  it('project state starts empty and tracks opens and scans', async () => {
    const { clock, project, store } = await setup();
    const empty = { openedAt: null, locale: null, scannedSha: null, scannedAt: null, scanFailures: 0, scanRetryAt: null };
    expect(store.project(project.id)).toEqual(empty);
    expect(store.recentlyOpened(new Date(START - 1000).toISOString())).toEqual([]);

    store.opened(project.id, 'hu');
    expect(store.project(project.id)).toEqual({ ...empty, openedAt: new Date(START).toISOString(), locale: 'hu' });
    expect(store.recentlyOpened(new Date(START - 1000).toISOString())).toEqual([{ projectId: project.id, locale: 'hu' }]);
    expect(store.recentlyOpened(new Date(START + 1000).toISOString())).toEqual([]);

    expect(store.scanFailed(project.id, '2026-10-20T10:30:00.000Z')).toBe(1);
    expect(store.project(project.id)).toMatchObject({ scanFailures: 1, scanRetryAt: '2026-10-20T10:30:00.000Z', locale: 'hu' });
    clock.at = START + 60_000;
    store.scanned(project.id, 'abc');
    expect(store.project(project.id)).toEqual({
      openedAt: new Date(START).toISOString(), locale: 'hu', scannedSha: 'abc', scannedAt: new Date(START + 60_000).toISOString(),
      scanFailures: 0, scanRetryAt: null,
    });

    store.opened(project.id, 'de');
    expect(store.project(project.id)).toMatchObject({ locale: 'de', scannedSha: 'abc' });
  });

  it('pools are per locale', async () => {
    const { store, key } = await setup();
    store.storeBatch({ ...key, locale: 'hu' }, ideas('Magyar', 3), made);
    expect(store.ready({ ...key, locale: 'en' })).toEqual([]);
    expect(store.ready({ ...key, locale: 'hu' })).toHaveLength(3);
    expect(store.pool({ ...key, locale: 'en' })).toBeNull();
    store.storeBatch({ ...key, locale: 'en' }, ideas('English', 2), made);
    expect(store.ready({ ...key, locale: 'hu' })).toHaveLength(3);
  });
});

describe('The hub.suggestions setting', () => {
  it('defaults to on and takes booleans only', async () => {
    const { rt } = await setup();
    expect(rt.settings.get('hub.suggestions')).toBe(true);
    expect(() => rt.settings.update({ 'hub.suggestions': 'no' }, 't')).toThrow(DomainError);
    try {
      rt.settings.update({ 'hub.suggestions': 'no' }, 't');
    } catch (error) {
      expect((error as DomainError).code).toBe('validation_error');
    }
    expect(rt.settings.get('hub.suggestions')).toBe(true);
    expect(rt.settings.update({ 'hub.suggestions': false }, 't')['hub.suggestions']).toBe(false);
    expect(rt.settings.get('hub.suggestions')).toBe(false);
  });
});
