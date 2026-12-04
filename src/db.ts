import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Inventory database. Holds everything the tool knows; the report files are
 * regenerated from it and never read back.
 *
 * Schema changes are applied in order by `migrations`, tracked with
 * PRAGMA user_version.
 */
const migrations: string[] = [
  `
  CREATE TABLE runs (
    run_id TEXT PRIMARY KEY,
    started_at TEXT NOT NULL,
    completed_at TEXT,
    source_root TEXT NOT NULL,
    mode TEXT NOT NULL,                -- 'scan' | 'verify'
    status TEXT NOT NULL,              -- 'running' | 'completed' | 'completed-with-errors' | 'failed' | 'interrupted'
    pairing_validation TEXT,           -- 'passed' | 'failed'
    files_examined INTEGER NOT NULL DEFAULT 0,
    files_hashed INTEGER NOT NULL DEFAULT 0,
    summary_json TEXT,
    error TEXT
  );

  CREATE TABLE batches (
    batch_id TEXT PRIMARY KEY,
    relative_path TEXT NOT NULL UNIQUE,  -- folder relative to the source root ('' = the root itself)
    description TEXT,
    first_seen_run TEXT NOT NULL,
    last_seen_run TEXT NOT NULL
  );

  CREATE TABLE files (
    file_id TEXT PRIMARY KEY,
    relative_path TEXT NOT NULL UNIQUE,
    batch_id TEXT NOT NULL REFERENCES batches(batch_id),
    filename TEXT NOT NULL,
    stem_key TEXT NOT NULL,            -- filename without extension, upper-cased
    extension TEXT NOT NULL,           -- lower-case, with dot ('' if none)
    format TEXT,                       -- 'ARW' | 'JPEG' | NULL (not a supported image)
    file_size INTEGER NOT NULL,
    modified_time_ms REAL NOT NULL,
    content_hash TEXT,                 -- SHA-256 hex
    previous_content_hash TEXT,        -- set when the content was seen to change
    content_changed_run TEXT,
    hashed_at TEXT,
    capture_time_raw TEXT,             -- DateTimeOriginal exactly as the camera wrote it
    capture_time_offset TEXT,          -- OffsetTimeOriginal, if the camera wrote one
    camera_make TEXT,
    camera_model TEXT,
    camera_serial TEXT,
    shutter_count INTEGER,
    image_width INTEGER,
    image_height INTEGER,
    orientation INTEGER,
    detected_file_type TEXT,           -- what ExifTool says the file is
    readability_status TEXT NOT NULL,  -- 'valid' | 'invalid' | 'unreadable' | 'unsupported' | 'unverified'
    readability_detail TEXT,
    metadata_status TEXT NOT NULL,     -- 'extracted' | 'missing' | 'failed' | 'not-applicable'
    metadata_detail TEXT,
    presence TEXT NOT NULL,            -- 'present' | 'missing'
    first_seen_run TEXT NOT NULL,
    last_seen_run TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );
  CREATE INDEX files_batch_stem ON files(batch_id, stem_key);
  CREATE INDEX files_hash ON files(content_hash);

  CREATE TABLE captures (
    capture_id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL REFERENCES batches(batch_id),
    stem_key TEXT NOT NULL,
    raw_file_id TEXT REFERENCES files(file_id),
    jpeg_file_id TEXT REFERENCES files(file_id),
    pairing_status TEXT NOT NULL,      -- 'paired' | 'missing-jpeg' | 'missing-raw' | 'ambiguous' | 'no-files-present'
    sequence_number INTEGER,           -- digits of the camera filename, e.g. 2587 for DSC02587
    note TEXT,
    first_seen_run TEXT NOT NULL,
    last_updated_run TEXT NOT NULL,
    UNIQUE (batch_id, stem_key)
  );

  CREATE TABLE issues (
    issue_id TEXT PRIMARY KEY,
    issue_key TEXT NOT NULL UNIQUE,    -- deterministic, so a recurring problem keeps its issue
    type TEXT NOT NULL,
    severity TEXT NOT NULL,            -- 'error' | 'warning' | 'info'
    file_id TEXT,
    capture_id TEXT,
    batch_path TEXT,
    explanation TEXT NOT NULL,
    details_json TEXT,
    status TEXT NOT NULL,              -- 'open' | 'resolved' | 'dismissed'
    note TEXT,
    first_seen_run TEXT NOT NULL,
    last_seen_run TEXT NOT NULL,
    resolved_run TEXT
  );
  `
];

export type Db = DatabaseSync;

export function openDb(dbPath: string): Db {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let version = row.user_version; version < migrations.length; version++) {
    db.exec('BEGIN');
    try {
      db.exec(migrations[version]!);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

export function transaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// ---- Row types ----

export interface FileRow {
  file_id: string;
  relative_path: string;
  batch_id: string;
  filename: string;
  stem_key: string;
  extension: string;
  format: 'ARW' | 'JPEG' | null;
  file_size: number;
  modified_time_ms: number;
  content_hash: string | null;
  previous_content_hash: string | null;
  content_changed_run: string | null;
  hashed_at: string | null;
  capture_time_raw: string | null;
  capture_time_offset: string | null;
  camera_make: string | null;
  camera_model: string | null;
  camera_serial: string | null;
  shutter_count: number | null;
  image_width: number | null;
  image_height: number | null;
  orientation: number | null;
  detected_file_type: string | null;
  readability_status: 'valid' | 'invalid' | 'unreadable' | 'unsupported' | 'unverified';
  readability_detail: string | null;
  metadata_status: 'extracted' | 'missing' | 'failed' | 'not-applicable';
  metadata_detail: string | null;
  presence: 'present' | 'missing';
  first_seen_run: string;
  last_seen_run: string;
  first_seen_at: string;
  last_seen_at: string;
}

export interface BatchRow {
  batch_id: string;
  relative_path: string;
  description: string | null;
  first_seen_run: string;
  last_seen_run: string;
}

export type PairingStatus = 'paired' | 'missing-jpeg' | 'missing-raw' | 'ambiguous' | 'no-files-present';

export interface CaptureRow {
  capture_id: string;
  batch_id: string;
  stem_key: string;
  raw_file_id: string | null;
  jpeg_file_id: string | null;
  pairing_status: PairingStatus;
  sequence_number: number | null;
  note: string | null;
  first_seen_run: string;
  last_updated_run: string;
}

export type Severity = 'error' | 'warning' | 'info';

export interface IssueRow {
  issue_id: string;
  issue_key: string;
  type: string;
  severity: Severity;
  file_id: string | null;
  capture_id: string | null;
  batch_path: string | null;
  explanation: string;
  details_json: string | null;
  status: 'open' | 'resolved' | 'dismissed';
  note: string | null;
  first_seen_run: string;
  last_seen_run: string;
  resolved_run: string | null;
}

export interface RunRow {
  run_id: string;
  started_at: string;
  completed_at: string | null;
  source_root: string;
  mode: 'scan' | 'verify';
  status: 'running' | 'completed' | 'completed-with-errors' | 'failed' | 'interrupted';
  pairing_validation: 'passed' | 'failed' | null;
  files_examined: number;
  files_hashed: number;
  summary_json: string | null;
  error: string | null;
}

export function allRows<T>(db: Db, sql: string, ...params: (string | number | null)[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}

export function oneRow<T>(db: Db, sql: string, ...params: (string | number | null)[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}
