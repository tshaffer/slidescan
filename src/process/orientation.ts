/**
 * Orientation: the 8 symmetries of a rectangle, as EXIF orientation codes 1–8, meaning
 * "how to turn the straightened scan to show it upright" (the same meaning as macOS
 * Vision's CGImagePropertyOrientation, so its evidence maps directly). Separate from
 * skew, the small angle Stage A measures from the slide's edges, which is always
 * corrected as part of the crop.
 *
 * Each code is: mirror left-right first (or not), then turn clockwise by `rotate`.
 */

export type Orientation = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
export const ORIENTATION_CODES: Orientation[] = [1, 2, 3, 4, 5, 6, 7, 8];
export type Quarter = 0 | 90 | 180 | 270;

const OPS: Record<Orientation, { rotate: Quarter; mirror: boolean }> = {
  1: { rotate: 0, mirror: false },
  2: { rotate: 0, mirror: true },
  3: { rotate: 180, mirror: false },
  4: { rotate: 180, mirror: true },
  5: { rotate: 270, mirror: true },
  6: { rotate: 90, mirror: false },
  7: { rotate: 90, mirror: true },
  8: { rotate: 270, mirror: false }
};

export function orientationOps(o: Orientation): { rotate: Quarter; mirror: boolean } {
  return OPS[o];
}

export function fromOps(rotate: number, mirror: boolean): Orientation {
  const r = (((rotate % 360) + 360) % 360) as Quarter;
  return ORIENTATION_CODES.find((o) => OPS[o].rotate === r && OPS[o].mirror === mirror)!;
}

export function isOrientation(v: unknown): v is Orientation {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 8;
}

/** Turn what is shown a further quarter turn clockwise (R), counterclockwise (⇧R) or half turn (2). */
export function turn(o: Orientation, degreesClockwise: number): Orientation {
  return fromOps(OPS[o].rotate + degreesClockwise, OPS[o].mirror);
}

/** Mirror what is shown left-right (M). Mirroring after a turn equals the opposite turn after mirroring. */
export function mirrorShown(o: Orientation): Orientation {
  return fromOps(-OPS[o].rotate, !OPS[o].mirror);
}

/**
 * The orientation that turns an image shown in `from` into the same image shown in `to`
 * (applied to the `from` image, mirror first, then turn). Used to show a rendered output
 * in a new orientation without rendering it again.
 */
export function relativeOrientation(from: Orientation, to: Orientation): Orientation {
  const w = 3;
  const h = 2;
  const probes = [
    { x: 0, y: 0 },
    { x: 2, y: 0 },
    { x: 0, y: 1 }
  ];
  const fromSize = OPS[from].rotate % 180 ? { w: h, h: w } : { w, h };
  return ORIENTATION_CODES.find((d) =>
    probes.every((p) => {
      const a = mapPoint(from, p.x, p.y, w, h);
      const viaFrom = mapPoint(d, a.x, a.y, fromSize.w, fromSize.h);
      const direct = mapPoint(to, p.x, p.y, w, h);
      return viaFrom.x === direct.x && viaFrom.y === direct.y;
    })
  )!;
}

export function describeOrientation(o: Orientation): string {
  const { rotate, mirror } = OPS[o];
  if (!rotate) return mirror ? 'mirrored' : 'as scanned';
  return `turned ${rotate}°${mirror ? ', mirrored' : ''}`;
}

/** Where a point of an image w × h lands after applying the orientation. Used by tests and the renderer. */
export function mapPoint(o: Orientation, x: number, y: number, w: number, h: number): { x: number; y: number } {
  const { rotate, mirror } = OPS[o];
  let px = mirror ? w - 1 - x : x;
  let py = y;
  for (let r = 0, cw = w, ch = h; r < rotate; r += 90) {
    [px, py] = [ch - 1 - py, px];
    [cw, ch] = [ch, cw];
  }
  return { x: px, y: py };
}
