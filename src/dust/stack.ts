import type { Point } from '../features/geometry.js';

/**
 * Dust check, pure part: stack many captures in camera-frame coordinates and find dark
 * spots that stay in the same place. Dust on the scanning rig (camera sensor, SlideSnap
 * optics) sits at a fixed frame position whatever slide is in front of it; picture detail
 * and dust on the slides themselves land somewhere different on every slide and average out.
 *
 * Each capture contributes its brightness relative to a blurred copy of itself
 * (image / local background), only inside the slide (inset from its edges) and only where
 * the background is bright enough to show a shadow. The mean of that ratio over a run of
 * captures is ~1 everywhere except under fixed dust.
 */

export const DUST = {
  /** Width of the analysis image; height follows the frame's aspect. */
  width: 1500,
  /** Background blur (analysis pixels): larger than a dust shadow (~45 px at full size ≈ 11 here). */
  bgSigma: 10,
  /** Background brightness (0–255) below which a pixel says nothing about dust. */
  minBg: 40,
  /** Slide quad scaled about its center: stays clear of mount edges, which vary slide to slide. */
  inset: 0.9,
  /** Captures per run, in scan order. Dust comes and goes, so runs, not the whole collection. */
  window: 300,
  /** A pixel counts only if at least this share of the run's captures (and minCount) covered it. */
  minCoverage: 0.25,
  minCount: 20,
  /** High-pass radius for the mean map (removes slow vignetting-like variation). */
  hpRadius: 15,
  /** Matched-filter radius (dust shadows are soft discs, a few analysis pixels across). */
  smoothRadius: 4,
  /** Candidate threshold, in robust standard deviations of the run's map. */
  zThreshold: 3.5,
  /** Peaks closer than this (analysis pixels) are one spot. */
  nms: 8,
  /** Candidates must be this far (analysis pixels) inside the covered area. */
  edgeGuard: 12,
  /** Spots in different runs closer than this (full-size pixels) are the same spot. */
  matchDistance: 40,
  /** Per-capture ratio limited to 1 ± clip before stacking. */
  clip: 0.15
};

export interface Accumulator {
  width: number;
  height: number;
  sum: Float32Array;
  count: Uint16Array;
  captures: number;
}

export function newAccumulator(width: number, height: number): Accumulator {
  return { width, height, sum: new Float32Array(width * height), count: new Uint16Array(width * height), captures: 0 };
}

/** The slide quad scaled about its center by `factor` (analysis coordinates). */
export function insetQuad(quad: Point[], factor: number): Point[] {
  const cx = quad.reduce((a, p) => a + p.x, 0) / quad.length;
  const cy = quad.reduce((a, p) => a + p.y, 0) / quad.length;
  return quad.map((p) => ({ x: cx + (p.x - cx) * factor, y: cy + (p.y - cy) * factor }));
}

/** Calls fn(index) for every pixel inside a convex quad. */
export function forEachInside(quad: Point[], width: number, height: number, fn: (i: number) => void): void {
  const ys = quad.map((p) => p.y);
  const xs = quad.map((p) => p.x);
  const y0 = Math.max(0, Math.floor(Math.min(...ys)));
  const y1 = Math.min(height - 1, Math.ceil(Math.max(...ys)));
  const x0 = Math.max(0, Math.floor(Math.min(...xs)));
  const x1 = Math.min(width - 1, Math.ceil(Math.max(...xs)));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      let pos = 0;
      let neg = 0;
      for (let k = 0; k < quad.length; k++) {
        const a = quad[k]!;
        const b = quad[(k + 1) % quad.length]!;
        const c = (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
        if (c > 0) pos++;
        else if (c < 0) neg++;
      }
      if (pos === 0 || neg === 0) fn(y * width + x);
    }
  }
}

/**
 * Adds one capture: grey image and its blurred background (same size), slide quad in
 * analysis coordinates. Returns the share of the slide that was bright enough to use.
 */
