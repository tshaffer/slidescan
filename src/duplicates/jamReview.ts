import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { Db } from '../db.js';
import { allRows } from '../db.js';
import type { Point } from '../features/geometry.js';
import { readSourceFile } from '../features/sourceFiles.js';
import { escapeHtml, loadPairs, name, pairImage, scoreLine, seedKnownLabels, type PairRow } from './calibration.js';
import { DETECTOR_VERSION } from './neighbors.js';

/**
 * Jam review: the pairs that decide the scanner-jam list. A jam scans one physical
 * slide again, so only same-film pairs count; two photographs of one scene never do.
 *
 * - every suggested repeat not yet labeled, and
 * - every 'possible' pair labeled same-slide, whose label was given before the question
 *   narrowed to jams (it may mean "the same picture" rather than "the same film").
 *
 * Each card adds a 1:1 crop from the middle of both original JPEGs (read-only), where
 * shared grain and dust show whether the film is the same.
 */

const ZOOM = 480;

interface SourceInfo {
  capture_id: string;
  relative_path: string;
  jpeg_sha256: string;
  corners_json: string;
}

export function selectJamReviewPairs(pairs: PairRow[]): Array<{ pair: PairRow; reason: string }> {
  return pairs
    .filter((p) => (p.class === 'repeat' && !p.label) || (p.class === 'possible' && p.label === 'same-slide'))
    .map((pair) => ({ pair, reason: pair.class === 'repeat' ? 'suggested repeat, not yet labeled' : 'possible, earlier labeled same slide' }));
}

/** A square from the middle of the slide at full resolution, turned the way the comparison matched it. */
async function centerZoom(sourceRoot: string, info: SourceInfo, orientation: string): Promise<Buffer> {
  const jpeg = await readSourceFile(sourceRoot, info.relative_path);
  const corners = JSON.parse(info.corners_json) as Point[];
  const cx = corners.reduce((s, c) => s + c.x, 0) / corners.length;
  const cy = corners.reduce((s, c) => s + c.y, 0) / corners.length;
  const meta = await sharp(jpeg).metadata();
  const left = Math.max(0, Math.min((meta.width ?? ZOOM) - ZOOM, Math.round(cx - ZOOM / 2)));
  const top = Math.max(0, Math.min((meta.height ?? ZOOM) - ZOOM, Math.round(cy - ZOOM / 2)));
  let image = sharp(jpeg).extract({ left, top, width: ZOOM, height: ZOOM });
  if (orientation.startsWith('m')) image = sharp(await image.flop().toBuffer());
  const turn = Number(orientation.slice(1));
  if (turn) image = sharp(await image.rotate(turn).toBuffer());
  return image.jpeg({ quality: 92 }).toBuffer();
}

export interface JamReviewOutput {
  html: string;
  count: number;
}

