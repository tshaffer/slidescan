import { convexHull, minAreaRect, rectCorners, type Point, type RotatedRect } from './geometry.js';

/**
 * Finds the slide (the lit film area) in a capture: a bright, roughly
 * rectangular region on the scanner's dark surround. Works on a small
 * grayscale image; pure, so it can be tested on synthetic frames.
 */

export interface GrayImage {
  width: number;
  height: number;
  data: Uint8Array | Buffer; // one byte per pixel, row-major
}

export type SlideAreaStatus = 'ok' | 'low-confidence' | 'failed';

export interface SlideAreaResult {
  status: SlideAreaStatus;
  /** Why the result is low-confidence or failed. Advisory; never a reason to reject. */
  flags: string[];
  rect: RotatedRect | null;
  /** Corners in the analyzed image's pixel coordinates: TL, TR, BR, BL of the rectangle's own frame. */
  corners: [Point, Point, Point, Point] | null;
  /** Long side / short side. */
  aspect: number | null;
  /** True when the rectangle's long side runs closer to vertical than horizontal. */
  portrait: boolean | null;
  /** Rectangle area / frame area. */
  areaFraction: number | null;
  /** Lit pixels / rectangle area. Low means the rectangle is a poor fit (or the slide is dark inside). */
  fillRatio: number | null;
  /** Per side (top, right, bottom, left in the rectangle's frame): share of the edge with a clear bright-inside/dark-outside step. */
  edgeSupport: [number, number, number, number] | null;
  /** Sides of the frame (top, right, bottom, left) that the slide reaches: it may be cut off there. */
  touchesFrame: Array<'top' | 'right' | 'bottom' | 'left'>;
  backgroundLevel: number;
  threshold: number;
}

/** 35 mm slide mounts show roughly 34 × 23 mm; measured captures cluster at 1.48 ± 0.03. */
export const EXPECTED_ASPECT = { min: 1.41, max: 1.56 };

const MIN_AREA_FRACTION = 0.05;
const MIN_STEP = 3;
const MAX_STEP = 12;

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
}

export function detectSlideArea(image: GrayImage): SlideAreaResult {
  const { width: w, height: h, data } = image;
  const at = (x: number, y: number) => data[y * w + x]!;

  // The outer band of the frame is the dark surround (unless the slide reaches it).
  const band = Math.max(2, Math.round(Math.min(w, h) * 0.02));
  const ring: number[] = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x < band || y < band || x >= w - band || y >= h - band) ring.push(at(x, y));
    }
  }
  // A slide reaching the frame edge puts bright pixels in the ring, so the background
  // comes from its darker part and the noise allowance is capped.
  const backgroundLevel = percentile(ring, 0.25);
  const spread = percentile(ring, 0.5) - percentile(ring, 0.1);
  // Dense film passes very little light (often only 4–7 against a surround of 0–2),
  // so the step above the surround is kept small.
  const threshold = backgroundLevel + Math.min(MAX_STEP, Math.max(MIN_STEP, 3 * spread));

  // Lit mask, cleaned with a 3×3 opening so specks and noise don't join the slide.
  const lit = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) lit[i] = data[i]! > threshold ? 1 : 0;
  const opened = dilate(erode(lit, w, h), w, h);

  // 4-connected components of the lit mask.
  const label = new Int32Array(w * h);
  const sizes: number[] = [0];
  let next = 1;
  const stack: number[] = [];
  for (let start = 0; start < w * h; start++) {
    if (!opened[start] || label[start]) continue;
    let size = 0;
    label[start] = next;
    stack.push(start);
    while (stack.length) {
      const i = stack.pop()!;
      size++;
      const x = i % w;
      const y = (i - x) / w;
      if (x > 0 && opened[i - 1] && !label[i - 1]) { label[i - 1] = next; stack.push(i - 1); }
      if (x < w - 1 && opened[i + 1] && !label[i + 1]) { label[i + 1] = next; stack.push(i + 1); }
      if (y > 0 && opened[i - w] && !label[i - w]) { label[i - w] = next; stack.push(i - w); }
      if (y < h - 1 && opened[i + w] && !label[i + w]) { label[i + w] = next; stack.push(i + w); }
    }
    sizes.push(size);
    next++;
  }
  // A dark band in the photograph (a treeline, a shadow) can split one slide into
  // several lit pieces, so every substantial piece belongs to the slide, not just
  // the largest. Specks (dust, stray light) are left out.
  const largest = Math.max(0, ...sizes);
  const minPiece = Math.max(0.002 * w * h, 0.02 * largest);
  const inSlide = sizes.map((size) => size >= minPiece);
  inSlide[0] = false;
  const bestSize = sizes.reduce((sum, size, i) => (inSlide[i] ? sum + size : sum), 0);
  const pieces = inSlide.filter(Boolean).length;

  const base = { backgroundLevel, threshold, touchesFrame: [] as SlideAreaResult['touchesFrame'] };
  if (bestSize < MIN_AREA_FRACTION * w * h) {
    return {
      ...base,
      status: 'failed',
      flags: [bestSize === 0 ? 'no lit area (blank frame?)' : 'lit area too small to be a slide (blank or very dark frame?)'],
      rect: null,
      corners: null,
      aspect: null,
      portrait: null,
      areaFraction: null,
      fillRatio: null,
      edgeSupport: null
    };
  }

  // Hull from the leftmost and rightmost pixel of each row (pixel edges, not centers).
  const extremes: Point[] = [];
  const touches = { top: false, right: false, bottom: false, left: false };
  for (let y = 0; y < h; y++) {
    let left = -1;
    let right = -1;
    for (let x = 0; x < w; x++) {
      if (inSlide[label[y * w + x]!]) {
        if (left < 0) left = x;
        right = x;
      }
    }
    if (left < 0) continue;
    extremes.push({ x: left, y }, { x: left, y: y + 1 }, { x: right + 1, y }, { x: right + 1, y: y + 1 });
    if (left === 0) touches.left = true;
    if (right === w - 1) touches.right = true;
    if (y === 0) touches.top = true;
    if (y === h - 1) touches.bottom = true;
  }
  const rect = minAreaRect(convexHull(extremes));
  const corners = rectCorners(rect);
  const longSide = Math.max(rect.width, rect.height);
  const shortSide = Math.max(1e-6, Math.min(rect.width, rect.height));
  const aspect = longSide / shortSide;
  const portrait = rect.height > rect.width;
  const rectArea = rect.width * rect.height;
  const areaFraction = rectArea / (w * h);
  const fillRatio = Math.min(1, bestSize / Math.max(1, rectArea));
  const edgeSupport = measureEdgeSupport(image, corners, threshold);
  const touchesFrame = (Object.keys(touches) as Array<keyof typeof touches>).filter((side) => touches[side]);

  const flags: string[] = [];
  const notes: string[] = [];
  if (touchesFrame.length) flags.push(`slide reaches the frame edge (${touchesFrame.join(', ')}): may be cut off`);
  if (aspect < EXPECTED_ASPECT.min || aspect > EXPECTED_ASPECT.max) flags.push(`unusual shape (aspect ${aspect.toFixed(2)})`);
  if (fillRatio < 0.5) flags.push(`rectangle only ${(fillRatio * 100).toFixed(0)}% lit (very dark slide, or poor fit)`);
  // A weak side alone is common (dark film content meets the dark surround), so it is
  // only reported when the shape or fill also looks wrong: then that side was probably missed.
  // The per-side values are still stored.
  const weakest = Math.min(...edgeSupport);
  const shapeSuspect = flags.length > (touchesFrame.length ? 1 : 0);
  if (weakest < 0.5 && shapeSuspect) flags.push(`weak boundary on one side (${(weakest * 100).toFixed(0)}% of its length)`);
  if (areaFraction > 0.97) flags.push('slide fills the whole frame');
  if (pieces > 1) notes.push(`lit area in ${pieces} pieces (dark band in the photo)`);

  return {
    ...base,
    touchesFrame,
    status: flags.length ? 'low-confidence' : 'ok',
    flags: [...flags, ...notes],
    rect,
    corners,
    aspect,
    portrait,
    areaFraction,
    fillRatio,
    edgeSupport
  };
}

