/** Easing and path maths from ContentTrail multiplayer-cursors.blade.php, extracted so they can be unit-tested. */

export interface Point {
  x: number;
  y: number;
}

/** easeInOutQuad as written inline in animateAiToTask / animateAiDragTask. */
export function easeInOutQuad(p: number): number {
  return p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
}

/** easeOutCubic used by animateAiWorkingPulse. */
export function easeOutCubic(p: number): number {
  return 1 - Math.pow(1 - p, 3);
}

export function lerp(a: Point, b: Point, t: number): Point {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

/** Control points of the S-curve in animateAiToTask (lines 315-319). */
export function sCurveControlPoints(start: Point, end: Point): [Point, Point] {
  return [
    { x: start.x + (end.x - start.x) * 0.3, y: start.y + (end.y - start.y) * 0.8 },
    { x: start.x + (end.x - start.x) * 0.7, y: start.y + (end.y - start.y) * 0.2 },
  ];
}

export function cubicBezier(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const u = 1 - t;
  return {
    x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
    y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y,
  };
}

/** Point on the comment circle (animateAiCommentOnTask lines 543-547). */
export function circlePoint(center: Point, radius: number, progress: number, loops: number): Point {
  const angle = progress * Math.PI * 2 * loops;
  return { x: center.x + radius * Math.cos(angle), y: center.y + radius * Math.sin(angle) };
}

/** Circle radius rule from animateAiCommentOnTask (line 498). */
export function commentCircleRadius(cardWidth: number): number {
  return Math.max(20, Math.min(46, cardWidth / 2 - 8));
}

export function randomBetween(min: number, max: number, random: () => number = Math.random): number {
  return min + random() * (max - min);
}
