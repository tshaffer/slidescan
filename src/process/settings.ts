import type { Db } from '../db.js';
import { allRows, oneRow } from '../db.js';
import type { Point } from '../features/geometry.js';
import { isOrientation, type Orientation } from './orientation.js';

/**
 * Processing settings: only what a person approved or changed. Suggestions live in
 * process_suggestions and are never read as settings. Changes are made through
 * setSettings (decisions.ts), so they share the decision log and Z / ⇧Z undo.
 */

export type ProcessStatus = 'unreviewed' | 'approved' | 'exception';
export const PROCESS_STATUSES: ProcessStatus[] = ['unreviewed', 'approved', 'exception'];

export interface ProcessSettings {
  /** NULL: follow the suggestion. */
  orientation: Orientation | null;
  orientationConfirmed: boolean;
  /** A person said this picture has no clear "up" (abstract, fireworks, water). */
  orientationUnclear: boolean;
  /** Manual crop as a quad in source pixels; NULL: follow the suggestion. */
  crop: Point[] | null;
  corrections: 'auto' | 'off';
  overrides: Record<string, number> | null;
  restoration: boolean;
  note: string | null;
  status: ProcessStatus;
}

export const DEFAULT_SETTINGS: ProcessSettings = {
  orientation: null,
  orientationConfirmed: false,
  orientationUnclear: false,
  crop: null,
  corrections: 'auto',
  overrides: null,
  restoration: false,
  note: null,
  status: 'unreviewed'
};

export type SettingsPatch = Partial<ProcessSettings>;

export class SettingsError extends Error {}

interface Row {
  capture_id: string;
  orientation: number | null;
  orientation_confirmed: number;
  orientation_unclear: number;
  crop_json: string | null;
  corrections: string;
  overrides_json: string | null;
  restoration: number;
  note: string | null;
  status: string;
}

function fromRow(r: Row | undefined): ProcessSettings {
  if (!r) return { ...DEFAULT_SETTINGS };
  return {
    orientation: isOrientation(r.orientation) ? r.orientation : null,
    orientationConfirmed: r.orientation_confirmed === 1,
    orientationUnclear: r.orientation_unclear === 1,
    crop: r.crop_json ? (JSON.parse(r.crop_json) as Point[]) : null,
    corrections: r.corrections === 'off' ? 'off' : 'auto',
    overrides: r.overrides_json ? (JSON.parse(r.overrides_json) as Record<string, number>) : null,
    restoration: r.restoration === 1,
    note: r.note,
    status: (PROCESS_STATUSES as string[]).includes(r.status) ? (r.status as ProcessStatus) : 'unreviewed'
  };
}

export function getSettings(db: Db, captureId: string): ProcessSettings {
  return fromRow(oneRow<Row>(db, 'SELECT * FROM process_settings WHERE capture_id = ?', captureId));
}

export function allSettings(db: Db): Map<string, ProcessSettings> {
  return new Map(allRows<Row>(db, 'SELECT * FROM process_settings').map((r) => [r.capture_id, fromRow(r)]));
}

export function sameSettings(a: ProcessSettings, b: ProcessSettings): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function isDefault(s: ProcessSettings): boolean {
  return sameSettings(s, DEFAULT_SETTINGS);
}

/** Apply a patch, validating every field it names. Unknown fields are refused. */
export function applyPatch(current: ProcessSettings, patch: SettingsPatch): ProcessSettings {
  const next: ProcessSettings = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    switch (key) {
      case 'orientation':
        if (value !== null && !isOrientation(value)) throw new SettingsError(`Orientation must be 1–8 or null (got ${String(value)})`);
        next.orientation = value as Orientation | null;
        break;
      case 'orientationConfirmed':
      case 'orientationUnclear':
      case 'restoration':
        if (typeof value !== 'boolean') throw new SettingsError(`${key} must be true or false`);
        next[key] = value;
        break;
      case 'crop':
        if (value !== null && !(Array.isArray(value) && value.length === 4 && value.every((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y)))) {
          throw new SettingsError('A crop is four corners {x, y} or null');
        }
        next.crop = value === null ? null : (value as Point[]).map((p) => ({ x: p.x, y: p.y }));
        break;
      case 'corrections':
        if (value !== 'auto' && value !== 'off') throw new SettingsError("Corrections are 'auto' or 'off'");
        next.corrections = value;
        break;
      case 'overrides':
        if (value !== null && (typeof value !== 'object' || Object.values(value as object).some((v) => !Number.isFinite(v)))) {
          throw new SettingsError('Overrides are a map of numbers or null');
        }
        next.overrides = value as Record<string, number> | null;
        break;
      case 'note':
        if (value !== null && typeof value !== 'string') throw new SettingsError('A note is text or null');
        next.note = value === null ? null : (value as string).slice(0, 500);
        break;
      case 'status':
        if (!(PROCESS_STATUSES as unknown[]).includes(value)) throw new SettingsError(`Unknown status: ${String(value)}`);
        next.status = value as ProcessStatus;
        break;
      default:
        throw new SettingsError(`Unknown setting: ${key}`);
    }
  }
  // A confirmed orientation is either a specific one or "no clear up".
  if (next.orientationConfirmed && next.orientation === null && !next.orientationUnclear) {
    throw new SettingsError('A confirmed orientation needs an orientation, or must be marked unclear');
  }
  return next;
}

/** Write the row for one capture (inside the caller's transaction). */
export function writeSettings(db: Db, captureId: string, s: ProcessSettings, eventId: string, now: string): void {
  if (isDefault(s)) {
    db.prepare('DELETE FROM process_settings WHERE capture_id = ?').run(captureId);
    return;
  }
  db.prepare(
    `INSERT INTO process_settings (capture_id, orientation, orientation_confirmed, orientation_unclear, crop_json, corrections, overrides_json,
       restoration, note, status, event_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(capture_id) DO UPDATE SET orientation = excluded.orientation, orientation_confirmed = excluded.orientation_confirmed,
       orientation_unclear = excluded.orientation_unclear, crop_json = excluded.crop_json, corrections = excluded.corrections,
       overrides_json = excluded.overrides_json, restoration = excluded.restoration, note = excluded.note, status = excluded.status,
       event_id = excluded.event_id, updated_at = excluded.updated_at`
  ).run(
    captureId,
    s.orientation,
    s.orientationConfirmed ? 1 : 0,
    s.orientationUnclear ? 1 : 0,
    s.crop ? JSON.stringify(s.crop) : null,
    s.corrections,
    s.overrides ? JSON.stringify(s.overrides) : null,
    s.restoration ? 1 : 0,
    s.note,
    s.status,
    eventId,
    now
  );
}
