import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Db } from '../db.js';
import { allRows, oneRow, transaction } from '../db.js';
import { sha256File } from '../examine.js';
import { isInside, resolveInside } from '../features/sourceFiles.js';
import { cullItems, type CullItem } from '../cull/cull.js';
import { PROCESSOR_VERSION } from '../process/render.js';
import { resolveAll } from '../process/renderRun.js';
import { assertOutsideSource } from '../process/safety.js';
import { MANIFEST_KIND, MANIFEST_VERSION, type ManifestEntry } from '../process/stageE.js';
import { absolutePathOf, DisplayError, findSlide, registrations, type DisplayFolders, type DisplayKind } from './displays.js';

/**
 * Phase 4, component 2: `stage-import`. Copies the selected slides' ARWs from the scan archive
 * into a Tedography storage root (never overwriting, every copy verified by SHA-256), records
 * each copy, and writes a supplied-display manifest whose display paths are absolute paths to
 * the render, or to the registered cleaned or hand-edited JPEG. The manifest and a report go
 * to <reports>/import/<root-id>/, never inside the root. Nothing in the root is ever deleted
 * or moved; nothing in the scan archive is ever written.
 */

export type ImportGroup = 'keep' | 'tone' | 'restoration' | 'both';
export const IMPORT_GROUPS: ImportGroup[] = ['keep', 'tone', 'restoration', 'both'];

/** Which import group a culled slide belongs to (null: discarded, or not reviewed). */
export function groupOf(x: Pick<CullItem, 'status' | 'tone' | 'cleanup'>): ImportGroup | null {
  if (x.status === 'keep') return 'keep';
  if (x.status !== 'pending') return null;
  if (x.tone && x.cleanup) return 'both';
  if (x.tone) return 'tone';
  if (x.cleanup) return 'restoration';
  return null;
}

export type SlideAction = 'copied' | 'reused' | 'adopted' | 'restored' | 'missing' | 'error';

export interface StagedSlide {
  name: string;
  captureId: string;
  action: SlideAction;
  display: 'render' | DisplayKind | null;
  detail: string | null;
}

export interface StageResult {
  dryRun: boolean;
  rootId: string;
  rootPath: string;
  group: ImportGroup;
  generatedAt: string;
  slides: StagedSlide[];
  entries: ManifestEntry[];
  counts: Record<SlideAction, number>;
  /** Null when nothing was written (dry run, or no entries). */
  manifest: string | null;
  report: string;
  reportJson: string;
  seconds: number;
}

export interface StageOptions extends DisplayFolders {
  sourceRoot: string;
  processedDir: string;
  reportsDir: string;
  rootId: string;
  rootPath: string;
  group: ImportGroup;
  batches?: string[];
  only?: string[];
  restore?: string[];
  dryRun?: boolean;
  /** Reused copies: check size and modification time instead of re-hashing. */
  quick?: boolean;
  concurrency?: number;
  onProgress?: (done: number, total: number) => void;
}

export class StageError extends Error {}

interface ArwRow {
  capture_id: string;
  relative_path: string;
  content_hash: string | null;
  file_size: number;
  presence: string;
}

interface CopyRow {
  root_id: string;
  capture_id: string;
  relative_path: string;
  sha256: string;
  bytes: number;
  mtime_ms: number;
  how: string;
}

interface OutputRow {
  capture_id: string;
  settings_hash: string;
  output_path: string;
  output_sha256: string;
  bytes: number;
}

/** The root must not overlap the scan archive or any of SlideScan's image folders. */
export function checkRoot(rootPath: string, protectedDirs: Record<string, string>): void {
  for (const [label, dir] of Object.entries(protectedDirs)) {
    if (isInside(rootPath, dir) || isInside(dir, rootPath)) {
      throw new StageError(`The import root ${rootPath} overlaps the ${label} folder (${dir}); it must be a separate folder.`);
    }
  }
}

