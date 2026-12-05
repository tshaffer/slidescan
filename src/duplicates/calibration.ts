import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { Db } from '../db.js';
import { allRows, oneRow, transaction } from '../db.js';
import { classify, DETECTOR_VERSION, groupPairs, THRESHOLDS, type PairClass } from './neighbors.js';

/**
 * Stage B review material: a calibration sheet of neighbor pairs across the
 * whole score range (with a page for labeling them), a sheet of the suggested
 * repeat groups, label import, and accuracy against the labels.
 * Reads the database and the cache; writes only to the reports folder.
 */

export interface PairRow {
  capture_a: string;
  capture_b: string;
  batch_a: string;
  batch_b: string;
  stem_a: string;
  stem_b: string;
  seq_a: number;
  seq_b: number;
  sequence_gap: number;
  orientation: string;
  hash_distance: number;
  rotation: number;
  dx: number;
  dy: number;
  peak: number;
  ncc: number;
  detail: number;
  overlap: number;
  coarse_tiles: number | null;
  film: number | null;
  film_tiles: number | null;
  class: PairClass;
  crop_a: string | null;
  crop_b: string | null;
  thumb_a: string | null;
  thumb_b: string | null;
  status_a: string;
  status_b: string;
  label: string | null;
  label_source: string | null;
}

/**
 * Pairs checked at 1:1 (2026-12-04). The three TBatch-1 pairs were first taken for
 * scanner-jam repeats; full-resolution inspection shows they are different photographs
 * of one scene (different shutter speed, framing, or the animal's pose).
 */
export const KNOWN_PAIRS: Array<{ a: string; b: string; label: 'same-slide' | 'different'; note: string }> = [
  { a: 'DSC03829', b: 'DSC03830', label: 'different', note: 'same waterfall, different shutter speed (checked at 1:1)' },
  { a: 'DSC03854', b: 'DSC03855', label: 'different', note: 'same bear, different pose (checked at 1:1)' },
  { a: 'DSC03877', b: 'DSC03878', label: 'different', note: 'same waterfall, different framing and spray (checked at 1:1)' },
  { a: 'DSC02596', b: 'DSC02597', label: 'different', note: 'two photographs of the same scene (Monument Valley)' },
  { a: 'DSC03075', b: 'DSC03076', label: 'same-slide', note: 'stuck slide captured again: grain matches at 1:1' }
];

export function loadPairs(db: Db, detectorVersion = DETECTOR_VERSION): PairRow[] {
  return allRows<PairRow>(
    db,
    `SELECT p.capture_a, p.capture_b, ba.relative_path AS batch_a, bb.relative_path AS batch_b,
            ca.stem_key AS stem_a, cb.stem_key AS stem_b, ca.sequence_number AS seq_a, cb.sequence_number AS seq_b,
            p.sequence_gap, p.orientation, p.hash_distance, p.rotation, p.dx, p.dy, p.peak, p.ncc, p.detail, p.overlap,
            p.coarse_tiles, p.film, p.film_tiles, p.class,
            fa.crop_path AS crop_a, fb.crop_path AS crop_b, fa.thumb_path AS thumb_a, fb.thumb_path AS thumb_b,
            fa.status AS status_a, fb.status AS status_b, l.label, l.source AS label_source
       FROM pair_scores p
       JOIN captures ca ON ca.capture_id = p.capture_a
       JOIN captures cb ON cb.capture_id = p.capture_b
       JOIN batches ba ON ba.batch_id = ca.batch_id
       JOIN batches bb ON bb.batch_id = cb.batch_id
       JOIN capture_features fa ON fa.capture_id = p.capture_a
       JOIN capture_features fb ON fb.capture_id = p.capture_b
       LEFT JOIN calibration_labels l ON l.capture_a = p.capture_a AND l.capture_b = p.capture_b
      WHERE p.detector_version = ?
      ORDER BY p.capture_a, p.capture_b`,
    detectorVersion
  ).sort((x, y) => x.seq_a - y.seq_a || x.seq_b - y.seq_b);
}

