import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { Db } from '../db.js';
import { allRows } from '../db.js';
import type { Point } from '../features/geometry.js';
import { analysisPath } from '../process/analysis.js';
import { windowPoint } from '../process/crop.js';
import type { Orientation } from '../process/orientation.js';
import { orientImage } from '../process/orientImage.js';
import { appliedInset, NO_INSET, PREVIEW_EDGE, renderSlide, settingsHash, totalInset, type DecodedSource, type EffectiveSettings, type Inset } from '../process/render.js';
import { cutOffInfo, type CutOffInfo } from '../process/exceptions.js';
import { batchAspects, DEFAULT_ASPECT, loadSource, resolveAll, type Resolved } from '../process/renderRun.js';
import { batchDefaults, type BatchDefault } from '../process/suggest.js';

/**
 * Stage C: the Process view's server side. One summary per kept capture (what it will be
 * rendered with and whether it needs a person), rendered previews on demand (cached by
 * settings hash, a few at a time), and the conversions the crop editor needs.
 *
 * The crop editor works on the analysis image: the straightened window with a 4% margin.
 * Rectangles travel as shares (0–1) of that image, so the browser never handles source
 * pixels or paths.
 */

export type ProcessStatus = 'unreviewed' | 'approved' | 'exception';

export interface ProcessItem {
  captureId: string;
  batch: string;
  stem: string;
  sequence: number;
  hash: string;
  status: ProcessStatus;
  orientation: Orientation;
  orientationSource: 'person' | 'suggestion';
  orientationConfident: boolean;
  orientationBasis: string;
  mirrorEvidence: boolean;
  cropClass: string;
  /** The suggestion's crop class, even when you set the crop yourself. */
  suggestedCropClass: string;
  cropSource: 'person' | 'suggestion';
  corrections: 'auto' | 'off';
  overrides: Record<string, number> | null;
  restoration: boolean;
  restorationHints: string[];
  correctionReasons: string[];
  cropReasons: string[];
  badges: { orient: boolean; crop: boolean; cutOff: boolean; restoration: boolean };
  /** Possibly cut off during scanning (even after a crop of yours): what is known about the loss. */
  cutOff: CutOffInfo | null;
  needsReview: boolean;
  /** The crop as a rectangle in the analysis image (shares), when it can be shown. */
  cropRect: Rect | null;
  /** The suggested crop, for "reset". */
  suggestedRect: Rect | null;
}

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Margin around the window in the analysis image, as a share of the window (analysis.ts). */
const MARGIN = 0.04;

/** Source point → share of the analysis image, and back (the straightening in analysis.ts). */
export function analysisFrame(x: Resolved) {
  const corners = JSON.parse(x.row.corners_json) as Point[];
  const cx = corners.reduce((s, c) => s + c.x, 0) / 4;
  const cy = corners.reduce((s, c) => s + c.y, 0) / 4;
  const t = (x.row.angle * Math.PI) / 180;
  const rectW = x.row.slide_width * (1 + 2 * MARGIN);
  const rectH = x.row.slide_height * (1 + 2 * MARGIN);
  return {
    toShare: (p: Point) => {
      const dx = p.x - cx, dy = p.y - cy;
      return { x: (dx * Math.cos(t) + dy * Math.sin(t)) / rectW + 0.5, y: (-dx * Math.sin(t) + dy * Math.cos(t)) / rectH + 0.5 };
    },
    toSource: (q: { x: number; y: number }): Point => {
      const u = (q.x - 0.5) * rectW, v = (q.y - 0.5) * rectH;
      return { x: cx + u * Math.cos(t) - v * Math.sin(t), y: cy + u * Math.sin(t) + v * Math.cos(t) };
    }
  };
}

const round = (v: number) => Math.round(v * 100000) / 100000;

/** The crop actually used (quad less its insets), as the bounding rectangle in analysis shares. */
export function cropRectFor(x: Resolved, inset: Inset): Rect {
  const f = analysisFrame(x);
  const q = x.effective.quad;
  const pts = [
    windowPoint(q, inset.left, inset.top),
    windowPoint(q, 1 - inset.right, inset.top),
    windowPoint(q, 1 - inset.right, 1 - inset.bottom),
    windowPoint(q, inset.left, 1 - inset.bottom)
  ].map(f.toShare);
  return { x0: round(Math.min(...pts.map((p) => p.x))), y0: round(Math.min(...pts.map((p) => p.y))), x1: round(Math.max(...pts.map((p) => p.x))), y1: round(Math.max(...pts.map((p) => p.y))) };
}

