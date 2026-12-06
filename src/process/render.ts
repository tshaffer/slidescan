import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { Point } from '../features/geometry.js';
import { BLACK_ROW_LUMA, MAX_INSET, type ImageStats } from './analysis.js';
import type { CorrectionProposal } from './corrections.js';
import { SIDES, type CropClass, type Side } from './crop.js';
import { orientationOps, type Orientation } from './orientation.js';

/**
 * Phase 3, stage B: the renderer. One output JPEG from the camera JPEG and the effective
 * settings, in one resampling step:
 *
 * 1. Warp: the crop quad (source pixels, TL TR BR BL of the window's own frame) is mapped
 *    straight onto an upright rectangle, so skew costs no picture. The inset moves each
 *    side in by its measured share of the window. Mirroring is done here too.
 *    Picture outside the camera frame (a cut-off slide) was never captured: it stays
 *    black, never filled in or stretched (approved decision 3).
 * 2. Corrections: one lookup table per channel (levels, fade gains, warmth, midtones).
 * 3. Quarter turns, then JPEG quality 92, 4:4:4, sRGB profile, Orientation 1, and XMP
 *    naming the capture, the source hashes and the settings hash. No camera dates.
 *
 * The same source bytes, settings and PROCESSOR_VERSION give the same output bytes.
 */

/**
 * Bump when rendering changes, so every output is redone.
 * 2: plain black is trimmed at render time from the warped image, on every side
 *    (including widened and dark ones), up to RENDER_BLACK_TRIM_CAP.
 */
export const PROCESSOR_VERSION = 2;
/** Most plain black trimmed from one side at render time, as a share of the window. */
export const RENDER_BLACK_TRIM_CAP = 0.12;
/** Long edge of the reduced image the black trim is measured on (fixed, so previews and outputs agree). */
export const BLACK_MEASURE_EDGE = 1000;
export const OUTPUT_QUALITY = 92;
export const PREVIEW_EDGE = 1600;

export type Inset = Record<Side, number>;
export const NO_INSET: Inset = { top: 0, right: 0, bottom: 0, left: 0 };

export interface CorrectionParams {
  blackPoint: number;
  whitePoint: number;
  /** Per-channel gains (R, G, B) around each channel's own dark end, or null. */
  gains: [number, number, number] | null;
  /** Each channel's dark end (0.5th percentile), where gains pivot. */
  gainPivots: [number, number, number];
  exposureEv: number;
  /** Warmth steps: + warmer (more red, less blue), − cooler; 3% per step. */
  warmth: number;
}

export interface EffectiveSettings {
  orientation: Orientation;
  orientationSource: 'person' | 'suggestion';
  quad: Point[];
  cropSource: 'person' | 'suggestion';
  cropClass: CropClass | 'manual';
  /** The soft-edge inset, applied after the black trim. */
  inset: Inset;
  /** Trim plain black at render time (suggested crops; never a person's crop). */
  autoTrim: boolean;
  /** null: no corrections at all. */
  corrections: CorrectionParams | null;
}

const round = (v: number, d = 4) => Math.round(v * 10 ** d) / 10 ** d;

/**
 * The soft-edge inset applied to a suggested crop, after the render-time black trim:
 * what analysis measured beyond its plain black rows, at most MAX_INSET. Not applied to
 * a side widened for a weak edge (it carries a safety margin), or on a cut-off slide to a
 * side past the camera frame (no mount edge there; trimming would only cut picture).
 */
export function appliedInset(
  measured: (Partial<Inset> & { black?: Partial<Inset> }) | null | undefined,
  extendedBy: Partial<Record<Side, number>>,
  missing: Partial<Record<Side, number>>,
  cutOff: boolean
): Inset {
  const out: Inset = { ...NO_INSET };
  for (const s of SIDES) {
    if ((extendedBy[s] ?? 0) > 0 || (cutOff && (missing[s] ?? 0) > 0)) continue;
    out[s] = round(Math.max(0, Math.min(MAX_INSET, (measured?.[s] ?? 0) - (measured?.black?.[s] ?? 0))));
  }
  return out;
}

/**
 * Plain black inside the crop, per side of the window: rows (or columns) whose
 * 98th-percentile brightness is under BLACK_ROW_LUMA along the middle 90% of the side,
 * counted inward from the edge, at most `cap`. Only black is removed: never picture.
 */