/** Record the documented known pairs as labels (source 'known'). A user label for the same pair wins. */
export function seedKnownLabels(db: Db): number {
  let added = 0;
  transaction(db, () => {
    for (const known of KNOWN_PAIRS) {
      const ids = allRows<{ capture_id: string; stem_key: string }>(
        db,
        'SELECT capture_id, stem_key FROM captures WHERE stem_key IN (?, ?) ORDER BY sequence_number',
        known.a,
        known.b
      );
      if (ids.length !== 2) continue;
      const result = db
        .prepare(
          `INSERT INTO calibration_labels (capture_a, capture_b, label, note, source, labeled_at) VALUES (?, ?, ?, ?, 'known', ?)
           ON CONFLICT(capture_a, capture_b) DO UPDATE SET label = excluded.label, note = excluded.note, labeled_at = excluded.labeled_at
             WHERE calibration_labels.source = 'known'`
        )
        .run(ids[0]!.capture_id, ids[1]!.capture_id, known.label, known.note, new Date().toISOString());
      added += Number(result.changes);
    }
  });
  return added;
}

function seededShuffle<T>(items: T[], seed: number): T[] {
  const out = [...items];
  let state = seed >>> 0;
  for (let i = out.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function spread<T>(items: T[], count: number): T[] {
  if (items.length <= count) return items;
  return Array.from({ length: count }, (_, i) => items[Math.floor((i * items.length) / count)]!);
}

export interface CalibrationPick {
  pair: PairRow;
  band: string;
}

/**
 * Pairs from every part of the score range, weighted toward the uncertain middle:
 * the boundary is what the labels have to settle.
 */
export function selectCalibrationPairs(pairs: PairRow[], target = 180): CalibrationPick[] {
  const chosen = new Map<string, CalibrationPick>();
  const add = (items: PairRow[], band: string) => {
    for (const pair of items) {
      const key = `${pair.capture_a}|${pair.capture_b}`;
      if (!chosen.has(key)) chosen.set(key, { pair, band });
    }
  };
  const verified = [...pairs].filter((p) => p.film !== null).sort((a, b) => b.film! - a.film!);
  const inBand = (lo: number, hi: number) => verified.filter((p) => p.film! >= lo && p.film! < hi);
  const share = Math.max(10, Math.round(target / 9));
  add(pairs.filter((p) => p.label_source === 'known'), 'known pair');
  add(spread(inBand(0.8, 2), share), 'film ≥ 0.8');
  add(spread(inBand(0.5, 0.8), share * 2), 'film 0.5–0.8');
  add(spread(inBand(0.2, 0.5), share * 2), 'film 0.2–0.5');
  add(spread(inBand(0.1, 0.2), share), 'film 0.1–0.2');
  // Look-alikes the film check separates: most alike at 256 px, film below 0.1.
  add(spread(inBand(-1, 0.1).sort((a, b) => b.ncc + b.detail - (a.ncc + a.detail)).slice(0, share * 4), share * 2), 'look-alike, film differs');
  // Just under the gate: would a looser gate have found anything?
  add(spread([...pairs].filter((p) => p.film === null).sort((a, b) => b.ncc - a.ncc).slice(0, share * 3), share), 'not verified (just under the gate)');
  add(seededShuffle(pairs.filter((p) => p.film === null), 20261204).slice(0, Math.round(share / 2)), 'random, not verified');
  return [...chosen.values()].sort((x, y) => x.pair.seq_a - y.pair.seq_a || x.pair.seq_b - y.pair.seq_b);
}

const PAIR_HEIGHT = 220;

/** B's crop turned the way the comparison matched it (clockwise rotation; 'm' mirrors first). */
async function orientedCrop(file: string, orientation: string): Promise<Buffer> {
  let buffer = fs.readFileSync(file);
  if (orientation.startsWith('m')) buffer = await sharp(buffer).flop().toBuffer();
  const turn = Number(orientation.slice(1));
  if (turn) buffer = await sharp(buffer).rotate(turn).toBuffer();
  return sharp(buffer).resize({ height: PAIR_HEIGHT }).jpeg({ quality: 80 }).toBuffer();
}

export async function pairImage(cacheDir: string, pair: PairRow): Promise<Buffer> {
  const placeholder = () => sharp({ create: { width: 330, height: PAIR_HEIGHT, channels: 3, background: '#333' } }).jpeg().toBuffer();
  const a = pair.crop_a ? await sharp(path.join(cacheDir, pair.crop_a)).resize({ height: PAIR_HEIGHT }).jpeg({ quality: 80 }).toBuffer() : await placeholder();
  const b = pair.crop_b ? await orientedCrop(path.join(cacheDir, pair.crop_b), pair.orientation) : await placeholder();
  const wa = (await sharp(a).metadata()).width ?? 330;
  const wb = (await sharp(b).metadata()).width ?? 330;
  const gap = 8;
  return sharp({ create: { width: wa + gap + wb, height: PAIR_HEIGHT, channels: 3, background: '#000' } })
    .composite([
      { input: a, left: 0, top: 0 },
      { input: b, left: wa + gap, top: 0 }
    ])
    .jpeg({ quality: 80 })
    .toBuffer();
}

export const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const name = (batch: string, stem: string) => `${batch}/${stem}`;

export function scoreLine(p: PairRow): string {
  return `${p.film === null ? 'film not checked' : `<b>film ${p.film.toFixed(2)}</b> (tiles ${(p.film_tiles ?? 0).toFixed(2)})`} · detail ${p.detail.toFixed(2)} · peak ${p.peak.toFixed(2)} · corr ${p.ncc.toFixed(2)} · hash ${p.hash_distance} · shift ${(Math.hypot(p.dx, p.dy) * 100).toFixed(1)}% · rot ${p.rotation}°${p.orientation === 'r0' ? '' : ` · B turned ${p.orientation}`}`;
}

export interface CalibrationOutput {
  html: string;
  csv: string;
  count: number;
}

/** Calibration sheet with label buttons. Labels are kept in the browser and downloaded as a CSV for `labels`. */
export async function writeCalibrationSheet(db: Db, reportsDir: string, cacheDir: string, target = 180): Promise<CalibrationOutput> {
  seedKnownLabels(db);
  const picks = selectCalibrationPairs(loadPairs(db), target);
  const outDir = path.join(reportsDir, 'calibration');
  const imageDir = path.join(outDir, 'pairs');
  fs.mkdirSync(imageDir, { recursive: true });
  for (const old of fs.readdirSync(imageDir)) if (old.endsWith('.jpg')) fs.rmSync(path.join(imageDir, old));

  const cards: string[] = [];
  const csvRows = ['number,capture_a,capture_b,name_a,name_b,band,suggestion,detail,peak,ncc,hash_distance,sequence_gap,orientation,label'];
  for (const [index, { pair, band }] of picks.entries()) {
    const number = index + 1;
    const file = `pair-${String(number).padStart(3, '0')}.jpg`;
    fs.writeFileSync(path.join(imageDir, file), await pairImage(cacheDir, pair));
    const key = `${pair.capture_a}|${pair.capture_b}`;
    const names = `${name(pair.batch_a, pair.stem_a)} ↔ ${name(pair.batch_b, pair.stem_b)}`;
    const flagged = [pair.status_a, pair.status_b].some((s) => s !== 'ok') ? ' · slide area flagged' : '';
    cards.push(`<div class="card ${pair.class}" data-key="${key}" data-number="${number}">
  <div class="head"><b>#${number}</b> ${escapeHtml(names)} <span class="gap">gap ${pair.sequence_gap}</span></div>
  <img src="pairs/${file}" loading="lazy">
  <div class="meta">suggested <b>${pair.class}</b> · ${escapeHtml(band)}${flagged}</div>
  <div class="meta">${scoreLine(pair)}</div>
  <div class="labels">
    <button data-label="same-slide">Same slide</button>
    <button data-label="different">Different</button>
    <button data-label="unsure">Unsure</button>
    ${pair.label ? `<span class="known">labeled: ${pair.label} (${pair.label_source})</span>` : ''}
  </div>
</div>`);
    csvRows.push(
      [number, pair.capture_a, pair.capture_b, name(pair.batch_a, pair.stem_a), name(pair.batch_b, pair.stem_b), band, pair.class,
        pair.detail.toFixed(4), pair.peak.toFixed(4), pair.ncc.toFixed(4), pair.hash_distance, pair.sequence_gap, pair.orientation, pair.label ?? '']
        .map((v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v)))
        .join(',')
    );
  }

  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>SlideScan — neighbor-pair calibration</title>
<style>
body { background: #161616; color: #ddd; font: 13px -apple-system, system-ui, sans-serif; margin: 0; }
header { position: sticky; top: 0; background: #222; padding: 10px 16px; border-bottom: 1px solid #333; z-index: 1; }
header button { margin-left: 8px; }
main { display: flex; flex-wrap: wrap; gap: 12px; padding: 12px; }
.card { background: #202020; border: 2px solid #333; border-radius: 6px; padding: 8px; width: 700px; }
.card.repeat { border-color: #2e7d32; } .card.possible { border-color: #c77700; } .card.similar { border-color: #3b6ea8; }
.card img { display: block; max-width: 100%; margin: 6px 0; }
.head { font-size: 14px; } .gap { color: #999; margin-left: 6px; }
.meta { color: #aaa; margin-top: 2px; }
.labels { margin-top: 6px; } .labels button { padding: 4px 10px; margin-right: 6px; background: #333; color: #ddd; border: 1px solid #555; border-radius: 4px; cursor: pointer; }
.labels button.on[data-label="same-slide"] { background: #2e7d32; } .labels button.on[data-label="different"] { background: #8e2b2b; } .labels button.on[data-label="unsure"] { background: #7a6a00; }
.known { color: #8fc; margin-left: 6px; }
</style></head>
<body>
<header>
  <b>Neighbor-pair calibration</b> · detector v${DETECTOR_VERSION} · ${picks.length} pairs (left: earlier capture, right: later capture, both deskewed) ·
  border: <span style="color:#4caf50">green = repeat (same film)</span>, <span style="color:#ff9800">amber = possible</span>, <span style="color:#6fa8e8">blue = similar (same scene, different photograph)</span>, gray = not alike ·
  <span id="count"></span>
  <button id="download">Download labels CSV</button>
  <div style="margin-top:4px;color:#aaa">"Same slide" = the same physical slide exposed again (shared grain, dust, scratches), even if shifted. Two photographs of one scene are "Different". Labels are saved in this browser until you download them.</div>
</header>
<main>
${cards.join('\n')}
</main>
<script>
const storeKey = 'slidescan-calibration-v${DETECTOR_VERSION}';
const labels = JSON.parse(localStorage.getItem(storeKey) || '{}');
const count = document.getElementById('count');
function render() {
  document.querySelectorAll('.card').forEach((card) => {
    card.querySelectorAll('button').forEach((b) => b.classList.toggle('on', labels[card.dataset.key] === b.dataset.label));
  });
  count.textContent = Object.keys(labels).length + ' labeled';
}
document.querySelectorAll('.card button').forEach((button) => button.addEventListener('click', () => {
  const key = button.closest('.card').dataset.key;
  if (labels[key] === button.dataset.label) delete labels[key]; else labels[key] = button.dataset.label;
  localStorage.setItem(storeKey, JSON.stringify(labels));
  render();
}));
document.getElementById('download').addEventListener('click', () => {
  const rows = ['capture_a,capture_b,label'];
  for (const [key, label] of Object.entries(labels)) { const [a, b] = key.split('|'); rows.push(a + ',' + b + ',' + label); }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([rows.join('\\n') + '\\n'], { type: 'text/csv' }));
  link.download = 'calibration-labels.csv';
  link.click();
});
render();
</script>
</body></html>
`;
  const htmlPath = path.join(outDir, 'calibration.html');
  const csvPath = path.join(outDir, 'calibration-pairs.csv');
  fs.writeFileSync(htmlPath, html);
  fs.writeFileSync(csvPath, csvRows.join('\n') + '\n');
  return { html: htmlPath, csv: csvPath, count: picks.length };
}

/** Import labels downloaded from the calibration page (capture_a,capture_b,label). */
export function importLabels(db: Db, csvText: string): { imported: number; skipped: number } {
  const lines = csvText.split(/\r?\n/).filter((l) => l.trim());
  let imported = 0;
  let skipped = 0;
  transaction(db, () => {
    for (const line of lines.slice(1)) {
      const [a, b, label] = line.split(',').map((v) => v.trim());
      const pairExists = a && b && oneRow(db, 'SELECT 1 AS x FROM pair_scores WHERE capture_a = ? AND capture_b = ? LIMIT 1', a, b);
      if (!pairExists || !['same-slide', 'different', 'unsure'].includes(label ?? '')) {
        skipped++;
        continue;
      }
      db.prepare(
        `INSERT INTO calibration_labels (capture_a, capture_b, label, source, labeled_at) VALUES (?, ?, ?, 'user', ?)
         ON CONFLICT(capture_a, capture_b) DO UPDATE SET label = excluded.label, source = 'user', labeled_at = excluded.labeled_at`
      ).run(a!, b!, label!, new Date().toISOString());
      imported++;
    }
  });
  return { imported, skipped };
}

export interface Accuracy {
  labeled: number;
  sameSlide: number;
  different: number;
  unsure: number;
  /** Labeled different but suggested repeat. */
  falsePositives: PairRow[];
  /** Labeled same slide but suggested similar or not alike: missed as a repeat. "Possible" pairs go to review, so they are not missed. */
  missed: PairRow[];
  /** Labeled same slide and suggested only "possible": found, but needs a human look. */
  sentToReview: PairRow[];
}

export function measureAccuracy(pairs: PairRow[], classOf: (p: PairRow) => PairClass = (p) => classify(p)): Accuracy {
  const labeled = pairs.filter((p) => p.label);
  const same = labeled.filter((p) => p.label === 'same-slide');
  const different = labeled.filter((p) => p.label === 'different');
  return {
    labeled: labeled.length,
    sameSlide: same.length,
    different: different.length,
    unsure: labeled.length - same.length - different.length,
    falsePositives: different.filter((p) => classOf(p) === 'repeat'),
    missed: same.filter((p) => classOf(p) === 'different' || classOf(p) === 'similar'),
    sentToReview: same.filter((p) => classOf(p) === 'possible')
  };
}

export interface GroupSummary {
  members: Array<{ capture_id: string; name: string; seq: number; thumb: string | null; status: string }>;
  pairs: PairRow[];
  /** True when every pair inside the group is a suggested repeat (not just chained through one capture). */
  tight: boolean;
}

export function suggestedGroups(db: Db, pairs: PairRow[]): GroupSummary[] {
  const repeats = pairs.filter((p) => p.class === 'repeat');
  const info = new Map<string, { name: string; seq: number; thumb: string | null; status: string }>();
  for (const p of pairs) {
    info.set(p.capture_a, { name: name(p.batch_a, p.stem_a), seq: p.seq_a, thumb: p.thumb_a, status: p.status_a });
    info.set(p.capture_b, { name: name(p.batch_b, p.stem_b), seq: p.seq_b, thumb: p.thumb_b, status: p.status_b });
  }
  return groupPairs(repeats)
    .map((ids) => {
      const members = ids.map((id) => ({ capture_id: id, ...info.get(id)! })).sort((a, b) => a.seq - b.seq);
      const inGroup = new Set(ids);
      const groupPairsList = pairs.filter((p) => inGroup.has(p.capture_a) && inGroup.has(p.capture_b));
      return { members, pairs: groupPairsList, tight: groupPairsList.every((p) => p.class !== 'different') };
    })
    .sort((a, b) => a.members[0]!.seq - b.members[0]!.seq);
}

/** One row per suggested repeat group, with full-frame thumbnails, plus a CSV. */
export async function writeGroupSheet(db: Db, reportsDir: string, cacheDir: string): Promise<{ html: string; csv: string; groups: number; captures: number }> {
  const pairs = loadPairs(db);
  const groups = suggestedGroups(db, pairs);
  const outDir = path.join(reportsDir, 'calibration');
  const thumbDir = path.join(outDir, 'thumbs');
  fs.mkdirSync(thumbDir, { recursive: true });
  const rows: string[] = [];
  const csv = ['group,capture_id,name,sequence_number,slide_area_status,group_size'];
  for (const [index, group] of groups.entries()) {
    const tiles: string[] = [];
    for (const member of group.members) {
      let src = '';
      if (member.thumb) {
        const file = `${member.capture_id}.jpg`;
        const target = path.join(thumbDir, file);
        if (!fs.existsSync(target)) await sharp(path.join(cacheDir, member.thumb)).resize({ height: 140 }).jpeg({ quality: 78 }).toFile(target);
        src = `thumbs/${file}`;
      }
      tiles.push(`<figure><img src="${src}" loading="lazy"><figcaption>${escapeHtml(member.name)}${member.status !== 'ok' ? ' ⚠' : ''}</figcaption></figure>`);
      csv.push([index + 1, member.capture_id, member.name, member.seq, member.status, group.members.length].join(','));
    }
    const weakest = group.pairs.filter((p) => p.class === 'repeat').reduce((m, p) => Math.min(m, p.detail), 1);
    rows.push(`<section><div class="head"><b>Group ${index + 1}</b> · ${group.members.length} captures · weakest repeat detail ${weakest.toFixed(2)}${group.tight ? '' : ' · <span class="warn">chained: some members only match through a neighbor</span>'}</div><div class="row">${tiles.join('')}</div></section>`);
  }
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>SlideScan — suggested repeat groups</title>
<style>
body { background: #161616; color: #ddd; font: 13px -apple-system, system-ui, sans-serif; margin: 12px; }
section { background: #202020; border: 1px solid #333; border-radius: 6px; padding: 8px; margin-bottom: 10px; }
.row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; } figure { margin: 0; } figure img { height: 140px; display: block; }
figcaption { color: #aaa; font-size: 12px; } .warn { color: #ffb74d; }
</style></head><body>
<h2>Suggested repeat groups · detector v${DETECTOR_VERSION}</h2>
<p>${groups.length} groups, ${groups.reduce((n, g) => n + g.members.length, 0)} captures. Suggestions only: nothing is marked Duplicate until you decide. ⚠ = slide area flagged in Stage A.</p>
${rows.join('\n')}
</body></html>
`;
  const htmlPath = path.join(outDir, 'repeat-groups.html');
  const csvPath = path.join(outDir, 'repeat-groups.csv');
  fs.writeFileSync(htmlPath, html);
  fs.writeFileSync(csvPath, csv.join('\n') + '\n');
  return { html: htmlPath, csv: csvPath, groups: groups.length, captures: groups.reduce((n, g) => n + g.members.length, 0) };
}

export { THRESHOLDS };
