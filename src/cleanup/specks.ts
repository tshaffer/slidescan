/**
 * Dark specks (dust, debris on the film) in one processed image. Read-only measurement.
 *
 * 1. Luma L (0–255).
 * 2. Background: a grayscale closing of L (max filter, then min filter, square window
 *    2·radius+1). Closing removes dark features narrower than the window and leaves
 *    everything else, so depth = closing − L is high only on small dark spots.
 * 3. Smooth areas: where the background itself barely varies nearby (sky, water, walls,
 *    skin). Specks are counted only there: in busy texture a "speck" can't be told from
 *    detail, and isn't noticeable either.
 * 4. Specks: connected groups of pixels deeper than DEPTH, of speck size and shape, whose
 *    peak stands out from the film grain nearby (grainFactor × the local mean depth).
 */

export const SPECK = {
  /** Half-width of the closing window (px at full size). Specks up to ~2·radius wide are found. */
  radius: 7,
  /** Levels darker than the background to count as part of a speck. (Lower joins specks to ripples and grain.) */
  depth: 25,
  /** Peak depth a speck must reach. */
  peak: 22,
  minArea: 4,
  maxArea: 400,
  /** Smooth: background range (max − min) within the smoothing window under this many levels. */
  smoothRange: 28,
  smoothRadius: 12,
  /**
   * A speck must be this many times deeper than the texture around it (mean capped depth
   * nearby). Dust on sky or water stands out 10–30×; shrubs and pebbles on textured
   * ground about 4–6×, so they are left alone.
   */
  grainFactor: 7,
  grainRadius: 20,
  /** A speck's darkest pixel is at most this fraction of the background there. */
  dark: 0.6,
  /** Largest share of the box around a speck that may be dark as well. */
  surround: 0.2
};

/** Share of the perimeter of a box whose depth is at least `min` (outside the picture: not dark). */
function darkSurround(depthMap: Float32Array, w: number, h: number, x0: number, y0: number, x1: number, y1: number, min: number): number {
  let n = 0, dark = 0;
  const at = (x: number, y: number) => {
    n++;
    if (x >= 0 && y >= 0 && x < w && y < h && depthMap[y * w + x]! >= min) dark++;
  };
  for (let x = x0; x <= x1; x++) (at(x, y0), at(x, y1));
  for (let y = y0 + 1; y < y1; y++) (at(x0, y), at(x1, y));
  return n ? dark / n : 0;
}

export interface Speck {
  x: number;
  y: number;
  area: number;
  peak: number;
  /** Share of a box just outside the speck that is dark too (0 for a speck on clear background). */
  surround: number;
  /** Mean depth (capped) around the speck: film grain plus fine dark detail. */
  texture: number;
  /** Darkest pixel / background there. */
  ratio: number;
  /** Pixel indices (y·w + x) of the speck's core (deeper than `depth`). */
  pixels: Int32Array;
}

export interface SpeckResult {
  width: number;
  height: number;
  /** Share of the picture that is smooth (where specks are counted). */
  smoothShare: number;
  specks: Speck[];
  /** Specks per megapixel of smooth area. */
  density: number;
}

/** Running max (or min) over a window of 2r+1 along rows or columns (van Herk / Gil-Werman). */
function slide(src: Uint8Array, w: number, h: number, r: number, horizontal: boolean, max: boolean): Uint8Array {
  const out = new Uint8Array(src.length);
  const len = horizontal ? w : h;
  const lines = horizontal ? h : w;
  const k = 2 * r + 1;
  const g = new Uint8Array(len + k);
  const hb = new Uint8Array(len + k);
  const pick = max ? (a: number, b: number) => (a > b ? a : b) : (a: number, b: number) => (a < b ? a : b);
  const pad = max ? 0 : 255;
  const line = new Uint8Array(len + 2 * r);
  for (let l = 0; l < lines; l++) {
    for (let i = 0; i < len + 2 * r; i++) {
      const j = i - r;
      line[i] = j < 0 || j >= len ? pad : src[horizontal ? l * w + j : j * w + l]!;
    }
    const n = len + 2 * r;
    for (let i = 0; i < n; i++) g[i] = i % k === 0 ? line[i]! : pick(g[i - 1]!, line[i]!);
    for (let i = n - 1; i >= 0; i--) hb[i] = i === n - 1 || (i + 1) % k === 0 ? line[i]! : pick(hb[i + 1]!, line[i]!);
    for (let i = 0; i < len; i++) {
      const v = pick(hb[i]!, g[i + 2 * r]!);
      out[horizontal ? l * w + i : i * w + l] = v;
    }
  }
  return out;
}

