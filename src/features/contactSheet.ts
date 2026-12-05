import fs from 'node:fs';
import path from 'node:path';
import sharp, { type OverlayOptions } from 'sharp';
import type { Db } from '../db.js';
import { allRows } from '../db.js';
import { EXPECTED_ASPECT } from './slideArea.js';

/**
 * Stage A review material: a contact sheet of representative captures with
 * the proposed slide boundary drawn on each, plus a CSV of every exception.
 * Written to the reports folder; reads only the cache and the database.
 */

export interface FeatureRow {
  capture_id: string;
  batch: string;
  stem_key: string;
  sequence_number: number | null;
  status: 'ok' | 'low-confidence' | 'failed' | 'error';
  flags_json: string;
  error: string | null;
  thumb_path: string | null;
  thumb_width: number | null;
  thumb_height: number | null;
  original_width: number | null;
  corners_json: string | null;
  angle: number | null;
  aspect: number | null;
  portrait: number | null;
  area_fraction: number | null;
  fill_ratio: number | null;
  touches_frame_json: string | null;
  mean_luma: number | null;
  contrast: number | null;
  saturation: number | null;
  sharpness: number | null;
  clipped_highlights_pct: number | null;
  compute_ms: number | null;
}

export function loadFeatureRows(db: Db): FeatureRow[] {
  return allRows<FeatureRow>(
    db,
    `SELECT cf.capture_id, b.relative_path AS batch, c.stem_key, c.sequence_number, cf.status, cf.flags_json, cf.error,
            cf.thumb_path, cf.thumb_width, cf.thumb_height, cf.original_width, cf.corners_json, cf.angle, cf.aspect,
            cf.portrait, cf.area_fraction, cf.fill_ratio, cf.touches_frame_json, cf.mean_luma, cf.contrast, cf.saturation,
            cf.sharpness, cf.clipped_highlights_pct, cf.compute_ms
       FROM capture_features cf
       JOIN captures c ON c.capture_id = cf.capture_id
       JOIN batches b ON b.batch_id = c.batch_id
      ORDER BY c.sequence_number, b.relative_path`
  );
}

interface Chosen {
  row: FeatureRow;
  reasons: string[];
}

/** Deterministic pseudo-random order (so the sheet is reproducible). */
function seededShuffle<T>(items: T[], seed: number): T[] {
  const result = [...items];
  let state = seed >>> 0;
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
}

/** Evenly spaced members of a list, so a capped category still spans the collection. */
function spread<T>(items: T[], count: number): T[] {
  if (items.length <= count) return items;
  return Array.from({ length: count }, (_, i) => items[Math.floor((i * items.length) / count)]!);
}

export function selectRepresentative(rows: FeatureRow[], target = 140): Chosen[] {
  const picks = new Map<string, Chosen>();
  const add = (list: FeatureRow[], reason: string) => {
    for (const row of list) {
      const existing = picks.get(row.capture_id);
      if (existing) existing.reasons.push(reason);
      else picks.set(row.capture_id, { row, reasons: [reason] });
    }
  };
  const withSlide = rows.filter((r) => r.corners_json);
  const by = (key: (r: FeatureRow) => number, list = withSlide) => [...list].sort((a, b) => key(a) - key(b));
  const touches = (r: FeatureRow) => JSON.parse(r.touches_frame_json ?? '[]') as string[];

  add(spread(rows.filter((r) => r.status === 'failed' || r.status === 'error'), 25), 'failed');
  add(spread(rows.filter((r) => r.status === 'low-confidence'), 30), 'low confidence');
  add(spread(withSlide.filter((r) => touches(r).length > 0), 10), 'reaches frame edge');
  add(spread(withSlide.filter((r) => r.aspect !== null && (r.aspect < EXPECTED_ASPECT.min || r.aspect > EXPECTED_ASPECT.max)), 10), 'unusual shape');
  add(by((r) => -Math.abs(r.angle ?? 0)).slice(0, 8), 'most skewed');
  add(by((r) => Math.abs(r.angle ?? 0)).slice(0, 3), 'least skewed');
  add(spread(withSlide.filter((r) => r.portrait === 1), 8), 'turned 90°');
  add(by((r) => r.mean_luma ?? 999).slice(0, 8), 'darkest');
  add(by((r) => r.saturation ?? 9).slice(0, 8), 'least saturated (faded?)');
  add(by((r) => r.contrast ?? 999).slice(0, 6), 'lowest contrast');
  add(by((r) => -(r.clipped_highlights_pct ?? 0)).slice(0, 6), 'most blown highlights');
  add(by((r) => r.area_fraction ?? 9).slice(0, 4), 'smallest slide area');
  add(by((r) => -(r.area_fraction ?? 0)).slice(0, 4), 'largest slide area');

  // Fill with a seeded random sample spread over every batch.
  const batches = [...new Set(rows.map((r) => r.batch))];
  let round = 0;
  while (picks.size < target && round < 20) {
    for (const batch of batches) {
      if (picks.size >= target) break;
      const pool = seededShuffle(rows.filter((r) => r.batch === batch && !picks.has(r.capture_id)), 1000 + round * 31 + batch.length);
      if (pool[0]) add([pool[0]], 'random sample');
    }
    round++;
  }
  return [...picks.values()].sort((a, b) => (a.row.sequence_number ?? 0) - (b.row.sequence_number ?? 0));
}

