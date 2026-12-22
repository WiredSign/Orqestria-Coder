import { afterEach, expect, it, vi } from 'vitest';
import { openAllFunctions, initPowerButton } from '../app/allFunctions';
import indexHtml from '../app/index.html?raw';
import { ApiError } from '../src/client/api';

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });
it('lists every menu, including hidden settings, filters groups and navigates', () => {
  document.body.innerHTML = indexHtml.match(/<aside[\s\S]*?<\/aside>/)![0];
  const nav = document.querySelector('nav')!;
  const dialog = openAllFunctions(nav);
  expect(dialog.querySelectorAll('a')).toHaveLength(nav.querySelectorAll('a').length);
  expect(dialog.querySelector('a[href="#/system"]')).not.toBeNull();
  const search = dialog.querySelector('input')!;
  search.value = 'Workflows'; search.dispatchEvent(new Event('input'));
  expect([...dialog.querySelectorAll('a')].filter(a => !a.hidden).map(a => a.getAttribute('href'))).toEqual(['#/workflows']);
  dialog.querySelector<HTMLAnchorElement>('a[href="#/workflows"]')!.click();
  expect(dialog.isConnected).toBe(false);
});
it('reflects confirmed power state and leaves errors visible without pretending success', async () => {
  const app = document.createElement('div');
  app.innerHTML = '<button id="runtime-power"></button><p id="runtime-power-error"></p>';
  document.body.append(app);
  const api = { power: vi.fn().mockResolvedValue({ enabled: true }), setPower: vi.fn().mockRejectedValue(new Error('Offline')) };
  const follow = initPowerButton(app, api);
  await follow.refresh();
  const button = app.querySelector<HTMLButtonElement>('button')!;
  expect(button.getAttribute('aria-checked')).toBe('true');
  button.click(); await vi.waitFor(() => expect(button.disabled).toBe(false));
  expect(app.dataset.power).toBe('on');
  expect(app.querySelector('p')!.textContent).toBe('Offline');
  api.setPower.mockResolvedValue({ enabled: false });
  button.click(); await vi.waitFor(() => expect(app.dataset.power).toBe('off'));
  expect(button.getAttribute('aria-checked')).toBe('false');
});

it('turns into a connection warning only while live updates stay lost, and back to power once they return', async () => {
  vi.useFakeTimers();
  try {
    const app = document.createElement('div');
    app.innerHTML = '<button id="runtime-power"></button><p id="runtime-power-error"></p>';
    document.body.append(app);
    const api = { power: vi.fn().mockResolvedValue({ enabled: true }), setPower: vi.fn().mockResolvedValue({ enabled: false }) };
    const power = initPowerButton(app, api);
    await power.refresh();
    const button = app.querySelector<HTMLButtonElement>('button')!;

    // A short drop that heals by itself changes nothing on screen.
    power.setConnection('reconnecting');
    await vi.advanceTimersByTimeAsync(1_000);
    power.setConnection('open');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(button.dataset.connection).toBeUndefined();
    expect(button.title).toBe('Automation is on. Turn off all runs.');

    power.setConnection('reconnecting');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(button.dataset.connection).toBe('lost');
    expect(button.title).toBe('Orqestria is not receiving live updates. It keeps reconnecting on its own; if this stays, restart Orqestria.');
    expect(button.getAttribute('aria-label')).toBe(button.title);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    button.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.setPower).not.toHaveBeenCalled();

    // Back online, it reads the state again: automation may have changed meanwhile.
    api.power.mockResolvedValue({ enabled: false });
    power.setConnection('open');
    await vi.advanceTimersByTimeAsync(0);
    expect(button.dataset.connection).toBeUndefined();
    expect(button.hasAttribute('aria-disabled')).toBe(false);
    expect(app.dataset.power).toBe('off');
    expect(button.title).toBe('Automation is off. Turn on.');
  } finally {
    vi.useRealTimers();
  }
});

it('has no separate live-updates dot in the top bar', () => {
  expect(indexHtml).not.toContain('stream-status');
});

const unreachable = () => new ApiError(0, 'runtime_unreachable', 'Orqestria is not answering.', null);

it('says nothing about a background read the runtime missed: the button warns and reads again by itself', async () => {
  vi.useFakeTimers();
  try {
    const app = document.createElement('div');
    app.innerHTML = '<button id="runtime-power"></button><p id="runtime-power-error" hidden></p>';
    document.body.append(app);
    const api = { power: vi.fn().mockRejectedValue(unreachable()), setPower: vi.fn() };
    const power = initPowerButton(app, api);
    await power.refresh();
    const button = app.querySelector<HTMLButtonElement>('button')!;
    const toast = app.querySelector<HTMLElement>('p')!;

    expect(toast.hidden).toBe(true);
    expect(button.dataset.connection).toBe('lost');
    expect(button.disabled).toBe(false); // focusable, so its tooltip still tells what is wrong
    expect(button.getAttribute('aria-disabled')).toBe('true');

    api.power.mockResolvedValue({ enabled: true });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(button.dataset.connection).toBeUndefined();
    expect(button.title).toBe('Automation is on. Turn off all runs.');
    expect(toast.hidden).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('keeps a real read error visible, since it is not a connection that heals by itself', async () => {
  const app = document.createElement('div');
  app.innerHTML = '<button id="runtime-power"></button><p id="runtime-power-error" hidden></p>';
  document.body.append(app);
  const api = { power: vi.fn().mockRejectedValue(new ApiError(500, 'internal', 'The power state could not be read.', null)), setPower: vi.fn() };
  await initPowerButton(app, api).refresh();
  expect(app.querySelector('p')!.hidden).toBe(false);
  expect(app.querySelector('p')!.textContent).toBe('The power state could not be read.');
  expect(app.querySelector('button')!.dataset.connection).toBeUndefined();
});

it('shows a failed click until a later read succeeds, and makes that read by itself when the runtime was gone', async () => {
  vi.useFakeTimers();
  try {
    const app = document.createElement('div');
    app.innerHTML = '<button id="runtime-power"></button><p id="runtime-power-error" hidden></p>';
    document.body.append(app);
    const api = { power: vi.fn().mockResolvedValue({ enabled: true }), setPower: vi.fn().mockRejectedValue(unreachable()) };
    const power = initPowerButton(app, api);
    await power.refresh();
    const button = app.querySelector<HTMLButtonElement>('button')!;
    const toast = app.querySelector<HTMLElement>('p')!;

    api.power.mockRejectedValue(unreachable());
    button.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(toast.hidden).toBe(false);
    expect(toast.textContent).toBe('Orqestria is not answering.');
    expect(button.dataset.connection).toBe('lost');

    api.power.mockResolvedValue({ enabled: true });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(toast.hidden).toBe(true);
    expect(button.dataset.connection).toBeUndefined();
    expect(app.dataset.power).toBe('on');
  } finally {
    vi.useRealTimers();
  }
});
