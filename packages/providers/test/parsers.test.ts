/**
 * Contract tests against real CLI output captured in the 2026-10-16 smoke tests (sanitized:
 * session ids, working directories and tool lists removed). When a CLI update changes its
 * stream format, re-capture with `node src/smoke.ts --raw-dir …` and add a new fixture.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { antigravity, claudeCode, classifyText, codex, compactStreamLog, isChatGptAuth, parseJsonLines, summarizeRaw } from '../src/index.ts';

const fixture = (name: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', name), 'utf8');
const observedAt = '2026-10-16T00:42:18.878Z';
const meta = { exitCode: 0, durationMs: 1000, timedOut: false, observedAt };

describe('Claude Code 2.1.289 stream-json', () => {
  const events = parseJsonLines(fixture('claude-code-2.1.289-success.jsonl'));
  const run = claudeCode.parseRun(events, observedAt);

  it('reads answer, model and usage', () => {
    expect(run.answer).toBe('OK');
    expect(run.model).toBe('claude-haiku-4-5-20251001');
    expect(run.isError).toBe(false);
    expect(run.usage).toMatchObject({ inputTokens: 3818, outputTokens: 44, cacheReadTokens: 0, costUsd: 0.004038 });
  });

  it('turns rate_limit_event unified windows into real quota observations', () => {
    expect(run.quota).toEqual([
      { provider: 'claude-code', window: 'five_hour', usedPercent: 3, resetsAt: '2026-10-16T04:10:00.000Z', status: 'allowed', source: 'claude stream-json rate_limit_event', observedAt },
      { provider: 'claude-code', window: 'seven_day', usedPercent: 6, resetsAt: '2026-10-20T13:00:00.000Z', source: 'claude stream-json rate_limit_event', observedAt },
    ]);
  });

  it('summarizes to a passing smoke result', () => {
    const result = summarizeRaw(claudeCode, fixture('claude-code-2.1.289-success.jsonl'), '', meta);
    expect(result.ok).toBe(true);
    expect(result.requestedModel).toBe('haiku');
    expect(result.eventTypes).toEqual(['system/init', 'assistant', 'rate_limit_event', 'result/success']);
  });

  it('marks a rejected rate_limit_event window at 100% and classifies is_error limit results as quota_exhausted', () => {
    const lines = [
      JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1792123800 } }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your limit · resets 4am (Europe/Budapest)" }),
    ].join('\n');
    const evs = parseJsonLines(lines);
    const parsed = claudeCode.parseRun(evs, observedAt);
    expect(parsed.isError).toBe(true);
    expect(parsed.quota).toEqual([
      { provider: 'claude-code', window: 'five_hour', usedPercent: 100, resetsAt: '2026-10-16T04:10:00.000Z', status: 'rejected', source: 'claude stream-json rate_limit_event', observedAt },
    ]);
    expect(claudeCode.classifyError('', evs, 1)).toBe('quota_exhausted');
  });
});

/**
 * Real output of `claude -p "/goal …"` in plan mode (2.1.327, captured 2026-11-19, sanitized). The CLI now sends the
 * command's own acknowledgement ("Goal set: …") as the first assistant message, and its goal checker can end a run
 * with an empty result.
 */
