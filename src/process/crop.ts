import type { Point } from '../features/geometry.js';

/**
 * Crop suggestion from Stage A's slide window (four corners in source pixels: TL, TR,
 * BR, BL of the window's own frame). Three classes stay apart (approved refinement 3):
 *
 * - confident: the window was found on all four sides;
 * - uncertain: a side had weak edge support (a dark picture edge merging into the black
 *   surround). That side is moved out until the window reaches the batch's usual size
 *   (never in), plus a safety margin: a dark margin rather than lost picture;
 * - cut-off: the window runs past the camera frame. The crop stays the whole window;
 *   the part never captured is reported as an *estimate* and never filled or stretched.
 *   Cropping inside it instead (losing captured picture) is offered as an alternative
 *   with its estimated cost, for a person to choose.
 */

export type CropClass = 'confident' | 'uncertain' | 'cut-off';
export type Side = 'top' | 'right' | 'bottom' | 'left';
export const SIDES: Side[] = ['top', 'right', 'bottom', 'left'];

/** Weak if under this share of the side shows a clear bright-inside / dark-outside step. */
export const WEAK_SUPPORT = 0.5;
/** Extra room added beyond a weak side, as a share of the window's size across it. */
export const WEAK_SIDE_MARGIN = 0.01;
/** Below this estimated missing share (of the window), a cut-off slide is treated as confident. */
export const NEGLIGIBLE_MISSING = 0.005;

export interface CropInput {
  corners: Point[];
  frameWidth: number;
  frameHeight: number;
  areaStatus: string;
  /** Stage A's advisory reasons for a low-confidence slide area. */
  areaFlags: string[];
  /** Per side of the window's own frame, share of its length with a clear edge (0–1). */
  edgeSupport: number[] | null;
  /** Usual window size in this batch (along the window's own axes). */
  batchSize: { width: number; height: number } | null;
}

export interface CropSuggestion {
  class: CropClass;
  /** Suggested crop: the window (extended on weak sides), in source pixels. */
  quad: Point[];
  detected: Point[];
  weakSides: Side[];
  extendedBy: Partial<Record<Side, number>>;
  /** Estimated share of the suggested window outside the camera frame, per side and in total. */
  missing: Record<Side, number> & { total: number };
  /** Estimated captured picture lost if the crop were moved inside the frame instead. */
  insideFrameLoss: number;
  reasons: string[];
}

const lerp = (a: Point, b: Point, t: number): Point => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/** A point of the window at (u, v) in [0, 1]², u across, v down. */
export function windowPoint(q: Point[], u: number, v: number): Point {
  return lerp(lerp(q[0]!, q[1]!, u), lerp(q[3]!, q[2]!, u), v);
}

/** Move one side of the window outward by `amount` pixels. */
function extendSide(q: Point[], side: Side, amount: number): Point[] {
  const [tl, tr, br, bl] = q.map((p) => ({ ...p })) as [Point, Point, Point, Point];
  const unit = (a: Point, b: Point) => {
    const d = dist(a, b) || 1;
    return { x: (b.x - a.x) / d, y: (b.y - a.y) / d };
  };
  const move = (p: Point, dir: { x: number; y: number }) => ({ x: p.x + dir.x * amount, y: p.y + dir.y * amount });
  switch (side) {
    case 'top': {
      const up = unit(bl, tl);
      return [move(tl, up), move(tr, up), br, bl];
    }
    case 'bottom': {
      const down = unit(tl, bl);
      return [tl, tr, move(br, down), move(bl, down)];
    }
    case 'left': {
      const left = unit(tr, tl);
      return [move(tl, left), tr, br, move(bl, left)];
    }
    case 'right': {
      const right = unit(tl, tr);
      return [tl, move(tr, right), move(br, right), bl];
    }
  }
}

/**
 * Sample the window on a grid. Each sample outside the camera frame is attributed to the
 * window side facing the frame edge it crossed (by outward direction), not merely the
 * nearest side: near a corner the nearest side can be the wrong one. A sample past two
 * frame edges goes to whichever of those sides it is closer to.
 */
