import { describe, expect, it, vi } from 'vitest';
import { SignInWatch } from '../src/signInWatch.ts';

const DAY = 86_400_000;
const now = Date.parse('2026-12-18T12:00:00Z');
const health = (provider: string, endsAt?: number) => ({ provider, installed: true, auth: { state: 'logged_in', source: 'x', ...(endsAt ? { endsAt: new Date(endsAt).toISOString() } : {}) } });

describe('SignInWatch', () => {
  it('tells a sign-in that ends within three days, not one further off or without an end', async () => {
    const notify = vi.fn();
    const watch = new SignInWatch({ health: async () => [health('claude-code', now + 2 * DAY), health('codex', now + 20 * DAY), health('antigravity')] as never, notices: { notify }, now: () => now });
    await watch.look();
    expect(notify).toHaveBeenCalledExactlyOnceWith({ type: 'sign_in_ending', provider: 'claude-code', endsAt: new Date(now + 2 * DAY).toISOString(),
      subject: { kind: 'cli', projectId: null, provider: 'claude-code', title: '' } });
  });

  it('stays quiet for a login that already ended: the sign-in check shows that one as signed out', async () => {
    const notify = vi.fn();
    await new SignInWatch({ health: async () => [health('claude-code', now - DAY)] as never, notices: { notify }, now: () => now }).look();
    expect(notify).not.toHaveBeenCalled();
  });
});