describe('Claude Code 2.1.327 goal runs', () => {
  const texts = (name: string) => parseJsonLines(fixture(name)).flatMap((event) => {
    const raw = event.raw as { type?: string; local_command_run?: unknown; message?: { content?: Array<{ type: string; text?: string }> } };
    return raw.type === 'assistant' && !raw.local_command_run ? (raw.message?.content ?? []).flatMap((part) => (part.type === 'text' && part.text ? [part.text] : [])) : [];
  });

  it('reads the final answer of a goal run', () => {
    const run = claudeCode.parseRun(parseJsonLines(fixture('claude-code-2.1.327-goal-success.jsonl')), observedAt);
    expect(run.answer).toBe(texts('claude-code-2.1.327-goal-success.jsonl').at(-1));
    expect(run.answer).toContain('```orq-answer');
    expect(run.isError).toBe(false);
  });

  it('keeps the fullest closing message when the goal checker ends the run with an empty result', () => {
    // The checker blocked the turn nine times, the CLI gave up with `"result": ""`, and the acknowledgement, the
    // first assistant text, became the answer of a run marked successful (the stuck recovery of 2026-11-19).
    const name = 'claude-code-2.1.327-goal-stop-hook-cap.jsonl';
    const run = claudeCode.parseRun(parseJsonLines(fixture(name)), observedAt);
    const fullest = texts(name).reduce((a, b) => (b.length >= a.length ? b : a));
    expect(run.answer).not.toMatch(/^Goal set:/);
    expect(run.answer).toBe(fullest);
    expect(run.answer).toContain('```orq-answer');
    expect(run.usage).toMatchObject({ outputTokens: 3089 });
  });

  it('does not take the closing words of a subagent for the answer', () => {
    const say = (text: string, extra: Record<string, unknown> = {}) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] }, ...extra });
    const stream = [say('The lead answers.'), say('A much longer closing message of the subagent the lead started.', { parent_tool_use_id: 'toolu_1' }), { type: 'result', subtype: 'success', result: '' }];
    expect(claudeCode.parseRun(parseJsonLines(stream.map((event) => JSON.stringify(event)).join('\n')), observedAt).answer).toBe('The lead answers.');
  });

  describe('a goal loop that goes on after the answer', () => {
    // The shape of a run of 2026-11-10: the checker called a valid block malformed twice, the model wrote its whole
    // answer again each time, the third verdict agreed, and the model's last message only said so.
    const say = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    const call = (name: string) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name }] } });
    const toolResult = { type: 'user', message: { content: [{ type: 'tool_result' }] } };
    const checker = (reason: string) => ({ type: 'user', message: { content: [{ type: 'text', text: `Stop hook feedback:\n[Follow the full instructions…]: ${reason}` }] } });
    const answerOf = (stream: unknown[], result: string) => claudeCode.parseRun(parseJsonLines([...stream, { type: 'result', subtype: 'success', result }]
      .map((event) => JSON.stringify(event)).join('\n')), observedAt).answer;
    const first = 'The fix is done and checked.\n\n```orqestria-checks\n[{"id": "c1", "kind": "test"}]\n```';
    const again = 'The fix is done and checked, as I wrote.\n\n```orqestria-checks\n[{"id":"c1","kind":"test"}]\n```';
    const back = 'The checker accepted my previous answer: the results and the blocks are in it.';

    it('keeps the latest complete answer when the last message only refers to it', () => {
      const stream = [call('Bash'), toolResult, say(first), checker('the block is malformed'), say(again), checker('SATISFIED'), say(back)];
      expect(answerOf(stream, back)).toBe(again);
    });

    it('takes an answer that is one JSON value for a block too', () => {
      const review = '{"verdict": "approved", "summary": "It holds.", "findings": []}';
      expect(answerOf([say(review), checker('no verdict found'), say('My review above stands.')], 'My review above stands.')).toBe(review);
    });

    it('keeps a last message with a block of its own, also where it dropped another one', () => {
      const asked = `${first}\n\n\`\`\`orqestria-lead-question\n{"question": "Which bank?"}\n\`\`\``;
      expect(answerOf([say(asked), checker('decide it yourself'), say(again)], again)).toBe(again);
    });

    it('does not go back past work the run did since', () => {
      const stream = [say(first), checker('criterion 2 is not shown'), call('Bash'), toolResult, say('Checked again: it holds, as above.')];
      expect(answerOf(stream, 'Checked again: it holds, as above.')).toBe('Checked again: it holds, as above.');
    });

    it('leaves an answer in plain words as the last message, also after a message with a code snippet', () => {
      expect(answerOf([say('The first words.'), checker('say more'), say('The final words.')], 'The final words.')).toBe('The final words.');
      const waiting = 'The build runs in the background:\n```bash\nnpm run build\n```';
      expect(answerOf([say(waiting), checker('the build is not shown to pass'), say('The build passed.')], 'The build passed.')).toBe('The build passed.');
    });
  });

  it('has no answer when the run produced nothing but the acknowledgement and narration before a tool call', () => {
    const events = parseJsonLines(fixture('claude-code-2.1.327-goal-stop-hook-cap.jsonl'));
    const firstTool = events.findIndex((event) => JSON.stringify(event.raw).includes('"tool_use"'));
    // The stream cut right after the first tool call: "I'll start by reading…" is not an answer.
    expect(claudeCode.parseRun(events.slice(0, firstTool + 1), observedAt).answer).toBeUndefined();
  });
});

