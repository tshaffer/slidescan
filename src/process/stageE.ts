import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { Db } from '../db.js';
import { allRows } from '../db.js';
import { sha256File } from '../examine.js';
import { toCsv } from '../reports.js';
import type { SourceVerification } from '../final/verifySource.js';
import { PROCESSOR_VERSION } from './render.js';
import { outputRelativePath, resolveAll, type Resolved } from './renderRun.js';
import { assertOutsideSource } from './safety.js';
import { allSettings, DEFAULT_SETTINGS, type ProcessStatus } from './settings.js';

/**
 * Phase 3, stage E: checks on the full render, the Tedography manifest, and the Phase 3
 * final report. Everything here reads the source read-only (streaming SHA-256 only) and
 * writes to the processed folder (the manifest) or the reports folder.
 */

// ---------------------------------------------------------------- output check (QC)

/** Smallest long edge Tedography accepts for a supplied display (MIN_SUPPLIED_DISPLAY_LONG_EDGE). */
export const MIN_LONG_EDGE = 1000;

export interface OutputCheck {
  captureId: string;
  batch: string;
  stem: string;
  status: ProcessStatus;
  outputPath: string | null;
  width: number | null;
  height: number | null;
  bytes: number | null;
  sha256: string | null;
  problems: string[];
}

export interface QcResult {
  generatedAt: string;
  slides: number;
  ok: number;
  checks: OutputCheck[];
  /** Files in the processed folder that no kept slide's output accounts for. */
  strayFiles: string[];
  /** processed_outputs rows for captures that are not kept slides any more. */
  staleRows: string[];
  bytes: number;
  seconds: number;
}

interface OutputRow {
  capture_id: string;
  settings_hash: string;
  output_path: string;
  output_sha256: string;
  bytes: number;
  width: number;
  height: number;
  processor_version: number;
}

async function checkOne(processedDir: string, x: Resolved, status: ProcessStatus, o: OutputRow | undefined, minLongEdge: number): Promise<OutputCheck> {
  const c: OutputCheck = {
    captureId: x.row.capture_id,
    batch: x.row.batch,
    stem: x.row.stem,
    status,
    outputPath: o?.output_path ?? null,
    width: o?.width ?? null,
    height: o?.height ?? null,
    bytes: o?.bytes ?? null,
    sha256: o?.output_sha256 ?? null,
    problems: []
  };
  const p = c.problems;
  if (status === 'unreviewed') p.push('not approved');
  if (!o) {
    p.push('no output rendered');
    return c;
  }
  if (o.settings_hash !== x.hash) p.push('output is older than the current settings');
  if (o.processor_version !== PROCESSOR_VERSION) p.push(`rendered by processor v${o.processor_version}, current v${PROCESSOR_VERSION}`);
  if (o.output_path !== outputRelativePath(x.row)) p.push(`recorded at ${o.output_path}, expected ${outputRelativePath(x.row)}`);
  const file = path.join(processedDir, o.output_path);
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    p.push('output file missing');
    return c;
  }
  if (size !== o.bytes) p.push(`size ${size} differs from the recorded ${o.bytes}`);
  const buf = fs.readFileSync(file);
  if (createHash('sha256').update(buf).digest('hex') !== o.output_sha256) p.push('content differs from the recorded SHA-256');
  try {
    const meta = await sharp(buf, { failOn: 'truncated' }).metadata();
    if (meta.format !== 'jpeg') p.push(`not a JPEG (${meta.format})`);
    if (meta.width !== o.width || meta.height !== o.height) p.push(`is ${meta.width}×${meta.height}, recorded ${o.width}×${o.height}`);
    if ((meta.orientation ?? 1) !== 1) p.push(`EXIF orientation ${meta.orientation} (pixels should be upright, tag 1)`);
    if (!meta.icc) p.push('no ICC profile');
    if (Math.max(meta.width ?? 0, meta.height ?? 0) < minLongEdge) p.push(`long edge under ${minLongEdge} px`);
    const xmp = meta.xmp?.toString('utf8') ?? '';
    if (!xmp.includes(`slidescan:captureId="${x.row.capture_id}"`)) p.push('XMP capture ID missing or wrong');
    if (!xmp.includes(`slidescan:settingsHash="${o.settings_hash}"`)) p.push('XMP settings hash missing or wrong');
    await sharp(buf, { failOn: 'truncated' }).raw().toBuffer(); // decode every pixel
  } catch (error) {
    p.push(`does not decode: ${error instanceof Error ? error.message : String(error)}`);
  }
  return c;
}