export function accumulate(
  acc: Accumulator,
  img: Uint8Array,
  bg: Uint8Array,
  quad: Point[],
  /** Null test only: image pixel (x, y) is stacked at (x − shift.x, y − shift.y). */
  shift: { x: number; y: number } = { x: 0, y: 0 }
): { brightShare: number } {
  const { width, height } = acc;
  const inner = insetQuad(quad, DUST.inset);
  let inside = 0;
  let bright = 0;
  forEachInside(inner, width, height, (i) => {
    inside++;
    const b = bg[i]!;
    if (b < DUST.minBg) return;
    bright++;
    const v = img[i]!;
    const x0 = (i % width) - shift.x;
    const y0 = ((i / width) | 0) - shift.y;
    if (x0 < 0 || y0 < 0 || x0 >= width || y0 >= height) return;
    const j = y0 * width + x0;
    // Clipped, so strong picture edges can't outweigh many faint shadows.
    acc.sum[j] = acc.sum[j]! + Math.min(1 + DUST.clip, Math.max(1 - DUST.clip, v / b));
    if (acc.count[j]! < 65535) acc.count[j] = acc.count[j]! + 1;
  });
  acc.captures++;
  return { brightShare: inside ? bright / inside : 0 };
}

/** Normalized box blur (three passes ≈ Gaussian) of `src` weighted by `weight` (0 = ignore). */
export function weightedBlur(src: Float32Array, weight: Float32Array, width: number, height: number, radius: number, passes = 3): Float32Array {
  let num: Float32Array = new Float32Array(src.length);
  let den: Float32Array = new Float32Array(weight);
  for (let i = 0; i < src.length; i++) num[i] = src[i]! * weight[i]!;
  for (let p = 0; p < passes; p++) {
    num = boxBlur(num, width, height, radius);
    den = boxBlur(den, width, height, radius);
  }
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) out[i] = den[i]! > 1e-6 ? num[i]! / den[i]! : 0;
  return out;
}

/** Separable box sum divided by the full box size (edges treated as zero). */
export function boxBlur(src: Float32Array, width: number, height: number, radius: number): Float32Array {
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  const size = 2 * radius + 1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let s = 0;
    for (let x = -radius; x <= radius; x++) if (x >= 0 && x < width) s += src[row + x]!;
    for (let x = 0; x < width; x++) {
      tmp[row + x] = s / size;
      const add = x + radius + 1;
      const drop = x - radius;
      if (add < width) s += src[row + add]!;
      if (drop >= 0) s -= src[row + drop]!;
    }
  }
  for (let x = 0; x < width; x++) {
    let s = 0;
    for (let y = -radius; y <= radius; y++) if (y >= 0 && y < height) s += tmp[y * width + x]!;
    for (let y = 0; y < height; y++) {
      out[y * width + x] = s / size;
      const add = y + radius + 1;
      const drop = y - radius;
      if (add < height) s += tmp[add * width + x]!;
      if (drop >= 0) s -= tmp[drop * width + x]!;
    }
  }
  return out;
}

export interface Candidate {
  /** Analysis-image position. */
  ax: number;
  ay: number;
  /** Strength in robust standard deviations of this run's map. */
  z: number;
  /** How much darker than its surroundings in the stacked map (share, e.g. 0.025 = 2.5%). */
  dip: number;
  /** Captures that covered this point. */
  coverage: number;
}

export interface SpotMap {
  candidates: Candidate[];
  /** z per pixel (0 outside the usable area), for the picture of the run. */
  z: Float32Array;
  usable: Uint8Array;
  sigma: number;
  usablePixels: number;
}

export function findCandidates(acc: Accumulator): SpotMap {
  const { width, height, sum, count, captures } = acc;
  const n = width * height;
  const need = Math.max(DUST.minCount, Math.ceil(captures * DUST.minCoverage));
  const valid = new Float32Array(n);
  const dip = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (count[i]! >= need) {
      valid[i] = 1;
      dip[i] = 1 - sum[i]! / count[i]!;
    }
  }
  // Usable: covered, and far enough from uncovered pixels (mount edges leave artifacts).
  const near = boxBlur(valid, width, height, DUST.edgeGuard); // share of the surrounding box that is covered
  const usable = new Uint8Array(n);
  let usablePixels = 0;
  for (let i = 0; i < n; i++) if (valid[i] && near[i]! > 0.999) { usable[i] = 1; usablePixels++; }

  const local = weightedBlur(dip, valid, width, height, DUST.hpRadius);
  const hp = new Float32Array(n);
  for (let i = 0; i < n; i++) hp[i] = valid[i] ? dip[i]! - local[i]! : 0;
  const matched = weightedBlur(hp, valid, width, height, DUST.smoothRadius, 2);

  const sample: number[] = [];
  for (let i = 0; i < n; i += 7) if (usable[i]) sample.push(matched[i]!);
  const z = new Float32Array(n);
  if (sample.length < 1000) return { candidates: [], z, usable, sigma: 0, usablePixels };
  sample.sort((a, b) => a - b);
  const median = sample[sample.length >> 1]!;
  const deviations = sample.map((v) => Math.abs(v - median)).sort((a, b) => a - b);
  const sigma = Math.max(1e-6, deviations[deviations.length >> 1]! * 1.4826);
  for (let i = 0; i < n; i++) if (usable[i]) z[i] = (matched[i]! - median) / sigma;

  const candidates: Candidate[] = [];
  const R = DUST.nms;
  for (let y = R; y < height - R; y++) {
    for (let x = R; x < width - R; x++) {
      const i = y * width + x;
      if (!usable[i] || z[i]! < DUST.zThreshold) continue;
      let peak = true;
      for (let dy = -R; dy <= R && peak; dy++) {
        for (let dx = -R; dx <= R; dx++) {
          const j = i + dy * width + dx;
          if (z[j]! > z[i]! || (z[j] === z[i] && j < i)) { peak = false; break; }
        }
      }
      if (!peak) continue;
      let deepest = hp[i]!;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) deepest = Math.max(deepest, hp[i + dy * width + dx]!);
      candidates.push({ ax: x, ay: y, z: z[i]!, dip: deepest, coverage: count[i]! });
    }
  }
  candidates.sort((a, b) => b.z - a.z);
  return { candidates, z, usable, sigma, usablePixels };
}

