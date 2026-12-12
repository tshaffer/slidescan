import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { expandHome, loadConfig } from './config.js';
import type { CaptureRow, Db, FileRow, IssueRow, RunRow } from './db.js';
import { allRows, oneRow, openDb } from './db.js';
import { formatBytes, renderSummaryText, writeReports } from './reports.js';
import { runScan, type ScanProgress } from './scan.js';
import { computeSummary, latestFinishedRun } from './summary.js';
import { countByStatus, countFlags, loadFeatureRows, writeContactSheet } from './features/contactSheet.js';
import { runFeatures, type FeatureProgress } from './features/run.js';
import { CANDIDATE_GATE, DEFAULT_WINDOW, DETECTOR_VERSION, runNeighbors, THRESHOLDS } from './duplicates/neighbors.js';
import { writeJamReviewSheet } from './duplicates/jamReview.js';
import { undoAvailability } from './decisions/decisions.js';
import { verifySource } from './final/verifySource.js';
import { ensureCalibrationSample, runSuggestions } from './process/suggest.js';
import { writeProcessReport } from './process/report.js';
import { runRender } from './process/renderRun.js';
import { writeComparisonSheet } from './process/sheet.js';
import { runCleanup } from './cleanup/cleanupRun.js';
import { writeToneSheet } from './process/toneSheet.js';
import { writeFinalReport } from './final/report.js';
import { exportDecisions } from './decisions/export.js';
import { startReviewServer } from './review/server.js';
import { buildExceptionsReport, writeExceptionsReport } from './process/exceptionsReport.js';
import { checkOutputs, manifestSummary, qcSummary, writeManifest, writeManifestCheck, writePhase3Report, writeQcReport } from './process/stageE.js';
import { dustSummary, runDustCheck } from './dust/dustCheck.js';
import { cullItems } from './cull/cull.js';
import { startCullServer } from './cull/server.js';
import { writeCullReport } from './cull/report.js';
import { FAR_DETECTOR_VERSION, HASH_THRESHOLD, runFarSearch } from './duplicates/collection.js';
import { importLabels, loadPairs, measureAccuracy, seedKnownLabels, writeCalibrationSheet, writeGroupSheet, type PairRow } from './duplicates/calibration.js';
import path from 'node:path';
import { acceptCleanups, DisplayError, listDisplays, registerHandEdit, unregisterDisplay } from './import/displays.js';
import { IMPORT_GROUPS, stageImport, StageError, stageSummary, type ImportGroup } from './import/stage.js';
import { importStatus, readTedographyAssets, statusSummary, StatusError, writeStatusReport } from './import/status.js';
import { prepareRawEdits, RawEditError, rawEditSummary } from './rawEdit/prepare.js';
import { dismissPending, displayUpdate, displayUpdateText, type DismissPendingResult, type DisplayUpdateResult } from './import/displayUpdate.js';
import { displayHistory, displayHistoryText, displayRestage, displayRestore, displayRestoreText, type DisplayHistory, type DisplayRestoreResult } from './import/displayHistory.js';