function erode(mask: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      let all = 1;
      for (let dy = -1; dy <= 1 && all; dy++) for (let dx = -1; dx <= 1; dx++) if (!mask[(y + dy) * w + x + dx]) { all = 0; break; }
      out[y * w + x] = all;
    }
  }
  // Keep the outermost rows and columns as they were, so a slide reaching the edge still touches it.
  for (let x = 0; x < w; x++) { out[x] = mask[x]! & mask[w + x]!; out[(h - 1) * w + x] = mask[(h - 1) * w + x]! & mask[(h - 2) * w + x]!; }
  for (let y = 0; y < h; y++) { out[y * w] = mask[y * w]! & mask[y * w + 1]!; out[y * w + w - 1] = mask[y * w + w - 1]! & mask[y * w + w - 2]!; }
  return out;
}

function dilate(mask: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx >= 0 && xx < w) out[yy * w + xx] = 1;
        }
      }
    }
  }
  return out;
}

/** For each side, the share of sample points where the inside is clearly brighter than the outside. */
function measureEdgeSupport(image: GrayImage, corners: [Point, Point, Point, Point], threshold: number): [number, number, number, number] {
  const { width: w, height: h, data } = image;
  const sample = (p: Point): number | null => {
    const x = Math.round(p.x);
    const y = Math.round(p.y);
    return x >= 0 && y >= 0 && x < w && y < h ? data[y * w + x]! : null;
  };
  const center = { x: (corners[0].x + corners[2].x) / 2, y: (corners[0].y + corners[2].y) / 2 };
  const offset = Math.max(2, Math.round(Math.min(w, h) * 0.008));
  const result: number[] = [];
  for (let side = 0; side < 4; side++) {
    const a = corners[side]!;
    const b = corners[(side + 1) % 4]!;
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    // Unit normal pointing out of the rectangle.
    let nx = (b.y - a.y) / length;
    let ny = -(b.x - a.x) / length;
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    if ((mid.x - center.x) * nx + (mid.y - center.y) * ny < 0) { nx = -nx; ny = -ny; }
    let supported = 0;
    let counted = 0;
    const steps = 40;
    // Skip the rounded corners of the mount opening.
    for (let i = 4; i <= steps - 4; i++) {
      const t = i / steps;
      const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
      const inside = sample({ x: p.x - nx * offset, y: p.y - ny * offset });
      const outside = sample({ x: p.x + nx * offset, y: p.y + ny * offset });
      if (inside === null) continue;
      counted++;
      // A boundary is supported where the outside is surround (dark) and the inside is
      // at least slightly brighter: dense film still passes a little light.
      // Off the frame counts as supported; the touch flag covers that case.
      if (outside === null ? inside > threshold : outside <= threshold && inside - outside >= 3) supported++;
    }
    result.push(counted ? supported / counted : 0);
  }
  return result as [number, number, number, number];
}
