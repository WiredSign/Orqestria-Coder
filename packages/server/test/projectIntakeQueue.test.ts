import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { ProjectIntake } from '../src/projectIntake.ts';
import { intakeCompletion } from '../src/projectIntakeAi.ts';
import type { Db } from '../src/db.ts';
import type { ExecutionBackend } from '../src/execution/backend.ts';
import { scratchDir } from './helpers.ts';

const databases: DatabaseSync[] = [];
afterEach(() => { vi.useRealTimers(); for (const db of databases.splice(0)) db.close(); });
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; };
function fixture(timeoutMs?: number) {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const waiting = deferred(), slot = deferred(), release = vi.fn();
  const result = { ok: true, exitCode: 0, cancelled: false, timedOut: false, answer: JSON.stringify({ reply: 'Ready to plan the archive.', options: [], proposal: null }), quota: [], log: '', durationMs: 1 };
  const backend = { name: 'scripted', run: vi.fn<ExecutionBackend['run']>(async () => result) };
  const monitor = { recordQuota: vi.fn(), recordOutcome: vi.fn(), acquire: vi.fn(async (_provider: string, signal: AbortSignal) => {
    waiting.resolve();
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(new Error('aborted waiting'));
      signal.addEventListener('abort', abort, { once: true });
      void slot.promise.then(() => { signal.removeEventListener('abort', abort); resolve(); });
    });
    signal.throwIfAborted(); return release;
  }) };
  const complete = intakeCompletion({ backend, monitor, cortex: async () => ({ provider: 'codex' }),
    mcp: { forDecision: async () => ({ claude: { definitions: {}, model: null }, allow: [] }) }, templates: () => [], workRoot: scratchDir() });
  const service = new ProjectIntake({ db: db as unknown as Db, timeoutMs, complete, create: async () => ({ projectId: 'unused' }), templates: () => [] });
  const session = service.start('owner');
  return { service, session, waiting, slot, backend, release, monitor, result };
}

it('keeps a capacity-queued intake pending beyond the response deadline and continues once without resending', async () => {
  vi.useFakeTimers(); const t = fixture();
  const run = t.service.send(t.session.id, 'owner', { id: 'archive', message: 'Plan a research archive.', locale: 'en' });
  let settled = false; void run.then(() => { settled = true; }, () => { settled = true; });
  try {
    await t.waiting.promise;
    expect(t.service.get(t.session.id, 'owner').busy).toBe(true);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(settled).toBe(false); expect(t.backend.run).not.toHaveBeenCalled();
    expect(t.service.get(t.session.id, 'owner').progress).toBe('waiting');
    t.slot.resolve(); const answer = await run;
    expect(answer.messages.map(m => m.role)).toEqual(['user', 'assistant']);
    expect(t.monitor.acquire).toHaveBeenCalledTimes(1); expect(t.backend.run).toHaveBeenCalledTimes(1); expect(t.release).toHaveBeenCalledTimes(1);
    expect(t.service.get(t.session.id, 'owner')).toMatchObject({ busy: false });
    expect(t.service.get(t.session.id, 'owner').progress).toBeUndefined();
  } finally { t.service.stop(); t.slot.resolve(); await run.catch(() => undefined); }
});

it.each([120_000, 1_200_000])('still bounds actual model execution and ignores a late answer after its %i ms deadline', async timeoutMs => {
  vi.useFakeTimers(); const t = fixture(timeoutMs), started = deferred(), finish = deferred();
  t.backend.run.mockImplementation(async () => { started.resolve(); await finish.promise; return t.result; });
  const run = t.service.send(t.session.id, 'owner', { id: 'study', message: 'Plan a field study.', locale: 'en' });
  const rejected = expect(run).rejects.toMatchObject({ code: 'conflict' });
  try {
    await t.waiting.promise; t.slot.resolve(); await started.promise;
    await vi.advanceTimersByTimeAsync(timeoutMs + 1); await rejected;
    expect(t.backend.run.mock.calls[0]![0].signal.aborted).toBe(true);
    finish.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(t.service.get(t.session.id, 'owner').messages).toHaveLength(1);
    expect(t.release).toHaveBeenCalledTimes(1);
  } finally { t.service.stop(); finish.resolve(); t.slot.resolve(); await run.catch(() => undefined); }
});

it('cancels a queued intake on shutdown without dispatching a model or losing its saved turn', async () => {
  vi.useFakeTimers(); const t = fixture();
  const run = t.service.send(t.session.id, 'owner', { id: 'book', message: 'Plan a library catalogue.', locale: 'en' });
  const rejected = expect(run).rejects.toMatchObject({ code: 'conflict' });
  await t.waiting.promise; t.service.stop(); await rejected;
  expect(t.backend.run).not.toHaveBeenCalled(); expect(t.release).not.toHaveBeenCalled();
  expect(t.service.get(t.session.id, 'owner')).toMatchObject({ busy: false, messages: [{ id: 'book', role: 'user' }] });
});


it('keeps a productive intake alive beyond two minutes and gives the backend the same finite budget', async () => {
  vi.useFakeTimers(); const t = fixture(), started = deferred(), finish = deferred();
  t.backend.run.mockImplementation(async () => { started.resolve(); await finish.promise; return t.result; });
  const run = t.service.send(t.session.id, 'owner', { id: 'museum', message: 'Plan a museum collection.', locale: 'en' });
  let settled = false; void run.then(() => { settled = true; }, () => { settled = true; });
  try {
    await t.waiting.promise; t.slot.resolve(); await started.promise;
    await vi.advanceTimersByTimeAsync(180_000);
    expect(settled).toBe(false);
    expect(t.backend.run.mock.calls[0]![0]).toMatchObject({ timeoutMs: 1_200_000, turnTimeoutSec: 1200 });
    finish.resolve();
    expect((await run).messages.map(message => message.role)).toEqual(['user', 'assistant']);
    expect(t.backend.run).toHaveBeenCalledTimes(1); expect(t.release).toHaveBeenCalledTimes(1);
  } finally { t.service.stop(); finish.resolve(); await run.catch(() => undefined); }
});