const usage = `Slide scan inventory (read-only with respect to source files)

Usage: pnpm inventory <command> [options]

Commands:
  scan                 Inventory the source tree: discover, hash, read metadata, pair, report.
                       Unchanged files (same size and modification time) are not re-read.
  verify               Same as scan, but re-hashes and re-checks every file.
  report               Regenerate the report files from the database without scanning.
  issues               List open issues.  --all includes resolved/dismissed;
                       --type <type>, --severity <error|warning|info>, --folder <name> filter.
  show <name|id>       Show a capture and its files (e.g. DSC02587, a capture id or a file id).
  dismiss <issue-id>   Mark an issue as reviewed; it stays dismissed on later runs.  --note "<text>"
  reopen <issue-id>    Undo a dismissal.
  runs                 List inventory runs.

Phase 2 (never writes to the source tree; everything goes in <reports>/cache):
  features             Build thumbnails, slide-area detection and image features for every
                       paired capture. Incremental: current captures are skipped.  --force rebuilds all.
  contact-sheet        Write the slide-area contact sheet (<reports>/contact-sheets) and
                       slide-area-exceptions.csv from the stored features.  --count <n> (default 140)
  neighbors            Compare each capture with the next few in sequence (aligned comparison) and
                       store suggested repeat pairs. Incremental.  --window <n> (default 4), --force
  calibration          Write the calibration sheet (<reports>/calibration/calibration.html, with label
                       buttons), the suggested repeat groups, and accuracy against labels.  --count <n>
  labels <file.csv>    Import labels downloaded from the calibration or jam-review page, then show accuracy.
  jam-review           Write the jam review page (<reports>/jam-review/jam-review.html): unlabeled
                       suggested repeats and 'possible' pairs labeled same slide, with 1:1 crops.
  rescans              Search the whole collection for the same image more than 4 captures apart
                       (another batch, turned or flipped): hash candidates, then the same aligned and
                       film-level checks as neighbors. Incremental.  --threshold <bits> (default 18), --force
  review               Start the review screen on this computer only (http://127.0.0.1:<port>/).
                       Stage D: the Duplicates view (jam groups).  --port <n> (default 4510)
  decisions            Write <reports>/decisions/decisions.csv and .json (every capture, undecided
                       included) and show counts and an integrity check.
  process-suggest      Phase 3, stage A: for every kept capture, a straightened analysis image, crop
                       suggestion (confident / uncertain / cut-off), edge inset, proposed corrections,
                       then orientation evidence from macOS Vision. Suggestions only; incremental.
                       --force recomputes all; --limit <n> for a trial.
  process-report       Phase 3, stage A checkpoint: orientation calibration results (your labels vs.
                       each signal), confidence, crop classes, proposed corrections, exceptions.
  process-sheet        Phase 3, stage B checkpoint: render about 100 slides (stratified by correction,
                       crop class and orientation evidence) to the processed folder, and write
                       <reports>/process/sheet/stage-b-sheet.html comparing original and processed.
  process-exceptions   Phase 3, stage D: what still needs review, and the rescan (may be cut off),
                       restoration and RAW candidate lists: <reports>/process/exceptions/ (read-only).
  process-render       Phase 3: render processed JPEGs to <processedDir>/<batch>/<stem>.jpg from the
                       camera JPEGs and current settings. Incremental: current outputs are skipped.
                       --limit <n> for a trial; --force redoes all. (Full run is stage E.)
  process-qc           Phase 3, stage E: re-read, re-hash and fully decode every processed JPEG, check it
                       against the current settings, and write <reports>/process/qc/ (qc.html, outputs.csv)
                       plus a 100-slide comparison sheet (<reports>/process/final-sheet/). Read-only for outputs.
  process-final        Phase 3, stage E end: the output check, the Tedography manifest
                       (<processedDir>/tedography-manifest.json; every ARW and JPEG re-hashed), a full
                       re-hash of the source, and <reports>/final/phase3-report.html.
                       --storage-root <id> (default slides); --exclude <folder,...> leaves source folders
                       not yet inventoried out of the source check (e.g. TAaron-1).
  cull                 Culling screen (http://127.0.0.1:<port>/cull): Grid, Loupe and Full screen over the
                       processed slides kept in Phase 2. Keep / Discard / Pending (tone, cleanup) by key;
                       nothing is moved or deleted. R / ⇧R / U / M change a slide's orientation; its JPEG
                       is made again by process-render.  --port <n> (default 4510)
  tone-sheet           Tone calibration (evaluation only): about 40 Pending: tone slides plus 8 Keep
                       controls, each five ways (as now, two softer JPEG curves, from the RAW, RAW soft):
                       <reports>/tone-sheet/tone-sheet.html. Changes no setting or processed JPEG.
  cleanup-run          Speck removal for the Pending: cleanup slides: cleaned copies of the processed JPEGs
                       in <cleanedDir> (default /Volumes/ShMedia/Tedography/Slides/Cleaned; the processed
                       JPEGs are never changed) and a review sheet, <reports>/cleanup/cleanup-sheet.html.
                       Slides already cleaned are skipped.  --force redoes them; --limit <n> does the first n.
  cull-report          Write <reports>/cull/ (cull.csv, cull.html): every slide's culling state and counts.
  dust-check           Read-only: is some dust on the scanning rig (sensor, SlideSnap) rather than on the
                       slides? Stacks the camera JPEGs in camera-frame position, in runs of consecutive
                       captures, and confirms fixed spots at full size: <reports>/dust/dust.html.
                       --window <n> captures per run (default 300); --exclude <folder,...>;
                       --null-test shifts every capture at random first (calibration: what's found then is noise)
  final-report         Stage G: re-hash every source file and compare it with the Phase 1 inventory
                       (read-only; ~135 GB, takes a while), then write <reports>/final/phase2-report.html
                       with counts by decision and batch.  --quick checks sizes and times only.

Phase 4 (import into Tedography; never writes to the scans):
  display-register <batch/stem> <file>
                       Register a hand edit (a JPEG inside handEditsDir, upright, at least 1000 px) as the
                       slide's display in every later manifest.  --work <path> (repeatable) records working
                       files (PSD, etc.); a slide's recorded working files are kept when it's registered
                       again, and only --remove-work <path> (repeatable) drops one. --note "<text>";
                       --replace replaces an existing registration.
                       Refused unless it looks made from the slide's render: no larger than the render, and
                       its picture matches (a tighter crop is fine). --allow-mismatch overrides, and the
                       override goes into the note.
  display-update <batch/stem> [jpg]
                       From a finished hand edit to a one-slide manifest in one step. Lists the slide's JPEGs
                       in its hand-edits folder and work/ (newest first, a suggestion only), runs every check
                       (decodes, size, upright, sRGB, matches the render) and reports each, keeps the recorded
                       working files and adds newly found ones (PSD, TIFF, ARW, XMP starting with the stem),
                       then backs up the database, registers the JPEG (replacing the previous display) and
                       stages just this slide into importRoot. Writes nothing unless every check passes.
                       Running it again with the same JPEG re-stages it (to retry an import).
                       --check: checks only, nothing written (the JPEG may be left out: uses the newest).
                       --note "<text>" (required when replacing a different JPEG); --allow-mismatch (only
                       for the render match, and needs --note); --work / --skip-work / --remove-work <path>
                       (repeatable); --expect-sha <sha256>: refuse if the JPEG changed since it was checked;
                       --json; --root-id / --dest override importRootId / importRoot. With --check it also
                       lists the slide's files changed since its display was registered (an edit in progress).
  display-history <batch/stem>
                       Read-only: every display the slide has had (each registered JPEG and the render),
                       newest first, with its notes, and whether each file is still there unchanged. --json
  display-restore <batch/stem> --to <render | path from display-history>
                       Goes back to an earlier display: checks it, backs up the database, registers it (or,
                       for the render, unregisters) and stages just this slide. --note "<text>" (a default
                       naming the version is used otherwise); --expect-sha <sha256>; --check; --json.
  display-restage <batch/stem>
                       Stages just this slide with the display it has now, changing no registration (to
                       retry an import that didn't finish). --json
  display-dismiss-pending <batch/stem>
                       "Edit in progress" was a false alarm: records the slide's files changed so far (or
                       up to --through <ISO time>) as no edit. A file changed after that shows again. --json
  display-unregister <batch/stem>
                       The slide goes back to its render. Logged.
  display-list         Read-only: every JPEG in handEditsDir, and every registered cleaned JPEG, as
                       registered / superseded / never registered / missing / changed.  --batch <name,...>
  cleanup-accept <choices file>
                       Register the cleaned JPEG of every "Use cleaned" slide in the cleanup sheet's Copy
                       choices output (save it to a file first). "Needs hand fix" slides are listed.
                       --replace replaces a different registered cleaned JPEG.
  stage-import         Copy the selected slides' ARWs into a Tedography storage root (verified, never
                       overwriting) and write a supplied-display manifest and report to
                       <reports>/import/<root-id>/.  --root-id <id> --dest <folder> --group <${IMPORT_GROUPS.join('|')}>
                       [--batch <name,...>] [--only <batch/stem,...> | --only-file <list>] [--restore <batch/stem,...>]
                       [--dry-run] [--quick: reused copies checked by size and time instead of re-hashed]
  import-status        Read-only: which slides are imported into Tedography, which are staged but not imported,
                       trashed, or not staged yet, by group and batch, from SlideScan's records and Tedography's
                       database (only read). Report to <reports>/import/<root-id>/status-<time>.txt and .csv.
                       --root-id <id> (default slides); --tedography-env <file> (default
                       ~/src/tedography/apps/api/.env, for MONGODB_URI); --tedography-db <name> (default: the
                       database in MONGODB_URI)
  raw-edit <batch/stem>...
                       A ready-to-edit RAW/XMP pair for Lightroom or Camera Raw: copies each slide's ARW
                       (verified, never overwriting) into <handEditsDir>/<batch>/work/ and writes a Camera
                       Raw sidecar beside it that opens it turned, mirrored, straightened and cropped as
                       SlideScan rendered it (no tone settings). An existing sidecar is never replaced unless
                       it's SlideScan's own, unedited.  --dest <folder> puts the pairs there instead;
                       --dry-run; --json. Never in or around Slides/Scans, an import root, Processed or Cleaned.

Options:
  --root <path>        Source root (default: sourceRoot in slidescan.config.json)
  --reports <path>     Reports folder (default: reportsDir in slidescan.config.json)
  --db <path>          Database file (default: <reports>/inventory.sqlite)
  --concurrency <n>    Files examined at once (default 3)
`;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      root: { type: 'string' },
      reports: { type: 'string' },
      db: { type: 'string' },
      config: { type: 'string' },
      concurrency: { type: 'string' },
      all: { type: 'boolean' },
      type: { type: 'string' },
      severity: { type: 'string' },
      folder: { type: 'string' },
      note: { type: 'string' },
      force: { type: 'boolean' },
      count: { type: 'string' },
      window: { type: 'string' },
      port: { type: 'string' },
      threshold: { type: 'string' },
      quick: { type: 'boolean' },
      'storage-root': { type: 'string' },
      exclude: { type: 'string' },
      limit: { type: 'string' },
      'null-test': { type: 'boolean' },
      'root-id': { type: 'string' },
      dest: { type: 'string' },
      group: { type: 'string' },
      batch: { type: 'string' },
      only: { type: 'string' },
      'only-file': { type: 'string' },
      restore: { type: 'string' },
      'dry-run': { type: 'boolean' },
      work: { type: 'string', multiple: true },
      'remove-work': { type: 'string', multiple: true },
      'skip-work': { type: 'string', multiple: true },
      check: { type: 'boolean' },
      json: { type: 'boolean' },
      'expect-sha': { type: 'string' },
      to: { type: 'string' },
      through: { type: 'string' },
      replace: { type: 'boolean' },
      'allow-mismatch': { type: 'boolean' },
      'tedography-env': { type: 'string' },
      'tedography-db': { type: 'string' },
      help: { type: 'boolean', short: 'h' }
    }
  });
  const [command, argument, argument2] = positionals;
  if (!command || values.help) {
    process.stdout.write(usage);
    return command ? 0 : 1;
  }

  const config = loadConfig(values);
  const db = openDb(config.dbPath);
  try {
    switch (command) {
      case 'scan':
      case 'verify':
        return await scanCommand(db, config, command === 'verify', Number(values.concurrency ?? 3));
      case 'report':
        return reportCommand(db, config.reportsDir);
      case 'issues':
        return issuesCommand(db, values);
      case 'show':
        return showCommand(db, argument);
      case 'dismiss':
      case 'reopen':
        return setIssueStatus(db, argument, command === 'dismiss' ? 'dismissed' : 'open', values.note);
      case 'runs':
        return runsCommand(db);
      case 'features':
        return await featuresCommand(db, config, Number(values.concurrency ?? 3), values.force === true);
      case 'neighbors':
        return await neighborsCommand(db, config, Number(values.window ?? DEFAULT_WINDOW), values.force === true);
      case 'calibration':
        return await calibrationCommand(db, config, Number(values.count ?? 180));
      case 'labels':
        return labelsCommand(db, argument);
      case 'jam-review':
        return await jamReviewCommand(db, config);
      case 'decisions':
        return decisionsCommand(db, config);
      case 'rescans':
        return await rescansCommand(db, config, Number(values.threshold ?? HASH_THRESHOLD), values.force === true);
      case 'process-suggest':
        return await processSuggestCommand(db, config, values.force === true, values.limit === undefined ? undefined : Number(values.limit), Number(values.concurrency ?? 3));
      case 'process-report':
        return processReportCommand(db, config);
      case 'process-sheet':
        return await processSheetCommand(db, config);
      case 'process-exceptions':
        return processExceptionsCommand(db, config);
      case 'process-render':
        return await processRenderCommand(db, config, values.force === true, values.limit === undefined ? undefined : Number(values.limit), Number(values.concurrency ?? 2));
      case 'process-qc':
        return await processQcCommand(db, config);
      case 'process-final':
        return await processFinalCommand(db, config, values['storage-root'] ?? 'slides', (values.exclude ?? '').split(',').map((x) => x.trim()).filter(Boolean), Number(values.concurrency ?? 3));
      case 'cull':
        return await cullCommand(db, config, Number(values.port ?? 4510));
      case 'tone-sheet':
        return await toneSheetCommand(db, config);
      case 'cleanup-run':
        return await cleanupRunCommand(db, config, values.force === true, values.limit === undefined ? undefined : Number(values.limit));
      case 'cull-report':
        return cullReportCommand(db, config);
      case 'dust-check':
        return await dustCheckCommand(db, config, Number(values.window ?? 300), (values.exclude ?? '').split(',').map((x) => x.trim()).filter(Boolean), Number(values.concurrency ?? 4), values['null-test'] === true);
      case 'final-report':
        return await finalReportCommand(db, config, values.quick !== true, Number(values.concurrency ?? 3));
      case 'review':
        return await reviewCommand(db, config, Number(values.port ?? 4510));
      case 'contact-sheet':
        return await contactSheetCommand(db, config, Number(values.count ?? 140));
      case 'display-register':
      case 'display-update':
      case 'display-unregister':
      case 'display-history':
      case 'display-restore':
      case 'display-restage':
      case 'display-dismiss-pending':
      case 'display-list':
      case 'cleanup-accept':
      case 'stage-import':
      case 'import-status':
        return await phase4Command(db, config, command, argument, argument2, values);
      case 'raw-edit':
        return await rawEditCommand(db, config, positionals.slice(1), values);
      default:
        process.stderr.write(`Unknown command: ${command}\n\n${usage}`);
        return 1;
    }
  } finally {
    db.close();
  }
}

