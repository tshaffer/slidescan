import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { allRows, oneRow, type Db } from '../db.js';
import { sha256File } from '../examine.js';
import { isInside, resolveInside } from '../features/sourceFiles.js';
import { findSlide } from '../import/displays.js';
import { copyVerified } from '../import/stage.js';
import type { Inset } from '../process/render.js';
import { resolveAll } from '../process/renderRun.js';
import { assertOutsideSource } from '../process/safety.js';
import { CAMERA_RAW_FRAME, cameraRawCrop, cameraRawSize, sidecarXml, type CameraRawCrop, type CameraRawSize } from './sidecar.js';

/**
 * `raw-edit`: a ready-to-edit RAW/XMP pair for a slide. The ARW is copied from the scan
 * archive (verified, never overwritten) into a working folder, by default
 * <Hand Edits>/<batch>/work/, and a Camera Raw sidecar beside it opens it as SlideScan
 * rendered it: turned, mirrored, straightened and cropped.
 *
 * Never a sidecar for the masters in Slides/Scans, or for Tedography's ARWs: the working
 * folder may not be in or around the scan archive, the import root or SlideScan's image
 * folders. An existing sidecar is never overwritten unless it is byte for byte the one
 * SlideScan wrote there (so nobody has edited it); anything else may hold your edits and
 * is left alone.
 */

export class RawEditError extends Error {}

export interface RawEditOptions {
  sourceRoot: string;
  handEditsDir: string;
  /** Folders a working copy may not go in or around (the import root, Processed, Cleaned). */
  protectedDirs: Record<string, string>;
  /** Put the pairs here instead of <Hand Edits>/<batch>/work/. */
  dest?: string;
  dryRun?: boolean;
  /** The capture size the sidecar math is valid for (tests use small fixtures). */
  frame?: { width: number; height: number };
}

export type ArwAction = 'copied' | 'present';
export type XmpAction = 'created' | 'current' | 'updated' | 'kept';

export interface RawEditLine {
  name: string;
  captureId: string;
  ok: boolean;
  arwPath: string | null;
  xmpPath: string | null;
  arw: ArwAction | null;
  xmp: XmpAction | null;
  crop: CameraRawCrop | null;
  /** What Camera Raw should show, and SlideScan's JPEG size, for comparison. */
  cameraRaw: CameraRawSize | null;
  slideScan: { width: number; height: number } | null;
  notes: string[];
  error: string | null;
}

