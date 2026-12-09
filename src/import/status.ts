import fs from 'node:fs';
import path from 'node:path';
import { MongoClient } from 'mongodb';
import type { Db } from '../db.js';
import { allRows, oneRow } from '../db.js';
import { cullItems } from '../cull/cull.js';
import { resolveAll } from '../process/renderRun.js';
import { registrations, type DisplayKind } from './displays.js';
import { groupOf, IMPORT_GROUPS, timestamp, type ImportGroup } from './stage.js';

/**
 * `import-status`: which slides are in Tedography and which aren't yet. Matches SlideScan's
 * capture IDs with the photos in Tedography's database (each imported slide carries its
 * capture ID as `externalSourceId`), and with SlideScan's own record of the ARWs it staged.
 * Read-only on both sides: SQLite is only queried, and Tedography's database is only read
 * with find(). Writes only its report, to <reports>/import/<root-id>/.
 */

/** A slide photo in Tedography: the fields import-status needs. */
export interface TedographyAsset {
  id: string;
  externalSourceId: string;
  displayContentHash: string | null;
  originalStorageRootId: string | null;
  photoState: string | null;
  albums: string[];
}

export type ImportStatus =
  | 'imported' // in Tedography, with the display SlideScan would use now
  | 'display-out-of-date' // in Tedography, but SlideScan now has a different display for it
  | 'imported-not-in-group' // in Tedography, but no longer in an import group (discarded or rejected since)
  | 'staged' // ARW copied into the root, not imported yet
  | 'trashed' // copied before, but gone from the root, and not in Tedography
  | 'not-staged'; // in an import group, not copied yet

export const STATUS_LABELS: Record<ImportStatus, string> = {
  imported: 'imported',
  'display-out-of-date': 'imported, display out of date',
  'imported-not-in-group': 'imported, no longer in a group',
  staged: 'staged, not imported',
  trashed: 'trashed (copied before, now gone)',
  'not-staged': 'not staged yet'
};
const STATUS_ORDER = Object.keys(STATUS_LABELS) as ImportStatus[];

export interface StatusRow {
  name: string;
  captureId: string;
  batch: string;
  group: ImportGroup | null;
  status: ImportStatus;
  /** The display SlideScan would put in a manifest now. */
  display: 'render' | DisplayKind;
  /** For not-staged slides: whether stage-import could stage it now. */
  ready: boolean | null;
  assetId: string | null;
  photoState: string | null;
  albums: string[];
  detail: string | null;
}

export interface StatusResult {
  rootId: string;
  rootPath: string | null;
  database: string;
  generatedAt: string;
  rows: StatusRow[];
  /** Tedography photos whose capture ID isn't a SlideScan slide. */
  unknownAssets: TedographyAsset[];
}

export class StatusError extends Error {}

