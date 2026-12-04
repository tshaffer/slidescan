import path from 'node:path';
import type { BatchRow, CaptureRow, Db, FileRow } from './db.js';
import { allRows, transaction } from './db.js';
import { Examiner, type FileExamination } from './examine.js';
import { newBatchId, newCaptureId, newFileId, newRunId } from './ids.js';
import { computeIssues, reconcileIssues } from './issues.js';
import { buildPairingGroups, groupKey, sequenceNumberFromStem } from './pairing.js';
import { computeSummary, type InventorySummary } from './summary.js';
import { describeError, walkSourceTree, type DiscoveredFile } from './walk.js';

export interface ScanOptions {
  sourceRoot: string;
  excludeDirs: string[];
  /** Re-hash and re-check every file even if its size and modification time are unchanged. */
  verify: boolean;
  concurrency?: number;
  onProgress?: (progress: ScanProgress) => void;
  /** Checked between files; when it returns true the scan stops cleanly. */
  shouldStop?: () => boolean;
}

export interface ScanProgress {
  phase: 'walking' | 'examining' | 'pairing' | 'done';
  filesTotal: number;
  filesDone: number;
  filesExamined: number;
  failures: number;
  bytesHashed: number;
  currentPath?: string;
}

export interface ScanResult {
  runId: string;
  status: 'completed' | 'completed-with-errors' | 'interrupted' | 'failed';
  summary: InventorySummary | null;
}

export async function runScan(db: Db, options: ScanOptions): Promise<ScanResult> {
  const runId = newRunId();
  const startedAt = new Date().toISOString();
  const sourceRoot = path.resolve(options.sourceRoot);
  db.prepare(`INSERT INTO runs (run_id, started_at, source_root, mode, status) VALUES (?, ?, ?, ?, 'running')`).run(
    runId,
    startedAt,
    sourceRoot,
    options.verify ? 'verify' : 'scan'
  );

  const examiner = new Examiner();
  try {
    const result = await scanInner(db, runId, sourceRoot, options, examiner);
    return result;
  } catch (error) {
    db.prepare(`UPDATE runs SET status = 'failed', completed_at = ?, error = ? WHERE run_id = ?`).run(
      new Date().toISOString(),
      describeError(error),
      runId
    );
    throw error;
  } finally {
    await examiner.end();
  }
}