async function scanCommand(db: Db, config: ReturnType<typeof loadConfig>, verify: boolean, concurrency: number): Promise<number> {
  if (!fs.existsSync(config.sourceRoot)) {
    process.stderr.write(`Source root not found: ${config.sourceRoot}\n(Is the drive connected?)\n`);
    return 1;
  }
  process.stderr.write(`${verify ? 'Verifying' : 'Scanning'} ${config.sourceRoot}\nDatabase: ${config.dbPath}\n`);

  let stopRequested = false;
  const onSigint = () => {
    if (stopRequested) process.exit(130);
    stopRequested = true;
    process.stderr.write('\nStopping after the files in progress… (Ctrl-C again to quit immediately)\n');
  };
  process.on('SIGINT', onSigint);

  const started = Date.now();
  let lastDraw = 0;
  const draw = (p: ScanProgress) => {
    const now = Date.now();
    if (p.phase === 'examining' && now - lastDraw < 250 && p.filesDone < p.filesTotal) return;
    lastDraw = now;
    const seconds = (now - started) / 1000;
    let line: string;
    if (p.phase === 'walking') line = 'Discovering files…';
    else if (p.phase === 'examining') {
      const rate = seconds > 0 ? p.bytesHashed / seconds : 0;
      line = `Files ${p.filesDone.toLocaleString()}/${p.filesTotal.toLocaleString()}  examined ${p.filesExamined.toLocaleString()}  ` +
        `read ${formatBytes(p.bytesHashed)} (${formatBytes(rate)}/s)  failures ${p.failures}`;
    } else if (p.phase === 'pairing') line = 'Pairing and checking…';
    else line = `Done in ${seconds.toFixed(0)}s`;
    if (process.stderr.isTTY) process.stderr.write(`\r\x1b[K${line}`);
    else if (p.phase !== 'examining' || p.filesDone % 500 === 0) process.stderr.write(`${line}\n`);
  };

  const result = await runScan(db, {
    sourceRoot: config.sourceRoot,
    excludeDirs: config.excludeDirs,
    verify,
    concurrency,
    onProgress: draw,
    shouldStop: () => stopRequested
  });
  process.off('SIGINT', onSigint);
  process.stderr.write('\n');

  if (result.status === 'interrupted' || !result.summary) {
    process.stderr.write(`Interrupted. Work done so far is saved; run "${verify ? 'verify' : 'scan'}" again to continue.\n`);
    return 130;
  }
  const written = writeReports(db, result.summary, config.reportsDir);
  process.stdout.write(renderSummaryText(result.summary));
  process.stdout.write(`\nReports written to ${config.reportsDir}: ${written.map((w) => w.split('/').pop()).join(', ')}\n`);
  return result.summary.pairingValidation === 'passed' && result.status === 'completed' ? 0 : 2;
}

function reportCommand(db: Db, reportsDir: string): number {
  const run = latestFinishedRun(db);
  if (!run) {
    process.stderr.write('No completed inventory run yet. Run "scan" first.\n');
    return 1;
  }
  const summary = computeSummary(db, run.run_id);
  const written = writeReports(db, summary, reportsDir);
  process.stdout.write(renderSummaryText(summary));
  process.stdout.write(`\nReports written to ${reportsDir}: ${written.map((w) => w.split('/').pop()).join(', ')}\n`);
  return 0;
}

function issuesCommand(db: Db, filters: { all?: boolean; type?: string; severity?: string; folder?: string }): number {
  let issues = allRows<IssueRow>(db, 'SELECT * FROM issues ORDER BY severity, type, issue_key');
  if (!filters.all) issues = issues.filter((i) => i.status === 'open');
  if (filters.type) issues = issues.filter((i) => i.type === filters.type);
  if (filters.severity) issues = issues.filter((i) => i.severity === filters.severity);
  if (filters.folder) issues = issues.filter((i) => i.batch_path === filters.folder);
  if (issues.length === 0) {
    process.stdout.write('No matching issues.\n');
    return 0;
  }
  for (const issue of issues) {
    process.stdout.write(`${issue.severity.toUpperCase().padEnd(7)} ${issue.type.padEnd(22)} ${issue.issue_id}${issue.status !== 'open' ? `  [${issue.status}]` : ''}\n`);
    process.stdout.write(`        ${issue.explanation}\n`);
    if (issue.note) process.stdout.write(`        Note: ${issue.note}\n`);
  }
  process.stdout.write(`\n${issues.length} issue(s)\n`);
  return 0;
}

function showCommand(db: Db, query: string | undefined): number {
  if (!query) {
    process.stderr.write('show needs a camera filename stem, capture id or file id.\n');
    return 1;
  }
  const key = query.replace(/\.[^.]+$/, '').toUpperCase();
  let captures = allRows<CaptureRow>(db, 'SELECT * FROM captures WHERE capture_id = ? OR stem_key = ?', query, key);
  if (captures.length === 0) {
    captures = allRows<CaptureRow>(db, 'SELECT * FROM captures WHERE raw_file_id = ? OR jpeg_file_id = ?', query, query);
  }
  if (captures.length === 0) {
    process.stdout.write(`Nothing found for ${query}.\n`);
    return 1;
  }
  for (const capture of captures) {
    const batch = oneRow<{ relative_path: string }>(db, 'SELECT relative_path FROM batches WHERE batch_id = ?', capture.batch_id);
    process.stdout.write(`Capture ${capture.capture_id}\n  Folder: ${batch?.relative_path || '(source root)'}\n  Stem: ${capture.stem_key}\n  Pairing: ${capture.pairing_status}\n`);
    const files = allRows<FileRow>(db, 'SELECT * FROM files WHERE batch_id = ? AND stem_key = ? ORDER BY relative_path', capture.batch_id, capture.stem_key);
    for (const f of files) {
      process.stdout.write(
        `  ${f.format ?? 'other'} ${f.relative_path}  [${f.presence}]\n` +
          `      id ${f.file_id}\n      ${formatBytes(f.file_size)}, sha256 ${f.content_hash ?? '—'}\n` +
          `      ${f.camera_make ?? '?'} ${f.camera_model ?? '?'}, shutter ${f.shutter_count ?? '?'}, camera clock ${f.capture_time_raw ?? '?'}, ${f.image_width ?? '?'}×${f.image_height ?? '?'}\n` +
          `      readability ${f.readability_status}${f.readability_detail ? ` (${f.readability_detail})` : ''}; metadata ${f.metadata_status}${f.metadata_detail ? ` (${f.metadata_detail})` : ''}\n`
      );
    }
    const issues = allRows<IssueRow>(
      db,
      `SELECT * FROM issues WHERE status = 'open' AND (capture_id = ? OR file_id IN (SELECT file_id FROM files WHERE batch_id = ? AND stem_key = ?))`,
      capture.capture_id, capture.batch_id, capture.stem_key
    );
    for (const issue of issues) process.stdout.write(`  ! ${issue.severity} ${issue.type}: ${issue.explanation}\n`);
  }
  return 0;
}

function setIssueStatus(db: Db, issueId: string | undefined, status: 'dismissed' | 'open', note: string | undefined): number {
  const issue = issueId ? oneRow<IssueRow>(db, 'SELECT * FROM issues WHERE issue_id = ?', issueId) : undefined;
  if (!issue) {
    process.stderr.write(`No issue ${issueId ?? ''}\n`);
    return 1;
  }
  if (status === 'open' && issue.status !== 'dismissed') {
    process.stdout.write(`Issue ${issue.issue_id} is ${issue.status}, not dismissed.\n`);
    return 0;
  }
  db.prepare('UPDATE issues SET status = ?, note = COALESCE(?, note) WHERE issue_id = ?').run(status, note ?? null, issue.issue_id);
  process.stdout.write(`Issue ${issue.issue_id} ${status === 'dismissed' ? 'dismissed' : 'reopened'}. Run "report" to refresh the report files.\n`);
  return 0;
}

