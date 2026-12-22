/**
 * A read-only Roadmap pass (writing checks, composing, elaborating) on any CLI. Seen live 2026-12-09: agy ran the
 * project's tests while writing checks, headless mode refused the command and agy ended with no answer, so every
 * pass of the check authoring came back empty and the Roadmap stayed unverified.
 */
import { describe, expect, it } from 'vitest';
import { readOnlyPass } from '../src/roadmap/agentPass.ts';

const agy = { get: async () => [{ provider: 'antigravity', installed: true, auth: { state: 'logged_in' } }] };

function backend(results: Array<Record<string, unknown>>) {
  const prompts: string[] = [];
  const turns: Array<number | undefined> = [];
  return { prompts, turns, run: async (request: { prompt: string; turnTimeoutSec?: number }) => { prompts.push(request.prompt); turns.push(request.turnTimeoutSec); return results.shift() ?? { ok: false }; } };
}

describe('a read-only pass', () => {
  it('says it only reads, and asks once more naming the command a CLI refused when that left no answer', async () => {
    const b = backend([
      { ok: false, errorClass: 'permission_denied', failedCall: 'node --test test/a.test.mjs', answer: '' },
      { ok: true, answer: 'the checks' },
    ]);
    const pass = await readOnlyPass({ backend: b, providers: agy, available: (p: string) => p === 'antigravity' } as never, { cwd: '/tmp', prompt: 'Write checks.', timeoutMs: 5000 });
    expect(pass).toEqual({ answer: 'the checks' });
    expect(b.prompts[0]).toContain('Do not run commands');
    expect(b.prompts[1]).toContain('node --test test/a.test.mjs');
    // The CLI's own turn limit is the pass's: agy's 150 s default ended a check pass that reads the repository.
    expect(b.turns).toEqual([5, 5]);
  });

  it('asks only once more, and not after another failure', async () => {
    const denied = { ok: false, errorClass: 'permission_denied', failedCall: 'npm test', answer: '' };
    const twice = backend([denied, denied, { ok: true, answer: 'late' }]);
    expect(await readOnlyPass({ backend: twice, providers: agy, available: () => true } as never, { cwd: '/tmp', prompt: 'P', timeoutMs: 5000 })).toEqual({ error: 'failed' });
    expect(twice.prompts).toHaveLength(2);
    const other = backend([{ ok: false, errorClass: 'unknown' }, { ok: true, answer: 'x' }]);
    expect(await readOnlyPass({ backend: other, providers: agy, available: () => true } as never, { cwd: '/tmp', prompt: 'P', timeoutMs: 5000 })).toEqual({ error: 'failed' });
    expect(other.prompts).toHaveLength(1);
  });
});
