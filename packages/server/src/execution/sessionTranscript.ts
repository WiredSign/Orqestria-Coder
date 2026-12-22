/**
 * What an interrupted CLI execution did, read from the CLI's own session file (Claude Code, Codex, Antigravity). A restart kills the
 * runtime before it stores the CLI's output, so the execution's log is empty and the project lead cannot show that
 * nothing happened outside this machine. The CLI writes every tool call to its session file as it goes: this lists
 * them (a call that never got a result is marked, it may have run), in the shape the lead already reads as an
 * execution log (Orchestrator.interruptedLogs). A command is never cut short: an outside operation at the end of a
 * long line would hide, so a call too long to keep whole makes the log not whole, which proves nothing.
 */
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** The session file starts this soon after the execution row: the CLI's own start-up. */
const START_WINDOW_MS = 120_000;
/** The longest call kept whole: a script written inline is a command too. */
const CALL_MAX = 8000;
/**
 * The longest log kept. A long run makes many calls; one longer than this is not whole. It is larger than the
 * streamed output's tail (LOG_TAIL): this is a list of calls the lead reads to the end, not output.
 */
export const SESSION_LOG_MAX = 256 * 1024;

export interface SessionLog {
  text: string;
  whole: boolean;
  /** The CLI session the execution ran in, for a CLI that can go on in a session (`--resume`, `exec resume`); absent otherwise. */
  sessionId?: string;
  /** The calls that never got a result, as the log lists them: the agent that goes on checks them before repeating one. */
  open: string[];
  /**
   * A call without a result names a tool server (`mcp__<server>__<tool>`, in the call or in the script it runs), or is too
   * long to read whole: what it did outside this machine is unknown, and only its own answer would have said.
   */
  serverCallOpen: boolean;
  /** The plan list the CLI kept last (Claude Code TodoWrite, Codex update_plan), for the engine that goes on after it. */
  plan?: PlanStep[];
}
export interface PlanStep { step: string; status: string }
/** `tool`: the CLI's own name of the tool called, where its session file names it (Claude Code), for the host's declared reads. */
interface Call { id: string; line: string; long: boolean; tool?: string }
type Entry = Record<string, unknown>;

/** The folder name Claude Code gives a working directory: every character outside letters and digits becomes "-". */
export const claudeProjectFolder = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-');

export function claudeHome(): string {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
}

export function codexHome(): string {
  return process.env.CODEX_HOME || join(homedir(), '.codex');
}

function call(id: unknown, text: string, tool?: string): Call {
  const flat = text.replace(/\s+/g, ' ').trim();
  return { id: String(id ?? ''), line: flat.length > CALL_MAX ? `${flat.slice(0, CALL_MAX)}…` : flat, long: flat.length > CALL_MAX, ...(tool ? { tool } : {}) };
}

/** A patch's text as the files it touches. The text only says what to write; the files are where it goes. */
function patchFiles(patch: string): string {
  // keyword-ok: the apply_patch format's own header lines, machine text
  const files = [...patch.matchAll(/^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/gm)].map((m) => `${m[1]} ${m[2]!.trim()}`);
  return `<patch: ${files.join('; ') || 'no file'}>`;
}

/**
 * A Codex call with its patch texts replaced by the files they touch: the apply_patch tool itself, or its calls inside an
 * exec script. A string literal runs nothing, every other part of the script stays as written.
 */
function withoutPatchText(name: unknown, input: string): string {
  if (name === 'apply_patch') return patchFiles(input);
  return input.replace(/tools\.apply_patch\(\s*("(?:[^"\\]|\\.)*")\s*\)/g, (whole, literal: string) => {
    try { return `tools.apply_patch(${patchFiles(JSON.parse(literal) as string)})`; } catch { return whole; }
  });
}

function describeInput(name: string, input: unknown): string {
  const fields = input && typeof input === 'object' ? input as Record<string, unknown> : {};
  const main = fields.command ?? fields.file_path ?? fields.path ?? fields.url ?? fields.pattern ?? fields.description ?? fields.prompt;
  return typeof main === 'string' ? `${name}: ${main}` : `${name}: ${JSON.stringify(input ?? {})}`;
}

