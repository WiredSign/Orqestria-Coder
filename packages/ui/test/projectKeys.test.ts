/**
 * Project keys in the UI (app/projectKeys.ts): the card a blocked task shows when its agent needs a
 * key, and the Keys tile on the Integrations page. The client is a fake; no value is ever shown.
 */
import { describe, expect, it, vi } from 'vitest';
import { keyAskCard, renderKeysTile } from '../app/projectKeys';
import type { OrqestriaClient } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));

function fakeClient(names: string[] = []) {
  const stored = new Set(names);
  return {
    projectKeys: vi.fn(async () => ({ names: [...stored].sort() })),
    setProjectKey: vi.fn(async (_projectId: string, name: string) => { stored.add(name); return {}; }),
    removeProjectKey: vi.fn(async (_projectId: string, name: string) => { stored.delete(name); return {}; }),
  };
}

describe('the ask card in a blocked task', () => {
  it('has one password field per name and saves the filled ones', async () => {
    const client = fakeClient();
    const saved = vi.fn();
    const card = keyAskCard(client as unknown as OrqestriaClient, 'p1', ['STRIPE_KEY', 'STRIPE_WEBHOOK_SECRET'], saved);
    const inputs = [...card.querySelectorAll<HTMLInputElement>('input')];
    expect(inputs.map((i) => i.type)).toEqual(['password', 'password']);
    expect(card.textContent).toContain('STRIPE_KEY');
    inputs[0]!.value = 'sk_live_123456789';
    card.querySelector<HTMLButtonElement>('button')!.click();
    await tick(); await tick();
    expect(client.setProjectKey).toHaveBeenCalledTimes(1);
    expect(client.setProjectKey).toHaveBeenCalledWith('p1', 'STRIPE_KEY', 'sk_live_123456789');
    expect(inputs[0]!.value).toBe('');
    expect(saved).toHaveBeenCalled();
  });

  it('saves nothing while every field is empty', async () => {
    const client = fakeClient();
    const card = keyAskCard(client as unknown as OrqestriaClient, 'p1', ['STRIPE_KEY'], vi.fn());
    card.querySelector<HTMLButtonElement>('button')!.click();
    await tick();
    expect(client.setProjectKey).not.toHaveBeenCalled();
  });
});

describe('the Keys tile', () => {
  it('is not there while the project has no key', () => {
    expect(renderKeysTile(fakeClient() as unknown as OrqestriaClient, 'p1', [])).toBeNull();
  });

  it('lists the names, replaces a value and removes a key, never showing one', async () => {
    const client = fakeClient(['DATABASE_URL', 'STRIPE_KEY']);
    const tile = renderKeysTile(client as unknown as OrqestriaClient, 'p1', ['DATABASE_URL', 'STRIPE_KEY'])!;
    document.body.append(tile);
    expect([...tile.querySelectorAll('code')].map((c) => c.textContent)).toEqual(['DATABASE_URL', 'STRIPE_KEY']);
    const row = tile.querySelectorAll('li')[1]!;
    const input = row.querySelector<HTMLInputElement>('input')!;
    expect(input.type).toBe('password');
    input.value = 'sk_live_new_value';
    row.querySelector<HTMLButtonElement>('button.int-keys__save')!.click();
    await tick(); await tick();
    expect(client.setProjectKey).toHaveBeenCalledWith('p1', 'STRIPE_KEY', 'sk_live_new_value');
    expect(tile.textContent).not.toContain('sk_live_new_value');
    tile.querySelectorAll('li')[0]!.querySelector<HTMLButtonElement>('button.int-keys__remove')!.click();
    await tick(); await tick();
    expect(client.removeProjectKey).toHaveBeenCalledWith('p1', 'DATABASE_URL');
    expect([...tile.querySelectorAll('code')].map((c) => c.textContent)).toEqual(['STRIPE_KEY']);
    tile.remove();
  });
});