describe('Codex CLI 0.155.0 exec --json', () => {
  it('reads a successful run; the stream reports neither model nor rate limits', () => {
    const run = codex.parseRun(parseJsonLines(fixture('codex-0.155.0-success.jsonl')), observedAt);
    expect(run.answer).toBe('OK');
    expect(run.isError).toBeUndefined();
    expect(run.model).toBeUndefined();
    expect(run.quota).toEqual([]);
    expect(run.usage).toEqual({ inputTokens: 14499, outputTokens: 5, cacheReadTokens: 10496 });
  });

  it('ignores non-fatal "error" items such as the skills budget warning', () => {
    const result = summarizeRaw(codex, fixture('codex-0.155.0-success.jsonl'), '', meta);
    expect(result.ok).toBe(true);
  });

  it('tells a ChatGPT sign-in from an API key', () => {
    expect(isChatGptAuth(codex.parseAuth('Logged in using ChatGPT\n', 0))).toBe(true);
    expect(isChatGptAuth(codex.parseAuth('Logged in using an API key - sk-proj-***abc\n', 0))).toBe(false);
    expect(isChatGptAuth(codex.parseAuth('Not logged in\n', 1))).toBe(false);
    expect(isChatGptAuth(undefined)).toBe(false);
  });

  it('classifies the ChatGPT-account model rejection as model_unsupported', () => {
    const result = summarizeRaw(codex, fixture('codex-0.155.0-model-unsupported.jsonl'), 'Reading additional input from stdin...', { ...meta, exitCode: 1 });
    expect(result.ok).toBe(false);
    expect(result.errorClass).toBe('model_unsupported');
  });

  it('identifies the terminal model or quota rejection on a first turn with only CLI warnings', () => {
    const stream = fixture('codex-0.155.0-model-unsupported.jsonl');
    expect(codex.parseRun(parseJsonLines(stream), observedAt).rejectedBeforeWork).toBe(true);
    expect(codex.parseRun(parseJsonLines(stream), observedAt).model).toBe('gpt-6.1-sol');
    const quotaStream = stream.replaceAll(
      "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.",
      "You've hit your usage limit for Codex.",
    );
    expect(codex.parseRun(parseJsonLines(quotaStream), observedAt).rejectedBeforeWork).toBe(true);
  });

  it.each([
    '{"type":"item.started","item":{"type":"command_execution"}}',
    '{"type":"item.completed","item":{"type":"mcp_tool_call"}}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"Started work."}}',
    '{"type":"turn.completed","usage":{"output_tokens":5}}',
    '{"type":"turn.started"}',
    '{"type":"unrecognized.event"}',
    'incomplete JSON',
  ])('does not treat the rejection as proof of no work after %s', (event) => {
    const stream = fixture('codex-0.155.0-model-unsupported.jsonl').replace(
      '{"type":"error","message":', `${event}\n{"type":"error","message":`);
    expect(codex.parseRun(parseJsonLines(stream), observedAt).rejectedBeforeWork).toBeUndefined();
  });

  it('requires a structured terminal rejection', () => {
    const stream = fixture('codex-0.155.0-model-unsupported.jsonl').split('\n').filter(line => !line.includes('"turn.failed"')).join('\n');
    expect(codex.parseRun(parseJsonLines(stream), observedAt).rejectedBeforeWork).toBeUndefined();
  });
});