/** Mean over a (2r+1)² window, from an integral image. */
function boxMean(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const I = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += src[y * w + x]!;
      I[(y + 1) * (w + 1) + x + 1] = I[y * (w + 1) + x + 1]! + row;
    }
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const ya = Math.max(0, y - r), yb = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const xa = Math.max(0, x - r), xb = Math.min(w, x + r + 1);
      const sum = I[yb * (w + 1) + xb]! - I[ya * (w + 1) + xb]! - I[yb * (w + 1) + xa]! + I[ya * (w + 1) + xa]!;
      out[y * w + x] = sum / ((yb - ya) * (xb - xa));
    }
  }
  return out;
}

const filter2d = (src: Uint8Array, w: number, h: number, r: number, max: boolean) => slide(slide(src, w, h, r, true, max), w, h, r, false, max);

export function findSpecks(rgb: Buffer | Uint8Array, w: number, h: number, p = SPECK): SpeckResult {
  const { result } = analyze(rgb, w, h, p);
  return result;
}

interface Analysis {
  result: SpeckResult;
  /** closing − L per pixel. */
  depthMap: Float32Array;
}

function analyze(rgb: Buffer | Uint8Array, w: number, h: number, p: typeof SPECK): Analysis {
  const n = w * h;
  const L = new Uint8Array(n);
  for (let i = 0; i < n; i++) L[i] = Math.round(0.2126 * rgb[i * 3]! + 0.7152 * rgb[i * 3 + 1]! + 0.0722 * rgb[i * 3 + 2]!);
  const closed = filter2d(filter2d(L, w, h, p.radius, true), w, h, p.radius, false);
  // Smoothness of the background: its local range.
  const hi = filter2d(closed, w, h, p.smoothRadius, true);
  const lo = filter2d(closed, w, h, p.smoothRadius, false);
  const smooth = new Uint8Array(n);
  let smoothCount = 0;
  // Ignore a margin (edges of the crop: mount shadow, trim).
  const mx = Math.round(w * 0.02), my = Math.round(h * 0.02);
  for (let y = my; y < h - my; y++) {
    for (let x = mx; x < w - mx; x++) {
      const i = y * w + x;
      // Very dark backgrounds can't show a dark speck; skip them.
      if (closed[i]! > 40 && hi[i]! - lo[i]! < p.smoothRange) {
        smooth[i] = 1;
        smoothCount++;
      }
    }
  }
  const depthMap = new Float32Array(n);
  const capped = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    depthMap[i] = closed[i]! - L[i]!;
    // Grain estimate: capped, so a crowd of specks doesn't raise the bar for each other.
    capped[i] = Math.min(depthMap[i]!, p.depth);
  }
  const grain = boxMean(capped, w, h, p.grainRadius);
  const seen = new Uint8Array(n);
  const specks: Speck[] = [];
  const stack: number[] = [];
  for (let i = 0; i < n; i++) {
    if (seen[i] || !smooth[i] || closed[i]! - L[i]! < p.depth) continue;
    let ratio = 1;
    let area = 0, sx = 0, sy = 0, peak = 0, x0 = w, x1 = 0, y0 = h, y1 = 0;
    const members: number[] = [];
    stack.push(i);
    seen[i] = 1;
    while (stack.length) {
      const j = stack.pop()!;
      const x = j % w, y = (j / w) | 0;
      area++;
      if (members.length <= p.maxArea) members.push(j);
      sx += x;
      sy += y;
      if (closed[j]! - L[j]! > peak) {
        peak = closed[j]! - L[j]!;
        ratio = L[j]! / Math.max(1, closed[j]!);
      }
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (area > p.maxArea * 4) continue;
      for (const q of [j - 1, j + 1, j - w, j + w]) {
        if (q < 0 || q >= n || seen[q]) continue;
        if (Math.abs((q % w) - x) > 1) continue;
        if (closed[q]! - L[q]! >= p.depth) {
          seen[q] = 1;
          stack.push(q);
        }
      }
    }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    const ci = Math.round(sy / area) * w + Math.round(sx / area);
    if (area < p.minArea || area > p.maxArea || peak < Math.max(p.peak, p.grainFactor * grain[ci]!) || ratio > p.dark) continue;
    // Compact-ish: a speck or a short hair, not a long edge.
    if (Math.max(bw, bh) > 4 * p.radius) continue;
    // Isolated: a speck sits on its background. Dark detail (a branch, a crack) carries on past it.
    const surround = darkSurround(depthMap, w, h, x0 - 4, y0 - 4, x1 + 4, y1 + 4, Math.max(p.depth, 0.4 * peak));
    if (surround > p.surround) continue;
    specks.push({ x: Math.round(sx / area), y: Math.round(sy / area), area, peak, surround, texture: grain[ci]!, ratio, pixels: Int32Array.from(members) });
  }
  const smoothShare = smoothCount / n;
  return { depthMap, result: { width: w, height: h, smoothShare, specks, density: smoothCount ? specks.length / (smoothCount / 1e6) : 0 } };
}

