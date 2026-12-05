import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db.js';
import { allRows, oneRow } from '../db.js';
import { extractFeatures, FEATURE_VERSION, type ExtractedFeatures } from './extract.js';
import { isInside, readSourceFile } from './sourceFiles.js';

export interface FeatureRunOptions {
  sourceRoot: string;
  /** Where thumbnails and crops go. Must be outside the source root. */
  cacheDir: string;
  concurrency?: number;
  /** Recompute even captures whose features are current. */
  force?: boolean;
  /** Only these capture ids (default: every paired capture). */
  captureIds?: string[];
  onProgress?: (progress: FeatureProgress) => void;
  shouldStop?: () => boolean;
}

export interface FeatureProgress {
  total: number;
  done: number;
  computed: number;
  skipped: number;
  errors: number;
}

export interface FeatureRunResult extends FeatureProgress {
  interrupted: boolean;
  seconds: number;
  /** Average compute time per capture actually processed, in ms. */
  averageMs: number | null;
}

interface Candidate {
  capture_id: string;
  jpeg_file_id: string;
  relative_path: string;
  content_hash: string | null;
  existing_sha: string | null;
  existing_version: number | null;
  existing_thumb: string | null;
}

export function assertCacheOutsideSource(cacheDir: string, sourceRoot: string): void {
  if (isInside(cacheDir, sourceRoot)) {
    throw new Error(`The cache folder (${cacheDir}) is inside the source root (${sourceRoot}). Phase 2 never writes there; choose another reports folder.`);
  }
}

export async function runFeatures(db: Db, options: FeatureRunOptions): Promise<FeatureRunResult> {
  assertCacheOutsideSource(options.cacheDir, options.sourceRoot);
  const started = Date.now();
  const candidates = allRows<Candidate>(
    db,
    `SELECT c.capture_id, c.jpeg_file_id, f.relative_path, f.content_hash,
            cf.jpeg_sha256 AS existing_sha, cf.feature_version AS existing_version, cf.thumb_path AS existing_thumb
       FROM captures c
       JOIN files f ON f.file_id = c.jpeg_file_id
       LEFT JOIN capture_features cf ON cf.capture_id = c.capture_id
      WHERE c.pairing_status = 'paired' AND f.presence = 'present'
      ORDER BY c.sequence_number, f.relative_path`
  ).filter((c) => !options.captureIds || options.captureIds.includes(c.capture_id));

  const progress: FeatureProgress = { total: candidates.length, done: 0, computed: 0, skipped: 0, errors: 0 };
  const isCurrent = (c: Candidate) =>
    !options.force &&
    c.existing_sha !== null &&
    c.existing_sha === c.content_hash &&
    c.existing_version === FEATURE_VERSION &&
    c.existing_thumb !== null &&
    fs.existsSync(path.join(options.cacheDir, c.existing_thumb));

  let computeMs = 0;
  let next = 0;
  let stopped = false;
  const worker = async () => {
    while (next < candidates.length) {
      if (options.shouldStop?.()) {
        stopped = true;
        return;
      }
      const candidate = candidates[next++]!;
      if (isCurrent(candidate)) {
        progress.skipped++;
      } else {
        const t0 = Date.now();
        const ok = await processCapture(db, options, candidate);
        computeMs += Date.now() - t0;
        progress.computed++;
        if (!ok) progress.errors++;
      }
      progress.done++;
      options.onProgress?.({ ...progress });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 3) }, worker));

  return {
    ...progress,
    interrupted: stopped && progress.done < progress.total,
    seconds: (Date.now() - started) / 1000,
    averageMs: progress.computed ? Math.round(computeMs / progress.computed) : null
  };
}

function cachePaths(sha: string) {
  const shard = sha.slice(0, 2);
  return { thumb: `thumbs/${shard}/${sha}.jpg`, crop: `crops/${shard}/${sha}.jpg` };
}

