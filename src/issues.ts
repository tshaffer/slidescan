import type { BatchRow, CaptureRow, Db, FileRow, IssueRow, Severity } from './db.js';
import { allRows, transaction } from './db.js';
import { newIssueId } from './ids.js';
import { comparePairMetadata, groupKey } from './pairing.js';
import type { WalkProblem } from './walk.js';

export interface DesiredIssue {
  key: string;
  type: string;
  severity: Severity;
  fileId: string | null;
  captureId: string | null;
  batchPath: string | null;
  explanation: string;
  details: Record<string, unknown>;
}

export interface IssueInputs {
  files: FileRow[];
  captures: CaptureRow[];
  batches: BatchRow[];
  walkProblems: WalkProblem[];
  skippedSymlinks: string[];
}

/** How far apart the ARW and JPEG modification times may be before a pair is flagged. */
export const MODIFIED_AFTER_CAPTURE_TOLERANCE_MS = 2 * 60 * 1000;

function formatGap(ms: number): string {
  const minutes = ms / 60_000;
  if (minutes < 120) return `${Math.round(minutes)} minutes`;
  const hours = minutes / 60;
  if (hours < 48) return `${Math.round(hours)} hours`;
  return `${Math.round(hours / 24)} days`;
}

const folderLabel =(batchPath: string): string => (batchPath === '' ? '(source root)' : batchPath);

/**
 * Works out every exception the current inventory state implies. Deterministic:
 * the same state always yields the same issue keys, so recurring problems keep
 * their issue (and any note or dismissal) from run to run.
 */
