/**
 * The project start conversation runs on Cortex's CLI (ChatService.cortex): the first that is ready. A CLI that is
 * out of quota, signed out or missing when it runs passes the turn to the next ready one, so a machine with any CLI
 * that can answer gets an answer; with one CLI, that one answers.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProviderId } from '@orqestria/providers';
import { afterEach, describe, expect, it } from 'vitest';
import { intakeCompletion } from '../src/projectIntakeAi.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const ANSWER = JSON.stringify({ reply: 'Tell me more.', options: [], proposal: null });
type Outcome = { ok: boolean; errorClass?: string; answer?: string; model?: string; exitCode?: number; failureDetail?: string };

function complete(ready: ProviderId[], outcome: (provider: ProviderId) => Outcome, decision: (provider: ProviderId) => Promise<unknown> = async () => ({ allow: [] })) {
  const workRoot = mkdtempSync(join(tmpdir(), 'intake-ai-'));
  dirs.push(workRoot);
  const ran: ProviderId[] = [];
  const run = intakeCompletion({
    backend: { name: 'test', run: async (req: { agent: { provider: ProviderId } }) => {
      ran.push(req.agent.provider);
      return { exitCode: 0, cancelled: false, timedOut: false, quota: [], log: '', durationMs: 0, ...outcome(req.agent.provider) };
    } } as never,
    monitor: { acquire: async () => () => {}, recordQuota: () => {}, recordOutcome: () => {} },
    mcp: { forDecision: decision as never },
    cortex: async () => ({
      provider: ready[0] ?? null,
      candidates: (['claude-code', 'codex', 'antigravity'] as const).map((provider) => ({ provider, state: ready.includes(provider) ? 'ready' : 'not_installed' })),
    }),
    templates: () => [],
    workRoot,
  });
  const session = { id: 'i', actor: 'u', messages: [{ role: 'user', text: 'A booking site for my salon' }] } as never;
  return { ran, turn: () => run(session, 'en', new AbortController().signal) };
}

describe('the project start conversation', () => {
  it('answers on the one CLI the machine has', async () => {
    const { ran, turn } = complete(['codex'], () => ({ ok: true, answer: ANSWER }));
    await expect(turn()).resolves.toMatchObject({ reply: 'Tell me more.' });
    expect(ran).toEqual(['codex']);
  });

  it('moves on to the next ready CLI when the first is out of quota', async () => {
    const { ran, turn } = complete(['claude-code', 'antigravity'], (p) => (p === 'claude-code' ? { ok: false, errorClass: 'quota_exhausted' } : { ok: true, answer: ANSWER }));
    await expect(turn()).resolves.toMatchObject({ reply: 'Tell me more.' });
    expect(ran).toEqual(['claude-code', 'antigravity']);
  });

  it('moves on to the next ready CLI whatever stopped the first: the turn only reads', async () => {
    const { ran, turn } = complete(['codex', 'claude-code'], (p) => (p === 'codex' ? { ok: false, errorClass: 'isolation_unavailable' } : { ok: true, answer: ANSWER }));
    await expect(turn()).resolves.toMatchObject({ reply: 'Tell me more.' });
    expect(ran).toEqual(['codex', 'claude-code']);
  });

  it('moves on to the next ready CLI when the first cannot have its external tools turned off for the turn', async () => {
    const refuse = async (p: ProviderId) => { if (p === 'codex') throw Object.assign(new Error('tools stay on'), { code: 'conflict' }); return { allow: [] }; };
    const { ran, turn } = complete(['codex', 'claude-code'], () => ({ ok: true, answer: ANSWER }), refuse);
    await expect(turn()).resolves.toMatchObject({ reply: 'Tell me more.' });
    expect(ran).toEqual(['claude-code']);
  });

  it('names the last CLI when its external tools could not be turned off', async () => {
    const { ran, turn } = complete(['codex'], () => ({ ok: true, answer: ANSWER }), async () => { throw new Error('tools stay on'); });
    await expect(turn()).rejects.toMatchObject({ code: 'conflict', details: { cli: 'Codex CLI', failure: { kind: 'isolation_unavailable' } } });
    expect(ran).toEqual([]);
  });

  it('says why the last CLI could not answer', async () => {
    const { turn } = complete(['codex'], () => ({ ok: false, errorClass: 'unknown', exitCode: 1, failureDetail: 'Permission denied' }));
    await expect(turn()).rejects.toMatchObject({ code: 'conflict', details: { cli: 'Codex CLI', failure: { kind: 'unknown', exitCode: 1, detail: 'Permission denied' } } });
  });

  it('reads a reply that came with words around its JSON', async () => {
    const { turn } = complete(['codex'], () => ({ ok: true, answer: `I looked at the site.\n\n\`\`\`json\n${ANSWER}\n\`\`\`\nHope this helps.` }));
    await expect(turn()).resolves.toMatchObject({ reply: 'Tell me more.' });
  });

  it('does not run a second CLI after an answer it could not read', async () => {
    const { ran, turn } = complete(['claude-code', 'codex'], () => ({ ok: true, answer: 'not json' }));
    await expect(turn()).rejects.toMatchObject({ code: 'conflict', details: { cli: 'Claude Code', failure: { kind: 'invalid_output' } } });
    expect(ran).toEqual(['claude-code']);
  });

  it('says which way the reply could not be read: not JSON, with the words it began with', async () => {
    const { turn } = complete(['claude-code'], () => ({ ok: true, answer: "API Error: the response exceeded the output token maximum.\nSet a larger limit." }));
    await expect(turn()).rejects.toMatchObject({ details: { failure: { kind: 'invalid_output', reason: 'not_json', length: 78, detail: 'API Error: the response exceeded the output token maximum.' } } });
  });

  it('says which way the reply could not be read: too long, with its length', async () => {
    const { turn } = complete(['claude-code'], () => ({ ok: true, answer: `{"reply":"${'x'.repeat(600000)}"}` }));
    await expect(turn()).rejects.toMatchObject({ details: { failure: { kind: 'invalid_output', reason: 'too_long', length: 600012, limit: 500000 } } });
  });

  it('says which way the reply could not be read: empty', async () => {
    const { turn } = complete(['codex'], () => ({ ok: false, errorClass: 'invalid_output', answer: '' }));
    await expect(turn()).rejects.toMatchObject({ details: { cli: 'Codex CLI', failure: { kind: 'invalid_output', reason: 'empty' } } });
  });

  it('reads a long reply whole: the plan of a big project is not cut at a few pages', async () => {
    const reply = 'Receiving, put-away, picking and the nightly count, each with its acceptance checks. '.repeat(3000);
    const { turn } = complete(['claude-code'], () => ({ ok: true, answer: JSON.stringify({ reply, options: [], proposal: null }) }));
    await expect(turn()).resolves.toMatchObject({ reply });
  });

  it('asks for no plan on a turn that leaves it as it is, so a big plan is not written out again', async () => {
    const prompts: string[] = [];
    const workRoot = mkdtempSync(join(tmpdir(), 'intake-ai-')); dirs.push(workRoot);
    const run = intakeCompletion({
      backend: { name: 'test', run: async (req: { prompt: string }) => { prompts.push(req.prompt); return { ok: true, answer: ANSWER, exitCode: 0, cancelled: false, timedOut: false, quota: [], log: '', durationMs: 0 }; } } as never,
      monitor: { acquire: async () => () => {}, recordQuota: () => {}, recordOutcome: () => {} },
      mcp: { forDecision: async () => ({ allow: [] }) as never },
      cortex: async () => ({ provider: 'codex' }), templates: () => [], workRoot,
    });
    await run({ id: 'i', actor: 'u', messages: [{ role: 'user', text: 'A clinic rota' }] } as never, 'en', new AbortController().signal);
    expect(prompts[0]).toContain('"plan":null|{');
    expect(prompts[0]).toContain('at most 8 acceptance items each');
    expect(prompts[0]).not.toContain('REJECTED_PLAN_UPDATE');
    await run({ id: 'i', actor: 'u', messages: [{ role: 'user', text: 'A clinic rota' }], planIssue: 'mission: too long' } as never, 'en', new AbortController().signal);
    expect(prompts[1]).toContain('mission: too long');
  });
});
