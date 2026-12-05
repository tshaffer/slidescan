import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { Db } from '../db.js';
import { oneRow } from '../db.js';
import { sampleRotated } from '../features/extract.js';
import type { Point } from '../features/geometry.js';
import { readSourceFile } from '../features/sourceFiles.js';
import { createHash } from 'node:crypto';

/**
 * Images for the review screen, looked up by capture id only.
 *
 * - 'crop': the 512 px deskewed crop from the feature cache (instant).
 * - 'review': the deskewed slide at close to full resolution, for 1:1 comparison
 *   of grain and dust. Made on first request from the original JPEG (read-only)
 *   and kept in <cache>/review/, named by the JPEG's hash.
 */

export const REVIEW_LONG_EDGE = 3600;
const CROP_INSET = 0.03; // as in the feature crop, so both images show the same area

interface FeatureRow {
  jpeg_sha256: string;
  crop_path: string | null;
  corners_json: string | null;
  angle: number | null;
  slide_width: number | null;
  slide_height: number | null;
  relative_path: string;
}

function featureRow(db: Db, captureId: string): FeatureRow | undefined {
  return oneRow<FeatureRow>(
    db,
    `SELECT cf.jpeg_sha256, cf.crop_path, cf.corners_json, cf.angle, cf.slide_width, cf.slide_height, f.relative_path
       FROM capture_features cf JOIN files f ON f.file_id = cf.jpeg_file_id WHERE cf.capture_id = ?`,
    captureId
  );
}

export function cropImagePath(db: Db, cacheDir: string, captureId: string): string | null {
  const row = featureRow(db, captureId);
  return row?.crop_path ? path.join(cacheDir, row.crop_path) : null;
}

const pending = new Map<string, Promise<string | null>>();

/** Each review image decodes a 24-megapixel original; two at a time keeps memory modest. */
const MAX_CONCURRENT = 2;
let running = 0;
const waiting: Array<() => void> = [];
async function limited<T>(job: () => Promise<T>): Promise<T> {
  if (running >= MAX_CONCURRENT) await new Promise<void>((resolve) => waiting.push(resolve));
  running++;
  try {
    return await job();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

export function reviewImagePath(db: Db, cacheDir: string, sourceRoot: string, captureId: string): Promise<string | null> {
  const row = featureRow(db, captureId);
  if (!row?.corners_json || row.angle === null || !row.slide_width || !row.slide_height) return Promise.resolve(null);
  if (!/^[0-9a-f]{64}$/.test(row.jpeg_sha256)) return Promise.resolve(null);
  const target = path.join(cacheDir, 'review', row.jpeg_sha256.slice(0, 2), `${row.jpeg_sha256}.jpg`);
  if (fs.existsSync(target)) return Promise.resolve(target);
  let job = pending.get(target);
  if (!job) {
    job = limited(() => makeReviewImage(sourceRoot, row, target)).finally(() => pending.delete(target));
    pending.set(target, job);
  }
  return job;
}

async function makeReviewImage(sourceRoot: string, row: FeatureRow, target: string): Promise<string | null> {
  const jpeg = await readSourceFile(sourceRoot, row.relative_path);
  if (createHash('sha256').update(jpeg).digest('hex') !== row.jpeg_sha256) {
    throw new Error(`${row.relative_path} has changed since its features were computed`);
  }
  const decoded = await sharp(jpeg).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  const corners = JSON.parse(row.corners_json!) as Point[];
  const center = { x: corners.reduce((s, c) => s + c.x, 0) / corners.length, y: corners.reduce((s, c) => s + c.y, 0) / corners.length };
  const slideW = row.slide_width! * (1 - 2 * CROP_INSET);
  const slideH = row.slide_height! * (1 - 2 * CROP_INSET);
  const scale = Math.min(1, REVIEW_LONG_EDGE / Math.max(slideW, slideH));
  const outW = Math.max(8, Math.round(slideW * scale));
  const outH = Math.max(8, Math.round(slideH * scale));
  const pixels = sampleRotated(decoded.data, decoded.info.width, decoded.info.height, center, row.angle!, slideW, slideH, outW, outH);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.tmp`;
  await sharp(pixels, { raw: { width: outW, height: outH, channels: 3 } }).jpeg({ quality: 90 }).toFile(temp);
  fs.renameSync(temp, target);
  return target;
}