async function featuresCommand(db: Db, config: ReturnType<typeof loadConfig>, concurrency: number, force: boolean): Promise<number> {
  if (!fs.existsSync(config.sourceRoot)) {
    process.stderr.write(`Source root not found: ${config.sourceRoot}\n(Is the drive connected?)\n`);
    return 1;
  }
  const cacheDir = path.join(config.reportsDir, 'cache');
  let stopRequested = false;
  const onSigint = () => {
    if (stopRequested) process.exit(130);
    stopRequested = true;
    process.stderr.write('\nStopping after the captures in progress… (Ctrl-C again to quit immediately)\n');
  };
  process.on('SIGINT', onSigint);
  const started = Date.now();
  let lastDraw = 0;
  const draw = (p: FeatureProgress) => {
    const now = Date.now();
    if (process.stderr.isTTY ? now - lastDraw < 250 && p.done < p.total : p.done % 250 !== 0 && p.done < p.total) return;
    lastDraw = now;
    const line = `Captures ${p.done}/${p.total}  computed ${p.computed}  already current ${p.skipped}  errors ${p.errors}  ${((now - started) / 1000).toFixed(0)}s`;
    if (process.stderr.isTTY) process.stderr.write(`\r\x1b[K${line}`);
    else process.stderr.write(`${line}\n`);
  };
  const result = await runFeatures(db, { sourceRoot: config.sourceRoot, cacheDir, concurrency, force, onProgress: draw, shouldStop: () => stopRequested });
  process.off('SIGINT', onSigint);
  process.stderr.write('\n');
  if (result.interrupted) {
    process.stderr.write('Interrupted. Finished captures are saved; run "features" again to continue.\n');
    return 130;
  }
  const rows = loadFeatureRows(db);
  process.stdout.write(
    `Features: ${result.computed} computed, ${result.skipped} already current, ${result.errors} errors, ${result.seconds.toFixed(0)}s` +
      (result.averageMs ? ` (${result.averageMs} ms per capture of compute)` : '') + '\n' +
      `Slide area: ${Object.entries(countByStatus(rows)).map(([k, v]) => `${k} ${v}`).join(', ')}\n`
  );
  for (const [flag, count] of Object.entries(countFlags(rows)).sort((a, b) => b[1] - a[1])) {
    process.stdout.write(`  ${String(count).padStart(5)}  ${flag}\n`);
  }
  return result.errors ? 2 : 0;
}

async function contactSheetCommand(db: Db, config: ReturnType<typeof loadConfig>, count: number): Promise<number> {
  const output = await writeContactSheet(db, config.reportsDir, path.join(config.reportsDir, 'cache'), count);
  process.stdout.write(`Contact sheet: ${output.count} captures\n  ${output.html}\n${output.pages.map((p) => `  ${p}`).join('\n')}\nExceptions: ${output.exceptionsCsv}\n`);
  return 0;
}

async function neighborsCommand(db: Db, config: ReturnType<typeof loadConfig>, window: number, force: boolean): Promise<number> {
  if (!fs.existsSync(config.sourceRoot)) {
    process.stderr.write(`Source root not found: ${config.sourceRoot}\n(Is the drive connected? Film-level checks read the original JPEGs, read-only.)\n`);
    return 1;
  }
  const started = Date.now();
  let last = 0;
  const result = await runNeighbors(db, {
    sourceRoot: config.sourceRoot,
    window,
    force,
    onProgress: (done, total, verified) => {
      const now = Date.now();
      if (now - last < (process.stderr.isTTY ? 1000 : 30000) && done < total) return;
      last = now;
      const line = `Pairs ${done}/${total}  film-checked ${verified}  ${((now - started) / 1000).toFixed(0)}s`;
      process.stderr.write(process.stderr.isTTY ? `\r\x1b[K${line}` : `${line}\n`);
    }
  });
  process.stderr.write('\n');
  process.stdout.write(
    `Neighbor pairs (window ${window}, detector v${DETECTOR_VERSION}): ${result.pairs}, computed ${result.computed}, already current ${result.skipped}, ${result.seconds.toFixed(0)}s\n` +
      `Film-level checks: ${result.verified}${result.errors.length ? `, ${result.errors.length} could not be read:\n${result.errors.map((e) => `  ${e}`).join('\n')}` : ''}\n` +
      `Suggested: repeat ${result.byClass.repeat}, possible ${result.byClass.possible}, similar (same scene) ${result.byClass.similar}, not alike ${result.byClass.different}\n` +
      'Suggestions only: nothing is marked duplicate until you decide.\n'
  );
  return result.errors.length ? 2 : 0;
}

async function calibrationCommand(db: Db, config: ReturnType<typeof loadConfig>, count: number): Promise<number> {
  const cacheDir = path.join(config.reportsDir, 'cache');
  const sheet = await writeCalibrationSheet(db, config.reportsDir, cacheDir, count);
  const groups = await writeGroupSheet(db, config.reportsDir, cacheDir);
  process.stdout.write(
    `Calibration sheet: ${sheet.count} pairs\n  ${sheet.html}\n  ${sheet.csv}\n` +
      `Suggested repeat groups: ${groups.groups} groups, ${groups.captures} captures\n  ${groups.html}\n  ${groups.csv}\n\n`
  );
  printAccuracy(db);
  return 0;
}

async function jamReviewCommand(db: Db, config: ReturnType<typeof loadConfig>): Promise<number> {
  if (!fs.existsSync(config.sourceRoot)) {
    process.stderr.write(`Source root not found: ${config.sourceRoot}\n(Is the drive connected? The 1:1 crops read the original JPEGs, read-only.)\n`);
    return 1;
  }
  const sheet = await writeJamReviewSheet(db, config.reportsDir, path.join(config.reportsDir, 'cache'), config.sourceRoot);
  process.stdout.write(`Jam review: ${sheet.count} pairs\n  ${sheet.html}\n`);
  return 0;
}

async function rescansCommand(db: Db, config: ReturnType<typeof loadConfig>, threshold: number, force: boolean): Promise<number> {
  if (!fs.existsSync(config.sourceRoot)) {
    process.stderr.write(`Source root not found: ${config.sourceRoot}\n(Is the drive connected? Film-level checks read the original JPEGs, read-only.)\n`);
    return 1;
  }
  const started = Date.now();
  let last = 0;
  const result = await runFarSearch(db, {
    sourceRoot: config.sourceRoot,
    threshold,
    force,
    onProgress: (done, total, verified) => {
      const now = Date.now();
      if (now - last < (process.stderr.isTTY ? 1000 : 30000) && done < total) return;
      last = now;
      const line = `Candidates ${done}/${total}  film-checked ${verified}  ${((now - started) / 1000).toFixed(0)}s`;
      process.stderr.write(process.stderr.isTTY ? `\r\x1b[K${line}` : `${line}\n`);
    }
  });
  process.stderr.write('\n');
  process.stdout.write(
    `Collection-wide search (detector v${FAR_DETECTOR_VERSION}, hash within ${threshold} bits, more than 4 apart): ${result.captures} captures, ` +
      `${result.candidates} candidate pairs, computed ${result.computed}, already current ${result.skipped}, ${result.seconds.toFixed(0)}s\n` +
      `Film-level checks: ${result.verified}${result.errors.length ? `, ${result.errors.length} could not be read:\n${result.errors.map((e) => `  ${e}`).join('\n')}` : ''}\n` +
      `Suggested: rescan (same film) ${result.byClass.rescan}, possible (same image) ${result.byClass.possible}, similar ${result.byClass.similar}, not alike ${result.byClass.different}\n` +
      'Suggestions only: nothing is marked duplicate until you decide.\n'
  );
  return result.errors.length ? 2 : 0;
}

async function reviewCommand(db: Db, config: ReturnType<typeof loadConfig>, port: number): Promise<number> {
  if (!fs.existsSync(config.sourceRoot)) {
    process.stderr.write(`Source root not found: ${config.sourceRoot}\n(Is the drive connected? Full-resolution review images are read from the original JPEGs, read-only.)\n`);
    return 1;
  }
  const server = await startReviewServer({ db, cacheDir: path.join(config.reportsDir, 'cache'), sourceRoot: config.sourceRoot, port });
  process.stdout.write(`Review screen: ${server.url}\nOpen it in Chrome. Every key press is saved immediately. Press Ctrl-C here to stop.\n`);
  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  await server.close();
  process.stdout.write('Review screen stopped.\n');
  return 0;
}