/** A person's rectangle (analysis shares) → crop quad in source pixels (TL, TR, BR, BL). */
export function rectToQuad(x: Resolved, r: Rect): Point[] {
  const f = analysisFrame(x);
  const x0 = Math.min(r.x0, r.x1), x1 = Math.max(r.x0, r.x1), y0 = Math.min(r.y0, r.y1), y1 = Math.max(r.y0, r.y1);
  return [f.toSource({ x: x0, y: y0 }), f.toSource({ x: x1, y: y0 }), f.toSource({ x: x1, y: y1 }), f.toSource({ x: x0, y: y1 })].map((p) => ({
    x: Math.round(p.x * 10) / 10,
    y: Math.round(p.y * 10) / 10
  }));
}

/**
 * Stage D trim: the largest upright rectangle inside `crop` (shares of the analysis image)
 * that holds only captured picture, i.e. every point maps inside the camera frame (less
 * `margin` pixels). Null when nothing in the crop lies outside the frame.
 */
export function capturedRect(x: Resolved, crop: Rect, margin = 2, n = 300): Rect | null {
  const f = analysisFrame(x);
  const w = x.row.original_width, h = x.row.original_height;
  const dx = (crop.x1 - crop.x0) / n, dy = (crop.y1 - crop.y0) / n;
  const inside: boolean[][] = [];
  let outside = 0;
  for (let j = 0; j < n; j++) {
    const row: boolean[] = [];
    for (let i = 0; i < n; i++) {
      const p = f.toSource({ x: crop.x0 + (i + 0.5) * dx, y: crop.y0 + (j + 0.5) * dy });
      const ok = p.x >= margin && p.x <= w - margin && p.y >= margin && p.y <= h - margin;
      if (!ok) outside++;
      row.push(ok);
    }
    inside.push(row);
  }
  if (!outside) return null;
  // Largest all-inside rectangle: per row, a histogram of runs upward, then the classic stack scan.
  const heights = new Array<number>(n).fill(0);
  let best = { area: 0, top: 0, bottom: 0, left: 0, right: 0 };
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) heights[i] = inside[j]![i] ? heights[i]! + 1 : 0;
    const stack: number[] = [];
    for (let i = 0; i <= n; i++) {
      const hgt = i === n ? 0 : heights[i]!;
      while (stack.length && heights[stack.at(-1)!]! >= hgt) {
        const top = stack.pop()!;
        const left = stack.length ? stack.at(-1)! + 1 : 0;
        const area = heights[top]! * (i - left);
        if (area > best.area) best = { area, top: j - heights[top]! + 1, bottom: j, left, right: i - 1 };
      }
      stack.push(i);
    }
  }
  if (!best.area) return { ...crop, x1: crop.x0, y1: crop.y0 };
  // Cell centers were tested; pull in one cell on each trimmed side so no cell edge reaches past the frame.
  const left = best.left > 0 ? best.left + 1 : 0;
  const right = best.right < n - 1 ? best.right - 1 : n - 1;
  const top = best.top > 0 ? best.top + 1 : 0;
  const bottom = best.bottom < n - 1 ? best.bottom - 1 : n - 1;
  return {
    x0: round(crop.x0 + left * dx),
    y0: round(crop.y0 + top * dy),
    x1: round(crop.x0 + (right + 1) * dx),
    y1: round(crop.y0 + (bottom + 1) * dy)
  };
}

export function needsReview(x: Resolved): { orient: boolean; crop: boolean; cutOff: boolean } {
  const orient = x.effective.orientationSource === 'suggestion' && !x.suggestion.confident && !x.settings.orientationUnclear;
  const crop = x.effective.cropSource === 'suggestion' && x.crop.class !== 'confident';
  return { orient, crop, cutOff: x.effective.cropSource === 'suggestion' && x.crop.class === 'cut-off' };
}

interface Sidecar {
  blackTrim: Inset;
  inset: Inset;
  width: number;
  height: number;
}

export class ProcessService {
  private defaults: Map<string, BatchDefault> | null = null;
  private aspects: Map<string, number> | null = null;
  private readonly sequences = new Map<string, number>();
  private queue: Array<() => Promise<void>> = [];
  private running = 0;
  private readonly inflight = new Map<string, Promise<string>>();
  private readonly decoded: Array<{ sha: string; source: Promise<DecodedSource> }> = [];

  constructor(
    private readonly db: Db,
    private readonly cacheDir: string,
    private readonly sourceRoot: string,
    private readonly concurrency = 3
  ) {}

  /** Batch defaults change only with confirmed labels; recomputed after any settings change. */
  invalidate(): void {
    this.defaults = null;
  }