describe('Codex CLI 0.178 exec --json', () => {
  const lines = (...events: object[]) => parseJsonLines(events.map((event) => JSON.stringify(event)).join('\n'));
  const warning = { type: 'item.completed', item: { id: 'w', type: 'error', severity: 'warning', message: 'A new warning this adapter has never seen.' } };

  it('adds up the usage of every turn of one run: goal turns report each turn on its own', () => {
    const run = codex.parseRun(lines(
      { type: 'thread.started', thread_id: 't' },
      { type: 'turn.started' },
      { type: 'item.completed', item: { type: 'agent_message', text: 'First turn.' } },
      { type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50 } },
      { type: 'turn.started' },
      { type: 'item.completed', item: { type: 'agent_message', text: 'Goal met.' } },
      { type: 'turn.completed', usage: { input_tokens: 300, cached_input_tokens: 200, output_tokens: 20 } },
    ), observedAt);
    expect(run.usage).toEqual({ inputTokens: 500, outputTokens: 70, cacheReadTokens: 800 });
    expect(run.answer).toBe('Goal met.');
  });

  it('a warning item is no tool call: a later goal turn that points back keeps the earlier structured answer', () => {
    const run = codex.parseRun(lines(
      { type: 'thread.started', thread_id: 't' },
      { type: 'turn.started' },
      { type: 'item.completed', item: { type: 'agent_message', text: '{"status":"done"}' } },
      { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 1 } },
      { type: 'turn.started' },
      warning,
      { type: 'item.completed', item: { type: 'agent_message', text: 'The answer above stands.' } },
      { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 1 } },
    ), observedAt);
    expect(run.answer).toBe('{"status":"done"}');
  });

  it('still recognises a first-turn rejection when the stream carries an unknown warning', () => {
    const message = JSON.stringify({ type: 'error', status: 400, error: { type: 'invalid_request_error',
      message: "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account." } });
    const run = codex.parseRun(lines(
      { type: 'thread.started', thread_id: 't' }, warning, { type: 'turn.started' }, warning,
      { type: 'error', message }, { type: 'turn.failed', error: { message } },
    ), observedAt);
    expect(run.rejectedBeforeWork).toBe(true);
  });
});

describe('Antigravity agy 1.3.6 stream-json', () => {
  const run = antigravity.parseRun(parseJsonLines(fixture('antigravity-1.3.6-success.jsonl')), observedAt);

  it('reads the event-keyed stream', () => {
    expect(run.answer).toBe('OK');
    expect(run.model).toBe('gemini-3.8-flash-low');
    expect(run.sessionId).toBe('conversation-redacted');
    expect(run.isError).toBe(false);
    expect(run.usage).toEqual({ inputTokens: 17512, outputTokens: 1, cacheReadTokens: 0 });
    expect(run.quota).toEqual([]);
  });

  it('summarizes to a passing smoke result', () => {
    expect(summarizeRaw(antigravity, fixture('antigravity-1.3.6-success.jsonl'), '', meta).ok).toBe(true);
  });

  // Coffee run 14: a reviewer's stream broke after it had only read the worktree; the stream names every tool it called.
  const tool = (name: string) => JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: name } });
  const broken = (...tools: string[]) => parseJsonLines([JSON.stringify({ event: 'init', init: { model: 'fixture' } }), ...tools.map(tool), JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'The stream was interrupted.' } })].join('\n'));
  it('says a run reached nothing outside when every tool it called reads or searches the local machine', () => {
    expect(antigravity.parseRun(broken('list_dir', 'view_file', 'read_file', 'grep_search', 'find_by_name', 'run_command', 'command_status'), observedAt)).toMatchObject({ isError: true, reachedOutside: false });
    expect(antigravity.parseRun(broken(), observedAt).reachedOutside).toBe(false);
  });
  // agy 1.5.20, 2026-11-29: a command without a grant, in plan mode. The step errors, the result still says SUCCESS.
  it('reports a denied command as a permission denial that reached nothing outside', () => {
    const events = parseJsonLines([
      JSON.stringify({ event: 'init', init: { model: 'fixture' } }),
      JSON.stringify({ event: 'step_update', step_update: { step_index: 2, step_type: 'tool', state: 'DONE', tool_name: 'update_steps' } }),
      JSON.stringify({ event: 'step_update', step_update: { step_index: 3, step_type: 'tool', state: 'ERROR', tool_name: 'run_command' } }),
      JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '' } }),
    ].join('\n'));
    expect(antigravity.parseRun(events, observedAt)).toMatchObject({ reachedOutside: false });
    expect(antigravity.classifyError('jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.', events, 0)).toBe('permission_denied');
  });
  // 2026-11-30: a planner was denied twice in a row; its retry was told nothing about what was denied.
  it('names the last call that failed, with its command line or MCP tool', () => {
    const step = (index: number, state: string, name: string, parameters?: Record<string, unknown>) =>
      JSON.stringify({ event: 'step_update', step_update: { step_index: index, step_type: 'tool', state, tool_name: name, ...(parameters ? { tool_info: { parameters } } : {}) } });
    const run = (...steps: string[]) => antigravity.parseRun(parseJsonLines([JSON.stringify({ event: 'init', init: { model: 'fixture' } }), ...steps,
      JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '' } })].join('\n')), observedAt);
    expect(run(step(1, 'DONE', 'run_command', { CommandLine: 'ls' }), step(2, 'ERROR', 'run_command', { CommandLine: 'npm run dev' })).failedCall).toBe('npm run dev');
    expect(run(step(1, 'ERROR', 'call_mcp_tool', { ServerName: 'docs', ToolName: 'search' })).failedCall).toBe('mcp__docs__search');
    expect(run(step(1, 'ERROR', 'read_url_content')).failedCall).toBe('read_url_content');
    expect(run(step(1, 'DONE', 'run_command', { CommandLine: 'ls' })).failedCall).toBeUndefined();
  });
  it('says a run may have reached outside once it called a browser, URL, MCP or subagent tool', () => {
    for (const name of ['browser_click_element', 'open_browser_url', 'read_url_content', 'search_web', 'call_mcp_tool', 'invoke_subagent', 'send_message', 'a_tool_added_later']) {
      expect(antigravity.parseRun(broken('view_file', name), observedAt).reachedOutside).toBe(true);
    }
  });
});

