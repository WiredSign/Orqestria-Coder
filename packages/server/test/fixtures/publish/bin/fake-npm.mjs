#!/usr/bin/env node
/**
 * A stand-in for `npm` in tests. `npm install --prefix <dir> <package>` makes
 * `<dir>/node_modules/.bin/<bin>` (a link to the fake CLI) and prints what npm prints; nothing is
 * downloaded.
 *
 *   FAKE_CLI_CALLS    the same call file as the fake CLI; this script appends `{ tool: 'npm', argv, pid }`.
 *   FAKE_NPM_BIN      the binary name to make (default `vercel`).
 *   FAKE_NPM_FAIL     when set, print it on stderr and exit 1 without installing anything.
 *   FAKE_NPM_NO_BIN   when set, exit 0 without making the binary (an install that did not work).
 */
import { appendFileSync, mkdirSync, symlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
if (process.env.FAKE_CLI_CALLS) {
  appendFileSync(process.env.FAKE_CLI_CALLS, `${JSON.stringify({ tool: 'npm', argv, pid: process.pid, cwd: process.cwd() })}\n`);
}
if (process.env.FAKE_NPM_FAIL) {
  writeSync(2, `${process.env.FAKE_NPM_FAIL}\n`);
  process.exit(1);
}
const at = argv.indexOf('--prefix');
const prefix = at === -1 ? null : argv[at + 1];
if (!prefix) {
  writeSync(2, 'fake-npm: --prefix is required\n');
  process.exit(2);
}
writeSync(1, 'added 291 packages in 13s\n');
if (!process.env.FAKE_NPM_NO_BIN) {
  const bin = join(prefix, 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  symlinkSync(join(dirname(fileURLToPath(import.meta.url)), 'fake-cli.mjs'), join(bin, process.env.FAKE_NPM_BIN ?? 'vercel'));
}
