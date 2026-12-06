import { createHash } from 'node:crypto';
import fs from 'node:fs';
import sharp from 'sharp';
import type { Db } from '../db.js';
import { allRows, transaction } from '../db.js';
import type { Point } from '../features/geometry.js';
import { analysisPath, makeAnalysisImage, measureInset, measureStats, type AnalysisImage } from './analysis.js';
import { proposeCorrections } from './corrections.js';
import { suggestCrop } from './crop.js';
import { isOrientation, type Orientation } from './orientation.js';
import { classifierVote, STAGE_A_THRESHOLDS, type VisionEvidence } from './orientationSuggest.js';
import { SourceGuard } from './safety.js';
import { runVision, visionHelper } from './vision.js';
import path from 'node:path';

/**
 * Phase 3, stage A: suggestions for every kept capture. Two passes, both incremental
 * and resumable:
 *
 * 1. Analysis: the straightened analysis image (from the original JPEG, read-only),
 *    crop suggestion, edge inset and proposed corrections. Written per capture.
 * 2. Vision: orientation evidence from the macOS Vision helper, filled in afterwards.
 *
 * Suggestions are never decisions: settings live in process_settings and are never
 * touched here. A SourceGuard stops the run if anything in the source folder changes.
 */

/**
 * 2: outside-the-frame samples attributed to the side facing the frame edge they cross.
 * 3: the inset first trims plain-black rows inside a loose window edge (stage B).
 */
export const SUGGEST_VERSION = 3;

interface CaptureRow {
  capture_id: string;
  batch: string;
  relative_path: string;
  jpeg_sha256: string;
  feature_version: number;
  status: string;
  flags_json: string;
  corners_json: string | null;
  angle: number | null;
  slide_width: number | null;
  slide_height: number | null;
  original_width: number;
  original_height: number;
  edge_support_json: string | null;
  sharpness: number | null;
  contrast: number | null;
}

export interface SuggestOptions {
  sourceRoot: string;
  cacheDir: string;
  force?: boolean;
  concurrency?: number;
  visionProcesses?: number;
  /** Stop after preparing this many (for trials). */
  limit?: number;
  onProgress?: (phase: 'analysis' | 'vision', done: number, total: number) => void;
}

export interface SuggestResult {
  captures: number;
  analyzed: number;
  visionDone: number;
  skipped: number;
  errors: string[];
  seconds: number;
}

function keptCaptures(db: Db): CaptureRow[] {
  return allRows<CaptureRow>(
    db,
    `SELECT c.capture_id, b.relative_path AS batch, f.relative_path, cf.jpeg_sha256, cf.feature_version, cf.status, cf.flags_json, cf.corners_json,
            cf.angle, cf.slide_width, cf.slide_height, cf.original_width, cf.original_height, cf.edge_support_json, cf.sharpness, cf.contrast
       FROM captures c
       JOIN batches b ON b.batch_id = c.batch_id
       JOIN capture_decisions d ON d.capture_id = c.capture_id AND d.decision = 'keep'
       JOIN capture_features cf ON cf.capture_id = c.capture_id
       JOIN files f ON f.file_id = cf.jpeg_file_id
      ORDER BY c.sequence_number, c.capture_id`
  );
}

/** Usual window size per batch (median of confident windows), as long and short sides. */
export function batchSizes(rows: CaptureRow[]): Map<string, { long: number; short: number }> {
  const by = new Map<string, { long: number[]; short: number[] }>();
  for (const r of rows) {
    if (r.status !== 'ok' || !r.slide_width || !r.slide_height) continue;
    const e = by.get(r.batch) ?? { long: [], short: [] };
    e.long.push(Math.max(r.slide_width, r.slide_height));
    e.short.push(Math.min(r.slide_width, r.slide_height));
    by.set(r.batch, e);
  }
  const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] ?? 0;
  return new Map([...by].map(([k, v]) => [k, { long: median(v.long), short: median(v.short) }]));
}

async function loadCachedAnalysis(file: string): Promise<AnalysisImage> {
  const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const m = 0.04 / 1.08;
  return { path: file, width: info.width, height: info.height, pixels: data, margin: { x: Math.round(info.width * m), y: Math.round(info.height * m) } };
}

