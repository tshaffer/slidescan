import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { Db } from '../db.js';
import { allRows, oneRow, transaction } from '../db.js';
import { isInside } from '../features/sourceFiles.js';
import { CLEANUP_VERSION, type CleanupEntry } from '../cleanup/cleanupRun.js';
import { cullItems } from '../cull/cull.js';
import { MIN_LONG_EDGE } from '../process/stageE.js';

/**
 * Phase 4, component 1: registered display images. An accepted automatic cleanup (in the
 * cleaned folder) or a hand restoration (in the hand-edits folder) takes the place of a
 * slide's render in every later import manifest, so a rebuild can never put the old render
 * back. Every register and unregister is logged. Nothing here writes, moves or deletes an
 * image: it only reads them and records their SHA-256.
 */

export type DisplayKind = 'cleaned' | 'hand';

export interface Registration {
  captureId: string;
  kind: DisplayKind;
  path: string;
  sha256: string;
  bytes: number;
  width: number;
  height: number;
  note: string | null;
  work: string[];
  registeredAt: string;
}

export class DisplayError extends Error {}

export interface DisplayFolders {
  cleanedDir: string;
  handEditsDir: string;
}

interface RegRow {
  capture_id: string;
  kind: DisplayKind;
  path: string;
  sha256: string;
  bytes: number;
  width: number;
  height: number;
  note: string | null;
  work_json: string;
  registered_at: string;
}

const toReg = (r: RegRow): Registration => ({
  captureId: r.capture_id,
  kind: r.kind,
  path: r.path,
  sha256: r.sha256,
  bytes: r.bytes,
  width: r.width,
  height: r.height,
  note: r.note,
  work: JSON.parse(r.work_json) as string[],
  registeredAt: r.registered_at
});

export function registrations(db: Db): Map<string, Registration> {
  return new Map(allRows<RegRow>(db, 'SELECT * FROM display_replacements').map((r) => [r.capture_id, toReg(r)]));
}

export function getRegistration(db: Db, captureId: string): Registration | null {
  const r = oneRow<RegRow>(db, 'SELECT * FROM display_replacements WHERE capture_id = ?', captureId);
  return r ? toReg(r) : null;
}

export function folderOf(kind: DisplayKind, folders: DisplayFolders): string {
  return kind === 'cleaned' ? folders.cleanedDir : folders.handEditsDir;
}

export function absolutePathOf(reg: Pick<Registration, 'kind' | 'path'>, folders: DisplayFolders): string {
  return path.join(folderOf(reg.kind, folders), reg.path);
}

export interface Slide {
  captureId: string;
  batch: string;
  stem: string;
  name: string;
}

/**
 * Finds a Phase 3 slide (kept in Phase 2, rendered) by `<batch>/<stem>` or capture ID.
 * The stem is matched without case or extension (`T001/DSC02587`, `T001/dsc02587.jpg`).
 */
export function findSlide(db: Db, name: string): Slide {
  const trimmed = name.trim();
  let row: { capture_id: string; batch: string; stem: string } | undefined;
  if (trimmed.startsWith('cap_')) {
    row = oneRow(db, `SELECT c.capture_id, b.relative_path AS batch, c.stem_key AS stem FROM captures c JOIN batches b ON b.batch_id = c.batch_id WHERE c.capture_id = ?`, trimmed);
  } else {
    const slash = trimmed.lastIndexOf('/');
    if (slash < 0) throw new DisplayError(`"${name}": give the slide as <batch>/<stem>, e.g. T001/DSC02587`);
    const batch = trimmed.slice(0, slash);
    const stem = trimmed.slice(slash + 1).replace(/\.[A-Za-z0-9]+$/, '').toUpperCase();
    row = oneRow(db, `SELECT c.capture_id, b.relative_path AS batch, c.stem_key AS stem FROM captures c JOIN batches b ON b.batch_id = c.batch_id WHERE b.relative_path = ? AND c.stem_key = ?`, batch, stem);
  }
  if (!row) throw new DisplayError(`"${name}": no such capture`);
  const inPhase3 = oneRow(
    db,
    `SELECT 1 AS x FROM capture_decisions d JOIN processed_outputs o ON o.capture_id = d.capture_id WHERE d.capture_id = ? AND d.decision = 'keep'`,
    row.capture_id
  );
  if (!inPhase3) throw new DisplayError(`"${name}" is not a Phase 3 slide (kept in Phase 2 and rendered)`);
  return { captureId: row.capture_id, batch: row.batch, stem: row.stem, name: `${row.batch}/${row.stem}` };
}