function listFiles(dir: string, rel = ''): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? path.join(rel, e.name) : e.name;
    if (e.isDirectory()) out.push(...listFiles(path.join(dir, e.name), r));
    else out.push(r);
  }
  return out;
}

export async function checkOutputs(
  db: Db,
  options: { processedDir: string; concurrency?: number; minLongEdge?: number; onProgress?: (done: number, total: number) => void }
): Promise<QcResult> {
  const started = Date.now();
  const all = resolveAll(db);
  const settings = allSettings(db);
  const outputs = new Map(
    allRows<OutputRow>(db, 'SELECT capture_id, settings_hash, output_path, output_sha256, bytes, width, height, processor_version FROM processed_outputs').map((r) => [r.capture_id, r])
  );
  const checks: OutputCheck[] = new Array(all.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < all.length) {
      const i = next++;
      const x = all[i]!;
      checks[i] = await checkOne(options.processedDir, x, (settings.get(x.row.capture_id) ?? DEFAULT_SETTINGS).status, outputs.get(x.row.capture_id), options.minLongEdge ?? MIN_LONG_EDGE);
      options.onProgress?.(++done, all.length);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 3) }, worker));

  const kept = new Set(all.map((x) => x.row.capture_id));
  const expected = new Set(checks.map((c) => c.outputPath).filter((p): p is string => p !== null));
  const strayFiles = listFiles(options.processedDir).filter((f) => !expected.has(f) && f !== MANIFEST_NAME && path.basename(f) !== '.DS_Store');
  const staleRows = [...outputs.keys()].filter((id) => !kept.has(id));
  return {
    generatedAt: new Date().toISOString(),
    slides: checks.length,
    ok: checks.filter((c) => !c.problems.length).length,
    checks,
    strayFiles,
    staleRows,
    bytes: checks.reduce((s, c) => s + (c.bytes ?? 0), 0),
    seconds: (Date.now() - started) / 1000
  };
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function qcSummary(q: QcResult): string {
  const bad = q.checks.filter((c) => c.problems.length);
  return (
    `Outputs: ${q.ok} of ${q.slides} kept slides pass every check (${(q.bytes / 1e9).toFixed(1)} GB); ${bad.length} with problems; ` +
    `${q.strayFiles.length} stray file(s) in the processed folder; ${q.staleRows.length} output record(s) for slides no longer kept.`
  );
}

export function writeQcReport(q: QcResult, reportsDir: string, sheetHtml: string | null): { dir: string; html: string } {
  const dir = path.join(reportsDir, 'process', 'qc');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'qc.json'), JSON.stringify(q, null, 2));
  fs.writeFileSync(
    path.join(dir, 'outputs.csv'),
    toCsv(
      ['batch', 'stem', 'capture_id', 'status', 'output_path', 'width', 'height', 'bytes', 'output_sha256', 'problems'],
      q.checks.map((c) => [c.batch, c.stem, c.captureId, c.status, c.outputPath ?? '', c.width ?? '', c.height ?? '', c.bytes ?? '', c.sha256 ?? '', c.problems.join('; ')])
    )
  );
  const byBatch = new Map<string, { slides: number; ok: number; bytes: number; minEdge: number; maxEdge: number }>();
  for (const c of q.checks) {
    const b = byBatch.get(c.batch) ?? { slides: 0, ok: 0, bytes: 0, minEdge: Infinity, maxEdge: 0 };
    b.slides++;
    if (!c.problems.length) b.ok++;
    b.bytes += c.bytes ?? 0;
    if (c.width && c.height) {
      b.minEdge = Math.min(b.minEdge, Math.max(c.width, c.height));
      b.maxEdge = Math.max(b.maxEdge, Math.max(c.width, c.height));
    }
    byBatch.set(c.batch, b);
  }
  const bad = q.checks.filter((c) => c.problems.length);
  const rows = [...byBatch]
    .sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))
    .map(([batch, b]) => `<tr><td>${esc(batch)}</td><td>${b.slides}</td><td>${b.ok}</td><td>${(b.bytes / 1e9).toFixed(2)} GB</td><td>${b.minEdge === Infinity ? '' : `${b.minEdge}–${b.maxEdge} px`}</td></tr>`)
    .join('');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>SlideScan — Phase 3 output check</title>
