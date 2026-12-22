/**
 * The image tool for Antigravity: a stdio MCP server agy starts, which hands each tool call on to the
 * running Orqestria. agy takes no MCP server per run, only the servers of its own config, and starts
 * each stdio one anew for every invocation with the agy process's environment. So Orqestria adds this
 * bridge to agy once (agy.ts) and gives each run that gets the tool its address and token in that
 * environment (McpService): `ORQESTRIA_IMAGES_URL` and `ORQESTRIA_IMAGES_TOKEN` (tools.ts).
 *
 * - Everything but a tool call it answers itself, the same way in every agy start: `initialize` as the
 *   endpoint does, and `tools/list` with both tools, as the endpoint defines them (tools.ts). agy keeps
 *   what a start lists in one cache for the whole machine (`~/.gemini/antigravity-cli/mcp/<server>/`), and
 *   any agy start rewrites it, the person's own and Orqestria's `agy models` included: a start that listed
 *   nothing would take the definitions from a run that is still working. The endpoint still decides what a
 *   run may do (a run that only reads gets save_image refused), and the prompt names its tools.
 * - With both variables, each `tools/call` is POSTed to the address with the token as its bearer, and its
 *   answer goes to stdout as one line: a JSON answer as it is, an event stream (keep-alive comments, then
 *   one `message` event) as the message it carries. A call that is refused, cut off or cannot reach
 *   Orqestria answers as a tool error the agent can read. There is no time limit of its own: the endpoint's
 *   keep-alives hold a long call open.
 * - Without them (every agy run Orqestria did not start), a call is refused at once and nothing is reached.
 * - stdout carries protocol lines only, and the token goes into nothing but the header. When agy closes
 *   stdin, a call still under way is given up and the process ends.
 *
 * Plain Node, with only tools.ts beside its own modules: agy starts it with Orqestria's node, from this
 * file as it is (no build), for every invocation, so it starts at once. Nothing imports it: agy runs it.
 */
// entry-point: Antigravity starts this file as a stdio MCP server (images/agy.ts registers its path)
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createInterface } from 'node:readline';
import { IMAGES_TOKEN_ENV, IMAGES_URL_ENV, imageToolsFor, initializeResult } from './tools.ts';

/** What the agent reads when it calls the tool in a run Orqestria did not start (model input, in English). */
const NOT_IN_RUN = 'The orqestria_images tool works only inside agent runs Orqestria starts.'; // i18n-ignore: model input
const CUT_OFF = "Orqestria ended the image tool's answer before it was complete; an image it made still appears beside this work."; // i18n-ignore: model input