export interface CheckedImage {
  sha256: string;
  bytes: number;
  width: number;
  height: number;
}

/** A JPEG that fully decodes, at least minLongEdge px long, EXIF orientation absent or 1. */
export async function checkDisplayImage(file: string, minLongEdge = MIN_LONG_EDGE): Promise<CheckedImage> {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(file);
  } catch {
    throw new DisplayError(`${file}: not found`);
  }
  let meta: Awaited<ReturnType<ReturnType<typeof sharp>["metadata"]>>;
  try {
    meta = await sharp(buf, { failOn: 'truncated' }).metadata();
  } catch (error) {
    throw new DisplayError(`${file}: not a readable image (${error instanceof Error ? error.message : String(error)})`);
  }
  if (meta.format !== 'jpeg') throw new DisplayError(`${file}: not a JPEG (${meta.format})`);
  try {
    await sharp(buf, { failOn: 'truncated' }).raw().toBuffer(); // decode every pixel
  } catch (error) {
    throw new DisplayError(`${file}: does not decode completely (${error instanceof Error ? error.message : String(error)})`);
  }
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (Math.max(width, height) < minLongEdge) throw new DisplayError(`${file}: ${width}×${height}; the long side must be at least ${minLongEdge} px`);
  if ((meta.orientation ?? 1) !== 1) {
    throw new DisplayError(`${file}: EXIF orientation ${meta.orientation}; save it upright with orientation 1 (or none), like SlideScan's renders`);
  }
  return { sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.length, width, height };
}

/** Below this, a hand edit doesn't look enough like its slide's render to register without --allow-mismatch. */
export const MIN_SIMILARITY = 0.85;
const COMPARE_WIDTH = 160;

export interface RenderComparison {
  renderWidth: number;
  renderHeight: number;
  /** Best correlation of the edit's grayscale with the render's, -1 to 1 (1 = same picture). */
  similarity: number;
  /** Why the edit doesn't look like it was made from the render; empty when it passes. */
  problems: string[];
}

async function grey(input: Buffer | string, width: number, height: number): Promise<Float64Array> {
  const raw = await sharp(input).resize(width, height, { fit: 'fill' }).greyscale().raw().toBuffer();
  return Float64Array.from(raw);
}

/** Highest correlation of `e` (ew×eh) with any same-sized window of `r` (rw×rh). */
function bestCorrelation(r: Float64Array, rw: number, rh: number, e: Float64Array, ew: number, eh: number): number {
  const n = ew * eh;
  let me = 0;
  for (const v of e) me += v;
  me /= n;
  let se = 0;
  const ec = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    ec[i] = e[i]! - me;
    se += ec[i]! * ec[i]!;
  }
  let best = -1;
  for (let oy = 0; oy + eh <= rh; oy++) {
    for (let ox = 0; ox + ew <= rw; ox++) {
      let mr = 0;
      for (let y = 0; y < eh; y++) for (let x = 0; x < ew; x++) mr += r[(oy + y) * rw + ox + x]!;
      mr /= n;
      let s = 0;
      let sr = 0;
      for (let y = 0; y < eh; y++) {
        for (let x = 0; x < ew; x++) {
          const a = r[(oy + y) * rw + ox + x]! - mr;
          s += a * ec[y * ew + x]!;
          sr += a * a;
        }
      }
      const c = sr > 0 && se > 0 ? s / Math.sqrt(sr * se) : 0;
      if (c > best) best = c;
    }
  }
  return best;
}

/**
 * Checks that a hand edit was made from the slide's render: no larger than the render in
 * either direction, and its picture matches the render, allowing a tighter crop (searched
 * at the render's scale) or a smaller export of the whole render. Catches an edit made from
 * the uncropped camera frame, one that's upside down or mirrored, and a different slide.
 * Tone and dust changes pass. A near-symmetric picture can still pass when flipped.
 */