<style>body{font:14px -apple-system,system-ui,sans-serif;margin:24px;color:#222;max-width:1100px}table{border-collapse:collapse;margin:8px 0 24px}td,th{border:1px solid #ddd;padding:3px 8px;text-align:left}th{background:#f4f4f4}.ok{color:#2e7d32}.no{color:#b00020}</style></head><body>
<h1>Phase 3 — output check</h1>
<p>${esc(q.generatedAt.slice(0, 16).replace('T', ' '))} UTC, ${(q.seconds / 60).toFixed(1)} minutes. Every output was re-read, re-hashed and fully decoded. Checked per slide: approved; rendered from the current settings by processor v${PROCESSOR_VERSION}; file present at the recorded size and SHA-256; a complete JPEG at the recorded size; EXIF orientation 1; sRGB profile embedded; at least ${MIN_LONG_EDGE} px on the long side; XMP capture ID and settings hash.</p>
<p class="${bad.length || q.strayFiles.length || q.staleRows.length ? 'no' : 'ok'}"><b>${esc(qcSummary(q))}</b></p>
${sheetHtml ? `<p>Comparison sheet of 100 slides, original beside output: <a href="${esc(path.relative(dir, sheetHtml))}">${esc(path.basename(sheetHtml))}</a></p>` : ''}
<h2>By batch</h2><table><tr><th>Batch</th><th>Slides</th><th>Pass</th><th>Size</th><th>Long edge</th></tr>${rows}</table>
<h2>Problems (${bad.length})</h2>${bad.length ? `<table><tr><th>Slide</th><th>Problems</th></tr>${bad.map((c) => `<tr><td>${esc(c.batch)} / ${esc(c.stem)}</td><td>${esc(c.problems.join('; '))}</td></tr>`).join('')}</table>` : '<p>None.</p>'}
<h2>Stray files in the processed folder (${q.strayFiles.length})</h2>${q.strayFiles.length ? `<ul>${q.strayFiles.slice(0, 200).map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : '<p>None.</p>'}
<h2>Output records for slides no longer kept (${q.staleRows.length})</h2>${q.staleRows.length ? `<ul>${q.staleRows.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : '<p>None.</p>'}
</body></html>`;
  const file = path.join(dir, 'qc.html');
  fs.writeFileSync(file, html);
  return { dir, html: file };
}

// ---------------------------------------------------------------- Tedography manifest

/** Written at the top of the processed folder, so display paths are `<batch>/<stem>.jpg`. */
export const MANIFEST_NAME = 'tedography-manifest.json';
export const MANIFEST_KIND = 'tedography-supplied-display-manifest';
export const MANIFEST_VERSION = 1;

export interface ManifestEntry {
  originalRelativePath: string;
  originalSha256: string;
  displayPath: string;
  displaySha256: string;
  externalId: string;
  historicalDate: null;
}

export interface ManifestResult {
  generatedAt: string;
  file: string;
  storageRootId: string;
  entries: ManifestEntry[];
  left: Array<{ batch: string; stem: string; captureId: string; why: string }>;
  arwBytes: number;
  displayBytes: number;
  seconds: number;
}

interface ArwRow {
  capture_id: string;
  relative_path: string;
  content_hash: string | null;
  presence: string;
}

/**
 * Builds the manifest from the output check: every approved slide whose output passed.
 * Both files are re-hashed now, read-only, and must match what the inventory and the
 * render recorded. Slides that fail are left out and listed, never written with a guess.
 */
export async function writeManifest(
  db: Db,
  qc: QcResult,
  options: { sourceRoot: string; processedDir: string; storageRootId: string; concurrency?: number; onProgress?: (done: number, total: number) => void }
): Promise<ManifestResult> {
  const started = Date.now();
  const file = path.join(options.processedDir, MANIFEST_NAME);
  assertOutsideSource(options.sourceRoot, file);
  const arws = new Map(
    allRows<ArwRow>(
      db,
      `SELECT c.capture_id, f.relative_path, f.content_hash, f.presence FROM captures c JOIN files f ON f.file_id = c.raw_file_id`
    ).map((r) => [r.capture_id, r])
  );
  const left: ManifestResult['left'] = [];
  const candidates: Array<{ c: OutputCheck; arw: ArwRow }> = [];
  for (const c of qc.checks) {
    const why = (w: string) => left.push({ batch: c.batch, stem: c.stem, captureId: c.captureId, why: w });
    const arw = arws.get(c.captureId);
    if (c.status !== 'approved') why(c.status === 'exception' ? 'marked as an exception' : 'not approved');
    else if (c.problems.length) why(`output check: ${c.problems.join('; ')}`);
    else if (!arw) why('no ARW paired with this capture');
    else if (arw.presence !== 'present' || !arw.content_hash) why('ARW not present in the inventory');
    else if (!/\.arw$/i.test(arw.relative_path)) why(`original is not an ARW: ${arw.relative_path}`);
    else candidates.push({ c, arw });
  }

  const entries: Array<ManifestEntry | null> = new Array(candidates.length).fill(null);
  let arwBytes = 0;
  let displayBytes = 0;
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < candidates.length) {
      const i = next++;
      const { c, arw } = candidates[i]!;
      const why = (w: string) => left.push({ batch: c.batch, stem: c.stem, captureId: c.captureId, why: w });
      try {
        const original = path.join(options.sourceRoot, arw.relative_path);
        const display = path.join(options.processedDir, c.outputPath!);
        const [arwSha, displaySha] = await Promise.all([sha256File(original), sha256File(display)]);
        arwBytes += fs.statSync(original).size;
        displayBytes += fs.statSync(display).size;
        if (arwSha !== arw.content_hash) why('ARW content differs from the inventory');
        else if (displaySha !== c.sha256) why('processed JPEG differs from the render record');
        else
          entries[i] = {
            originalRelativePath: arw.relative_path.split(path.sep).join('/'),
            originalSha256: arwSha,
            displayPath: c.outputPath!.split(path.sep).join('/'),
            displaySha256: displaySha,
            externalId: c.captureId,
            historicalDate: null
          };
      } catch (error) {
        why(`could not be read: ${error instanceof Error ? error.message : String(error)}`);
      }
      options.onProgress?.(++done, candidates.length);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 3) }, worker));

  const written = entries.filter((e): e is ManifestEntry => e !== null);
  const manifest = {
    kind: MANIFEST_KIND,
    manifestVersion: MANIFEST_VERSION,
    generatedBy: 'slidescan',
    generatedAt: new Date().toISOString(),
    processorVersion: PROCESSOR_VERSION,
    storageRootId: options.storageRootId,
    cameraRole: 'scanner',
    entries: written
  };
  const temp = path.join(options.processedDir, `.${MANIFEST_NAME}.${process.pid}.tmp`);
  fs.writeFileSync(temp, `${JSON.stringify(manifest, null, 2)}\n`);
  fs.renameSync(temp, file);
  left.sort((a, b) => a.batch.localeCompare(b.batch) || a.stem.localeCompare(b.stem));
  return { generatedAt: manifest.generatedAt, file, storageRootId: options.storageRootId, entries: written, left, arwBytes, displayBytes, seconds: (Date.now() - started) / 1000 };
}

export function manifestSummary(m: ManifestResult): string {
  return (
    `Manifest: ${m.entries.length} entries (storage root "${m.storageRootId}"), ${m.left.length} slide(s) left out; ` +
    `${(m.arwBytes / 1e9).toFixed(1)} GB of ARWs and ${(m.displayBytes / 1e9).toFixed(1)} GB of JPEGs re-hashed in ${(m.seconds / 60).toFixed(1)} min.`
  );
}

export function writeManifestCheck(m: ManifestResult, reportsDir: string): string {
  const dir = path.join(reportsDir, 'process', 'manifest');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'left-out.csv'), toCsv(['batch', 'stem', 'capture_id', 'why'], m.left.map((l) => [l.batch, l.stem, l.captureId, l.why])));
  const file = path.join(dir, 'manifest-summary.json');
  fs.writeFileSync(file, JSON.stringify({ ...m, entries: m.entries.length }, null, 2));
  return file;
}

// ---------------------------------------------------------------- Phase 3 final report

export interface Phase3Report {
  generatedAt: string;
  readyForImport: boolean;
  qc: string;
  manifest: string;
  html: string;
}

export function writePhase3Report(
  reportsDir: string,
  parts: {
    verification: SourceVerification;
    qc: QcResult;
    manifest: ManifestResult;
    exceptions: { total: number; approved: number; exception: number; rescan: number; restoration: number; raw: number };
    sheetHtml: string | null;
    /** Source paths of every capture's ARW and JPEG: a change to any other file (a spreadsheet) is listed, not counted against the scans. */
    captureFiles: Set<string>;
    /** Folders left out of the check at your request (e.g. a batch not yet inventoried). */
    excluded: string[];
  }
): Phase3Report {
  const { verification: v, qc, manifest: m, exceptions: e } = parts;
  const otherChanged = v.changed.filter((c) => !parts.captureFiles.has(c.path));
  const scanChanged = v.changed.filter((c) => parts.captureFiles.has(c.path));
  const sourceOk = v.hashed && !v.missing.length && !scanChanged.length && !v.unexpected.length && !v.unreadable.length && !v.featureMismatches.length;
  const qcOk = qc.ok === qc.slides && !qc.strayFiles.length && !qc.staleRows.length;
  const manifestOk = m.entries.length === e.approved && !m.left.length;
  const ready = sourceOk && qcOk && manifestOk;
  const dir = path.join(reportsDir, 'final');
  fs.mkdirSync(dir, { recursive: true });
  const rel = (f: string) => esc(path.relative(dir, f));
  const yes = (b: boolean) => `<span class="${b ? 'ok' : 'no'}">${b ? 'yes' : 'no'}</span>`;
  const list = (items: string[]) => (items.length ? `<ul>${items.slice(0, 50).map((i) => `<li>${esc(i)}</li>`).join('')}${items.length > 50 ? `<li>… ${items.length - 50} more in phase3-report.json</li>` : ''}</ul>` : '');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>SlideScan — Phase 3 final report</title>
<style>body{font:14px -apple-system,system-ui,sans-serif;margin:24px;color:#222;max-width:1000px}table{border-collapse:collapse;margin:8px 0 20px}td,th{border:1px solid #ddd;padding:4px 10px;text-align:left}th{background:#f4f4f4}.ok{color:#2e7d32;font-weight:600}.no{color:#b00020;font-weight:600}</style></head><body>
<h1>Phase 3 — final report</h1>
<p>${esc(new Date().toISOString().slice(0, 16).replace('T', ' '))} UTC.</p>
<p class="${ready ? 'ok' : 'no'}">${ready ? 'Ready for the Tedography import.' : 'Not ready for the Tedography import: see below.'}</p>
<table>
<tr><th>Check</th><th>Result</th><th>Details</th></tr>
<tr><td>Source scans unchanged</td><td>${yes(sourceOk)}</td><td>${v.filesFound} files, ${v.filesHashed} re-hashed (${(v.bytesHashed / 1e9).toFixed(1)} GB) against the Phase 1 inventory: missing ${v.missing.length}, slide files changed ${scanChanged.length}, other files changed ${otherChanged.length}, not in the inventory ${v.unexpected.length}, unreadable ${v.unreadable.length}, review-image hash mismatches ${v.featureMismatches.length}, folders changed ${v.foldersChanged.length}.${parts.excluded.length ? ` Left out of the check: ${esc(parts.excluded.join(', '))}.` : ''}</td></tr>
<tr><td>Every kept slide decided</td><td>${yes(e.approved + e.exception === e.total)}</td><td>${e.total} kept slides: ${e.approved} approved, ${e.exception} exceptions.</td></tr>
<tr><td>Every output checked</td><td>${yes(qcOk)}</td><td>${esc(qcSummary(qc))} <a href="${rel(path.join(reportsDir, 'process', 'qc', 'qc.html'))}">Output check</a>${parts.sheetHtml ? ` · <a href="${rel(parts.sheetHtml)}">comparison sheet</a>` : ''}</td></tr>
<tr><td>Manifest written</td><td>${yes(manifestOk)}</td><td>${esc(manifestSummary(m))} <code>${esc(m.file)}</code></td></tr>
</table>
<h2>Lists for later</h2>
<ul><li>Rescan candidates (may be cut off during scanning, all kept as captured): ${e.rescan}</li>
<li>Restoration candidates: ${e.restoration}</li>
<li>RAW candidates (≥ 10% clipped bright; the RAW developer is not built): ${e.raw}</li></ul>
<p><a href="${rel(path.join(reportsDir, 'process', 'exceptions', 'exceptions.html'))}">Exceptions and lists</a></p>
<h2>Source verification details</h2>
${list(v.missing.map((x) => `missing: ${x}`))}${list(scanChanged.map((c) => `slide file changed: ${c.path} (${c.what})`))}${otherChanged.length ? `<p>Other files changed (not slide scans; not counted against the source):</p>${list(otherChanged.map((c) => `${c.path} (${c.what})`))}` : ''}${list(v.unexpected.map((x) => `not in the inventory: ${x}`))}
${list(v.unreadable.map((u) => `unreadable: ${u.path} (${u.message})`))}${list(v.featureMismatches.map((x) => `review image hash mismatch: ${x}`))}${list(v.foldersChanged.map((f) => `folder changed: ${f.path} (${f.modified})`))}
${v.hiddenChanged.length ? `<p>Hidden macOS files changed (metadata, not image content): ${v.hiddenChanged.length}</p>${list(v.hiddenChanged.map((h) => `${h.path} (${h.modified})`))}` : ''}
${m.left.length ? `<h2>Left out of the manifest (${m.left.length})</h2>${list(m.left.map((l) => `${l.batch} / ${l.stem}: ${l.why}`))}` : ''}
<h2>For the import</h2>
<ul><li>The manifest's originals are relative to the <b>Slides/Scans</b> folder; Tedography needs a storage root with the id <code>${esc(m.storageRootId)}</code> pointing there.</li>
<li>Tedography copies each processed JPEG into <code>&lt;ARW folder&gt;/.tedography-display/</code> inside the scan folders, by design. Run this report before the import; afterwards those folders are expected.</li>
<li>No dates are written: every entry's historical date is empty, and the scanner's clock date stays evidence only.</li></ul>
</body></html>`;
  const file = path.join(dir, 'phase3-report.html');
  fs.writeFileSync(file, html);
  fs.writeFileSync(
    path.join(dir, 'phase3-report.json'),
    JSON.stringify({ generatedAt: new Date().toISOString(), readyForImport: ready, sourceOk, qcOk, manifestOk, verification: v, exceptions: e, qc: qcSummary(qc), manifest: { ...m, entries: m.entries.length } }, null, 2)
  );
  return { generatedAt: new Date().toISOString(), readyForImport: ready, qc: qcSummary(qc), manifest: manifestSummary(m), html: file };
}
