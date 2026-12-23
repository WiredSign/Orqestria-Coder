import { describe, expect, it } from 'vitest';
import type { ProviderId, UsageObservation } from '@orqestria/providers';
import { migrate, openDatabase } from '../src/db.ts';
import { migrations } from '../src/migrations.ts';
import { meterSessionUsage } from '../src/sessionUsage.ts';
import type { ExecutionBackend, ExecutionRequest } from '../src/execution/backend.ts';

/** A CLI that reports what each turn of the list says, in order. */
function cli(turns: Array<{ sessionId: string; usage: UsageObservation }>): ExecutionBackend {
  return { name: 'fixture', run: async () => ({ ok: true, exitCode: 0, cancelled: false, timedOut: false, quota: [], log: '', durationMs: 1, ...turns.shift()! }) };
}
const request = (provider: ProviderId) => ({ agent: { provider } }) as ExecutionRequest;
const usage = (inputTokens: number, outputTokens: number, cacheReadTokens: number) => ({ inputTokens, outputTokens, cacheReadTokens });

describe('token usage of a resumed CLI session', () => {
  it('records each Codex turn’s own share of the session total', async () => {
    const backend = meterSessionUsage(openDatabase(':memory:'), cli([
      { sessionId: 'a', usage: usage(1000, 10, 900) },
      { sessionId: 'b', usage: usage(50, 5, 0) },
      { sessionId: 'a', usage: usage(1500, 18, 1300) },
      { sessionId: 'a', usage: usage(1600, 20, 1390) },
    ]));
    const seen = [];
    for (let i = 0; i < 4; i += 1) seen.push((await backend.run(request('codex'))).usage);
    expect(seen).toEqual([usage(1000, 10, 900), usage(50, 5, 0), usage(500, 8, 400), usage(100, 2, 90)]);
  });

  it('takes a total that went down as a new count', async () => {
    const backend = meterSessionUsage(openDatabase(':memory:'), cli([
      { sessionId: 'a', usage: usage(1000, 10, 900) },
      { sessionId: 'a', usage: usage(200, 4, 100) },
    ]));
    await backend.run(request('codex'));
    expect((await backend.run(request('codex'))).usage).toEqual(usage(200, 4, 100));
  });

  it('leaves a CLI that reports each turn on its own as it is', async () => {
    const backend = meterSessionUsage(openDatabase(':memory:'), cli([
      { sessionId: 'a', usage: usage(10, 100, 900) },
      { sessionId: 'a', usage: usage(20, 300, 1900) },
    ]));
    await backend.run(request('claude-code'));
    expect((await backend.run(request('claude-code'))).usage).toEqual(usage(20, 300, 1900));
  });

  it('repairs recorded rows, keeps what the CLI said and continues the count', async () => {
    const before = migrations.slice(0, migrations.findIndex((m) => m.id === '0091_session_usage'));
    const db = openDatabase(':memory:', { migrations: before });
    db.exec('PRAGMA foreign_keys = OFF');
    const execution = db.prepare(`INSERT INTO executions (id, project_id, run_id, attempt_id, agent_id, role, provider, mode, step_key, state, session_id, usage, started_at)
      VALUES (?, 'p', 'r', 'x', 'g', 'lead', ?, 'read_only', ?, 'succeeded', ?, ?, ?)`);
    execution.run('e1', 'codex', 'k1', 's', JSON.stringify(usage(1000, 10, 900)), '2026-01-01T00:00:00Z');
    execution.run('e2', 'codex', 'k2', 's', JSON.stringify(usage(1500, 18, 1300)), '2026-01-01T00:01:00Z');
    execution.run('e3', 'claude-code', 'k3', 't', JSON.stringify(usage(20, 300, 1900)), '2026-01-01T00:02:00Z');
    db.prepare(`INSERT INTO chat_messages (id, conversation_id, role, author, content, status, provider, session_id, usage, created_at)
      VALUES ('m1', 'c', 'assistant', 'a', '', 'done', 'codex', 's', ?, '2026-01-01T00:03:00Z')`).run(JSON.stringify(usage(1700, 25, 1400)));

    migrate(db, migrations.slice(0, migrations.findIndex((m) => m.id === '0092_codex_fresh_input')));

    const stored = (table: string, id: string) => JSON.parse((db.prepare(`SELECT usage FROM ${table} WHERE id = ?`).get(id) as { usage: string }).usage);
    expect(stored('executions', 'e1')).toMatchObject(usage(1000, 10, 900));
    expect(stored('executions', 'e2')).toMatchObject({ ...usage(500, 8, 400), sessionTotal: usage(1500, 18, 1300) });
    expect(stored('executions', 'e3')).toEqual(usage(20, 300, 1900));
    expect(stored('chat_messages', 'm1')).toMatchObject({ ...usage(200, 7, 100), sessionTotal: usage(1700, 25, 1400) });

    const backend = meterSessionUsage(db, cli([{ sessionId: 's', usage: usage(1800, 30, 1450) }]));
    expect((await backend.run(request('codex'))).usage).toEqual(usage(100, 5, 50));
  });

  // 2026-12-15: a card showed 509M tokens for one task, 97% of them Codex's cache read again on every turn.
  it('counts Codex input without its cache, as Claude reports it, and keeps what the CLI said', () => {
    const before = migrations.slice(0, migrations.findIndex((m) => m.id === '0092_codex_fresh_input'));
    const db = openDatabase(':memory:', { migrations: before });
    db.exec('PRAGMA foreign_keys = OFF');
    const execution = db.prepare(`INSERT INTO executions (id, project_id, run_id, attempt_id, agent_id, role, provider, mode, step_key, state, session_id, usage, started_at)
      VALUES (?, 'p', 'r', 'x', 'g', 'lead', ?, 'read_only', ?, 'succeeded', ?, ?, ?)`);
    execution.run('e1', 'codex', 'k1', 's', JSON.stringify(usage(1000, 10, 900)), '2026-01-01T00:00:00Z');
    execution.run('e2', 'claude-code', 'k2', 't', JSON.stringify(usage(20, 300, 1900)), '2026-01-01T00:02:00Z');
    db.prepare(`INSERT INTO chat_messages (id, conversation_id, role, author, content, status, provider, session_id, usage, created_at)
      VALUES ('m1', 'c', 'assistant', 'a', '', 'done', 'codex', 's', ?, '2026-01-01T00:03:00Z')`).run(JSON.stringify(usage(1700, 25, 1400)));
    db.prepare("INSERT INTO session_usage (provider, session_id, usage) VALUES ('codex', 's', ?)").run(JSON.stringify(usage(1700, 25, 1400)));

    // Up to the one this is about: a later one that rebuilds a table checks foreign keys, and these rows have no parents.
    const through = migrations.slice(0, before.length + 1);
    migrate(db, through);
    migrate(db, through);

    const stored = (table: string, id: string) => JSON.parse((db.prepare(`SELECT usage FROM ${table} WHERE id = ?`).get(id) as { usage: string }).usage);
    expect(stored('executions', 'e1')).toEqual({ ...usage(100, 10, 900), inputWithCache: 1000 });
    expect(stored('executions', 'e2')).toEqual(usage(20, 300, 1900));
    expect(stored('chat_messages', 'm1')).toEqual({ ...usage(300, 25, 1400), inputWithCache: 1700 });
    expect(JSON.parse((db.prepare("SELECT usage FROM session_usage WHERE session_id = 's'").get() as { usage: string }).usage)).toEqual({ ...usage(300, 25, 1400), inputWithCache: 1700 });
  });
});