export function measureBlackTrim(rgb: Buffer, w: number, h: number, cap = RENDER_BLACK_TRIM_CAP): Inset {
  const luma = (x: number, y: number) => {
    const i = (y * w + x) * 3;
    return 0.2126 * rgb[i]! + 0.7152 * rgb[i + 1]! + 0.0722 * rgb[i + 2]!;
  };
  const out: Inset = { ...NO_INSET };
  for (const side of SIDES) {
    const vertical = side === 'top' || side === 'bottom';
    const depth = vertical ? h : w;
    const along = vertical ? w : h;
    const limit = Math.floor(depth * cap);
    let k = 0;
    while (k < limit) {
      const values: number[] = [];
      for (let a = Math.floor(along * 0.05); a < Math.ceil(along * 0.95); a++) {
        if (side === 'top') values.push(luma(a, k));
        else if (side === 'bottom') values.push(luma(a, h - 1 - k));
        else if (side === 'left') values.push(luma(k, a));
        else values.push(luma(w - 1 - k, a));
      }
      values.sort((p, q) => p - q);
      if ((values[Math.floor(values.length * 0.98)] ?? 255) >= BLACK_ROW_LUMA) break;
      k++;
    }
    out[side] = round(k / depth);
  }
  return out;
}

/**
 * Correction parameters from the proposal (auto) plus a person's overrides.
 * 'off' drops the automatic part; overrides (exposureEv, warmth) still apply.
 */
export function correctionParams(
  proposal: (CorrectionProposal & { stats?: ImageStats }) | null,
  mode: 'auto' | 'off',
  overrides: Record<string, number> | null
): CorrectionParams | null {
  const auto = mode === 'auto' && proposal ? proposal : null;
  const extraEv = Math.max(-2, Math.min(2, overrides?.exposureEv ?? 0));
  const warmth = Math.max(-10, Math.min(10, Math.round(overrides?.warmth ?? 0)));
  if (!auto && !extraEv && !warmth) return null;
  const pivots = (auto?.stats?.percentiles.map((p) => p.p005) ?? [0, 0, 0]) as [number, number, number];
  const params: CorrectionParams = {
    blackPoint: auto?.blackPoint ?? 0,
    whitePoint: auto?.whitePoint ?? 255,
    gains: auto?.gains ?? null,
    gainPivots: pivots,
    exposureEv: round((auto?.exposureEv ?? 0) + extraEv, 3),
    warmth
  };
  const identity = params.blackPoint === 0 && params.whitePoint === 255 && !params.gains && params.exposureEv === 0 && params.warmth === 0;
  return identity ? null : params;
}

/** One 256-entry table per channel. Levels, then fade gains, then warmth, then midtones. */
export function buildLuts(c: CorrectionParams | null): [Uint8Array, Uint8Array, Uint8Array] {
  const luts: [Uint8Array, Uint8Array, Uint8Array] = [new Uint8Array(256), new Uint8Array(256), new Uint8Array(256)];
  for (let ch = 0; ch < 3; ch++) {
    for (let v = 0; v < 256; v++) {
      if (!c) {
        luts[ch]![v] = v;
        continue;
      }
      const span = Math.max(1, c.whitePoint - c.blackPoint);
      const level = (x: number) => ((x - c.blackPoint) / span) * 255;
      let x = level(v);
      if (c.gains) {
        const pivot = Math.max(0, level(c.gainPivots[ch]!));
        x = pivot + (x - pivot) * c.gains[ch]!;
      }
      if (c.warmth && ch !== 1) x *= 1 + (ch === 0 ? 0.03 : -0.03) * c.warmth;
      x = Math.max(0, Math.min(255, x));
      if (c.exposureEv) x = 255 * (x / 255) ** 2 ** -c.exposureEv;
      luts[ch]![v] = Math.max(0, Math.min(255, Math.round(x)));
    }
  }
  return luts;
}