const statusColor: Record<FeatureRow['status'], string> = {
  ok: '#22d36b',
  'low-confidence': '#ffb020',
  failed: '#ff4040',
  error: '#ff4040'
};

function overlaySvg(row: FeatureRow, width: number, height: number): string {
  const k = row.thumb_width && row.original_width ? row.thumb_width / row.original_width : 1;
  const sx = width / (row.thumb_width ?? width);
  const corners = row.corners_json ? (JSON.parse(row.corners_json) as Array<{ x: number; y: number }>) : [];
  const points = corners.map((p) => `${(p.x * k * sx).toFixed(1)},${(p.y * k * sx).toFixed(1)}`).join(' ');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    (points ? `<polygon points="${points}" fill="none" stroke="${statusColor[row.status]}" stroke-width="2"/>` : '') +
    `</svg>`;
}

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function caption(row: FeatureRow): string {
  const parts = [`${row.batch}/${row.stem_key}`, row.status];
  if (row.angle !== null) parts.push(`${row.angle.toFixed(1)}°`);
  if (row.aspect !== null) parts.push(`aspect ${row.aspect.toFixed(2)}`);
  if (row.portrait) parts.push('turned 90°');
  return parts.join(' · ');
}

export interface ContactSheetOutput {
  html: string;
  pages: string[];
  exceptionsCsv: string;
  count: number;
}

