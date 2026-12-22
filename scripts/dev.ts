/**
 * `npm run dev`: the runtime and the UI's Vite dev server together, for working on Orqestria.
 *
 * The runtime gets its own data folder and port, so it never touches the installed app's data
 * (~/.codersai) or its port (4317). Vite serves the UI with hot reload on 5178 and forwards /api
 * to this runtime. Ctrl+C stops both; when one stops, the other is stopped too.
 *
 *   ORQESTRIA_DEV_HOME  data folder (default ~/.orqestria-dev)
 *   ORQESTRIA_DEV_PORT  runtime port (default 4320)
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const home = process.env.ORQESTRIA_DEV_HOME ?? join(homedir(), '.orqestria-dev');
const port = process.env.ORQESTRIA_DEV_PORT ?? '4320';
const env = { ...process.env, ORQESTRIA_HOME: home, ORQESTRIA_PORT: port };
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

console.log(`runtime: http://127.0.0.1:${port}  (data: ${home})`);
console.log('UI with hot reload: http://localhost:5178/app/');

const children: ChildProcess[] = [
  spawn(npm, ['start'], { cwd: ROOT, env, stdio: 'inherit' }),
  spawn(npm, ['run', 'dev:ui'], { cwd: ROOT, env, stdio: 'inherit' }),
];

let stopping = false;
function stopAll(code: number): void {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill('SIGTERM');
  process.exitCode = code;
}

for (const child of children) child.on('exit', (code) => stopAll(code ?? 0));
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => stopAll(0));
