import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { Db } from '../db.js';
import { allRows } from '../db.js';
import { readSourceFile } from '../features/sourceFiles.js';
import { cullItems, type CullItem } from '../cull/cull.js';
import { describeOrientation } from './orientation.js';
import { blackTrimFor, buildLuts, decodeSource, renderSlide, totalInset, type DecodedSource, type EffectiveSettings } from './render.js';
import { resolveAll, type Resolved } from './renderRun.js';
import { runTool, SourceGuard } from './safety.js';
import { applyRawFit, fitRawToJpeg, softLut, type Box } from './tone.js';

/**
 * `tone-sheet` (evaluation only): about 40 slides marked Pending: tone, plus a few Keep
 * slides as controls, each shown five ways so a tone treatment can be chosen before
 * anything is changed. No setting, processed JPEG or source file is touched; images go
 * to <reports>/tone-sheet/. RAW files are copied out of the source (read-only) and
 * developed by LibRaw in a scratch folder under the cache, then the copies are deleted.
 */

export const TONE_VARIANTS = [
  { key: 'now', label: 'As now', note: 'the current processed JPEG' },
  { key: 'soft', label: 'Soft', note: 'JPEG, contrast reduced a little: shadows lifted, highlights pulled in' },
  { key: 'softer', label: 'Softer', note: 'JPEG, contrast reduced more' },
  { key: 'raw', label: 'RAW', note: 'developed from the RAW and fitted to the JPEG\'s own look; only highlights the JPEG clipped differ (rolled off instead)' },
  { key: 'rawsoft', label: 'RAW soft', note: 'the RAW version with the Soft curve as well' }
] as const;
export type ToneVariant = (typeof TONE_VARIANTS)[number]['key'];

export const SOFT = 0.35;
export const SOFTER = 0.7;
/** LibRaw's frame is 6024 × 4024; the camera JPEG is its middle 6000 × 4000. */
export const RAW_OFFSET = 12;
/** Long edge of the reduced source the variants are made from (fast, and still more than the 1200 px shown). */
const WORK_EDGE = 2400;
const SHOW_EDGE = 1200;

interface Candidate {
  x: Resolved;
  item: CullItem;
  group: 'tone' | 'control';
  strata: string[];
  hi: number;
  lo: number;
  luma: number;
}

function strataOf(hi: number, lo: number, luma: number): string[] {
  const out: string[] = [];
  if (hi >= 0.05) out.push('bright clipped');
  if (lo >= 0.05 || luma < 70) out.push('dark shadows');
  if (!out.length) out.push('other');
  return out;
}

/** Deterministic pick: tone slides by stratum, spread across batches, plus Keep controls. */
export function pickToneSample(cands: Candidate[], seed = 'tone-sheet-v1'): Candidate[] {
  const key = (c: Candidate) => createHash('sha256').update(`${seed}:${c.x.row.capture_id}`).digest('hex');
  const ordered = [...cands].sort((a, b) => key(a).localeCompare(key(b)));
  const spread = (list: Candidate[]) => {
    const byBatch = new Map<string, Candidate[]>();
    for (const c of list) byBatch.set(c.x.row.batch, [...(byBatch.get(c.x.row.batch) ?? []), c]);
    const queues = [...byBatch.values()];
    const out: Candidate[] = [];
    for (let i = 0; out.length < list.length; i++) for (const q of queues) if (q[i]) out.push(q[i]!);
    return out;
  };
  const chosen = new Map<string, Candidate>();
  const take = (list: Candidate[], n: number) => {
    let k = 0;
    for (const c of spread(list)) {
      if (k >= n) break;
      if (chosen.has(c.x.row.capture_id)) continue;
      chosen.set(c.x.row.capture_id, c);
      k++;
    }
  };
  const tone = ordered.filter((c) => c.group === 'tone');
  take(tone.filter((c) => c.strata.includes('bright clipped')), 14);
  take(tone.filter((c) => c.strata.includes('dark shadows')), 12);
  take(tone, 40 - chosen.size);
  take(ordered.filter((c) => c.group === 'control'), 8);
  return [...chosen.values()];
}

