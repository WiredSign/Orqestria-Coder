import { describe, expect, it } from 'vitest';
import { stuckReason } from '../src/chat.ts';
import { blockReason, recoveryBlockDetail } from '../src/blockReasons.ts';

// hacker-gyakorlat (2026-11-24): a Hungarian card showed the run's stored English diagnostics as its reason.
describe('what a stuck card says stopped the work', () => {
  const detail = recoveryBlockDetail('dynamic', [{ state: 'failed', error_class: null }]);
  const blocked = { state: 'blocked' as const, blockedReason: blockReason(detail), blockedDetail: detail };

  it('sends the known cause for the card to word in the person\'s language, not the stored English text', () => {
    expect(stuckReason('', blocked)).toEqual({ why: null, block: detail });
  });

  it('keeps the speaker\'s own reason first, and the stored text only for a cause without a detail', () => {
    expect(stuckReason('Your lead found the CLI signed out.', blocked)).toEqual({ why: 'Your lead found the CLI signed out.' });
    expect(stuckReason(null, { ...blocked, blockedDetail: null })).toEqual({ why: blocked.blockedReason });
    expect(stuckReason(null, { ...blocked, state: 'active' })).toEqual({ why: null });
  });
});