function readEntries(file: string): Entry[] {
  const entries: Entry[] = [];
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { entries.push(JSON.parse(line) as Entry); } catch { /* a half-written last line */ }
    }
  } catch { /* unreadable: no entries */ }
  return entries;
}

/**
 * A session file last written before the execution started (with slack for the two clocks) cannot be the one it ran in:
 * the CLI writes its own session file as it runs. Its folder can hold gigabytes of older sessions, and reading each one
 * whole would hold the runtime busy. The session it resumed is read regardless.
 */
const WRITTEN_SLACK_MS = 5 * 60_000;
const writtenSince = (file: string, startedAt: string): boolean => {
  try { return statSync(file).mtimeMs >= Date.parse(startedAt) - WRITTEN_SLACK_MS; } catch { return false; }
};

/** A file's first line, read alone: a Codex rollout's first line is its session_meta. Null when it cannot be read. */
function firstLine(file: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const chunks: Buffer[] = [];
    const chunk = Buffer.alloc(64 * 1024);
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (!read) break;
      const end = chunk.subarray(0, read).indexOf(10);
      chunks.push(Buffer.from(chunk.subarray(0, end < 0 ? read : end)));
      if (end >= 0) break;
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch { return null; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ } }
}

/** Whether a rollout's first line says it ran in another folder; anything else (unreadable, no session_meta first) is read whole. */
function codexElsewhere(file: string, cwd: string): boolean {
  const line = firstLine(file);
  if (!line?.trim()) return false;
  try {
    const entry = JSON.parse(line) as Entry;
    return entry.type === 'session_meta' && (entry.payload as { cwd?: unknown } | undefined)?.cwd !== cwd;
  } catch { return false; }
}

const openedWithin = (entries: Entry[], startedAt: string): boolean => {
  const started = Date.parse(startedAt);
  const opened = Date.parse(String(entries.find((entry) => typeof entry.timestamp === 'string')?.timestamp ?? ''));
  return Number.isFinite(opened) && opened >= started - 5_000 && opened <= started + START_WINDOW_MS;
};

/** A plan list as the CLI's own tool wrote it: entries with a step text and a status; anything else is no plan. */
function planOf(items: unknown, text: 'content' | 'step'): PlanStep[] | undefined {
  if (!Array.isArray(items)) return undefined;
  const plan = items.flatMap((item) => {
    const fields = item && typeof item === 'object' ? item as Record<string, unknown> : {};
    return typeof fields[text] === 'string' ? [{ step: fields[text] as string, status: typeof fields.status === 'string' ? fields.status : '' }] : [];
  });
  return plan.length ? plan : undefined;
}

function render(label: string, calls: Call[], answered: Set<string>, sessionId?: string | null, plan?: PlanStep[], hostReads: readonly string[] = []): SessionLog {
  const lines = calls.map((c) => (answered.has(c.id) ? c.line : `${c.line}  [no result recorded: it may have run]`));
  const text = [`Tool calls of the ${label} session, from its own session file (${calls.length}):`, ...lines].join('\n');
  const whole = text.length < SESSION_LOG_MAX && !calls.some((c) => c.long);
  const open = calls.filter((c) => !answered.has(c.id));
  // keyword-ok: the CLIs' own name for a tool-server call inside a call's text, machine text; a match only adds caution
  // A call whose own name is one of the host's declared reads that reached this run's dispatch (hostReads) changed nothing.
  const serverCallOpen = open.some((c) => c.long || (/mcp__/.test(c.line) && !(c.tool && hostReads.includes(c.tool))));
  return { text: text.length < SESSION_LOG_MAX ? text : text.slice(0, SESSION_LOG_MAX), whole, open: open.map((c) => c.line), serverCallOpen, ...(sessionId ? { sessionId } : {}), ...(plan ? { plan } : {}) };
}

/**
 * The tool calls of the Claude Code session this execution ran in `cwd`, or null when none can be told apart: no session
 * file, several that fit, or a file that began long before the execution unless it is the session it resumed, whose
 * entries since the start are this run's (pickSession).
 */
/**
 * `hostReads`: the native names of the tools the host declared reads (an Orqestria server's readOnlyEffect) that reached this
 * execution's dispatch (ExecutionRequest.onDispatch). An open call to one of them is no outside effect.
 */