describe('compactStreamLog', () => {
  it('folds verbose stream-json logs across Antigravity, Claude Code and Codex under 64 KB while keeping init, tool calls, paths, commands and errors intact', () => {
    const bigContent = 'export const value = 1;\n'.repeat(2500);
    const agyStream = [
      JSON.stringify({ event: 'init', conversation_id: 'c1', init: { model: 'gemini-3.8-pro-high', agent_mode: 'agent', permission_mode: 'accept_edits' } }),
      ...Array.from({ length: 120 }, (_, i) => JSON.stringify({
        event: 'step_update',
        conversation_id: 'c1',
        step_update: { step_index: 1, step_type: 'agent_response', state: i === 119 ? 'DONE' : 'ACTIVE', text_delta: `chunk-${i} ` },
      })),
      JSON.stringify({
        event: 'step_update',
        conversation_id: 'c1',
        step_update: { step_index: 2, step_type: 'tool', state: 'ACTIVE', tool_name: 'write_file', tool_info: { parameters: { Path: '/work/src/index.ts', Content: bigContent } } },
      }),
      JSON.stringify({
        event: 'step_update',
        conversation_id: 'c1',
        step_update: { step_index: 2, step_type: 'tool', state: 'DONE', tool_name: 'write_file', tool_info: { parameters: { Path: '/work/src/index.ts', Content: bigContent }, output: bigContent } },
      }),
      JSON.stringify({
        event: 'step_update',
        conversation_id: 'c1',
        step_update: { step_index: 3, step_type: 'tool', state: 'DONE', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'npm test' }, output: bigContent } },
      }),
      JSON.stringify({ event: 'error', conversation_id: 'c1', error: { error_class: 'permission_denied', message: 'jetski: permission denied' } }),
    ].join('\n');
    expect(agyStream.length).toBeGreaterThan(64 * 1024);
    const compactedAgy = compactStreamLog(agyStream);
    expect(compactedAgy.length).toBeLessThan(16 * 1024);
    expect(compactedAgy).toContain('"event":"init"');
    expect(compactedAgy).toContain('/work/src/index.ts');
    expect(compactedAgy).toContain('npm test');
    expect(compactedAgy).toContain('permission_denied');
    expect(antigravity.parseRun(parseJsonLines(compactedAgy), observedAt)).toMatchObject({
      sessionId: 'c1',
      model: 'gemini-3.8-pro-high',
      isError: true,
      toolCalls: ['write_file', 'run_command'],
    });

    const claudeStream = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1', model: 'claude-opus-5-5' }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'u1', name: 'Write', input: { file_path: '/work/app.ts', content: bigContent } }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'u1', content: bigContent }] } }),
      JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 's1', result: 'Interrupted' }),
    ].join('\n');
    expect(claudeStream.length).toBeGreaterThan(64 * 1024);
    const compactedClaude = compactStreamLog(claudeStream);
    expect(compactedClaude.length).toBeLessThan(16 * 1024);
    expect(compactedClaude).toContain('"subtype":"init"');
    expect(compactedClaude).toContain('/work/app.ts');
    expect(claudeCode.parseRun(parseJsonLines(compactedClaude), observedAt)).toMatchObject({
      sessionId: 's1',
      model: 'claude-opus-5-5',
      isError: true,
      toolCalls: ['Write'],
    });

    const codexStream = [
      JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
      JSON.stringify({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'pytest -q', aggregated_output: '' } }),
      JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'pytest -q', aggregated_output: bigContent + bigContent, exit_code: 0 } }),
      JSON.stringify({ type: 'turn.failed', error: { message: 'stream disconnected' } }),
    ].join('\n');
    expect(codexStream.length).toBeGreaterThan(64 * 1024);
    const compactedCodex = compactStreamLog(codexStream);
    expect(compactedCodex.length).toBeLessThan(16 * 1024);
    expect(compactedCodex).toContain('"thread.started"');
    expect(compactedCodex).toContain('pytest -q');
    expect(compactedCodex).not.toContain('"item.started"');
    expect(compactedCodex).toContain('stream disconnected');
  });
});

