import { describe, expect, it } from 'vitest';
import { compileDocument } from '../src/documents/engine.ts';

describe('PDF Studio compiler', () => {
  it('compiles a freeform, multifile Hungarian report with vector charts into a real PDF', async () => {
    const result = await compileDocument({ entry: 'main.typ', sources: {
      'main.typ': '#set text(font: "Source Sans 3")\n#set page(paper: "a4")\n= Árvíztűrő tükörfúrógép\n#include "sections/chart.typ"',
      'sections/chart.typ': '#let values = (20, 40, 60)\n#for value in values [#rect(width: value * 1mm, height: 8mm, fill: blue) #value #linebreak()]',
    } });
    expect(result.pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(result.pdf.length).toBeGreaterThan(2000);
    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  }, 30_000);

  it('returns compiler diagnostics without inventing a PDF for invalid source', async () => {
    await expect(compileDocument({ entry: 'main.typ', sources: { 'main.typ': '#unknown-function()' } })).rejects.toMatchObject({ code: 'validation_error' });
  }, 30_000);

  it('cannot read host files or download missing packages from freeform Typst', async () => {
    for (const source of ['#read("/etc/passwd")', '#read("../../../etc/passwd")', '#import "@preview/not-shipped:1.0.0": *']) {
      await expect(compileDocument({ entry: 'main.typ', sources: { 'main.typ': source } })).rejects.toMatchObject({ code: 'validation_error' });
    }
  }, 30_000);

  it('rejects unsafe names, source/asset collisions and excessive input before compiling', async () => {
    for (const name of ['../secret.typ', '/tmp/main.typ', 'a/../../secret.typ', 'a\\b.typ', '__proto__', 'a//b.typ']) {
      await expect(compileDocument({ entry: name, sources: { [name]: 'Hello' } })).rejects.toMatchObject({ code: 'validation_error' });
    }
    await expect(compileDocument({ entry: 'main.typ', sources: { 'main.typ': 'x'.repeat(2_100_000) } })).rejects.toMatchObject({ code: 'validation_error' });
    await expect(compileDocument({ entry: 'main.typ', sources: { 'main.typ': 'x' }, assets: { 'main.typ': Buffer.from('x') } })).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('bounds a compiler job and stops cancelled work', async () => {
    await expect(compileDocument({ entry: 'main.typ', sources: { 'main.typ': 'A valid document whose deadline expires during worker startup.' } }, { timeoutMs: 1 })).rejects.toMatchObject({ code: 'conflict' });
    const controller = new AbortController(); controller.abort();
    await expect(compileDocument({ entry: 'main.typ', sources: { 'main.typ': 'Hello' } }, { signal: controller.signal })).rejects.toMatchObject({ code: 'conflict' });
  }, 10_000);
});
