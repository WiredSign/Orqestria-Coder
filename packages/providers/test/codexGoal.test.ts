import { afterEach, describe, expect, it, vi } from 'vitest';
import { codex } from '../src/adapters/codex.ts';
import { CODEX_GOAL_QUIET, codexGoalDriver } from '../src/codexGoal.ts';
import { runProcess } from '../src/process.ts';
import { parseJsonLines } from '../src/stream.ts';

/** A driver wired to a recorded conversation: what it writes, and whether it closed stdin. */
function talk(options: Partial<Parameters<typeof codexGoalDriver>[0]> = {}) {
  const sent: Array<Record<string, unknown>> = [];
  let ended = false;
  const driver = codexGoalDriver({ cwd: '/work', objective: 'Follow the instructions until every criterion holds.', sandbox: 'workspace-write', ...options });
  driver.start({ write: (line) => sent.push(JSON.parse(line)), end: () => { ended = true; } });
  const hear = (value: unknown) => driver.line(JSON.stringify(value));
  return { sent, hear, driver, ended: () => ended };
}

/** The conversation up to a goal that is set: initialize, thread/start, thread/goal/set answered. */
function goalSet(options: Partial<Parameters<typeof codexGoalDriver>[0]> = {}) {
  const conversation = talk(options);
  conversation.hear({ id: 1, result: {} });
  conversation.hear({ id: 2, result: { thread: { id: 't1' }, model: 'gpt-5.6' } });
  conversation.hear({ id: 3, result: { goal: { status: 'active' } } });
  return conversation;
}

afterEach(() => { vi.useRealTimers(); });

