import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import type { CaptureRow, Db, FileRow, IssueRow, RunRow } from './db.js';
import { allRows, oneRow, openDb } from './db.js';
import { formatBytes, renderSummaryText, writeReports } from './reports.js';
import { runScan, type ScanProgress } from './scan.js';
import { computeSummary, latestFinishedRun } from './summary.js';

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
      help: { type: 'boolean', short: 'h' }
    }
  });
  const [command, argument] = positionals;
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
