import { describe, expect, it, vi } from 'vitest';
import { loadCard } from '../app/systemLoad';
import type { OrqestriaClient, SystemLoad } from '../src/client/api';

const GB = 1024 ** 3;

const load = (over: Partial<SystemLoad> = {}): SystemLoad => ({
  current: { cpuPercent: 92.4, ramPercent: 60, ramUsedBytes: 28.8 * GB, ramTotalBytes: 48 * GB, at: '2026-10-19T10:00:10.000Z' },
  average: { cpuPercent: 88.1, ramPercent: 59.5 },
  busy: ['cpu'],
  thresholds: { cpuPercent: 85, ramPercent: 90, maxAgentsWhenBusy: 1 },
  cores: 12,
  intervalSeconds: 2,
  windowSeconds: 20,
  history: [
    { at: '2026-10-19T10:00:06.000Z', cpu: 70, ram: 59 },
    { at: '2026-10-19T10:00:08.000Z', cpu: 81, ram: 59.5 },
    { at: '2026-10-19T10:00:10.000Z', cpu: 92.4, ram: 60 },
  ],
  agents: { running: 1, waiting: 2, maxWhenBusy: 1, limited: true },
  ...over,
});

const metric = (card: HTMLElement, name: 'cpu' | 'ram', part: string) => card.querySelector(`[data-metric="${name}"] ${part}`);

describe('Machine load card', () => {
  it('shows CPU and memory, why the machine is busy and how many agents wait', () => {
    const card = loadCard({} as OrqestriaClient, load());
    expect(metric(card, 'cpu', '.load-value')!.textContent).toBe('92%');
    expect(metric(card, 'ram', '.load-value')!.textContent).toBe('60%');
    expect(card.textContent).toContain('28.8 of 48 GB');
    expect(card.querySelector('.load-status')!.textContent).toBe('Busy: CPU');
    expect(card.textContent).toContain('1 agent running, 2 waiting');
    expect(card.textContent).toContain('at most 1 at a time');
  });

  it('reads Normal while nothing is over its limit', () => {
    const card = loadCard({} as OrqestriaClient, load({ busy: [], agents: { running: 3, waiting: 0, maxWhenBusy: 1, limited: false } }));
    expect(card.querySelector('.load-status')!.textContent).toBe('Normal');
    expect(card.textContent).toContain('3 agents running');
  });

  it('moves the limit line while a slider is dragged and saves only that setting when let go', async () => {
    const update = vi.fn(async () => ({}));
    const card = loadCard({ updateSettings: update } as unknown as OrqestriaClient, load());
    const cpu = card.querySelector('input[name="load.cpuPercent"]') as HTMLInputElement;
    expect(cpu.value).toBe('85');
    cpu.value = '70';
    cpu.dispatchEvent(new Event('input'));
    expect(metric(card, 'cpu', '.load-limit-label')!.textContent).toBe('limit 70%');
    expect(update).not.toHaveBeenCalled();
    cpu.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 0));
    expect(update).toHaveBeenCalledWith({ 'load.cpuPercent': 70 });
  });

  it('puts the slider and the limit line back when saving fails', async () => {
    const update = vi.fn(async () => {
      throw new Error('Origin not allowed');
    });
    const card = loadCard({ updateSettings: update } as unknown as OrqestriaClient, load());
    const cpu = card.querySelector('input[name="load.cpuPercent"]') as HTMLInputElement;
    cpu.value = '11';
    cpu.dispatchEvent(new Event('input'));
    cpu.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 0));
    expect(cpu.value).toBe('85');
    expect(metric(card, 'cpu', '.load-limit-label')!.textContent).toBe('limit 85%');
    expect(card.querySelector('[role="alert"]')!.textContent).toBe('Origin not allowed');
  });

  it('reads out the samples one by one from the keyboard', () => {
    const card = loadCard({} as OrqestriaClient, load());
    const chart = metric(card, 'cpu', '.load-chart') as HTMLElement;
    expect(chart.tabIndex).toBe(0);
    chart.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
    expect(metric(card, 'cpu', '.load-tip strong')!.textContent).toBe('81%');
    chart.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
    expect(metric(card, 'cpu', '.load-tip strong')!.textContent).toBe('70%');
  });

  it('says so when there is no reading yet', () => {
    const card = loadCard({} as OrqestriaClient, load({ current: null, average: null, history: [], busy: [] }));
    expect(metric(card, 'cpu', '.load-value')!.textContent).toBe('—');
  });
});