function decisionsCommand(db: Db, config: ReturnType<typeof loadConfig>): number {
  const result = exportDecisions(db, config.reportsDir);
  const { canUndo, canRedo } = undoAvailability(db);
  process.stdout.write(
    `Decisions: ${Object.entries(result.counts).map(([d, n]) => `${d} ${n}`).join(', ')}\n` +
      `Undo available: ${canUndo ? 'yes' : 'no'}, redo: ${canRedo ? 'yes' : 'no'}\n` +
      `Integrity: ${result.problems.length ? `${result.problems.length} problem(s)\n${result.problems.map((p) => `  ${p}`).join('\n')}` : 'ok'}\n` +
      `  ${result.csv}\n  ${result.json}\n`
  );
  return result.problems.length ? 2 : 0;
}

function labelsCommand(db: Db, file: string | undefined): number {
  if (!file || !fs.existsSync(file)) {
    process.stderr.write('Usage: pnpm inventory labels <labels.csv>\n');
    return 1;
  }
  seedKnownLabels(db);
  const result = importLabels(db, fs.readFileSync(file, 'utf8'));
  process.stdout.write(`Labels imported: ${result.imported}${result.skipped ? `, skipped ${result.skipped} (unknown pair or label)` : ''}\n\n`);
  printAccuracy(db);
  return 0;
}

function printAccuracy(db: Db): void {
  seedKnownLabels(db);
  const pairs = loadPairs(db);
  const accuracy = measureAccuracy(pairs);
  const describe = (p: PairRow) => `    ${p.batch_a}/${p.stem_a} ↔ ${p.batch_b}/${p.stem_b}  film ${p.film === null ? '—' : p.film.toFixed(2)} detail ${p.detail.toFixed(2)} peak ${p.peak.toFixed(2)} corr ${p.ncc.toFixed(2)}  (${p.label_source})`;
  process.stdout.write(
    `Detector v${DETECTOR_VERSION}: film check when peak ≥ ${CANDIDATE_GATE.peak} or corr ≥ ${CANDIDATE_GATE.ncc} or detail ≥ ${CANDIDATE_GATE.detail}; ` +
      `repeat = film ≥ ${THRESHOLDS.repeat.film}; possible = film ≥ ${THRESHOLDS.possible.film} or peak ≥ ${THRESHOLDS.possible.peak}; otherwise similar\n` +
      `Labeled pairs: ${accuracy.labeled} (same slide ${accuracy.sameSlide}, different ${accuracy.different}, unsure ${accuracy.unsure})\n` +
      `False positives (labeled different, suggested repeat): ${accuracy.falsePositives.length}\n${accuracy.falsePositives.map(describe).join('\n')}${accuracy.falsePositives.length ? '\n' : ''}` +
      `Missed (labeled same slide, suggested similar or not alike): ${accuracy.missed.length}\n${accuracy.missed.map(describe).join('\n')}${accuracy.missed.length ? '\n' : ''}` +
      `Same slide but only "possible" (found, goes to review): ${accuracy.sentToReview.length}\n`
  );
}

function runsCommand(db: Db): number {
  for (const run of allRows<RunRow>(db, 'SELECT * FROM runs ORDER BY started_at')) {
    process.stdout.write(
      `${run.run_id}  ${run.mode.padEnd(6)} ${run.status.padEnd(22)} pairing ${run.pairing_validation ?? '—'}  files ${run.files_examined} (re-read ${run.files_hashed})  ${run.started_at} → ${run.completed_at ?? '—'}\n`
    );
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exit(1);
  }
);

async function finalReportCommand(db: Db, config: ReturnType<typeof loadConfig>, hash: boolean, concurrency: number): Promise<number> {
  if (!fs.existsSync(config.sourceRoot)) {
    process.stderr.write(`Source root not found: ${config.sourceRoot}\n(Is the drive connected? Verification reads every source file, read-only.)\n`);
    return 1;
  }
  process.stderr.write(`Verifying ${config.sourceRoot} against the Phase 1 inventory${hash ? ' (re-hashing every file)' : ' (sizes and times only)'}\n`);
  const started = Date.now();
  let last = 0;
  const verification = await verifySource(db, config.sourceRoot, {
    hash,
    concurrency,
    excludeDirs: config.excludeDirs,
    onProgress: (done, total, bytes) => {
      if (Date.now() - last < 1000 && done !== total) return;
      last = Date.now();
      const rate = bytes / 1e6 / Math.max(1, (Date.now() - started) / 1000);
      process.stderr.write(`\r  ${done}/${total} files, ${(bytes / 1e9).toFixed(1)} GB, ${rate.toFixed(0)} MB/s   `);
    }
  });
  if (hash) process.stderr.write('\n');
  const s = writeFinalReport(db, config.reportsDir, verification);
  const v = verification;
  process.stdout.write(
    `Source: ${v.ok ? 'unchanged' : 'PROBLEMS'} (${v.filesFound} files; missing ${v.missing.length}, changed ${v.changed.length}, ` +
      `not in inventory ${v.unexpected.length}, unreadable ${v.unreadable.length}; ${v.hashed ? `${v.filesHashed} re-hashed` : 'not re-hashed'})\n` +
      `Folders changed since the inventory: ${v.foldersChanged.length}; hidden macOS files changed: ${v.hiddenChanged.length}\n` +
      `Decisions: ${Object.entries(s.counts).map(([d, k]) => `${d} ${k}`).join(', ')}\n` +
      `${s.readyForPhase3 ? 'Ready for Phase 3.' : 'Not ready for Phase 3.'}\n  ${s.files.report}\n`
  );
  return s.readyForPhase3 ? 0 : 2;
}

async function processSuggestCommand(db: Db, config: ReturnType<typeof loadConfig>, force: boolean, limit: number | undefined, concurrency: number): Promise<number> {
  if (!fs.existsSync(config.sourceRoot)) {
    process.stderr.write(`Source root not found: ${config.sourceRoot}\n(Is the drive connected? Analysis images are made from the original JPEGs, read-only.)\n`);
    return 1;
  }
  const sample = ensureCalibrationSample(db);
  let last = 0;
  const result = await runSuggestions(db, {
    sourceRoot: config.sourceRoot,
    cacheDir: path.join(config.reportsDir, 'cache'),
    force,
    limit,
    concurrency,
    onProgress: (phase, done, total) => {
      if (Date.now() - last < 1000 && done !== total) return;
      last = Date.now();
      process.stderr.write(`\r  ${phase}: ${done}/${total}   `);
    }
  });
  process.stderr.write('\n');
  process.stdout.write(
    `Kept captures: ${result.captures}; analyzed ${result.analyzed}, Vision ${result.visionDone}, already current ${result.skipped}, ${result.seconds.toFixed(0)}s\n` +
      `Orientation calibration sample: ${sample.length} captures (Orient view in the review screen)\n` +
      (result.errors.length ? `${result.errors.length} error(s):\n${result.errors.slice(0, 20).map((e) => `  ${e}`).join('\n')}\n` : '') +
      'Suggestions only: no setting is changed.\n'
  );
  return result.errors.length ? 2 : 0;
}

function processReportCommand(db: Db, config: ReturnType<typeof loadConfig>): number {
  const r = writeProcessReport(db, config.reportsDir);
  process.stdout.write(`${r.summary}\n  ${r.html}\n  ${r.json}\n`);
  return 0;
}

function processExceptionsCommand(db: Db, config: ReturnType<typeof loadConfig>): number {
  const r = writeExceptionsReport(db, { cacheDir: path.join(config.reportsDir, 'cache'), sourceRoot: config.sourceRoot, reportsDir: config.reportsDir });
  process.stdout.write(`${r.summary}\n  ${r.html}\n  ${r.dir}/rescan-candidates.csv, restoration-candidates.csv, raw-candidates.csv, unresolved.csv\n`);
  return 0;
}

function progress(): (phase: string, done: number, total: number) => void {
  let last = 0;
  return (phase, done, total) => {
    if (Date.now() - last < 1000 && done !== total) return;
    last = Date.now();
    process.stderr.write(`\r  ${phase}: ${done}/${total}   `);
  };
}

async function toneSheetCommand(db: Db, config: ReturnType<typeof loadConfig>): Promise<number> {
  if (!fs.existsSync(config.sourceRoot)) {
    process.stderr.write(`Source root not found: ${config.sourceRoot}\n(Is the drive connected?)\n`);
    return 1;
  }
  const r = await writeToneSheet(db, { sourceRoot: config.sourceRoot, reportsDir: config.reportsDir, onProgress: progress() });
  process.stderr.write('\n');
  process.stdout.write(
    `Tone sheet: ${r.slides} slides\n  ${r.html}\n` + (r.errors.length ? `${r.errors.length} error(s):\n${r.errors.map((e) => `  ${e}`).join('\n')}\n` : '')
  );
  return r.errors.length ? 2 : 0;
}

