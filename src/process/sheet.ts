import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { Db } from '../db.js';
import { allRows } from '../db.js';
import type { Point } from '../features/geometry.js';
import { SIDES, windowPoint, type Side } from './crop.js';
import { describeOrientation } from './orientation.js';
import { PROCESSOR_VERSION } from './render.js';
import { analysisPath } from './analysis.js';
import { loadSource, previewFile, resolveAll, runRender, type Resolved } from './renderRun.js';

/**
 * Stage B checkpoint: a comparison sheet of about 100 slides, stratified by correction
 * type, crop class, orientation evidence and batch. For each slide:
 * - the straightened original, with the detected window (dashed) and the output crop drawn;
 * - the processed preview (hover: corrections off, to judge their strength);
 * - two 1:1 corners of the full-size output, to judge the inset;
 * - what was applied and why.
 * Full-size outputs are rendered through the normal pipeline (runRender), so the sheet
 * shows exactly what Stage E would produce.
 */

export const SHEET_SIZE = 100;

export function sheetStrata(x: Resolved): string[] {
  const out: string[] = [];
  const c = x.effective.corrections;
  const p = x.proposal;
  if (!c) out.push('no corrections');
  else {
    if (p?.gains) out.push('faded');
    if ((p?.exposureEv ?? 0) > 0) out.push('dark');
    if ((p?.exposureEv ?? 0) < 0) out.push('bright');
    if (!p?.gains && !p?.exposureEv) out.push('levels only');
  }
  if (x.crop.class !== 'confident') out.push(`crop ${x.crop.class}`);
  const black = x.crop.inset && 'black' in x.crop.inset ? (x.crop.inset as { black: Record<string, number> }).black : null;
  if (black && SIDES.some((s) => (black[s] ?? 0) >= 0.039)) out.push('large black trim');
  if (x.suggestion.mirrorEvidence) out.push('mirror (text)');
  if (x.effective.orientationSource === 'suggestion' && !x.suggestion.confident) out.push('orientation unsure');
  if ((p?.restoration.length ?? 0) > 0) out.push('restoration candidate');
  return out;
}

const QUOTAS: Array<[string, number]> = [
  ['faded', 12],
  ['dark', 10],
  ['bright', 8],
  ['levels only', 10],
  ['no corrections', 8],
  ['crop uncertain', 10],
  ['crop cut-off', 10],
  ['large black trim', 8],
  ['mirror (text)', 6],
  ['orientation unsure', 8],
  ['restoration candidate', 8]
];

/** Deterministic, stratified pick: quotas per stratum, spread across batches, topped up at random. */
export function pickSheetSample(all: Resolved[], size = SHEET_SIZE, seed = 'stage-b-sheet-v1'): Resolved[] {
  const key = (x: Resolved) => createHash('sha256').update(`${seed}:${x.row.capture_id}`).digest('hex');
  const ordered = [...all].sort((a, b) => key(a).localeCompare(key(b)));
  const chosen = new Map<string, Resolved>();
  const spread = (list: Resolved[]) => {
    // Round-robin over batches so one batch doesn't fill a stratum.
    const byBatch = new Map<string, Resolved[]>();
    for (const x of list) byBatch.set(x.row.batch, [...(byBatch.get(x.row.batch) ?? []), x]);
    const queues = [...byBatch.values()];
    const out: Resolved[] = [];
    for (let i = 0; out.length < list.length; i++) for (const q of queues) if (q[i]) out.push(q[i]!);
    return out;
  };
  for (const [stratum, quota] of QUOTAS) {
    let n = 0;
    for (const x of spread(ordered.filter((y) => sheetStrata(y).includes(stratum)))) {
      if (n >= quota || chosen.size >= size) break;
      if (chosen.has(x.row.capture_id)) continue;
      chosen.set(x.row.capture_id, x);
      n++;
    }
  }
  for (const x of spread(ordered)) {
    if (chosen.size >= size) break;
    chosen.set(x.row.capture_id, x);
  }
  return [...chosen.values()].sort((a, b) => a.row.batch.localeCompare(b.row.batch) || a.row.stem.localeCompare(b.row.stem));
}

/** Source point → analysis-image pixel (the inverse of the straightening in analysis.ts). */
function toAnalysis(x: Resolved, w: number, h: number): (p: Point) => Point {
  const corners = JSON.parse(x.row.corners_json) as Point[];
  const cx = corners.reduce((s, c) => s + c.x, 0) / 4;
  const cy = corners.reduce((s, c) => s + c.y, 0) / 4;
  const t = (x.row.angle * Math.PI) / 180;
  const rectW = x.row.slide_width * 1.08;
  const rectH = x.row.slide_height * 1.08;
  return (p) => {
    const dx = p.x - cx, dy = p.y - cy;
    const u = dx * Math.cos(t) + dy * Math.sin(t);
    const v = -dx * Math.sin(t) + dy * Math.cos(t);
    return { x: (u / rectW + 0.5) * w, y: (v / rectH + 0.5) * h };
  };
}