/** Removal settings. */
export const HEAL = {
  /** A speck's fill region: its core, grown over connected pixels at least this much darker than the background… */
  grow: 6,
  /** …then widened by this many pixels, to cover the soft edge. */
  dilate: 2,
  /** Gauss–Seidel sweeps for the smooth correction. */
  sweeps: 200
};

export interface Removal {
  result: SpeckResult;
  /** The image with the specks filled (a new buffer; the input is untouched). */
  rgb: Buffer;
  /** Pixels changed. */
  changed: number;
  /** Specks filled from a nearby patch (the rest got a smooth fill only). */
  healed: number;
}

/**
 * Find the specks and fill each one, the way a healing brush does: copy a nearby patch of
 * the same size (one whose surroundings best match the speck's surroundings, and that holds
 * no speck), then add a smooth correction so its edge blends exactly into the speck's
 * surroundings. The patch keeps the film grain, so the fill doesn't look like a smudge.
 */
export function removeSpecks(rgb: Buffer | Uint8Array, w: number, h: number, p = SPECK, heal = HEAL): Removal {
  const { result, depthMap } = analyze(rgb, w, h, p);
  const out = Buffer.from(rgb);
  const n = w * h;
  // Every speck's region first, so no patch is taken from another speck.
  const regions = result.specks.map((s) => growRegion(s, depthMap, w, h, heal));
  const masked = new Uint8Array(n);
  for (const r of regions) for (const i of r) masked[i] = 1;
  let changed = 0, healed = 0;
  for (const region of regions) {
    changed += region.length;
    if (healRegion(out, w, h, region, masked, heal.sweeps)) healed++;
  }
  return { result, rgb: out, changed, healed };
}

function growRegion(s: Speck, depthMap: Float32Array, w: number, h: number, heal: typeof HEAL): Int32Array {
  const inR = new Set<number>(s.pixels);
  const stack = [...s.pixels];
  // Grow only over pixels clearly part of the speck's soft edge, not the grain around it.
  const floor = Math.max(heal.grow, s.peak * 0.3);
  const limit = s.pixels.length * 2 + 20;
  while (stack.length && inR.size < limit) {
    const j = stack.pop()!;
    const x = j % w, y = (j / w) | 0;
    for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]] as const) {
      const qx = x + dx, qy = y + dy;
      if (qx < 0 || qy < 0 || qx >= w || qy >= h) continue;
      const q = qy * w + qx;
      if (!inR.has(q) && depthMap[q]! >= floor) {
        inR.add(q);
        stack.push(q);
      }
    }
  }
  let edge = [...inR];
  for (let d = 0; d < heal.dilate; d++) {
    const next: number[] = [];
    for (const j of edge) {
      const x = j % w, y = (j / w) | 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const qx = x + dx, qy = y + dy;
          if (qx < 1 || qy < 1 || qx >= w - 1 || qy >= h - 1) continue;
          const q = qy * w + qx;
          if (!inR.has(q)) {
            inR.add(q);
            next.push(q);
          }
        }
      }
    }
    edge = next;
  }
  return Int32Array.from(inR);
}