const reduce = async (src: DecodedSource, scale: number): Promise<DecodedSource> => {
  const width = Math.max(1, Math.round(src.width * scale));
  const height = Math.max(1, Math.round(src.height * scale));
  const data = await sharp(src.data, { raw: { width: src.width, height: src.height, channels: 3 } }).resize(width, height, { fit: 'fill' }).raw().toBuffer();
  return { data, width, height };
};

const applyLuts = (src: DecodedSource, luts: [Uint8Array, Uint8Array, Uint8Array]): DecodedSource => {
  const data = Buffer.alloc(src.data.length);
  for (let i = 0; i < data.length; i += 3) {
    data[i] = luts[0][src.data[i]!]!;
    data[i + 1] = luts[1][src.data[i + 1]!]!;
    data[i + 2] = luts[2][src.data[i + 2]!]!;
  }
  return { ...src, data };
};

function boxOf(e: EffectiveSettings, scale: number, w: number, h: number): Box {
  const xs = e.quad.map((p) => p.x * scale), ys = e.quad.map((p) => p.y * scale);
  const pad = (a: number, b: number) => (b - a) * 0.06;
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  return {
    x0: Math.max(0, Math.round(x0 + pad(x0, x1))),
    x1: Math.min(w, Math.round(x1 - pad(x0, x1))),
    y0: Math.max(0, Math.round(y0 + pad(y0, y1))),
    y1: Math.min(h, Math.round(y1 - pad(y0, y1)))
  };
}

/** Develop one RAW: copy it out of the source, check its hash, run LibRaw on the copy, read linear 16-bit RGB. */
async function developRaw(sourceRoot: string, scratch: string, rawRel: string, rawSha: string | null): Promise<{ data: Uint16Array; width: number; height: number }> {
  const bytes = await readSourceFile(sourceRoot, rawRel);
  if (rawSha && createHash('sha256').update(bytes).digest('hex') !== rawSha) throw new Error(`${rawRel} has changed since it was inventoried`);
  fs.mkdirSync(scratch, { recursive: true });
  const copy = path.join(scratch, 'input.ARW');
  const tiff = path.join(scratch, 'output.tiff');
  fs.writeFileSync(copy, bytes);
  try {
    // -4: linear 16-bit, no auto-brighten. -w: camera white balance. -o 1: sRGB primaries. -H 0: clip.
    const r = await runTool(sourceRoot, 'dcraw_emu', ['-w', '-o', '1', '-4', '-T', '-q', '3', '-H', '0', '-Z', tiff, copy], { cwd: scratch });
    if (r.code !== 0 || !fs.existsSync(tiff)) throw new Error(`dcraw_emu failed on ${rawRel}: ${r.stderr.trim()}`);
    const { data, info } = await sharp(tiff)
      .extract({ left: RAW_OFFSET, top: RAW_OFFSET, width: 6000, height: 4000 })
      .toColourspace('rgb16')
      .raw({ depth: 'ushort' })
      .toBuffer({ resolveWithObject: true });
    return { data: new Uint16Array(data.buffer, data.byteOffset, data.length / 2), width: info.width, height: info.height };
  } finally {
    fs.rmSync(copy, { force: true });
    fs.rmSync(tiff, { force: true });
  }
}

/** Share of the picture the JPEG clips (a channel ≥ 250) that the RAW version shows with detail (every channel ≤ 245). */
export function recoveredShare(jpeg: Buffer, raw: Buffer, w: number, box: Box): number {
  let n = 0, back = 0;
  for (let y = box.y0; y < box.y1; y += 2) {
    for (let x = box.x0; x < box.x1; x += 2) {
      const i = (y * w + x) * 3;
      n++;
      if (Math.max(jpeg[i]!, jpeg[i + 1]!, jpeg[i + 2]!) >= 250 && Math.max(raw[i]!, raw[i + 1]!, raw[i + 2]!) <= 245) back++;
    }
  }
  return n ? back / n : 0;
}

async function reduceRaw(raw: { data: Uint16Array; width: number; height: number }, width: number, height: number): Promise<Uint16Array> {
  // A Uint16Array input tells sharp the samples are 16-bit (a Buffer would be read as 8-bit).
  const out = await sharp(raw.data, { raw: { width: raw.width, height: raw.height, channels: 3 } })
    .resize(width, height, { fit: 'fill' })
    .raw({ depth: 'ushort' })
    .toBuffer();
  return new Uint16Array(out.buffer, out.byteOffset, out.length / 2);
}

