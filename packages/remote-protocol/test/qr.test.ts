import { describe, expect, it } from 'vitest';
import { encodeQrMatrix, renderQrSvg } from '../src/qr.ts';

describe('offline ISO/IEC 18004 QR SVG encoder', () => {
  it('encodes pairing URLs with #pk fragment into valid QR matrices with finder patterns and renders crisp SVG', () => {
    const url = 'https://orqestria.com/account/remote/pair/ch_01JBM8K3Q9W4Z7X6Y5V2N1#pk=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ';
    const matrix = encodeQrMatrix(url);
    expect(matrix.size).toBeGreaterThanOrEqual(21);
    expect((matrix.size - 17) % 4).toBe(0);

    // Top-left, top-right, bottom-left 7x7 finder corners are always dark at (0,0), (6,6), (0, size-1), (size-1, 0)
    expect(matrix.get(0, 0)).toBe(true);
    expect(matrix.get(6, 6)).toBe(true);
    expect(matrix.get(3, 3)).toBe(true);
    expect(matrix.get(1, 1)).toBe(false);
    expect(matrix.get(0, matrix.size - 1)).toBe(true);
    expect(matrix.get(matrix.size - 1, 0)).toBe(true);

    const svg = renderQrSvg(url);
    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg).toContain('<path ');
  });
});