/** Copy to a temporary name beside the destination, verify both hashes, then rename; never overwrite. */
export async function copyVerified(source: string, dest: string, expectedSha: string): Promise<{ bytes: number; mtimeMs: number }> {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const temp = path.join(path.dirname(dest), `.${path.basename(dest)}.${process.pid}.tmp`);
  try {
    const hash = createHash('sha256');
    const tap = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        callback(null, chunk);
      }
    });
    await pipeline(fs.createReadStream(source, { highWaterMark: 1024 * 1024 }), tap, fs.createWriteStream(temp, { flags: 'wx' }));
    if (hash.digest('hex') !== expectedSha) throw new StageError('the scan differs from the inventory; not copied');
    if ((await sha256File(temp)) !== expectedSha) throw new StageError('the copy did not verify; not copied');
    const st = fs.statSync(source);
    fs.utimesSync(temp, st.atime, st.mtime);
    if (fs.existsSync(dest)) throw new StageError('a file appeared at the destination meanwhile; left alone');
    fs.renameSync(temp, dest);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
  const st = fs.statSync(dest);
  return { bytes: st.size, mtimeMs: st.mtimeMs };
}

/** Local time, e.g. 2026-12-08T10-22-02. */
export function timestamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

function slideNames(db: Db, names: string[], what: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const n of names) {
    try {
      const s = findSlide(db, n);
      out.set(s.captureId, s.name);
    } catch (error) {
      throw new StageError(`${what}: ${(error as DisplayError).message}`);
    }
  }
  return out;
}

