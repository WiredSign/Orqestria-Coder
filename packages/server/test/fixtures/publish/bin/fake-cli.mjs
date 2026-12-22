#!/usr/bin/env node
/**
 * A stand-in for a provider CLI (`vercel`) in tests. It replays recorded output and never touches
 * the network or an account.
 *
 *   FAKE_CLI_SCRIPT  a JSON file: an array of rules. A rule has `argv` (a prefix of the arguments;
 *                    the longest matching prefix wins) and either the response fields or
 *                    `responses` (an array of responses handed out one per call, the last one
 *                    repeating).
 *   FAKE_CLI_CALLS   a file this script appends one JSON line per call to.
 *
 * A response: `stdout` / `stderr` (a file; relative to the script file), `stdoutText` /
 * `stderrText` (inline), `exitCode` (default 0), `stdinTo` (a file the stdin is saved to) and
 * `hang` (print, then stay alive until the process is signalled, its parent is gone, or ten minutes
 * have passed).
 *
 * A call line: `{ argv, pid, rule, n, stdin, env }`. `env` lists the variables the tests care
 * about (the value, or null when it is not set), so a test can see what the child was given.
 */
import { appendFileSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

const WATCHED = [
  'CI',
  'VERCEL_TELEMETRY_DISABLED',
  'VERCEL_TOKEN',
  'VERCEL_ORG_ID',
  'VERCEL_PROJECT_ID',
  'AI_AGENT',
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_AGENT_SDK_VERSION',
  'CURSOR_TRACE_ID',
  'CODEX_SANDBOX',
  'GEMINI_CLI',
  'OPENCODE',
  'REPL_ID',
  'COPILOT_MODEL',
  'ORQESTRIA_TEST_PASSTHROUGH',
];

const argv = process.argv.slice(2);
const scriptFile = process.env.FAKE_CLI_SCRIPT;
const callsFile = process.env.FAKE_CLI_CALLS;
const rules = scriptFile ? JSON.parse(readFileSync(scriptFile, 'utf8')) : [];

const startsWith = (full, prefix) => prefix.every((part, i) => full[i] === part);
let best = -1;
rules.forEach((rule, index) => {
  if (!startsWith(argv, rule.argv)) return;
  if (best === -1 || rule.argv.length > rules[best].argv.length) best = index;
});

const readCalls = () => {
  try {
    return readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return []; // the first call: no file yet
  }
};
const previous = callsFile ? readCalls() : [];
const n = best === -1 ? 0 : previous.filter((call) => call.rule === best).length;
const rule = best === -1 ? null : rules[best];
const response = rule === null ? null : rule.responses ? rule.responses[Math.min(n, rule.responses.length - 1)] : rule;

let stdin = null;
if (response?.stdinTo) {
  try {
    stdin = readFileSync(0, 'utf8');
  } catch {
    stdin = '';
  }
  writeFileSync(response.stdinTo, stdin);
}

if (callsFile) {
  const env = {};
  for (const name of WATCHED) env[name] = process.env[name] ?? null;
  appendFileSync(callsFile, `${JSON.stringify({ argv, pid: process.pid, rule: best === -1 ? null : best, n, stdin, env })}\n`);
}

const base = scriptFile ? dirname(resolve(scriptFile)) : process.cwd();
const fileText = (file) => readFileSync(isAbsolute(file) ? file : resolve(base, file), 'utf8');

if (response === null) {
  writeSync(2, `fake-cli: no rule for: ${argv.join(' ')}\n`);
  process.exit(64);
}
const out = response.stdout ? fileText(response.stdout) : (response.stdoutText ?? '');
const err = response.stderr ? fileText(response.stderr) : (response.stderrText ?? '');
if (out) writeSync(1, out);
if (err) writeSync(2, err);
if (response.hang) {
  // A call that waits (a sign-in waiting for the person) never outlives the test that started it (Ruling 117):
  // it ends once the process that started it is gone (a test run that was killed or interrupted leaves it
  // to launchd/init otherwise), and after ten minutes at most, as a real device code does.
  const parent = process.ppid;
  setInterval(() => {
    try {
      process.kill(parent, 0);
    } catch {
      process.exit(0);
    }
  }, 200);
  setTimeout(() => process.exit(1), 10 * 60_000);
} else {
  process.exit(response.exitCode ?? 0);
}