export interface ToneSheetResult {
  html: string;
  slides: number;
  errors: string[];
}

export async function writeToneSheet(
  db: Db,
  options: { sourceRoot: string; reportsDir: string; onProgress?: (phase: string, done: number, total: number) => void }
): Promise<ToneSheetResult> {
  const items = new Map(cullItems(db).map((x) => [x.captureId, x]));
  const raws = new Map(
    allRows<{ capture_id: string; rel: string }>(db, 'SELECT c.capture_id, f.relative_path AS rel FROM captures c JOIN files f ON f.file_id = c.raw_file_id').map((r) => [r.capture_id, r.rel])
  );
  const cands: Candidate[] = [];
  for (const x of resolveAll(db)) {
    const item = items.get(x.row.capture_id);
    const stats = x.proposal?.stats;
    if (!item || !stats) continue;
    const group = item.status === 'pending' && item.tone ? 'tone' : item.status === 'keep' ? 'control' : null;
    if (!group) continue;
    cands.push({ x, item, group, strata: strataOf(stats.clippedHighlights, stats.clippedShadows, stats.meanLuma), hi: stats.clippedHighlights, lo: stats.clippedShadows, luma: stats.meanLuma });
  }
  const sample = pickToneSample(cands);
  sample.sort((a, b) => (a.group === b.group ? a.x.row.batch.localeCompare(b.x.row.batch) || a.x.row.stem.localeCompare(b.x.row.stem) : a.group === 'tone' ? -1 : 1));

  const dir = path.join(options.reportsDir, 'tone-sheet');
  const imgDir = path.join(dir, 'img');
  const scratch = path.join(options.reportsDir, 'cache', 'tone-raw');
  fs.mkdirSync(imgDir, { recursive: true });
  const guard = new SourceGuard(options.sourceRoot, [...new Set(sample.map((c) => c.x.row.batch))]);
  const errors: string[] = [];
  const rows: Array<{ c: Candidate; id: string; headroom: number | null }> = [];
  const soft = softLut(SOFT), softer = softLut(SOFTER);

  for (const [n, c] of sample.entries()) {
    options.onProgress?.('tone sheet', n, sample.length);
    const x = c.x;
    const id = `${x.row.batch}-${x.row.stem}`.replace(/[^A-Za-z0-9._-]/g, '_');
    try {
      const jpeg = await readSourceFile(options.sourceRoot, x.row.relative_path);
      if (createHash('sha256').update(jpeg).digest('hex') !== x.row.jpeg_sha256) throw new Error('camera JPEG changed since it was inventoried');
      const full = await decodeSource(jpeg);
      // Measure the black trim once, untoned, so lifting shadows can't change the crop.
      const trim = await blackTrimFor(full, x.effective);
      const scale = WORK_EDGE / Math.max(full.width, full.height);
      const small = await reduce(full, scale);
      const e: EffectiveSettings = {
        ...x.effective,
        quad: x.effective.quad.map((p) => ({ x: p.x * scale, y: p.y * scale })),
        autoTrim: false,
        inset: totalInset(trim, x.effective.inset),
        corrections: null
      };
      const corr = buildLuts(x.effective.corrections);
      const compose = (lut: Uint8Array | null) => corr.map((l) => (lut ? l.map((v) => lut[v]!) : l)) as [Uint8Array, Uint8Array, Uint8Array];
      const write = async (variant: ToneVariant, src: DecodedSource) => {
        const out = await renderSlide(src, e, { maxEdge: SHOW_EDGE, quality: 88 });
        fs.writeFileSync(path.join(imgDir, `${id}-${variant}.jpg`), out.jpeg);
      };
      await write('now', applyLuts(small, compose(null)));
      await write('soft', applyLuts(small, compose(soft)));
      await write('softer', applyLuts(small, compose(softer)));

      let headroom: number | null = null;
      const rawRel = raws.get(x.row.capture_id);
      if (rawRel) {
        const box = boxOf(e, 1, small.width, small.height);
        const raw = await developRaw(options.sourceRoot, scratch, rawRel, x.row.arw_sha256);
        const lin = await reduceRaw(raw, small.width, small.height);
        // Fit to the JPEG before any correction, so the RAW version starts from the same look.
        const fit = fitRawToJpeg(lin, small.data, small.width, box);
        headroom = recoveredShare(small.data, applyRawFit(lin, fit), small.width, box);
        const rawSrc: DecodedSource = { data: applyRawFit(lin, fit), width: small.width, height: small.height };
        await write('raw', applyLuts(rawSrc, compose(null)));
        await write('rawsoft', applyLuts(rawSrc, compose(soft)));
      }
      rows.push({ c, id, headroom });
    } catch (err) {
      errors.push(`${x.row.batch}/${x.row.stem}: ${(err as Error).message}`);
    }
    guard.check();
  }
  options.onProgress?.('tone sheet', sample.length, sample.length);
  fs.rmSync(scratch, { recursive: true, force: true });

  const html = toneSheetHtml(rows);
  const htmlPath = path.join(dir, 'tone-sheet.html');
  fs.writeFileSync(htmlPath, html);
  return { html: htmlPath, slides: rows.length, errors };
}

