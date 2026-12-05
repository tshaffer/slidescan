import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { Point } from '../features/geometry.js';
import { readSourceFile } from '../features/sourceFiles.js';
import { highPass3, orient, rotateImage, tileAgreement, type AlignedComparison, type Orientation } from './compare.js';

/**
 * Film-level verification. Two exposures of one physical slide share its grain,
 * dust and scratches; two photographs of the same scene, taken seconds apart,
 * don't, however alike they look. That detail only exists at high resolution,
 * so this reads the original JPEG (read-only) and samples the slide at 1024 px.
 */

export const HIRES_N = 1024;
const DECODE_LONG_EDGE = 3000; // JPEG shrink-on-load by 2; the slide is ~4000 px wide at full size
const INSET = 0.03;

export interface HiresImage {
  n: number;
  /** High-passed (image minus 3×3 mean) grayscale slide, n×n. */
  detail: Float32Array;
}

/** Decode the capture's JPEG and resample its slide quad to n×n grayscale, high-passed. */
export async function loadHires(sourceRoot: string, relativePath: string, expectedSha: string, cornersFull: Point[], n = HIRES_N): Promise<HiresImage> {
  const jpeg = await readSourceFile(sourceRoot, relativePath);
  const sha = createHash('sha256').update(jpeg).digest('hex');
  if (sha !== expectedSha) throw new Error(`${relativePath} has changed since its features were computed; run "pnpm inventory scan" and "features" first`);
  const meta = await sharp(jpeg).metadata();
  const decoded = await sharp(jpeg).resize(DECODE_LONG_EDGE, DECODE_LONG_EDGE, { fit: 'inside' }).grayscale().extractChannel(0).raw().toBuffer({ resolveWithObject: true });
  const w = decoded.info.width;
  const h = decoded.info.height;
  const data = decoded.data;
  const scale = w / (meta.width ?? w);
  const [tl, tr, br, bl] = cornersFull as [Point, Point, Point, Point];
  const out = new Float32Array(n * n);
  for (let y = 0; y < n; y++) {
    const v = INSET + ((1 - 2 * INSET) * (y + 0.5)) / n;
    for (let x = 0; x < n; x++) {
      const u = INSET + ((1 - 2 * INSET) * (x + 0.5)) / n;
      const px = ((tl.x * (1 - u) + tr.x * u) * (1 - v) + (bl.x * (1 - u) + br.x * u) * v) * scale - 0.5;
      const py = ((tl.y * (1 - u) + tr.y * u) * (1 - v) + (bl.y * (1 - u) + br.y * u) * v) * scale - 0.5;
      const x0 = Math.max(0, Math.min(w - 2, Math.floor(px)));
      const y0 = Math.max(0, Math.min(h - 2, Math.floor(py)));
      const fx = Math.max(0, Math.min(1, px - x0));
      const fy = Math.max(0, Math.min(1, py - y0));
      out[y * n + x] =
        data[y0 * w + x0]! * (1 - fx) * (1 - fy) + data[y0 * w + x0 + 1]! * fx * (1 - fy) + data[(y0 + 1) * w + x0]! * (1 - fx) * fy + data[(y0 + 1) * w + x0 + 1]! * fx * fy;
    }
  }
  return { n, detail: highPass3(out, n) };
}

export interface FilmComparison {
  /** Fine-detail correlation of the whole overlap at the best alignment. */
  film: number;
  /** Share of textured tiles that match: high only if the whole slide matches. */
  filmTiles: number;
}

function correlation(a: Float32Array, b: Float32Array, n: number, dx: number, dy: number, margin: number, step = 1): number {
  let count = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  const yEnd = Math.min(n - margin, n - margin + dy);
  const xEnd = Math.min(n - margin, n - margin + dx);
  for (let y = Math.max(margin, margin + dy); y < yEnd; y += step) {
    for (let x = Math.max(margin, margin + dx); x < xEnd; x += step) {
      const va = a[y * n + x]!;
      const vb = b[(y - dy) * n + (x - dx)]!;
      sa += va; sb += vb; saa += va * va; sbb += vb * vb; sab += va * vb; count++;
    }
  }
  if (count < 100) return 0;
  const denominator = Math.sqrt((saa - (sa * sa) / count) * (sbb - (sb * sb) / count));
  return denominator > 1e-9 ? (sab - (sa * sb) / count) / denominator : 0;
}

/**
 * Compare at film level, starting from the coarse alignment (256 px). The shift is
 * refined at full resolution, on the central part of the slide where lens distortion
 * and a small rotation error matter least.
 */
export function compareFilm(a: HiresImage, b: HiresImage, coarse: Pick<AlignedComparison, 'orientation' | 'rotation' | 'dx' | 'dy'>): FilmComparison {
  const n = a.n;
  const turned = coarse.orientation === 'r0' ? b.detail : orient(b.detail, n, coarse.orientation as Orientation);
  const bDetail = rotateImage(turned, n, coarse.rotation);
  const cx = Math.round(coarse.dx * n);
  const cy = Math.round(coarse.dy * n);
  const radius = Math.round((n / 256) * 2);
  const centerMargin = Math.round(n * 0.3);
  let best = { r: -Infinity, dx: cx, dy: cy };
  for (let ddy = -radius; ddy <= radius; ddy++) {
    for (let ddx = -radius; ddx <= radius; ddx++) {
      const r = correlation(a.detail, bDetail, n, cx + ddx, cy + ddy, centerMargin, 2);
      if (r > best.r) best = { r, dx: cx + ddx, dy: cy + ddy };
    }
  }
  return {
    film: correlation(a.detail, bDetail, n, best.dx, best.dy, Math.round(n * 0.05)),
    filmTiles: tileAgreement(a.detail, bDetail, n, best.dx, best.dy).matching
  };
}