  resolve(ids?: string[]): Resolved[] {
    this.defaults ??= batchDefaults(this.db);
    return resolveAll(this.db, { ids, defaults: this.defaults });
  }

  private sequence(id: string): number {
    if (!this.sequences.size) {
      for (const r of allRows<{ capture_id: string; n: number | null }>(this.db, 'SELECT capture_id, sequence_number AS n FROM captures')) this.sequences.set(r.capture_id, r.n ?? 0);
    }
    return this.sequences.get(id) ?? 0;
  }

  items(ids?: string[]): ProcessItem[] {
    return this.resolve(ids).map((x) => this.item(x)).sort((a, b) => a.batch.localeCompare(b.batch) || a.sequence - b.sequence || a.stem.localeCompare(b.stem));
  }

  item(x: Resolved): ProcessItem {
    const review = needsReview(x);
    this.aspects ??= batchAspects(this.db);
    const cut = cutOffInfo(x, this.aspects.get(x.row.batch) ?? DEFAULT_ASPECT);
    // A suggested crop of a slide that may be cut off always gets a look.
    const cutBadge = x.effective.cropSource === 'suggestion' && cut.possible;
    const cropReview = review.crop || cutBadge;
    const side = this.sidecar(x.hash);
    const inset = side?.inset ?? (x.effective.autoTrim ? null : totalInset(NO_INSET, x.effective.inset));
    // The suggested crop (for "reset" in the crop editor), with its insets when known.
    const suggested: EffectiveSettings = {
      ...x.effective,
      quad: x.crop.quad,
      cropSource: 'suggestion',
      autoTrim: true,
      inset: appliedInset(x.crop.inset, x.crop.extendedBy, x.crop.missing, x.crop.class === 'cut-off')
    };
    const suggestedInset = this.sidecar(settingsHash(x.row.jpeg_sha256, suggested))?.inset ?? suggested.inset;
    const restorationHints = x.proposal?.restoration ?? [];
    return {
      captureId: x.row.capture_id,
      batch: x.row.batch,
      stem: x.row.stem,
      sequence: this.sequence(x.row.capture_id),
      hash: x.hash,
      status: x.settings.status,
      orientation: x.effective.orientation,
      orientationSource: x.effective.orientationSource,
      orientationConfident: x.suggestion.confident,
      orientationBasis: x.settings.orientationUnclear ? 'no clear up' : x.effective.orientationSource === 'person' ? 'set by you' : x.suggestion.basis,
      mirrorEvidence: x.suggestion.mirrorEvidence,
      cropClass: x.effective.cropClass,
      suggestedCropClass: x.crop.class,
      cropSource: x.effective.cropSource,
      corrections: x.settings.corrections,
      overrides: x.settings.overrides,
      restoration: x.settings.restoration,
      restorationHints,
      correctionReasons: x.effective.corrections ? (x.settings.corrections === 'auto' ? (x.proposal?.reasons ?? []) : []) : [],
      // The cut-off part is shown on its own line (cutOff), so leave it out here.
      cropReasons: cut.possible ? x.crop.reasons.filter((r) => !r.startsWith('runs past the camera frame')) : x.crop.reasons,
      badges: { orient: review.orient, crop: cropReview, cutOff: cutBadge, restoration: x.settings.restoration || restorationHints.length > 0 },
      cutOff: cut.possible ? cut : null,
      needsReview: x.settings.status === 'unreviewed' && (review.orient || cropReview),
      cropRect: inset ? cropRectFor(x, inset) : null,
      suggestedRect: cropRectFor({ ...x, effective: suggested }, suggestedInset)
    };
  }

  // ---- Images ----

  private file(hash: string, suffix: string): string {
    return path.join(this.cacheDir, 'process', 'previews', hash.slice(0, 2), `${hash}${suffix}`);
  }

  private sidecar(hash: string): Sidecar | null {
    try {
      return JSON.parse(fs.readFileSync(this.file(hash, '-1600.json'), 'utf8')) as Sidecar;
    } catch {
      return null;
    }
  }

