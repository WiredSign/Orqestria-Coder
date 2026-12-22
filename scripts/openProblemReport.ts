/**
 * Opens problem reports (Report a Problem, packages/mac/src/problemReport.ts) on the developer's Mac,
 * never shipped. The private key lives outside every repository, in
 * ~/.orqestria/problem-report-private.pem (mode 600), with a copy in the password manager.
 *
 *   node scripts/openProblemReport.ts report.json
 *   ssh orqestria 'cd /var/www/orqestria-account && php artisan problem-reports:show <reference>' | node scripts/openProblemReport.ts -
 *
 * The input is what `problem-reports:show` prints, one report or a list of them ({reference, meta,
 * sealed} each), or a bare sealed report. --key <path> takes another key.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { openSealedReport, type SealedReport } from '../packages/mac/src/problemReport.ts';

const args = process.argv.slice(2);
const keyAt = args.indexOf('--key');
const keyPath = keyAt >= 0 ? args[keyAt + 1]! : join(homedir(), '.orqestria', 'problem-report-private.pem');
const input = args.find((arg, i) => arg !== '--key' && args[i - 1] !== '--key') ?? '-';
const raw = readFileSync(input === '-' ? 0 : input, 'utf8');
const key = readFileSync(keyPath, 'utf8');

type Row = { reference?: string; received_at?: string; meta?: unknown; sealed: SealedReport };
const parsed = JSON.parse(raw) as Row | Row[] | SealedReport;
const rows: Row[] = Array.isArray(parsed) ? parsed : 'sealed' in parsed ? [parsed] : [{ sealed: parsed as SealedReport }];

for (const row of rows) {
  if (row.reference) console.log(`===== ${row.reference}${row.received_at ? ` (${row.received_at})` : ''}`); // i18n-ignore: developer tool
  try {
    console.log(openSealedReport(row.sealed, key));
  } catch (error) {
    console.log(`could not open: ${error instanceof Error ? error.message : String(error)}`); // i18n-ignore: developer tool
  }
  console.log('');
}