type Id = string | number | null;
interface Message {
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

/** The calls under way, and whether agy has closed stdin (then nothing more is said). */
interface Session {
  inFlight: Set<ClientRequest>;
  closed: boolean;
}

const idOf = (message: Message): Id => (typeof message.id === 'string' || typeof message.id === 'number' ? message.id : null);

/** Writes one message as one line. */
function write(message: object): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/** A JSON object, or null for anything else. */
function parsed(text: string): object | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/** A tool call's failure, as the agent reads it. */
function callFailure(message: Message, text: string): object {
  return { jsonrpc: '2.0', id: idOf(message), result: { isError: true, content: [{ type: 'text', text }] } };
}

/** The bridge's own answer to a request that is no tool call. */
function answerOf(message: Message): object {
  const id = idOf(message);
  const params = message.params && typeof message.params === 'object' ? message.params as { protocolVersion?: unknown } : {};
  switch (message.method) {
    case 'initialize':
      return { jsonrpc: '2.0', id, result: initializeResult(params.protocolVersion) };
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      // Every tool, whatever the run may do: see the top of this file.
      return { jsonrpc: '2.0', id, result: { tools: imageToolsFor('workspace_write') } };
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(message.method)}` } }; // i18n-ignore: JSON-RPC protocol text
  }
}

/**
 * The messages of an event stream as they come: data lines joined, comments (the keep-alives) and
 * other fields skipped, an event sent at its blank line or at the end of the stream.
 */
function eventStream(onMessage: (data: string) => void): { push(text: string): void; end(): void } {
  let buffer = '';
  let data: string[] = [];
  const dispatch = () => {
    if (data.length) onMessage(data.join('\n'));
    data = [];
  };
  const line = (text: string) => {
    if (text === '') return dispatch();
    if (text.startsWith(':')) return;
    const colon = text.indexOf(':');
    if (colon !== -1 && text.slice(0, colon) === 'data') data.push(text.slice(colon + 1).replace(/^ /, ''));
  };
  return {
    push(text) {
      buffer += text;
      const lines = buffer.split(/\r\n|\r|\n/);
      buffer = lines.pop() ?? '';
      for (const each of lines) line(each);
    },
    end() {
      if (buffer) line(buffer);
      buffer = '';
      dispatch();
    },
  };
}

/** Hands one tool call to the endpoint and writes its answer as one line. */
function forward(url: URL, token: string, raw: string, message: Message, session: Session): void {
  let answered = false;
  const answer = (value: object) => {
    if (answered || session.closed) return;
    answered = true;
    write(value);
  };
  const body = Buffer.from(raw, 'utf8');
  const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
    method: 'POST',
    agent: false,
    headers: {
      Authorization: `Bearer ${token}`, // i18n-ignore: an HTTP header
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Content-Length': body.length,
    },
  }, (res: IncomingMessage) => {
    res.setEncoding('utf8');
    const status = res.statusCode ?? 0;
    res.on('error', () => settle(CUT_OFF));
    if (status === 200 && /\btext\/event-stream\b/i.test(res.headers['content-type'] ?? '')) {
      const stream = eventStream((data) => {
        const value = parsed(data);
        if (value) answer(value);
      });
      res.on('data', (chunk: string) => stream.push(chunk));
      res.on('end', () => {
        stream.end();
        settle(CUT_OFF);
      });
      return;
    }
    let text = '';
    res.on('data', (chunk: string) => (text += chunk));
    res.on('end', () => {
      const value = parsed(text) as { jsonrpc?: unknown; error?: { message?: unknown } } | null;
      // A JSON-RPC answer goes through as it is, whatever its status; anything else is said in words.
      if (value?.jsonrpc === '2.0') answer(value);
      const said = typeof value?.error?.message === 'string' ? value.error.message : '';
      settle(`Orqestria's image tool answered with HTTP ${status}${said ? `: ${said}` : ''}.`); // i18n-ignore: model input
    });
  });
  /** The end of the exchange, however it came: a call that got no answer by then gets this failure. */
  function settle(text: string): void {
    session.inFlight.delete(request);
    answer(callFailure(message, text));
  }
  session.inFlight.add(request);
  // Only the code: a message can say more than the agent needs.
  request.on('error', (error: NodeJS.ErrnoException) => settle(`Orqestria's image tool could not be reached (${error.code ?? 'no answer'}).`)); // i18n-ignore: model input
  request.end(body);
}

/** Answers what comes on stdin until agy closes it. */
function main(): void {
  const address = process.env[IMAGES_URL_ENV] ?? '';
  const token = process.env[IMAGES_TOKEN_ENV] ?? '';
  let url: URL | null = null;
  try {
    url = address && token ? new URL(address) : null;
  } catch {
    url = null;
  }
  const session: Session = { inFlight: new Set(), closed: false };
  // agy stopped reading: nothing more can be said.
  process.stdout.on('error', () => process.exit(0));
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', (raw) => {
    if (session.closed || !raw.trim()) return;
    const value = parsed(raw);
    if (!value) return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); // i18n-ignore: JSON-RPC protocol text
    // A batch: no MCP client sends one any more, and the endpoint takes none.
    if (Array.isArray(value)) return write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }); // i18n-ignore: JSON-RPC protocol text
    const message = value as Message;
    // A notification, or an answer to a request this server never sent: nothing to say.
    if (typeof message.method !== 'string' || message.id === undefined) return;
    if (message.method !== 'tools/call') return write(answerOf(message));
    if (url) return forward(url, token, raw, message, session);
    write(callFailure(message, NOT_IN_RUN));
  });
  lines.on('close', () => {
    session.closed = true;
    for (const request of session.inFlight) request.destroy();
    session.inFlight.clear();
  });
}

main();
