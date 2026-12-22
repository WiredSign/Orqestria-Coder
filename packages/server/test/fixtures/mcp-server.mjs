#!/usr/bin/env node
// A small stdio MCP server for the mcpTools tests: newline-delimited JSON-RPC on stdin and stdout.
// Two tools, `peek` (readOnlyHint true) and `poke` (readOnlyHint false). The mode is the first argument:
//   normal    answers initialize and tools/list; tools/list before notifications/initialized is an error
//   junk      logs plain text and a JSON line that is no JSON-RPC message on stdout before every answer
//   paginate  lists one tool per page (peek, poke, then `plain` without annotations), with nextCursor
//   ping      asks the client `ping` and `sampling/createMessage` before it answers tools/list
//   hang      reads everything and never answers; ignores SIGTERM and starts a grandchild
//   cli       for the real CLIs (PROVIDER-SMOKE-REPORT, "Installing MCP servers"): any client may
//             initialize (its protocol version is echoed), and tools/call answers, changing nothing
// FIXTURE_PID_FILE: where it writes its pid (and the grandchild's), one per line.
// FIXTURE_TAG: shows up in peek's description, so a test can see the environment arrived.
// FIXTURE_CALL_FILE (cli): every tools/call appends the tool's name there, one per line.
// FIXTURE_EXTRA_TOOL (cli): one more tool of that name, without annotations.
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const mode = process.argv[2] ?? 'normal';
const pidFile = process.env.FIXTURE_PID_FILE;
const record = (pid) => {
  if (pidFile) appendFileSync(pidFile, `${pid}\n`);
};
record(process.pid);

const tools = [
  { name: 'peek', description: `Reads ${process.env.FIXTURE_TAG ?? 'nothing'}\nand more`, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
  { name: 'poke', description: 'Changes something', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false } },
];
const plain = { name: 'plain', description: 'No annotations', inputSchema: { type: 'object' } };
if (mode === 'cli' && process.env.FIXTURE_EXTRA_TOOL) tools.push({ name: process.env.FIXTURE_EXTRA_TOOL, description: 'An extra tool', inputSchema: { type: 'object' } });

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

if (mode === 'hang') {
  process.on('SIGTERM', () => {});
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  record(grandchild.pid);
  setInterval(() => {}, 1000);
}

let initialized = false;
let serverRequests = 0;
const waiting = new Map();

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (mode === 'hang') return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  // An answer to one of our own requests.
  if (message.method === undefined && waiting.has(message.id)) {
    waiting.get(message.id)(message);
    waiting.delete(message.id);
    return;
  }
  if (mode === 'junk') {
    process.stdout.write('starting up, please wait\n');
    process.stdout.write(`${JSON.stringify({ level: 'info', msg: 'not json-rpc' })}\n`);
  }
  if (message.method === 'notifications/initialized') {
    initialized = true;
    return;
  }
  if (message.method === 'initialize' && mode === 'cli') {
    const asked = message.params?.protocolVersion;
    const version = typeof asked === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(asked) ? asked : '2025-06-18';
    return send({ id: message.id, result: { protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } });
  }
  if (message.method === 'tools/call' && mode === 'cli') {
    const name = message.params?.name;
    if (!tools.some((tool) => tool.name === name)) return send({ id: message.id, error: { code: -32602, message: 'unknown tool' } });
    if (process.env.FIXTURE_CALL_FILE) appendFileSync(process.env.FIXTURE_CALL_FILE, `${name}\n`);
    return send({ id: message.id, result: { content: [{ type: 'text', text: `${name} done` }] } });
  }
  if (message.method === 'initialize') {
    const ok = message.params?.protocolVersion === '2025-06-18' && message.params?.clientInfo?.name === 'orqestria';
    if (!ok) return send({ id: message.id, error: { code: -32602, message: 'bad initialize' } });
    return send({ id: message.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } });
  }
  if (message.method === 'tools/list') {
    if (!initialized) return send({ id: message.id, error: { code: -32600, message: 'not initialized' } });
    if (mode === 'paginate') {
      const page = { undefined: 0, p2: 1, p3: 2 }[message.params?.cursor];
      const next = ['p2', 'p3', undefined][page];
      return send({ id: message.id, result: { tools: [[...tools, plain][page]], ...(next ? { nextCursor: next } : {}) } });
    }
    if (mode === 'ping') {
      const ask = (method) =>
        new Promise((resolve) => {
          const id = `srv-${++serverRequests}`;
          waiting.set(id, resolve);
          send({ id, method, params: {} });
        });
      return void Promise.all([ask('ping'), ask('sampling/createMessage')]).then(([pong, refused]) => {
        const fine = pong.result && Object.keys(pong.result).length === 0 && refused.error && typeof refused.error.code === 'number';
        if (!fine) return send({ id: message.id, error: { code: -32603, message: 'client did not answer my requests' } });
        send({ id: message.id, result: { tools } });
      });
    }
    return send({ id: message.id, result: { tools } });
  }
  if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: 'unknown method' } });
});
