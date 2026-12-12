import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { Db } from '../db.js';
import { oneRow } from '../db.js';
import { cullItems } from '../cull/cull.js';
import { MIN_LONG_EDGE } from '../process/stageE.js';
import {
  absolutePathOf,
  compareWithRender,
  DisplayError,
  findSlide,
  getRegistration,
  registerHandEdit,
  type DisplayFolders,
  type Registration,
  type RenderComparison,
  type Slide
} from './displays.js';
import { groupOf, stageImport, timestamp, type ImportGroup, type StagedSlide } from './stage.js';

/**
 * `display-update`: one step from a finished hand edit to a one-slide import manifest, for
 * a person or for Tedography. It suggests the JPEG (never picks it), runs every check and
 * reports each one, carries the slide's recorded working files forward and lists newly
 * found ones, then (unless --check) backs up the database, registers the JPEG (replacing
 * the previous display) and stages just this slide. Nothing is written until every check
 * passes. Re-running with the same file is safe: the registration is unchanged and the
 * slide is staged again (the retry after a failed import).
 */

export type CheckName = 'decode' | 'size' | 'orientation' | 'color' | 'render';

export interface Check {
  name: CheckName;
  ok: boolean;
  detail: string;
  /** Only the render comparison can be overridden, with --allow-mismatch and a note. */
  overridden?: boolean;
}

export interface JpegCandidate {
  path: string;
  modified: string;
}

export interface PendingFile {
  path: string;
  kind: 'jpeg' | 'work';
  modified: string;
}

/**
 * The slide's JPEGs and working files modified after `since` (all of them when since is
 * null), newest first, leaving out the registered display file itself.
 */
export function pendingFiles(folders: DisplayFolders, slide: Slide, since: string | null, display: string | null): PendingFile[] {
  const after = since ? Date.parse(since) : -Infinity;
  const files: Array<PendingFile & { ms: number }> = [];
  for (const c of jpegCandidates(folders, slide)) files.push({ path: c.path, kind: 'jpeg', modified: c.modified, ms: Date.parse(c.modified) });
  for (const w of findWorkingFiles(folders, slide)) {
    const ms = Math.floor(fs.statSync(w).mtimeMs); // whole ms, as recorded in ISO times
    files.push({ path: w, kind: 'work', modified: new Date(ms).toISOString(), ms });
  }
  return files
    .filter((f) => f.ms > after && f.path !== display)
    .sort((a, b) => b.ms - a.ms)
    .map(({ path: p, kind, modified: m }) => ({ path: p, kind, modified: m }));
}

/** When the slide's files last counted as no edit: its registration, or a later dismissal. */
export function pendingSince(db: Db, captureId: string, registeredAt: string | null): string | null {
  const d = oneRow<{ through: string }>(db, 'SELECT through FROM pending_dismissals WHERE capture_id = ?', captureId);
  if (!d) return registeredAt;
  if (!registeredAt) return d.through;
  return Date.parse(d.through) > Date.parse(registeredAt) ? d.through : registeredAt;
}

export interface DismissPendingResult {
  slide: Slide;
  dismissed: PendingFile[];
  through: string | null;
  /** Still pending: changed after `through`. */
  pending: PendingFile[];
}

/**
 * "Edit in progress" dismissed: the slide's files changed up to `through` (default: the
 * newest now pending) are recorded as no edit. A file changed after that shows again.
 */
