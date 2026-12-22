// Stands in for the bundled runtime: answers /api/health on --port, sends one notice over IPC, and
// stops on SIGTERM. Started by runtimeProcess.test.ts with `node fakeRuntime.mjs start --port N`.
import { createServer } from 'node:http';

const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
console.log(`shell=${process.env.ORQESTRIA_SHELL}`);
const server = createServer((req, res) => {
  res.writeHead(req.url === '/api/health' ? 200 : 404, { 'content-type': 'application/json' });
  res.end('{"ok":true}');
});
server.listen(port, '127.0.0.1', () => {
  console.log('listening');
  process.send?.({ type: 'notice', title: 'T', body: 'B' });
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
