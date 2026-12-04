import fs from 'node:fs';
import path from 'node:path';
import type { BatchRow, CaptureRow, Db, FileRow, IssueRow } from './db.js';
import { allRows } from './db.js';
import type { InventorySummary } from './summary.js';

export const MANIFEST_VERSION = 2;

/**
 * Writes every report from the database. Reports are outputs only: they are
 * fully regenerated each time and never read back, so regenerating them can't
 * lose anything recorded in the database. Row order is deterministic.
 */
export function writeReports(db: Db, summary: InventorySummary, reportsDir: string): string[] {
  fs.mkdirSync(reportsDir, { recursive: true });
  const files = allRows<FileRow>(db, 'SELECT * FROM files ORDER BY relative_path');
  const captures = allRows<CaptureRow>(db, 'SELECT * FROM captures');
  const batches = allRows<BatchRow>(db, 'SELECT * FROM batches');
  const issues = allRows<IssueRow>(db, `SELECT * FROM issues WHERE status != 'resolved'`);

  const batchPath = new Map(batches.map((b) => [b.batch_id, b.relative_path]));
  const fileById = new Map(files.map((f) => [f.file_id, f]));
  const issueTypesByCapture = new Map<string, string[]>();
  const issueTypesByFile = new Map<string, string[]>();
  for (const issue of issues.filter((i) => i.status === 'open')) {
    if (issue.capture_id) issueTypesByCapture.set(issue.capture_id, [...(issueTypesByCapture.get(issue.capture_id) ?? []), issue.type]);
    if (issue.file_id) issueTypesByFile.set(issue.file_id, [...(issueTypesByFile.get(issue.file_id) ?? []), issue.type]);
  }

  const sortedCaptures = [...captures].sort((a, b) => {
    const pa = batchPath.get(a.batch_id) ?? '';
    const pb = batchPath.get(b.batch_id) ?? '';
    return pa < pb ? -1 : pa > pb ? 1 : a.stem_key < b.stem_key ? -1 : a.stem_key > b.stem_key ? 1 : 0;
  });

  const written: string[] = [];
  const write = (name: string, content: string) => {
    const target = path.join(reportsDir, name);
    const temp = `${target}.tmp`;
    fs.writeFileSync(temp, content);
    fs.renameSync(temp, target);
    written.push(target);
  };

  write('summary.txt', renderSummaryText(summary));
  write('summary.json', JSON.stringify(summary, null, 2) + '\n');

  write(
    'folders.csv',
    toCsv(
      ['folder', 'arw_files', 'jpeg_files', 'other_files', 'missing_files', 'captures', 'valid_pairs', 'pairing_errors', 'image_bytes', 'first_camera_file', 'last_camera_file', 'open_issues', 'open_errors'],
      summary.folders.map((f) => [f.folder, f.arwFiles, f.jpegFiles, f.otherFiles, f.missingFiles, f.captures, f.validPairs, f.pairingErrors, f.imageBytes, f.firstCameraFile, f.lastCameraFile, f.openIssues, f.openErrors])
    )
  );

  const captureRecord = (capture: CaptureRow) => {
    const raw = capture.raw_file_id ? fileById.get(capture.raw_file_id) : undefined;
    const jpeg = capture.jpeg_file_id ? fileById.get(capture.jpeg_file_id) : undefined;
    const primary = raw ?? jpeg;
    const fileRecord = (file: FileRow | undefined) =>
      file
        ? {
            fileId: file.file_id,
            relativePath: file.relative_path,
            presence: file.presence,
            sizeBytes: file.file_size,
            sha256: file.content_hash,
            width: file.image_width,
            height: file.image_height,
            readability: file.readability_status,
            metadata: file.metadata_status
          }
        : null;
    return {
      captureId: capture.capture_id,
      folder: batchPath.get(capture.batch_id) ?? null,
      stem: capture.stem_key,
      sequenceNumber: capture.sequence_number,
      pairingStatus: capture.pairing_status,
      cameraClockTime: primary?.capture_time_raw ?? null,
      cameraModel: primary?.camera_model ?? null,
      shutterCount: primary?.shutter_count ?? null,
      orientation: primary?.orientation ?? null,
      raw: fileRecord(raw),
      jpeg: fileRecord(jpeg),
      openIssues: (issueTypesByCapture.get(capture.capture_id) ?? []).sort(),
      note: capture.note
    };
  };
  const manifestCaptures = sortedCaptures.map(captureRecord);

  write(
    'captures.json',
    JSON.stringify(
      {
        manifestVersion: MANIFEST_VERSION,
        generatedFromRun: summary.run.runId,
        sourceRoot: summary.run.sourceRoot,
        pairingValidation: summary.pairingValidation,
        captureCount: manifestCaptures.length,
        captures: manifestCaptures
      },
      null,
      2
    ) + '\n'
  );

  write(
    'captures.csv',
    toCsv(
      ['manifest_version', 'capture_id', 'folder', 'stem', 'sequence_number', 'pairing_status', 'camera_clock_time', 'camera_model', 'shutter_count', 'orientation',
        'raw_file_id', 'raw_path', 'raw_presence', 'raw_bytes', 'raw_sha256', 'raw_readability',
        'jpeg_file_id', 'jpeg_path', 'jpeg_presence', 'jpeg_bytes', 'jpeg_sha256', 'jpeg_readability', 'open_issues', 'note'],
      manifestCaptures.map((c) => [
        MANIFEST_VERSION, c.captureId, c.folder, c.stem, c.sequenceNumber, c.pairingStatus, c.cameraClockTime, c.cameraModel, c.shutterCount, c.orientation,
        c.raw?.fileId, c.raw?.relativePath, c.raw?.presence, c.raw?.sizeBytes, c.raw?.sha256, c.raw?.readability,
        c.jpeg?.fileId, c.jpeg?.relativePath, c.jpeg?.presence, c.jpeg?.sizeBytes, c.jpeg?.sha256, c.jpeg?.readability,
        c.openIssues.join(' '), c.note
      ])
    )
  );

  write(
    'files.csv',
    toCsv(
      ['file_id', 'relative_path', 'folder', 'filename', 'format', 'presence', 'file_size', 'modified_time', 'sha256', 'capture_time_raw', 'capture_time_offset',
        'camera_make', 'camera_model', 'camera_serial', 'shutter_count', 'image_width', 'image_height', 'orientation',
        'readability_status', 'readability_detail', 'metadata_status', 'metadata_detail', 'first_seen_at', 'last_seen_at', 'open_issues'],
      files.map((f) => [
        f.file_id, f.relative_path, batchPath.get(f.batch_id), f.filename, f.format ?? 'other', f.presence, f.file_size,
        new Date(f.modified_time_ms).toISOString(), f.content_hash, f.capture_time_raw, f.capture_time_offset,
        f.camera_make, f.camera_model, f.camera_serial, f.shutter_count, f.image_width, f.image_height, f.orientation,
        f.readability_status, f.readability_detail, f.metadata_status, f.metadata_detail, f.first_seen_at, f.last_seen_at,
        (issueTypesByFile.get(f.file_id) ?? []).sort().join(' ')
      ])
    )
  );

  const severityRank = { error: 0, warning: 1, info: 2 } as const;
  const sortedIssues = [...issues].sort(
    (a, b) => severityRank[a.severity] - severityRank[b.severity] || (a.type < b.type ? -1 : a.type > b.type ? 1 : 0) || (a.issue_key < b.issue_key ? -1 : 1)
  );
  write(
    'issues.csv',
    toCsv(
      ['issue_id', 'severity', 'type', 'status', 'folder', 'explanation', 'capture_id', 'file_id', 'details_json', 'note', 'first_seen_run', 'last_seen_run'],
      sortedIssues.map((i) => [i.issue_id, i.severity, i.type, i.status, i.batch_path, i.explanation, i.capture_id, i.file_id, i.details_json, i.note, i.first_seen_run, i.last_seen_run])
    )
  );

  return written;
}