/** Fill one region in place. Returns whether a patch was found (otherwise a smooth fill). */
function healRegion(img: Buffer, w: number, h: number, region: Int32Array, masked: Uint8Array, sweeps: number): boolean {
  const inR = new Set<number>(region);
  // Ring: 4-neighbors outside the region.
  const ring: number[] = [];
  const seenRing = new Set<number>();
  let x0 = w, x1 = 0, y0 = h, y1 = 0;
  for (const j of region) {
    const x = j % w, y = (j / w) | 0;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
    for (const q of [j - 1, j + 1, j - w, j + w]) if (!inR.has(q) && !seenRing.has(q)) (seenRing.add(q), ring.push(q));
  }
  const size = Math.max(x1 - x0, y1 - y0) + 1;
  // Candidate patches: 8 directions, 2 distances. Score: how well the patch's ring matches
  // this ring once each channel's mean is removed (the correction takes care of the mean).
  let best: number | null = null, bestScore = Infinity;
  for (const dist of [size + 4, 2 * size + 8]) {
    for (const [ux, uy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]] as const) {
      const dx = ux * dist, dy = uy * dist;
      if (x0 + dx < 1 || x1 + dx >= w - 1 || y0 + dy < 1 || y1 + dy >= h - 1) continue;
      const off = dy * w + dx;
      let ok = true;
      for (const j of region) if (masked[j + off]) { ok = false; break; }
      if (ok) for (const j of ring) if (masked[j + off]) { ok = false; break; }
      if (!ok) continue;
      let score = 0;
      for (let c = 0; c < 3; c++) {
        let mt = 0, md = 0;
        for (const j of ring) (mt += img[j * 3 + c]!, md += img[(j + off) * 3 + c]!);
        mt /= ring.length;
        md /= ring.length;
        for (const j of ring) {
          const e = img[j * 3 + c]! - mt - (img[(j + off) * 3 + c]! - md);
          score += e * e;
        }
      }
      if (score < bestScore) (bestScore = score, best = off);
    }
  }
  const idx = new Map<number, number>();
  region.forEach((j, k) => idx.set(j, k));
  const ringIdx = new Map<number, number>();
  ring.forEach((j, k) => ringIdx.set(j, k));
  // Neighbors as k ≥ 0 (region) or −1 − k (ring).
  const nb = new Int32Array(region.length * 4);
  region.forEach((j, k) => {
    [j - 1, j + 1, j - w, j + w].forEach((q, t) => (nb[k * 4 + t] = idx.has(q) ? idx.get(q)! : -1 - ringIdx.get(q)!));
  });
  const passes = Math.min(sweeps, 3 * size + 10);
  const ringD = new Float32Array(ring.length);
  const D = new Float32Array(region.length);
  for (let c = 0; c < 3; c++) {
    // Correction D: on the ring, target − patch; inside, harmonic (each pixel the mean of its 4 neighbors).
    const donor = (j: number) => (best === null ? 0 : img[(j + best) * 3 + c]!);
    let mean = 0;
    ring.forEach((j, k) => {
      ringD[k] = img[j * 3 + c]! - donor(j);
      mean += ringD[k]!;
    });
    D.fill(mean / ring.length);
    for (let s = 0; s < passes; s++) {
      for (let k = 0; k < region.length; k++) {
        let sum = 0;
        for (let t = 0; t < 4; t++) {
          const q = nb[k * 4 + t]!;
          sum += q >= 0 ? D[q]! : ringD[-1 - q]!;
        }
        D[k] = D[k]! + 1.8 * (sum / 4 - D[k]!);
      }
    }
    region.forEach((j, k) => {
      img[j * 3 + c] = Math.max(0, Math.min(255, Math.round(donor(j) + D[k]!)));
    });
  }
  return best !== null;
}