export interface Profile {
  /** Darkening at the center relative to the surrounding ring (share), on the lightly smoothed average. */
  depth: number;
  /** Spread of the smoothed average around the ring (share): the noise the depth is judged against. */
  noise: number;
  /** Diameter (full-size pixels) where the darkening falls to half. */
  diameter: number | null;
}

/** Light smoothing used for every full-size measurement (two passes of a 9-pixel box). */
export const smoothWindow = (avg: Float32Array, size: number) => boxBlur(boxBlur(avg, size, size, 4), size, size, 4);

/** Darkest point of a smoothed window within `search` pixels of the middle. */
export function darkestNearMiddle(sm: Float32Array, size: number, search = 12): { cx: number; cy: number } {
  const mid = size >> 1;
  let cx = mid;
  let cy = mid;
  let best = Infinity;
  for (let y = mid - search; y <= mid + search; y++) for (let x = mid - search; x <= mid + search; x++) if (sm[y * size + x]! < best) { best = sm[y * size + x]!; cx = x; cy = y; }
  return { cx, cy };
}

/**
 * Radial profile of a full-size averaged ratio window (size × size) about (cx, cy), measured on
 * the smoothed window so center and noise are judged at the same scale. Edges of the window
 * (where the box blur runs out) are left out of the ring.
 */
export function radialProfile(avg: Float32Array, size: number, cx: number, cy: number): Profile {
  const sm = smoothWindow(avg, size);
  const ringIn = Math.round(size * 0.22);
  const ringOut = Math.round(size * 0.42);
  const ring: number[] = [];
  const radial = new Map<number, { s: number; n: number }>();
  for (let y = 10; y < size - 10; y++) {
    for (let x = 10; x < size - 10; x++) {
      const r = Math.hypot(x - cx, y - cy);
      const v = sm[y * size + x]!;
      if (r >= ringIn && r <= ringOut) ring.push(v);
      const k = Math.round(r);
      const e = radial.get(k) ?? { s: 0, n: 0 };
      e.s += v;
      e.n++;
      radial.set(k, e);
    }
  }
  const ringMean = ring.reduce((a, v) => a + v, 0) / ring.length;
  const noise = Math.sqrt(ring.reduce((a, v) => a + (v - ringMean) ** 2, 0) / ring.length) / ringMean;
  const center = sm[cy * size + cx]!;
  const depth = Math.max(0, (ringMean - center) / ringMean);
  const at = (r: number) => { const e = radial.get(r); return e ? e.s / e.n : ringMean; };
  let diameter: number | null = null;
  if (depth > 0) {
    const half = ringMean - (ringMean - center) / 2;
    for (let r = 1; r < ringIn; r++) if (at(r) >= half) { diameter = 2 * r; break; }
  }
  return { depth, noise, diameter };
}

/**
 * Whether a full-size candidate is real: clearly darker than the noise in the combined average,
 * and darker at the same place in each half of the captures on its own (noise blotches aren't).
 */
export function isConfirmed(all: Profile, halves: [Profile, Profile]): boolean {
  return all.depth >= 0.01 && all.depth >= 4 * all.noise && halves.every((h) => h.depth >= 2.5 * h.noise && h.depth >= all.depth * 0.4);
}