function outsideSamples(q: Point[], w: number, h: number, n = 160): Array<{ i: number; j: number; side: Side }> {
  const center = { x: q.reduce((s, p) => s + p.x, 0) / 4, y: q.reduce((s, p) => s + p.y, 0) / 4 };
  const mid: Record<Side, Point> = { top: lerp(q[0]!, q[1]!, 0.5), right: lerp(q[1]!, q[2]!, 0.5), bottom: lerp(q[2]!, q[3]!, 0.5), left: lerp(q[3]!, q[0]!, 0.5) };
  const facing = (dx: number, dy: number): Side =>
    SIDES.reduce((a, b) => ((mid[b].x - center.x) * dx + (mid[b].y - center.y) * dy > (mid[a].x - center.x) * dx + (mid[a].y - center.y) * dy ? b : a));
  const sideFor = { right: facing(1, 0), left: facing(-1, 0), top: facing(0, -1), bottom: facing(0, 1) };
  const out: Array<{ i: number; j: number; side: Side }> = [];
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const p = windowPoint(q, (i + 0.5) / n, (j + 0.5) / n);
      const crossed: Side[] = [];
      if (p.x > w) crossed.push(sideFor.right);
      if (p.x < 0) crossed.push(sideFor.left);
      if (p.y < 0) crossed.push(sideFor.top);
      if (p.y > h) crossed.push(sideFor.bottom);
      if (!crossed.length) continue;
      const depth: Record<Side, number> = { top: j, bottom: n - 1 - j, left: i, right: n - 1 - i };
      out.push({ i, j, side: crossed.reduce((a, b) => (depth[b] < depth[a] ? b : a)) });
    }
  }
  return out;
}

/** Estimated missing share per side of the window, and in total. */
export function missingArea(q: Point[], w: number, h: number): Record<Side, number> & { total: number } {
  const n = 160;
  const out: Record<Side, number> & { total: number } = { top: 0, right: 0, bottom: 0, left: 0, total: 0 };
  for (const s of outsideSamples(q, w, h, n)) {
    out[s.side]++;
    out.total++;
  }
  for (const k of [...SIDES, 'total'] as const) out[k] = Math.round((out[k] / (n * n)) * 10000) / 10000;
  return out;
}

/** Share of captured picture lost by trimming each affected side until no sample is outside. */
export function insideFrameLoss(q: Point[], w: number, h: number): number {
  const n = 160;
  const outside = outsideSamples(q, w, h, n);
  let top = 0, bottom = n, left = 0, right = n;
  for (const { i, j, side } of outside) {
    if (side === 'top') top = Math.max(top, j + 1);
    if (side === 'bottom') bottom = Math.min(bottom, j);
    if (side === 'left') left = Math.max(left, i + 1);
    if (side === 'right') right = Math.min(right, i);
  }
  const kept = Math.max(0, bottom - top) * Math.max(0, right - left);
  const captured = n * n - outside.length;
  return captured ? Math.round(((captured - kept) / captured) * 10000) / 10000 : 0;
}

export function suggestCrop(input: CropInput): CropSuggestion {
  const detected = input.corners.map((p) => ({ x: p.x, y: p.y }));
  const reasons: string[] = [];
  const weakSides = SIDES.filter((_, i) => input.edgeSupport && (input.edgeSupport[i] ?? 1) < WEAK_SUPPORT);
  let quad = detected;
  const extendedBy: Partial<Record<Side, number>> = {};
  const width = (dist(detected[0]!, detected[1]!) + dist(detected[3]!, detected[2]!)) / 2;
  const height = (dist(detected[0]!, detected[3]!) + dist(detected[1]!, detected[2]!)) / 2;

  const uncertain = input.areaStatus !== 'ok' && weakSides.length > 0;
  if (uncertain) {
    for (const side of weakSides) {
      const across = side === 'left' || side === 'right' ? width : height;
      const usual = side === 'left' || side === 'right' ? input.batchSize?.width : input.batchSize?.height;
      // Opposite weak sides share the shortfall.
      const shares = weakSides.filter((s) => (s === 'left' || s === 'right') === (side === 'left' || side === 'right')).length;
      const shortfall = usual ? Math.max(0, usual - across) / shares : 0;
      const amount = shortfall + across * WEAK_SIDE_MARGIN;
      quad = extendSide(quad, side, amount);
      extendedBy[side] = Math.round(amount);
    }
    reasons.push(`weak edge on ${weakSides.join(', ')}: widened to the batch's usual size plus a ${(WEAK_SIDE_MARGIN * 100).toFixed(0)}% margin`);
  }
  // Low confidence only because the window reaches the frame edge: judged by the missing area below.
  const touchingOnly = input.areaFlags.length > 0 && input.areaFlags.every((f) => f.includes('frame edge'));
  if (!uncertain && input.areaStatus !== 'ok' && !touchingOnly) reasons.push(`slide area ${input.areaStatus}: ${input.areaFlags.join('; ')}`);

  const missing = missingArea(quad, input.frameWidth, input.frameHeight);
  const loss = missing.total > 0 ? insideFrameLoss(quad, input.frameWidth, input.frameHeight) : 0;
  let cls: CropClass = uncertain || (input.areaStatus !== 'ok' && !touchingOnly) ? 'uncertain' : 'confident';
  if (missing.total >= NEGLIGIBLE_MISSING) {
    cls = 'cut-off';
    const sides = SIDES.filter((s) => missing[s] > 0).map((s) => `${s} ~${(missing[s] * 100).toFixed(1)}%`);
    reasons.push(`runs past the camera frame (estimated missing: ${sides.join(', ')}); cropping inside instead would lose ~${(loss * 100).toFixed(1)}% of captured picture`);
  } else if (missing.total > 0) {
    reasons.push(`touches the frame edge (estimated missing ${(missing.total * 100).toFixed(2)}%, negligible)`);
  }
  return { class: cls, quad, detected, weakSides, extendedBy, missing, insideFrameLoss: loss, reasons };
}