interface ArwRow {
  relative_path: string;
  content_hash: string | null;
  presence: string;
}
interface RecordRow {
  xmp_sha256: string;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** The working folder must not be in, or contain, the scan archive or any protected folder. */
export function checkWorkingDir(dir: string, sourceRoot: string, protectedDirs: Record<string, string>): void {
  const all = { 'scan archive (Slides/Scans)': sourceRoot, ...protectedDirs };
  for (const [label, other] of Object.entries(all)) {
    if (isInside(dir, other) || isInside(other, dir)) throw new RawEditError(`Refused: ${dir} is in or around the ${label} folder (${other}). Working copies go elsewhere, e.g. Slides/Hand Edits/<batch>/work.`);
  }
}

export async function prepareRawEdits(db: Db, names: string[], options: RawEditOptions): Promise<RawEditLine[]> {
  const frame = options.frame ?? CAMERA_RAW_FRAME;
  const lines: RawEditLine[] = [];
  for (const name of names) {
    const line: RawEditLine = { name, captureId: '', ok: false, arwPath: null, xmpPath: null, arw: null, xmp: null, crop: null, cameraRaw: null, slideScan: null, notes: [], error: null };
    lines.push(line);
    try {
      await prepareOne(db, name, options, frame, line);
      line.ok = true;
    } catch (error) {
      line.error = error instanceof Error ? error.message : String(error);
    }
  }
  return lines;
}

async function prepareOne(db: Db, name: string, options: RawEditOptions, frame: { width: number; height: number }, line: RawEditLine): Promise<void> {
  const slide = findSlide(db, name);
  line.name = slide.name;
  line.captureId = slide.captureId;

  // SlideScan's current framing: the settings, and the render made from exactly them (its black trim is measured at render time).
  const r = resolveAll(db, { ids: [slide.captureId] })[0];
  if (!r) throw new RawEditError('no Phase 3 settings for this slide');
  const out = oneRow<{ settings_hash: string; settings_json: string; width: number; height: number }>(db, 'SELECT settings_hash, settings_json, width, height FROM processed_outputs WHERE capture_id = ?', slide.captureId);
  if (!out) throw new RawEditError('no render (run process-render)');
  if (out.settings_hash !== r.hash) throw new RawEditError('the render is older than the current settings (run process-render)');
  if (r.row.original_width !== frame.width || r.row.original_height !== frame.height) {
    throw new RawEditError(`the capture is ${r.row.original_width} × ${r.row.original_height}; sidecars are only validated for ${frame.width} × ${frame.height}`);
  }
  const rendered = JSON.parse(out.settings_json) as { totalInset?: Inset };
  if (!rendered.totalInset) throw new RawEditError('the render record has no inset (run process-render --force for this slide)');
  const crop = cameraRawCrop(r.effective.quad, rendered.totalInset, r.effective.orientation, frame);
  line.crop = crop;
  line.cameraRaw = cameraRawSize(crop, frame);
  line.slideScan = { width: out.width, height: out.height };
  if (!crop.insideFrame) {
    line.notes.push(
      `SlideScan's crop runs past the edge of the capture (part of the slide wasn't captured; SlideScan shows it black). Camera Raw can't crop outside the picture, so it will crop tighter: about ${line.cameraRaw.width} × ${line.cameraRaw.height} instead of ${out.width} × ${out.height}.`
    );
  }
  if (crop.misfit > 2) line.notes.push(`SlideScan's crop isn't quite rectangular (corners up to ${crop.misfit.toFixed(1)} px off); Camera Raw's crop is the nearest rectangle.`);

  // The master ARW.
  const arw = oneRow<ArwRow>(db, 'SELECT f.relative_path, f.content_hash, f.presence FROM captures c JOIN files f ON f.file_id = c.raw_file_id WHERE c.capture_id = ?', slide.captureId);
  if (!arw) throw new RawEditError('no ARW paired with this capture');
  if (arw.presence !== 'present' || !arw.content_hash) throw new RawEditError('the ARW is not present in the inventory');
  if (!/\.arw$/i.test(arw.relative_path)) throw new RawEditError(`the original is not an ARW: ${arw.relative_path}`);

  // The working folder and the pair's names.
  const dir = path.resolve(options.dest ?? path.join(options.handEditsDir, slide.batch, 'work'));
  checkWorkingDir(dir, options.sourceRoot, options.protectedDirs);
  const arwPath = path.join(dir, path.basename(arw.relative_path));
  const xmpPath = path.join(dir, `${path.basename(arw.relative_path, path.extname(arw.relative_path))}.xmp`);
  assertOutsideSource(options.sourceRoot, arwPath);
  line.arwPath = arwPath;
  line.xmpPath = xmpPath;

  // The ARW: copied if absent; if present, it must be this slide's ARW, unchanged.
  if (fs.existsSync(arwPath)) {
    if ((await sha256File(arwPath)) !== arw.content_hash) throw new RawEditError(`a different file is already at ${arwPath}; left alone`);
    line.arw = 'present';
  } else {
    if (!options.dryRun) await copyVerified(resolveInside(options.sourceRoot, arw.relative_path), arwPath, arw.content_hash);
    line.arw = 'copied';
  }

  // The sidecar: written if absent; replaced only if it's SlideScan's own, unedited.
  const xml = sidecarXml(crop);
  const xmlSha = sha256(xml);
  const record = oneRow<RecordRow>(db, 'SELECT xmp_sha256 FROM raw_edit_files WHERE xmp_path = ?', xmpPath);
  const sidecars = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.toLowerCase() === path.basename(xmpPath).toLowerCase()) : [];
  if (sidecars.length) {
    const existing = path.join(dir, sidecars[0]!);
    const sha = createHash('sha256').update(fs.readFileSync(existing)).digest('hex');
    if (sha === xmlSha) line.xmp = 'current';
    else if (record && record.xmp_sha256 === sha && sidecars[0] === path.basename(xmpPath)) line.xmp = 'updated';
    else {
      line.xmp = 'kept';
      line.notes.push(
        `${existing} already exists and isn't SlideScan's (it may hold your Camera Raw or Lightroom edits), so it was left alone and the slide's framing was not applied. To start over from SlideScan's framing, move that file aside and run this again.`
      );
      return;
    }
  } else line.xmp = 'created';
  if (options.dryRun || line.xmp === 'current') return;
  writeAtomically(xmpPath, xml, line.xmp === 'created');
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO raw_edit_files (xmp_path, capture_id, arw_path, arw_sha256, xmp_sha256, settings_hash, crop_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(xmp_path) DO UPDATE SET capture_id = excluded.capture_id, arw_path = excluded.arw_path, arw_sha256 = excluded.arw_sha256, xmp_sha256 = excluded.xmp_sha256,
       settings_hash = excluded.settings_hash, crop_json = excluded.crop_json, updated_at = excluded.updated_at`
  ).run(xmpPath, slide.captureId, arwPath, arw.content_hash, xmlSha, r.hash, JSON.stringify(crop), now, now);
}

function writeAtomically(file: string, text: string, mustBeNew: boolean): void {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(temp, text, { flag: 'wx' });
    if (mustBeNew && fs.existsSync(file)) throw new RawEditError(`${file} appeared meanwhile; left alone`);
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

/** Every pair SlideScan has prepared, for the report. */
export function rawEditFiles(db: Db): Array<{ xmp_path: string; arw_path: string; capture_id: string; updated_at: string }> {
  return allRows(db, 'SELECT xmp_path, arw_path, capture_id, updated_at FROM raw_edit_files ORDER BY xmp_path');
}

export function rawEditSummary(lines: RawEditLine[], dryRun = false): string {
  const out: string[] = [];
  for (const l of lines) {
    if (!l.ok) {
      out.push(`✗ ${l.name}: ${l.error}`);
      continue;
    }
    const arw = l.arw === 'copied' ? (dryRun ? 'would copy the ARW' : 'ARW copied') : 'ARW already there';
    const xmp = { created: dryRun ? 'would write the sidecar' : 'sidecar written', current: 'sidecar already current', updated: dryRun ? 'would update its sidecar' : 'sidecar updated', kept: 'existing sidecar kept' }[l.xmp!];
    out.push(`${l.xmp === 'kept' ? '!' : '✓'} ${l.name}: ${arw}, ${xmp}`);
    out.push(`    ${l.arwPath}`);
    out.push(`    ${l.xmpPath}`);
    if (l.crop && l.cameraRaw && l.slideScan) {
      out.push(
        `    Orientation ${l.crop.orientation}, straightened ${l.crop.angle.toFixed(2)}°; Camera Raw should show ${l.cameraRaw.width} × ${l.cameraRaw.height} (SlideScan's JPEG: ${l.slideScan.width} × ${l.slideScan.height}).`
      );
    }
    for (const n of l.notes) out.push(`    Note: ${n}`);
  }
  const bad = lines.filter((l) => !l.ok).length;
  const kept = lines.filter((l) => l.ok && l.xmp === 'kept').length;
  const ready = lines.length - bad - kept;
  out.push(
    '',
    `${ready} of ${lines.length} slide${lines.length === 1 ? '' : 's'} ready with SlideScan's framing` +
      (kept ? `; ${kept} with an existing sidecar left alone` : '') +
      (bad ? `; ${bad} not done` : '') +
      `.${dryRun ? ' (Dry run: nothing written.)' : ''}`
  );
  return out.join('\n');
}
