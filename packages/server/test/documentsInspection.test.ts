import { describe, expect, it } from 'vitest';
import { compileDocument } from '../src/documents/engine.ts';
import { inspectPdf } from '../src/documents/inspect.ts';

describe('PDF Studio actual PDF inspection', () => {
  it('rasterizes the final PDF and extracts accents and numbers from each page', async () => {
    const { pdf } = await compileDocument({ entry: 'main.typ', sources: { 'main.typ': '#set text(font: "Source Sans 3")\nÁrvíztűrő 42\n#pagebreak()\nÜberblick 73\n#rect(width: 50mm, height: 20mm, fill: rgb("#123456"))' } });
    const result = await inspectPdf(pdf);
    expect(result.pages).toHaveLength(2);
    expect(result.pages[0]!.text).toContain('Árvíztűrő 42');
    expect(result.pages[1]!.text).toContain('Überblick 73');
    expect(result.pages.every(p => p.png.subarray(1, 4).toString() === 'PNG' && p.width > 500)).toBe(true);
  }, 45_000);

  it('refuses invalid PDFs and excessive page counts instead of reporting successful inspection', async () => {
    await expect(inspectPdf(Buffer.from('not a PDF'))).rejects.toMatchObject({ code: 'validation_error' });
    const { pdf } = await compileDocument({ entry: 'main.typ', sources: { 'main.typ': '#set text(font: "Source Sans 3")\nOne #pagebreak() Two' } });
    await expect(inspectPdf(pdf, { maxPages: 1 })).rejects.toMatchObject({ code: 'validation_error' });
  }, 45_000);
});
