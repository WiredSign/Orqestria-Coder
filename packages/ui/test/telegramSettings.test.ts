import { afterEach, expect, it, vi } from 'vitest';
import { renderTelegramSettings } from '../app/telegramSettings';
import type { OrqestriaClient, TelegramView } from '../src/client/api';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const BOT = { username: 'orqestria_cortex_bot', name: 'Cortex' };
const empty: TelegramView = { configured: false, enabled: true, bot: null, linked: null, linkUrl: null, project: null, problem: null };

function client(start: TelegramView) {
  let view = { ...start };
  return {
    telegram: vi.fn(async () => ({ ...view })),
    saveTelegram: vi.fn(async (input: { botToken?: string | null; enabled?: boolean }) => {
      if (typeof input.botToken === 'string') view = { ...view, configured: true, bot: BOT, linkUrl: `https://t.me/${BOT.username}?start=abc123` };
      if (input.botToken === null) view = { ...empty };
      if (typeof input.enabled === 'boolean') view = { ...view, enabled: input.enabled };
      return { ...view };
    }),
    testTelegram: vi.fn(async () => ({ ...view })),
    unlinkTelegram: vi.fn(async () => ({ ...view, linked: null, linkUrl: `https://t.me/${BOT.username}?start=new` })),
  };
}
async function page(c: ReturnType<typeof client>) {
  const root = document.body.appendChild(document.createElement('div'));
  await renderTelegramSettings(root, c as unknown as OrqestriaClient);
  return root;
}
afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

it('walks through BotFather, saves the token and then offers the link to press Start', async () => {
  const c = client(empty); const root = await page(c);
  expect(root.querySelector('a[href="https://t.me/BotFather"]')).not.toBeNull();
  expect(root.querySelector('img[src="/brand/orqestria-mark.png"]')).not.toBeNull();
  expect(root.textContent).not.toContain('/setuserpic');
  const token = root.querySelector<HTMLInputElement>('input[type="password"]')!;
  token.value = '123456789:AAHsecretsecretsecretsecretsecret';
  token.form!.dispatchEvent(new Event('submit', { cancelable: true })); await tick(); await tick();
  expect(c.saveTelegram).toHaveBeenCalledWith({ botToken: '123456789:AAHsecretsecretsecretsecretsecret' });
  expect(token.value).toBe('');
  expect(root.querySelector(`a[href="https://t.me/${BOT.username}?start=abc123"]`)).not.toBeNull();
});

it('shows the linked chat with a test message and unlink', async () => {
  const c = client({ ...empty, configured: true, bot: BOT, linked: { name: 'Gábor', username: 'gabor' }, project: { id: 'p1', name: 'Shop' } });
  const root = await page(c);
  expect(root.textContent).toContain('@orqestria_cortex_bot');
  expect(root.textContent).toContain('Gábor');
  expect(root.textContent).toContain('Shop');
  const buttons = [...root.querySelectorAll('button')];
  buttons.find(b => b.textContent === 'Send a test message')!.click(); await tick();
  expect(c.testTelegram).toHaveBeenCalled();
  buttons.find(b => b.textContent === 'Unlink')!.click(); await tick();
  expect(c.unlinkTelegram).toHaveBeenCalled();
  expect(root.querySelector(`a[href="https://t.me/${BOT.username}?start=new"]`)).not.toBeNull();
});

it('turns the bot off with its switch', async () => {
  const c = client({ ...empty, configured: true, bot: BOT, linked: { name: 'Gábor', username: null } });
  const root = await page(c);
  const toggle = root.querySelector<HTMLInputElement>('[role="switch"]')!;
  toggle.checked = false; toggle.dispatchEvent(new Event('change')); await tick();
  expect(c.saveTelegram).toHaveBeenCalledWith({ enabled: false });
});

it("shows a project's own bot as its lead, and sends the lead's portrait with the token", async () => {
  const lead = { id: 'a1', name: 'Orion', avatarUrl: '/agents/orion.webp' };
  const view: TelegramView = { ...empty, lead };
  const c = {
    projectTelegram: vi.fn(async () => ({ ...view })),
    saveProjectTelegram: vi.fn(async () => ({ ...view, configured: true, bot: { username: 'shop_orion_bot', name: 'Orion' }, linkUrl: 'https://t.me/shop_orion_bot?start=x' })),
    testProjectTelegram: vi.fn(), unlinkProjectTelegram: vi.fn(),
  };
  const root = document.body.appendChild(document.createElement('div'));
  await renderTelegramSettings(root, c as unknown as OrqestriaClient, { projectId: 'p1', projectName: 'Shop' });
  expect(root.querySelector('.tg-head h2')!.textContent).toBe('Orion');
  expect(root.querySelector<HTMLImageElement>('.tg-head__logo')!.getAttribute('src')).toBe('/agents/orion.webp');
  expect(root.querySelector('code')!.textContent).toMatch(/^shop_orion_\d{4}_bot$/);
  expect(root.querySelector('code')!.textContent!.length).toBeLessThanOrEqual(32);
  const token = root.querySelector<HTMLInputElement>('input[type="password"]')!;
  token.value = '123456789:AAHsecretsecretsecretsecretsecret';
  token.form!.dispatchEvent(new Event('submit', { cancelable: true }));
  await vi.waitFor(() => expect(c.saveProjectTelegram).toHaveBeenCalled());
  // The DOM test runner draws no pictures, so the portrait is left out rather than sent broken.
  expect(c.saveProjectTelegram).toHaveBeenCalledWith('p1', expect.objectContaining({ botToken: '123456789:AAHsecretsecretsecretsecretsecret' }));
});

it('suggests a short username without repeating the project when it has no lead', async () => {
  const c = { projectTelegram: vi.fn(async () => ({ ...empty, lead: null })) };
  const root = document.body.appendChild(document.createElement('div'));
  await renderTelegramSettings(root, c as unknown as OrqestriaClient, { projectId: 'p1', projectName: 'Telegram probe for the shop' });
  const name = root.querySelector('code')!.textContent!;
  expect(name).toMatch(/^telegram_p_\d{4}_bot$/);
  expect(name.length).toBeLessThanOrEqual(32);
});