export function importStatus(db: Db, options: { rootId: string; database: string; assets: TedographyAsset[] }): StatusResult {
  const root = oneRow<{ root_path: string }>(db, 'SELECT root_path FROM import_roots WHERE root_id = ?', options.rootId);
  const rootPath = root?.root_path ?? null;
  const copies = new Map(
    allRows<{ capture_id: string; relative_path: string }>(db, 'SELECT capture_id, relative_path FROM import_copies WHERE root_id = ?', options.rootId).map((r) => [
      r.capture_id,
      r.relative_path
    ])
  );
  if (rootPath && copies.size > 0 && !fs.existsSync(rootPath)) {
    throw new StatusError(`The import root ${rootPath} isn't there (is the drive connected?), so staged and trashed slides can't be told apart.`);
  }

  const items = cullItems(db);
  const byId = new Map(items.map((x) => [x.captureId, x]));
  const regs = registrations(db);
  const assetsBy = new Map<string, TedographyAsset[]>();
  for (const a of options.assets) assetsBy.set(a.externalSourceId, [...(assetsBy.get(a.externalSourceId) ?? []), a]);

  // Slides to report: every one in an import group, plus any copied or imported.
  const ids = new Set<string>();
  for (const x of items) if (groupOf(x)) ids.add(x.captureId);
  for (const id of copies.keys()) if (byId.has(id)) ids.add(id);
  for (const id of assetsBy.keys()) if (byId.has(id)) ids.add(id);
  const unknownAssets = options.assets.filter((a) => !byId.has(a.externalSourceId));

  const resolved = new Map(resolveAll(db, { ids: [...ids] }).map((r) => [r.row.capture_id, r]));
  const outputs = new Map(allRows<{ capture_id: string; settings_hash: string }>(db, 'SELECT capture_id, settings_hash FROM processed_outputs').map((r) => [r.capture_id, r]));
  const readiness = (id: string): string | null => {
    const r = resolved.get(id);
    const o = outputs.get(id);
    if (!r) return 'no current Phase 3 suggestion';
    if (r.settings.status !== 'approved') return r.settings.status === 'exception' ? 'marked as an exception in Phase 3' : 'not approved in Phase 3';
    if (!o) return 'no render';
    if (o.settings_hash !== r.hash) return 'the render is older than the current settings (run process-render)';
    return null;
  };

  const rows: StatusRow[] = [];
  for (const id of ids) {
    const x = byId.get(id)!;
    const group = groupOf(x);
    const reg = regs.get(id);
    const display: StatusRow['display'] = reg ? reg.kind : 'render';
    const expectedSha = reg ? reg.sha256 : x.outputSha;
    const found = assetsBy.get(id) ?? [];
    const row: StatusRow = {
      name: `${x.batch}/${x.stem}`,
      captureId: id,
      batch: x.batch,
      group,
      status: 'not-staged',
      display,
      ready: null,
      assetId: null,
      photoState: null,
      albums: [],
      detail: null
    };
    const notes: string[] = [];
    if (found.length > 0) {
      const a = found[0]!;
      row.assetId = found.map((f) => f.id).join(' ');
      row.photoState = a.photoState;
      row.albums = [...new Set(found.flatMap((f) => f.albums))];
      if (found.length > 1) notes.push(`${found.length} Tedography photos carry this capture ID`);
      if (a.originalStorageRootId && a.originalStorageRootId !== options.rootId) notes.push(`its original is in Tedography root "${a.originalStorageRootId}"`);
      if (!group) {
        row.status = 'imported-not-in-group';
        notes.push(`now ${x.status ?? 'not culled'} in SlideScan`);
      } else if (a.displayContentHash !== expectedSha) {
        row.status = 'display-out-of-date';
        notes.push(`SlideScan's display is now its ${display === 'render' ? 'render' : `${display} file`}; stage it with --only and import with Replace changed displays`);
      } else {
        row.status = 'imported';
      }
    } else if (copies.has(id) && rootPath) {
      row.status = fs.existsSync(path.join(rootPath, copies.get(id)!)) ? 'staged' : 'trashed';
      if (row.status === 'trashed') notes.push(`to bring it back: stage-import --restore ${row.name}`);
      if (!group) notes.push(`no longer in an import group (${x.status ?? 'not culled'})`);
    } else {
      const blocked = readiness(id);
      row.ready = blocked === null;
      if (blocked) notes.push(`not ready to stage: ${blocked}`);
    }
    row.detail = notes.length ? notes.join('; ') : null;
    rows.push(row);
  }
  rows.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
  return { rootId: options.rootId, rootPath, database: options.database, generatedAt: new Date().toISOString(), rows, unknownAssets };
}

// ------------------------------------------------------------------ Tedography's database

/** Reads one KEY=value from a .env file (quotes stripped). Never logged. */
export function readEnvValue(file: string, key: string): string {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch {
    throw new StatusError(`Tedography's settings file isn't readable: ${file}`);
  }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (m && m[1] === key) return m[2]!.trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  throw new StatusError(`${key} isn't set in ${file}`);
}

/** The database named in a MongoDB URI's path, if any. */
export function databaseOfUri(uri: string): string | null {
  const m = uri.match(/^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/);
  return m?.[1] ? decodeURIComponent(m[1]) : null;
}

/** Reads every Tedography photo that carries a SlideScan capture ID. Only find(); nothing is written. */
export async function readTedographyAssets(options: { envFile: string; database?: string }): Promise<{ database: string; assets: TedographyAsset[] }> {
  const uri = readEnvValue(options.envFile, 'MONGODB_URI');
  const database = options.database ?? databaseOfUri(uri);
  if (!database) throw new StatusError(`MONGODB_URI in ${options.envFile} names no database; give one with --tedography-db`);
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
  try {
    await client.connect();
    const mdb = client.db(database);
    const albums = new Map(
      (await mdb.collection('albumTreeNodes').find({}, { projection: { _id: 0, id: 1, label: 1 } }).toArray()).map((a) => [String(a.id), String(a.label ?? '')])
    );
    const docs = await mdb
      .collection('mediaAssets')
      .find(
        { externalSourceId: { $regex: '^cap_' } },
        { projection: { _id: 0, id: 1, externalSourceId: 1, displayContentHash: 1, originalStorageRootId: 1, photoState: 1, albumIds: 1 } }
      )
      .toArray();
    const assets = docs.map((d) => ({
      id: String(d.id),
      externalSourceId: String(d.externalSourceId),
      displayContentHash: d.displayContentHash ?? null,
      originalStorageRootId: d.originalStorageRootId ?? null,
      photoState: d.photoState ?? null,
      albums: ((d.albumIds as string[] | undefined) ?? []).map((id) => albums.get(id) ?? id)
    }));
    return { database, assets };
  } catch (error) {
    if (error instanceof StatusError) throw error;
    // The driver's messages don't include the password, but keep them to the error name and text.
    throw new StatusError(`Couldn't read Tedography's database "${database}": ${(error as Error).message}`);
  } finally {
    await client.close();
  }
}