export function dismissPending(db: Db, folders: DisplayFolders, options: { slide: string; through?: string }): DismissPendingResult {
  const slide = findSlide(db, options.slide);
  const reg = getRegistration(db, slide.captureId);
  const display = reg ? absolutePathOf(reg, folders) : null;
  const before = pendingFiles(folders, slide, pendingSince(db, slide.captureId, reg?.registeredAt ?? null), display);
  if (options.through !== undefined && Number.isNaN(Date.parse(options.through))) throw new DisplayError(`--through: not a time: ${options.through}`);
  const limit = options.through ?? before[0]?.modified ?? null;
  const dismissed = limit ? before.filter((f) => Date.parse(f.modified) <= Date.parse(limit)) : [];
  if (dismissed.length) {
    const through = dismissed[0]!.modified;
    db.prepare(
      `INSERT INTO pending_dismissals (capture_id, through, dismissed_at) VALUES (?, ?, ?)
       ON CONFLICT(capture_id) DO UPDATE SET through = excluded.through, dismissed_at = excluded.dismissed_at`
    ).run(slide.captureId, through, new Date().toISOString());
  }
  const since = pendingSince(db, slide.captureId, reg?.registeredAt ?? null);
  return { slide, dismissed, through: dismissed[0]?.modified ?? null, pending: pendingFiles(folders, slide, since, display) };
}

/** Stages just this slide; a manifest-less or failed line is a problem for the caller to report. */
export async function stageSlide(
  db: Db,
  options: Pick<DisplayUpdateOptions, 'sourceRoot' | 'processedDir' | 'cleanedDir' | 'handEditsDir' | 'reportsDir' | 'rootId' | 'rootPath'>,
  slide: Slide,
  group: ImportGroup
): Promise<{ manifest: string | null; report: string; slide: StagedSlide | null; problem: string | null }> {
  const staged = await stageImport(db, {
    sourceRoot: options.sourceRoot,
    processedDir: options.processedDir,
    cleanedDir: options.cleanedDir,
    handEditsDir: options.handEditsDir,
    reportsDir: options.reportsDir,
    rootId: options.rootId,
    rootPath: options.rootPath,
    group,
    only: [slide.captureId],
    concurrency: 1
  });
  const line = staged.slides.find((s) => s.captureId === slide.captureId) ?? null;
  const failed = !staged.manifest || line?.action === 'error' || line?.action === 'missing';
  return { manifest: staged.manifest, report: staged.report, slide: line, problem: failed ? (line?.detail ?? 'no manifest written') : null };
}

export interface DisplayUpdateOptions extends DisplayFolders {
  sourceRoot: string;
  processedDir: string;
  reportsDir: string;
  dbPath: string;
  rootId: string;
  rootPath: string;
  slide: string;
  /** The JPEG to use. Required unless check is set: the suggestion is never used on its own. */
  file?: string;
  /** The SHA-256 the caller saw when it checked: refuses if the file changed since. */
  expectSha?: string;
  /** Working files to add, beyond those already recorded and those found. */
  work?: string[];
  /** Newly found working files to leave out. */
  skipWork?: string[];
  /** Recorded working files to drop from the record. */
  removeWork?: string[];
  note?: string | null;
  allowMismatch?: boolean;
  /** Check only: nothing is written. */
  check?: boolean;
  minLongEdge?: number;
}

export interface DisplayUpdateResult {
  slide: Slide;
  mode: 'check' | 'update';
  /** Every JPEG for the slide in its hand-edits folders, newest first; the first is the suggestion. */
  candidates: JpegCandidate[];
  suggested: string | null;
  file: { path: string; sha256: string; bytes: number; width: number; height: number; modified: string } | null;
  checks: Check[];
  comparison: RenderComparison | null;
  warnings: string[];
  work: {
    /** Already recorded with the current registration; kept unless removed. */
    recorded: Array<{ path: string; exists: boolean }>;
    /** Found in the slide's folders and not recorded yet. */
    found: string[];
    removed: string[];
    skipped: string[];
    /** What the registration will hold. */
    final: string[];
  };
  previous: Registration | null;
  /**
   * Edit in progress: the slide's JPEGs and working files changed after its current display
   * was registered (any at all when it still uses its render), newest first.
   */
  pending: PendingFile[];
  /** SlideScan's render of the slide, and the display a manifest would use now (the registered file, or the render). */
  renderPath: string;
  currentDisplay: { kind: 'render' | 'cleaned' | 'hand'; path: string; sha256: string };
  /** What registration does (or would do). */
  registration: 'new' | 'replace' | 'unchanged';
  note: string | null;
  group: ImportGroup | null;
  rootId: string;
  /** All checks pass (or the render check is overridden), and the slide can be staged. */
  ok: boolean;
  /** Why it can't go ahead, when ok is false. */
  problems: string[];
  backup: string | null;
  registered: Registration | null;
  stage: { manifest: string | null; report: string; slide: StagedSlide | null } | null;
}

