import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db.js';
import { allRows } from '../db.js';
import type { Point } from '../features/geometry.js';
import { readSourceFile } from '../features/sourceFiles.js';
import type { ImageStats } from './analysis.js';
import type { CorrectionProposal } from './corrections.js';
import type { CropSuggestion, Side } from './crop.js';
import {
  appliedInset,
  correctionParams,
  decodeSource,
  NO_INSET,
  PREVIEW_EDGE,
  PROCESSOR_VERSION,
  renderSlide,
  settingsHash,
  type DecodedSource,
  type EffectiveSettings
} from './render.js';
import { suggestOrientation, type OrientationSuggestion, type VisionEvidence } from './orientationSuggest.js';
import { assertOutsideSource, SourceGuard } from './safety.js';
import { allSettings, DEFAULT_SETTINGS, type ProcessSettings } from './settings.js';
import { batchDefaults, type BatchDefault } from './suggest.js';

/**
 * Phase 3, stage B: rendering runs. Incremental and resumable: an output is current while
 * its settings hash (source SHA + effective settings + processor version) is unchanged and
 * the file is there at its recorded size. Outputs go to <processedDir>/<batch>/<stem>.jpg,
 * written under a temporary name, hashed, then renamed. Never inside the source folder.
 */

export interface RenderRow {
  capture_id: string;
  batch: string;
  stem: string;
  relative_path: string;
  jpeg_sha256: string;
  arw_sha256: string | null;
  corners_json: string;
  angle: number;
  slide_width: number;
  slide_height: number;
  original_width: number;
  original_height: number;
  crop_json: string | null;
  corrections_json: string | null;
  vision_json: string | null;
}

export function renderRows(db: Db, ids?: string[]): RenderRow[] {
  if (ids && !ids.length) return [];
  const only = ids ? `AND c.capture_id IN (${ids.map(() => '?').join(', ')})` : '';
  return allRows<RenderRow>(
    db,
    `SELECT c.capture_id, b.relative_path AS batch, c.stem_key AS stem, f.relative_path, cf.jpeg_sha256, raw.content_hash AS arw_sha256,
            cf.corners_json, cf.angle, cf.slide_width, cf.slide_height, cf.original_width, cf.original_height, p.crop_json, p.corrections_json, p.vision_json
       FROM captures c
       JOIN batches b ON b.batch_id = c.batch_id
       JOIN capture_decisions d ON d.capture_id = c.capture_id AND d.decision = 'keep'
       JOIN capture_features cf ON cf.capture_id = c.capture_id
       JOIN files f ON f.file_id = cf.jpeg_file_id
       LEFT JOIN files raw ON raw.file_id = c.raw_file_id
       JOIN process_suggestions p ON p.capture_id = c.capture_id AND p.error IS NULL AND p.jpeg_sha256 = cf.jpeg_sha256
      WHERE p.crop_json IS NOT NULL ${only}
      ORDER BY b.relative_path, c.stem_key`,
    ...(ids ?? [])
  );
}

export interface Resolved {
  row: RenderRow;
  settings: ProcessSettings;
  effective: EffectiveSettings;
  suggestion: OrientationSuggestion;
  crop: CropSuggestion & { inset?: Partial<Record<Side, number>> & { basis?: Record<Side, string>; black?: Partial<Record<Side, number>> } };
  proposal: (CorrectionProposal & { stats?: ImageStats }) | null;
  hash: string;
}

/** What a capture would be rendered with now: a person's settings first, then suggestions. */
export function resolve(row: RenderRow, settings: ProcessSettings, batchDefault: OrientationSuggestion['orientation'] | null): Resolved {
  const crop = JSON.parse(row.crop_json!) as Resolved['crop'];
  const proposal = row.corrections_json ? (JSON.parse(row.corrections_json) as Resolved['proposal']) : null;
  const suggestion = suggestOrientation(row.vision_json ? (JSON.parse(row.vision_json) as VisionEvidence) : null, batchDefault);
  const manualCrop = settings.crop !== null;
  const effective: EffectiveSettings = {
    orientation: settings.orientation ?? suggestion.orientation,
    orientationSource: settings.orientation !== null ? 'person' : 'suggestion',
    quad: (manualCrop ? settings.crop! : crop.quad).map((p: Point) => ({ x: p.x, y: p.y })),
    cropSource: manualCrop ? 'person' : 'suggestion',
    cropClass: manualCrop ? 'manual' : crop.class,
    inset: manualCrop ? { ...NO_INSET } : appliedInset(crop.inset, crop.extendedBy, crop.missing, crop.class === 'cut-off'),
    autoTrim: !manualCrop,
    corrections: correctionParams(proposal, settings.corrections, settings.overrides)
  };
  return { row, settings, effective, suggestion, crop, proposal, hash: settingsHash(row.jpeg_sha256, effective) };
}

export function resolveAll(db: Db, options: { ids?: string[]; defaults?: Map<string, BatchDefault> } = {}): Resolved[] {
  const settings = allSettings(db);
  const defaults = options.defaults ?? batchDefaults(db);
  return renderRows(db, options.ids).map((r) => resolve(r, settings.get(r.capture_id) ?? { ...DEFAULT_SETTINGS }, defaults.get(r.batch)?.orientation ?? null));
}