export function claudeSessionLog(input: { cwd: string; startedAt: string; sessionId?: string | null; claudeHome?: string; hostReads?: readonly string[] }): SessionLog | null {
  const folder = join(input.claudeHome ?? claudeHome(), 'projects', claudeProjectFolder(input.cwd));
  let names: string[];
  try { names = readdirSync(folder).filter((name) => name.endsWith('.jsonl')); } catch { return null; }
  const resumedName = input.sessionId ? `${input.sessionId}.jsonl` : null;
  const fits = names.filter((name) => name !== resumedName && writtenSince(join(folder, name), input.startedAt)).map((name) => ({ name, entries: readEntries(join(folder, name)) })).filter((fit) => openedWithin(fit.entries, input.startedAt));
  const resumed = resumedName && names.includes(resumedName) ? since(readEntries(join(folder, resumedName)), input.startedAt) : [];
  const own = pickSession(fits.map((fit) => fit.entries), resumed);
  if (!own) return null;
  // A Claude Code session is named by its file.
  const sessionId = own === resumed ? input.sessionId : fits[0]!.name.slice(0, -'.jsonl'.length);
  const calls: Call[] = [];
  const answered = new Set<string>();
  let plan: PlanStep[] | undefined;
  for (const entry of own) {
    const message = entry.message as { content?: unknown } | undefined;
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content as Entry[]) {
      // keyword-ok: Claude Code's own plan tool name, machine text
      if (block.type === 'tool_use' && block.name === 'TodoWrite') plan = planOf((block.input as { todos?: unknown } | undefined)?.todos, 'content') ?? plan;
      if (block.type === 'tool_use' && typeof block.name === 'string') calls.push(call(block.id, describeInput(block.name, block.input), block.name));
      else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') answered.add(block.tool_use_id);
    }
  }
  return render('Claude Code', calls, answered, sessionId, plan, input.hostReads);
}

/** The folders Codex keeps rollouts in for the execution's day and its neighbours (the file's day is the local one). */
function codexDays(startedAt: string): string[] {
  const at = Date.parse(startedAt);
  return [-1, 0, 1].map((day) => {
    const d = new Date(at + day * 86_400_000);
    return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
  });
}

/** The days back a resumed Codex session's rollout is looked for: it stays in the folder of the day it began. */
const RESUME_DAYS = 30;