export async function stageImport(db: Db, options: StageOptions): Promise<StageResult> {
  const started = Date.now();
  const dryRun = options.dryRun === true;
  if (!/^[A-Za-z0-9_-]+$/.test(options.rootId)) throw new StageError(`Root ID "${options.rootId}": letters, digits, - and _ only`);
  if (!IMPORT_GROUPS.includes(options.group)) throw new StageError(`Group "${options.group}": one of ${IMPORT_GROUPS.join(', ')}`);
  if (!path.isAbsolute(options.rootPath)) throw new StageError(`The import root must be an absolute path: ${options.rootPath}`);
  const rootPath = path.resolve(options.rootPath);
  checkRoot(rootPath, {
    scans: options.sourceRoot,
    processed: options.processedDir,
    cleaned: options.cleanedDir,
    'hand edits': options.handEditsDir
  });
  // The root and its parents may be created, but only on a connected drive: never a stand-in under /Volumes.
  let existing = rootPath;
  while (!fs.existsSync(existing)) existing = path.dirname(existing);
  if (existing === path.parse(rootPath).root || existing === '/Volumes') throw new StageError(`${rootPath}: its drive isn't connected`);
  const known = oneRow<{ root_path: string }>(db, 'SELECT root_path FROM import_roots WHERE root_id = ?', options.rootId);
  if (known && path.resolve(known.root_path) !== rootPath) {
    throw new StageError(`Root ID "${options.rootId}" is recorded with ${known.root_path}, not ${rootPath}. One root ID, one folder.`);
  }
  const otherId = oneRow<{ root_id: string }>(db, 'SELECT root_id FROM import_roots WHERE root_path = ? AND root_id <> ?', rootPath, options.rootId);
  if (otherId) throw new StageError(`${rootPath} is already recorded as root "${otherId.root_id}".`);

  // ---- selection
  if (options.batches) {
    const batches = new Set(allRows<{ p: string }>(db, 'SELECT relative_path AS p FROM batches').map((r) => r.p));
    const unknown = options.batches.filter((b) => !batches.has(b));
    if (unknown.length) throw new StageError(`Unknown batch: ${unknown.join(', ')}`);
  }
  const only = options.only ? slideNames(db, options.only, '--only') : null;
  const restore = slideNames(db, options.restore ?? [], '--restore');
  const items = cullItems(db);
  const byId = new Map(items.map((x) => [x.captureId, x]));
  const slides: StagedSlide[] = [];
  const err = (x: { captureId: string; name: string }, detail: string) =>
    slides.push({ name: x.name, captureId: x.captureId, action: 'error', display: null, detail });
  if (only) {
    for (const [captureId, name] of only) {
      const x = byId.get(captureId);
      const g = x ? groupOf(x) : null;
      if (g !== options.group) err({ captureId, name }, `asked for with --only, but it is ${g ? `in the ${g} group` : `not in any import group (${x?.status ?? 'not culled'})`}`);
    }
  }
  const selected = items.filter(
    (x) =>
      groupOf(x) === options.group &&
      (!options.batches || options.batches.includes(x.batch)) &&
      (!only || only.has(x.captureId))
  );
  const selectedIds = new Set(selected.map((x) => x.captureId));
  for (const [captureId, name] of restore) {
    if (!selectedIds.has(captureId)) err({ captureId, name }, 'asked for with --restore, but it is not among the selected slides');
  }

  // ---- what each selected slide needs
  const resolved = new Map(resolveAll(db, { ids: selected.map((x) => x.captureId) }).map((r) => [r.row.capture_id, r]));
  const outputs = new Map(allRows<OutputRow>(db, 'SELECT capture_id, settings_hash, output_path, output_sha256, bytes FROM processed_outputs').map((r) => [r.capture_id, r]));
  const arws = new Map(
    allRows<ArwRow>(db, `SELECT c.capture_id, f.relative_path, f.content_hash, f.file_size, f.presence FROM captures c JOIN files f ON f.file_id = c.raw_file_id`).map((r) => [
      r.capture_id,
      r
    ])
  );
  const copies = new Map(allRows<CopyRow>(db, 'SELECT * FROM import_copies WHERE root_id = ?', options.rootId).map((r) => [r.capture_id, r]));
  const regs = registrations(db);

  if (!dryRun) {
    fs.mkdirSync(rootPath, { recursive: true });
    if (!known) db.prepare('INSERT INTO import_roots (root_id, root_path, created_at) VALUES (?, ?, ?)').run(options.rootId, rootPath, new Date().toISOString());
  }
  const saveCopy = (captureId: string, rel: string, sha: string, bytes: number, mtimeMs: number, how: 'copied' | 'adopted' | 'restored') => {
    if (dryRun) return;
    transaction(db, () => {
      db.prepare(
        `INSERT INTO import_copies (root_id, capture_id, relative_path, sha256, bytes, mtime_ms, how, copied_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(root_id, capture_id) DO UPDATE SET relative_path = excluded.relative_path, sha256 = excluded.sha256, bytes = excluded.bytes,
           mtime_ms = excluded.mtime_ms, how = excluded.how, copied_at = excluded.copied_at`
      ).run(options.rootId, captureId, rel, sha, bytes, mtimeMs, how, new Date().toISOString());
    });
  };

  const entries: Array<ManifestEntry | null> = new Array(selected.length).fill(null);
  const lines: Array<StagedSlide | null> = new Array(selected.length).fill(null);
  let next = 0;
  let done = 0;
  const one = async (i: number) => {
    const x = selected[i]!;
    const name = `${x.batch}/${x.stem}`;
    const line: StagedSlide = { name, captureId: x.captureId, action: 'error', display: null, detail: null };
    lines[i] = line;
    const fail = (detail: string) => {
      line.action = 'error';
      line.detail = detail;
    };

    // Phase 3: approved, with a current render.
    const r = resolved.get(x.captureId);
    const o = outputs.get(x.captureId);
    if (!r) return fail('no current Phase 3 suggestion (run process-suggest)');
    if (r.settings.status !== 'approved') return fail(r.settings.status === 'exception' ? 'marked as an exception in Phase 3' : 'not approved in Phase 3');
    if (!o) return fail('no render (run process-render)');
    if (o.settings_hash !== r.hash) return fail('the render is older than the current settings (run process-render)');

    // The display: a registered replacement, or the render. Re-hashed now; never a fallback.
    const reg = regs.get(x.captureId);
    let displayPath: string;
    let displaySha: string;
    try {
      if (reg) {
        displayPath = absolutePathOf(reg, options);
        if (!fs.existsSync(displayPath)) return fail(`its registered ${reg.kind} display is missing: ${displayPath}`);
        displaySha = await sha256File(displayPath);
        if (displaySha !== reg.sha256) return fail(`its registered ${reg.kind} display has changed since it was registered: ${displayPath}`);
        line.display = reg.kind;
      } else {
        displayPath = path.join(options.processedDir, o.output_path);
        if (!fs.existsSync(displayPath)) return fail(`the render is missing: ${displayPath}`);
        displaySha = await sha256File(displayPath);
        if (displaySha !== o.output_sha256) return fail('the render differs from its record (run process-render)');
        line.display = 'render';
      }
    } catch (error) {
      return fail(`display could not be read: ${(error as Error).message}`);
    }

    // The ARW.
    const arw = arws.get(x.captureId);
    if (!arw) return fail('no ARW paired with this capture');
    if (arw.presence !== 'present' || !arw.content_hash) return fail('ARW not present in the inventory');
    if (!/\.arw$/i.test(arw.relative_path)) return fail(`original is not an ARW: ${arw.relative_path}`);
    const rel = arw.relative_path;
    const dest = path.join(rootPath, rel);
    assertOutsideSource(options.sourceRoot, dest);
    const source = resolveInside(options.sourceRoot, rel);
    const recorded = copies.get(x.captureId);
    const present = fs.existsSync(dest);
    try {
      if (recorded) {
        if (recorded.relative_path !== rel || recorded.sha256 !== arw.content_hash) return fail(`the recorded copy (${recorded.relative_path}) doesn't match the inventory's ARW`);
        if (!present) {
          if (!restore.has(x.captureId)) {
            line.action = 'missing';
            line.detail = `copied before, but no longer in the root (trashed in Tedography?); left out. To copy it again: --restore ${x.batch}/${x.stem}`;
            return;
          }
          if (!dryRun) {
            const c = await copyVerified(source, dest, arw.content_hash);
            saveCopy(x.captureId, rel, arw.content_hash, c.bytes, c.mtimeMs, 'restored');
          }
          line.action = 'restored';
        } else {
          const st = fs.statSync(dest);
          if (options.quick) {
            if (st.size !== recorded.bytes || st.mtimeMs !== recorded.mtime_ms) return fail('the copy in the root has changed (size or time); left alone');
          } else if ((await sha256File(dest)) !== recorded.sha256) {
            return fail('the copy in the root differs from the one recorded; left alone');
          }
          line.action = 'reused';
        }
      } else if (present) {
        if ((await sha256File(dest)) !== arw.content_hash) return fail(`a different file is already at ${dest}; left alone`);
        const st = fs.statSync(dest);
        saveCopy(x.captureId, rel, arw.content_hash, st.size, st.mtimeMs, 'adopted');
        line.action = 'adopted';
      } else {
        if (!dryRun) {
          const c = await copyVerified(source, dest, arw.content_hash);
          saveCopy(x.captureId, rel, arw.content_hash, c.bytes, c.mtimeMs, 'copied');
        }
        line.action = 'copied';
      }
    } catch (error) {
      return fail((error as Error).message);
    }
    entries[i] = {
      originalRelativePath: rel.split(path.sep).join('/'),
      originalSha256: arw.content_hash,
      displayPath,
      displaySha256: displaySha,
      externalId: x.captureId,
      historicalDate: null
    };
  };
  const worker = async () => {
    while (next < selected.length) {
      const i = next++;
      await one(i);
      options.onProgress?.(++done, selected.length);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 3) }, worker));

  slides.push(...lines.filter((l): l is StagedSlide => l !== null));
  const written = entries.filter((e): e is ManifestEntry => e !== null);
  const counts = { copied: 0, reused: 0, adopted: 0, restored: 0, missing: 0, error: 0 } as Record<SlideAction, number>;
  for (const s of slides) counts[s.action]++;

  // ---- manifest and report, in the reports folder
  const generatedAt = new Date().toISOString();
  const dir = path.join(options.reportsDir, 'import', options.rootId);
  fs.mkdirSync(dir, { recursive: true });
  let stamp = timestamp();
  while (fs.existsSync(path.join(dir, `stage-import-${options.group}-${stamp}${dryRun ? '-dry-run' : ''}.txt`))) stamp += 'x';
  let manifest: string | null = null;
  if (!dryRun && written.length) {
    manifest = path.join(dir, `${options.group}-${stamp}.json`);
    const body = {
      kind: MANIFEST_KIND,
      manifestVersion: MANIFEST_VERSION,
      generatedBy: 'slidescan',
      generatedAt,
      processorVersion: PROCESSOR_VERSION,
      storageRootId: options.rootId,
      cameraRole: 'scanner',
      entries: written
    };
    const temp = path.join(dir, `.${path.basename(manifest)}.${process.pid}.tmp`);
    fs.writeFileSync(temp, `${JSON.stringify(body, null, 2)}\n`);
    fs.renameSync(temp, manifest);
  }

  const result: StageResult = {
    dryRun,
    rootId: options.rootId,
    rootPath,
    group: options.group,
    generatedAt,
    slides,
    entries: written,
    counts,
    manifest,
    report: path.join(dir, `stage-import-${options.group}-${stamp}${dryRun ? '-dry-run' : ''}.txt`),
    reportJson: path.join(dir, `stage-import-${options.group}-${stamp}${dryRun ? '-dry-run' : ''}.json`),
    seconds: (Date.now() - started) / 1000
  };
  fs.writeFileSync(result.reportJson, `${JSON.stringify({ ...result, entries: undefined }, null, 2)}\n`);
  fs.writeFileSync(result.report, reportText(result, options));
  return result;
}

