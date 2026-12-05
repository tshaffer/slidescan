/** Small plane-geometry helpers for slide-area detection. Pure functions. */

export interface Point {
  x: number;
  y: number;
}

/** Convex hull (Andrew's monotone chain), counter-clockwise, no repeated end point. */
export function convexHull(points: Point[]): Point[] {
  if (points.length < 3) return [...points];
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o: Point, a: Point, b: Point) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: Point[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Point[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) upper.pop();
    upper.push(p);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

export interface RotatedRect {
  center: Point;
  /** Length along the rectangle's own x axis (the axis at `angle`). */
  width: number;
  height: number;
  /** Degrees, in (-45, 45]: the smallest rotation that makes the rectangle axis-aligned. */
  angle: number;
}

/**
 * Minimum-area enclosing rectangle of a convex hull (rotating calipers: the
 * optimum has one side flush with a hull edge).
 */
export function minAreaRect(hull: Point[]): RotatedRect {
  if (hull.length === 0) return { center: { x: 0, y: 0 }, width: 0, height: 0, angle: 0 };
  let best: { area: number; theta: number; minU: number; maxU: number; minV: number; maxV: number } | null = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]!;
    const b = hull[(i + 1) % hull.length]!;
    const theta = Math.atan2(b.y - a.y, b.x - a.x);
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const p of hull) {
      const u = p.x * c + p.y * s;
      const v = -p.x * s + p.y * c;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    const area = (maxU - minU) * (maxV - minV);
    if (!best || area < best.area) best = { area, theta, minU, maxU, minV, maxV };
  }
  const { theta, minU, maxU, minV, maxV } = best!;
  const cu = (minU + maxU) / 2;
  const cv = (minV + maxV) / 2;
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  let width = maxU - minU;
  let height = maxV - minV;
  let angle = (theta * 180) / Math.PI;
  // Normalize the angle to (-45, 45], swapping sides as the axes turn by 90°.
  while (angle > 45) {
    angle -= 90;
    [width, height] = [height, width];
  }
  while (angle <= -45) {
    angle += 90;
    [width, height] = [height, width];
  }
  return { center: { x: cu * c - cv * s, y: cu * s + cv * c }, width, height, angle };
}

/** Corners of a rotated rectangle: top-left, top-right, bottom-right, bottom-left (in its own frame). */
export function rectCorners(rect: RotatedRect): [Point, Point, Point, Point] {
  const t = (rect.angle * Math.PI) / 180;
  const c = Math.cos(t);
  const s = Math.sin(t);
  const hw = rect.width / 2;
  const hh = rect.height / 2;
  const at = (u: number, v: number): Point => ({ x: rect.center.x + u * c - v * s, y: rect.center.y + u * s + v * c });
  return [at(-hw, -hh), at(hw, -hh), at(hw, hh), at(-hw, hh)];
}