/** Pixels: a window side this close to a camera frame edge is taken to lie on it. */
export const FRAME_EDGE_TOLERANCE = 2;

/**
 * Sides of the detected window lying along the camera frame edge. Stage A stops the
 * window there, so the slide may continue past it by an amount the window can't show:
 * `missingArea` reads 0 for such a side.
 */
export function frameEdgeSides(q: Point[], w: number, h: number, tol = FRAME_EDGE_TOLERANCE): Side[] {
  const ends: Record<Side, [Point, Point]> = { top: [q[0]!, q[1]!], right: [q[1]!, q[2]!], bottom: [q[2]!, q[3]!], left: [q[3]!, q[0]!] };
  const on = (a: Point, b: Point) =>
    (Math.abs(a.y) <= tol && Math.abs(b.y) <= tol) ||
    (Math.abs(a.y - h) <= tol && Math.abs(b.y - h) <= tol) ||
    (Math.abs(a.x) <= tol && Math.abs(b.x) <= tol) ||
    (Math.abs(a.x - w) <= tol && Math.abs(b.x - w) <= tol);
  return SIDES.filter((s) => on(...ends[s]));
}

export interface FrameEdgeLoss {
  sides: Side[];
  /** Estimated share of the slide missing beyond those sides; null when it can't be estimated. */
  missing: number | null;
  basis: string;
}

/**
 * Estimate the picture lost beyond window sides that lie on the frame edge, from the
 * slide's shape: the other axis, when both its sides were found clearly, gives the
 * window's true size through the batch's usual aspect ratio (about 1.48). When the other
 * axis is weak or also on the frame edge, the loss can't be estimated.
 */
export function frameEdgeLoss(q: Point[], w: number, h: number, weakSides: Side[], aspect: number): FrameEdgeLoss {
  const sides = frameEdgeSides(q, w, h);
  if (!sides.length) return { sides, missing: 0, basis: 'not on the frame edge' };
  const vertical = sides.some((s) => s === 'top' || s === 'bottom');
  const horizontal = sides.some((s) => s === 'left' || s === 'right');
  if (vertical && horizontal) return { sides, missing: null, basis: 'on the frame edge in both directions' };
  const freeSides: Side[] = vertical ? ['left', 'right'] : ['top', 'bottom'];
  if (freeSides.some((s) => weakSides.includes(s))) return { sides, missing: null, basis: `the ${freeSides.join(' and ')} edges are weak, so the slide's true size is unknown` };
  const width = (dist(q[0]!, q[1]!) + dist(q[3]!, q[2]!)) / 2;
  const height = (dist(q[0]!, q[3]!) + dist(q[1]!, q[2]!)) / 2;
  const clamped = vertical ? height : width;
  const free = vertical ? width : height;
  const candidates = [free / aspect, free * aspect].filter((t) => t >= clamped * 0.98);
  if (!candidates.length) return { sides, missing: 0, basis: 'the window already has the usual shape' };
  const full = Math.min(...candidates);
  const missing = Math.round(Math.max(0, (full - clamped) / full) * 10000) / 10000;
  return { sides, missing, basis: `from the slide's shape (usual aspect ${aspect.toFixed(2)})` };
}
