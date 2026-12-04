import type { BatchRow, CaptureRow, Db, FileRow, IssueRow, RunRow } from './db.js';
import { allRows, oneRow } from './db.js';
import { findSequenceGaps } from './pairing.js';

export const SUMMARY_VERSION = 1;

export interface FolderSummary {
  folder: string;
  arwFiles: number;
  jpegFiles: number;
  otherFiles: number;
  missingFiles: number;
  captures: number;
  validPairs: number;
  pairingErrors: number;
  imageBytes: number;
  firstCameraFile: string | null;
  lastCameraFile: string | null;
  openIssues: number;
  openErrors: number;
}

export interface InventorySummary {
  summaryVersion: number;
  run: {
    runId: string;
    mode: string;
    status: string;
    startedAt: string;
    completedAt: string | null;
    sourceRoot: string;
  };
  executionStatus: 'completed' | 'completed-with-errors';
  pairingValidation: 'passed' | 'failed';
  directoriesScanned: number | null;
  files: {
    presentTotal: number;
    imageFiles: number;
    arw: number;
    jpeg: number;
    nonImage: number;
    missing: number;
    imageBytes: number;
  };
  captures: {
    total: number;
    validPairs: number;
    orphanedArw: number;
    orphanedJpeg: number;
    ambiguous: number;
    noFilesPresent: number;
  };
  metadataMismatchWarnings: number;
  modifiedAfterCapture: number;
  identicalContentGroups: number;
  otherErrors: number;
  openIssuesByType: Record<string, number>;
  openIssuesBySeverity: { error: number; warning: number; info: number };
  dismissedIssues: number;
  cameraSequence: { lowest: number | null; highest: number | null; gaps: Array<{ from: number; to: number }> };
  digitizationDates: { earliest: string | null; latest: string | null };
  readability: Record<string, number>;
  folders: FolderSummary[];
}

/** Issue types that describe the collection's pairing rather than a failure to examine it. */
const pairingIssueTypes = new Set(['missing-jpeg', 'missing-raw', 'ambiguous-pairing']);