async function cleanupRunCommand(db: Db, config: ReturnType<typeof loadConfig>, force: boolean, limit: number | undefined): Promise<number> {
  if (!fs.existsSync(config.processedDir)) {
    process.stderr.write(`Processed folder not found: ${config.processedDir}\n(Is the drive connected?)\n`);
    return 1;
  }
  const { cullItems } = await import('./cull/cull.js');
  const ids = limit === undefined ? undefined : cullItems(db).filter((x) => x.status === 'pending' && x.cleanup).slice(0, limit).map((x) => x.captureId);
  const onProgress = progress();
  const r = await runCleanup(db, {
    sourceRoot: config.sourceRoot,
    processedDir: config.processedDir,
    cleanedDir: config.cleanedDir,
    reportsDir: config.reportsDir,
    ids,
    force,
    onProgress: (d, t) => onProgress('cleanup', d, t)
  });
  process.stderr.write('\n');
  process.stdout.write(
    `Cleaned ${r.cleaned}, already current ${r.current}, of ${r.considered}; ${r.seconds.toFixed(0)}s\n  ${config.cleanedDir}\n  ${r.html}\n` +
      (r.errors.length ? `${r.errors.length} error(s):\n${r.errors.slice(0, 20).map((e) => `  ${e}`).join('\n')}\n` : '')
  );
  return r.errors.length ? 2 : 0;
}

async function processSheetCommand(db: Db, config: ReturnType<typeof loadConfig>): Promise<number> {
  if (!fs.existsSync(config.sourceRoot)) {
    process.stderr.write(`Source root not found: ${config.sourceRoot}\n(Is the drive connected?)\n`);
    return 1;
  }
  const r = await writeComparisonSheet(db, { sourceRoot: config.sourceRoot, processedDir: config.processedDir, reportsDir: config.reportsDir, onProgress: progress() });
  process.stderr.write('\n');
  process.stdout.write(
    `Comparison sheet: ${r.slides} slides (${r.rendered} newly rendered to ${config.processedDir})\n  ${r.html}\n` +
      (r.errors.length ? `${r.errors.length} error(s):\n${r.errors.slice(0, 20).map((e) => `  ${e}`).join('\n')}\n` : '')
  );
  return r.errors.length ? 2 : 0;
}

async function processRenderCommand(db: Db, config: ReturnType<typeof loadConfig>, force: boolean, limit: number | undefined, concurrency: number): Promise<number> {
  if (!fs.existsSync(config.sourceRoot)) {
    process.stderr.write(`Source root not found: ${config.sourceRoot}\n(Is the drive connected?)\n`);
    return 1;
  }
  const { resolveAll } = await import('./process/renderRun.js');
  const ids = limit === undefined ? undefined : resolveAll(db).slice(0, limit).map((x) => x.row.capture_id);
  const onProgress = progress();
  const r = await runRender(db, { sourceRoot: config.sourceRoot, processedDir: config.processedDir, ids, force, concurrency, onProgress: (d, t) => onProgress('render', d, t) });
  process.stderr.write('\n');
  process.stdout.write(
    `Rendered ${r.rendered}, already current ${r.current}, of ${r.considered}; ${r.seconds.toFixed(0)}s\n  ${config.processedDir}\n` +
      (r.errors.length ? `${r.errors.length} error(s):\n${r.errors.slice(0, 20).map((e) => `  ${e}`).join('\n')}\n` : '')
  );
  return r.errors.length ? 2 : 0;
}

async function runQc(db: Db, config: ReturnType<typeof loadConfig>) {
  const onProgress = progress();
  const sheet = await writeComparisonSheet(db, {
    sourceRoot: config.sourceRoot,
    processedDir: config.processedDir,
    reportsDir: config.reportsDir,
    dir: 'final-sheet',
    name: 'final-sheet',
    seed: 'stage-e-sheet-v1',
    title: 'Phase 3 final comparison sheet',
    intro: 'A new stratified sample of the final outputs (spread across batches). Left: the straightened original with the crop; right: the processed JPEG (hover: corrections off); below: the output corners at 1:1.',
    onProgress
  });
  const qc = await checkOutputs(db, { processedDir: config.processedDir, onProgress: (d, t) => onProgress('check', d, t) });
  process.stderr.write('\n');
  const report = writeQcReport(qc, config.reportsDir, sheet.html);
  return { qc, sheet, report };
}

async function processQcCommand(db: Db, config: ReturnType<typeof loadConfig>): Promise<number> {
  if (!fs.existsSync(config.sourceRoot)) {
    process.stderr.write(`Source root not found: ${config.sourceRoot}\n(Is the drive connected?)\n`);
    return 1;
  }
  const { qc, sheet, report } = await runQc(db, config);
  process.stdout.write(`${qcSummary(qc)}\n  ${report.html}\n  ${sheet.html}\n${sheet.errors.length ? `Sheet errors: ${sheet.errors.slice(0, 10).join('; ')}\n` : ''}`);
  return qc.ok === qc.slides && !qc.strayFiles.length && !qc.staleRows.length ? 0 : 2;
}

async function processFinalCommand(db: Db, config: ReturnType<typeof loadConfig>, storageRootId: string, exclude: string[], concurrency: number): Promise<number> {
  if (!fs.existsSync(config.sourceRoot)) {
    process.stderr.write(`Source root not found: ${config.sourceRoot}\n(Is the drive connected?)\n`);
    return 1;
  }
  for (const dir of exclude) {
    if (!fs.existsSync(path.join(config.sourceRoot, dir))) {
      process.stderr.write(`--exclude: no folder ${dir} in ${config.sourceRoot}\n`);
      return 1;
    }
  }
  const ex = buildExceptionsReport(db, path.join(config.reportsDir, 'cache'), config.sourceRoot);
  if (!ex.ready) {
    process.stderr.write(`Not every kept slide is approved or marked an exception (${ex.totals.needsReview + ex.totals.confident} left). Run process-exceptions.\n`);
    return 2;
  }
  writeExceptionsReport(db, { cacheDir: path.join(config.reportsDir, 'cache'), sourceRoot: config.sourceRoot, reportsDir: config.reportsDir });
  const { qc, sheet } = await runQc(db, config);
  process.stdout.write(`${qcSummary(qc)}\n`);

  const onProgress = progress();
  const manifest = await writeManifest(db, qc, {
    sourceRoot: config.sourceRoot,
    processedDir: config.processedDir,
    storageRootId,
    concurrency,
    onProgress: (d, t) => onProgress('manifest', d, t)
  });
  process.stderr.write('\n');
  writeManifestCheck(manifest, config.reportsDir);
  process.stdout.write(`${manifestSummary(manifest)}\n  ${manifest.file}\n`);

  let last = 0;
  const started = Date.now();
  const verification = await verifySource(db, config.sourceRoot, {
    hash: true,
    concurrency,
    excludeDirs: [...config.excludeDirs, ...exclude.map((d) => path.join(config.sourceRoot, d))],
    onProgress: (done, total, bytes) => {
      if (Date.now() - last < 1000 && done !== total) return;
      last = Date.now();
      const rate = bytes / 1e6 / Math.max(1, (Date.now() - started) / 1000);
      process.stderr.write(`\r  source re-hash: ${done}/${total} files, ${(bytes / 1e9).toFixed(1)} GB, ${rate.toFixed(0)} MB/s   `);
    }
  });
  process.stderr.write('\n');
  const captureFiles = new Set(
    allRows<{ p: string }>(db, `SELECT f.relative_path AS p FROM captures c JOIN files f ON f.file_id IN (c.raw_file_id, c.jpeg_file_id)`).map((r) => r.p)
  );
  const r = writePhase3Report(config.reportsDir, {
    verification,
    qc,
    manifest,
    exceptions: {
      total: ex.totals.total,
      approved: ex.totals.approved,
      exception: ex.totals.exception,
      rescan: ex.rescan.length,
      restoration: ex.restoration.length,
      raw: ex.raw.length
    },
    sheetHtml: sheet.html,
    captureFiles,
    excluded: exclude
  });
  process.stdout.write(
    `Source: ${verification.filesHashed} files re-hashed; missing ${verification.missing.length}, changed ${verification.changed.length} ` +
      `(${verification.changed.map((c) => c.path).slice(0, 5).join(', ')}), not in inventory ${verification.unexpected.length}, unreadable ${verification.unreadable.length}\n` +
      `${r.readyForImport ? 'Ready for the Tedography import.' : 'Not ready for the Tedography import.'}\n  ${r.html}\n`
  );
  return r.readyForImport ? 0 : 2;
}

