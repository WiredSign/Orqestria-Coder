import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOG_TAIL } from '../src/execution/backend.ts';
import { DatabaseSync } from 'node:sqlite';
// Every whole-file read the reader makes, to show which session files it never reads whole.
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});
import { SESSION_LOG_MAX, antigravityRoots, antigravitySessionLog, claudeSessionLog, codexSessionLog } from '../src/execution/sessionTranscript.ts';

const cwd = '/Users/x/.orqestria/worktrees/p1/w1';
const started = '2026-11-19T04:33:44.734Z';
const dirs: string[] = [];
/** Sets a file's last write before the execution started: written by an earlier run. */
const writtenBefore = (file: string, iso = '2026-11-19T03:00:00.000Z') => { const at = new Date(iso); utimesSync(file, at, at); };
const readWhole = (file: string) => vi.mocked(readFileSync).mock.calls.some(([path]) => path === file);
afterEach(() => { vi.unstubAllEnvs(); const finished = dirs.splice(0); if (process.env.ORQESTRIA_KEEP_TEST_FIXTURES !== '1') for (const d of finished) rmSync(d, { recursive: true, force: true }); });

function home(files: Record<string, unknown[]>): string {
  const root = mkdtempSync(join(tmpdir(), 'claude-home-'));
  dirs.push(root);
  const folder = join(root, 'projects', '-Users-x--orqestria-worktrees-p1-w1');
  mkdirSync(folder, { recursive: true });
  for (const [name, lines] of Object.entries(files)) writeFileSync(join(folder, `${name}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n'));
  return root;
}
const first = (at: string) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: at, content: '/goal go' });
const use = (id: string, name: string, input: Record<string, unknown>) => ({ type: 'assistant', timestamp: '2026-11-19T04:40:00.000Z', message: { content: [{ type: 'tool_use', id, name, input }] } });
const done = (id: string) => ({ type: 'user', timestamp: '2026-11-19T04:40:01.000Z', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });


function codexHomeFor(lines: unknown[], day = '2026/11/19'): string {
  const root = mkdtempSync(join(tmpdir(), 'codex-home-'));
  dirs.push(root);
  const folder = join(root, 'sessions', day);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'rollout-2026-11-19T05-33-45-plan.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'));
  return root;
}
const codexMeta = (at: string) => ({ timestamp: at, type: 'session_meta', payload: { cwd, timestamp: at } });
const codexFn = (id: string, name: string, args: string) => ({ timestamp: '2026-11-19T04:40:00.000Z', type: 'response_item', payload: { type: 'function_call', call_id: id, name, arguments: args } });

describe('the log of an interrupted Claude Code run, read from the CLI\'s own session file', () => {
  it('lists every tool call and marks the one that never got a result', () => {
    const claudeHome = home({ s1: [first('2026-11-19T04:33:46.000Z'), use('a', 'Bash', { command: 'npm install\n&& npm test' }), done('a'), use('b', 'mcp__site__deploy', { name: 'x' })] });
    const log = claudeSessionLog({ claudeHome, cwd, startedAt: started });
    expect(log).toMatchObject({ whole: true });
    expect(log!.text).toContain('Bash: npm install && npm test');
    expect(log!.text).toContain('mcp__site__deploy');
    expect(log!.text).toMatch(/mcp__site__deploy.*no result/);
    expect(log!.text).not.toMatch(/Bash:.*no result/);
  });

  it('counts an open call to a tool the host declared a read as no outside effect, and every other tool-server call as one', () => {
    const open = (name: string, input: Record<string, unknown> = { id: 'x' }) => home({ s1: [first('2026-11-19T04:33:46.000Z'), use('a', name, input)] });
    const reads = ['mcp__orqestria-roadmap__read_roadmap'];
    expect(claudeSessionLog({ claudeHome: open('mcp__orqestria-roadmap__read_roadmap'), cwd, startedAt: started, hostReads: reads })!.serverCallOpen).toBe(false);
    expect(claudeSessionLog({ claudeHome: open('mcp__orqestria-roadmap__read_roadmap'), cwd, startedAt: started })!.serverCallOpen).toBe(true);
    expect(claudeSessionLog({ claudeHome: open('mcp__orqestria-roadmap__save_check'), cwd, startedAt: started, hostReads: reads })!.serverCallOpen).toBe(true);
    // A shell call that runs a tool-server call in its script is not the declared read, whatever it names.
    expect(claudeSessionLog({ claudeHome: open('Bash', { command: 'run mcp__orqestria-roadmap__read_roadmap' }), cwd, startedAt: started, hostReads: reads })!.serverCallOpen).toBe(true);
  });

  it('is not whole when the session did not start with this execution or several sessions fit', () => {
    expect(claudeSessionLog({ claudeHome: home({ s1: [first('2026-11-19T03:00:00.000Z')] }), cwd, startedAt: started })).toBeNull();
    expect(claudeSessionLog({ claudeHome: home({ s1: [first('2026-11-19T04:33:46.000Z')], s2: [first('2026-11-19T04:33:47.000Z')] }), cwd, startedAt: started })).toBeNull();
  });

  it('is not whole when the calls do not fit the kept log', () => {
    const calls = Array.from({ length: 1000 }, (_, i) => use(`c${i}`, 'Bash', { command: `echo ${'x'.repeat(300)} ${i}` }));
    const log = claudeSessionLog({ claudeHome: home({ s1: [first('2026-11-19T04:33:46.000Z'), ...calls] }), cwd, startedAt: started });
    expect(log!.whole).toBe(false);
    expect(log!.text.length).toBeLessThanOrEqual(SESSION_LOG_MAX);
  });

  it('reads the session it resumed, only what it wrote after the start, and nothing when a fresh one began beside it', () => {
    const old = { ...use('o', 'Bash', { command: 'git push earlier' }), timestamp: '2026-11-19T03:10:00.000Z' };
    const resumed = [first('2026-11-19T03:00:00.000Z'), old, use('a', 'Bash', { command: 'npm test' }), done('a')];
    const log = claudeSessionLog({ claudeHome: home({ s9: resumed }), cwd, startedAt: started, sessionId: 's9' });
    expect(log!.text).toContain('npm test');
    expect(log!.text).not.toContain('git push earlier');
    expect(claudeSessionLog({ claudeHome: home({ s9: resumed, fresh: [first('2026-11-19T04:33:46.000Z')] }), cwd, startedAt: started, sessionId: 's9' })).toBeNull();
  });

  it('skips a session file last written before the execution started, but reads the session it resumed however old', () => {
    const claudeHome = home({ s1: [first('2026-11-19T04:33:46.000Z'), use('a', 'Bash', { command: 'npm test' }), done('a')] });
    const folder = join(claudeHome, 'projects', '-Users-x--orqestria-worktrees-p1-w1');
    writtenBefore(join(folder, 's1.jsonl'));
    vi.mocked(readFileSync).mockClear();
    expect(claudeSessionLog({ claudeHome, cwd, startedAt: started })).toBeNull();
    expect(readWhole(join(folder, 's1.jsonl'))).toBe(false);
    const resumed = home({ s9: [first('2026-11-19T03:00:00.000Z'), use('a', 'Bash', { command: 'npm test' }), done('a')] });
    writtenBefore(join(resumed, 'projects', '-Users-x--orqestria-worktrees-p1-w1', 's9.jsonl'));
    expect(claudeSessionLog({ claudeHome: resumed, cwd, startedAt: '2026-11-19T02:00:00.000Z', sessionId: 's9' })!.text).toContain('npm test');
  });

  it('finds nothing without a session folder', () => {
    expect(claudeSessionLog({ claudeHome: mkdtempSync(join(tmpdir(), 'claude-empty-')), cwd, startedAt: started })).toBeNull();
  });
});

describe('the plan list a CLI kept, for the engine that goes on after it', () => {
  it('reads the latest Claude Code TodoWrite list with each step\'s status', () => {
    const claudeHome = home({ s1: [first('2026-11-19T04:33:46.000Z'),
      use('t1', 'TodoWrite', { todos: [{ content: 'Read the importer', status: 'in_progress' }] }), done('t1'),
      use('t2', 'TodoWrite', { todos: [{ content: 'Read the importer', status: 'completed' }, { content: 'Write the failing test', status: 'in_progress' }, { content: 'Fix the rounding', status: 'pending' }] }), done('t2')] });
    expect(claudeSessionLog({ claudeHome, cwd, startedAt: started })!.plan).toEqual([
      { step: 'Read the importer', status: 'completed' }, { step: 'Write the failing test', status: 'in_progress' }, { step: 'Fix the rounding', status: 'pending' },
    ]);
  });

  it('reads the latest Codex update_plan list', () => {
    const codex = codexHomeFor([codexMeta('2026-11-19T04:33:46.000Z'), codexFn('p', 'update_plan', JSON.stringify({ plan: [{ step: 'Map the ledger', status: 'completed' }, { step: 'Patch the export', status: 'in_progress' }] }))]);
    expect(codexSessionLog({ codexHome: codex, cwd, startedAt: started })!.plan).toEqual([{ step: 'Map the ledger', status: 'completed' }, { step: 'Patch the export', status: 'in_progress' }]);
  });

  it('has no plan when the CLI kept none', () => {
    expect(claudeSessionLog({ claudeHome: home({ s1: [first('2026-11-19T04:33:46.000Z'), use('a', 'Bash', { command: 'ls' }), done('a')] }), cwd, startedAt: started })!.plan).toBeUndefined();
  });
});

describe('a command is never cut short: a push hidden at the end of a long line would prove nothing', () => {
  it('keeps a long command whole, and is not whole when one is too long to keep', () => {
    const mid = `echo ${'x'.repeat(500)} && git push origin main`;
    const ok = claudeSessionLog({ claudeHome: home({ s1: [first('2026-11-19T04:33:46.000Z'), use('a', 'Bash', { command: mid }), done('a')] }), cwd, startedAt: started });
    expect(ok!.text).toContain('git push origin main');
    expect(ok!.whole).toBe(true);
    const huge = claudeSessionLog({ claudeHome: home({ s1: [first('2026-11-19T04:33:46.000Z'), use('a', 'Bash', { command: `${'y'.repeat(20_000)} && git push` }), done('a')] }), cwd, startedAt: started });
    expect(huge!.whole).toBe(false);
  });
});

describe('the log of an interrupted Codex run, read from its rollout file', () => {
  function codexHome(lines: unknown[], day = '2026/11/19'): string {
    const root = mkdtempSync(join(tmpdir(), 'codex-home-'));
    dirs.push(root);
    const folder = join(root, 'sessions', day);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'rollout-2026-11-19T05-33-45-abc.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'));
    return root;
  }
  const meta = (at: string, where = cwd) => ({ timestamp: at, type: 'session_meta', payload: { cwd: where, timestamp: at } });
  const call = (id: string, name: string, input: string) => ({ timestamp: '2026-11-19T04:40:00.000Z', type: 'response_item', payload: { type: 'custom_tool_call', call_id: id, name, input } });
  const fn = (id: string, name: string, args: string) => ({ timestamp: '2026-11-19T04:40:00.000Z', type: 'response_item', payload: { type: 'function_call', call_id: id, name, arguments: args } });
  const out = (id: string, type = 'custom_tool_call_output') => ({ timestamp: '2026-11-19T04:40:01.000Z', type: 'response_item', payload: { type, call_id: id, output: 'ok' } });

  it('lists the calls of the rollout that began with this execution in this folder', () => {
    const codex = codexHome([meta('2026-11-19T04:33:46.000Z'), call('a', 'exec', 'text(await tools.exec_command({cmd:"npm test"}))'), out('a'), fn('b', 'shell', '{"command":["git","push"]}')]);
    const log = codexSessionLog({ codexHome: codex, cwd, startedAt: started });
    expect(log).toMatchObject({ whole: true });
    expect(log!.text).toContain('npm test');
    expect(log!.text).toMatch(/git.*push.*no result/);
    expect(log!.text).not.toMatch(/npm test.*no result/);
  });

  it('lists every kind of call, a shell call included', () => {
    const shell = { timestamp: '2026-11-19T04:40:00.000Z', type: 'response_item', payload: { type: 'local_shell_call', call_id: 's', action: { type: 'exec', command: ['git', 'push'] } } };
    const log = codexSessionLog({ codexHome: codexHome([meta('2026-11-19T04:33:46.000Z'), shell]), cwd, startedAt: started });
    expect(log!.text).toMatch(/local_shell_call.*git.*push.*no result/);
  });

  it('names the files a patch edits instead of its text: a patch literal runs nothing, so a long one keeps the log whole', () => {
    const body = Array.from({ length: 300 }, (_, i) => `+line ${i} ${'z'.repeat(40)}`).join('\n');
    const patch = `*** Begin Patch\n*** Update File: /w/docs/a.md\n@@\n${body}\n*** Add File: /w/src/b.ts\n+x\n*** End Patch`;
    const inExec = `text(await tools.apply_patch(${JSON.stringify(patch)})); text(await tools.exec_command({cmd:"git push origin main"}));`;
    const codex = codexHome([meta('2026-11-19T04:33:46.000Z'), call('a', 'exec', inExec), out('a'), call('b', 'apply_patch', patch), out('b')]);
    const log = codexSessionLog({ codexHome: codex, cwd, startedAt: started });
    expect(log!.whole).toBe(true);
    expect(log!.text).toContain('/w/docs/a.md');
    expect(log!.text).toContain('/w/src/b.ts');
    expect(log!.text).toContain('git push origin main');
    expect(log!.text).not.toContain('line 299');
  });

  it('keeps a long run whole beyond the streamed output tail', () => {
    const calls = Array.from({ length: 120 }, (_, i) => [call(`c${i}`, 'exec', `text(await tools.exec_command({cmd:"echo ${'x'.repeat(900)} ${i}"}))`), out(`c${i}`)]).flat();
    const log = codexSessionLog({ codexHome: codexHome([meta('2026-11-19T04:33:46.000Z'), ...calls]), cwd, startedAt: started });
    expect(log!.text.length).toBeGreaterThan(LOG_TAIL);
    expect(log!.whole).toBe(true);
  });

  it('ignores a rollout of another folder or one that began long before', () => {
    expect(codexSessionLog({ codexHome: codexHome([meta('2026-11-19T04:33:46.000Z', '/other')]), cwd, startedAt: started })).toBeNull();
    expect(codexSessionLog({ codexHome: codexHome([meta('2026-11-19T01:00:00.000Z')]), cwd, startedAt: started })).toBeNull();
  });

  it('skips a rollout last written before the execution started, and reads only the first line of one from another folder', () => {
    const root = codexHome([meta('2026-11-19T04:33:46.000Z'), call('a', 'exec', 'text(await tools.exec_command({cmd:"npm test"}))'), out('a')]);
    const day = join(root, 'sessions', '2026', '11', '19');
    const own = join(day, 'rollout-2026-11-19T05-33-45-abc.jsonl');
    const other = join(day, 'rollout-2026-11-19T05-33-46-other.jsonl');
    writeFileSync(other, `${JSON.stringify(meta('2026-11-19T04:33:46.000Z', '/other'))}\n${'x'.repeat(4 * 1024 * 1024)}\n`);
    vi.mocked(readFileSync).mockClear();
    expect(codexSessionLog({ codexHome: root, cwd, startedAt: started })!.text).toContain('npm test');
    expect(readWhole(other)).toBe(false);
    expect(readWhole(own)).toBe(true);
    writtenBefore(own);
    vi.mocked(readFileSync).mockClear();
    expect(codexSessionLog({ codexHome: root, cwd, startedAt: started })).toBeNull();
    expect(readWhole(own)).toBe(false);
  });

  it('reads a rollout whose last line is half written', () => {
    const root = codexHome([meta('2026-11-19T04:33:46.000Z'), call('a', 'exec', 'text(await tools.exec_command({cmd:"npm test"}))'), out('a')]);
    const own = join(root, 'sessions', '2026', '11', '19', 'rollout-2026-11-19T05-33-45-abc.jsonl');
    writeFileSync(own, `${readFileSync(own, 'utf8')}\n{"timestamp":"2026-11-19T04:41:00.000Z","type":"response_it`);
    const log = codexSessionLog({ codexHome: root, cwd, startedAt: started });
    expect(log).toMatchObject({ whole: true });
    expect(log!.text).toContain('npm test');
  });

  it('reads a resumed session by its id, only what it did after this execution started', () => {
    const earlier = (line: Record<string, unknown>) => ({ ...line, timestamp: '2026-11-19T02:00:00.000Z' });
    const lines = [meta('2026-11-19T01:00:00.000Z'), earlier(call('old', 'exec', 'text(await tools.exec_command({cmd:"git push earlier"}))')), earlier(out('old')),
      call('a', 'exec', 'text(await tools.exec_command({cmd:"npm test"}))'), out('a')];
    const root = mkdtempSync(join(tmpdir(), 'codex-home-')); dirs.push(root);
    // A session that began days before, in its own day's folder: Codex appends to it on `exec resume`.
    mkdirSync(join(root, 'sessions', '2026', '11', '16'), { recursive: true });
    writeFileSync(join(root, 'sessions', '2026', '11', '16', 'rollout-2026-11-16T02-00-00-01a1fb5e-5f45.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'));
    // The session it resumed is read whatever its last write says.
    writtenBefore(join(root, 'sessions', '2026', '11', '16', 'rollout-2026-11-16T02-00-00-01a1fb5e-5f45.jsonl'), '2026-11-16T02:00:00.000Z');
    const log = codexSessionLog({ codexHome: root, cwd, startedAt: started, sessionId: '01a1fb5e-5f45' });
    expect(log).toMatchObject({ whole: true });
    expect(log!.text).toContain('npm test');
    expect(log!.text).not.toContain('git push earlier');
    // Nothing after the start, or a fresh session beside it (a cold fallback), cannot be told apart.
    expect(codexSessionLog({ codexHome: root, cwd, startedAt: '2026-11-19T05:00:00.000Z', sessionId: '01a1fb5e-5f45' })).toBeNull();
    expect(codexSessionLog({ codexHome: root, cwd, startedAt: started, sessionId: 'no-such-session' })).toBeNull();
  });
});