describe('the Codex goal driver', () => {
  it('opens the conversation without noise, starts a lasting thread that never asks, and sets the goal on it', () => {
    const { sent, hear } = talk({ model: 'gpt-5.6' });
    expect(sent[0]).toMatchObject({ id: 1, method: 'initialize', params: { capabilities: { optOutNotificationMethods: CODEX_GOAL_QUIET } } });
    expect(CODEX_GOAL_QUIET).toContain('item/agentMessage/delta');
    expect(CODEX_GOAL_QUIET).toContain('turn/diff/updated');
    hear({ id: 1, result: {} });
    expect(sent[1]).toEqual({ method: 'initialized' });
    // An ephemeral thread refuses goals (codex 0.155.0): the thread lasts, in the run's disposable home.
    expect(sent[2]).toMatchObject({ id: 2, method: 'thread/start', params: { cwd: '/work', approvalPolicy: 'never', sandbox: 'workspace-write', ephemeral: false, model: 'gpt-5.6' } });
    hear({ id: 2, result: { thread: { id: 't1' } } });
    expect(sent[3]).toEqual({ id: 3, method: 'thread/goal/set', params: { threadId: 't1', objective: 'Follow the instructions until every criterion holds.', status: 'active' } });
  });

  it('starts the thread with the run\'s full instructions as its developer instructions', () => {
    const { sent, hear } = talk({ instructions: 'Build the saved file.' });
    hear({ id: 1, result: {} });
    expect(sent[2]).toMatchObject({ method: 'thread/start', params: { developerInstructions: 'Build the saved file.' } });
    const plain = talk();
    plain.hear({ id: 1, result: {} });
    expect(plain.sent[2]?.params).not.toHaveProperty('developerInstructions');
  });

  it('closes stdin when the goal has ended and its turn is over, not at a turn the loop goes on from', () => {
    const { hear, ended } = goalSet();
    hear({ method: 'turn/started', params: { threadId: 't1', turn: { id: 'a' } } });
    hear({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'a', status: 'completed' } } });
    hear({ method: 'turn/started', params: { threadId: 't1', turn: { id: 'b' } } });
    expect(ended()).toBe(false);
    hear({ method: 'thread/goal/updated', params: { threadId: 't1', goal: { status: 'complete' } } });
    expect(ended()).toBe(false);
    hear({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'b', status: 'completed' } } });
    expect(ended()).toBe(true);
  });

  it('ends on a blocked goal, a failed turn or a refused request, so the run never waits for its frame', () => {
    const blocked = goalSet();
    blocked.hear({ method: 'thread/goal/updated', params: { goal: { status: 'blocked' } } });
    blocked.hear({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
    expect(blocked.ended()).toBe(true);
    const failed = goalSet();
    failed.hear({ method: 'turn/completed', params: { turn: { status: 'failed' } } });
    expect(failed.ended()).toBe(true);
    const refused = talk();
    refused.hear({ id: 1, result: {} });
    refused.hear({ id: 2, error: { code: -32600, message: 'no thread' } });
    expect(refused.ended()).toBe(true);
  });

  it('answers a request from the server with an error: no person answers inside a run', () => {
    const { sent, hear, ended } = goalSet();
    hear({ id: 'r1', method: 'item/commandExecution/requestApproval', params: {} });
    expect(sent.at(-1)).toMatchObject({ id: 'r1', error: { code: -32601 } });
    expect(ended()).toBe(false);
  });

  it('ends a loop that stopped turning while its goal is still active, after a quiet minute', () => {
    vi.useFakeTimers();
    const { hear, ended, driver } = goalSet();
    hear({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
    vi.advanceTimersByTime(59_000);
    expect(ended()).toBe(false);
    vi.advanceTimersByTime(2_000);
    expect(ended()).toBe(true);
    driver.stop?.();
  });

  it('does not stop a working lead when a delegated security review finishes', () => {
    vi.useFakeTimers();
    const { hear, ended, driver } = goalSet();
    hear({ method: 'turn/started', params: { threadId: 't1', turn: { id: 'lead' } } });
    hear({ method: 'turn/completed', params: { threadId: 'security-child', turn: { status: 'completed' } } });
    vi.advanceTimersByTime(61_000);
    expect(ended()).toBe(false);
    hear({ method: 'thread/goal/updated', params: { threadId: 'security-child', goal: { status: 'complete' } } });
    hear({ method: 'turn/completed', params: { threadId: 'security-child', turn: { status: 'interrupted' } } });
    expect(ended()).toBe(false);
    hear({ method: 'turn/completed', params: { threadId: 't1', turn: { status: 'completed' } } });
    expect(ended()).toBe(false);
    vi.advanceTimersByTime(61_000);
    expect(ended()).toBe(true);
    driver.stop?.();
  });

  it('does not let child activity cancel the idle deadline of its own stopped loop', () => {
    vi.useFakeTimers();
    const { hear, ended, driver } = goalSet();
    hear({ method: 'turn/completed', params: { threadId: 't1', turn: { status: 'completed' } } });
    hear({ method: 'turn/started', params: { threadId: 'import-child', turn: { id: 'child' } } });
    vi.advanceTimersByTime(61_000);
    expect(ended()).toBe(true);
    driver.stop?.();
  });
});

describe('the Codex adapter in goal mode', () => {
  it('starts the app-server with the run settings as configuration and no exec-only flags', () => {
    const run = codex.goalRun!('Follow the instructions.', { cwd: '/work', mode: 'workspace_write', model: 'gpt-5.6', effort: 'medium' });
    expect(run.args.slice(0, 3)).toEqual(['app-server', '--listen', 'stdio://']);
    expect(run.args).toContain('approval_policy="never"');
    expect(run.args).toContain('sandbox_mode="workspace-write"');
    expect(run.args).toContain('model_reasoning_effort="medium"');
    for (const flag of ['--json', '--model', '--cd', '--sandbox', '--skip-git-repo-check']) expect(run.args).not.toContain(flag);
  });

  it('reads the answer, the thread, the usage and the limits from the app-server stream', () => {
    const events = parseJsonLines([
      { id: 2, result: { thread: { id: 't1' }, model: 'gpt-5.6' } },
      { method: 'thread/started', params: { thread: { id: 't1' } } },
      // A retried error is not a failed run.
      { method: 'error', params: { error: { message: 'stream disconnected' }, willRetry: true } },
      { method: 'item/completed', params: { item: { type: 'mcpToolCall', server: 'orqestria', tool: 'save' } } },
      { method: 'item/completed', params: { item: { type: 'agentMessage', text: 'Done. Every criterion holds.' } } },
      { method: 'thread/tokenUsage/updated', params: { tokenUsage: { total: { inputTokens: 900, cachedInputTokens: 400, outputTokens: 50 } } } },
      { method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'codex', primary: { usedPercent: 64, windowDurationMins: 10080, resetsAt: 1794256805 } } } },
      { method: 'turn/completed', params: { turn: { status: 'completed' } } },
    ].map((value) => JSON.stringify(value)).join('\n'));
    const run = codex.parseRun(events, '2026-11-05T22:00:00.000Z');
    expect(run).toMatchObject({ sessionId: 't1', model: 'gpt-5.6', answer: 'Done. Every criterion holds.', toolCalls: ['mcp__orqestria__save'], usage: { inputTokens: 500, outputTokens: 50, cacheReadTokens: 400 } });
    // Codex counts cached input inside its input; the usage says fresh input, as Claude's does, the cache apart.
    expect(run.isError).toBeFalsy();
    expect(run.quota).toEqual([expect.objectContaining({ provider: 'codex', usedPercent: 64, window: 'primary (10080 min)', resetsAt: new Date(1794256805 * 1000).toISOString() })]);
  });

  it('does not fail a run whose turn completed after the CLI reconnected', () => {
    // Seen 2026-12-18: "Reconnecting... 1/5 (Selected model is at capacity …)" mid-turn, then a full answer and turn.completed;
    // the run was failed as rate limited and Codex was held for a day.
    const parse = (...values: unknown[]) => codex.parseRun(parseJsonLines(values.map((v) => JSON.stringify(v)).join('\n')), '2026-12-18T02:00:00.000Z');
    const retry = { type: 'error', message: 'Reconnecting... 1/5 (Selected model is at capacity. Please try a different model.)' };
    const answer = { type: 'item.completed', item: { id: 'item_50', type: 'agent_message', text: 'Two findings.' } };
    const done = { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } };
    expect(parse({ type: 'thread.started', thread_id: 't' }, retry, answer, done).isError).toBeFalsy();
    expect(parse({ type: 'thread.started', thread_id: 't' }, answer, done, retry).isError).toBe(true);
    expect(parse({ type: 'thread.started', thread_id: 't' }, retry, { type: 'turn.failed', error: { message: 'gave up' } }).isError).toBe(true);
  });

  it('keeps the complete answer when a later goal turn only refers to it, unless the run worked in between', () => {
    const parse = (...values: unknown[]) => codex.parseRun(parseJsonLines(values.map((v) => JSON.stringify(v)).join('\n')), '2026-11-05T22:00:00.000Z');
    const item = (type: string, text?: string) => ({ method: 'item/completed', params: { item: { type, ...(text ? { text } : {}) } } });
    const turn = { method: 'turn/completed', params: { turn: { status: 'completed' } } };
    const full = 'Done.\n\n```orqestria-checks\n[{"id": "c1"}]\n```';
    const back = 'The goal is complete: the answer above stands.';
    expect(parse(item('commandExecution'), item('agentMessage', full), turn, item('reasoning'), item('agentMessage', back), turn).answer).toBe(full);
    expect(parse(item('agentMessage', full), turn, item('commandExecution'), item('agentMessage', back), turn).answer).toBe(back);
  });

  it('fails a run whose turn failed, whose error is final or whose goal hit the usage limit', () => {
    const parse = (...values: unknown[]) => codex.parseRun(parseJsonLines(values.map((v) => JSON.stringify(v)).join('\n')), '2026-11-05T22:00:00.000Z');
    expect(parse({ method: 'turn/completed', params: { turn: { status: 'failed' } } }).isError).toBe(true);
    expect(parse({ method: 'turn/completed', params: { turn: { status: 'interrupted' } } }).isError).toBe(true);
    expect(parse({ method: 'error', params: { error: { message: 'usage limit' }, willRetry: false } }).isError).toBe(true);
    expect(parse({ method: 'thread/goal/updated', params: { goal: { status: 'usageLimited' } } }).isError).toBe(true);
    expect(parse({ id: 3, error: { code: -32600, message: 'ephemeral thread does not support goals' } }).isError).toBe(true);
  });

  it('attributes the answer, session, usage and completion to the requested thread, keeping child effects visible', () => {
    const values = [
      { id: 2, result: { thread: { id: 'lead' }, model: 'gpt-6' } },
      { method: 'thread/started', params: { thread: { id: 'lead' } } },
      { method: 'item/completed', params: { threadId: 'lead', item: { type: 'agentMessage', text: 'Lead answer' } } },
      { method: 'thread/tokenUsage/updated', params: { threadId: 'lead', tokenUsage: { total: { inputTokens: 123 } } } },
      { method: 'thread/started', params: { thread: { id: 'import-child' } } },
      { method: 'item/completed', params: { threadId: 'import-child', item: { type: 'commandExecution' } } },
      { method: 'item/completed', params: { threadId: 'import-child', item: { type: 'agentMessage', text: 'Only the import is checked' } } },
      { method: 'thread/tokenUsage/updated', params: { threadId: 'import-child', tokenUsage: { total: { inputTokens: 9 } } } },
      { method: 'thread/goal/updated', params: { threadId: 'import-child', goal: { status: 'complete' } } },
      { method: 'turn/completed', params: { threadId: 'import-child', turn: { status: 'failed' } } },
      { method: 'turn/completed', params: { threadId: 'lead', turn: { status: 'completed' } } },
    ];
    const parsed = codex.parseRun(parseJsonLines(values.map((v) => JSON.stringify(v)).join('\n')), '2026-12-06T10:00:00Z');
    expect(parsed).toMatchObject({ sessionId: 'lead', answer: 'Lead answer', usage: { inputTokens: 123 }, reachedOutside: true });
    expect(parsed.isError).toBeFalsy();
    expect(parsed.goalEnd).toBeUndefined();
  });

  it('keeps how the goal loop ended: met, blocked or out of its own budget', () => {
    const parse = (...values: unknown[]) => codex.parseRun(parseJsonLines(values.map((v) => JSON.stringify(v)).join('\n')), '2026-11-05T22:00:00.000Z');
    const goal = (status: string) => ({ method: 'thread/goal/updated', params: { goal: { status } } });
    const said = { method: 'item/completed', params: { item: { type: 'agentMessage', text: 'Here is where it stands.' } } };
    expect(parse(goal('active'), said, goal('complete')).goalEnd).toBe('met');
    expect(parse(goal('active'), said, goal('blocked')).goalEnd).toBe('blocked');
    expect(parse(goal('active'), said, goal('budgetLimited')).goalEnd).toBe('budget');
    // Still turning, or a run without a goal: nothing is said about an end.
    expect(parse(goal('active'), said).goalEnd).toBeUndefined();
    expect(parse(said).goalEnd).toBeUndefined();
    // The three ends are no longer one and the same result.
    expect(new Set(['complete', 'blocked', 'budgetLimited'].map((status) => JSON.stringify(parse(said, goal(status))))).size).toBe(3);
  });
});

