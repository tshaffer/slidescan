import { fft2d } from './fft.js';

/**
 * Aligned comparison of two normalized slide crops (square grayscale images,
 * skew already removed). Finds the remaining shift with phase correlation over
 * a small range of rotations, then scores the overlap two ways:
 *
 * - `ncc`: correlation of the images themselves (same picture?)
 * - `detail`: correlation of their fine detail (image minus a local blur):
 *   grain, dust and scratches. Two exposures of one slide share it; two
 *   photographs of the same scene don't.
 */

export const ORIENTATIONS = ['r0', 'r90', 'r180', 'r270', 'm0', 'm90', 'm180', 'm270'] as const;
export type Orientation = (typeof ORIENTATIONS)[number];

export interface AlignedComparison {
  orientation: Orientation;
  rotation: number;
  /** Shift of B relative to A, as a share of the side length. */
  dx: number;
  dy: number;
  /** Phase-correlation peak (0–1); higher means a cleaner single alignment. */
  peak: number;
  ncc: number;
  detail: number;
  /** Share of the image in the compared overlap. */
  overlap: number;
  /** Share of textured tiles whose detail matches (r ≥ 0.5). */
  tilesMatching: number;
  /** 20th-percentile tile detail correlation: low when part of the picture differs. */
  tileLow: number;
  texturedTiles: number;
}

/** The image as seen in `orientation` (clockwise rotations; 'm' mirrors first). */
export function orient(pixels: ArrayLike<number>, n: number, orientation: Orientation): Float32Array {
  const out = new Float32Array(n * n);
  const last = n - 1;
  const turn = orientation.slice(1);
  const mirror = orientation.startsWith('m');
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      let sx: number;
      let sy: number;
      switch (turn) {
        case '90': sx = y; sy = last - x; break;
        case '180': sx = last - x; sy = last - y; break;
        case '270': sx = last - y; sy = x; break;
        default: sx = x; sy = y;
      }
      if (mirror) sx = last - sx;
      out[y * n + x] = pixels[sy * n + sx]!;
    }
  }
  return out;
}

export function downsample(pixels: ArrayLike<number>, n: number, factor: number): Float32Array {
  const m = n / factor;
  const out = new Float32Array(m * m);
  for (let y = 0; y < m; y++) {
    for (let x = 0; x < m; x++) {
      let sum = 0;
      for (let dy = 0; dy < factor; dy++) for (let dx = 0; dx < factor; dx++) sum += pixels[(y * factor + dy) * n + x * factor + dx]!;
      out[y * m + x] = sum / (factor * factor);
    }
  }
  return out;
}

export function rotateImage(pixels: Float32Array, n: number, degrees: number): Float32Array {
  if (degrees === 0) return pixels;
  const out = new Float32Array(n * n);
  const t = (degrees * Math.PI) / 180;
  const c = Math.cos(t);
  const s = Math.sin(t);
  const half = (n - 1) / 2;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const u = x - half;
      const v = y - half;
      const sx = c * u + s * v + half;
      const sy = -s * u + c * v + half;
      out[y * n + x] = bilinear(pixels, n, sx, sy);
    }
  }
  return out;
}