const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/** Output size before turning: the quad's mean side lengths, less the inset. */
export function outputSize(quad: Point[], inset: Inset, scale = 1): { width: number; height: number } {
  const w = ((dist(quad[0]!, quad[1]!) + dist(quad[3]!, quad[2]!)) / 2) * (1 - inset.left - inset.right);
  const h = ((dist(quad[0]!, quad[3]!) + dist(quad[1]!, quad[2]!)) / 2) * (1 - inset.top - inset.bottom);
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

/**
 * Warp the quad onto an upright width × height rectangle, mirrored if asked, with the
 * lookup tables applied. Bilinear sampling; outside the frame is black.
 */
export function warpQuad(
  rgb: Buffer,
  w: number,
  h: number,
  quad: Point[],
  inset: Inset,
  outW: number,
  outH: number,
  mirror: boolean,
  luts: [Uint8Array, Uint8Array, Uint8Array]
): Buffer {
  const out = Buffer.alloc(outW * outH * 3);
  const [q0, q1, q2, q3] = quad as [Point, Point, Point, Point];
  const u0 = inset.left;
  const uSpan = 1 - inset.left - inset.right;
  const v0 = inset.top;
  const vSpan = 1 - inset.top - inset.bottom;
  for (let oy = 0; oy < outH; oy++) {
    const v = v0 + ((oy + 0.5) / outH) * vSpan;
    // Left and right edges of this row; points along it are a straight line between them.
    const lx = q0.x + (q3.x - q0.x) * v, ly = q0.y + (q3.y - q0.y) * v;
    const rx = q1.x + (q2.x - q1.x) * v, ry = q1.y + (q2.y - q1.y) * v;
    for (let ox = 0; ox < outW; ox++) {
      const col = mirror ? outW - 1 - ox : ox;
      const u = u0 + ((col + 0.5) / outW) * uSpan;
      const x = lx + (rx - lx) * u - 0.5;
      const y = ly + (ry - ly) * u - 0.5;
      const o = (oy * outW + ox) * 3;
      if (x < -0.5 || y < -0.5 || x > w - 0.5 || y > h - 0.5) continue; // never captured: black
      const x0 = Math.max(0, Math.min(w - 1, Math.floor(x)));
      const y0 = Math.max(0, Math.min(h - 1, Math.floor(y)));
      const x1 = Math.min(w - 1, x0 + 1);
      const y1 = Math.min(h - 1, y0 + 1);
      const fx = Math.max(0, Math.min(1, x - x0));
      const fy = Math.max(0, Math.min(1, y - y0));
      const i00 = (y0 * w + x0) * 3, i10 = (y0 * w + x1) * 3, i01 = (y1 * w + x0) * 3, i11 = (y1 * w + x1) * 3;
      for (let ch = 0; ch < 3; ch++) {
        const val = rgb[i00 + ch]! * (1 - fx) * (1 - fy) + rgb[i10 + ch]! * fx * (1 - fy) + rgb[i01 + ch]! * (1 - fx) * fy + rgb[i11 + ch]! * fx * fy;
        out[o + ch] = luts[ch]![Math.round(val)]!;
      }
    }
  }
  return out;
}

/** Canonical form of the effective settings (rounded, fixed key order) for hashing. */
export function canonicalSettings(e: EffectiveSettings): string {
  return JSON.stringify({
    orientation: e.orientation,
    quad: e.quad.map((p) => [round(p.x, 2), round(p.y, 2)]),
    inset: SIDES.map((s) => round(e.inset[s])),
    autoTrim: e.autoTrim,
    corrections: e.corrections
      ? [e.corrections.blackPoint, e.corrections.whitePoint, e.corrections.gains, e.corrections.gainPivots, e.corrections.exposureEv, e.corrections.warmth]
      : null
  });
}

/** Identifies one output: the source bytes, the settings that shape it, the renderer. */
export function settingsHash(sourceSha256: string, e: EffectiveSettings): string {
  return createHash('sha256').update(`slidescan-render-v${PROCESSOR_VERSION}\n${sourceSha256}\n${canonicalSettings(e)}`).digest('hex');
}

export interface RenderIdentity {
  captureId: string;
  jpegSha256: string;
  arwSha256: string | null;
  settingsHash: string;
}

const xmlEscape = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** XMP packet tracing the file back to its capture. Deliberately no dates. */
export function xmpPacket(id: RenderIdentity): string {
  const attr = (k: string, v: string | number | null) => (v === null ? '' : ` slidescan:${k}="${xmlEscape(String(v))}"`);
  return (
    `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>` +
    `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">` +
    `<rdf:Description rdf:about="" xmlns:slidescan="https://slidescan.local/ns/1.0/"` +
    attr('captureId', id.captureId) +
    attr('sourceJpegSha256', id.jpegSha256) +
    attr('originalArwSha256', id.arwSha256) +
    attr('settingsHash', id.settingsHash) +
    attr('processorVersion', PROCESSOR_VERSION) +
    `/></rdf:RDF></x:xmpmeta><?xpacket end="r"?>`
  );
}

export interface DecodedSource {
  data: Buffer;
  width: number;
  height: number;
}

export async function decodeSource(jpeg: Buffer): Promise<DecodedSource> {
  const { data, info } = await sharp(jpeg).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/** The plain-black trim for these settings, measured on a fixed-size reduction of the full source. */
export async function blackTrimFor(source: DecodedSource, e: EffectiveSettings): Promise<Inset> {
  if (!e.autoTrim) return { ...NO_INSET };
  const full = outputSize(e.quad, NO_INSET);
  const scale = Math.min(1, BLACK_MEASURE_EDGE / Math.max(full.width, full.height));
  const width = Math.max(1, Math.round(source.width * scale));
  const height = Math.max(1, Math.round(source.height * scale));
  const data = scale < 1 ? await sharp(source.data, { raw: { width: source.width, height: source.height, channels: 3 } }).resize(width, height, { fit: 'fill' }).raw().toBuffer() : source.data;
  const s = width / source.width;
  const size = outputSize(e.quad, NO_INSET, s);
  const pixels = warpQuad(data, width, height, e.quad.map((p) => ({ x: p.x * s, y: p.y * s })), NO_INSET, size.width, size.height, false, buildLuts(null));
  return measureBlackTrim(pixels, size.width, size.height);
}

/** Total inset: the black trim, then the soft-edge inset beyond it. */
export function totalInset(black: Inset, soft: Inset): Inset {
  const out: Inset = { ...NO_INSET };
  for (const s of SIDES) out[s] = round(black[s] + soft[s]);
  // Never trim away more than 60% of the window on one axis.
  if (out.left + out.right > 0.6) out.left = out.right = 0.3;
  if (out.top + out.bottom > 0.6) out.top = out.bottom = 0.3;
  return out;
}

/**
 * Render one slide. `maxEdge` makes a preview: the source is reduced first (proper
 * downsampling), then warped at the reduced scale. Full size when omitted.
 */
export async function renderSlide(
  source: DecodedSource,
  e: EffectiveSettings,
  options: { maxEdge?: number; identity?: RenderIdentity; quality?: number } = {}
): Promise<{ jpeg: Buffer; width: number; height: number; blackTrim: Inset; inset: Inset }> {
  const blackTrim = await blackTrimFor(source, e);
  const inset = totalInset(blackTrim, e.inset);
  const full = outputSize(e.quad, inset);
  let scale = 1;
  let src = source;
  if (options.maxEdge && Math.max(full.width, full.height) > options.maxEdge) {
    scale = options.maxEdge / Math.max(full.width, full.height);
    const width = Math.max(1, Math.round(source.width * scale));
    const height = Math.max(1, Math.round(source.height * scale));
    const data = await sharp(source.data, { raw: { width: source.width, height: source.height, channels: 3 } }).resize(width, height, { fit: 'fill' }).raw().toBuffer();
    src = { data, width, height };
    scale = width / source.width;
  }
  const quad = e.quad.map((p) => ({ x: p.x * scale, y: p.y * scale }));
  const size = outputSize(e.quad, inset, scale);
  const { rotate, mirror } = orientationOps(e.orientation);
  const pixels = warpQuad(src.data, src.width, src.height, quad, inset, size.width, size.height, mirror, buildLuts(e.corrections));
  let image = sharp(pixels, { raw: { width: size.width, height: size.height, channels: 3 } }).rotate(rotate);
  image = image.withExif({ IFD0: { Orientation: '1' } }).withIccProfile('srgb');
  if (options.identity) image = image.withXmp(xmpPacket(options.identity));
  const jpeg = await image.jpeg({ quality: options.quality ?? OUTPUT_QUALITY, chromaSubsampling: '4:4:4' }).toBuffer();
  const turned = rotate === 90 || rotate === 270;
  return { jpeg, width: turned ? size.height : size.width, height: turned ? size.width : size.height, blackTrim, inset };
}
