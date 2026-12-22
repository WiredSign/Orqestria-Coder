/**
 * A CLI may report a resumed session's usage as everything the session ever used (`reportsSessionTotals`).
 * Every total here is a sum over executions and replies, so what is recorded is the turn's own share.
 */
import { adapters, type ProviderId, type UsageObservation } from '@orqestria/providers';
import { transaction, type Db } from './db.ts';
import type { ExecutionBackend } from './execution/backend.ts';

export function meterSessionUsage(db: Db, inner: ExecutionBackend): ExecutionBackend {
  return {
    name: inner.name,
    run: async (request) => {
      const result = await inner.run(request);
      const provider = request.agent.provider;
      if (!result.usage || !result.sessionId || !adapters[provider].reportsSessionTotals) return result;
      return { ...result, usage: ownShare(db, provider, result.sessionId, result.usage) };
    },
  };
}

/** `total` less what the session had reported before; the counts seen are kept for its next turn. */
function ownShare(db: Db, provider: ProviderId, sessionId: string, total: UsageObservation): UsageObservation {
  return transaction(db, () => {
    const row = db.prepare('SELECT usage FROM session_usage WHERE provider = ? AND session_id = ?').get(provider, sessionId) as { usage: string } | undefined;
    db.prepare('INSERT INTO session_usage (provider, session_id, usage) VALUES (?, ?, ?) ON CONFLICT (provider, session_id) DO UPDATE SET usage = excluded.usage')
      .run(provider, sessionId, JSON.stringify(total));
    const before = row ? (JSON.parse(row.usage) as UsageObservation) : {};
    const counts = Object.keys(total) as Array<keyof UsageObservation>;
    // A count that went down started again (a CLI that stopped counting the earlier turns).
    if (counts.some((key) => total[key]! < (before[key] ?? 0))) return total;
    return Object.fromEntries(counts.map((key) => [key, total[key]! - (before[key] ?? 0)]));
  });
}