/** The rollout of Codex session `sessionId`, in the folder of the day it began, at most RESUME_DAYS before `startedAt`. */
function codexRollout(root: string, sessionId: string, startedAt: string): string | null {
  const at = Date.parse(startedAt);
  for (let back = -1; back <= RESUME_DAYS; back++) {
    const d = new Date(at - back * 86_400_000);
    const day = join(root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    let names: string[];
    try { names = readdirSync(day); } catch { continue; }
    const name = names.find((n) => n.startsWith('rollout-') && n.endsWith(`-${sessionId}.jsonl`));
    if (name) return join(day, name);
  }
  return null;
}

/**
 * The tool calls of this execution's Codex rollout (~/.codex/sessions/YYYY/MM/DD), or null when none can be told apart.
 * A fresh run's rollout is the one that began with it in `cwd`. A resumed one (`exec resume <sessionId>`) appends to the
 * session's earlier rollout: only what it wrote after the execution started is this run's, and a fresh rollout beside it
 * (a cold fallback) or nothing after the start leaves it unknown.
 */
export function codexSessionLog(input: { cwd: string; startedAt: string; sessionId?: string | null; codexHome?: string }): SessionLog | null {
  const root = join(input.codexHome ?? codexHome(), 'sessions');
  const fits: Entry[][] = [];
  for (const day of new Set(codexDays(input.startedAt))) {
    let names: string[];
    try { names = readdirSync(join(root, day)).filter((name) => name.startsWith('rollout-') && name.endsWith('.jsonl')); } catch { continue; }
    for (const name of names) {
      if (input.sessionId && name.endsWith(`-${input.sessionId}.jsonl`)) continue;
      const file = join(root, day, name);
      if (!writtenSince(file, input.startedAt) || codexElsewhere(file, input.cwd)) continue;
      const entries = readEntries(file);
      const meta = entries.find((entry) => entry.type === 'session_meta')?.payload as { cwd?: unknown } | undefined;
      if (meta?.cwd === input.cwd && openedWithin(entries, input.startedAt)) fits.push(entries);
    }
  }
  const file = input.sessionId ? codexRollout(root, input.sessionId, input.startedAt) : null;
  const entries = file ? readEntries(file) : [];
  const meta = entries.find((entry) => entry.type === 'session_meta')?.payload as { cwd?: unknown } | undefined;
  const resumed = meta?.cwd === input.cwd ? since(entries, input.startedAt) : [];
  const own = pickSession(fits, resumed);
  if (!own) return null;
  const began = own.find((entry) => entry.type === 'session_meta')?.payload as { id?: unknown } | undefined;
  return codexCalls(own, own === resumed ? input.sessionId : typeof began?.id === 'string' ? began.id : null);
}

/** A resumed session's entries written after the execution started, a second of slack for the two clocks. */
const since = (entries: Entry[], startedAt: string): Entry[] => {
  const from = Date.parse(startedAt) - 1000;
  return entries.filter((entry) => Date.parse(String(entry.timestamp ?? '')) >= from);
};

/** This execution's entries: the one fresh session that began with it, or what the resumed one wrote since; both, or neither, is unknown. */
const pickSession = (fresh: Entry[][], resumed: Entry[]): Entry[] | null =>
  fresh.length === 1 && !resumed.length ? fresh[0]! : !fresh.length && resumed.length ? resumed : null;

function codexCalls(entries: Entry[], sessionId?: string | null): SessionLog {
  const calls: Call[] = [];
  const answered = new Set<string>();
  let plan: PlanStep[] | undefined;
  for (const entry of entries) {
    const payload = entry.payload as Entry | undefined;
    if (entry.type !== 'response_item' || !payload) continue;
    const type = String(payload.type ?? '');
    // keyword-ok: Codex's own plan tool name, machine text
    if (payload.name === 'update_plan' && typeof payload.arguments === 'string') {
      try { plan = planOf((JSON.parse(payload.arguments) as { plan?: unknown }).plan, 'step') ?? plan; } catch { /* a half-written call: no plan */ }
    }
    // Every kind of call counts (shell, function, custom tool, search): one left out could be the outside operation.
    if (type.endsWith('_call')) {
      const { type: _type, id: _id, call_id: _callId, status: _status, internal_chat_message_metadata_passthrough: _meta, ...rest } = payload;
      const what = payload.input ?? payload.arguments ?? JSON.stringify(rest);
      calls.push(call(payload.call_id ?? payload.id, `${type}${typeof payload.name === 'string' ? ` ${payload.name}` : ''}: ${typeof what === 'string' ? withoutPatchText(payload.name, what) : JSON.stringify(what)}`));
    } else if (type.endsWith('_call_output') && typeof payload.call_id === 'string') answered.add(payload.call_id);
  }
  return render('Codex', calls, answered, sessionId, plan);
}

/** A protobuf message as its fields: the number, and either the varint or the bytes. Null for bytes that are not a message. */
type Field = { n: number; v?: bigint; b?: Buffer };
function protoFields(buf: Buffer): Field[] | null {
  const fields: Field[] = [];
  let i = 0;
  const varint = (): bigint => {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      if (i >= buf.length || shift > 63n) throw new Error('truncated');
      const byte = buf[i++]!;
      value |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return value;
    }
  };
  try {
    while (i < buf.length) {
      const key = varint();
      const n = Number(key >> 3n);
      const wire = Number(key & 7n);
      if (wire === 0) fields.push({ n, v: varint() });
      else if (wire === 2) {
        const length = Number(varint());
        if (i + length > buf.length) return null;
        fields.push({ n, b: buf.subarray(i, i + length) });
        i += length;
      } else if (wire === 1) i += 8;
      else if (wire === 5) i += 4;
      else return null;
    }
  } catch { return null; }
  return i === buf.length ? fields : null;
}

