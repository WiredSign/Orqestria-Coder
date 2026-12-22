/** Human entry point for the owned local staging laboratory. No deployment transport. */
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { activateCandidate, createStagingSession, currentGeneration, openStagingSession, stageCandidate, stagingLockPath, writeStagingCaddyfile, type StagingCandidate } from './releaseStaging.ts';

const args = process.argv.slice(2);
const locked = args[0] === '--locked';
if (locked) args.shift();
const [command, root, value, expected] = args;
if (command === 'init' && args.length === 1) {
  console.log(JSON.stringify(createStagingSession()));
} else {
  if (!root || !['stage', 'status', 'activate', 'config'].includes(command ?? '')) throw new Error('usage: releaseStagingCli.ts init | stage ROOT FIXTURE | status ROOT | activate ROOT GENERATION EXPECTED_OR_DASH | config ROOT PORT'); // i18n-ignore local diagnostic
  const session = openStagingSession(root);
  if (!locked) {
    if (process.platform !== 'darwin') throw new Error('This local process-recovery laboratory requires the existing macOS lockf utility'); // i18n-ignore local diagnostic
    execFileSync('/usr/bin/lockf', ['-k', '-t', '10', stagingLockPath(session), process.execPath, fileURLToPath(import.meta.url), '--locked', ...args], { stdio: 'inherit' });
  } else {
    if (command === 'status') {
      console.log(JSON.stringify({ root, current: currentGeneration(session) }));
    } else if (command === 'stage') {
      if (!value || !lstatSync(value).isFile() || lstatSync(value).size > 3 * 1024 * 1024) throw new Error('Invalid tiny staging fixture input'); // i18n-ignore local diagnostic
      const input = JSON.parse(readFileSync(value, 'utf8')) as { feeds: StagingCandidate['feeds']; packages: Record<string, string> };
      const packages = Object.fromEntries(Object.entries(input.packages).map(([name, text]) => [name, Buffer.from(text, 'base64')]));
      console.log(JSON.stringify({ generation: stageCandidate(session, { feeds: input.feeds, packages }) }));
    } else if (command === 'config') {
      console.log(JSON.stringify({ path: writeStagingCaddyfile(session, Number(value)) }));
    } else {
      if (!value || !expected) throw new Error('Activation requires a generation and expected current state'); // i18n-ignore local diagnostic
      const pause = process.env.ORQESTRIA_STAGING_PAUSE;
      if (pause && !['before-pointer', 'after-pointer'].includes(pause)) throw new Error('Invalid local fault-injection checkpoint'); // i18n-ignore local diagnostic
      const result = activateCandidate(session, value, expected === '-' ? null : expected, point => {
        if (pause !== point) return;
        writeSync(1, `${JSON.stringify({ checkpoint: point, pid: process.pid })}\n`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      });
      console.log(JSON.stringify({ result, current: currentGeneration(session) }));
    }
  }
}
