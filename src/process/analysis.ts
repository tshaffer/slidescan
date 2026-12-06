import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { sampleRotated } from '../features/extract.js';
import type { Point } from '../features/geometry.js';
import { readSourceFile } from '../features/sourceFiles.js';
import type { Side } from './crop.js';

/**
 * The analysis image: the slide window straightened (Stage A's skew angle), with a
 * margin of surround on every side, at 1024 px on the long edge. Made from the
 * original JPEG, read-only with a hash check, and kept in <cache>/process/analysis/.
 * Vision reads only this image, never an original.
 */

export const ANALYSIS_LONG_EDGE = 1024;
/** Surround included on each side, as a share of the window: room to see the mount edge. */
export const ANALYSIS_MARGIN = 0.04;
/** Largest automatic inset per side (approved: capped; a dark margin beats lost picture). */
export const MAX_INSET = 0.015;
export const DARK_INSET = 0.005;
/**
 * Plain black inside the detected window (a loose window edge on the black mount) is
 * trimmed before the soft-edge inset, up to this share: rows black all along the side,
 * so no picture is lost. Added in stage B after the checkpoint (cap reached on ~half the
 * sides, leaving black bands).
 */
export const MAX_BLACK_TRIM = 0.04;
/** A row counts as black when its 98th-percentile brightness is under this. */
export const BLACK_ROW_LUMA = 24;

export interface AnalysisSource {
  relativePath: string;
  jpegSha256: string;
  corners: Point[];
  angle: number;
  slideWidth: number;
  slideHeight: number;
}

export interface AnalysisImage {
  path: string;
  width: number;
  height: number;
  /** RGB pixels; the window occupies the middle, inside a margin of `marginPx`. */
  pixels: Buffer;
  margin: { x: number; y: number };
}

export function analysisPath(cacheDir: string, jpegSha256: string): string {
  return path.join(cacheDir, 'process', 'analysis', jpegSha256.slice(0, 2), `${jpegSha256}.jpg`);
}