export async function compareWithRender(renderFile: string, edit: Buffer, editWidth: number, editHeight: number): Promise<RenderComparison> {
  let meta: Awaited<ReturnType<ReturnType<typeof sharp>["metadata"]>>;
  try {
    meta = await sharp(renderFile).metadata();
  } catch {
    throw new DisplayError(`the slide's render is missing or unreadable (${renderFile}); run process-render first`);
  }
  const renderWidth = meta.width ?? 0;
  const renderHeight = meta.height ?? 0;
  const problems: string[] = [];
  if (editWidth > renderWidth || editHeight > renderHeight) {
    problems.push(`it's ${editWidth}×${editHeight}, larger than the render (${renderWidth}×${renderHeight}), so it wasn't made from the render`);
  }
  const rw = COMPARE_WIDTH;
  const rh = Math.max(1, Math.round((renderHeight * rw) / renderWidth));
  const r = await grey(renderFile, rw, rh);
  let similarity = -1;
  // At the render's scale (a crop of the render), and scaled to the render's width (a smaller export).
  for (const scale of new Set([rw / renderWidth, rw / editWidth])) {
    const ew = Math.round(editWidth * scale);
    const eh = Math.round(editHeight * scale);
    if (ew > rw || eh > rh || ew < 8 || eh < 8) continue;
    similarity = Math.max(similarity, bestCorrelation(r, rw, rh, await grey(edit, ew, eh), ew, eh));
  }
  if (similarity === -1) {
    // Larger than the render: compare the whole edit shrunk to fit, to report how far off it is.
    const ew = Math.min(rw, Math.round((editWidth * rh) / editHeight));
    const eh = Math.min(rh, Math.round((editHeight * rw) / editWidth));
    similarity = bestCorrelation(r, rw, rh, await grey(edit, ew, eh), ew, eh);
  }
  if (similarity < MIN_SIMILARITY) {
    problems.push(`its picture doesn't match the render (similarity ${similarity.toFixed(2)}, needs ${MIN_SIMILARITY}): upside down, mirrored, uncropped, or a different slide?`);
  }
  return { renderWidth, renderHeight, similarity, problems };
}

function realInside(file: string, folder: string): boolean {
  try {
    return isInside(fs.realpathSync(file), fs.realpathSync(folder));
  } catch {
    return false;
  }
}

