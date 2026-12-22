import { describe, expect, it, vi } from 'vitest';
import { renderSettingsProposal } from '../app/hubSettingsProposal';
import type { ChatMessage, OrqestriaClient, SettingsProposal } from '../src/client/api';

const DEFAULTS = { ownRules: '', maxRoundsPerQuestion: 2, consultsByWeight: { light: 1, normal: 3, heavy: 5 }, reserveShare: 0.2 };

const proposal = (over: Partial<SettingsProposal> = {}): SettingsProposal => ({
  kind: 'settings',
  dynamic: { reset: false, expectedRevision: 0, reason: 'Hard questions need a third round.', before: DEFAULTS, after: { ...DEFAULTS, maxRoundsPerQuestion: 3, reserveShare: 0.3 } },
  board: { changes: { reviewColumn: false }, before: { reviewColumn: true } },
  applied: false,
  dismissed: false,
  ...over,
});

const message = (settingsProposal: SettingsProposal): ChatMessage => ({
  id: 'm1', conversationId: 'c1', role: 'assistant', author: 'Leo', agentId: 'a1', content: 'The change is on a card for you.', status: 'done', error: null,
  provider: 'codex', model: null, skillId: null, proposals: [], settingsProposal, invitedBy: null, effort: null, createdAt: '', completedAt: '',
}) as ChatMessage;

const deps = (client: Partial<OrqestriaClient> = {}) => ({ client: client as OrqestriaClient, onChange: vi.fn(), toast: vi.fn() });

describe('settings change card in the Agent Hub', () => {
  it('shows each change from what it is now to what it becomes, with the reason, and changes nothing until applied', () => {
    const card = renderSettingsProposal(message(proposal()), deps());
    const text = card.textContent ?? '';
    expect(text).toContain('Rounds per question');
    expect(text).toContain('2 → 3');
    expect(text).toContain('Reserve share (%)');
    expect(text).toContain('20 → 30');
    expect(text).toContain('Review column');
    expect(text).toContain('On → Off');
    expect(text).toContain('Hard questions need a third round.');
    expect(text).not.toContain('Consults');
    expect([...card.querySelectorAll('button')].map((button) => button.textContent)).toEqual(['Dismiss', 'Apply']);
  });

  it('names a reset to the built-in settings', () => {
    const card = renderSettingsProposal(message(proposal({ dynamic: { ...proposal().dynamic!, reset: true }, board: undefined })), deps());
    expect(card.textContent).toContain('Reset to the built-in');
  });

  it('applies through the client and hands back the updated message', async () => {
    const applied = message(proposal({ applied: true }));
    const client = { applySettingsProposal: vi.fn(async () => applied) };
    const d = deps(client);
    const card = renderSettingsProposal(message(proposal()), d);
    [...card.querySelectorAll('button')].find((button) => button.textContent === 'Apply')!.click();
    await vi.waitFor(() => expect(d.onChange).toHaveBeenCalledWith(applied));
    expect(client.applySettingsProposal).toHaveBeenCalledWith('m1');
  });

  it('says when it was applied or dismissed, with no buttons left', () => {
    const applied = renderSettingsProposal(message(proposal({ applied: true })), deps());
    expect(applied.querySelectorAll('button')).toHaveLength(0);
    expect(applied.textContent).toContain('Applied.');
    const dismissed = renderSettingsProposal(message(proposal({ dismissed: true })), deps());
    expect(dismissed.getAttribute('role')).toBe('status');
    expect(dismissed.textContent).toBe('Proposed settings change dismissed.');
  });
});

it('shows ticket changes and acknowledges exactly the displayed stored status and fingerprint', async () => {
  const errorTicket = { ticketId: 'ticket-1', before: 'open', after: 'ignored', expectedFingerprint: 'f'.repeat(64), reason: 'Duplicate report' } as const;
  const client = { applySettingsProposal: vi.fn(async () => message(proposal({ applied: true, errorTicket }))) };
  const card = renderSettingsProposal(message(proposal({ errorTicket })), deps(client));
  expect(card.textContent).toContain('ticket-1');
  expect(card.textContent).toContain('open → ignored');
  expect(card.textContent).toContain('Duplicate report');
  card.querySelector<HTMLButtonElement>('.hub-agent__create')!.click();
  await vi.waitFor(() => expect(client.applySettingsProposal).toHaveBeenCalledWith('m1', { errorTicket: { ticketId: 'ticket-1', status: 'ignored', expectedFingerprint: 'f'.repeat(64) } }));
});
