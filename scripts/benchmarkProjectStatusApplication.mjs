/** Local microbenchmark. Synthetic clocks skip minute-long waits; CPU/RSS calls and JSON are real. */
import { performance as clock } from 'node:perf_hooks';
import { cpus, platform, arch } from 'node:os';
import { randomBytes } from 'node:crypto';
import { createMetrics } from '../packages/server/src/projectStatus/assets/orqestria-metrics.mjs';

const original = { performance: globalThis.performance, now: Date.now, interval: globalThis.setInterval, clear: globalThis.clearInterval };
let logical = 0, wall = Date.now(), sample;
globalThis.performance = { now: () => logical };
Date.now = () => wall;
globalThis.setInterval = (fn) => { sample = fn; return { unref() {} }; };
globalThis.clearInterval = () => {};
const metrics = createMetrics({ token: randomBytes(32).toString('base64url') });
const samples = [];
try {
  for (let i = 0; i < 5100; i++) {
    logical += 55_000; wall += 55_000;
    metrics.recordDatabase(15);
    const begin = clock.now(); sample(); const elapsed = clock.now() - begin;
    if (i >= 100) samples.push(elapsed);
  }
  const begin = clock.now();
  for (let i = 0; i < 100_000; i++) metrics.recordDatabase(15);
  const dbBatchMs = clock.now() - begin;
  samples.sort((a, b) => a - b);
  console.log(JSON.stringify({
    environment: { node: process.version, platform: platform(), architecture: arch(), cpu: cpus()[0]?.model },
    methodology: '5000 snapshot callbacks after 100 warmups; synthetic scheduling/elapsed clocks; real process.cpuUsage, memoryUsage.rss and JSON serialization. No network and no real app workload.',
    snapshot: { count: samples.length, medianMs: samples[2500], p95Ms: samples[4750], maxMs: samples.at(-1) },
    databaseCounter: { calls: 100_000, totalMs: dbBatchMs },
  }, null, 2));
} finally {
  metrics.close(); globalThis.performance = original.performance; Date.now = original.now;
  globalThis.setInterval = original.interval; globalThis.clearInterval = original.clear;
}