export async function writeContactSheet(db: Db, reportsDir: string, cacheDir: string, target = 140): Promise<ContactSheetOutput> {
  const rows = loadFeatureRows(db);
  const picks = selectRepresentative(rows, target);
  const outDir = path.join(reportsDir, 'contact-sheets');
  fs.mkdirSync(outDir, { recursive: true });

  // HTML: links straight to the cached thumbnails, with the boundary drawn over each.
  const relCache = path.relative(outDir, cacheDir).split(path.sep).join('/');
  const tiles = picks.map(({ row, reasons }) => {
    const w = 320;
    const h = Math.round((w * (row.thumb_height ?? 341)) / (row.thumb_width ?? 512));
    const flags = (JSON.parse(row.flags_json) as string[]).concat(row.error ? [row.error] : []);
    return `<figure><div class="frame" style="width:${w}px;height:${h}px">` +
      (row.thumb_path ? `<img src="${relCache}/${row.thumb_path}" width="${w}" height="${h}" loading="lazy">` : '') +
      overlaySvg(row, w, h) +
      `</div><figcaption><b>${escapeHtml(caption(row))}</b><br><span class="why">${escapeHtml(reasons.join(', '))}</span>` +
      (flags.length ? `<br><span class="flag">${escapeHtml(flags.join('; '))}</span>` : '') +
      `</figcaption></figure>`;
  });
  const counts = countByStatus(rows);
  const html = `<!doctype html><meta charset="utf-8"><title>Slide-area detection — contact sheet</title>
<style>body{background:#1b1b1b;color:#ddd;font:13px -apple-system,sans-serif;margin:16px}
h1{font-size:18px}.grid{display:flex;flex-wrap:wrap;gap:12px}figure{margin:0;width:320px}
.frame{position:relative;background:#000}.frame img,.frame svg{position:absolute;left:0;top:0}
figcaption{margin-top:4px;line-height:1.35}.why{color:#9ab}.flag{color:#fb3}</style>
<h1>Slide-area detection: ${picks.length} representative captures of ${rows.length}</h1>
<p>Green: ok · amber: low confidence · red: failed. Status counts: ${escapeHtml(Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', '))}.
Each caption says why the capture was chosen. Flags are advisory only.</p>
<div class="grid">${tiles.join('\n')}</div>`;
  const htmlPath = path.join(outDir, 'slide-areas.html');
  fs.writeFileSync(htmlPath, html);

  // JPEG pages, for sharing without the cache.
  const pages: string[] = [];
  const perPage = 30;
  const cols = 5;
  const tileW = 320;
  const tileH = 213 + 44;
  for (let page = 0; page * perPage < picks.length; page++) {
    const slice = picks.slice(page * perPage, (page + 1) * perPage);
    const composites: OverlayOptions[] = [];
    for (const [i, { row, reasons }] of slice.entries()) {
      const left = (i % cols) * tileW;
      const top = Math.floor(i / cols) * tileH;
      if (row.thumb_path && fs.existsSync(path.join(cacheDir, row.thumb_path))) {
        const thumb = await sharp(path.join(cacheDir, row.thumb_path)).resize(tileW - 8, 213 - 8, { fit: 'inside' }).toBuffer({ resolveWithObject: true });
        composites.push({ input: thumb.data, left: left + 4, top: top + 4 });
        composites.push({ input: Buffer.from(overlaySvg(row, thumb.info.width, thumb.info.height)), left: left + 4, top: top + 4 });
      }
      const flags = (JSON.parse(row.flags_json) as string[]).concat(row.error ? [row.error] : []).join('; ');
      const text = `<svg xmlns="http://www.w3.org/2000/svg" width="${tileW - 8}" height="44">` +
        `<text x="0" y="12" font-family="Helvetica" font-size="11" fill="#eee">${escapeHtml(caption(row))}</text>` +
        `<text x="0" y="26" font-family="Helvetica" font-size="10" fill="#9ab">${escapeHtml(reasons.join(', ').slice(0, 60))}</text>` +
        `<text x="0" y="39" font-family="Helvetica" font-size="10" fill="#fb3">${escapeHtml(flags.slice(0, 62))}</text></svg>`;
      composites.push({ input: Buffer.from(text), left: left + 4, top: top + 213 });
    }
    const file = path.join(outDir, `slide-areas-${String(page + 1).padStart(2, '0')}.jpg`);
    await sharp({ create: { width: cols * tileW, height: Math.ceil(slice.length / cols) * tileH, channels: 3, background: '#1b1b1b' } })
      .composite(composites)
      .jpeg({ quality: 85 })
      .toFile(file);
    pages.push(file);
  }

  // Every capture that isn't a clean 'ok', with its reasons.
  const csvRows = [['batch', 'capture', 'capture_id', 'status', 'angle', 'aspect', 'turned_90', 'area_fraction', 'fill_ratio', 'mean_luma', 'saturation', 'flags_or_error']];
  for (const row of rows.filter((r) => r.status !== 'ok')) {
    csvRows.push([
      row.batch, row.stem_key, row.capture_id, row.status,
      row.angle?.toFixed(2) ?? '', row.aspect?.toFixed(3) ?? '', row.portrait ? 'yes' : '',
      row.area_fraction?.toFixed(3) ?? '', row.fill_ratio?.toFixed(2) ?? '', row.mean_luma?.toFixed(0) ?? '', row.saturation?.toFixed(2) ?? '',
      (JSON.parse(row.flags_json) as string[]).concat(row.error ? [row.error] : []).join('; ')
    ]);
  }
  const exceptionsCsv = path.join(reportsDir, 'slide-area-exceptions.csv');
  fs.writeFileSync(exceptionsCsv, csvRows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n');

  return { html: htmlPath, pages, exceptionsCsv, count: picks.length };
}

const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

export function countByStatus(rows: Array<Pick<FeatureRow, 'status'>>): Record<string, number> {
  const counts: Record<string, number> = { ok: 0, 'low-confidence': 0, failed: 0, error: 0 };
  for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  return counts;
}

/** Counts of each advisory flag (text before any number or parenthesis), for the summary. */
export function countFlags(rows: FeatureRow[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    for (const flag of JSON.parse(row.flags_json) as string[]) {
      const key = flag.replace(/\s*\(.*$/, '').replace(/\s+\d.*$/, '');
      counts[key] = (counts[key] ?? 0) + 1;
    }
  }
  return counts;
}
