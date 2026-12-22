import { describe, expect, it, vi } from 'vitest';
import { LoadChip } from '../app/loadChip';
import type { LoadSample, SystemLoad } from '../src/client/api';

const GB = 1024 ** 3;

const history = (n: number, cpu: number, ram: number): LoadSample[] =>
  Array.from({ length: n }, (_, i) => ({ at: new Date(Date.UTC(2026, 9, 19, 10, 0, i * 2)).toISOString(), cpu, ram }));

const load = (over: Partial<SystemLoad> = {}): SystemLoad => ({
  current: { cpuPercent: 26.4, ramPercent: 85.2, ramUsedBytes: 40.9 * GB, ramTotalBytes: 48 * GB, at: '2026-10-19T10:01:00.000Z' },
  average: { cpuPercent: 25, ramPercent: 85 },
  busy: [],
  thresholds: { cpuPercent: 85, ramPercent: 90, maxAgentsWhenBusy: 1 },
  cores: 16,
  intervalSeconds: 2,
  windowSeconds: 20,
  history: history(40, 26, 85),
  agents: { running: 2, waiting: 0, maxWhenBusy: 1, limited: false },
  ...over,
});

const part = (chip: LoadChip, metric: 'cpu' | 'ram', sel: string) => chip.el.querySelector(`[data-metric="${metric}"] ${sel}`);

describe('Topbar machine load', () => {
  it('shows CPU and memory with a one-minute trend', () => {
    const chip = new LoadChip({ onOpen: () => undefined });
    chip.update(load());
    expect(part(chip, 'cpu', '.load-chip__value')!.textContent).toBe('26%');
    expect(part(chip, 'ram', '.load-chip__value')!.textContent).toBe('85%');
    // The last minute: 30 samples of 2 seconds.
    expect(part(chip, 'cpu', 'path.load-chip__line')!.getAttribute('d')!.split('L')).toHaveLength(30);
    expect(chip.el.dataset.level).toBe('ok');
    // The name holds the visible words in order, CPU 26% … RAM 85% (WCAG 2.5.3 label in name).
    expect(chip.el.textContent).toBe('CPU 26%RAM 85%');
    expect(chip.el.getAttribute('aria-label')).toBe('Machine load: CPU 26%, RAM 85% (40.9 of 48 GB). Normal. Open the System page.');
  });

  it('marks the busy machine and the metric over its limit', () => {
    const chip = new LoadChip({ onOpen: () => undefined });
    chip.update(load({ busy: ['ram'], agents: { running: 1, waiting: 3, maxWhenBusy: 1, limited: true } }));
    expect(chip.el.dataset.level).toBe('busy');
    expect(chip.el.querySelector('[data-metric="ram"]')!.classList.contains('is-over')).toBe(true);
    expect(chip.el.querySelector('[data-metric="cpu"]')!.classList.contains('is-over')).toBe(false);
    expect(chip.el.querySelector('.load-chip__alert')).not.toBeNull();
    expect(chip.el.getAttribute('aria-label')).toContain('Busy: memory over 90%, 3 agents waiting.');
  });

  it('opens the System page', () => {
    const onOpen = vi.fn();
    const chip = new LoadChip({ onOpen });
    chip.update(load());
    chip.el.click();
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it('shows a dash before the first reading', () => {
    const chip = new LoadChip({ onOpen: () => undefined });
    chip.update(load({ current: null, average: null, history: [] }));
    expect(part(chip, 'cpu', '.load-chip__value')!.textContent).toBe('—');
    expect(part(chip, 'cpu', 'path.load-chip__line')!.getAttribute('d')).toBe('');
    expect(chip.el.getAttribute('aria-label')).toBe('Machine load: CPU, RAM: no reading yet. Open the System page.');
  });
});
