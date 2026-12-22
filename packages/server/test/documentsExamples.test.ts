import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compileDocument, DOCUMENT_ASSETS } from '../src/documents/engine.ts';
import { inspectPdf } from '../src/documents/inspect.ts';

describe('bundled PDF design examples', () => {
  for (const [name, count] of [['report', 2], ['brochure', 2], ['charts', 1], ['research', 3]] as const) {
    it(`${name} compiles with its pinned libraries, embedded fonts and intended page count`, async () => {
      const source = await readFile(join(DOCUMENT_ASSETS, 'examples', `${name}.typ`), 'utf8');
      const result = await compileDocument({ entry: 'main.typ', sources: { 'main.typ': source } });
      expect(result.diagnostics).toEqual([]);
      const { pages } = await inspectPdf(result.pdf);
      expect(pages).toHaveLength(count); expect(pages.every(page => page.png.length > 5000 && page.text.length > 60)).toBe(true);
      if (name === 'report') expect(pages.map(p => p.text).join(' ')).toContain('Árvíztűrő');
    }, 60_000);
  }
});
