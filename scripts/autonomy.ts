/**
 * How much of the work ran to its end without a person, week by week, from an Orqestria home's database, read only.
 * release.ts --verify prints it before a release: a falling share after an update is a reason to look before publishing.
 *
 * Usage: npm run autonomy -- [home or orqestria.db] [weeks]
 */
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

export interface AutonomyWeek {
  /** The Monday the week starts on. */
  week: string;
  completed: number;
  /** Completed runs nobody but Orqestria itself resumed. */
  unattended: number;
  blocks: number;
  /** Median hours from a completed run's start to its end, waits included. */
  medianHours: number;
}

/** Whoever else resumes a run is a person: at the app, on a phone or in Telegram. */
const OWN_ACTORS = ['orchestrator', 'scheduler', 'system'];

/** By the week a run started in, oldest first. A run a person helped only with words in the chat counts as unattended. */
export function autonomyWeeks(db: DatabaseSync, weeks: number, at = Date.now()): AutonomyWeek[] {
  const rows = db.prepare(`
    SELECT date(r.created_at, 'weekday 0', '-6 days') AS week, r.created_at AS started,
      (SELECT MAX(e.created_at) FROM events e WHERE e.type = 'run.completed' AND e.project_id = r.project_id AND json_extract(e.payload, '$.runId') = r.id) AS ended,
      (SELECT COUNT(*) FROM events e WHERE e.type = 'run.blocked' AND e.project_id = r.project_id AND json_extract(e.payload, '$.runId') = r.id) AS blocks,
      EXISTS (SELECT 1 FROM events e WHERE e.type = 'run.resumed' AND e.project_id = r.project_id AND json_extract(e.payload, '$.runId') = r.id
        AND e.actor NOT IN (SELECT value FROM json_each(?))) AS person
    FROM runs r WHERE r.state = 'completed' AND r.created_at >= ? ORDER BY r.created_at
  `).all(JSON.stringify(OWN_ACTORS), new Date(at - weeks * 7 * 86_400_000).toISOString()) as Array<{ week: string; started: string; ended: string | null; blocks: number; person: number }>;
  return [...new Set(rows.map((row) => row.week))].map((week) => {
    const runs = rows.filter((row) => row.week === week);
    const hours = runs.filter((r) => r.ended).map((r) => (Date.parse(r.ended!) - Date.parse(r.started)) / 3_600_000).sort((a, b) => a - b);
    return { week, completed: runs.length, unattended: runs.filter((r) => !r.person).length, blocks: runs.reduce((sum, r) => sum + r.blocks, 0), medianHours: hours[hours.length >> 1] ?? 0 };
  });
}

export function printAutonomy(target: string, weeks = 6): void {
  const db = new DatabaseSync(statSync(target).isDirectory() ? join(target, 'orqestria.db') : target, { readOnly: true });
  try {
    console.log('\n| Week of | Completed runs | Without a person | Blocks | Median hours |\n| --- | --- | --- | --- | --- |');
    for (const w of autonomyWeeks(db, weeks)) console.log(`| ${w.week} | ${w.completed} | ${w.unattended} (${Math.round((100 * w.unattended) / w.completed)}%) | ${w.blocks} | ${w.medianHours.toFixed(1)} |`);
  } finally {
    db.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) printAutonomy(process.argv[2] ?? join(homedir(), '.orqestria'), Number(process.argv[3] ?? 6));