const isJpeg = (f: string) => /\.jpe?g$/i.test(f);
const WORK_EXTENSIONS = /\.(psd|psb|tiff?|arw|xmp|dng)$/i;

/** Files directly in a folder (not hidden), or none if it doesn't exist. */
function filesIn(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && !e.name.startsWith('.'))
    .map((e) => path.join(dir, e.name));
}

/** Every file under a folder, skipping hidden folders and archive folders (named `_…`). */
function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!e.name.startsWith('_')) out.push(...filesUnder(p));
    } else if (e.isFile()) out.push(p);
  }
  return out;
}

const startsWithStem = (file: string, stem: string) => path.basename(file).toUpperCase().startsWith(stem.toUpperCase());
const modified = (file: string) => fs.statSync(file).mtime.toISOString();

/** The slide's JPEGs in `<handEdits>/<batch>/` and its `work/`, newest first. */
export function jpegCandidates(folders: DisplayFolders, slide: Slide): JpegCandidate[] {
  const batchDir = path.join(folders.handEditsDir, slide.batch);
  return [...filesIn(batchDir), ...filesIn(path.join(batchDir, 'work'))]
    .filter((f) => isJpeg(f) && startsWithStem(f, slide.stem))
    .map((f) => ({ path: f, mtime: fs.statSync(f).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path))
    .map((c) => ({ path: c.path, modified: new Date(c.mtime).toISOString() }));
}

/** PSDs, TIFFs, ARWs, sidecars and DNGs for the slide anywhere under `<handEdits>/<batch>/` (archive folders `_…` excepted). */
export function findWorkingFiles(folders: DisplayFolders, slide: Slide): string[] {
  return filesUnder(path.join(folders.handEditsDir, slide.batch))
    .filter((f) => WORK_EXTENSIONS.test(f) && startsWithStem(f, slide.stem))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

/** The ICC profile's description (v2 `desc` or v4 `mluc`), or null if there's no readable one. */
export function iccDescription(icc: Buffer | undefined): string | null {
  if (!icc || icc.length < 132) return null;
  const count = icc.readUInt32BE(128);
  for (let i = 0; i < count && 132 + i * 12 + 12 <= icc.length; i++) {
    const at = 132 + i * 12;
    if (icc.toString('latin1', at, at + 4) !== 'desc') continue;
    const offset = icc.readUInt32BE(at + 4);
    if (offset + 12 > icc.length) return null;
    const type = icc.toString('latin1', offset, offset + 4);
    if (type === 'desc') {
      const n = icc.readUInt32BE(offset + 8);
      return icc.toString('latin1', offset + 12, Math.min(icc.length, offset + 12 + n)).replace(/\0+$/, '');
    }
    if (type === 'mluc') {
      const recordSize = icc.readUInt32BE(offset + 12);
      if (icc.readUInt32BE(offset + 8) < 1 || recordSize < 12) return null;
      const len = icc.readUInt32BE(offset + 16 + 4);
      const start = offset + icc.readUInt32BE(offset + 16 + 8);
      const bytes = icc.subarray(start, Math.min(icc.length, start + len));
      let text = '';
      for (let j = 0; j + 1 < bytes.length; j += 2) text += String.fromCharCode(bytes.readUInt16BE(j));
      return text.replace(/\0+$/, '');
    }
    return null;
  }
  return null;
}

interface Inspected {
  checks: Check[];
  warnings: string[];
  image: { sha256: string; bytes: number; width: number; height: number } | null;
  buffer: Buffer | null;
}

/** display-register's checks, each reported instead of stopping at the first, plus the color profile. */
async function inspect(file: string, minLongEdge: number): Promise<Inspected> {
  const checks: Check[] = [];
  const warnings: string[] = [];
  let buffer: Buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch {
    return { checks: [{ name: 'decode', ok: false, detail: `${file}: not found` }], warnings, image: null, buffer: null };
  }
  let meta: Awaited<ReturnType<ReturnType<typeof sharp>['metadata']>>;
  try {
    meta = await sharp(buffer, { failOn: 'truncated' }).metadata();
    if (meta.format !== 'jpeg') throw new Error(`not a JPEG (${meta.format})`);
    await sharp(buffer, { failOn: 'truncated' }).raw().toBuffer();
  } catch (error) {
    return { checks: [{ name: 'decode', ok: false, detail: `doesn't decode: ${(error as Error).message}` }], warnings, image: null, buffer: null };
  }
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  checks.push({ name: 'decode', ok: true, detail: `JPEG, decodes completely` });
  const longEdge = Math.max(width, height);
  checks.push({ name: 'size', ok: longEdge >= minLongEdge, detail: `${width}×${height}${longEdge >= minLongEdge ? '' : `; the long side must be at least ${minLongEdge} px`}` });
  const orientation = meta.orientation ?? 1;
  checks.push({
    name: 'orientation',
    ok: orientation === 1,
    detail: orientation === 1 ? (meta.orientation ? 'EXIF orientation 1 (upright)' : 'no orientation tag (upright)') : `EXIF orientation ${orientation}; export it upright, without a rotation tag`
  });
  const profile = iccDescription(meta.icc);
  if (!meta.icc) {
    checks.push({ name: 'color', ok: true, detail: 'no color profile (taken as sRGB)' });
    warnings.push('The JPEG has no color profile; it will be shown as sRGB. Export with an sRGB profile to be sure.');
  } else {
    const srgb = profile !== null && /srgb/i.test(profile);
    checks.push({ name: 'color', ok: srgb, detail: srgb ? profile! : `color profile "${profile ?? 'unreadable'}"; export it again with Color Space sRGB` });
  }
  return { checks, warnings, image: { sha256: createHash('sha256').update(buffer).digest('hex'), bytes: buffer.length, width, height }, buffer };
}

export function backupDatabase(db: Db, reportsDir: string, slide: Slide, action = 'display-update'): string {
  const dir = path.join(reportsDir, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const safe = (s: string) => s.replace(/[^A-Za-z0-9_-]+/g, '-');
  let file = path.join(dir, `inventory-before-${action}-${safe(slide.batch)}-${safe(slide.stem)}-${timestamp()}.sqlite`);
  while (fs.existsSync(file)) file = file.replace(/\.sqlite$/, 'x.sqlite');
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  return file;
}

export async function displayUpdate(db: Db, options: DisplayUpdateOptions): Promise<DisplayUpdateResult> {
  const folders: DisplayFolders = { cleanedDir: options.cleanedDir, handEditsDir: options.handEditsDir };
  const slide = findSlide(db, options.slide);
  const mode = options.check ? 'check' : 'update';
  const minLongEdge = options.minLongEdge ?? MIN_LONG_EDGE;
  const problems: string[] = [];
  const warnings: string[] = [];

  const candidates = jpegCandidates(folders, slide);
  const suggested = candidates[0]?.path ?? null;
  const chosen = options.file ? path.resolve(options.file) : mode === 'check' ? suggested : null;
  if (!chosen) {
    problems.push(
      options.file || mode === 'check'
        ? `no JPEG starting with ${slide.stem} in ${path.join(options.handEditsDir, slide.batch)} or its work folder; export one there`
        : `name the JPEG to use${suggested ? ` (the newest is ${suggested})` : ''}; it's never chosen automatically. Use --check to see the suggestion and its checks`
    );
  }

  const renderRow = oneRow<{ output_path: string; output_sha256: string }>(db, 'SELECT output_path, output_sha256 FROM processed_outputs WHERE capture_id = ?', slide.captureId)!;
  const renderPath = path.join(options.processedDir, renderRow.output_path);
  const current = getRegistration(db, slide.captureId);
  const currentDisplay: DisplayUpdateResult['currentDisplay'] = current
    ? { kind: current.kind, path: absolutePathOf(current, folders), sha256: current.sha256 }
    : { kind: 'render', path: renderPath, sha256: renderRow.output_sha256 };

  // The image and its checks.
  let inspected: Inspected = { checks: [], warnings: [], image: null, buffer: null };
  let comparison: RenderComparison | null = null;
  if (chosen) {
    const handRoot = path.resolve(options.handEditsDir);
    const rel = path.relative(handRoot, chosen);
    if (rel.startsWith('..') || path.isAbsolute(rel) || rel === '') problems.push(`${chosen}: hand edits must be inside ${handRoot}, where they're kept permanently`);
    else if (!startsWithStem(chosen, slide.stem) || !(rel.startsWith(`${slide.batch}${path.sep}`))) {
      warnings.push(`${path.basename(chosen)} isn't in ${slide.batch}'s hand-edits folder or doesn't start with ${slide.stem}: make sure it's this slide.`);
    }
    inspected = await inspect(chosen, minLongEdge);
    warnings.push(...inspected.warnings);
    if (inspected.image && options.expectSha && inspected.image.sha256 !== options.expectSha) {
      problems.push(`${path.basename(chosen)} has changed since it was checked; check it again`);
    }
    if (inspected.buffer && inspected.image) {
      const render = oneRow<{ output_path: string }>(db, 'SELECT output_path FROM processed_outputs WHERE capture_id = ?', slide.captureId)!;
      comparison = await compareWithRender(path.join(options.processedDir, render.output_path), inspected.buffer, inspected.image.width, inspected.image.height);
      const matches = comparison.problems.length === 0;
      inspected.checks.push({
        name: 'render',
        ok: matches,
        detail: matches
          ? `matches SlideScan's render (${comparison.renderWidth}×${comparison.renderHeight}), similarity ${comparison.similarity.toFixed(2)}`
          : comparison.problems.join('; '),
        ...(matches ? {} : { overridden: options.allowMismatch === true })
      });
    }
  }
  const checks = inspected.checks;
  for (const c of checks) {
    if (c.ok || c.overridden) continue;
    problems.push(c.name === 'render' ? `${c.detail}. If the difference is deliberate, use --allow-mismatch with a --note saying why` : c.detail);
  }
  const overriding = checks.some((c) => c.overridden);
  if (options.allowMismatch && !checks.some((c) => c.name === 'render' && !c.ok)) warnings.push('--allow-mismatch was given, but the picture matches the render; nothing is overridden.');

  // Working files: recorded ones carried forward, newly found ones added.
  const previous = getRegistration(db, slide.captureId);
  const recordedList = previous?.kind === 'hand' ? previous.work : [];
  const removeSet = new Set((options.removeWork ?? []).map((w) => path.resolve(w)));
  for (const w of removeSet) if (!recordedList.includes(w)) problems.push(`--remove-work: not a recorded working file of ${slide.name}: ${w}`);
  const found = findWorkingFiles(folders, slide).filter((f) => !recordedList.includes(f));
  const explicit = (options.work ?? []).map((w) => path.resolve(w));
  for (const w of explicit) if (!fs.existsSync(w)) problems.push(`--work: not found: ${w}`);
  const skipSet = new Set((options.skipWork ?? []).map((w) => path.resolve(w)));
  for (const w of skipSet) if (!found.includes(w) && !explicit.includes(w)) problems.push(`--skip-work: not among the newly found working files: ${w}`);
  const final = [...new Set([...recordedList.filter((w) => !removeSet.has(w)), ...found.filter((w) => !skipSet.has(w)), ...explicit.filter((w) => !skipSet.has(w))])];
  const recorded = recordedList.map((w) => ({ path: w, exists: fs.existsSync(w) }));
  for (const r of recorded) if (!r.exists && !removeSet.has(r.path)) warnings.push(`A recorded working file is missing (kept in the record): ${r.path}`);

  // A sidecar SlideScan wrote that nobody has edited, next to a finished JPEG: Lightroom edits not saved to the file?
  for (const w of final.filter((f) => /\.xmp$/i.test(f) && fs.existsSync(f))) {
    const written = oneRow<{ xmp_sha256: string }>(db, 'SELECT xmp_sha256 FROM raw_edit_files WHERE xmp_path = ?', w);
    if (written && createHash('sha256').update(fs.readFileSync(w)).digest('hex') === written.xmp_sha256) {
      warnings.push(
        `${path.basename(w)} still holds only SlideScan's framing. If you edited this slide in Lightroom, save the edits into it (Metadata → Save Metadata to File, ⌘S) and check again. (Camera Raw saves into it by itself; for an edit from the render, ignore this.)`
      );
    }
  }

  // The note, and what registration will do.
  const sameFile = previous !== null && previous.kind === 'hand' && inspected.image !== null && previous.sha256 === inspected.image.sha256 && chosen !== null && previous.path === path.relative(options.handEditsDir, chosen);
  let note = options.note?.trim() ? options.note.trim() : null;
  if (overriding && !note) problems.push('--allow-mismatch needs a --note saying why this version differs from the render');
  if (!note && sameFile) note = previous!.note;
  if (!note && previous && !sameFile && chosen) {
    (mode === 'check' ? warnings : problems).push(
      `give a --note saying what this version changed (it replaces ${previous.path}${previous.note ? `, whose note was: "${previous.note}"` : ''})`
    );
  }
  const registration: DisplayUpdateResult['registration'] = !previous
    ? 'new'
    : sameFile && note === previous.note && JSON.stringify(final) === JSON.stringify(previous.work)
      ? 'unchanged'
      : 'replace';

  // Where it will be staged.
  const item = cullItems(db).find((x) => x.captureId === slide.captureId);
  const group = item ? groupOf(item) : null;
  if (!group) problems.push(`${slide.name} is in no import group (${item?.status ?? 'not culled'}), so it can't be staged`);

  const result: DisplayUpdateResult = {
    slide,
    mode,
    candidates,
    suggested,
    file: chosen && inspected.image ? { path: chosen, ...inspected.image, modified: modified(chosen) } : null,
    checks,
    comparison,
    warnings,
    work: { recorded, found, removed: [...removeSet], skipped: [...skipSet], final },
    previous,
    pending: pendingFiles(folders, slide, pendingSince(db, slide.captureId, current?.registeredAt ?? null), current ? currentDisplay.path : null),
    renderPath,
    currentDisplay,
    registration,
    note,
    group,
    rootId: options.rootId,
    ok: problems.length === 0,
    problems,
    backup: null,
    registered: null,
    stage: null
  };
  if (mode === 'check' || !result.ok) return result;

  // Everything passed: back up, register, stage.
  result.backup = backupDatabase(db, options.reportsDir, slide);
  const r = await registerHandEdit(db, folders, {
    slide: slide.captureId,
    file: chosen!,
    processedDir: options.processedDir,
    work: final.filter((w) => !recordedList.includes(w)),
    removeWork: [...removeSet],
    note,
    replace: true,
    allowMismatch: overriding,
    minLongEdge
  });
  result.registered = r.registration;
  result.currentDisplay = { kind: 'hand', path: absolutePathOf(r.registration, folders), sha256: r.registration.sha256 };
  result.pending = pendingFiles(folders, slide, pendingSince(db, slide.captureId, r.registration.registeredAt), result.currentDisplay.path);
  const staged = await stageSlide(db, options, slide, group!);
  result.stage = { manifest: staged.manifest, report: staged.report, slide: staged.slide };
  if (staged.problem) {
    result.ok = false;
    result.problems.push(`registered, but not staged: ${staged.problem}. Fix that, then run display-update again with the same JPEG (the registration stays as is)`);
  }
  return result;
}

export function displayUpdateText(r: DisplayUpdateResult): string {
  const lines: string[] = [];
  lines.push(`${r.slide.name}${r.mode === 'check' ? ' — check only, nothing written' : ''}`);
  if (r.candidates.length) {
    lines.push(`\nJPEGs for this slide (newest first; the first is only a suggestion):`);
    for (const c of r.candidates) lines.push(`  ${c.path === r.file?.path ? '→ ' : '  '}${c.path}  (${c.modified})`);
  }
  if (r.file) lines.push(`\nUsing: ${r.file.path}\n  ${r.file.width}×${r.file.height}, ${r.file.bytes} bytes, SHA-256 ${r.file.sha256}, modified ${r.file.modified}`);
  if (r.checks.length) {
    lines.push('\nChecks:');
    for (const c of r.checks) lines.push(`  ${c.ok ? 'pass' : c.overridden ? 'OVERRIDDEN' : 'FAIL'}  ${c.name.padEnd(11)} ${c.detail}`);
  }
  lines.push('\nWorking files:');
  for (const w of r.work.recorded) lines.push(`  ${r.work.removed.includes(w.path) ? 'remove' : 'kept  '}  ${w.path}${w.exists ? '' : '  (MISSING)'}`);
  for (const w of r.work.found) lines.push(`  ${r.work.skipped.includes(w) ? 'skip  ' : 'add   '}  ${w}  (newly found)`);
  for (const w of r.work.final.filter((f) => !r.work.recorded.some((x) => x.path === f) && !r.work.found.includes(f))) lines.push(`  add     ${w}`);
  if (!r.work.final.length) lines.push('  none');
  const same = r.previous && r.file && r.previous.sha256 === r.file.sha256;
  lines.push(
    `\nRegistration: ${r.registration === 'new' ? 'new' : r.registration === 'unchanged' ? 'unchanged (already this file, working files and note)' : same ? 'same JPEG; working files or note updated' : `replaces ${r.previous!.kind} ${r.previous!.path}`}`
  );
  lines.push(`Note: ${r.note ?? '(none)'}`);
  lines.push(`Staging: group ${r.group ?? '—'} into root "${r.rootId}", this slide only`);
  if (r.mode === 'check' && r.pending.length) {
    lines.push(`\nEdit in progress (changed since the current display was registered):`);
    for (const f of r.pending) lines.push(`  ${f.path}  (${f.modified})`);
  }
  if (r.warnings.length) lines.push(`\nWarnings:\n${r.warnings.map((w) => `  - ${w}`).join('\n')}`);
  if (r.problems.length) lines.push(`\n${r.registered ? 'Not finished' : 'Not done'}:\n${r.problems.map((p) => `  - ${p}`).join('\n')}`);
  if (r.backup) lines.push(`\nDatabase backup: ${r.backup}`);
  if (r.registered) lines.push(`Registered: ${r.registered.path} (SHA-256 ${r.registered.sha256.slice(0, 12)}…)`);
  if (r.stage) {
    lines.push(`Staged: ${r.stage.slide ? `${r.stage.slide.action}${r.stage.slide.detail ? ` — ${r.stage.slide.detail}` : ''}` : 'no line'}`);
    lines.push(`Report:   ${r.stage.report}`);
    if (r.stage.manifest) lines.push(`Manifest: ${r.stage.manifest}`);
  }
  if (r.mode === 'check' && r.ok) lines.push(`\nAll checks pass. To do it: display-update ${r.slide.name} "${r.file?.path}" --expect-sha ${r.file?.sha256}${r.note && r.note !== r.previous?.note ? ' --note "…"' : ''}`);
  if (r.mode === 'update' && r.ok) lines.push(`\nNext: in Tedography, Import → Import from SlideScan Manifest…, choose the manifest above, Check, tick Replace changed displays, Check again, confirm the one row, Import.`);
  return `${lines.join('\n')}\n`;
}
