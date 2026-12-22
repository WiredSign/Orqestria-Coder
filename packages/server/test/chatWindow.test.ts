/**
 * The conversation a run reads. 2026-12-19: a designer's 5,969-character concept reached the lead
 * who wrote the spec cut at 4,000 characters, so its last third (the choices it made) was lost.
 */
import { describe, expect, it } from 'vitest';
import { MESSAGE_CHARS, windowOf } from '../src/chat.ts';
import type { ChatMessage } from '../src/chat.ts';

const message = (content: string, author = 'Aria'): ChatMessage => ({ status: 'done', content, attachments: [], role: 'assistant', author } as unknown as ChatMessage);

describe('the conversation window', () => {
  it('carries a teammate\'s long answer whole when it fits', () => {
    const concept = `start ${'x'.repeat(5_950)} END`;
    const { lines } = windowOf([message('Please redesign it', 'Person'), message(concept)], null);
    expect(lines.at(-1)).toContain('END');
  });

  it('still cuts a message too long to share the window', () => {
    const huge = `start ${'x'.repeat(30_000)} END`;
    const { lines } = windowOf([message('earlier'), message(huge)], null);
    expect(lines.at(-1)).not.toContain('END');
    expect(lines.at(-1)!.length).toBeLessThanOrEqual(MESSAGE_CHARS + 20);
  });
});
