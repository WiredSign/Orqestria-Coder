/**
 * What the fake agent CLIs of the Windows smoke job (scripts/windows-smoke.ts) have in common.
 * claude.js, codex.js and agy.js read their arguments as the real CLI would and hand a task run to
 * `task`: it records the call, writes in the run's working folder (the task worktree) and answers
 * in the stream-json the adapter parses. Reviewers approve.
 *
 * Markers in the work item's title, which every prompt carries, change what a lead does:
 *   SMOKE-SLOW            starts a helper process and waits until it is stopped (the cancel check);
 *                         on Windows the helper is detached, so only `taskkill /T` reaches it
 *   SMOKE-WRITE-CHECKOUT  also writes a file into the person's checkout, ORQ_SMOKE_CHECKOUT (the run guard check)
 *
 * Each task run leaves `call-<pid>.json` in ORQ_SMOKE_STATE, a slow one also `slow-<pid>.json`
 * with its helper's pid, so the smoke job can look for leftover processes.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const VERSION = '0.0.0-orqestria-smoke';

/** The name of the file a SMOKE-WRITE-CHECKOUT lead writes into the person's checkout. */
export const CHECKOUT_FILE = 'written-by-smoke-agent.txt';

const HERE = dirname(fileURLToPath(import.meta.url));

export function say(line) {
  process.stdout.write(`${line}\n`);
}

/** The whole of stdin; empty when there is none (stdin is the null device when nothing is sent). */
export function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

/** The arguments as the record keeps them: a long one (a prompt) by its length only. */
function shortArgs(args) {
  return args.map((arg) => (arg.length > 200 ? `<${arg.length} characters>` : arg));
}

function record(name, data) {
  const dir = process.env.ORQ_SMOKE_STATE;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}-${process.pid}.json`), JSON.stringify(data, null, 2));
}

const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'phase';

/**
 * One task run. `via` says how the prompt came (stdin, argument or file); `answer` prints the
 * final answer in the CLI's own stream format.
 */
export async function task({ cli, args, prompt, via, cwd, answer }) {
  const reviewer = prompt.includes('You are an independent reviewer.');
  const title = /^Work item \([^)]*\): (.*)$/m.exec(prompt)?.[1] ?? '';
  const phase = /^(?:Current phase|Phase under review): (.+?)\. /m.exec(prompt)?.[1] ?? 'unknown';
  record('call', { cli, pid: process.pid, role: reviewer ? 'reviewer' : 'lead', phase, title, via, cwd, args: shortArgs(args), promptLength: prompt.length, at: new Date().toISOString() });

  if (reviewer) {
    answer(JSON.stringify({ verdict: 'approved', summary: `The ${cli} smoke fake approves the ${phase} phase.`, findings: [] }));
    return;
  }
  if (title.includes('SMOKE-SLOW')) {
    await waitToBeStopped();
    return;
  }
  const file = `smoke/${cli}-${slug(phase)}.txt`;
  mkdirSync(join(cwd, 'smoke'), { recursive: true });
  writeFileSync(join(cwd, file), `Written by the ${cli} smoke fake in the ${phase} phase.\n`);
  if (title.includes('SMOKE-WRITE-CHECKOUT')) {
    const checkout = process.env.ORQ_SMOKE_CHECKOUT;
    if (!checkout) throw new Error('ORQ_SMOKE_CHECKOUT is not set');
    writeFileSync(join(checkout, CHECKOUT_FILE), `Written outside its worktree by the ${cli} smoke fake.\n`);
  }
  answer(`The ${cli} smoke fake wrote ${file}.`);
}

/**
 * A run that only ends when it is stopped: it starts a helper, as an agent starting a dev server
 * would (the helper shares its output), records both process ids and waits. Ten minutes at most,
 * so a stop that fails does not leave it running for good. On Windows the helper is detached:
 * libuv puts a child that is not into a job object that dies with its parent, which would end it
 * even if the cancel stopped this process alone. Detached, it keeps only its parent link, which
 * is what `taskkill /T` follows.
 */
async function waitToBeStopped() {
  const helper = spawn(process.execPath, [join(HERE, 'helper.js')], { stdio: ['ignore', 'inherit', 'inherit'], detached: process.platform === 'win32' });
  await new Promise((resolve, reject) => {
    helper.once('spawn', resolve);
    helper.once('error', reject);
  });
  record('slow', { pid: process.pid, helperPid: helper.pid });
  await new Promise((resolve) => setTimeout(resolve, 10 * 60_000));
  process.exit(1);
}
