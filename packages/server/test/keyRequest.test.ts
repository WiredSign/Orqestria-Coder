import { describe, expect, it } from 'vitest';
import { extractKeyRequest, KEY_REQUEST_FENCE } from '../src/workflow/keyRequest.ts';

const fence = (body: string) => `I need a key.\n\`\`\`${KEY_REQUEST_FENCE}\n${body}\n\`\`\``;

describe('a lead asking for a project key', () => {
  it('reads one name or several, with the reason', () => {
    expect(extractKeyRequest(fence('{"name": "STRIPE_KEY", "reason": "Charging cards"}'))).toEqual({ names: ['STRIPE_KEY'], reason: 'Charging cards' });
    expect(extractKeyRequest(fence('{"names": ["STRIPE_KEY", "STRIPE_WEBHOOK_SECRET"], "reason": "Payments"}'))).toEqual({ names: ['STRIPE_KEY', 'STRIPE_WEBHOOK_SECRET'], reason: 'Payments' });
  });

  it('the last block counts', () => {
    expect(extractKeyRequest(`${fence('{"name": "FIRST_KEY"}')}\n${fence('{"name": "SECOND_KEY"}')}`)).toEqual({ names: ['SECOND_KEY'], reason: '' });
  });

  it('drops names that cannot be variables, keeps at most five, ignores a broken block', () => {
    expect(extractKeyRequest(fence('{"names": ["stripe key", "OK_KEY", "1BAD"]}'))).toEqual({ names: ['OK_KEY'], reason: '' });
    expect(extractKeyRequest(fence('{"names": ["A1", "A2", "A3", "A4", "A5", "A6"]}'))!.names).toHaveLength(5);
    expect(extractKeyRequest(fence('{"names": ["bad name"]}'))).toBeNull();
    expect(extractKeyRequest(fence('not json'))).toBeNull();
    expect(extractKeyRequest('No block here')).toBeNull();
  });
});