describe('error taxonomy', () => {
  it.each([
    ['The model `x` is not supported when using Codex with a ChatGPT account.', 'model_unsupported'],
    ["You've hit your usage limit. Try again at 4:10 AM.", 'quota_exhausted'],
    ['429 Too Many Requests', 'rate_limited'],
    ['API Error: 529 overloaded_error', 'rate_limited'],
    ['Not logged in. Please run /login', 'auth'],
    ['getaddrinfo ENOTFOUND api.anthropic.com', 'network'],
    // Codex (Rust) when it cannot reach its service, e.g. names not resolving inside a sandbox: it retried, then exited 1.
    ['stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)', 'network'],
    ['error sending request for url (https://chatgpt.com/backend-api/codex/responses): client error (Connect): dns error: failed to lookup address information: Temporary failure in name resolution', 'network'],
    ['spawn agy ENOENT', 'not_installed'],
    ['jetski: no output produced — a tool required the "write_file" permission that headless mode cannot prompt for, so it was auto-denied.', 'permission_denied'],
    ['something else', 'unknown'],
  ])('%s → %s', (text, expected) => {
    expect(classifyText(text)).toBe(expected);
  });

  it.each([
    'context_length_exceeded: maximum context length is 200000 tokens',
    'Your input exceeds the context window of this model. Please adjust your input and try again.',
    'Context window limit reached. Start a new conversation.',
    'You exceeded your maximum context length.',
    'Input token limit reached: reduce your prompt.',
    'Prompt is too long: 201000 tokens > 200000 maximum.',
    'Output token limit reached before the response completed.',
    'max_output_tokens exceeded: generation stopped.',
    'Maximum output tokens exceeded for this response.',
  ])('does not turn request capacity into an account quota: %s', (text) => {
    expect(classifyText(text)).toBe('invalid_output');
  });

  it.each([
    'You exceeded your current quota, please check your plan and billing details.',
    'You exceeded your token quota for this billing period.',
    'Usage limit reached. Resets in 3 hours.',
    'Out of credits',
    'Output token limit reached for your account this billing period.',
  ])('preserves account quota classification: %s', (text) => {
    expect(classifyText(text)).toBe('quota_exhausted');
  });

  it.each([
    // Codex with an API key: the dotted model id must not end the match.
    'unexpected status 404 Not Found: The model `gpt-5.6-luna` does not exist or you do not have access to it.',
    // Claude Code's own wording, and the API's 404 body.
    "There's an issue with the selected model (claude-foo). It may not exist or you may not have access to it.",
    '{"type":"error","error":{"type":"not_found_error","message":"model: claude-foo"}}',
    'The model gpt-five is not available on your plan',
  ])('recognises a model the CLI cannot run: %s', (text) => {
    expect(classifyText(text)).toBe('model_unsupported');
  });

  it.each([
    'The model did not find the file. Not found errors are expected here.',
    'Updated the model. Tests not found in src/ were skipped.',
    'config/model.yaml not found',
  ])('leaves ordinary prose about a model alone: %s', (text) => {
    expect(classifyText(text)).toBe('unknown');
  });

  it('routes a dotted Codex model error through each adapter', () => {
    const events = parseJsonLines(JSON.stringify({ type: 'error', message: 'unexpected status 404 Not Found: The model `gpt-5.6-luna` does not exist or you do not have access to it.' }));
    expect(codex.classifyError('', events, 1)).toBe('model_unsupported');
    expect(claudeCode.classifyError("There's an issue with the selected model (claude-foo). It may not exist or you may not have access to it.", [], 1)).toBe('model_unsupported');
  });

  // Live run 282082c4 (codex 2026-11-05): the turn failed on capacity while a person's own MCP server
  // that needs a sign-in logged its OAuth header to stderr; the run was blocked as "not signed in".
  it.each([claudeCode, codex, antigravity])("takes $id's own error event over stderr noise of an MCP server", (adapter) => {
    const message = 'Selected model is at capacity. Please try a different model.';
    const events = parseJsonLines([JSON.stringify({ type: 'error', message }), JSON.stringify({ type: 'turn.failed', error: { message } })].join('\n'));
    const stderr = '2026-11-05T14:31:59.980539Z ERROR rmcp::transport::worker: worker quit with fatal: Transport channel closed, when AuthRequired(AuthRequiredError { www_authenticate_header: "Bearer" })\n';
    expect(adapter.classifyError(stderr, events, 1)).toBe('rate_limited');
    // With nothing classifiable in the events, stderr still speaks.
    expect(adapter.classifyError('Error: not logged in', [], 1)).toBe('auth');
  });

  it('does not confuse token throughput with a single response capacity', () => {
    expect(classifyText('429 Too many requests: maximum output tokens reached per minute.')).toBe('rate_limited');
  });

  it.each([claudeCode, codex, antigravity])('keeps $id request capacity errors out of quota fallback', (adapter) => {
    const events = parseJsonLines(JSON.stringify({ type: 'error', error: { message: 'Context window limit reached.' } }));
    expect(adapter.classifyError('', events, 1)).toBe('invalid_output');
  });

  it("says Antigravity's own turn limit ended a run that left no answer, so another CLI can take it", () => {
    const events = parseJsonLines(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '' } }));
    expect(antigravity.classifyError('[agy] print timeout after 2m30s with turn in progress; returning partial output\n', events, 0)).toBe('turn_timeout');
    // A limit that the CLI reports together with a quota error stays a quota error.
    expect(antigravity.classifyError('429 Too many requests\n[agy] print timeout after 2m30s with turn in progress; returning partial output', events, 0)).toBe('rate_limited');
    expect(antigravity.classifyError('', events, 0)).toBe('unknown');
  });

  it("does not take Antigravity's partial output at its turn limit for a finished answer", () => {
    const stdout = [
      JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'First half of the' } }),
      JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'First half of the' } }),
    ].join('\n');
    const stderr = '[agy] print timeout after 2m30s with turn in progress; returning partial output\n';
    const run = antigravity.parseRun(parseJsonLines(stdout), observedAt, { stderr });
    expect(run).toMatchObject({ isError: true, answer: 'First half of the' });
    expect(antigravity.parseRun(parseJsonLines(stdout), observedAt, { stderr: '' }).isError).toBe(false);
  });

  it('a timeout wins over everything else', () => {
    expect(classifyText('429', true)).toBe('timeout');
  });
});