export function stageSummary(r: StageResult): string {
  const c = r.counts;
  const verb = r.dryRun ? 'would be ' : '';
  const displays = { render: 0, cleaned: 0, hand: 0 };
  for (const s of r.slides) if (s.display && s.action !== 'error' && s.action !== 'missing') displays[s.display]++;
  return (
    `${r.dryRun ? 'DRY RUN (nothing copied or recorded). ' : ''}Group ${r.group} into root "${r.rootId}" (${r.rootPath}): ` +
    `${r.slides.length} slide(s). ${verb}copied ${c.copied}, reused ${c.reused}, adopted ${c.adopted}, ${verb}restored ${c.restored}; ` +
    `missing ${c.missing}, errors ${c.error}. ` +
    `Manifest entries: ${r.entries.length} (render ${displays.render}, cleaned ${displays.cleaned}, hand edit ${displays.hand}).`
  );
}

function reportText(r: StageResult, options: StageOptions): string {
  const section = (title: string, list: StagedSlide[]) =>
    list.length ? `\n${title} (${list.length}):\n${list.map((s) => `  ${s.name}${s.display ? `  [${s.display}]` : ''}${s.detail ? `  — ${s.detail}` : ''}`).join('\n')}\n` : '';
  const of = (a: SlideAction) => r.slides.filter((s) => s.action === a);
  return (
    `SlideScan stage-import — ${r.generatedAt}\n` +
    `${stageSummary(r)}\n\n` +
    `Selection: group ${r.group}${options.batches ? `; batches ${options.batches.join(', ')}` : ''}${options.only ? `; only ${options.only.join(', ')}` : ''}` +
    `${options.restore?.length ? `; restore ${options.restore.join(', ')}` : ''}${options.quick ? '; --quick (reused copies checked by size and time)' : ''}\n` +
    `Manifest: ${r.manifest ?? (r.dryRun ? 'none (dry run)' : 'none (no entries)')}\n` +
    section('Errors: left out of the manifest', of('error')) +
    section('Missing from the root: left out of the manifest', of('missing')) +
    section(r.dryRun ? 'Would be copied' : 'Copied', of('copied')) +
    section(r.dryRun ? 'Would be restored' : 'Restored', of('restored')) +
    section('Adopted (already in the root, matching)', of('adopted')) +
    section('Reused', of('reused'))
  );
}
