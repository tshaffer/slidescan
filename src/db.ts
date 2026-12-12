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
  `,
  // Phase 2, stage A: per-capture image features. Keyed by capture id, valid for
  // one JPEG content hash and one feature_version; rebuilt when either changes.
  `
  CREATE TABLE capture_features (
    capture_id TEXT PRIMARY KEY REFERENCES captures(capture_id),
    jpeg_file_id TEXT NOT NULL REFERENCES files(file_id),
    jpeg_sha256 TEXT NOT NULL,
    feature_version INTEGER NOT NULL,
    status TEXT NOT NULL,              -- 'ok' | 'low-confidence' | 'failed' (slide area) | 'error' (could not process)
    flags_json TEXT NOT NULL,          -- advisory reasons, never grounds for rejection
    error TEXT,
    original_width INTEGER,
    original_height INTEGER,
    thumb_path TEXT,                   -- relative to the cache folder
    thumb_width INTEGER,
    thumb_height INTEGER,
    crop_path TEXT,
    corners_json TEXT,                 -- slide corners in full-resolution pixels: TL, TR, BR, BL
    angle REAL,                        -- degrees in (-45, 45]
    slide_width REAL,                  -- full-resolution pixels, along the slide's own axes
    slide_height REAL,
    aspect REAL,
    portrait INTEGER,
    area_fraction REAL,
    fill_ratio REAL,
    edge_support_json TEXT,
    touches_frame_json TEXT,
    background_level INTEGER,
    normalized BLOB,                   -- 256x256 grayscale, deskewed slide
    phash8 BLOB,                       -- 8 orientations x 8 bytes
    mean_luma REAL,
    contrast REAL,
    saturation REAL,
    sharpness REAL,
    clipped_shadows_pct REAL,
    clipped_highlights_pct REAL,
    compute_ms INTEGER,
    computed_at TEXT NOT NULL
  );
  CREATE INDEX capture_features_sha ON capture_features(jpeg_sha256);
  `,
  // Phase 2, stage B: aligned comparison of neighboring captures. Rows are kept per
  // detector_version, so results from an earlier detector stay available for comparison.
  // Scores are suggestions only; human labels and decisions live in their own tables.
  `
  CREATE TABLE pair_scores (
    capture_a TEXT NOT NULL REFERENCES captures(capture_id),   -- earlier in sequence
    capture_b TEXT NOT NULL REFERENCES captures(capture_id),
    detector_version INTEGER NOT NULL,
    sequence_gap INTEGER NOT NULL,     -- 1 = next capture
    jpeg_sha256_a TEXT NOT NULL,
    jpeg_sha256_b TEXT NOT NULL,
    feature_version INTEGER NOT NULL,
    orientation TEXT NOT NULL,         -- how B was turned to match A ('r0' = as captured)
    hash_distance INTEGER NOT NULL,    -- pHash bits differing (0-64) in that orientation
    rotation REAL NOT NULL,            -- extra rotation of B, degrees
    dx REAL NOT NULL,                  -- shift of B, share of the slide width
    dy REAL NOT NULL,
    peak REAL NOT NULL,                -- phase-correlation peak
    ncc REAL NOT NULL,                 -- image correlation on the overlap
    detail REAL NOT NULL,              -- fine-detail (grain, dust) correlation
    overlap REAL NOT NULL,
    class TEXT NOT NULL,               -- 'repeat' | 'possible' | 'different' (suggestion)
    computed_at TEXT NOT NULL,
    PRIMARY KEY (capture_a, capture_b, detector_version)
  );
  CREATE INDEX pair_scores_b ON pair_scores(capture_b);

  -- Calibration labels from the user: never written by detection.
  CREATE TABLE calibration_labels (
    capture_a TEXT NOT NULL REFERENCES captures(capture_id),
    capture_b TEXT NOT NULL REFERENCES captures(capture_id),
    label TEXT NOT NULL,               -- 'same-slide' | 'different' | 'unsure'
    note TEXT,
    source TEXT NOT NULL,              -- 'user' | 'known' (documented known pairs)
    labeled_at TEXT NOT NULL,
    PRIMARY KEY (capture_a, capture_b)
  );
  `,
  // Detector v2: film-level verification at high resolution (grain, dust), and the
  // 'similar' class (same scene, different photograph).
  `
  ALTER TABLE pair_scores ADD COLUMN coarse_tiles REAL;   -- share of matching tiles at 256 px
  ALTER TABLE pair_scores ADD COLUMN film REAL;           -- fine-detail correlation at 1024 px (NULL = not a candidate)
  ALTER TABLE pair_scores ADD COLUMN film_tiles REAL;     -- share of matching tiles at 1024 px
  `,
  // Phase 2, stage C: the user's decisions. An append-only log of actions and events;
  // the current state tables are updated in the same transaction. Nothing here is
  // written by detection, and nothing references detection rows.
  `
  CREATE TABLE review_sessions (
    session_id TEXT PRIMARY KEY,
    started_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    activity INTEGER NOT NULL DEFAULT 0,   -- increases with each save, so the latest session is unambiguous
    last_view TEXT,
    last_capture_id TEXT,
    filters_json TEXT
  );

  -- One row per user action (one keystroke may change several captures).
  CREATE TABLE decision_actions (
    action_id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL UNIQUE,       -- order of actions
    kind TEXT NOT NULL,                -- 'do' | 'undo' | 'redo'
    target_action_id TEXT REFERENCES decision_actions(action_id),  -- for undo / redo
    label TEXT,                        -- e.g. 'keeper chosen in group'
    session_id TEXT REFERENCES review_sessions(session_id),
    created_at TEXT NOT NULL
  );

  CREATE TABLE decision_events (
    event_id TEXT PRIMARY KEY,
    action_id TEXT NOT NULL REFERENCES decision_actions(action_id),
    capture_id TEXT NOT NULL REFERENCES captures(capture_id),
    decision TEXT NOT NULL,            -- 'keep' | 'reject' | 'duplicate' | 'needs-review' | 'undecided'
    duplicate_of TEXT REFERENCES captures(capture_id),
    reason TEXT,
    note TEXT,
    prev_decision TEXT NOT NULL,       -- state before this event, so undo needs no replay
    prev_duplicate_of TEXT,
    prev_reason TEXT,
    prev_note TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX decision_events_action ON decision_events(action_id);
  CREATE INDEX decision_events_capture ON decision_events(capture_id);

  -- Current state. A capture with no row is undecided.
  CREATE TABLE capture_decisions (
    capture_id TEXT PRIMARY KEY REFERENCES captures(capture_id),
    decision TEXT NOT NULL,
    duplicate_of TEXT REFERENCES captures(capture_id),
    reason TEXT,
    note TEXT,
    event_id TEXT NOT NULL REFERENCES decision_events(event_id),
    updated_at TEXT NOT NULL
  );
  CREATE INDEX capture_decisions_duplicate_of ON capture_decisions(duplicate_of);

  -- "Not the same slide" (and its reversal), logged like decisions so undo covers it.
  CREATE TABLE verdict_events (
    event_id TEXT PRIMARY KEY,
    action_id TEXT NOT NULL REFERENCES decision_actions(action_id),
    capture_a TEXT NOT NULL REFERENCES captures(capture_id),   -- the smaller id
    capture_b TEXT NOT NULL REFERENCES captures(capture_id),
    verdict TEXT,                      -- 'same-slide' | 'not-same-slide' | 'keep-both' | NULL (cleared)
    prev_verdict TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX verdict_events_action ON verdict_events(action_id);

  CREATE TABLE relation_verdicts (
    capture_a TEXT NOT NULL REFERENCES captures(capture_id),
    capture_b TEXT NOT NULL REFERENCES captures(capture_id),
    verdict TEXT NOT NULL,
    event_id TEXT NOT NULL REFERENCES verdict_events(event_id),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (capture_a, capture_b)
  );
  `,
  // Phase 2, stage F: collection-wide search. Pairs more than the neighbor window apart
  // whose hashes are close in some orientation, verified like neighbor pairs. Kept per
  // detector_version; suggestions only.
  `
  CREATE TABLE far_pairs (
    capture_a TEXT NOT NULL REFERENCES captures(capture_id),   -- earlier in sequence
    capture_b TEXT NOT NULL REFERENCES captures(capture_id),
    detector_version INTEGER NOT NULL,
    sequence_gap INTEGER NOT NULL,
    same_batch INTEGER NOT NULL,
    jpeg_sha256_a TEXT NOT NULL,
    jpeg_sha256_b TEXT NOT NULL,
    feature_version INTEGER NOT NULL,
    orientation TEXT NOT NULL,         -- how B was turned to match A
    hash_distance INTEGER NOT NULL,
    rotation REAL NOT NULL,
    dx REAL NOT NULL,
    dy REAL NOT NULL,
    peak REAL NOT NULL,
    ncc REAL NOT NULL,
    detail REAL NOT NULL,
    overlap REAL NOT NULL,
    coarse_tiles REAL,
    film REAL,                         -- NULL = did not pass the coarse gate
    film_tiles REAL,
    class TEXT NOT NULL,               -- 'rescan' | 'possible' | 'similar' | 'different'
    computed_at TEXT NOT NULL,
    PRIMARY KEY (capture_a, capture_b, detector_version)
  );
  CREATE INDEX far_pairs_b ON far_pairs(capture_b);
  CREATE INDEX far_pairs_class ON far_pairs(detector_version, class);
  `,
  // Phase 3, stage A: processing settings (what a person approved or changed; undoable
  // through the decision log) kept apart from suggestions (recomputed freely, never
  // read as decisions), plus the orientation calibration sample.
  `
  CREATE TABLE settings_events (
    event_id TEXT PRIMARY KEY,
    action_id TEXT NOT NULL REFERENCES decision_actions(action_id),
    capture_id TEXT NOT NULL REFERENCES captures(capture_id),
    settings_json TEXT NOT NULL,       -- the whole settings after the change
    prev_json TEXT NOT NULL,           -- and before it
    created_at TEXT NOT NULL
  );
  CREATE INDEX settings_events_action ON settings_events(action_id);
  CREATE TABLE process_settings (
    capture_id TEXT PRIMARY KEY REFERENCES captures(capture_id),
    orientation INTEGER,               -- 1..8 (EXIF meaning: how to turn the straightened scan upright); NULL = suggestion
    orientation_confirmed INTEGER NOT NULL DEFAULT 0,
    orientation_unclear INTEGER NOT NULL DEFAULT 0,  -- a person said the picture has no clear "up"
    crop_json TEXT,                    -- manual crop: quad in source pixels; NULL = suggestion
    corrections TEXT NOT NULL DEFAULT 'auto',        -- 'auto' | 'off'
    overrides_json TEXT,
    restoration INTEGER NOT NULL DEFAULT 0,
    note TEXT,
    status TEXT NOT NULL DEFAULT 'unreviewed',       -- 'unreviewed' | 'approved' | 'exception'
    event_id TEXT NOT NULL REFERENCES settings_events(event_id),
    updated_at TEXT NOT NULL
  );
  CREATE TABLE process_suggestions (
    capture_id TEXT PRIMARY KEY REFERENCES captures(capture_id),
    suggest_version INTEGER NOT NULL,
    jpeg_sha256 TEXT NOT NULL,
    feature_version INTEGER NOT NULL,
    analysis_path TEXT,                -- straightened 1024 px analysis image, relative to the cache
    vision_json TEXT,                  -- orientation evidence per orientation (classifier, faces, text)
    crop_json TEXT,                    -- class, quad, weak sides, estimated missing area, inset
    corrections_json TEXT,             -- proposed parameters and their reasons
    flags_json TEXT NOT NULL DEFAULT '[]',
    error TEXT,
    computed_at TEXT NOT NULL
  );
  CREATE TABLE calibration_samples (
    purpose TEXT NOT NULL,             -- 'orientation'
    capture_id TEXT NOT NULL REFERENCES captures(capture_id),
    ordinal INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (purpose, capture_id)
  );
  `,
  // Phase 3, stage B: one row per rendered output (the current one for each capture).
  // An output is current while settings_hash matches the effective settings now.
  `
  CREATE TABLE processed_outputs (
    capture_id TEXT PRIMARY KEY REFERENCES captures(capture_id),
    settings_hash TEXT NOT NULL,       -- source SHA + effective settings + processor version
    settings_json TEXT NOT NULL,       -- the effective settings it was rendered with
    source TEXT NOT NULL,              -- 'camera-jpeg' (a RAW developer may come later)
    source_sha256 TEXT NOT NULL,
    arw_sha256 TEXT,
    output_path TEXT NOT NULL,         -- relative to the processed-output folder
    output_sha256 TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    processor_version INTEGER NOT NULL,
    rendered_at TEXT NOT NULL
  );
  `,
  // Culling (after Phase 3): import / discard / pending for each kept, processed slide.
  // Its own action log, so its undo never touches Phase 2 or Phase 3 decisions.
  `
  CREATE TABLE cull_actions (
    action_id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL UNIQUE,
    kind TEXT NOT NULL,                -- 'do' | 'undo' | 'redo'
    target_action_id TEXT REFERENCES cull_actions(action_id),
    label TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE cull_events (
    event_id TEXT PRIMARY KEY,
    action_id TEXT NOT NULL REFERENCES cull_actions(action_id),
    capture_id TEXT NOT NULL REFERENCES captures(capture_id),
    status TEXT NOT NULL,              -- 'unreviewed' | 'keep' | 'discard' | 'pending'
    tone INTEGER NOT NULL,             -- pending: import if exposure / lighting / contrast can be improved
    cleanup INTEGER NOT NULL,          -- pending: import if dust / scratches / pitting can be corrected
    prev_status TEXT NOT NULL,
    prev_tone INTEGER NOT NULL,
    prev_cleanup INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX cull_events_action ON cull_events(action_id);
  CREATE INDEX cull_events_capture ON cull_events(capture_id);
  -- Current state; a slide with no row is not reviewed.
  CREATE TABLE cull_state (
    capture_id TEXT PRIMARY KEY REFERENCES captures(capture_id),
    status TEXT NOT NULL,
    tone INTEGER NOT NULL,
    cleanup INTEGER NOT NULL,
    event_id TEXT NOT NULL REFERENCES cull_events(event_id),
    updated_at TEXT NOT NULL
  );
  -- Where the culling screen was left (one row).
  CREATE TABLE cull_place (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    view TEXT,
    capture_id TEXT,
    filters_json TEXT,
    updated_at TEXT NOT NULL
  );
  `,
  // Orientation fixes made on the culling screen: the person's orientation setting before
  // and after (JSON {orientation, confirmed, unclear}), in the cull log so Z undoes them.
  // The setting itself lives in process_settings, written through the decision log.
  `
  CREATE TABLE cull_orient_events (
    event_id TEXT PRIMARY KEY,
    action_id TEXT NOT NULL REFERENCES cull_actions(action_id),
    capture_id TEXT NOT NULL REFERENCES captures(capture_id),
    orient_json TEXT NOT NULL,
    prev_orient_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX cull_orient_events_action ON cull_orient_events(action_id);
  `,
  // Phase 4: registered display images (an accepted cleanup or a hand edit takes the place of
  // the render in every later manifest), with a log of every register and unregister; and
  // the ARW copies made into each Tedography storage root.
  `
  CREATE TABLE display_replacements (
    capture_id TEXT PRIMARY KEY REFERENCES captures(capture_id),
    kind TEXT NOT NULL,                -- 'cleaned' (in cleanedDir) | 'hand' (in handEditsDir)
    path TEXT NOT NULL,                -- relative to its folder
    sha256 TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    note TEXT,
    work_json TEXT NOT NULL DEFAULT '[]',  -- working files (PSD etc.), absolute paths
    registered_at TEXT NOT NULL
  );
  CREATE TABLE display_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    capture_id TEXT NOT NULL REFERENCES captures(capture_id),
    action TEXT NOT NULL,              -- 'register' | 'unregister'
    kind TEXT,
    path TEXT,
    sha256 TEXT,
    note TEXT,
    work_json TEXT,
    prev_json TEXT,                    -- the registration it replaced or removed, if any
    created_at TEXT NOT NULL
  );
  CREATE INDEX display_events_capture ON display_events(capture_id);
  CREATE TABLE import_roots (
    root_id TEXT PRIMARY KEY,
    root_path TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE import_copies (
    root_id TEXT NOT NULL REFERENCES import_roots(root_id),
    capture_id TEXT NOT NULL REFERENCES captures(capture_id),
    relative_path TEXT NOT NULL,       -- <batch>/<stem>.ARW, relative to the root
    sha256 TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    mtime_ms REAL NOT NULL,
    how TEXT NOT NULL,                 -- 'copied' | 'adopted' | 'restored'
    copied_at TEXT NOT NULL,
    PRIMARY KEY (root_id, capture_id)
  );
  `,
  // Working RAW copies for hand editing, and the Camera Raw sidecars written for them.
  `
  CREATE TABLE raw_edit_files (
    xmp_path TEXT PRIMARY KEY,         -- absolute path of the sidecar SlideScan wrote
    capture_id TEXT NOT NULL REFERENCES captures(capture_id),
    arw_path TEXT NOT NULL,            -- absolute path of the working ARW copy beside it
    arw_sha256 TEXT NOT NULL,
    xmp_sha256 TEXT NOT NULL,          -- the sidecar as SlideScan wrote it; anything else is someone's edit
    settings_hash TEXT NOT NULL,       -- the Phase 3 settings it was made from
    crop_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX raw_edit_files_capture ON raw_edit_files(capture_id);
  `,
  // "Edit in progress" dismissed: the slide's files changed up to `through` are not an edit.
  `
  CREATE TABLE pending_dismissals (
    capture_id TEXT PRIMARY KEY REFERENCES captures(capture_id),
    through TEXT NOT NULL,             -- newest file modification time dismissed (ISO)
    dismissed_at TEXT NOT NULL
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

const depth = new WeakMap<Db, number>();

/** Run fn in a transaction. A nested call joins the outer one (its error rolls back the whole). */
export function transaction<T>(db: Db, fn: () => T): T {
  const d = depth.get(db) ?? 0;
  if (d > 0) {
    depth.set(db, d + 1);
    try {
      return fn();
    } finally {
      depth.set(db, d);
    }
  }
  depth.set(db, 1);
  try {
    return outerTransaction(db, fn);
  } finally {
    depth.set(db, 0);
  }
}

function outerTransaction<T>(db: Db, fn: () => T): T {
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