function record(db: Db, captureId: string, next: Omit<Registration, 'captureId' | 'registeredAt'> | null, prev: Registration | null): void {
  const now = new Date().toISOString();
  transaction(db, () => {
    if (next) {
      db.prepare(
        `INSERT INTO display_replacements (capture_id, kind, path, sha256, bytes, width, height, note, work_json, registered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(capture_id) DO UPDATE SET kind = excluded.kind, path = excluded.path, sha256 = excluded.sha256, bytes = excluded.bytes,
           width = excluded.width, height = excluded.height, note = excluded.note, work_json = excluded.work_json, registered_at = excluded.registered_at`
      ).run(captureId, next.kind, next.path, next.sha256, next.bytes, next.width, next.height, next.note, JSON.stringify(next.work), now);
    } else {
      db.prepare('DELETE FROM display_replacements WHERE capture_id = ?').run(captureId);
    }
    db.prepare(
      `INSERT INTO display_events (capture_id, action, kind, path, sha256, note, work_json, prev_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      captureId,
      next ? 'register' : 'unregister',
      next?.kind ?? null,
      next?.path ?? null,
      next?.sha256 ?? null,
      next?.note ?? null,
      next ? JSON.stringify(next.work) : null,
      prev ? JSON.stringify(prev) : null,
      now
    );
  });
}

export interface RegisterResult {
  slide: Slide;
  registration: Registration;
  replaced: Registration | null;
  unchanged: boolean;
  /** How the edit compares with the slide's render. */
  comparison?: RenderComparison;
}

/**
 * Registers a hand edit (a JPEG inside the hand-edits folder) as a slide's display. It must
 * look like it was made from the slide's render (compareWithRender); allowMismatch registers
 * it anyway and records the override in the note, which goes into the log.
 *
 * Working files accumulate: when the slide already has a registered hand edit, its working
 * files are kept, and `work` adds to them. One leaves the record only when named in
 * `removeWork` (a revision must never silently lose its PSD or sidecar).
 */
export async function registerHandEdit(
  db: Db,
  folders: DisplayFolders,
  options: {
    slide: string;
    file: string;
    processedDir: string;
    work?: string[];
    /** Previously recorded working files to drop from the record. */
    removeWork?: string[];
    note?: string | null;
    replace?: boolean;
    allowMismatch?: boolean;
    minLongEdge?: number;
  }
): Promise<RegisterResult> {
  const slide = findSlide(db, options.slide);
  const file = path.resolve(options.file);
  if (!realInside(file, folders.handEditsDir) || path.resolve(file) === path.resolve(folders.handEditsDir)) {
    throw new DisplayError(`${file}: hand edits must be inside ${folders.handEditsDir}, where they're kept permanently`);
  }
  const image = await checkDisplayImage(file, options.minLongEdge);
  const added = (options.work ?? []).map((w) => path.resolve(w));
  for (const w of added) if (!fs.existsSync(w)) throw new DisplayError(`working file not found: ${w}`);
  const prev = getRegistration(db, slide.captureId);
  const recorded = prev?.kind === 'hand' ? prev.work : [];
  const removing = new Set((options.removeWork ?? []).map((w) => path.resolve(w)));
  for (const w of removing) if (!recorded.includes(w)) throw new DisplayError(`not a recorded working file of ${slide.name}: ${w}`);
  const work = [...new Set([...recorded.filter((w) => !removing.has(w)), ...added])];
  const render = oneRow<{ output_path: string }>(db, 'SELECT output_path FROM processed_outputs WHERE capture_id = ?', slide.captureId)!;
  const comparison = await compareWithRender(path.join(options.processedDir, render.output_path), fs.readFileSync(file), image.width, image.height);
  let note = options.note ?? null;
  if (comparison.problems.length > 0) {
    if (!options.allowMismatch) {
      throw new DisplayError(
        `${path.basename(file)} doesn't look like it was made from ${slide.name}'s render:\n` +
          comparison.problems.map((p) => `  - ${p}\n`).join('') +
          `Make the edit from the render (${render.output_path} in the processed folder), or, if the difference is deliberate, run again with --allow-mismatch.`
      );
    }
    const override = `[--allow-mismatch: ${image.width}×${image.height} vs render ${comparison.renderWidth}×${comparison.renderHeight}, similarity ${comparison.similarity.toFixed(2)}]`;
    note = note ? `${note} ${override}` : override;
  }
  const result = register(db, slide, { kind: 'hand', path: path.relative(folders.handEditsDir, file), ...image, note, work }, options.replace === true);
  return { ...result, comparison };
}

export function register(db: Db, slide: Slide, next: Omit<Registration, 'captureId' | 'registeredAt'>, replace: boolean): RegisterResult {
  const prev = getRegistration(db, slide.captureId);
  const same = prev && prev.kind === next.kind && prev.path === next.path && prev.sha256 === next.sha256;
  if (same && prev.note === next.note && JSON.stringify(prev.work) === JSON.stringify(next.work)) {
    return { slide, registration: prev, replaced: null, unchanged: true };
  }
  if (prev && !same && !replace) {
    throw new DisplayError(`${slide.name} already has a registered ${prev.kind} display (${prev.path}); use --replace to replace it (the old one stays in the log)`);
  }
  const other = oneRow<{ capture_id: string }>(db, 'SELECT capture_id FROM display_replacements WHERE kind = ? AND path = ? AND capture_id <> ?', next.kind, next.path, slide.captureId);
  if (other) throw new DisplayError(`${next.path} is already registered for another slide (${other.capture_id})`);
  record(db, slide.captureId, next, prev);
  return { slide, registration: getRegistration(db, slide.captureId)!, replaced: prev && !same ? prev : null, unchanged: false };
}

export function unregisterDisplay(db: Db, name: string): { slide: Slide; removed: Registration } {
  const slide = findSlide(db, name);
  const prev = getRegistration(db, slide.captureId);
  if (!prev) throw new DisplayError(`${slide.name} has no registered display; it already uses its render`);
  record(db, slide.captureId, null, prev);
  return { slide, removed: prev };
}

// ---------------------------------------------------------------- cleanup-accept

export interface AcceptResult {
  registered: string[];
  unchanged: string[];
  handFix: string[];
  /** Registered as cleaned, but the sheet now says something else: left as is, for a person to decide. */
  conflicts: string[];
  errors: string[];
}

/** Parses the cleanup sheet's Copy choices output: a `slide,choice` header, then `<batch>/<stem>,<choice>`. */
export function parseChoices(text: string): Array<{ slide: string; choice: string }> {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines[0]?.replace(/\s/g, '') !== 'slide,choice') throw new DisplayError('not a cleanup choices file: the first line must be "slide,choice"');
  return lines.slice(1).map((l) => {
    const comma = l.lastIndexOf(',');
    return comma < 0 ? { slide: l, choice: '' } : { slide: l.slice(0, comma).trim(), choice: l.slice(comma + 1).trim() };
  });
}

/**
 * `cleanup-accept`: every "Use cleaned" slide gets its cleaned JPEG registered as its display,
 * after checking it is the cleanup of the slide's current render, unchanged since. "Needs hand
 * fix" slides are listed. A slide registered with a hand edit is never replaced from here.
 */
export async function acceptCleanups(
  db: Db,
  folders: DisplayFolders,
  options: { choicesText: string; reportsDir: string; replace?: boolean; minLongEdge?: number }
): Promise<AcceptResult> {
  const choices = parseChoices(options.choicesText);
  const jsonPath = path.join(options.reportsDir, 'cleanup', 'cleanup.json');
  const saved = new Map<string, CleanupEntry>(
    fs.existsSync(jsonPath) ? (JSON.parse(fs.readFileSync(jsonPath, 'utf-8')) as CleanupEntry[]).map((e) => [e.captureId, e]) : []
  );
  const items = new Map(cullItems(db).map((x) => [x.captureId, x]));
  const result: AcceptResult = { registered: [], unchanged: [], handFix: [], conflicts: [], errors: [] };
  for (const { slide: name, choice } of choices) {
    let slide: Slide;
    try {
      slide = findSlide(db, name);
    } catch (error) {
      result.errors.push(`${name}: ${(error as Error).message}`);
      continue;
    }
    const prev = getRegistration(db, slide.captureId);
    if (choice === 'hand') {
      result.handFix.push(slide.name);
      if (prev?.kind === 'cleaned') result.conflicts.push(`${slide.name}: marked Needs hand fix, but its cleaned JPEG is registered (display-unregister to undo)`);
      continue;
    }
    if (choice !== 'cleaned') {
      if (prev?.kind === 'cleaned') result.conflicts.push(`${slide.name}: marked ${choice || 'with no choice'}, but its cleaned JPEG is registered (display-unregister to undo)`);
      continue;
    }
    try {
      const x = items.get(slide.captureId);
      const e = saved.get(slide.captureId);
      if (!x) throw new DisplayError('not in the cull');
      if (!e) throw new DisplayError('no cleanup recorded (run cleanup-run)');
      if (e.version !== CLEANUP_VERSION) throw new DisplayError(`cleaned by ${e.version}, current ${CLEANUP_VERSION} (run cleanup-run)`);
      if (e.processedSha !== x.outputSha) throw new DisplayError('cleaned from an older render (run cleanup-run, then review it again)');
      const file = path.join(folders.cleanedDir, e.outputPath);
      const image = await checkDisplayImage(file, options.minLongEdge);
      if (image.sha256 !== e.cleanedSha) throw new DisplayError('the cleaned JPEG differs from the one cleanup-run wrote');
      if (prev?.kind === 'hand') throw new DisplayError(`has a registered hand edit (${prev.path}); not replaced by its cleanup`);
      const r = register(db, slide, { kind: 'cleaned', path: e.outputPath, ...image, note: prev?.kind === 'cleaned' ? prev.note : null, work: [] }, options.replace === true);
      (r.unchanged ? result.unchanged : result.registered).push(slide.name);
    } catch (error) {
      result.errors.push(`${slide.name}: ${(error as Error).message}`);
    }
  }
  return result;
}

// ---------------------------------------------------------------- display-list

export type ListStatus = 'registered' | 'superseded' | 'never-registered' | 'missing' | 'changed';

export interface ListedFile {
  kind: DisplayKind;
  /** Relative to its folder. */
  path: string;
  status: ListStatus;
  /** The slide it is (or was) registered for. */
  slide: string | null;
  work: string[];
  detail: string | null;
}

export interface DisplayList {
  files: ListedFile[];
  /** Files in the hand-edits folder that aren't JPEGs and aren't anyone's working file. */
  otherFiles: string[];
}

function walk(dir: string, rel = ''): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const r = rel ? path.join(rel, e.name) : e.name;
    if (e.isDirectory()) out.push(...walk(path.join(dir, e.name), r));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

const isJpeg = (f: string) => /\.jpe?g$/i.test(f);

/** Read-only: every hand-edit JPEG, and every cleaned JPEG ever registered, by status. */
export function listDisplays(db: Db, folders: DisplayFolders, options: { batches?: string[] } = {}): DisplayList {
  const current = registrations(db);
  const names = new Map(
    allRows<{ capture_id: string; batch: string; stem: string }>(
      db,
      `SELECT c.capture_id, b.relative_path AS batch, c.stem_key AS stem FROM captures c JOIN batches b ON b.batch_id = c.batch_id
        WHERE c.capture_id IN (SELECT capture_id FROM display_events)`
    ).map((r) => [r.capture_id, { name: `${r.batch}/${r.stem}`, batch: r.batch }])
  );
  // Every file ever registered: kind + path -> the slide it was registered for last.
  const ever = new Map<string, string>();
  for (const e of allRows<{ capture_id: string; kind: DisplayKind; path: string }>(db, `SELECT capture_id, kind, path FROM display_events WHERE action = 'register' ORDER BY seq`)) {
    ever.set(`${e.kind}:${e.path}`, e.capture_id);
  }
  const currentByPath = new Map([...current.values()].map((r) => [`${r.kind}:${r.path}`, r]));
  const workFiles = new Set([...current.values()].flatMap((r) => r.work.map((w) => path.resolve(w))));
  const wantBatch = (batchOrPath: string) => !options.batches || options.batches.some((b) => batchOrPath === b || batchOrPath.startsWith(`${b}/`) || batchOrPath.startsWith(`${b}${path.sep}`));

  const files: ListedFile[] = [];
  const statusOf = (kind: DisplayKind, rel: string): ListedFile => {
    const key = `${kind}:${rel}`;
    const reg = currentByPath.get(key);
    const was = ever.get(key);
    const slide = reg ? names.get(reg.captureId)?.name ?? reg.captureId : was ? names.get(was)?.name ?? was : null;
    if (!reg) return { kind, path: rel, status: was ? 'superseded' : 'never-registered', slide, work: [], detail: null };
    const file = absolutePathOf(reg, folders);
    if (!fs.existsSync(file)) return { kind, path: rel, status: 'missing', slide, work: reg.work, detail: 'registered, but the file is gone' };
    const sha = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (sha !== reg.sha256) return { kind, path: rel, status: 'changed', slide, work: reg.work, detail: 'registered, but the file has changed since' };
    return { kind, path: rel, status: 'registered', slide, work: reg.work, detail: null };
  };

  const handFiles = walk(folders.handEditsDir);
  const seen = new Set<string>();
  for (const rel of handFiles.filter(isJpeg)) {
    if (!wantBatch(rel)) continue;
    seen.add(`hand:${rel}`);
    files.push(statusOf('hand', rel));
  }
  // Registered or once-registered files that are no longer on disk.
  for (const [key, captureId] of ever) {
    if (seen.has(key)) continue;
    const [kind, rel] = [key.slice(0, key.indexOf(':')) as DisplayKind, key.slice(key.indexOf(':') + 1)];
    const batch = names.get(captureId)?.batch ?? '';
    if (options.batches && !wantBatch(batch) && !wantBatch(rel)) continue;
    if (kind === 'hand' && !currentByPath.has(key)) continue; // superseded and since deleted: nothing to list
    if (kind === 'cleaned' && !currentByPath.has(key) && !fs.existsSync(path.join(folders.cleanedDir, rel))) continue;
    files.push(statusOf(kind, rel));
  }
  const otherFiles = handFiles.filter((f) => !isJpeg(f) && wantBatch(f) && !workFiles.has(path.resolve(folders.handEditsDir, f)));
  const order: ListStatus[] = ['missing', 'changed', 'registered', 'superseded', 'never-registered'];
  files.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || a.kind.localeCompare(b.kind) || a.path.localeCompare(b.path, undefined, { numeric: true }));
  return { files, otherFiles };
}
