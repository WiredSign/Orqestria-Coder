/**
 * A CLI whose own default model the account cannot use refuses every run that names none. Whatever Cortex was asked
 * for (a chat reply, reading a README, checking an app before publishing), it is asked once more on a listed model.
 */
import { describe, expect, it } from 'vitest';
import { cortexAgent } from '../src/chat.ts';
import { withDefaultModelStandIn } from '../src/engines.ts';
import type { ExecutionRequest, ExecutionResult } from '../src/execution/backend.ts';

const providers = { get: async () => [], models: async () => ({ models: ['gpt-9.1-astra', 'gpt-9.1-terra'], options: [], source: 'live' as const }) };
const refused: ExecutionResult = { ok: false, exitCode: 1, cancelled: false, timedOut: false, quota: [], log: '', durationMs: 0, errorClass: 'model_unsupported', model: 'gpt-9.9-astra' };
const answered: ExecutionResult = { ok: true, exitCode: 0, cancelled: false, timedOut: false, quota: [], log: '', durationMs: 0, answer: 'ok' };

function backend(reply: (model: string | null) => ExecutionResult) {
  const models: Array<string | null> = [];
  const wrapped = withDefaultModelStandIn({ name: 'test', run: async (request) => { models.push(request.model); return reply(request.model); } }, providers as never);
  const run = (over: Partial<ExecutionRequest> = {}) => wrapped.run({ agent: cortexAgent('codex'), model: null, mode: 'read_only', role: 'lead', phase: 'chat', cwd: '/tmp', prompt: 'p', signal: new AbortController().signal, ...over } as ExecutionRequest);
  return { models, run };
}

describe('a default model the account cannot use', () => {
  it('is replaced once by a model the CLI lists, on any question Cortex asks', async () => {
    const t = backend((model) => (model === null ? refused : answered));
    await expect(t.run()).resolves.toMatchObject({ ok: true, model: 'gpt-9.1-astra' });
    expect(t.models).toEqual([null, 'gpt-9.1-astra']);
  });

  it('says which model was refused last when the stand-in is refused too', async () => {
    const t = backend((model) => ({ ...refused, model: model ?? 'gpt-9.9-astra' }));
    await expect(t.run()).resolves.toMatchObject({ ok: false, errorClass: 'model_unsupported', model: 'gpt-9.1-astra' });
    expect(t.models).toHaveLength(2);
  });

  it('leaves a model a person chose, a teammate with its own engines and a run that writes as they are', async () => {
    const t = backend(() => refused);
    await t.run({ model: 'gpt-9.9-astra' });
    await t.run({ agent: { ...cortexAgent('codex'), id: 'lena', system: undefined } as never });
    await t.run({ mode: 'write' as never });
    expect(t.models).toEqual(['gpt-9.9-astra', null, null]);
  });
});
