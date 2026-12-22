/**
 * Machine load (System page "Machine load"): CPU and memory of the computer Orqestria runs on,
 * sampled every 2 seconds and kept for five minutes. The machine counts as busy while the
 * average of the last 20 seconds is at or above a threshold in settings, so a short build spike
 * does not hold agents back; while it is busy the provider monitor lets fewer agent processes run.
 *
 * Memory on macOS is read the way Activity Monitor shows it (app, wired and compressed memory),
 * not from os.freemem(), which counts the file cache as used and is near 100% on every Mac.
 */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cpus, freemem, totalmem } from 'node:os';
import type { SettingsStore } from './settings.ts';

export interface LoadReading {
  cpuPercent: number;
  ramUsedBytes: number;
  ramTotalBytes: number;
}

export type LoadSampler = () => Promise<LoadReading>;
export type LoadReason = 'cpu' | 'ram';

export interface LoadSample {
  at: string;
  cpu: number;
  ram: number;
}

export interface LoadStatus {
  current: (LoadReading & { ramPercent: number; at: string }) | null;
  /** Averages the busy decision is made on. */
  average: { cpuPercent: number; ramPercent: number } | null;
  busy: LoadReason[];
  thresholds: { cpuPercent: number; ramPercent: number; maxAgentsWhenBusy: number };
  cores: number;
  intervalSeconds: number;
  windowSeconds: number;
  history: LoadSample[];
}

const INTERVAL_MS = 2000;
const WINDOW_SAMPLES = 10;
const HISTORY_SAMPLES = 150;

const round1 = (n: number) => Math.round(n * 10) / 10;

/** Used memory from `vm_stat` output: app memory (anonymous minus purgeable), wired and compressed. */
export function parseVmStat(text: string): number | null {
  const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
  const pages = (label: string) => Number(new RegExp(`^${label}:\\s+(\\d+)\\.`, 'm').exec(text)?.[1]);
  const used = pages('Anonymous pages') - (pages('Pages purgeable') || 0) + pages('Pages wired down') + (pages('Pages occupied by compressor') || 0);
  return Number.isFinite(pageSize) && Number.isFinite(used) ? used * pageSize : null;
}

function vmStat(): Promise<string> {
  return new Promise((resolve) => {
    execFile('vm_stat', { timeout: 1500 }, (error, stdout) => resolve(error ? '' : stdout));
  });
}

async function usedMemory(total: number): Promise<number> {
  if (process.platform === 'darwin') {
    const used = parseVmStat(await vmStat());
    if (used !== null) return Math.min(used, total);
  } else if (process.platform === 'linux') {
    try {
      const available = Number(/^MemAvailable:\s+(\d+) kB/m.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1]) * 1024;
      if (Number.isFinite(available)) return total - available;
    } catch {
      // no /proc: fall back to os.freemem()
    }
  }
  return total - freemem();
}

/** CPU busy share across all cores since the previous call (the first call: since it was made). */
export function defaultSampler(): LoadSampler {
  const times = () => cpus().reduce((acc, c) => {
    acc.idle += c.times.idle;
    acc.total += c.times.user + c.times.nice + c.times.sys + c.times.irq + c.times.idle;
    return acc;
  }, { idle: 0, total: 0 });
  let previous = times();
  return async () => {
    const next = times();
    const total = next.total - previous.total;
    const idle = next.idle - previous.idle;
    previous = next;
    const ramTotalBytes = totalmem();
    return {
      cpuPercent: total > 0 ? Math.min(100, Math.max(0, (1 - idle / total) * 100)) : 0,
      ramUsedBytes: await usedMemory(ramTotalBytes),
      ramTotalBytes,
    };
  };
}

export class SystemLoadMonitor {
  private readonly settings: SettingsStore;
  private readonly sampler: LoadSampler;
  private readonly samples: LoadSample[] = [];
  private latest: LoadStatus['current'] = null;
  private readonly listeners: Array<() => void> = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(deps: { settings: SettingsStore; sampler?: LoadSampler }) {
    this.settings = deps.settings;
    this.sampler = deps.sampler ?? defaultSampler();
  }

  /** Called after every sample (the provider monitor re-checks agents waiting for the load). */
  onSample(listener: () => void): void {
    this.listeners.push(listener);
  }

  start(): void {
    if (this.timer) return;
    void this.sample();
    this.timer = setInterval(() => void this.sample(), INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async sample(): Promise<void> {
    let reading: LoadReading;
    try {
      reading = await this.sampler();
    } catch {
      return;
    }
    const at = new Date().toISOString();
    const ramPercent = reading.ramTotalBytes > 0 ? (reading.ramUsedBytes / reading.ramTotalBytes) * 100 : 0;
    this.latest = { ...reading, cpuPercent: round1(reading.cpuPercent), ramPercent: round1(ramPercent), at };
    this.samples.push({ at, cpu: this.latest.cpuPercent, ram: this.latest.ramPercent });
    if (this.samples.length > HISTORY_SAMPLES) this.samples.splice(0, this.samples.length - HISTORY_SAMPLES);
    for (const listener of this.listeners) listener();
  }

  private average(): LoadStatus['average'] {
    const recent = this.samples.slice(-WINDOW_SAMPLES);
    if (!recent.length) return null;
    const mean = (pick: (s: LoadSample) => number) => round1(recent.reduce((sum, s) => sum + pick(s), 0) / recent.length);
    return { cpuPercent: mean((s) => s.cpu), ramPercent: mean((s) => s.ram) };
  }

  /** Why the machine is busy right now; empty when it is not. A threshold of 100% never limits. */
  overloaded(): LoadReason[] {
    const average = this.average();
    if (!average) return [];
    const reasons: LoadReason[] = [];
    const cpu = this.settings.get('load.cpuPercent');
    const ram = this.settings.get('load.ramPercent');
    if (cpu < 100 && average.cpuPercent >= cpu) reasons.push('cpu');
    if (ram < 100 && average.ramPercent >= ram) reasons.push('ram');
    return reasons;
  }

  status(): LoadStatus {
    return {
      current: this.latest,
      average: this.average(),
      busy: this.overloaded(),
      thresholds: {
        cpuPercent: this.settings.get('load.cpuPercent'),
        ramPercent: this.settings.get('load.ramPercent'),
        maxAgentsWhenBusy: this.settings.get('load.maxAgentsWhenBusy'),
      },
      cores: cpus().length,
      intervalSeconds: INTERVAL_MS / 1000,
      windowSeconds: (WINDOW_SAMPLES * INTERVAL_MS) / 1000,
      history: [...this.samples],
    };
  }
}