export function computeSummary(db: Db, runId: string, extra: { directoriesScanned?: number } = {}): InventorySummary {
  const run = oneRow<RunRow>(db, 'SELECT * FROM runs WHERE run_id = ?', runId);
  if (!run) throw new Error(`No run ${runId}`);
  const files = allRows<FileRow>(db, 'SELECT * FROM files');
  const captures = allRows<CaptureRow>(db, 'SELECT * FROM captures');
  const batches = allRows<BatchRow>(db, 'SELECT * FROM batches ORDER BY relative_path');
  const issues = allRows<IssueRow>(db, 'SELECT * FROM issues');
  const openIssues = issues.filter((i) => i.status === 'open');

  const present = files.filter((f) => f.presence === 'present');
  const presentImages = present.filter((f) => f.format !== null);
  const activeCaptures = captures.filter((c) => c.pairing_status !== 'no-files-present');

  const count = <T>(items: T[], predicate: (item: T) => boolean) => items.filter(predicate).length;
  const openIssuesByType: Record<string, number> = {};
  for (const issue of openIssues) openIssuesByType[issue.type] = (openIssuesByType[issue.type] ?? 0) + 1;

  const otherErrors = count(openIssues, (i) => i.severity === 'error' && !pairingIssueTypes.has(i.type));
  const pairingFailed = activeCaptures.some((c) => c.pairing_status !== 'paired');

  const sequenceNumbers = activeCaptures.map((c) => c.sequence_number).filter((n): n is number => n !== null);
  const captureTimes = presentImages.map((f) => f.capture_time_raw).filter((t): t is string => !!t).sort();

  const readability: Record<string, number> = {};
  for (const file of presentImages) readability[file.readability_status] = (readability[file.readability_status] ?? 0) + 1;

  const directoriesScanned =
    extra.directoriesScanned ?? previousDirectoryCount(db) ?? null;

  const folders: FolderSummary[] = batches
    .map((batch) => {
      const batchFiles = files.filter((f) => f.batch_id === batch.batch_id);
      const batchPresent = batchFiles.filter((f) => f.presence === 'present');
      const batchCaptures = captures.filter((c) => c.batch_id === batch.batch_id && c.pairing_status !== 'no-files-present');
      const batchIssues = openIssues.filter((i) => i.batch_path === batch.relative_path);
      const stems = batchCaptures.map((c) => c.stem_key).sort();
      return {
        folder: batch.relative_path === '' ? '(source root)' : batch.relative_path,
        arwFiles: count(batchPresent, (f) => f.format === 'ARW'),
        jpegFiles: count(batchPresent, (f) => f.format === 'JPEG'),
        otherFiles: count(batchPresent, (f) => f.format === null),
        missingFiles: count(batchFiles, (f) => f.presence === 'missing'),
        captures: batchCaptures.length,
        validPairs: count(batchCaptures, (c) => c.pairing_status === 'paired'),
        pairingErrors: count(batchCaptures, (c) => c.pairing_status !== 'paired'),
        imageBytes: batchPresent.filter((f) => f.format !== null).reduce((sum, f) => sum + f.file_size, 0),
        firstCameraFile: stems[0] ?? null,
        lastCameraFile: stems[stems.length - 1] ?? null,
        openIssues: batchIssues.length,
        openErrors: count(batchIssues, (i) => i.severity === 'error')
      };
    })
    .filter((folder) => folder.arwFiles + folder.jpegFiles + folder.otherFiles + folder.missingFiles > 0);

  return {
    summaryVersion: SUMMARY_VERSION,
    run: {
      runId: run.run_id,
      mode: run.mode,
      status: run.status,
      startedAt: run.started_at,
      completedAt: run.completed_at,
      sourceRoot: run.source_root
    },
    executionStatus: otherErrors > 0 ? 'completed-with-errors' : 'completed',
    pairingValidation: pairingFailed ? 'failed' : 'passed',
    directoriesScanned,
    files: {
      presentTotal: present.length,
      imageFiles: presentImages.length,
      arw: count(presentImages, (f) => f.format === 'ARW'),
      jpeg: count(presentImages, (f) => f.format === 'JPEG'),
      nonImage: count(present, (f) => f.format === null),
      missing: count(files, (f) => f.presence === 'missing'),
      imageBytes: presentImages.reduce((sum, f) => sum + f.file_size, 0)
    },
    captures: {
      total: activeCaptures.length,
      validPairs: count(activeCaptures, (c) => c.pairing_status === 'paired'),
      orphanedArw: count(activeCaptures, (c) => c.pairing_status === 'missing-jpeg'),
      orphanedJpeg: count(activeCaptures, (c) => c.pairing_status === 'missing-raw'),
      ambiguous: count(activeCaptures, (c) => c.pairing_status === 'ambiguous'),
      noFilesPresent: count(captures, (c) => c.pairing_status === 'no-files-present')
    },
    metadataMismatchWarnings: openIssuesByType['pair-metadata-mismatch'] ?? 0,
    modifiedAfterCapture: openIssuesByType['modified-after-capture'] ?? 0,
    identicalContentGroups: openIssuesByType['identical-content'] ?? 0,
    otherErrors,
    openIssuesByType: Object.fromEntries(Object.entries(openIssuesByType).sort()),
    openIssuesBySeverity: {
      error: count(openIssues, (i) => i.severity === 'error'),
      warning: count(openIssues, (i) => i.severity === 'warning'),
      info: count(openIssues, (i) => i.severity === 'info')
    },
    dismissedIssues: count(issues, (i) => i.status === 'dismissed'),
    cameraSequence: {
      lowest: sequenceNumbers.length ? Math.min(...sequenceNumbers) : null,
      highest: sequenceNumbers.length ? Math.max(...sequenceNumbers) : null,
      gaps: findSequenceGaps(sequenceNumbers)
    },
    digitizationDates: { earliest: captureTimes[0] ?? null, latest: captureTimes[captureTimes.length - 1] ?? null },
    readability: Object.fromEntries(Object.entries(readability).sort()),
    folders
  };
}

function previousDirectoryCount(db: Db): number | undefined {
  const row = oneRow<{ summary_json: string }>(
    db,
    `SELECT summary_json FROM runs WHERE summary_json IS NOT NULL ORDER BY started_at DESC LIMIT 1`
  );
  if (!row) return undefined;
  try {
    const parsed = JSON.parse(row.summary_json) as { directoriesScanned?: number };
    return parsed.directoriesScanned ?? undefined;
  } catch {
    return undefined;
  }
}

export function latestFinishedRun(db: Db): RunRow | undefined {
  return oneRow<RunRow>(
    db,
    `SELECT * FROM runs WHERE status IN ('completed', 'completed-with-errors') ORDER BY started_at DESC LIMIT 1`
  );
}