export function computeIssues(input: IssueInputs): DesiredIssue[] {
  const issues: DesiredIssue[] = [];
  const batchPathById = new Map(input.batches.map((b) => [b.batch_id, b.relative_path]));
  const fileById = new Map(input.files.map((f) => [f.file_id, f]));
  const presentImages = input.files.filter((f) => f.presence === 'present' && f.format !== null);

  // Same-stem files in other folders, for cross-folder diagnostics.
  const imagesByStem = new Map<string, FileRow[]>();
  for (const file of presentImages) {
    const list = imagesByStem.get(file.stem_key) ?? [];
    list.push(file);
    imagesByStem.set(file.stem_key, list);
  }

  const imagesByGroup = new Map<string, FileRow[]>();
  for (const file of presentImages) {
    const key = groupKey(file.batch_id, file.stem_key);
    imagesByGroup.set(key, [...(imagesByGroup.get(key) ?? []), file]);
  }

  // ---- Pairing ----
  for (const capture of input.captures) {
    const batchPath = batchPathById.get(capture.batch_id) ?? '?';
    const groupFiles = imagesByGroup.get(groupKey(capture.batch_id, capture.stem_key)) ?? [];
    const elsewhere = (format: 'ARW' | 'JPEG') =>
      (imagesByStem.get(capture.stem_key) ?? [])
        .filter((f) => f.batch_id !== capture.batch_id && f.format === format)
        .map((f) => f.relative_path);

    if (capture.pairing_status === 'missing-jpeg' || capture.pairing_status === 'missing-raw') {
      const missingFormat = capture.pairing_status === 'missing-jpeg' ? 'JPEG' : 'ARW';
      const present = groupFiles[0];
      const presentName = present?.filename ?? capture.stem_key;
      const expected = `${capture.stem_key}.${missingFormat === 'JPEG' ? 'JPG' : 'ARW'}`;
      const otherFolders = elsewhere(missingFormat);
      issues.push({
        key: `${capture.pairing_status}:${capture.capture_id}`,
        type: capture.pairing_status,
        severity: 'error',
        fileId: present?.file_id ?? null,
        captureId: capture.capture_id,
        batchPath,
        explanation:
          `${presentName} in ${folderLabel(batchPath)} has no matching ${missingFormat} (expected ${expected} in the same folder).` +
          (otherFolders.length > 0
            ? ` A file with the same name exists in another folder (${otherFolders.join(', ')}) but is not paired across folders.`
            : ''),
        details: { folder: batchPath, stem: capture.stem_key, presentFile: present?.relative_path ?? null, expectedCounterpart: expected, sameNameInOtherFolders: otherFolders }
      });
    } else if (capture.pairing_status === 'ambiguous') {
      issues.push({
        key: `ambiguous-pairing:${capture.capture_id}`,
        type: 'ambiguous-pairing',
        severity: 'error',
        fileId: null,
        captureId: capture.capture_id,
        batchPath,
        explanation: `${folderLabel(batchPath)} has more than one ARW or JPEG named ${capture.stem_key}; they cannot be paired without investigation.`,
        details: { folder: batchPath, stem: capture.stem_key, files: groupFiles.map((f) => f.relative_path) }
      });
    } else if (capture.pairing_status === 'paired' && capture.raw_file_id && capture.jpeg_file_id) {
      const raw = fileById.get(capture.raw_file_id);
      const jpeg = fileById.get(capture.jpeg_file_id);
      if (raw && jpeg) {
        // The camera writes both files of an exposure within a second or two. A file
        // saved much later was probably opened and re-saved by another app
        // (e.g. Preview), so it may no longer be the camera's original.
        const gapMs = jpeg.modified_time_ms - raw.modified_time_ms;
        if (Math.abs(gapMs) > MODIFIED_AFTER_CAPTURE_TOLERANCE_MS) {
          const later = gapMs > 0 ? jpeg : raw;
          const earlier = gapMs > 0 ? raw : jpeg;
          issues.push({
            key: `modified-after-capture:${later.file_id}:${later.modified_time_ms}`,
            type: 'modified-after-capture',
            severity: 'warning',
            fileId: later.file_id,
            captureId: capture.capture_id,
            batchPath,
            explanation:
              `${later.relative_path} was last modified ${new Date(later.modified_time_ms).toLocaleString('en-US')}, ` +
              `${formatGap(Math.abs(gapMs))} after ${earlier.filename} (${new Date(earlier.modified_time_ms).toLocaleString('en-US')}). ` +
              `It may have been re-saved by another app and may not be the camera's original; compare it with the backup.`,
            details: {
              folder: batchPath,
              stem: capture.stem_key,
              laterFile: later.relative_path,
              laterModified: new Date(later.modified_time_ms).toISOString(),
              earlierFile: earlier.relative_path,
              earlierModified: new Date(earlier.modified_time_ms).toISOString(),
              gapSeconds: Math.round(Math.abs(gapMs) / 1000)
            }
          });
        }

        const differences = comparePairMetadata(toPairMetadata(raw), toPairMetadata(jpeg));
        if (differences.length > 0) {
          issues.push({
            key: `pair-metadata-mismatch:${capture.capture_id}`,
            type: 'pair-metadata-mismatch',
            severity: 'warning',
            fileId: null,
            captureId: capture.capture_id,
            batchPath,
            explanation: `${raw.filename} and ${jpeg.filename} disagree on ${differences.map((d) => d.field).join(', ')}; they may not be the same exposure.`,
            details: { folder: batchPath, stem: capture.stem_key, differences }
          });
        }
      }
    }
  }

  const presentPathsByHash = new Map<string, string[]>();
  for (const file of input.files) {
    if (file.presence === 'present' && file.content_hash) {
      presentPathsByHash.set(file.content_hash, [...(presentPathsByHash.get(file.content_hash) ?? []), file.relative_path]);
    }
  }

  // ---- Per-file ----
  for (const file of input.files) {
    const batchPath = batchPathById.get(file.batch_id) ?? '?';
    if (file.presence === 'missing') {
      // Same bytes found at another path: probably moved or renamed. Reported for
      // review rather than relinked automatically.
      const samePaths = file.content_hash ? (presentPathsByHash.get(file.content_hash) ?? []) : [];
      if (samePaths.length > 0) {
        issues.push({
          key: `possible-relocation:${file.file_id}`,
          type: 'possible-relocation',
          severity: 'warning',
          fileId: file.file_id,
          captureId: null,
          batchPath,
          explanation: `${file.relative_path} is gone, but a byte-identical file exists at ${samePaths.join(', ')}. It may have been moved or renamed; the records are not merged automatically.`,
          details: { missingPath: file.relative_path, identicalPresentPaths: samePaths, contentHash: file.content_hash }
        });
      }
      issues.push({
        key: `file-missing:${file.file_id}`,
        type: 'file-missing',
        severity: 'error',
        fileId: file.file_id,
        captureId: null,
        batchPath,
        explanation: `${file.relative_path} was inventoried before (last seen ${file.last_seen_at}) but is no longer found. Its record is kept.`,
        details: { relativePath: file.relative_path, lastSeenRun: file.last_seen_run, contentHash: file.content_hash }
      });
      continue;
    }
    if (file.format === null) {
      issues.push({
        key: `non-image-file:${file.file_id}`,
        type: 'non-image-file',
        severity: 'info',
        fileId: file.file_id,
        captureId: null,
        batchPath,
        explanation: `${file.relative_path} is not an ARW or JPEG file and is not part of the inventory.`,
        details: { relativePath: file.relative_path, extension: file.extension }
      });
      continue;
    }
    if (file.readability_status === 'unreadable' || file.readability_status === 'invalid') {
      issues.push({
        key: `unreadable-file:${file.file_id}`,
        type: 'unreadable-file',
        severity: 'error',
        fileId: file.file_id,
        captureId: null,
        batchPath,
        explanation: `${file.relative_path} is ${file.readability_status}: ${file.readability_detail ?? 'no detail'}`,
        details: { relativePath: file.relative_path, readability: file.readability_status, detail: file.readability_detail }
      });
    }
    if (file.metadata_status === 'failed' || file.metadata_status === 'missing') {
      issues.push({
        key: `metadata-${file.metadata_status}:${file.file_id}`,
        type: `metadata-${file.metadata_status}`,
        severity: file.metadata_status === 'failed' ? 'error' : 'warning',
        fileId: file.file_id,
        captureId: null,
        batchPath,
        explanation:
          file.metadata_status === 'failed'
            ? `Metadata could not be extracted from ${file.relative_path}: ${file.metadata_detail ?? 'unknown error'}`
            : `${file.relative_path} lacks expected camera metadata: ${file.metadata_detail ?? ''}`,
        details: { relativePath: file.relative_path, detail: file.metadata_detail }
      });
    }
    if (file.previous_content_hash && file.previous_content_hash !== file.content_hash) {
      issues.push({
        key: `content-changed:${file.file_id}:${file.content_hash ?? 'none'}`,
        type: 'content-changed',
        severity: 'error',
        fileId: file.file_id,
        captureId: null,
        batchPath,
        explanation: `The contents of ${file.relative_path} changed since it was first inventoried (detected in ${file.content_changed_run}). Source files should never change.`,
        details: { relativePath: file.relative_path, previousHash: file.previous_content_hash, currentHash: file.content_hash }
      });
    }
  }

  // ---- Cross-file ----
  const byFilename = new Map<string, FileRow[]>();
  const byHash = new Map<string, FileRow[]>();
  for (const file of presentImages) {
    const nameKey = file.filename.normalize('NFC').toUpperCase();
    byFilename.set(nameKey, [...(byFilename.get(nameKey) ?? []), file]);
    if (file.content_hash) byHash.set(file.content_hash, [...(byHash.get(file.content_hash) ?? []), file]);
  }
  for (const [nameKey, files] of byFilename) {
    const folders = new Set(files.map((f) => f.batch_id));
    if (folders.size < 2) continue;
    const paths = files.map((f) => f.relative_path).sort();
    issues.push({
      key: `duplicate-filename:${nameKey}`,
      type: 'duplicate-filename',
      severity: 'info',
      fileId: null,
      captureId: null,
      batchPath: null,
      explanation: `${files[0]!.filename} appears in ${folders.size} folders. Same name does not mean same photograph; files are not paired across folders.`,
      details: { filename: files[0]!.filename, paths }
    });
  }
  for (const [hash, files] of byHash) {
    if (files.length < 2) continue;
    const paths = files.map((f) => f.relative_path).sort();
    issues.push({
      key: `identical-content:${hash}`,
      type: 'identical-content',
      severity: 'warning',
      fileId: null,
      captureId: null,
      batchPath: null,
      explanation: `${files.length} files are byte-for-byte identical copies (${paths.join(', ')}). Each keeps its own record.`,
      details: { contentHash: hash, paths }
    });
  }

  // ---- Walk ----
  for (const problem of input.walkProblems) {
    issues.push({
      key: `walk-problem:${problem.relativePath}`,
      type: 'walk-problem',
      severity: 'error',
      fileId: null,
      captureId: null,
      batchPath: null,
      explanation: `${problem.relativePath}: ${problem.message}`,
      details: { ...problem }
    });
  }
  for (const link of input.skippedSymlinks) {
    issues.push({
      key: `skipped-symlink:${link}`,
      type: 'skipped-symlink',
      severity: 'info',
      fileId: null,
      captureId: null,
      batchPath: null,
      explanation: `${link} is a symbolic link and was not followed.`,
      details: { relativePath: link }
    });
  }

  return issues.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function toPairMetadata(file: FileRow) {
  return {
    captureTimeRaw: file.capture_time_raw,
    cameraModel: file.camera_model,
    cameraSerial: file.camera_serial,
    shutterCount: file.shutter_count
  };
}

/**
 * Stores the computed issues. Issues that no longer apply become 'resolved'
 * (never deleted); dismissed issues stay dismissed; a resolved issue that
 * recurs is reopened.
 */
export function reconcileIssues(db: Db, runId: string, desired: DesiredIssue[]): { opened: number; resolved: number } {
  return transaction(db, () => {
    const existing = new Map(allRows<IssueRow>(db, 'SELECT * FROM issues').map((i) => [i.issue_key, i]));
    const update = db.prepare(
      `UPDATE issues SET type = ?, severity = ?, file_id = ?, capture_id = ?, batch_path = ?, explanation = ?, details_json = ?,
         status = ?, last_seen_run = ?, resolved_run = ? WHERE issue_key = ?`
    );
    const insert = db.prepare(
      `INSERT INTO issues (issue_id, issue_key, type, severity, file_id, capture_id, batch_path, explanation, details_json, status, first_seen_run, last_seen_run)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`
    );
    let opened = 0;
    const seen = new Set<string>();
    for (const issue of desired) {
      seen.add(issue.key);
      const details = JSON.stringify(issue.details);
      const prior = existing.get(issue.key);
      if (prior) {
        const status = prior.status === 'dismissed' ? 'dismissed' : 'open';
        if (prior.status === 'resolved') opened++;
        update.run(issue.type, issue.severity, issue.fileId, issue.captureId, issue.batchPath, issue.explanation, details, status, runId, null, issue.key);
      } else {
        opened++;
        insert.run(newIssueId(), issue.key, issue.type, issue.severity, issue.fileId, issue.captureId, issue.batchPath, issue.explanation, details, runId, runId);
      }
    }
    let resolved = 0;
    const resolve = db.prepare(`UPDATE issues SET status = 'resolved', resolved_run = ? WHERE issue_key = ?`);
    for (const [key, issue] of existing) {
      if (!seen.has(key) && issue.status === 'open') {
        resolve.run(runId, key);
        resolved++;
      }
    }
    return { opened, resolved };
  });
}
