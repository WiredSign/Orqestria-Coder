import { describe, expect, it } from 'vitest';
import {
  circlePoint,
  commentCircleRadius,
  cubicBezier,
  easeInOutQuad,
  easeOutCubic,
  sCurveControlPoints,
} from '../src/presence/math';

describe('presence math (ported from multiplayer-cursors.blade.php)', () => {
  it('easings start at 0, end at 1 and are monotonic', () => {
    for (const ease of [easeInOutQuad, easeOutCubic]) {
      expect(ease(0)).toBe(0);
      expect(ease(1)).toBe(1);
      let previous = -1;
      for (let p = 0; p <= 1; p += 0.05) {
        const v = ease(p);
        expect(v).toBeGreaterThanOrEqual(previous);
        previous = v;
      }
    }
    expect(easeInOutQuad(0.5)).toBeCloseTo(0.5);
  });

  it('S-curve bezier passes through its start and end points', () => {
    const start = { x: 900, y: 50 };
    const end = { x: 120, y: 400 };
    const [cp1, cp2] = sCurveControlPoints(start, end);
    expect(cp1).toEqual({ x: 900 + (120 - 900) * 0.3, y: 50 + 350 * 0.8 });
    expect(cubicBezier(start, cp1, cp2, end, 0)).toEqual(start);
    const last = cubicBezier(start, cp1, cp2, end, 1);
    expect(last.x).toBeCloseTo(end.x);
    expect(last.y).toBeCloseTo(end.y);
  });

  it('comment circle returns to its entry point after whole loops', () => {
    const c = { x: 100, y: 100 };
    const entry = circlePoint(c, 30, 0, 2);
    const end = circlePoint(c, 30, 1, 2);
    expect(entry).toEqual({ x: 130, y: 100 });
    expect(end.x).toBeCloseTo(130);
    expect(end.y).toBeCloseTo(100);
  });

  it('clamps the circle radius like the source (20..46)', () => {
    expect(commentCircleRadius(20)).toBe(20);
    expect(commentCircleRadius(300)).toBe(46);
    expect(commentCircleRadius(80)).toBe(32);
  });
});
