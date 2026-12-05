import fs from 'node:fs/promises';
import path from 'node:path';
import type { Db } from '../db.js';
import { allRows, oneRow } from '../db.js';
import { sha256File } from '../examine.js';
import { describeError, walkSourceTree } from '../walk.js';

/**
 * Stage G: prove the source scans are exactly as Phase 1 inventoried them. Read-only:
 * directory listings, lstat, and streaming SHA-256 reads; nothing is written to the
 * source tree or to the database.
 *
 * - every file Phase 1 recorded as present is still there, same size, same
 *   modification time and (unless `hash` is false) the same SHA-256;
 * - no file appeared that Phase 1 did not record;
 * - no folder and no hidden file (macOS "._" and .DS_Store files, which the
 *   inventory ignores) changed after the last Phase 1 run: a folder's time changes
 *   whenever something inside it is created, renamed or deleted;
 * - the JPEG each capture's features (and so every review decision) came from
 *   still has the hash Phase 1 recorded.
 */

export interface SourceVerification {
  sourceRoot: string;
  startedAt: string;
  seconds: number;
  hashed: boolean;
  /** Completion of the last Phase 1 run: the reference time for folders and hidden files. */
  inventoryCompletedAt: string | null;
  filesExpected: number;
  filesFound: number;
  filesHashed: number;
  bytesHashed: number;
  missing: string[];
  changed: Array<{ path: string; what: string }>;
  unexpected: string[];
  unreadable: Array<{ path: string; message: string }>;
  foldersChanged: Array<{ path: string; modified: string }>;
  hiddenFiles: number;
  hiddenChanged: Array<{ path: string; modified: string }>;
  featureMismatches: string[];
  ok: boolean;
}

export interface VerifyOptions {
  hash?: boolean;
  concurrency?: number;
  excludeDirs?: string[];
  onProgress?: (filesHashed: number, total: number, bytes: number) => void;
}

interface FileRow {
  relative_path: string;
  file_size: number;
  modified_time_ms: number;
  content_hash: string | null;
}

async function listEntries(root: string): Promise<{ folders: Array<{ path: string; mtimeMs: number }>; hidden: Array<{ path: string; mtimeMs: number }> }> {
  const folders: Array<{ path: string; mtimeMs: number }> = [];
  const hidden: Array<{ path: string; mtimeMs: number }> = [];
  async function walk(dir: string, rel: string): Promise<void> {
    folders.push({ path: rel || '(source root)', mtimeMs: (await fs.lstat(dir)).mtimeMs });
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.name.startsWith('.')) hidden.push({ path: r, mtimeMs: (await fs.lstat(full)).mtimeMs });
      else if (entry.isDirectory()) await walk(full, r);
    }
  }
  await walk(root, '');
  return { folders, hidden };
}

export async function verifySource(db: Db, sourceRoot: string, options: VerifyOptions = {}): Promise<SourceVerification> {
  const started = Date.now();
  const hash = options.hash ?? true;
  const expected = allRows<FileRow>(db, `SELECT relative_path, file_size, modified_time_ms, content_hash FROM files WHERE presence = 'present' ORDER BY relative_path`);
  const inventoryCompletedAt =
    oneRow<{ t: string | null }>(db, `SELECT MAX(completed_at) AS t FROM runs WHERE completed_at IS NOT NULL`)?.t ?? null;
  const reference = inventoryCompletedAt ? Date.parse(inventoryCompletedAt) : Number.POSITIVE_INFINITY;

  const walk = await walkSourceTree(sourceRoot, options.excludeDirs ?? []);
  const found = new Map(walk.files.map((f) => [f.relativePath, f]));
  const known = new Set(expected.map((f) => f.relative_path));

  const result: SourceVerification = {
    sourceRoot,
    startedAt: new Date(started).toISOString(),
    seconds: 0,
    hashed: hash,
    inventoryCompletedAt,
    filesExpected: expected.length,
    filesFound: walk.files.length,
    filesHashed: 0,
    bytesHashed: 0,
    missing: [],
    changed: [],
    unexpected: walk.files.filter((f) => !known.has(f.relativePath)).map((f) => f.relativePath),
    unreadable: walk.problems.map((p) => ({ path: p.relativePath, message: p.message })),
    foldersChanged: [],
    hiddenFiles: 0,
    hiddenChanged: [],
    featureMismatches: [],
    ok: false
  };

  const toHash: FileRow[] = [];
  for (const row of expected) {
    const f = found.get(row.relative_path);
    if (!f) {
      result.missing.push(row.relative_path);
      continue;
    }
    if (f.size !== row.file_size) result.changed.push({ path: row.relative_path, what: `size ${row.file_size} → ${f.size}` });
    else if (Math.abs(f.modifiedTimeMs - row.modified_time_ms) > 1) {
      result.changed.push({ path: row.relative_path, what: `modified ${new Date(row.modified_time_ms).toISOString()} → ${new Date(f.modifiedTimeMs).toISOString()}` });
    }
    if (hash) toHash.push(row);
  }

  const entries = await listEntries(sourceRoot);
  const iso = (ms: number) => new Date(ms).toISOString();
  result.foldersChanged = entries.folders.filter((d) => d.mtimeMs > reference).map((d) => ({ path: d.path, modified: iso(d.mtimeMs) }));
  result.hiddenFiles = entries.hidden.length;
  result.hiddenChanged = entries.hidden.filter((h) => h.mtimeMs > reference).map((h) => ({ path: h.path, modified: iso(h.mtimeMs) }));

  // Hash with a small pool: the drive, not the CPU, is the limit.
  const total = toHash.length;
  let next = 0;
  const worker = async () => {
    while (next < toHash.length) {
      const row = toHash[next++]!;
      try {
        const digest = await sha256File(path.join(sourceRoot, row.relative_path));
        if (row.content_hash && digest !== row.content_hash) result.changed.push({ path: row.relative_path, what: 'content (SHA-256) differs' });
        result.bytesHashed += found.get(row.relative_path)!.size;
      } catch (error) {
        result.unreadable.push({ path: row.relative_path, message: describeError(error) });
      }
      result.filesHashed++;
      options.onProgress?.(result.filesHashed, total, result.bytesHashed);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 3) }, worker));

  result.featureMismatches = allRows<{ name: string }>(
    db,
    `SELECT f.relative_path AS name FROM capture_features cf JOIN files f ON f.file_id = cf.jpeg_file_id
      WHERE cf.jpeg_sha256 IS NOT NULL AND cf.jpeg_sha256 != f.content_hash`
  ).map((r) => r.name);

  result.changed.sort((a, b) => a.path.localeCompare(b.path));
  result.ok = !result.missing.length && !result.changed.length && !result.unexpected.length && !result.unreadable.length && !result.featureMismatches.length;
  result.seconds = (Date.now() - started) / 1000;
  return result;
}