export async function runSuggestions(db: Db, options: SuggestOptions): Promise<SuggestResult> {
  const started = Date.now();
  const rows = keptCaptures(db).filter((r) => r.corners_json && r.angle !== null && r.slide_width && r.slide_height);
  const guard = new SourceGuard(options.sourceRoot, [...new Set(rows.map((r) => path.dirname(r.relative_path)))]);
  const sizes = batchSizes(rows);
  const current = new Map(
    allRows<{ capture_id: string; suggest_version: number; jpeg_sha256: string; feature_version: number; vision_json: string | null; analysis_path: string | null }>(
      db,
      'SELECT capture_id, suggest_version, jpeg_sha256, feature_version, vision_json, analysis_path FROM process_suggestions'
    ).map((r) => [r.capture_id, r])
  );
  const isCurrent = (r: CaptureRow) => {
    const s = current.get(r.capture_id);
    return !options.force && s && s.suggest_version === SUGGEST_VERSION && s.jpeg_sha256 === r.jpeg_sha256 && s.feature_version === r.feature_version;
  };
  let todo = rows.filter((r) => !isCurrent(r));
  const alreadyCurrent = rows.length - todo.length;
  if (options.limit !== undefined) todo = todo.slice(0, options.limit);
  const errors: string[] = [];
  const upsert = db.prepare(
    `INSERT INTO process_suggestions (capture_id, suggest_version, jpeg_sha256, feature_version, analysis_path, vision_json, crop_json, corrections_json, flags_json, error, computed_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
     ON CONFLICT(capture_id) DO UPDATE SET suggest_version = excluded.suggest_version, jpeg_sha256 = excluded.jpeg_sha256,
       feature_version = excluded.feature_version, analysis_path = excluded.analysis_path,
       -- Vision reads only the analysis image: keep its evidence while that image is the same one.
       vision_json = CASE WHEN process_suggestions.analysis_path = excluded.analysis_path AND NOT ? THEN process_suggestions.vision_json ELSE NULL END, crop_json = excluded.crop_json,
       corrections_json = excluded.corrections_json, flags_json = excluded.flags_json, error = excluded.error, computed_at = excluded.computed_at`
  );

  // Pass 1: analysis.
  let analyzed = 0;
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const r = todo[next++]!;
      const now = new Date().toISOString();
      try {
        const corners = JSON.parse(r.corners_json!) as Point[];
        const cached = analysisPath(options.cacheDir, r.jpeg_sha256);
        const img = fs.existsSync(cached)
          ? await loadCachedAnalysis(cached)
          : await makeAnalysisImage(options.sourceRoot, options.cacheDir, {
              relativePath: r.relative_path,
              jpegSha256: r.jpeg_sha256,
              corners,
              angle: r.angle!,
              slideWidth: r.slide_width!,
              slideHeight: r.slide_height!
            });
        const size = sizes.get(r.batch);
        const landscape = r.slide_width! >= r.slide_height!;
        const crop = suggestCrop({
          corners,
          frameWidth: r.original_width,
          frameHeight: r.original_height,
          areaStatus: r.status,
          areaFlags: JSON.parse(r.flags_json) as string[],
          edgeSupport: r.edge_support_json ? (JSON.parse(r.edge_support_json) as number[]) : null,
          batchSize: size ? { width: landscape ? size.long : size.short, height: landscape ? size.short : size.long } : null
        });
        const inset = measureInset(img);
        const stats = measureStats(img);
        const corrections = proposeCorrections(stats, { sharpness: r.sharpness, contrast: r.contrast });
        const flags = [
          ...(crop.class !== 'confident' ? [`crop ${crop.class}`] : []),
          ...corrections.restoration.map((x) => `restoration: ${x}`)
        ];
        upsert.run(
          r.capture_id, SUGGEST_VERSION, r.jpeg_sha256, r.feature_version, path.relative(options.cacheDir, img.path),
          JSON.stringify({ ...crop, inset }), JSON.stringify({ ...corrections, stats }), JSON.stringify(flags), null, now, options.force ? 1 : 0
        );
        analyzed++;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push(`${r.relative_path}: ${message}`);
        upsert.run(r.capture_id, SUGGEST_VERSION, r.jpeg_sha256, r.feature_version, null, null, null, '["error"]', message, now, 1);
      }
      if (analyzed % 200 === 0) guard.check();
      options.onProgress?.('analysis', analyzed + errors.length, todo.length);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 3) }, worker));
  guard.check();

  // Pass 2: Vision evidence for every current suggestion that has none.
  const needVision = allRows<{ capture_id: string; analysis_path: string }>(
    db,
    'SELECT capture_id, analysis_path FROM process_suggestions WHERE vision_json IS NULL AND analysis_path IS NOT NULL AND suggest_version = ?',
    SUGGEST_VERSION
  );
  let visionDone = 0;
  if (needVision.length) {
    const binary = await visionHelper(options.sourceRoot, options.cacheDir);
    const byPath = new Map(needVision.map((r) => [path.join(options.cacheDir, r.analysis_path), r.capture_id]));
    const setVision = db.prepare('UPDATE process_suggestions SET vision_json = ? WHERE capture_id = ?');
    const parts = Math.max(1, Math.min(options.visionProcesses ?? 2, needVision.length));
    const lists = Array.from({ length: parts }, (_, k) => [...byPath.keys()].filter((_, i) => i % parts === k));
    await Promise.all(
      lists.map((list) =>
        runVision(options.sourceRoot, options.cacheDir, binary, list, (imagePath, evidence) => {
          const id = byPath.get(imagePath);
          if (!id) return;
          setVision.run(JSON.stringify(evidence), id);
          visionDone++;
          if (visionDone % 200 === 0) guard.check();
          options.onProgress?.('vision', visionDone, needVision.length);
        })
      )
    );
  }
  guard.check();
  return { captures: rows.length, analyzed, visionDone, skipped: alreadyCurrent, errors, seconds: (Date.now() - started) / 1000 };
}