function bilinear(p: Float32Array, n: number, x: number, y: number): number {
  const cx = Math.max(0, Math.min(n - 1, x));
  const cy = Math.max(0, Math.min(n - 1, y));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(n - 1, x0 + 1);
  const y1 = Math.min(n - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;
  return (
    p[y0 * n + x0]! * (1 - fx) * (1 - fy) + p[y0 * n + x1]! * fx * (1 - fy) + p[y1 * n + x0]! * (1 - fx) * fy + p[y1 * n + x1]! * fx * fy
  );
}

const hannCache = new Map<number, Float64Array>();
function hann(n: number): Float64Array {
  let w = hannCache.get(n);
  if (!w) {
    w = new Float64Array(n * n);
    for (let y = 0; y < n; y++) {
      const wy = 0.5 - 0.5 * Math.cos((2 * Math.PI * y) / (n - 1));
      for (let x = 0; x < n; x++) w[y * n + x] = wy * (0.5 - 0.5 * Math.cos((2 * Math.PI * x) / (n - 1)));
    }
    hannCache.set(n, w);
  }
  return w;
}

interface Spectrum {
  re: Float64Array;
  im: Float64Array;
}

function spectrum(pixels: Float32Array, n: number): Spectrum {
  let mean = 0;
  for (let i = 0; i < n * n; i++) mean += pixels[i]!;
  mean /= n * n;
  const w = hann(n);
  const re = new Float64Array(n * n);
  for (let i = 0; i < n * n; i++) re[i] = (pixels[i]! - mean) * w[i]!;
  const im = new Float64Array(n * n);
  fft2d(re, im, n);
  return { re, im };
}

/** Phase correlation: shift (dx, dy) that moves B onto A, and the height of the peak. */
function phaseCorrelate(a: Spectrum, b: Spectrum, n: number): { dx: number; dy: number; peak: number } {
  const re = new Float64Array(n * n);
  const im = new Float64Array(n * n);
  for (let i = 0; i < n * n; i++) {
    // A · conj(B), normalized to unit magnitude.
    const r = a.re[i]! * b.re[i]! + a.im[i]! * b.im[i]!;
    const m = a.im[i]! * b.re[i]! - a.re[i]! * b.im[i]!;
    const mag = Math.hypot(r, m) || 1;
    re[i] = r / mag;
    im[i] = m / mag;
  }
  fft2d(re, im, n, true);
  let best = 0;
  for (let i = 1; i < n * n; i++) if (re[i]! > re[best]!) best = i;
  let dx = best % n;
  let dy = (best - dx) / n;
  if (dx > n / 2) dx -= n;
  if (dy > n / 2) dy -= n;
  return { dx, dy, peak: re[best]! };
}

/** Image minus its 5×5 box blur: the fine detail. */
export function highPass(p: Float32Array, n: number): Float32Array {
  const r = 2;
  const integral = new Float64Array((n + 1) * (n + 1));
  for (let y = 0; y < n; y++) {
    let row = 0;
    for (let x = 0; x < n; x++) {
      row += p[y * n + x]!;
      integral[(y + 1) * (n + 1) + x + 1] = integral[y * (n + 1) + x + 1]! + row;
    }
  }
  const out = new Float32Array(n * n);
  for (let y = 0; y < n; y++) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(n, y + r + 1);
    for (let x = 0; x < n; x++) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(n, x + r + 1);
      const sum = integral[y1 * (n + 1) + x1]! - integral[y0 * (n + 1) + x1]! - integral[y1 * (n + 1) + x0]! + integral[y0 * (n + 1) + x0]!;
      out[y * n + x] = p[y * n + x]! - sum / ((y1 - y0) * (x1 - x0));
    }
  }
  return out;
}

/** Image minus its 3×3 mean: grain, dust and scratches at high resolution. */
export function highPass3(p: Float32Array, n: number): Float32Array {
  const out = new Float32Array(n * n);
  for (let y = 1; y < n - 1; y++) {
    for (let x = 1; x < n - 1; x++) {
      const i = y * n + x;
      const sum = p[i - n - 1]! + p[i - n]! + p[i - n + 1]! + p[i - 1]! + p[i]! + p[i + 1]! + p[i + n - 1]! + p[i + n]! + p[i + n + 1]!;
      out[i] = p[i]! - sum / 9;
    }
  }
  return out;
}

/** Correlation of A and B shifted by (dx, dy), over the overlap minus a margin. */
function overlapCorrelation(a: Float32Array, b: Float32Array, n: number, dx: number, dy: number, margin: number): { r: number; count: number } {
  // A(x, y) is compared with B(x - dx, y - dy).
  const xStart = Math.max(margin, margin + dx);
  const xEnd = Math.min(n - margin, n - margin + dx);
  const yStart = Math.max(margin, margin + dy);
  const yEnd = Math.min(n - margin, n - margin + dy);
  let count = 0;
  let sa = 0;
  let sb = 0;
  let saa = 0;
  let sbb = 0;
  let sab = 0;
  for (let y = yStart; y < yEnd; y++) {
    for (let x = xStart; x < xEnd; x++) {
      const va = a[y * n + x]!;
      const vb = b[(y - dy) * n + (x - dx)]!;
      sa += va;
      sb += vb;
      saa += va * va;
      sbb += vb * vb;
      sab += va * vb;
      count++;
    }
  }
  if (count < 16) return { r: 0, count };
  const cov = sab - (sa * sb) / count;
  const varA = saa - (sa * sa) / count;
  const varB = sbb - (sb * sb) / count;
  const denominator = Math.sqrt(varA * varB);
  return { r: denominator > 1e-9 ? cov / denominator : 0, count };
}

/**
 * Detail correlation tile by tile (an 8×8 grid inside the margin), at the found alignment.
 * One slide exposed twice matches in every textured tile; two photographs of one scene
 * fail wherever something moved or the viewpoint changed.
 * Returns the share of textured tiles that match (r ≥ 0.5) and the 20th-percentile r.
 */
