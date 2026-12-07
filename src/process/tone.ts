/**
 * Tone calibration (evaluation only: nothing here changes a setting or an output).
 *
 * - softLut: a gentle contrast reduction for the camera JPEG. Blends the identity with
 *   the inverse of smoothstep, which lifts shadows and pulls highlights in while keeping
 *   pure black and pure white where they are. It cannot bring back clipped detail.
 * - fitRawToJpeg: a developed RAW (linear, 16-bit) given the camera JPEG's own look, fitted
 *   per slide, with highlights past the JPEG's clip point rolled off instead of clipped.
 */

export const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/** Inverse smoothstep: slope 2/3 at mid-gray, steeper toward the ends. */
const inverseSmoothstep = (x: number) => 0.5 - Math.sin(Math.asin(1 - 2 * clamp01(x)) / 3);

/** strength 0: unchanged; 1: the full inverse smoothstep. */
export function softCurve(x: number, strength: number): number {
  return clamp01(x + strength * (inverseSmoothstep(x) - x));
}

export function softLut(strength: number): Uint8Array {
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) lut[v] = Math.round(softCurve(v / 255, strength) * 255);
  return lut;
}

/** sRGB encoding and decoding. */
export const srgbEncode = (x: number) => (x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055);
export const srgbDecode = (e: number) => (e <= 0.04045 ? e / 12.92 : Math.pow((e + 0.055) / 1.055, 2.4));

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface RawFit {
  /** One 65536-entry table per channel: linear 16-bit RAW → 8-bit, the camera JPEG's look. */
  luts: [Uint8Array, Uint8Array, Uint8Array];
}

/** JPEG level where the fitted camera curve hands over to the shoulder. */
export const FIT_KNEE = 200;
const BINS_PER_STOP = 12;
const MIN_PER_BIN = 12;

/**
 * Fit, per channel, the camera's own curve from linear RAW to the camera JPEG, using
 * this slide's pixels inside `box` where the JPEG isn't clipped: the median JPEG value
 * in each 1/12-stop bin of RAW level, made monotonic, up to the knee (JPEG 200). Above
 * it, an exponential shoulder (in stops) starting at the fitted slope takes the
 * brightest picture (99.9th percentile) to 254, so detail the RAW holds past the JPEG's
 * clip point stays visible. The price: tones between the knee and the clip point are
 * a little compressed compared with the JPEG.
 * Below the darkest bin it falls linearly to 0.
 */
export function fitRawToJpeg(lin: Uint16Array, jpeg: Buffer, w: number, box: Box): RawFit {
  const luts: Uint8Array[] = [];
  const LO = -16;
  const nb = (0 - LO) * BINS_PER_STOP + 1;
  const binOf = (v: number) => Math.max(0, Math.min(nb - 1, Math.round((Math.log2(Math.max(v, 1) / 65535) - LO) * BINS_PER_STOP)));
  for (let ch = 0; ch < 3; ch++) {
    const bins: number[][] = Array.from({ length: nb }, () => []);
    const bright: number[] = [];
    for (let y = box.y0; y < box.y1; y += 2) {
      for (let x = box.x0; x < box.x1; x += 2) {
        const i = (y * w + x) * 3 + ch;
        const j = jpeg[i]!;
        bright.push(lin[i]!);
        if (j >= 250 || j <= 2) continue;
        bins[binOf(lin[i]!)]!.push(j);
      }
    }
    // (log2 level, median JPEG) points, monotonic, up to the knee.
    const pts: Array<[number, number]> = [];
    let top = 0;
    for (let b = 0; b < nb; b++) {
      if (bins[b]!.length < MIN_PER_BIN) continue;
      const v = bins[b]!.sort((p, q) => p - q)[bins[b]!.length >> 1]!;
      top = Math.max(top, v);
      pts.push([b / BINS_PER_STOP + LO, top]);
      if (top >= FIT_KNEE) break;
    }
    const lut = new Uint8Array(65536);
    if (pts.length < 4) {
      for (let v = 0; v < 65536; v++) lut[v] = Math.round(clamp01(srgbEncode(v / 65535)) * 255);
      luts.push(lut);
      continue;
    }
    const [kx, ky] = pts[pts.length - 1]!;
    // Slope at the knee (JPEG levels per stop), from the last stop of points.
    const back = pts.find((p) => p[0] >= kx - 1) ?? pts[0]!;
    const slope = Math.max(10, (ky - back[1]) / Math.max(1 / BINS_PER_STOP, kx - back[0]));
    const room = 254 - ky;
    const p999 = Float32Array.from(bright).sort()[Math.floor(bright.length * 0.999)] ?? 0;
    const span = Math.max(0.25, Math.log2(Math.max(1, p999) / levelOfLog(kx)));
    const a = shoulderRate(room, span, slope);
    const top999 = 1 - Math.exp(-a * span);
    const [x0, y0] = pts[0]!;
    for (let v = 0; v < 65536; v++) {
      const lx = Math.log2(Math.max(v, 0.5) / 65535);
      let out: number;
      if (lx <= x0) out = (y0 * Math.max(v, 0)) / levelOfLog(x0);
      else if (lx >= kx) out = ky + (room * (1 - Math.exp(-a * (lx - kx)))) / top999;
      else {
        let k = 1;
        while (pts[k]![0] < lx) k++;
        const [ax, ay] = pts[k - 1]!, [bx, by] = pts[k]!;
        out = ay + ((by - ay) * (lx - ax)) / (bx - ax);
      }
      lut[v] = Math.max(0, Math.min(255, Math.round(out)));
    }
    luts.push(lut);
  }
  return { luts: luts as RawFit['luts'] };
}

const levelOfLog = (lx: number) => 65535 * Math.pow(2, lx);

/**
 * Rate a of the shoulder y = room·(1 − e^(−a·t)) / (1 − e^(−a·span)): reaches `room` at
 * t = span, with starting slope as close to `slope` as possible (a → 0 is a straight line).
 */
export function shoulderRate(room: number, span: number, slope: number): number {
  const start = (a: number) => (room * a) / (1 - Math.exp(-a * span));
  if (slope <= room / span + 1e-6) return 1e-6;
  let lo = 1e-6, hi = 1;
  while (start(hi) < slope && hi < 1e6) hi *= 2;
  for (let k = 0; k < 60; k++) {
    const mid = (lo + hi) / 2;
    if (start(mid) < slope) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Apply a RAW fit to linear 16-bit RGB, giving 8-bit RGB. */
export function applyRawFit(lin: Uint16Array, fit: RawFit): Buffer {
  const out = Buffer.alloc(lin.length);
  for (let i = 0; i < lin.length; i += 3) {
    out[i] = fit.luts[0][lin[i]!]!;
    out[i + 1] = fit.luts[1][lin[i + 1]!]!;
    out[i + 2] = fit.luts[2][lin[i + 2]!]!;
  }
  return out;
}