  private schedule<T>(job: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push(async () => {
        try {
          resolve(await job());
        } catch (error) {
          reject(error);
        }
      });
      this.pump();
    });
  }

  private pump(): void {
    while (this.running < this.concurrency && this.queue.length) {
      const job = this.queue.shift()!;
      this.running++;
      void job().finally(() => {
        this.running--;
        this.pump();
      });
    }
  }

  private source(x: Resolved): Promise<DecodedSource> {
    const hit = this.decoded.find((d) => d.sha === x.row.jpeg_sha256);
    if (hit) return hit.source;
    const source = loadSource(this.sourceRoot, x.row);
    this.decoded.push({ sha: x.row.jpeg_sha256, source });
    if (this.decoded.length > 2) this.decoded.shift();
    source.catch(() => {
      const i = this.decoded.findIndex((d) => d.source === source);
      if (i >= 0) this.decoded.splice(i, 1);
    });
    return source;
  }

  private once(key: string, make: () => Promise<string>): Promise<string> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = make().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  /** The 1600 px preview for these settings (rendered if missing), with its sidecar. */
  private preview(x: Resolved, effective: EffectiveSettings): Promise<string> {
    const hash = effective === x.effective ? x.hash : settingsHash(x.row.jpeg_sha256, effective);
    const target = this.file(hash, `-${PREVIEW_EDGE}.jpg`);
    if (fs.existsSync(target)) return Promise.resolve(target);
    return this.once(target, () =>
      this.schedule(async () => {
        if (fs.existsSync(target)) return target;
        const out = await renderSlide(await this.source(x), effective, { maxEdge: PREVIEW_EDGE, quality: 88 });
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const temp = `${target}.${process.pid}.tmp`;
        fs.writeFileSync(temp, out.jpeg);
        fs.renameSync(temp, target);
        const side: Sidecar = { blackTrim: out.blackTrim, inset: out.inset, width: out.width, height: out.height };
        fs.writeFileSync(this.file(hash, '-1600.json'), JSON.stringify(side));
        return target;
      })
    );
  }

  /**
   * kind: 'tile' (360 px), 'loupe' (1600 px), 'full' (full size), 'off' (1600 px, corrections
   * off: display only), 'original' (the straightened analysis image, oriented the same way,
   * with the crop drawn).
   */
  async image(id: string, kind: 'tile' | 'loupe' | 'full' | 'off' | 'original'): Promise<string | null> {
    const x = this.resolve([id])[0];
    if (!x) return null;
    if (kind === 'loupe') return this.preview(x, x.effective);
    if (kind === 'off') return this.preview(x, { ...x.effective, corrections: null });
    if (kind === 'tile') {
      const target = this.file(x.hash, '-tile.jpg');
      if (fs.existsSync(target)) return target;
      const big = await this.preview(x, x.effective);
      return this.once(target, async () => {
        const temp = `${target}.${process.pid}.tmp`;
        await sharp(big).resize(360, 360, { fit: 'inside' }).jpeg({ quality: 82 }).toFile(temp);
        fs.renameSync(temp, target);
        return target;
      });
    }
    if (kind === 'full') {
      const target = this.file(x.hash, '-full.jpg');
      if (fs.existsSync(target)) return target;
      return this.once(target, () =>
        this.schedule(async () => {
          const out = await renderSlide(await this.source(x), x.effective, { quality: 92 });
          const temp = `${target}.${process.pid}.tmp`;
          fs.writeFileSync(temp, out.jpeg);
          fs.renameSync(temp, target);
          return target;
        })
      );
    }
    // original: needs the sidecar's inset, so the preview comes first.
    await this.preview(x, x.effective);
    const target = this.file(x.hash, '-original.jpg');
    if (fs.existsSync(target)) return target;
    if (!fs.existsSync(analysisPath(this.cacheDir, x.row.jpeg_sha256))) return null; // Stage A analysis image missing
    return this.once(target, async () => {
      const src = analysisPath(this.cacheDir, x.row.jpeg_sha256);
      const meta = await sharp(src).metadata();
      const w = meta.width!, h = meta.height!;
      const side = this.sidecar(x.hash);
      const r = cropRectFor(x, side?.inset ?? x.effective.inset);
      const f = analysisFrame(x);
      const detected = (x.crop.detected ?? x.crop.quad).map(f.toShare);
      const pts = (list: Array<{ x: number; y: number }>) => list.map((p) => `${(p.x * w).toFixed(1)},${(p.y * h).toFixed(1)}`).join(' ');
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
        <polygon points="${pts(detected)}" fill="none" stroke="#ffffff" stroke-width="1.5" stroke-dasharray="6 4" opacity="0.7"/>
        <rect x="${r.x0 * w}" y="${r.y0 * h}" width="${(r.x1 - r.x0) * w}" height="${(r.y1 - r.y0) * h}" fill="none" stroke="#3ddc84" stroke-width="2"/></svg>`;
      const drawn = await sharp(src).composite([{ input: Buffer.from(svg) }]).png().toBuffer();
      const temp = `${target}.${process.pid}.tmp`;
      await (await orientImage(drawn, x.effective.orientation)).jpeg({ quality: 88 }).toFile(temp);
      fs.renameSync(temp, target);
      return target;
    });
  }
}