/** Every text value in a message, nested messages included. */
function protoStrings(buf: Buffer, depth = 0, out: string[] = []): string[] {
  for (const field of protoFields(buf) ?? []) {
    if (!field.b) continue;
    const nested = depth < 8 && field.b.length > 1 ? protoFields(field.b) : null;
    if (nested?.length && nested.every((f) => f.n > 0 && f.n < 200)) protoStrings(field.b, depth + 1, out);
    else out.push(field.b.toString('utf8'));
  }
  return out;
}

const seconds = (stamp: Buffer | undefined): number | null => {
  const value = stamp ? protoFields(stamp)?.find((f) => f.n === 1 && f.v !== undefined)?.v : undefined;
  return value === undefined ? null : Number(value);
};

/** An Antigravity step that ended normally; another status may be a call that never finished. */
const STEP_DONE = 3;

/**
 * Where Antigravity keeps its conversations: the user's own home, and the temporary homes an isolated run gets
 * (<data folder>/provider-auth/orqestria-antigravity-auth-*), which an interrupted run leaves behind.
 */
export function antigravityRoots(dataHome: string): string[] {
  const homes = [process.env.HOME || homedir()];
  const folder = join(dataHome, 'provider-auth');
  try {
    for (const name of readdirSync(folder)) if (name.startsWith('orqestria-antigravity-auth-')) homes.push(join(folder, name));
  } catch { /* no isolated runs */ }
  // The desktop and current CLI use different native stores. Retain the former
  // layout as well: old interrupted conversations remain valid recovery evidence.
  return homes.flatMap(home => ['antigravity', 'antigravity-cli'].map(store => join(home, '.gemini', store)));
}

/**
 * The tool calls of the one Antigravity conversation this execution started in `cwd` (conversations/*.db: protobuf
 * steps in SQLite), or null when none can be told apart. A step that did not end normally is marked as one that may have
 * run. A step that cannot be read makes the log not whole.
 */
export function antigravitySessionLog(input: { cwd: string; startedAt: string; roots?: string[] }): SessionLog | null {
  const started = Date.parse(input.startedAt);
  const fits: Array<{ calls: Call[]; answered: Set<string>; readable: boolean }> = [];
  for (const root of input.roots ?? antigravityRoots('')) {
    let names: string[];
    try { names = readdirSync(join(root, 'conversations')).filter((name) => name.endsWith('.db')); } catch { continue; }
    for (const name of names) {
      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(join(root, 'conversations', name), { readOnly: true });
        const workspace = db.prepare('SELECT data FROM trajectory_metadata_blob').all()
          .flatMap((row) => protoStrings(Buffer.from(row.data as Uint8Array))).filter((value) => value.startsWith('file://'));
        if (!workspace.some((uri) => { try { return decodeURIComponent(uri.slice('file://'.length)) === input.cwd; } catch { return false; } })) continue;
        const steps = db.prepare('SELECT status, metadata FROM steps ORDER BY idx').all() as Array<{ status: number; metadata: Uint8Array | null }>;
        const calls: Call[] = [];
        const answered = new Set<string>();
        let opened: number | null = null;
        let readable = true;
        for (const step of steps) {
          const fields = step.metadata ? protoFields(Buffer.from(step.metadata)) : null;
          if (!fields) { readable = false; continue; }
          const stamp = seconds(fields.find((f) => f.n === 1)?.b);
          if (stamp !== null && (opened === null || stamp < opened)) opened = stamp;
          const tool = fields.find((f) => f.n === 4)?.b;
          const parts = tool ? protoFields(tool) : null;
          if (!parts) continue;
          const text = (n: number): string => parts.find((f) => f.n === n)?.b?.toString('utf8') ?? '';
          const id = text(1) || `step-${calls.length}`;
          calls.push(call(id, `${text(2)}: ${text(3)}`));
          if (step.status === STEP_DONE) answered.add(id);
        }
        if (opened !== null && opened * 1000 >= started - 5_000 && opened * 1000 <= started + START_WINDOW_MS) fits.push({ calls, answered, readable });
      } catch { /* an unreadable conversation cannot be told apart */ } finally { try { db?.close(); } catch { /* closed */ } }
    }
  }
  if (fits.length !== 1) return null;
  const { calls, answered, readable } = fits[0]!;
  const log = render('Antigravity', calls, answered);
  return { ...log, whole: log.whole && readable };
}
