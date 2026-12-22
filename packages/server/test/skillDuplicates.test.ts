import { afterEach, describe, expect, it } from 'vitest';
import type { Runtime } from '../src/runtime.ts';
import { jaccard, jaccardAtLeast, shingles } from '../src/text.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const words = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `word${i + from}`);

describe('jaccardAtLeast', () => {
  it('answers what jaccard >= threshold answers, stopping early or not', () => {
    const base = words(100);
    const texts = [
      base,
      base.map((w, i) => (i === 50 ? 'changed' : w)),
      base.map((w, i) => (i % 10 === 0 ? 'changed' : w)),
      base.slice(0, 90),
      words(100, 5),
      words(100, 1000),
      [],
      ['one'],
    ].map((list) => shingles(list.join(' ')));
    for (const a of texts) {
      for (const b of texts) {
        for (const threshold of [0, 0.5, 0.85, 0.9, 1]) {
          expect(jaccardAtLeast(a, b, threshold), `${a.size}/${b.size} at ${threshold}`).toBe(jaccard(a, b) >= threshold);
        }
      }
    }
  });
});

describe('The skill catalog', () => {
  it('marks near-identical skills as duplicates of each other, in catalog order', () => {
    dir = scratchDir();
    const rt = makeRuntime(dir, {}, { skillHomeDir: `${dir}/skill-home` });
    runtimes.push(rt);
    const body = `# Rules\n\n${words(100).join(' ')}`;
    const a = rt.skills.create({ name: 'alpha-rules', description: 'Use when writing the alpha rules of the service', body }, 'u');
    const b = rt.skills.create({ name: 'beta-rules', description: 'Use when writing the beta rules of the service', body: body.replace('word50', 'changed') }, 'u');
    const c = rt.skills.create({ name: 'gamma-rules', description: 'Use when writing the gamma rules of the service', body: `# Other\n\n${words(100, 1000).join(' ')}` }, 'u');
    const d = rt.skills.create({ name: 'delta-rules', description: 'Use when writing the delta rules of the service', body: body.replace('word10', 'other') }, 'u');
    const duplicates = new Map(rt.skills.list().map((s) => [s.id, s.duplicates]));
    expect(duplicates.get(a.id)).toEqual([b.id, d.id]);
    // beta and delta each differ from alpha in one word, so from each other in two: 0.85, under 0.9.
    expect(duplicates.get(b.id)).toEqual([a.id]);
    expect(duplicates.get(d.id)).toEqual([a.id]);
    expect(duplicates.get(c.id)).toEqual([]);
  });
});