describe('the log of an interrupted Antigravity run, read from its conversation file', () => {
  // The conversation is a SQLite file of protobuf steps; these build the few fields the reader needs.
  const varint = (n: number): number[] => { const out: number[] = []; let v = n; while (v > 127) { out.push((v & 127) | 128); v = Math.floor(v / 128); } out.push(v); return out; };
  const text = (field: number, value: string | Buffer): Buffer => { const body = Buffer.from(value); return Buffer.from([...varint(field * 8 + 2), ...varint(body.length), ...body]); };
  const num = (field: number, value: number): Buffer => Buffer.from([...varint(field * 8), ...varint(value)]);
  const time = (seconds: number): Buffer => text(1, Buffer.concat([num(1, seconds), num(2, 5)]));
  const at = (iso: string): number => Math.floor(Date.parse(iso) / 1000);
  const toolStep = (when: string, id: string, name: string, args: string) => Buffer.concat([time(at(when)), text(4, Buffer.concat([text(1, id), text(2, name), text(3, args)]))]);
  const plainStep = (when: string) => time(at(when));

  function conversations(steps: Array<{ meta: Buffer; status?: number }>, workspace = `file://${cwd}`, root = mkdtempSync(join(tmpdir(), 'agy-home-'))): string {
    dirs.push(root);
    mkdirSync(join(root, 'conversations'), { recursive: true });
    const db = new DatabaseSync(join(root, 'conversations', 'c1.db'));
    db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, metadata blob, step_payload blob)');
    db.exec('CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main", data blob, PRIMARY KEY (id))');
    steps.forEach((step, idx) => db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, 132, ?, ?, ?)').run(idx, step.status ?? 3, step.meta, Buffer.alloc(0)));
    db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(text(1, Buffer.concat([text(1, workspace), text(2, workspace)])));
    db.close();
    return root;
  }

  it('lists every tool call and marks the one whose step never finished', () => {
    const root = conversations([
      { meta: plainStep('2026-11-19T04:33:46.000Z') },
      { meta: toolStep('2026-11-19T04:40:00.000Z', 'call_1', 'run_command', '{"CommandLine":"npm test"}') },
      { meta: toolStep('2026-11-19T04:41:00.000Z', 'call_2', 'deploy_site', '{"name":"x"}'), status: 1 },
    ]);
    const log = antigravitySessionLog({ roots: [root], cwd, startedAt: started });
    expect(log).not.toBeNull();
    expect(log!.text).toContain('run_command: {"CommandLine":"npm test"}');
    expect(log!.text).toMatch(/deploy_site.*no result/);
    expect(log!.text).not.toMatch(/run_command.*no result/);
    expect(log!.whole).toBe(true);
  });

  it('finds nothing for another folder, a conversation that began long before, or several that fit', () => {
    const early = [{ meta: plainStep('2026-11-19T03:00:00.000Z') }];
    const fits = [{ meta: plainStep('2026-11-19T04:33:46.000Z') }];
    expect(antigravitySessionLog({ roots: [conversations(fits, 'file:///elsewhere')], cwd, startedAt: started })).toBeNull();
    expect(antigravitySessionLog({ roots: [conversations(early)], cwd, startedAt: started })).toBeNull();
    expect(antigravitySessionLog({ roots: [conversations(fits), conversations(fits)], cwd, startedAt: started })).toBeNull();
  });

  it('is not whole when a call is too long to keep whole, and finds nothing without a conversations folder', () => {
    const long = antigravitySessionLog({ roots: [conversations([{ meta: plainStep('2026-11-19T04:33:46.000Z') }, { meta: toolStep('2026-11-19T04:40:00.000Z', 'call_1', 'run_command', `${'y'.repeat(20_000)} && git push`) }])], cwd, startedAt: started });
    expect(long!.whole).toBe(false);
    expect(antigravitySessionLog({ roots: [mkdtempSync(join(tmpdir(), 'agy-empty-'))], cwd, startedAt: started })).toBeNull();
  });

  it.each(['antigravity', 'antigravity-cli'])('finds %s conversations in owner and isolated homes', layout => {
    const data = mkdtempSync(join(tmpdir(), 'agy-layout-')); dirs.push(data);
    const owner = join(data, 'owner'); vi.stubEnv('HOME', owner);
    const isolated = join(data, 'provider-auth', 'orqestria-antigravity-auth-test');
    const steps = [{ meta: plainStep('2026-11-19T04:33:46.000Z') },
      { meta: toolStep('2026-11-19T04:40:00.000Z', 'read', 'view_file', '{"Path":"ledger.csv"}') }];
    conversations(steps, `file://${cwd}`, join(owner, '.gemini', layout));
    const first = antigravitySessionLog({ roots: antigravityRoots(data), cwd, startedAt: started });
    expect(first).toMatchObject({ whole: true, open: [] });
    expect(first?.text).toContain('ledger.csv');
    conversations(steps, 'file:///other-project', join(isolated, '.gemini', layout));
    expect(antigravitySessionLog({ roots: antigravityRoots(data), cwd: '/other-project', startedAt: started })).toMatchObject({ whole: true });
  });

  it('looks in the real agy home and in the temporary homes an interrupted run left in the data folder', () => {
    const roots = antigravityRoots('/data');
    expect(roots[0]).toMatch(/\.gemini\/antigravity$/);
    // The agy CLI keeps its conversations in .gemini/antigravity-cli, in its temporary home too (trial 4, 2026-12-09).
    expect(roots).toContainEqual(expect.stringMatching(/\.gemini\/antigravity-cli$/));
    const data = mkdtempSync(join(tmpdir(), 'agy-data-'));
    mkdirSync(join(data, 'provider-auth', 'orqestria-antigravity-auth-abc', '.gemini', 'antigravity-cli'), { recursive: true });
    expect(antigravityRoots(data)).toContain(join(data, 'provider-auth', 'orqestria-antigravity-auth-abc', '.gemini', 'antigravity-cli'));
  });
});
