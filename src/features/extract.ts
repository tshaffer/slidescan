import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { Point } from './geometry.js';
import { PHASH_SIZE, phashAllOrientations } from './phash.js';
import { measureQuality, type QualityMeasures } from './quality.js';
import { detectSlideArea, type SlideAreaResult } from './slideArea.js';

/** Bump when anything below changes what is computed; every capture is then rebuilt. */
export const FEATURE_VERSION = 6;

export const THUMB_LONG_EDGE = 512;
const WORK_LONG_EDGE = 1536; // one decode at this size (JPEG shrink-on-load), everything else from it
const DETECT_LONG_EDGE = 768;
const CROP_LONG_EDGE = 512;
export const NORMALIZED_SIZE = 256;
/** Share of each side trimmed off the detected slide before features, so the mount edge doesn't dominate. */
const CROP_INSET = 0.03;

export interface ExtractedFeatures {
  sha256: string;
  originalWidth: number;
  originalHeight: number;
  thumbJpeg: Buffer;
  thumbWidth: number;
  thumbHeight: number;
  slide: SlideAreaResult;
  /** Slide corners in the original's full-resolution pixels (TL, TR, BR, BL of the slide's own frame). */
  cornersFull: [Point, Point, Point, Point] | null;
  /** Slide size along its own axes, in full-resolution pixels. */
  slideSizeFull: { width: number; height: number } | null;
  /** Deskewed slide (no 90° turns), long edge 512, as JPEG. Null if no slide was found. */
  cropJpeg: Buffer | null;
  /** Deskewed slide resampled to 256×256 grayscale (aspect not preserved). */
  normalized: Buffer | null;
  /** 8 × 8-byte perceptual hashes of the normalized crop, one per orientation. */
  phash8: Buffer | null;
  quality: QualityMeasures | null;
}

export async function extractFeatures(jpeg: Buffer): Promise<ExtractedFeatures> {
  const sha256 = createHash('sha256').update(jpeg).digest('hex');
  const meta = await sharp(jpeg).metadata();
  const originalWidth = meta.width ?? 0;
  const originalHeight = meta.height ?? 0;

  const work = await sharp(jpeg, { failOn: 'truncated' })
    .resize(WORK_LONG_EDGE, WORK_LONG_EDGE, { fit: 'inside' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const ww = work.info.width;
  const wh = work.info.height;
  const workRaw = () => sharp(work.data, { raw: { width: ww, height: wh, channels: 3 } });

  const thumb = await workRaw()
    .resize(THUMB_LONG_EDGE, THUMB_LONG_EDGE, { fit: 'inside' })
    .jpeg({ quality: 82 })
    .toBuffer({ resolveWithObject: true });

  const gray = await workRaw()
    .resize(DETECT_LONG_EDGE, DETECT_LONG_EDGE, { fit: 'inside' })
    .grayscale()
    .extractChannel(0)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const slide = detectSlideArea({ width: gray.info.width, height: gray.info.height, data: gray.data });

  const result: ExtractedFeatures = {
    sha256,
    originalWidth,
    originalHeight,
    thumbJpeg: thumb.data,
    thumbWidth: thumb.info.width,
    thumbHeight: thumb.info.height,
    slide,
    cornersFull: null,
    slideSizeFull: null,
    cropJpeg: null,
    normalized: null,
    phash8: null,
    quality: null
  };
  if (!slide.rect) return result;

  const toFull = originalWidth / gray.info.width;
  result.slideSizeFull = { width: round1(slide.rect.width * toFull), height: round1(slide.rect.height * toFull) };
  result.cornersFull = slide.corners!.map((p) => ({ x: round1(p.x * toFull), y: round1(p.y * toFull) })) as ExtractedFeatures['cornersFull'];

  // Deskewed crop, sampled straight from the working image along the slide's own axes.
  const toWork = ww / gray.info.width;
  const { center, width, height, angle } = slide.rect;
  const slideW = width * toWork * (1 - 2 * CROP_INSET);
  const slideH = height * toWork * (1 - 2 * CROP_INSET);
  const scale = CROP_LONG_EDGE / Math.max(slideW, slideH);
  const cw = Math.max(8, Math.round(slideW * scale));
  const ch = Math.max(8, Math.round(slideH * scale));
  const crop = sampleRotated(work.data, ww, wh, { x: center.x * toWork, y: center.y * toWork }, angle, slideW, slideH, cw, ch);

  result.quality = measureQuality(crop, cw, ch);
  const cropRaw = () => sharp(crop, { raw: { width: cw, height: ch, channels: 3 } });
  result.cropJpeg = await cropRaw().jpeg({ quality: 82 }).toBuffer();
  result.normalized = await cropRaw().resize(NORMALIZED_SIZE, NORMALIZED_SIZE, { fit: 'fill' }).grayscale().extractChannel(0).raw().toBuffer();
  const small = await sharp(result.normalized, { raw: { width: NORMALIZED_SIZE, height: NORMALIZED_SIZE, channels: 1 } })
    .resize(PHASH_SIZE, PHASH_SIZE, { fit: 'fill' })
    .extractChannel(0)
    .raw()
    .toBuffer();
  result.phash8 = phashAllOrientations(small);
  return result;
}

const round1 = (v: number) => Math.round(v * 10) / 10;

/** Bilinear sampling of an RGB image along a rotated rectangle's axes. */
export function sampleRotated(
  rgb: Buffer,
  w: number,
  h: number,
  center: Point,
  angleDegrees: number,
  rectW: number,
  rectH: number,
  outW: number,
  outH: number
): Buffer {
  const out = Buffer.alloc(outW * outH * 3);
  const t = (angleDegrees * Math.PI) / 180;
  const c = Math.cos(t);
  const s = Math.sin(t);
  for (let oy = 0; oy < outH; oy++) {
    const v = ((oy + 0.5) / outH - 0.5) * rectH;
    for (let ox = 0; ox < outW; ox++) {
      const u = ((ox + 0.5) / outW - 0.5) * rectW;
      const x = center.x + u * c - v * s - 0.5;
      const y = center.y + u * s + v * c - 0.5;
      const x0 = Math.max(0, Math.min(w - 1, Math.floor(x)));
      const y0 = Math.max(0, Math.min(h - 1, Math.floor(y)));
      const x1 = Math.min(w - 1, x0 + 1);
      const y1 = Math.min(h - 1, y0 + 1);
      const fx = Math.max(0, Math.min(1, x - x0));
      const fy = Math.max(0, Math.min(1, y - y0));
      for (let ch = 0; ch < 3; ch++) {
        const p00 = rgb[(y0 * w + x0) * 3 + ch]!;
        const p10 = rgb[(y0 * w + x1) * 3 + ch]!;
        const p01 = rgb[(y1 * w + x0) * 3 + ch]!;
        const p11 = rgb[(y1 * w + x1) * 3 + ch]!;
        out[(oy * outW + ox) * 3 + ch] = Math.round(
          p00 * (1 - fx) * (1 - fy) + p10 * fx * (1 - fy) + p01 * (1 - fx) * fy + p11 * fx * fy
        );
      }
    }
  }
  return out;
}