async function scanInner(db: Db, runId: string, sourceRoot: string, options: ScanOptions, examiner: Examiner): Promise<ScanResult> {
  const progress: ScanProgress = { phase: 'walking', filesTotal: 0, filesDone: 0, filesExamined: 0, failures: 0, bytesHashed: 0 };
  const report = () => options.onProgress?.({ ...progress });
  report();

  const walk = await walkSourceTree(sourceRoot, options.excludeDirs);
  const now = new Date().toISOString();

  // ---- Batches: every folder that directly holds files ----
  const batchIdByPath = new Map(allRows<BatchRow>(db, 'SELECT * FROM batches').map((b) => [b.relative_path, b.batch_id]));
  transaction(db, () => {
    const insert = db.prepare('INSERT INTO batches (batch_id, relative_path, first_seen_run, last_seen_run) VALUES (?, ?, ?, ?)');
    const touch = db.prepare('UPDATE batches SET last_seen_run = ? WHERE batch_id = ?');
    for (const batchPath of [...new Set(walk.files.map((f) => f.batchPath))].sort()) {
      const existing = batchIdByPath.get(batchPath);
      if (existing) {
        touch.run(runId, existing);
      } else {
        const id = newBatchId();
        insert.run(id, batchPath, runId, runId);
        batchIdByPath.set(batchPath, id);
      }
    }
  });

  // ---- Files: decide which need examining ----
  const existingByPath = new Map(allRows<FileRow>(db, 'SELECT * FROM files').map((f) => [f.relative_path, f]));
  const toExamine: DiscoveredFile[] = [];
  const unchanged: FileRow[] = [];
  for (const file of walk.files) {
    const prior = existingByPath.get(file.relativePath);
    const sameStat = prior && prior.file_size === file.size && prior.modified_time_ms === file.modifiedTimeMs;
    if (prior && sameStat && prior.content_hash && !options.verify) {
      unchanged.push(prior);
    } else {
      toExamine.push(file);
    }
  }

  transaction(db, () => {
    const touch = db.prepare(`UPDATE files SET presence = 'present', last_seen_run = ?, last_seen_at = ? WHERE file_id = ?`);
    for (const file of unchanged) touch.run(runId, now, file.file_id);
  });

  progress.phase = 'examining';
  progress.filesTotal = walk.files.length;
  progress.filesDone = unchanged.length;
  report();

  // ---- Examine (hash, metadata, readability), saving each file as it finishes ----
  const insertFile = db.prepare(`
    INSERT INTO files (file_id, relative_path, batch_id, filename, stem_key, extension, format, file_size, modified_time_ms,
      content_hash, hashed_at, capture_time_raw, capture_time_offset, camera_make, camera_model, camera_serial, shutter_count,
      image_width, image_height, orientation, detected_file_type, readability_status, readability_detail, metadata_status,
      metadata_detail, presence, first_seen_run, last_seen_run, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'present', ?, ?, ?, ?)`);
  const updateFile = db.prepare(`
    UPDATE files SET batch_id = ?, filename = ?, stem_key = ?, extension = ?, format = ?, file_size = ?, modified_time_ms = ?,
      content_hash = ?, hashed_at = ?, capture_time_raw = ?, capture_time_offset = ?, camera_make = ?, camera_model = ?,
      camera_serial = ?, shutter_count = ?, image_width = ?, image_height = ?, orientation = ?, detected_file_type = ?,
      readability_status = ?, readability_detail = ?, metadata_status = ?, metadata_detail = ?,
      previous_content_hash = ?, content_changed_run = ?,
      presence = 'present', last_seen_run = ?, last_seen_at = ?
    WHERE file_id = ?`);

  const save = (file: DiscoveredFile, exam: FileExamination) => {
    const prior = existingByPath.get(file.relativePath);
    const batchId = batchIdByPath.get(file.batchPath)!;
    const seenAt = new Date().toISOString();
    const hashedAt = exam.contentHash ? seenAt : null;
    // Keep the last known hash if this read failed, so a later read can still detect a change.
    const contentHash = exam.contentHash ?? prior?.content_hash ?? null;
    const common = [
      exam.captureTimeRaw, exam.captureTimeOffset, exam.cameraMake, exam.cameraModel, exam.cameraSerial, exam.shutterCount,
      exam.imageWidth, exam.imageHeight, exam.orientation, exam.detectedFileType, exam.readabilityStatus, exam.readabilityDetail,
      exam.metadataStatus, exam.metadataDetail
    ] as const;
    if (!prior) {
      insertFile.run(
        newFileId(), file.relativePath, batchId, file.filename, file.stemKey, file.extension, file.format, file.size,
        file.modifiedTimeMs, contentHash, hashedAt, ...common, runId, runId, seenAt, seenAt
      );
      return;
    }
    let previousHash = prior.previous_content_hash;
    let changedRun = prior.content_changed_run;
    if (exam.contentHash && prior.content_hash && exam.contentHash !== prior.content_hash) {
      previousHash = prior.content_hash;
      changedRun = runId;
    }
    updateFile.run(
      batchId, file.filename, file.stemKey, file.extension, file.format, file.size, file.modifiedTimeMs,
      contentHash, hashedAt ?? prior.hashed_at, ...common, previousHash, changedRun, runId, seenAt, prior.file_id
    );
  };

  let interrupted = false;
  let next = 0;
  const worker = async () => {
    while (true) {
      if (options.shouldStop?.()) {
        interrupted = true;
        return;
      }
      const index = next++;
      if (index >= toExamine.length) return;
      const file = toExamine[index]!;
      progress.currentPath = file.relativePath;
      let exam: FileExamination;
      try {
        exam = await examiner.examine(file);
      } catch (error) {
        exam = failedExamination(describeError(error));
      }
      save(file, exam);
      progress.filesDone++;
      progress.filesExamined++;
      if (exam.contentHash) progress.bytesHashed += file.size;
      if (exam.hashError || exam.readabilityStatus === 'unreadable' || exam.readabilityStatus === 'invalid' || exam.metadataStatus === 'failed') {
        progress.failures++;
      }
      report();
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 3) }, worker));

  if (interrupted) {
    db.prepare(`UPDATE runs SET status = 'interrupted', completed_at = ?, files_examined = ?, files_hashed = ? WHERE run_id = ?`).run(
      new Date().toISOString(), progress.filesDone, progress.filesExamined, runId
    );
    return { runId, status: 'interrupted', summary: null };
  }

  progress.phase = 'pairing';
  report();

  // ---- Files not seen this run are kept, marked missing ----
  db.prepare(`UPDATE files SET presence = 'missing' WHERE last_seen_run != ? AND presence = 'present'`).run(runId);

  updateCaptures(db, runId);

  const files = allRows<FileRow>(db, 'SELECT * FROM files');
  const captures = allRows<CaptureRow>(db, 'SELECT * FROM captures');
  const batches = allRows<BatchRow>(db, 'SELECT * FROM batches');
  reconcileIssues(db, runId, computeIssues({ files, captures, batches, walkProblems: walk.problems, skippedSymlinks: walk.skippedSymlinks }));

  const summary = computeSummary(db, runId, { directoriesScanned: walk.directories.length });
  const status = summary.executionStatus;
  summary.run.status = status;
  summary.run.completedAt = new Date().toISOString();
  db.prepare(
    `UPDATE runs SET status = ?, pairing_validation = ?, completed_at = ?, files_examined = ?, files_hashed = ?, summary_json = ? WHERE run_id = ?`
  ).run(status, summary.pairingValidation, summary.run.completedAt, walk.files.length, progress.filesExamined, JSON.stringify(summary), runId);

  progress.phase = 'done';
  report();
  return { runId, status, summary };
}