/** Usual window aspect ratio (long / short) per batch: median over slides found cleanly. */
export function batchAspects(db: Db): Map<string, number> {
  const rows = allRows<{ batch: string; w: number; h: number }>(
    db,
    `SELECT b.relative_path AS batch, cf.slide_width AS w, cf.slide_height AS h
       FROM captures c JOIN batches b ON b.batch_id = c.batch_id JOIN capture_features cf ON cf.capture_id = c.capture_id
      WHERE cf.status = 'ok' AND cf.slide_width > 0 AND cf.slide_height > 0`
  );
  const by = new Map<string, number[]>();
  for (const r of rows) by.set(r.batch, [...(by.get(r.batch) ?? []), Math.max(r.w, r.h) / Math.min(r.w, r.h)]);
  return new Map([...by].map(([k, v]) => [k, [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]!]));
}

/** Usual 35 mm mount window aspect, when a batch has no clean slides to measure. */
export const DEFAULT_ASPECT = 1.477;

export function outputRelativePath(r: RenderRow): string {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9._ -]/g, '_');
  return path.join(r.batch ? r.batch.split('/').map(safe).join('/') : '_root', `${safe(r.stem)}.jpg`);
}

/** Read and decode the original camera JPEG, read-only, checking it is still the same file. */
export async function loadSource(sourceRoot: string, r: RenderRow): Promise<DecodedSource> {
  const jpeg = await readSourceFile(sourceRoot, r.relative_path);
  if (createHash('sha256').update(jpeg).digest('hex') !== r.jpeg_sha256) throw new Error(`${r.relative_path} has changed since its features were computed`);
  return decodeSource(jpeg);
}

export interface RenderOptions {
  sourceRoot: string;
  processedDir: string;
  /** Only these captures (default: every kept capture with a suggestion). */
  ids?: string[];
  force?: boolean;
  concurrency?: number;
  onProgress?: (done: number, total: number) => void;
}

export interface RenderResult {
  considered: number;
  rendered: number;
  current: number;
  errors: string[];
  seconds: number;
}

interface OutputRow {
  capture_id: string;
  settings_hash: string;
  output_path: string;
  bytes: number;
}

export async function runRender(db: Db, options: RenderOptions): Promise<RenderResult> {
  const started = Date.now();
  assertOutsideSource(options.sourceRoot, options.processedDir);
  const wanted = options.ids ? new Set(options.ids) : null;
  const all = resolveAll(db).filter((x) => !wanted || wanted.has(x.row.capture_id));
  const existing = new Map(allRows<OutputRow>(db, 'SELECT capture_id, settings_hash, output_path, bytes FROM processed_outputs').map((r) => [r.capture_id, r]));
  const isCurrent = (x: Resolved) => {
    const o = existing.get(x.row.capture_id);
    if (options.force || !o || o.settings_hash !== x.hash) return false;
    try {
      return fs.statSync(path.join(options.processedDir, o.output_path)).size === o.bytes;
    } catch {
      return false;
    }
  };
  const todo = all.filter((x) => !isCurrent(x));
  const guard = new SourceGuard(options.sourceRoot, [...new Set(todo.map((x) => path.dirname(x.row.relative_path)))]);
  const upsert = db.prepare(
    `INSERT INTO processed_outputs (capture_id, settings_hash, settings_json, source, source_sha256, arw_sha256, output_path, output_sha256, bytes, width, height, processor_version, rendered_at)
     VALUES (?, ?, ?, 'camera-jpeg', ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(capture_id) DO UPDATE SET settings_hash = excluded.settings_hash, settings_json = excluded.settings_json, source = excluded.source,
       source_sha256 = excluded.source_sha256, arw_sha256 = excluded.arw_sha256, output_path = excluded.output_path, output_sha256 = excluded.output_sha256,
       bytes = excluded.bytes, width = excluded.width, height = excluded.height, processor_version = excluded.processor_version, rendered_at = excluded.rendered_at`
  );
  const errors: string[] = [];
  let rendered = 0;
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const x = todo[next++]!;
      try {
        const source = await loadSource(options.sourceRoot, x.row);
        const out = await renderSlide(source, x.effective, {
          identity: { captureId: x.row.capture_id, jpegSha256: x.row.jpeg_sha256, arwSha256: x.row.arw_sha256, settingsHash: x.hash }
        });
        const rel = outputRelativePath(x.row);
        const target = path.join(options.processedDir, rel);
        assertOutsideSource(options.sourceRoot, target);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const temp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`);
        fs.writeFileSync(temp, out.jpeg);
        fs.renameSync(temp, target);
        const sha = createHash('sha256').update(out.jpeg).digest('hex');
        upsert.run(
          x.row.capture_id, x.hash, JSON.stringify({ ...x.effective, blackTrim: out.blackTrim, totalInset: out.inset }), x.row.jpeg_sha256, x.row.arw_sha256, rel, sha, out.jpeg.length,
          out.width, out.height, PROCESSOR_VERSION, new Date().toISOString()
        );
        rendered++;
      } catch (error) {
        errors.push(`${x.row.relative_path}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if ((rendered + errors.length) % 100 === 0) guard.check();
      options.onProgress?.(rendered + errors.length, todo.length);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(options.concurrency ?? 2, todo.length || 1)) }, worker));
  guard.check();
  return { considered: all.length, rendered, current: all.length - todo.length, errors, seconds: (Date.now() - started) / 1000 };
}

/** A cached preview (default 1600 px), keyed by its own settings hash. */
export async function previewFile(cacheDir: string, source: DecodedSource, x: Resolved, effective = x.effective, maxEdge = PREVIEW_EDGE): Promise<string> {
  const hash = settingsHash(x.row.jpeg_sha256, effective);
  const file = path.join(cacheDir, 'process', 'previews', hash.slice(0, 2), `${hash}-${maxEdge}.jpg`);
  if (fs.existsSync(file)) return file;
  const out = await renderSlide(source, effective, { maxEdge, quality: 88 });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, out.jpeg);
  fs.renameSync(temp, file);
  return file;
}