export async function makeAnalysisImage(sourceRoot: string, cacheDir: string, src: AnalysisSource): Promise<AnalysisImage> {
  if (!/^[0-9a-f]{64}$/.test(src.jpegSha256)) throw new Error('bad hash');
  const jpeg = await readSourceFile(sourceRoot, src.relativePath);
  if (createHash('sha256').update(jpeg).digest('hex') !== src.jpegSha256) throw new Error(`${src.relativePath} has changed since its features were computed`);
  const decoded = await sharp(jpeg).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  const center = { x: src.corners.reduce((s, c) => s + c.x, 0) / 4, y: src.corners.reduce((s, c) => s + c.y, 0) / 4 };
  const rectW = src.slideWidth * (1 + 2 * ANALYSIS_MARGIN);
  const rectH = src.slideHeight * (1 + 2 * ANALYSIS_MARGIN);
  const scale = ANALYSIS_LONG_EDGE / Math.max(rectW, rectH);
  const width = Math.max(16, Math.round(rectW * scale));
  const height = Math.max(16, Math.round(rectH * scale));
  const pixels = sampleRotated(decoded.data, decoded.info.width, decoded.info.height, center, src.angle, rectW, rectH, width, height);
  const target = analysisPath(cacheDir, src.jpegSha256);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.tmp`;
  await sharp(pixels, { raw: { width, height, channels: 3 } }).jpeg({ quality: 90 }).toFile(temp);
  fs.renameSync(temp, target);
  const m = ANALYSIS_MARGIN / (1 + 2 * ANALYSIS_MARGIN);
  return { path: target, width, height, pixels, margin: { x: Math.round(width * m), y: Math.round(height * m) } };
}

const luma = (p: Buffer, i: number) => 0.2126 * p[i]! + 0.7152 * p[i + 1]! + 0.0722 * p[i + 2]!;

export type InsetBasis = 'profile' | 'dark' | 'cap';
export type MeasuredInset = Record<Side, number> & { basis: Record<Side, InsetBasis>; black: Record<Side, number> };

/**
 * Inset per side, as a share of the window across that side. From the window edge inward:
 * 1. trim rows that are plain black all along the side (up to MAX_BLACK_TRIM);
 * 2. then, as the mount edge is soft and darker, move in until brightness levels off
 *    (85% of the band 3–8% inside), at most MAX_INSET more.
 * Dark slides (no reliable plateau) get a small fixed inset and no black trim: their
 * black rows may be picture.
 */
export function measureInset(img: AnalysisImage): MeasuredInset {
  const { width: w, height: h, pixels, margin } = img;
  const winW = w - 2 * margin.x;
  const winH = h - 2 * margin.y;
  const out = {
    top: 0, right: 0, bottom: 0, left: 0,
    basis: { top: 'profile', right: 'profile', bottom: 'profile', left: 'profile' },
    black: { top: 0, right: 0, bottom: 0, left: 0 }
  } as MeasuredInset;
  const sides: Side[] = ['top', 'right', 'bottom', 'left'];
  for (const side of sides) {
    const vertical = side === 'top' || side === 'bottom';
    const depth = vertical ? winH : winW;
    const along = vertical ? winW : winH;
    const at = (k: number, a: number) => {
      let x: number, y: number;
      if (side === 'top') [x, y] = [margin.x + a, margin.y + k];
      else if (side === 'bottom') [x, y] = [margin.x + a, margin.y + winH - 1 - k];
      else if (side === 'left') [x, y] = [margin.x + k, margin.y + a];
      else [x, y] = [margin.x + winW - 1 - k, margin.y + a];
      return luma(pixels, (y * w + x) * 3);
    };
    // Profile[k]: mean brightness k pixels inside the window edge, over the middle 60% of the side.
    const steps = Math.ceil(depth * 0.12);
    const profile: number[] = [];
    for (let k = 0; k < steps; k++) {
      let sum = 0;
      let n = 0;
      for (let a = Math.round(along * 0.2); a < Math.round(along * 0.8); a += 2) {
        sum += at(k, a);
        n++;
      }
      profile.push(sum / Math.max(1, n));
    }
    const band = profile.slice(Math.round(depth * 0.03), Math.round(depth * 0.08)).sort((a, b) => a - b);
    const plateau = band[Math.floor(band.length / 2)] ?? 0;
    if (plateau < 25) {
      out[side] = DARK_INSET;
      out.basis[side] = 'dark';
      continue;
    }
    // 1. Plain black rows, judged along the middle 90% of the side.
    const blackCap = Math.round(depth * MAX_BLACK_TRIM);
    let kb = 0;
    while (kb < blackCap) {
      const values: number[] = [];
      for (let a = Math.round(along * 0.05); a < Math.round(along * 0.95); a += 2) values.push(at(kb, a));
      values.sort((p, q) => p - q);
      if ((values[Math.floor(values.length * 0.98)] ?? 255) >= BLACK_ROW_LUMA) break;
      kb++;
    }
    // 2. The soft edge, from there.
    const cap = kb + Math.round(depth * MAX_INSET);
    let k = kb;
    while (k < cap && k + 2 < profile.length && (profile[k]! + profile[k + 1]! + profile[k + 2]!) / 3 < 0.85 * plateau) k++;
    out[side] = Math.round((k / depth) * 10000) / 10000;
    out.black[side] = Math.round((kb / depth) * 10000) / 10000;
    if (k >= cap) out.basis[side] = 'cap';
  }
  return out;
}

export interface ImageStats {
  /** Per channel R, G, B: 0.1, 0.5, 50, 99.5, 99.9 percentiles. */
  percentiles: Array<{ p001: number; p005: number; p50: number; p995: number; p999: number }>;
  meanLuma: number;
  meanSaturation: number;
  clippedHighlights: number;
  clippedShadows: number;
}

/** Statistics of the picture inside the window, 3% in from each edge (away from the mount). */
export function measureStats(img: AnalysisImage): ImageStats {
  const { width: w, height: h, pixels, margin } = img;
  const x0 = Math.round(margin.x + (w - 2 * margin.x) * 0.03);
  const x1 = Math.round(w - margin.x - (w - 2 * margin.x) * 0.03);
  const y0 = Math.round(margin.y + (h - 2 * margin.y) * 0.03);
  const y1 = Math.round(h - margin.y - (h - 2 * margin.y) * 0.03);
  const hist = [new Array<number>(256).fill(0), new Array<number>(256).fill(0), new Array<number>(256).fill(0)];
  let n = 0, lumaSum = 0, satSum = 0, hi = 0, lo = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 3;
      const r = pixels[i]!, g = pixels[i + 1]!, b = pixels[i + 2]!;
      hist[0]![r]!++;
      hist[1]![g]!++;
      hist[2]![b]!++;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      lumaSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
      satSum += mx ? (mx - mn) / mx : 0;
      if (mx >= 250) hi++;
      if (mx <= 5) lo++;
      n++;
    }
  }
  const pct = (hst: number[], q: number) => {
    const target = q * n;
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hst[v]!;
      if (acc >= target) return v;
    }
    return 255;
  };
  const r4 = (v: number) => Math.round(v * 10000) / 10000;
  return {
    percentiles: hist.map((hst) => ({ p001: pct(hst, 0.001), p005: pct(hst, 0.005), p50: pct(hst, 0.5), p995: pct(hst, 0.995), p999: pct(hst, 0.999) })),
    meanLuma: Math.round((lumaSum / Math.max(1, n)) * 10) / 10,
    meanSaturation: r4(satSum / Math.max(1, n)),
    clippedHighlights: r4(hi / Math.max(1, n)),
    clippedShadows: r4(lo / Math.max(1, n))
  };
}