describe('a process with a line driver', () => {
  const fakeServer = [
    "const rl = require('node:readline').createInterface({ input: process.stdin });",
    "const say = (v) => process.stdout.write(JSON.stringify(v) + '\\n');",
    "rl.on('line', (line) => { const m = JSON.parse(line);",
    "  if (m.method === 'initialize') say({ id: m.id, result: {} });",
    "  if (m.method === 'thread/start') say({ id: m.id, result: { thread: { id: 't1' } } });",
    "  if (m.method === 'thread/goal/set') { say({ id: m.id, result: { goal: { status: 'active' } } });",
    "    for (let i = 0; i < 40; i++) say({ method: 'warning', params: { message: 'x'.repeat(2000) } });",
    "    say({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'done' } } });",
    "    say({ method: 'thread/goal/updated', params: { goal: { status: 'complete' } } });",
    "    say({ method: 'turn/completed', params: { turn: { status: 'completed' } } }); } });",
    "rl.on('close', () => process.exit(0));",
  ].join('\n');

  it('feeds every line to the driver, also past the output bound, and ends when the driver closes stdin', async () => {
    const driver = codexGoalDriver({ cwd: process.cwd(), objective: 'goal', sandbox: 'workspace-write' });
    const result = await runProcess(process.execPath, ['-e', fakeServer], { cwd: process.cwd(), timeoutMs: 20_000, maxBytes: 10_000, driver });
    expect(result).toMatchObject({ exitCode: 0, timedOut: false, truncated: true });
  });
});