// ------------------------------------------------------------------ report

function counts(rows: StatusRow[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const r of rows) {
    const k = `${r.status}|${r.group ?? '-'}`;
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return m;
}

function table(header: string[], body: string[][]): string {
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((r) => r[i]!.length)));
  const fmt = (r: string[]) => r.map((c, i) => (i === 0 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join('  ');
  return [fmt(header), ...body.map(fmt)].join('\n');
}

export function statusSummary(r: StatusResult): string {
  const c = counts(r.rows);
  const groups: Array<ImportGroup | '-'> = [...IMPORT_GROUPS, '-'];
  const body = STATUS_ORDER.filter((s) => r.rows.some((x) => x.status === s)).map((s) => {
    const cells = groups.map((g) => c.get(`${s}|${g}`) ?? 0);
    return [STATUS_LABELS[s], ...cells.map(String), String(cells.reduce((a, b) => a + b, 0))];
  });
  const notReady = r.rows.filter((x) => x.status === 'not-staged' && x.ready === false).length;
  const totals = groups.map((g) => r.rows.filter((x) => (x.group ?? '-') === g).length);
  body.push(['total', ...totals.map(String), String(r.rows.length)]);
  let out =
    `Import status: SlideScan root "${r.rootId}"${r.rootPath ? ` (${r.rootPath})` : ' (nothing staged yet)'} against Tedography database "${r.database}"\n\n` +
    table(['', ...IMPORT_GROUPS, 'no group', 'total'], body) +
    '\n';
  if (notReady) out += `\nOf the slides not staged yet, ${notReady} aren't ready to stage (see the report).\n`;
  if (r.unknownAssets.length) out += `\n${r.unknownAssets.length} Tedography photo(s) carry a capture ID SlideScan doesn't know.\n`;
  return out;
}

function byBatch(r: StatusResult): string {
  const batches = [...new Set(r.rows.map((x) => x.batch))].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const cols: ImportStatus[] = STATUS_ORDER.filter((s) => r.rows.some((x) => x.status === s));
  const body = batches.map((b) => {
    const rows = r.rows.filter((x) => x.batch === b);
    return [b, ...cols.map((s) => String(rows.filter((x) => x.status === s).length)), String(rows.length)];
  });
  return table(['batch', ...cols.map((s) => STATUS_LABELS[s]), 'total'], body);
}

const csvCell = (v: string | null | boolean) => {
  const s = v === null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function writeStatusReport(r: StatusResult, reportsDir: string): { text: string; csv: string } {
  const dir = path.join(reportsDir, 'import', r.rootId);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = timestamp();
  const text = path.join(dir, `status-${stamp}.txt`);
  const csv = path.join(dir, `status-${stamp}.csv`);
  const header = ['slide', 'capture_id', 'batch', 'group', 'status', 'display', 'ready_to_stage', 'tedography_id', 'photo_state', 'albums', 'detail'];
  fs.writeFileSync(
    csv,
    [header.join(','), ...r.rows.map((x) => [x.name, x.captureId, x.batch, x.group, STATUS_LABELS[x.status], x.display, x.ready, x.assetId, x.photoState, x.albums.join('; '), x.detail].map(csvCell).join(','))].join(
      '\n'
    ) + '\n'
  );
  let body = `${statusSummary(r)}\nGenerated ${new Date(r.generatedAt).toLocaleString()}. Every slide, one row each: ${csv}\n\nBy batch:\n\n${byBatch(r)}\n`;
  for (const s of ['display-out-of-date', 'imported-not-in-group', 'trashed', 'staged'] as ImportStatus[]) {
    const rows = r.rows.filter((x) => x.status === s);
    if (!rows.length) continue;
    body += `\n${STATUS_LABELS[s]} (${rows.length}):\n`;
    for (const x of rows.slice(0, 200)) body += `  ${x.name}${x.albums.length ? `  [${x.albums.join(', ')}]` : ''}${x.detail ? `  ${x.detail}` : ''}\n`;
    if (rows.length > 200) body += `  … ${rows.length - 200} more in the CSV\n`;
  }
  const notReady = r.rows.filter((x) => x.status === 'not-staged' && x.ready === false);
  if (notReady.length) {
    body += `\nNot ready to stage (${notReady.length}):\n`;
    for (const x of notReady.slice(0, 200)) body += `  ${x.name}  ${x.detail}\n`;
    if (notReady.length > 200) body += `  … ${notReady.length - 200} more in the CSV\n`;
  }
  if (r.unknownAssets.length) {
    body += `\nTedography photos with a capture ID SlideScan doesn't know (${r.unknownAssets.length}):\n`;
    for (const a of r.unknownAssets.slice(0, 200)) body += `  ${a.externalSourceId}  Tedography ${a.id}\n`;
  }
  fs.writeFileSync(text, body);
  return { text, csv };
}