const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);

function toneSheetHtml(rows: Array<{ c: Candidate; id: string; headroom: number | null }>): string {
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const body = rows
    .map(({ c, id, headroom }, i) => {
      const name = `${c.x.row.batch}/${c.x.row.stem}`;
      const facts = [
        c.group === 'tone' ? 'Pending: tone' : 'Keep (control)',
        c.strata.join(', '),
        `clipped bright ${pct(c.hi)}, dark ${pct(c.lo)}`,
        headroom !== null ? (headroom >= 0.001 ? `RAW brings back ${pct(headroom)} of the picture` : 'RAW: nothing to bring back') : 'no RAW',
        describeOrientation(c.item.orientation)
      ];
      const cells = TONE_VARIANTS.map(
        (v, k) => `<figure data-v="${v.key}"><img loading="lazy" src="img/${id}-${v.key}.jpg" alt="${esc(v.label)}" data-row="${i}" data-k="${k}"><figcaption>
<label><input type="radio" name="r${i}" value="${v.key}"> ${k + 1} ${esc(v.label)}</label></figcaption></figure>`
      ).join('');
      return `<section class="row ${c.group}" data-name="${esc(name)}" data-i="${i}"><h3>${i + 1}. ${esc(name)} <small>${esc(facts.join(' · '))}</small>
<label class="none"><input type="radio" name="r${i}" value="none-better"> no preference</label></h3><div class="cells">${cells}</div></section>`;
    })
    .join('\n');
  const legend = TONE_VARIANTS.map((v, k) => `<li><b>${k + 1} ${esc(v.label)}</b>: ${esc(v.note)}</li>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>SlideScan — tone calibration</title>
<style>
body{font:14px -apple-system,system-ui,sans-serif;margin:0;background:#1e1f22;color:#ddd}
header{position:sticky;top:0;z-index:2;background:#2a2b2f;padding:10px 16px;border-bottom:1px solid #3a3b40}
header p{margin:4px 0;color:#bbb} header ul{margin:4px 0;padding-left:20px;color:#bbb}
button{font:inherit;padding:3px 10px;border-radius:4px;border:1px solid #666;background:#3a3b40;color:#eee;cursor:pointer}
.row{padding:10px 16px;border-bottom:1px solid #333} .row.control{background:#23262b}
.row h3{margin:0 0 6px;font-size:14px;font-weight:600} .row h3 small{font-weight:400;color:#999;margin-left:6px}
.row .none{float:right;font-weight:400;color:#aaa;font-size:13px}
.cells{display:grid;grid-template-columns:repeat(5,1fr);gap:8px}
figure{margin:0} figure img{width:100%;aspect-ratio:3/2;object-fit:contain;background:#000;cursor:zoom-in;display:block}
figcaption{font-size:13px;padding:3px 0;color:#ccc} figcaption label{cursor:pointer}
figure.picked img{outline:3px solid #4caf50}
#tally{color:#9fd49f}
#zoom{position:fixed;inset:0;background:#000;display:none;z-index:5;align-items:center;justify-content:center;flex-direction:column}
#zoom.on{display:flex} #zoom img{max-width:100vw;max-height:calc(100vh - 40px);object-fit:contain}
#zoom div{height:40px;line-height:40px;color:#ddd}
</style></head><body>
<header><b>Tone calibration</b> — evaluation only: no setting or processed JPEG has been changed.
<p>${rows.filter((r) => r.c.group === 'tone').length} slides you marked Pending: tone, then ${rows.filter((r) => r.c.group === 'control').length} Keep slides as controls (shaded), to see whether a gentler tone suits slides in general. For each row, pick the version you like best.</p>
<ul>${legend}</ul>
<p>Click a picture to see it large; in the large view ← → switch between the five versions, 1–5 picks one, ↑ ↓ go to the previous or next slide, Esc closes. Choices are saved in this browser. <span id="tally"></span> <button id="copy">Copy choices</button></p>
</header>
${body}
<div id="zoom"><img alt=""><div></div></div>
<script>
const KEYS=${JSON.stringify(TONE_VARIANTS.map((v) => v.key))}, LABELS=${JSON.stringify(TONE_VARIANTS.map((v) => v.label))};
const rows=[...document.querySelectorAll('.row')]; const store='slidescan-tone-sheet-v1';
const saved=JSON.parse(localStorage.getItem(store)||'{}');
function mark(){const counts={};let n=0;for(const r of rows){const name=r.dataset.name;const v=saved[name];
 r.querySelectorAll('figure').forEach(f=>f.classList.toggle('picked',f.dataset.v===v));
 r.querySelectorAll('input').forEach(i=>i.checked=i.value===v); if(v){n++;const g=r.classList.contains('control')?'control':'tone';counts[g+': '+v]=(counts[g+': '+v]||0)+1;}}
 document.getElementById('tally').textContent=n+' of '+rows.length+' chosen. '+Object.entries(counts).map(([k,c])=>k+' '+c).join(', ');}
function pick(i,v){saved[rows[i].dataset.name]=v;localStorage.setItem(store,JSON.stringify(saved));mark();}
document.addEventListener('change',e=>{const t=e.target;if(t.type==='radio'){pick(Number(t.name.slice(1)),t.value);}});
const zoom=document.getElementById('zoom'),zimg=zoom.querySelector('img'),zcap=zoom.querySelector('div');let zr=0,zk=0;
function show(){const r=rows[zr];zimg.src=r.querySelectorAll('figure img')[zk].src;const v=saved[r.dataset.name];
 zcap.textContent=(zr+1)+'. '+r.dataset.name+' — '+(zk+1)+' '+LABELS[zk]+(v?'   (chosen: '+(LABELS[KEYS.indexOf(v)]||v)+')':'');}
document.addEventListener('click',e=>{const t=e.target;if(t.tagName==='IMG'&&t.dataset.row){zr=Number(t.dataset.row);zk=Number(t.dataset.k);zoom.classList.add('on');show();}else if(zoom.contains(t))zoom.classList.remove('on');});
document.addEventListener('keydown',e=>{if(!zoom.classList.contains('on'))return;
 if(e.key==='Escape')zoom.classList.remove('on');else if(e.key==='ArrowRight'){zk=(zk+1)%5;show();}else if(e.key==='ArrowLeft'){zk=(zk+4)%5;show();}
 else if(e.key==='ArrowDown'&&zr<rows.length-1){zr++;show();rows[zr].scrollIntoView({block:'center'});}else if(e.key==='ArrowUp'&&zr>0){zr--;show();rows[zr].scrollIntoView({block:'center'});}
 else if(/^[1-5]$/.test(e.key)){pick(zr,KEYS[Number(e.key)-1]);show();}else return; e.preventDefault();});
document.getElementById('copy').onclick=()=>{const lines=['slide,group,choice'];for(const r of rows)lines.push(r.dataset.name+','+(r.classList.contains('control')?'control':'tone')+','+(saved[r.dataset.name]||''));
 navigator.clipboard.writeText(lines.join('\\n')).then(()=>{document.getElementById('copy').textContent='Copied';});};
mark();
</script></body></html>`;
}