async function dustCheckCommand(db: Db, config: ReturnType<typeof loadConfig>, window: number, exclude: string[], concurrency: number, nullTest: boolean): Promise<number> {
  if (!fs.existsSync(config.sourceRoot)) {
    process.stderr.write(`Source root not found: ${config.sourceRoot}\n(Is the drive connected?)\n`);
    return 1;
  }
  const base = { sourceRoot: config.sourceRoot, reportsDir: config.reportsDir, window, exclude, concurrency };
  let noiseFloor: number | undefined;
  if (!nullTest) {
    // Calibration first: the same check with every capture shifted at random. Whatever it
    // finds is noise, and the deepest of it is the floor real spots must exceed.
    process.stderr.write('Null test (calibration):\n');
    const n = await runDustCheck(db, { ...base, nullTest: true, writeReport: false, onProgress: progress() });
    noiseFloor = Math.max(0, ...n.spots.map((s) => s.maxDepth));
    process.stderr.write(`\nNoise floor ${(noiseFloor * 100).toFixed(1)}%. Real check:\n`);
  }
  const r = await runDustCheck(db, { ...base, nullTest, noiseFloor, onProgress: progress() });
  process.stderr.write('\n');
  process.stdout.write(`${dustSummary(r)}\n  ${r.html}\n`);
  return 0;
}

async function cullCommand(db: Db, config: ReturnType<typeof loadConfig>, port: number): Promise<number> {
  if (!fs.existsSync(config.processedDir)) {
    process.stderr.write(`Processed folder not found: ${config.processedDir}\n(Is the drive connected?)\n`);
    return 1;
  }
  const server = await startCullServer({
    db,
    cacheDir: path.join(config.reportsDir, 'cache'),
    sourceRoot: config.sourceRoot,
    processedDir: config.processedDir,
    port,
    staging: {
      sourceRoot: config.sourceRoot,
      processedDir: config.processedDir,
      cleanedDir: config.cleanedDir,
      handEditsDir: config.handEditsDir,
      reportsDir: config.reportsDir,
      rootId: config.importRootId,
      rootPath: config.importRoot
    }
  });
  process.stdout.write(`Culling screen: ${server.url}\nOpen it in Chrome. Every key press is saved immediately. Press Ctrl-C here to stop.\n`);
  await new Promise<void>((resolve) => {
    process.once('SIGINT', () => resolve());
    process.once('SIGTERM', () => resolve());
  });
  await server.close();
  const toRender = cullItems(db).filter((x) => x.orientation !== x.renderedOrientation).length;
  process.stdout.write(
    `Culling screen stopped.${toRender ? `\n${toRender} slide(s) have a changed orientation. Make their JPEGs again with: pnpm inventory process-render` : ''}\n`
  );
  return 0;
}

function cullReportCommand(db: Db, config: ReturnType<typeof loadConfig>): number {
  const r = writeCullReport(db, config.reportsDir);
  process.stdout.write(`${r.summary}\n  ${r.html}\n`);
  return 0;
}

