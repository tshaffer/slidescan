import type { Db } from '../db.js';
import { allRows } from '../db.js';
import type { Decision } from '../decisions/decisions.js';
import { loadJamGroups } from './groups.js';

/**
 * One row per capture for the Grid and Loupe views (Stage E): enough to show
 * a tile, filter and decide, without another request per capture.
 *
 * Flags are advisory (approved decision 5): they only help find captures to look
 * at, and never decide anything.
 */

/** Variance of the Laplacian below this: very soft (6 captures in the collection). */
export const SOFT_SHARPNESS = 100;
/** Luma standard deviation below this: very flat, possibly blank or fogged (5 captures). */
export const LOW_CONTRAST = 22;

export interface CaptureSummary {
  captureId: string;
  batch: string;
  stem: string;
  sequence: number;
  decision: Decision;
  duplicateOf: string | null;
  reason: string | null;
  note: string | null;
  areaStatus: string | null;
  flags: string[];
  sharpness: number | null;
  meanLuma: number | null;
  slideWidth: number | null;
  slideHeight: number | null;
  /** Id of the jam group this capture belongs to, if any. */
  jamGroup: string | null;
}

interface Row {
  capture_id: string;
  batch: string;
  stem: string;
  sequence_number: number;
  decision: Decision | null;
  duplicate_of: string | null;
  reason: string | null;
  note: string | null;
  status: string | null;
  flags_json: string | null;
  touches_frame_json: string | null;
  sharpness: number | null;
  contrast: number | null;
  mean_luma: number | null;
  slide_width: number | null;
  slide_height: number | null;
}

export function captureFlags(r: Pick<Row, 'status' | 'touches_frame_json' | 'sharpness' | 'contrast'>): string[] {
  const flags: string[] = [];
  if (r.status === null) flags.push('no slide features');
  else if (r.status !== 'ok') flags.push(`slide area ${r.status}`);
  const touches = r.touches_frame_json ? (JSON.parse(r.touches_frame_json) as string[]) : [];
  if (touches.length) flags.push(`slide touches frame (${touches.join(', ')})`);
  if (r.sharpness !== null && r.sharpness < SOFT_SHARPNESS) flags.push('very soft');
  if (r.contrast !== null && r.contrast < LOW_CONTRAST) flags.push('very low contrast');
  return flags;
}

export function loadCaptureSummaries(db: Db, ids?: string[]): CaptureSummary[] {
  const where = ids ? `WHERE c.capture_id IN (${ids.map(() => '?').join(',')})` : '';
  if (ids && !ids.length) return [];
  const rows = allRows<Row>(
    db,
    `SELECT c.capture_id, b.relative_path AS batch, c.stem_key AS stem, c.sequence_number,
            d.decision, d.duplicate_of, d.reason, d.note,
            f.status, f.flags_json, f.touches_frame_json, f.sharpness, f.contrast, f.mean_luma, f.slide_width, f.slide_height
       FROM captures c
       JOIN batches b ON b.batch_id = c.batch_id
       LEFT JOIN capture_decisions d ON d.capture_id = c.capture_id
       LEFT JOIN capture_features f ON f.capture_id = c.capture_id
       ${where}
      ORDER BY c.sequence_number IS NULL, c.sequence_number, b.relative_path, c.stem_key`,
    ...(ids ?? [])
  );
  const groupOf = new Map<string, string>();
  for (const g of loadJamGroups(db)) for (const m of g.members) groupOf.set(m.captureId, g.id);
  return rows.map((r) => ({
    captureId: r.capture_id,
    batch: r.batch,
    stem: r.stem,
    sequence: r.sequence_number,
    decision: r.decision ?? 'undecided',
    duplicateOf: r.duplicate_of,
    reason: r.reason,
    note: r.note,
    areaStatus: r.status,
    flags: captureFlags(r),
    sharpness: r.sharpness,
    meanLuma: r.mean_luma,
    slideWidth: r.slide_width,
    slideHeight: r.slide_height,
    jamGroup: groupOf.get(r.capture_id) ?? null
  }));
}
