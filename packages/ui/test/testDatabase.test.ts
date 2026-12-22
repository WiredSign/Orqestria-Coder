/**
 * The approval of a test database in the UI (app/testDatabase.ts): the card a blocked task shows
 * when its tests empty the one database they name. The client is a fake.
 */
import { describe, expect, it, vi } from 'vitest';
import { testDatabaseCard } from '../app/testDatabase';
import { ApiError, type OrqestriaClient } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));
const database = { connection: 'pgsql', database: 'shop_test' };

describe('the approval card in a blocked task', () => {
  it('approves exactly the database the block names and tells the task', async () => {
    const client = { approveTestDatabase: vi.fn(async () => ({})) };
    const approved = vi.fn();
    const card = testDatabaseCard(client as unknown as OrqestriaClient, 'p1', database, approved);
    expect(card.textContent).toContain('The database your application itself uses cannot be approved.');
    const button = card.querySelector<HTMLButtonElement>('button')!;
    expect(button.textContent).toBe('Approve as test database');
    button.click();
    await tick(); await tick();
    expect(client.approveTestDatabase).toHaveBeenCalledWith('p1', database);
    expect(approved).toHaveBeenCalledTimes(1);
  });

  it('shows the runtime\'s refusal and approves nothing', async () => {
    const refusal = new ApiError(422, 'validation_error', '“shop” is the database this project itself uses, so the tests may not empty it.', undefined);
    const client = { approveTestDatabase: vi.fn(async () => { throw refusal; }) };
    const approved = vi.fn();
    const card = testDatabaseCard(client as unknown as OrqestriaClient, 'p1', { connection: 'pgsql', database: 'shop' }, approved);
    card.querySelector<HTMLButtonElement>('button')!.click();
    await tick(); await tick();
    expect(card.querySelector('[role="alert"]')!.textContent).toContain('the database this project itself uses');
    expect(approved).not.toHaveBeenCalled();
    expect(card.querySelector<HTMLButtonElement>('button')!.disabled).toBe(false);
  });
});