function list(v: string | undefined): string[] {
  return (v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
}

async function rawEditCommand(db: Db, config: ReturnType<typeof loadConfig>, slides: string[], values: { dest?: string; 'dry-run'?: boolean; json?: boolean }): Promise<number> {
  if (!slides.length) {
    process.stderr.write('Usage: raw-edit <batch/stem>... [--dest <folder>] [--dry-run]\n');
    return 1;
  }
  const protectedDirs: Record<string, string> = { 'Tedography import root': config.importRoot, 'processed JPEGs': config.processedDir, 'cleaned JPEGs': config.cleanedDir };
  for (const r of allRows<{ root_id: string; root_path: string }>(db, 'SELECT root_id, root_path FROM import_roots')) protectedDirs[`Tedography import root ${r.root_id}`] = r.root_path;
  try {
    const lines = await prepareRawEdits(db, slides, {
      sourceRoot: config.sourceRoot,
      handEditsDir: config.handEditsDir,
      protectedDirs,
      dest: values.dest ? path.resolve(expandHome(values.dest)) : undefined,
      dryRun: values['dry-run'] === true
    });
    process.stdout.write(values.json ? `${JSON.stringify({ ok: lines.every((l) => l.ok), slides: lines }, null, 2)}\n` : `${rawEditSummary(lines, values['dry-run'] === true)}\n`);
    return lines.some((l) => !l.ok) ? 2 : 0;
  } catch (error) {
    if (error instanceof RawEditError) {
      if (values.json) process.stdout.write(`${JSON.stringify({ ok: false, problems: [error.message] }, null, 2)}\n`);
      else process.stderr.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

async function phase4Command(
  db: Db,
  config: ReturnType<typeof loadConfig>,
  command: string,
  argument: string | undefined,
  argument2: string | undefined,
  values: { through?: string; to?: string; note?: string; work?: string[]; 'remove-work'?: string[]; 'skip-work'?: string[]; check?: boolean; json?: boolean; 'expect-sha'?: string; replace?: boolean; 'allow-mismatch'?: boolean; batch?: string; 'root-id'?: string; dest?: string; group?: string; only?: string; 'only-file'?: string; restore?: string; 'dry-run'?: boolean; quick?: boolean; concurrency?: string; 'tedography-env'?: string; 'tedography-db'?: string }
): Promise<number> {
  const folders = { cleanedDir: config.cleanedDir, handEditsDir: config.handEditsDir };
  try {
    switch (command) {
      case 'display-register': {
        if (!argument || !argument2) throw new DisplayError('Usage: display-register <batch/stem> <file> [--work <path>]... [--remove-work <path>]... [--note "..."] [--replace] [--allow-mismatch]');
        const r = await registerHandEdit(db, folders, {
          slide: argument,
          file: argument2,
          processedDir: config.processedDir,
          work: values.work,
          removeWork: values['remove-work'],
          note: values.note ?? null,
          replace: values.replace === true,
          allowMismatch: values['allow-mismatch'] === true
        });
        const g = r.registration;
        const c = r.comparison;
        if (c) {
          process.stdout.write(
            `${r.slide.name}: compared with its render (${c.renderWidth}×${c.renderHeight}): similarity ${c.similarity.toFixed(2)}` +
              (c.problems.length ? `; registered despite:\n${c.problems.map((p) => `  - ${p}\n`).join('')}` : '\n')
          );
        }
        process.stdout.write(
          r.unchanged
            ? `${r.slide.name}: already registered with this file; nothing changed.\n`
            : `${r.slide.name}: registered ${g.path} (${g.width}×${g.height}, SHA-256 ${g.sha256.slice(0, 12)}…) as its display.\n` +
                (g.work.length ? `  Working files: ${g.work.join(', ')}\n` : '') +
                (r.replaced ? `  Replaced ${r.replaced.kind} ${r.replaced.path} (kept in the log).\n` : '') +
                `  Next: stage-import, then import with "Replace changed displays" if it's already in Tedography.\n`
        );
        return 0;
      }
      case 'display-update': {
        if (!argument) throw new DisplayError('Usage: display-update <batch/stem> [jpg] [--check] [--note "..."] [--work|--skip-work|--remove-work <path>]... [--allow-mismatch] [--expect-sha <sha256>] [--json]');
        let r: DisplayUpdateResult;
        try {
          r = await displayUpdate(db, {
            sourceRoot: config.sourceRoot,
            processedDir: config.processedDir,
            cleanedDir: config.cleanedDir,
            handEditsDir: config.handEditsDir,
            reportsDir: config.reportsDir,
            dbPath: config.dbPath,
            rootId: values['root-id'] ?? config.importRootId,
            rootPath: path.resolve(values.dest ?? config.importRoot),
            slide: argument,
            file: argument2,
            expectSha: values['expect-sha'],
            work: values.work,
            skipWork: values['skip-work'],
            removeWork: values['remove-work'],
            note: values.note ?? null,
            allowMismatch: values['allow-mismatch'] === true,
            check: values.check === true
          });
        } catch (error) {
          if (values.json && (error instanceof DisplayError || error instanceof StageError)) {
            process.stdout.write(`${JSON.stringify({ ok: false, problems: [error.message] }, null, 2)}\n`);
            return 1;
          }
          throw error;
        }
        process.stdout.write(values.json ? `${JSON.stringify(r, null, 2)}\n` : displayUpdateText(r));
        return r.ok ? 0 : r.registered ? 2 : 1;
      }
      case 'display-history': {
        if (!argument) throw new DisplayError('Usage: display-history <batch/stem> [--json]');
        let h: DisplayHistory;
        try {
          h = displayHistory(db, { ...folders, slide: argument, processedDir: config.processedDir });
        } catch (error) {
          if (values.json && error instanceof DisplayError) {
            process.stdout.write(`${JSON.stringify({ ok: false, problems: [error.message] }, null, 2)}\n`);
            return 1;
          }
          throw error;
        }
        process.stdout.write(values.json ? `${JSON.stringify(h, null, 2)}\n` : displayHistoryText(h));
        return 0;
      }
      case 'display-restore': {
        if (!argument || !values.to) throw new DisplayError('Usage: display-restore <batch/stem> --to <render | path from display-history> [--note "..."] [--expect-sha <sha256>] [--check] [--json]');
        let r: DisplayRestoreResult;
        try {
          r = await displayRestore(db, {
            sourceRoot: config.sourceRoot,
            processedDir: config.processedDir,
            cleanedDir: config.cleanedDir,
            handEditsDir: config.handEditsDir,
            reportsDir: config.reportsDir,
            dbPath: config.dbPath,
            rootId: values['root-id'] ?? config.importRootId,
            rootPath: path.resolve(values.dest ?? config.importRoot),
            slide: argument,
            to: values.to,
            expectSha: values['expect-sha'],
            note: values.note ?? null,
            check: values.check === true
          });
        } catch (error) {
          if (values.json && (error instanceof DisplayError || error instanceof StageError)) {
            process.stdout.write(`${JSON.stringify({ ok: false, problems: [error.message] }, null, 2)}\n`);
            return 1;
          }
          throw error;
        }
        process.stdout.write(values.json ? `${JSON.stringify(r, null, 2)}\n` : displayRestoreText(r));
        return r.ok ? 0 : r.backup ? 2 : 1;
      }
      case 'display-restage': {
        if (!argument) throw new DisplayError('Usage: display-restage <batch/stem> [--json]');
        let r: Awaited<ReturnType<typeof displayRestage>>;
        try {
          r = await displayRestage(db, {
            sourceRoot: config.sourceRoot,
            processedDir: config.processedDir,
            cleanedDir: config.cleanedDir,
            handEditsDir: config.handEditsDir,
            reportsDir: config.reportsDir,
            dbPath: config.dbPath,
            rootId: values['root-id'] ?? config.importRootId,
            rootPath: path.resolve(values.dest ?? config.importRoot),
            slide: argument
          });
        } catch (error) {
          if (values.json && (error instanceof DisplayError || error instanceof StageError)) {
            process.stdout.write(`${JSON.stringify({ ok: false, problems: [error.message] }, null, 2)}\n`);
            return 1;
          }
          throw error;
        }
        process.stdout.write(
          values.json
            ? `${JSON.stringify(r, null, 2)}\n`
            : `${r.slide.name}: ${r.ok ? `staged with its ${r.currentDisplay.kind} display, ${r.currentDisplay.path}\nManifest: ${r.stage!.manifest}` : `not staged:\n${r.problems.map((p) => `  - ${p}`).join('\n')}`}\n`
        );
        return r.ok ? 0 : 1;
      }
      case 'display-dismiss-pending': {
        if (!argument) throw new DisplayError('Usage: display-dismiss-pending <batch/stem> [--through <ISO time>] [--json]');
        let r: DismissPendingResult;
        try {
          r = dismissPending(db, folders, { slide: argument, through: values.through });
        } catch (error) {
          if (values.json && error instanceof DisplayError) {
            process.stdout.write(`${JSON.stringify({ ok: false, problems: [error.message] }, null, 2)}\n`);
            return 1;
          }
          throw error;
        }
        process.stdout.write(
          values.json
            ? `${JSON.stringify({ ok: true, ...r }, null, 2)}\n`
            : `${r.slide.name}: ${r.dismissed.length ? `dismissed ${r.dismissed.length} changed file(s) through ${r.through}` : 'nothing to dismiss'}.${r.pending.length ? ` Still pending: ${r.pending.map((f) => f.path).join(', ')}` : ''}\n`
        );
        return 0;
      }
      case 'display-unregister': {
        if (!argument) throw new DisplayError('Usage: display-unregister <batch/stem>');
        const r = unregisterDisplay(db, argument);
        process.stdout.write(`${r.slide.name}: unregistered ${r.removed.kind} ${r.removed.path}; it uses its render again. The file itself is untouched.\n`);
        return 0;
      }
      case 'display-list': {
        const r = listDisplays(db, folders, { batches: values.batch ? list(values.batch) : undefined });
        const labels = { registered: 'Registered (current display; keep)', superseded: 'Superseded (safe to delete; kept as history)', 'never-registered': 'Never registered (safe to delete)', missing: 'ERROR: registered but missing', changed: 'ERROR: registered but changed' } as const;
        process.stdout.write(`Hand edits: ${config.handEditsDir}\nCleaned:    ${config.cleanedDir}\n`);
        for (const status of Object.keys(labels) as Array<keyof typeof labels>) {
          const files = r.files.filter((f) => f.status === status);
          if (!files.length) continue;
          process.stdout.write(`\n${labels[status]} (${files.length}):\n`);
          for (const f of files) {
            process.stdout.write(`  ${f.kind === 'cleaned' ? '[cleaned] ' : ''}${f.path}${f.slide ? `  → ${f.slide}` : ''}${f.detail ? `  — ${f.detail}` : ''}\n`);
            for (const w of f.work) process.stdout.write(`      working file: ${w}\n`);
          }
        }
        if (r.otherFiles.length) process.stdout.write(`\nOther files in the hand-edits folder (${r.otherFiles.length}):\n${r.otherFiles.map((f) => `  ${f}`).join('\n')}\n`);
        if (!r.files.length && !r.otherFiles.length) process.stdout.write('\nNo files.\n');
        process.stdout.write('\nNothing was changed. SlideScan never deletes these files; delete in Finder if you choose.\n');
        return r.files.some((f) => f.status === 'missing' || f.status === 'changed') ? 2 : 0;
      }
      case 'cleanup-accept': {
        if (!argument) throw new DisplayError('Usage: cleanup-accept <choices file>  (the cleanup sheet\'s Copy choices, saved to a file)');
        const r = await acceptCleanups(db, folders, { choicesText: fs.readFileSync(argument, 'utf-8'), reportsDir: config.reportsDir, replace: values.replace === true });
        const show = (title: string, items: string[]) => (items.length ? `${title} (${items.length}):\n${items.map((x) => `  ${x}`).join('\n')}\n` : '');
        process.stdout.write(
          `Registered ${r.registered.length}, already registered ${r.unchanged.length}, needs hand fix ${r.handFix.length}, conflicts ${r.conflicts.length}, errors ${r.errors.length}.\n` +
            show('Registered', r.registered) +
            show('Needs hand fix (not registered)', r.handFix) +
            show('Conflicts (left as is)', r.conflicts) +
            show('Errors (not registered)', r.errors)
        );
        return r.errors.length ? 2 : 0;
      }
      case 'stage-import': {
        const rootId = values['root-id'];
        const dest = values.dest;
        const group = values.group as ImportGroup | undefined;
        if (!rootId || !dest || !group) throw new StageError(`Usage: stage-import --root-id <id> --dest <folder> --group <${IMPORT_GROUPS.join('|')}> [...]`);
        if (values.only && values['only-file']) throw new StageError('Use --only or --only-file, not both.');
        const only = values['only-file']
          ? fs.readFileSync(values['only-file'], 'utf-8').split(/\r?\n/).map((l) => l.replace(/#.*/, '').trim()).filter(Boolean)
          : values.only
            ? list(values.only)
            : undefined;
        const onProgress = progress();
        const r = await stageImport(db, {
          sourceRoot: config.sourceRoot,
          processedDir: config.processedDir,
          cleanedDir: config.cleanedDir,
          handEditsDir: config.handEditsDir,
          reportsDir: config.reportsDir,
          rootId,
          rootPath: path.resolve(dest),
          group,
          batches: values.batch ? list(values.batch) : undefined,
          only,
          restore: list(values.restore),
          dryRun: values['dry-run'] === true,
          quick: values.quick === true,
          concurrency: Number(values.concurrency ?? 3),
          onProgress: (d, t) => onProgress('stage-import', d, t)
        });
        process.stderr.write('\n');
        const problems = r.slides.filter((s) => s.action === 'error' || s.action === 'missing');
        process.stdout.write(
          `${stageSummary(r)}\n` +
            (problems.length ? `${problems.slice(0, 30).map((s) => `  ${s.action === 'error' ? 'ERROR' : 'missing'} ${s.name}: ${s.detail}`).join('\n')}\n${problems.length > 30 ? `  … and ${problems.length - 30} more in the report\n` : ''}` : '') +
            `Report:   ${r.report}\n` +
            (r.manifest ? `Manifest: ${r.manifest}\n` : '')
        );
        return r.counts.error ? 2 : 0;
      }
      case 'import-status': {
        const rootId = values['root-id'] ?? 'slides';
        const envFile = path.resolve(expandHome(values['tedography-env'] ?? '~/src/tedography/apps/api/.env'));
        process.stderr.write(`Reading Tedography's database (read-only)…\n`);
        const t = await readTedographyAssets({ envFile, database: values['tedography-db'] });
        const r = importStatus(db, { rootId, database: t.database, assets: t.assets });
        const files = writeStatusReport(r, config.reportsDir);
        process.stdout.write(`${statusSummary(r)}\nReport: ${files.text}\nCSV:    ${files.csv}\n`);
        return 0;
      }
    }
  } catch (error) {
    if (error instanceof DisplayError || error instanceof StageError || error instanceof StatusError) {
      process.stderr.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  }
  return 1;
}