type Cell = string | number | null | undefined;

export function toCsv(header: string[], rows: Cell[][]): string {
  const escape = (value: Cell): string => {
    if (value === null || value === undefined) return '';
    const text = String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [header, ...rows].map((row) => row.map(escape).join(',')).join('\n') + '\n';
}

export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

const statusLabel: Record<string, string> = {
  completed: 'Completed',
  'completed-with-errors': 'Completed with errors',
  failed: 'Failed',
  interrupted: 'Interrupted',
  running: 'Running'
};

export function renderSummaryText(s: InventorySummary): string {
  const n = (value: number) => value.toLocaleString('en-US');
  const lines: string[] = [];
  lines.push('SLIDE SCAN INVENTORY — SUMMARY');
  lines.push('');
  lines.push(`Source root:                 ${s.run.sourceRoot}`);
  lines.push(`Run:                         ${s.run.runId} (${s.run.mode})`);
  lines.push(`Completed:                   ${s.run.completedAt ?? '—'}`);
  lines.push('');
  lines.push(`Inventory execution status:  ${statusLabel[s.executionStatus] ?? s.executionStatus}`);
  lines.push(`Pairing validation status:   ${s.pairingValidation === 'passed' ? 'Passed' : 'Failed'}`);
  lines.push('');
  lines.push('FILES');
  lines.push(`  Directories scanned        ${s.directoriesScanned === null ? '—' : n(s.directoriesScanned)}`);
  lines.push(`  ARW files                  ${n(s.files.arw)}`);
  lines.push(`  JPEG files                 ${n(s.files.jpeg)}`);
  lines.push(`  Total image files          ${n(s.files.imageFiles)}`);
  lines.push(`  Image storage              ${formatBytes(s.files.imageBytes)}`);
  lines.push(`  Non-image files            ${n(s.files.nonImage)}`);
  lines.push(`  Previously seen, now gone  ${n(s.files.missing)}`);
  lines.push('');
  lines.push('CAMERA CAPTURES (one exposure = one ARW + one JPEG; not the same as unique photographs)');
  lines.push(`  Logical captures           ${n(s.captures.total)}`);
  lines.push(`  Valid RAW/JPEG pairs       ${n(s.captures.validPairs)}`);
  lines.push(`  Orphaned ARW (no JPEG)     ${n(s.captures.orphanedArw)}`);
  lines.push(`  Orphaned JPEG (no ARW)     ${n(s.captures.orphanedJpeg)}`);
  lines.push(`  Ambiguous pairing groups   ${n(s.captures.ambiguous)}`);
  lines.push(`  Metadata mismatch warnings ${n(s.metadataMismatchWarnings)}`);
  lines.push(`  Other inventory errors     ${n(s.otherErrors)}`);
  if (s.captures.noFilesPresent > 0) lines.push(`  Captures with no files left ${n(s.captures.noFilesPresent)}`);
  lines.push('');
  lines.push('INTEGRITY');
  lines.push(`  Readability                ${Object.entries(s.readability).map(([k, v]) => `${k} ${n(v)}`).join(', ') || '—'}`);
  lines.push(`  Byte-identical file groups ${n(s.identicalContentGroups)}`);
  lines.push(`  Saved after capture        ${n(s.modifiedAfterCapture)}${s.modifiedAfterCapture ? ' (see modified-after-capture issues)' : ''}`);
  lines.push(
    `  Camera numbering           ${s.cameraSequence.lowest ?? '—'} – ${s.cameraSequence.highest ?? '—'}, ` +
      (s.cameraSequence.gaps.length === 0
        ? 'no gaps'
        : `${s.cameraSequence.gaps.length} gap(s): ${s.cameraSequence.gaps.slice(0, 10).map((g) => (g.from === g.to ? `${g.from}` : `${g.from}–${g.to}`)).join(', ')}${s.cameraSequence.gaps.length > 10 ? ', …' : ''} (informational)`)
  );
  lines.push(`  Camera clock dates         ${s.cameraClockDates.earliest ?? '—'} to ${s.cameraClockDates.latest ?? '—'} (camera clock was wrong: not scan or photo dates)`);
  lines.push('');
  lines.push(`OPEN ISSUES  (errors ${s.openIssuesBySeverity.error}, warnings ${s.openIssuesBySeverity.warning}, info ${s.openIssuesBySeverity.info}; dismissed ${s.dismissedIssues})`);
  const types = Object.entries(s.openIssuesByType);
  if (types.length === 0) lines.push('  None');
  for (const [type, count] of types) lines.push(`  ${type.padEnd(26)} ${n(count)}`);
  lines.push('');
  lines.push('FOLDERS (scanning batches, not albums)');
  const header = ['Folder', 'ARW', 'JPEG', 'Captures', 'Pairs', 'Size', 'Camera files', 'Issues'];
  const rows = s.folders.map((f) => [
    f.folder,
    n(f.arwFiles),
    n(f.jpegFiles),
    n(f.captures),
    n(f.validPairs),
    formatBytes(f.imageBytes),
    f.firstCameraFile ? `${f.firstCameraFile}–${f.lastCameraFile}` : '',
    f.openIssues === 0 ? '' : `${f.openIssues}${f.openErrors ? ` (${f.openErrors} errors)` : ''}`
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const pad = (row: string[]) => '  ' + row.map((cell, i) => (i === 0 || i >= 6 ? cell.padEnd(widths[i]!) : cell.padStart(widths[i]!))).join('  ').trimEnd();
  lines.push(pad(header));
  for (const row of rows) lines.push(pad(row));
  lines.push('');
  return lines.join('\n');
}