function writeAtomically(cacheDir: string, relative: string, data: Buffer): void {
  const target = path.join(cacheDir, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.partial-${process.pid}`;
  fs.writeFileSync(temporary, data);
  fs.renameSync(temporary, target);
}

/** Returns false when the capture could not be processed (recorded with status 'error'). */
async function processCapture(db: Db, options: FeatureRunOptions, candidate: Candidate): Promise<boolean> {
  const t0 = Date.now();
  let features: ExtractedFeatures;
  try {
    const jpeg = await readSourceFile(options.sourceRoot, candidate.relative_path);
    features = await extractFeatures(jpeg);
    if (candidate.content_hash && features.sha256 !== candidate.content_hash) {
      throw new Error('The JPEG has changed since the inventory; run "pnpm inventory scan" first');
    }
  } catch (error) {
    saveError(db, candidate, error instanceof Error ? error.message : String(error));
    return false;
  }

  const paths = cachePaths(features.sha256);
  writeAtomically(options.cacheDir, paths.thumb, features.thumbJpeg);
  if (features.cropJpeg) writeAtomically(options.cacheDir, paths.crop, features.cropJpeg);

  const { slide, quality } = features;
  upsert(db, {
    capture_id: candidate.capture_id,
    jpeg_file_id: candidate.jpeg_file_id,
    jpeg_sha256: features.sha256,
    feature_version: FEATURE_VERSION,
    status: slide.status,
    flags_json: JSON.stringify(slide.flags),
    error: null,
    original_width: features.originalWidth,
    original_height: features.originalHeight,
    thumb_path: paths.thumb,
    thumb_width: features.thumbWidth,
    thumb_height: features.thumbHeight,
    crop_path: features.cropJpeg ? paths.crop : null,
    corners_json: features.cornersFull ? JSON.stringify(features.cornersFull) : null,
    angle: slide.rect ? Math.round(slide.rect.angle * 100) / 100 : null,
    slide_width: features.slideSizeFull?.width ?? null,
    slide_height: features.slideSizeFull?.height ?? null,
    aspect: slide.aspect,
    portrait: slide.portrait === null ? null : slide.portrait ? 1 : 0,
    area_fraction: slide.areaFraction,
    fill_ratio: slide.fillRatio,
    edge_support_json: slide.edgeSupport ? JSON.stringify(slide.edgeSupport.map((v) => Math.round(v * 100) / 100)) : null,
    touches_frame_json: JSON.stringify(slide.touchesFrame),
    background_level: slide.backgroundLevel,
    normalized: features.normalized,
    phash8: features.phash8,
    mean_luma: quality?.meanLuma ?? null,
    contrast: quality?.contrast ?? null,
    saturation: quality?.saturation ?? null,
    sharpness: quality?.sharpness ?? null,
    clipped_shadows_pct: quality?.clippedShadowsPct ?? null,
    clipped_highlights_pct: quality?.clippedHighlightsPct ?? null,
    compute_ms: Date.now() - t0,
    computed_at: new Date().toISOString()
  });
  return true;
}

function saveError(db: Db, candidate: Candidate, message: string): void {
  const existing = oneRow<{ capture_id: string }>(db, 'SELECT capture_id FROM capture_features WHERE capture_id = ?', candidate.capture_id);
  if (existing) {
    // Keep nothing stale: a failed rebuild leaves no features that look current.
    db.prepare('DELETE FROM capture_features WHERE capture_id = ?').run(candidate.capture_id);
  }
  upsert(db, {
    capture_id: candidate.capture_id,
    jpeg_file_id: candidate.jpeg_file_id,
    jpeg_sha256: candidate.content_hash ?? '',
    feature_version: FEATURE_VERSION,
    status: 'error',
    flags_json: '[]',
    error: message,
    computed_at: new Date().toISOString()
  });
}

type Row = Record<string, string | number | null | Buffer>;

function upsert(db: Db, row: Row): void {
  const columns = Object.keys(row);
  const sql =
    `INSERT INTO capture_features (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) ` +
    `ON CONFLICT(capture_id) DO UPDATE SET ${columns.filter((c) => c !== 'capture_id').map((c) => `${c} = excluded.${c}`).join(', ')}`;
  db.prepare(sql).run(...(Object.values(row) as Array<string | number | null | Buffer>));
}