export async function writeJamReviewSheet(db: Db, reportsDir: string, cacheDir: string, sourceRoot: string): Promise<JamReviewOutput> {
  seedKnownLabels(db);
  const picks = selectJamReviewPairs(loadPairs(db));
  const sources = new Map(
    allRows<SourceInfo>(
      db,
      `SELECT cf.capture_id, f.relative_path, cf.jpeg_sha256, cf.corners_json
         FROM capture_features cf JOIN files f ON f.file_id = cf.jpeg_file_id
        WHERE cf.corners_json IS NOT NULL`
    ).map((s) => [s.capture_id, s])
  );
  const outDir = path.join(reportsDir, 'jam-review');
  const imageDir = path.join(outDir, 'pairs');
  fs.mkdirSync(imageDir, { recursive: true });
  for (const old of fs.readdirSync(imageDir)) if (old.endsWith('.jpg')) fs.rmSync(path.join(imageDir, old));

  const cards: string[] = [];
  for (const [index, { pair, reason }] of picks.entries()) {
    const number = index + 1;
    const stem = `pair-${String(number).padStart(3, '0')}`;
    fs.writeFileSync(path.join(imageDir, `${stem}.jpg`), await pairImage(cacheDir, pair));
    const a = sources.get(pair.capture_a);
    const b = sources.get(pair.capture_b);
    let zoom = '<div class="meta">1:1 crop unavailable</div>';
    if (a && b) {
      const za = await centerZoom(sourceRoot, a, 'r0');
      const zb = await centerZoom(sourceRoot, b, pair.orientation);
      await sharp({ create: { width: ZOOM * 2 + 8, height: ZOOM, channels: 3, background: '#000' } })
        .composite([{ input: za, left: 0, top: 0 }, { input: zb, left: ZOOM + 8, top: 0 }])
        .jpeg({ quality: 92 })
        .toFile(path.join(imageDir, `${stem}-1to1.jpg`));
      zoom = `<img class="zoom" src="pairs/${stem}-1to1.jpg" loading="lazy">`;
    }
    const names = `${name(pair.batch_a, pair.stem_a)} ↔ ${name(pair.batch_b, pair.stem_b)}`;
    cards.push(`<div class="card ${pair.class}" data-key="${pair.capture_a}|${pair.capture_b}">
  <div class="head"><b>#${number}</b> ${escapeHtml(names)} <span class="gap">gap ${pair.sequence_gap}</span></div>
  <img src="pairs/${stem}.jpg" loading="lazy">
  <div class="meta">Middle of each slide at 1:1 (left: earlier, right: later):</div>
  ${zoom}
  <div class="meta">${escapeHtml(reason)}${pair.label ? ` (earlier label: ${pair.label})` : ''}</div>
  <div class="meta">${scoreLine(pair)}</div>
  <div class="labels">
    <button data-label="same-slide">Same slide (jam)</button>
    <button data-label="different">Different photos</button>
    <button data-label="unsure">Unsure</button>
  </div>
</div>`);
  }

  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>SlideScan — jam review</title>
<style>
body { background: #161616; color: #ddd; font: 13px -apple-system, system-ui, sans-serif; margin: 0; }
header { position: sticky; top: 0; background: #222; padding: 10px 16px; border-bottom: 1px solid #333; z-index: 1; }
header button { margin-left: 8px; }
main { display: flex; flex-wrap: wrap; gap: 12px; padding: 12px; }
.card { background: #202020; border: 2px solid #333; border-radius: 6px; padding: 8px; width: ${ZOOM * 2 + 8}px; }
.card.repeat { border-color: #2e7d32; } .card.possible { border-color: #c77700; }
.card img { display: block; max-width: 100%; margin: 6px 0; }
.head { font-size: 14px; } .gap { color: #999; margin-left: 6px; }
.meta { color: #aaa; margin-top: 2px; }
.labels { margin-top: 6px; } .labels button { padding: 4px 10px; margin-right: 6px; background: #333; color: #ddd; border: 1px solid #555; border-radius: 4px; cursor: pointer; }
.labels button.on[data-label="same-slide"] { background: #2e7d32; } .labels button.on[data-label="different"] { background: #8e2b2b; } .labels button.on[data-label="unsure"] { background: #7a6a00; }
</style></head>
<body>
<header>
  <b>Jam review</b> · detector v${DETECTOR_VERSION} · ${picks.length} pairs ·
  border: <span style="color:#4caf50">green = suggested repeat (not yet labeled)</span>, <span style="color:#ff9800">amber = possible, earlier labeled same slide</span> ·
  <span id="count"></span>
  <button id="download">Download labels CSV</button>
  <div style="margin-top:4px;color:#aaa">"Same slide (jam)" = one physical slide scanned again: in the 1:1 crops the grain, dust and scratches match, even if shifted. Bracketed or burst shots of the same scene are "Different photos". Labels are saved in this browser until you download them.</div>
</header>
<main>
${cards.join('\n')}
</main>
<script>
const storeKey = 'slidescan-jam-review-v${DETECTOR_VERSION}';
const labels = JSON.parse(localStorage.getItem(storeKey) || '{}');
const total = ${picks.length};
const count = document.getElementById('count');
function render() {
  document.querySelectorAll('.card').forEach((card) => {
    card.querySelectorAll('button').forEach((b) => b.classList.toggle('on', labels[card.dataset.key] === b.dataset.label));
  });
  count.textContent = Object.keys(labels).length + ' of ' + total + ' labeled';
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
  link.download = 'jam-review-labels.csv';
  link.click();
});
render();
</script>
</body></html>
`;
  const htmlPath = path.join(outDir, 'jam-review.html');
  fs.writeFileSync(htmlPath, html);
  return { html: htmlPath, count: picks.length };
}