function failedExamination(message: string): FileExamination {
  return {
    contentHash: null, hashError: message, captureTimeRaw: null, captureTimeOffset: null, cameraMake: null, cameraModel: null,
    cameraSerial: null, shutterCount: null, imageWidth: null, imageHeight: null, orientation: null, detectedFileType: null,
    readabilityStatus: 'unreadable', readabilityDetail: `Examination failed: ${message}`, metadataStatus: 'failed', metadataDetail: message
  };
}

/**
 * Creates or updates one capture per (folder, stem). A capture keeps its id
 * when files come and go, e.g. a late-added JPEG attaches to the existing
 * capture. If a counterpart goes missing, the capture still references the
 * missing file's record.
 */
export function updateCaptures(db: Db, runId: string): void {
  const files = allRows<FileRow>(db, 'SELECT * FROM files WHERE format IS NOT NULL');
  const groups = buildPairingGroups(
    files.map((f) => ({ fileId: f.file_id, batchId: f.batch_id, stemKey: f.stem_key, format: f.format!, present: f.presence === 'present' }))
  );
  const existing = new Map(allRows<CaptureRow>(db, 'SELECT * FROM captures').map((c) => [groupKey(c.batch_id, c.stem_key), c]));

  transaction(db, () => {
    const insert = db.prepare(
      `INSERT INTO captures (capture_id, batch_id, stem_key, raw_file_id, jpeg_file_id, pairing_status, sequence_number, first_seen_run, last_updated_run)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const update = db.prepare(
      `UPDATE captures SET raw_file_id = ?, jpeg_file_id = ?, pairing_status = ?, last_updated_run = ? WHERE capture_id = ?`
    );
    for (const group of groups) {
      const prior = existing.get(groupKey(group.batchId, group.stemKey));
      const pick = (ids: string[], previous: string | null | undefined) =>
        ids.length === 1 ? ids[0]! : ids.length === 0 ? (previous ?? null) : null;
      const rawId = pick(group.presentRawIds, prior?.raw_file_id);
      const jpegId = pick(group.presentJpegIds, prior?.jpeg_file_id);
      if (!prior) {
        insert.run(newCaptureId(), group.batchId, group.stemKey, rawId, jpegId, group.status, sequenceNumberFromStem(group.stemKey), runId, runId);
      } else if (prior.raw_file_id !== rawId || prior.jpeg_file_id !== jpegId || prior.pairing_status !== group.status) {
        update.run(rawId, jpegId, group.status, runId, prior.capture_id);
      }
    }
  });
}