export function tileAgreement(a: Float32Array, b: Float32Array, n: number, dx: number, dy: number, grid = 8, minVariance = 1): { matching: number; low: number; textured: number } {
  const margin = Math.round(n * 0.06);
  const span = (n - 2 * margin) / grid;
  const values: number[] = [];
  for (let ty = 0; ty < grid; ty++) {
    for (let tx = 0; tx < grid; tx++) {
      const x0 = Math.round(margin + tx * span);
      const y0 = Math.round(margin + ty * span);
      const x1 = Math.round(margin + (tx + 1) * span);
      const y1 = Math.round(margin + (ty + 1) * span);
      let count = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
      for (let y = y0; y < y1; y++) {
        const by = y - dy;
        if (by < 0 || by >= n) continue;
        for (let x = x0; x < x1; x++) {
          const bx = x - dx;
          if (bx < 0 || bx >= n) continue;
          const va = a[y * n + x]!;
          const vb = b[by * n + bx]!;
          sa += va; sb += vb; saa += va * va; sbb += vb * vb; sab += va * vb; count++;
        }
      }
      if (count < (x1 - x0) * (y1 - y0) * 0.6) continue;
      const varA = saa - (sa * sa) / count;
      const varB = sbb - (sb * sb) / count;
      // Flat tiles (sky, black) carry no evidence either way.
      if (varA / count < minVariance || varB / count < minVariance) continue;
      values.push((sab - (sa * sb) / count) / Math.sqrt(varA * varB));
    }
  }
  if (values.length === 0) return { matching: 0, low: 0, textured: 0 };
  values.sort((x, y) => x - y);
  return {
    matching: values.filter((v) => v >= 0.5).length / values.length,
    low: values[Math.floor(values.length * 0.2)]!,
    textured: values.length
  };
}

export const ROTATIONS = [-1.5, -1, -0.5, 0, 0.5, 1, 1.5];
/** Alignment runs at this size; scores at the full normalized size. */
const ALIGN_SIZE = 128;

export interface PreparedImage {
  n: number;
  full: Float32Array;
  small: Spectrum;
}

/** Precompute what the comparison needs from A (the image that stays put). */
export function prepare(pixels: ArrayLike<number>, n: number): PreparedImage {
  const full = Float32Array.from(pixels as ArrayLike<number>);
  return { n, full, small: spectrum(downsample(full, n, n / ALIGN_SIZE), ALIGN_SIZE) };
}

export function compareAligned(a: PreparedImage, bPixels: ArrayLike<number>, orientation: Orientation = 'r0'): AlignedComparison {
  const n = a.n;
  const factor = n / ALIGN_SIZE;
  const b = orient(bPixels, n, orientation);
  let best = { rotation: 0, dx: 0, dy: 0, peak: -Infinity };
  for (const rotation of ROTATIONS) {
    const rotatedSmall = downsample(rotateImage(b, n, rotation), n, factor);
    const shift = phaseCorrelate(a.small, spectrum(rotatedSmall, ALIGN_SIZE), ALIGN_SIZE);
    if (shift.peak > best.peak) best = { rotation, ...shift };
  }
  const bAligned = rotateImage(b, n, best.rotation);
  const margin = Math.round(n * 0.04);
  // Refine the shift at full size within ±factor pixels of the coarse estimate.
  let bestShift = { dx: best.dx * factor, dy: best.dy * factor, r: -Infinity, count: 0 };
  for (let ddy = -factor; ddy <= factor; ddy++) {
    for (let ddx = -factor; ddx <= factor; ddx++) {
      const dx = best.dx * factor + ddx;
      const dy = best.dy * factor + ddy;
      const { r, count } = overlapCorrelation(a.full, bAligned, n, dx, dy, margin);
      if (r > bestShift.r) bestShift = { dx, dy, r, count };
    }
  }
  const aDetail = highPass(a.full, n);
  const bDetail = highPass(bAligned, n);
  const detail = overlapCorrelation(aDetail, bDetail, n, bestShift.dx, bestShift.dy, margin);
  const tiles = tileAgreement(aDetail, bDetail, n, bestShift.dx, bestShift.dy, 8, 4);
  return {
    orientation,
    rotation: best.rotation,
    dx: bestShift.dx / n,
    dy: bestShift.dy / n,
    peak: best.peak,
    ncc: bestShift.r,
    detail: detail.r,
    overlap: bestShift.count / (n * n),
    tilesMatching: tiles.matching,
    tileLow: tiles.low,
    texturedTiles: tiles.textured
  };
}
