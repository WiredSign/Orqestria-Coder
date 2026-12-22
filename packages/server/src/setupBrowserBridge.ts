import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** Only the interactive sign-in gets this private socket; URLs never go into a persistent log.
 * The runtime forwards them through its existing desktop channel, without enabling WSL interop.
 */
export async function createSignInBrowserHelper(openBrowser: (url: string) => Promise<void>, signal?: AbortSignal): Promise<{ file: string; close: () => void }> {
  const dir = await mkdtemp(join(tmpdir(), 'oq-browser-'));
  const path = join(dir, 'socket');
  const sockets = new Set<Socket>();
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const server = createServer(socket => {
    sockets.add(socket);
    socket.setTimeout(5000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    let input = '';
    let handled = false;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      if (handled) return;
      input += chunk;
      if (Buffer.byteLength(input) > 16_384) { socket.destroy(); return; }
      if (!input.includes('\n')) return;
      handled = true;
      try {
        const raw: unknown = JSON.parse(input);
        if (typeof raw !== 'string' || /[\r\n\0]/.test(raw)) { socket.end('error'); return; }
        const url = new URL(raw);
        if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) { socket.end('error'); return; }
        void openBrowser(url.toString()).then(() => socket.end('ok'), () => socket.end('error'));
      } catch { socket.end('error'); }
    });
  });
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', close);
    for (const socket of sockets) socket.destroy();
    server.close(() => { void rm(dir, { recursive: true, force: true }).catch(() => undefined); });
  };
  try {
    await chmod(dir, 0o700);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => { server.removeListener('error', reject); resolve(); });
    });
    server.on('error', close);
    server.unref();
    // An absolute Node path works even when the login shell has a different PATH.
    const client = `const net = require('node:net');
const socket = net.createConnection(${JSON.stringify(path)});
socket.setTimeout(5000, () => socket.destroy());
let response = '';
socket.on('connect', () => socket.write(JSON.stringify(process.argv[1] || '') + '\\n'));
socket.on('data', chunk => { response += chunk; });
socket.on('error', () => { process.exitCode = 1; });
socket.on('close', () => { if (response !== 'ok') process.exitCode = 1; });`;
    const content = `#!/bin/sh\nexec ${quote(process.execPath)} -e ${quote(client)} "$1"\n`;
    const file = join(dir, 'open-browser');
    await writeFile(file, content, { mode: 0o700 });
    await writeFile(join(dir, 'xdg-open'), content, { mode: 0o700 });
    timer = setTimeout(close, 15 * 60_000);
    timer.unref();
    signal?.addEventListener('abort', close, { once: true });
    if (signal?.aborted) { close(); throw new Error('sign_in_closed'); }
    return { file, close };
  } catch (error) {
    close();
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
