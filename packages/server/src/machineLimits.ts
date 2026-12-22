/**
 * What this machine cannot run, remembered per project. A test check that keeps failing because the protection refused
 * what it needs (a sandbox inside the sandbox, a system call) cannot be fixed in the code: once such a failure was left
 * open on a run (autonomy's open point, or the person's choice), the project keeps its failing lines and the refused
 * operations. A later check failing with exactly those, and nothing else, goes on with the same open point by itself:
 * no fix rounds, no card. Anything new in it stays the work's.
 */
import type { Db } from './db.ts';
import type { EventStore } from './events.ts';
import { failureSignature } from './baseCheck.ts';

const KEPT = 'project.machine_limit_kept';

export interface MachineLimit {
  /** The check's failing lines, folder and numbers set aside (baseCheck.ts failureSignature). */
  lines: string[];
  /** What the protection refused while it ran, folder and numbers set aside. */
  refused: string[];
}

/** A failed check's limit as this module compares it: its output and refusals read from its own folder. */
export function machineLimitOf(output: string, refused: readonly string[], folder: string): MachineLimit {
  return { lines: failureSignature(output, folder), refused: [...new Set(refused.map((line) => failureSignature(line, folder).join(' ') || line))] };
}

/** Keeps a limit a run left open. Nothing without refusals or failing lines: those are what make it the machine's. */
export function keepMachineLimit(db: Db, events: Pick<EventStore, 'append'>, projectId: string, limit: MachineLimit, actor: string): void {
  if (!limit.lines.length || !limit.refused.length || knownMachineLimit(db, projectId, limit)) return;
  events.append({ projectId, type: KEPT, payload: { lines: limit.lines, refused: limit.refused }, actor });
}

/** Whether every failing line and every refusal of this check was kept before, in one limit, and something was refused. */
export function knownMachineLimit(db: Db, projectId: string, limit: MachineLimit): boolean {
  if (!limit.lines.length || !limit.refused.length) return false;
  const kept = (db.prepare('SELECT payload FROM events WHERE project_id = ? AND type = ? ORDER BY id DESC LIMIT 50').all(projectId, KEPT) as Array<{ payload: string }>)
    .map((row) => JSON.parse(row.payload) as MachineLimit);
  return kept.some((known) => limit.lines.every((line) => known.lines.includes(line)) && limit.refused.every((line) => known.refused.includes(line)));
}
