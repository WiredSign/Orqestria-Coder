import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../src/chat.ts';
import { extractConsult, visibleHistory, type ChatRound } from '../src/chatRound.ts';
import { migrate } from '../src/db.ts';
import { migrations } from '../src/migrations.ts';

const team = [{ id: 'o', name: 'Otto' }, { id: 'c', name: 'Cleo' }, { id: 'l', name: 'Leo' }, { id: 'r', name: 'Orion' }];
const block = (json: string) => `My view.\n\n\`\`\`orqestria-consult\n${json}\n\`\`\``;

describe('consult block', () => {
  it('reads up to two teammates to consult and takes the block out of the text', () => {
    expect(extractConsult(block('[{"agent":"otto","question":"Where does CI run?"},{"agent":"Cleo","question":"Where does the runbook go?"},{"agent":"Leo","question":"Third?"}]'), team, 'r'))
      .toEqual({ content: 'My view.', ask: [{ agentId: 'o', agent: 'Otto', question: 'Where does CI run?' }, { agentId: 'c', agent: 'Cleo', question: 'Where does the runbook go?' }] });
  });

  it('drops the speaker, unknown names, repeats and empty questions; bad JSON stays in the text', () => {
    expect(extractConsult(block('[{"agent":"Orion","question":"Me?"},{"agent":"Nobody","question":"?"},{"agent":"Otto","question":""},{"agent":"Cleo","question":"A"},{"agent":"cleo","question":"B"}]'), team, 'r').ask)
      .toEqual([{ agentId: 'c', agent: 'Cleo', question: 'A' }]);
    const bad = block('[{"agent":"Otto",');
    expect(extractConsult(bad, team, 'r')).toEqual({ content: bad, ask: [] });
    expect(extractConsult('No block here.', team, null)).toEqual({ content: 'No block here.', ask: [] });
  });
});

describe('what later prompts see of a round', () => {
  const m = (id: string, round: ChatRound | null, status = 'done') => ({ id, round, status, role: 'assistant', content: id }) as unknown as ChatMessage;
  const draft = m('d', { step: 'draft', ask: [], autonomy: 'auto' });
  const view = m('v', { step: 'view', of: 'd' });

  it('shows a round as its final answer, or as its draft while no final is done', () => {
    expect(visibleHistory([m('u', null), draft, view, m('f', { step: 'final', of: 'd' })]).map((x) => x.id)).toEqual(['u', 'f']);
    expect(visibleHistory([m('u', null), draft, view, m('f', { step: 'final', of: 'd' }, 'failed')]).map((x) => x.id)).toEqual(['u', 'd', 'f']);
    expect(visibleHistory([m('u', null), draft, view]).map((x) => x.id)).toEqual(['u', 'd']);
  });
});

describe('round storage', () => {
  it('adds the round column to chat messages', () => {
    expect(migrations.map((x) => x.id)).toContain('0037_chat_rounds');
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const columns = (db.prepare('PRAGMA table_info(chat_messages)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(columns).toContain('round');
    expect(columns).toContain('proposal_overflow');
  });
});