// ---- Calibration sample and batch defaults ----

export const CALIBRATION_SIZE = 200;
const MIN_PER_BATCH = 6;

/** A fixed, stratified sample of kept captures for orientation labels (made once). */
export function ensureCalibrationSample(db: Db, size = CALIBRATION_SIZE): string[] {
  const existing = allRows<{ capture_id: string }>(db, `SELECT capture_id FROM calibration_samples WHERE purpose = 'orientation' ORDER BY ordinal`);
  if (existing.length) return existing.map((r) => r.capture_id);
  const kept = allRows<{ capture_id: string; batch: string }>(
    db,
    `SELECT c.capture_id, b.relative_path AS batch FROM captures c JOIN batches b ON b.batch_id = c.batch_id
       JOIN capture_decisions d ON d.capture_id = c.capture_id AND d.decision = 'keep' ORDER BY c.capture_id`
  );
  const key = (id: string) => createHash('sha256').update(`orientation-calibration-v1:${id}`).digest('hex');
  const byBatch = new Map<string, string[]>();
  for (const k of kept) byBatch.set(k.batch, [...(byBatch.get(k.batch) ?? []), k.capture_id]);
  for (const list of byBatch.values()) list.sort((a, b) => key(a).localeCompare(key(b)));
  const quota = new Map([...byBatch].map(([b, list]) => [b, Math.min(list.length, Math.max(MIN_PER_BATCH, Math.round((list.length / kept.length) * size)))]));
  const chosen = [...byBatch].flatMap(([b, list]) => list.slice(0, quota.get(b)));
  chosen.sort((a, b) => key(a).localeCompare(key(b)));
  const now = new Date().toISOString();
  transaction(db, () => {
    const insert = db.prepare(`INSERT INTO calibration_samples (purpose, capture_id, ordinal, created_at) VALUES ('orientation', ?, ?, ?)`);
    chosen.forEach((id, i) => insert.run(id, i, now));
  });
  return chosen;
}

export interface BatchDefault {
  orientation: Orientation;
  share: number;
  count: number;
  basis: 'labels' | 'classifier';
}

/**
 * Orientation default per batch (approved refinement 1: per batch, not the collection).
 * From confirmed calibration labels when a batch has at least 5 and one orientation
 * holds 60%; otherwise from clear classifier votes (at least 10, 60%); otherwise none.
 */
export function batchDefaults(db: Db): Map<string, BatchDefault> {
  const labels = allRows<{ batch: string; orientation: number }>(
    db,
    `SELECT b.relative_path AS batch, s.orientation FROM process_settings s JOIN captures c USING(capture_id) JOIN batches b ON b.batch_id = c.batch_id
      WHERE s.orientation_confirmed = 1 AND s.orientation_unclear = 0 AND s.orientation IS NOT NULL`
  );
  const evidence = allRows<{ batch: string; vision_json: string }>(
    db,
    `SELECT b.relative_path AS batch, p.vision_json FROM process_suggestions p JOIN captures c USING(capture_id) JOIN batches b ON b.batch_id = c.batch_id
      WHERE p.vision_json IS NOT NULL`
  );
  const mode = (values: Orientation[]) => {
    const counts = new Map<Orientation, number>();
    for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
    const [best, n] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? [1, 0];
    return { orientation: best as Orientation, share: values.length ? n / values.length : 0, count: values.length };
  };
  const out = new Map<string, BatchDefault>();
  const batches = new Set([...labels.map((l) => l.batch), ...evidence.map((e) => e.batch)]);
  for (const batch of batches) {
    const fromLabels = labels.filter((l) => l.batch === batch && isOrientation(l.orientation)).map((l) => l.orientation as Orientation);
    if (fromLabels.length >= 5) {
      const m = mode(fromLabels);
      if (m.share >= 0.6) {
        out.set(batch, { ...m, basis: 'labels' });
        continue;
      }
    }
    const votes = evidence
      .filter((e) => e.batch === batch)
      .map((e) => classifierVote(JSON.parse(e.vision_json) as VisionEvidence))
      .filter((v): v is NonNullable<typeof v> => v !== null && v.margin >= STAGE_A_THRESHOLDS.classifierMargin)
      .map((v) => v.best);
    if (votes.length >= 10) {
      const m = mode(votes);
      if (m.share >= 0.6) out.set(batch, { ...m, basis: 'classifier' });
    }
  }
  return out;
}