async function originalWithOverlay(cacheDir: string, x: Resolved, file: string, inset: Record<Side, number>): Promise<void> {
  const src = analysisPath(cacheDir, x.row.jpeg_sha256);
  const meta = await sharp(src).metadata();
  const w = meta.width!, h = meta.height!;
  const map = toAnalysis(x, w, h);
  const poly = (pts: Point[]) => pts.map(map).map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const i = inset;
  const q = x.effective.quad;
  const cropped = [
    windowPoint(q, i.left, i.top),
    windowPoint(q, 1 - i.right, i.top),
    windowPoint(q, 1 - i.right, 1 - i.bottom),
    windowPoint(q, i.left, 1 - i.bottom)
  ];
  const detected = x.crop.detected ?? x.crop.quad;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <polygon points="${poly(detected)}" fill="none" stroke="#ffffff" stroke-width="1.5" stroke-dasharray="6 4" opacity="0.8"/>
    <polygon points="${poly(cropped)}" fill="none" stroke="#3ddc84" stroke-width="2"/>
  </svg>`;
  await sharp(src).composite([{ input: Buffer.from(svg) }]).jpeg({ quality: 85 }).toFile(file);
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const pct = (v: number) => `${(v * 100).toFixed(1)}%`;

export interface SheetOptions {
  sourceRoot: string;
  processedDir: string;
  reportsDir: string;
  size?: number;
  /** Output folder under <reports>/process/ and the page name and title (default: the stage B sheet). */
  dir?: string;
  name?: string;
  title?: string;
  intro?: string;
  /** Sample seed: a different seed picks different slides in the same strata. */
  seed?: string;
  onProgress?: (phase: string, done: number, total: number) => void;
}

export async function writeComparisonSheet(db: Db, options: SheetOptions): Promise<{ html: string; slides: number; rendered: number; errors: string[] }> {
  const cacheDir = path.join(options.reportsDir, 'cache');
  const outDir = path.join(options.reportsDir, 'process', options.dir ?? 'sheet');
  const imgDir = path.join(outDir, 'img');
  fs.rmSync(imgDir, { recursive: true, force: true }); // only our own sheet images
  fs.mkdirSync(imgDir, { recursive: true });
  const sample = pickSheetSample(resolveAll(db), options.size ?? SHEET_SIZE, options.seed);

  // Full-size outputs through the normal, incremental pipeline.
  const run = await runRender(db, {
    sourceRoot: options.sourceRoot,
    processedDir: options.processedDir,
    ids: sample.map((x) => x.row.capture_id),
    onProgress: (d, t) => options.onProgress?.('render', d, t)
  });
  const outputs = new Map(
    allRows<{ capture_id: string; output_path: string; width: number; height: number; bytes: number; settings_json: string }>(
      db,
      'SELECT capture_id, output_path, width, height, bytes, settings_json FROM processed_outputs'
    ).map((r) => [r.capture_id, r])
  );

  const cards: string[] = [];
  const counts = new Map<string, number>();
  const errors = [...run.errors];
  let done = 0;
  for (const x of sample) {
    const base = `${x.row.batch.replace(/[^A-Za-z0-9-]/g, '_')}-${x.row.stem}`;
    try {
      const out = outputs.get(x.row.capture_id);
      if (!out) throw new Error('no output rendered');
      const source = await loadSource(options.sourceRoot, x.row);
      fs.copyFileSync(await previewFile(cacheDir, source, x), path.join(imgDir, `${base}-auto.jpg`));
      fs.copyFileSync(await previewFile(cacheDir, source, x, { ...x.effective, corrections: null }), path.join(imgDir, `${base}-off.jpg`));
      const full = path.join(options.processedDir, out.output_path);
      const cw = Math.min(420, out.width), ch = Math.min(300, out.height);
      await sharp(full).extract({ left: 0, top: 0, width: cw, height: ch }).jpeg({ quality: 90 }).toFile(path.join(imgDir, `${base}-tl.jpg`));
      await sharp(full).extract({ left: out.width - cw, top: out.height - ch, width: cw, height: ch }).jpeg({ quality: 90 }).toFile(path.join(imgDir, `${base}-br.jpg`));

      const strata = sheetStrata(x);
      for (const s of strata) counts.set(s, (counts.get(s) ?? 0) + 1);
      const e = x.effective;
      const applied = JSON.parse(out.settings_json) as { blackTrim?: Record<string, number>; totalInset?: Record<string, number> };
      const insetText = SIDES.map((s) => {
        const total = applied.totalInset?.[s] ?? e.inset[s];
        const black = applied.blackTrim?.[s] ?? 0;
        return `${s} ${pct(total)}${black > 0 ? ` (black ${pct(black)})` : ''}`;
      }).join(', ');
      await originalWithOverlay(cacheDir, x, path.join(imgDir, `${base}-orig.jpg`), (applied.totalInset as Record<Side, number> | undefined) ?? e.inset);
      const orient = `${describeOrientation(e.orientation)} — ${e.orientationSource === 'person' ? 'your label' : `${x.suggestion.basis}${x.suggestion.confident ? ', confident' : ', unsure'}`}`;
      const corr = e.corrections ? [...(x.proposal?.reasons ?? [])] : ['none'];
      const flags = [...(x.proposal?.restoration ?? []).map((r) => `restoration: ${r}`), ...x.crop.reasons];
      cards.push(`<section class="card" data-strata="${esc(strata.join('|'))}">
  <h2>${esc(x.row.batch)} / ${esc(x.row.stem)} <span class="tags">${strata.map((s) => `<span>${esc(s)}</span>`).join('')}</span></h2>
  <div class="row">
    <figure><img loading="lazy" src="img/${base}-orig.jpg"><figcaption>Original, straightened. Dashed: detected window. Green: output crop.</figcaption></figure>
    <figure><img loading="lazy" class="proc" src="img/${base}-auto.jpg" data-auto="img/${base}-auto.jpg" data-off="img/${base}-off.jpg">
      <figcaption>Processed (hover: corrections off) · <a href="${esc(new URL(`file://${full}`).href)}">full size</a> ${out.width}×${out.height}, ${(out.bytes / 1e6).toFixed(1)} MB</figcaption></figure>
  </div>
  <div class="row corners"><figure><img loading="lazy" src="img/${base}-tl.jpg"><figcaption>Top-left at 1:1</figcaption></figure>
    <figure><img loading="lazy" src="img/${base}-br.jpg"><figcaption>Bottom-right at 1:1</figcaption></figure></div>
  <dl><dt>Orientation</dt><dd>${esc(orient)}</dd>
    <dt>Crop</dt><dd>${esc(e.cropClass)}; inset ${esc(insetText)}</dd>
    <dt>Corrections</dt><dd>${esc(corr.join('; ') || 'levels unchanged')}</dd>
    ${flags.length ? `<dt>Notes</dt><dd>${esc(flags.join('; '))}</dd>` : ''}</dl>
</section>`);
    } catch (error) {
      errors.push(`${x.row.relative_path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    options.onProgress?.('sheet', ++done, sample.length);
  }

  const filterButtons = ['all', ...QUOTAS.map(([s]) => s)]
    .map((s) => `<button data-f="${esc(s)}">${esc(s)}${s === 'all' ? ` (${cards.length})` : ` (${counts.get(s) ?? 0})`}</button>`)
    .join('');
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>SlideScan ${esc(options.title ?? 'Stage B comparison sheet')}</title>
<style>
body{font:14px -apple-system,system-ui,sans-serif;margin:0;background:#1c1c1e;color:#e5e5e7}
header{position:sticky;top:0;background:#2c2c2e;padding:10px 16px;z-index:2;border-bottom:1px solid #444}
header h1{font-size:17px;margin:0 0 6px} header p{margin:4px 0;color:#aaa}
button{background:#3a3a3c;color:#eee;border:1px solid #555;border-radius:4px;padding:3px 8px;margin:2px;cursor:pointer}
button.on{background:#0a84ff;border-color:#0a84ff}
.card{border-bottom:1px solid #3a3a3c;padding:14px 16px}
.card h2{font-size:15px;margin:0 0 8px}
.tags span{font-size:11px;font-weight:normal;background:#48484a;border-radius:3px;padding:1px 5px;margin-left:5px}
.row{display:flex;gap:12px;align-items:flex-start;flex-wrap:wrap}
figure{margin:0} figure img{max-width:640px;max-height:520px;display:block;background:#000}
.corners img{max-width:420px}
figcaption{font-size:12px;color:#aaa;margin-top:3px} a{color:#64d2ff}
dl{display:grid;grid-template-columns:110px 1fr;gap:2px 10px;margin:8px 0 0;font-size:13px} dt{color:#aaa}
</style></head><body>
<header><h1>${esc(options.title ?? 'Stage B comparison sheet')} — ${cards.length} slides</h1>
<p>${options.intro ?? `Rendered from the camera JPEGs by the stage B renderer (processor v${PROCESSOR_VERSION}). Hover a processed image to see it with corrections off.
Judge: the look, the inset (corners at 1:1) and the correction strength.`}</p>
<div>${filterButtons}</div></header>
${cards.join('\n')}
<script>
document.querySelectorAll('img.proc').forEach(function(i){i.addEventListener('mouseenter',function(){i.src=i.dataset.off});i.addEventListener('mouseleave',function(){i.src=i.dataset.auto});});
document.querySelectorAll('header button').forEach(function(b){b.addEventListener('click',function(){
  document.querySelectorAll('header button').forEach(function(x){x.classList.toggle('on',x===b)});
  var f=b.dataset.f;document.querySelectorAll('.card').forEach(function(c){c.style.display=(f==='all'||c.dataset.strata.split('|').indexOf(f)>=0)?'':'none'});});});
</script></body></html>`;
  const file = path.join(outDir, `${options.name ?? 'stage-b-sheet'}.html`);
  fs.writeFileSync(file, html);
  return { html: file, slides: cards.length, rendered: run.rendered, errors };
}
