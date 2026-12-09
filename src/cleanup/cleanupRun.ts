import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { Db } from '../db.js';
import { allRows } from '../db.js';
import { cullItems, type CullItem } from '../cull/cull.js';
import { OUTPUT_QUALITY } from '../process/render.js';
import { assertOutsideSource } from '../process/safety.js';
import { removeSpecks, type Speck } from './specks.js';

/**
 * `cleanup-run`: speck removal for the slides marked Pending: cleanup.
 *
 * Reads each processed JPEG (checked against its recorded SHA-256), fills the specks it
 * finds, and writes the result to the cleaned folder under the same relative path, keeping
 * the processed JPEG's XMP (capture identity) and encoding (quality 92, 4:4:4, sRGB). The
 * processed JPEG and the source are never written. Then a review sheet,
 * <reports>/cleanup/cleanup-sheet.html: each slide after and before, the specks marked, and
 * two 1:1 crops, with a choice per slide (use cleaned / keep as is / needs hand fix).
 * A slide already cleaned from the same processed JPEG with the same version is skipped.
 */

export const CLEANUP_VERSION = 'specks-2';
const SHOW_EDGE = 1400;
const CROP = { width: 640, height: 427 };

export interface CleanupEntry {
  captureId: string;
  name: string;
  outputPath: string;
  processedSha: string;
  cleanedSha: string;
  version: string;
  width: number;
  height: number;
  specks: number;
  healed: number;
  changed: number;
  density: number;
  smoothShare: number;
  crops: Array<{ left: number; top: number }>;
}

export interface CleanupResult {
  considered: number;
  cleaned: number;
  current: number;
  errors: string[];
  html: string;
  seconds: number;
}

const idOf = (x: CullItem) => `${x.batch}-${x.stem}`.replace(/[^A-Za-z0-9._-]/g, '_');

/** Up to two crop windows, each where the specks are densest, not overlapping. */
export function pickCrops(specks: Array<Pick<Speck, 'x' | 'y'>>, width: number, height: number, n = 2): Array<{ left: number; top: number }> {
  const cw = Math.min(CROP.width, width), ch = Math.min(CROP.height, height);
  const place = (cx: number, cy: number) => ({
    left: Math.max(0, Math.min(width - cw, Math.round(cx - cw / 2))),
    top: Math.max(0, Math.min(height - ch, Math.round(cy - ch / 2)))
  });
  const out: Array<{ left: number; top: number }> = [];
  // Sample candidate centers so a slide with thousands of specks stays quick.
  const step = Math.max(1, Math.floor(specks.length / 400));
  for (let k = 0; k < n; k++) {
    let best: { left: number; top: number } | null = null, bestCount = -1;
    for (let i = 0; i < specks.length; i += step) {
      const c = place(specks[i]!.x, specks[i]!.y);
      if (out.some((o) => Math.abs(o.left - c.left) < cw && Math.abs(o.top - c.top) < ch)) continue;
      let count = 0;
      for (const s of specks) if (s.x >= c.left && s.x < c.left + cw && s.y >= c.top && s.y < c.top + ch) count++;
      if (count > bestCount) (bestCount = count, best = c);
    }
    if (!best) break;
    out.push(best);
  }
  if (!out.length) out.push(place(width / 2, height / 2));
  return out;
}

function marksSvg(specks: Speck[], width: number, height: number, scale: number): Buffer {
  const w = Math.round(width * scale), h = Math.round(height * scale);
  const circles = specks
    .map((s) => `<circle cx="${(s.x * scale).toFixed(1)}" cy="${(s.y * scale).toFixed(1)}" r="${Math.max(3, Math.sqrt(s.area) * scale + 2).toFixed(1)}"/>`)
    .join('');
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><g fill="none" stroke="#ff2a2a" stroke-width="1.5">${circles}</g></svg>`);
}

export async function runCleanup(
  db: Db,
  options: {
    sourceRoot: string;
    processedDir: string;
    cleanedDir: string;
    reportsDir: string;
    ids?: string[];
    force?: boolean;
    onProgress?: (done: number, total: number) => void;
  }
): Promise<CleanupResult> {
  const started = Date.now();
  const wanted = options.ids ? new Set(options.ids) : null;
  const items = cullItems(db).filter((x) => x.status === 'pending' && x.cleanup && (!wanted || wanted.has(x.captureId)));
  const dir = path.join(options.reportsDir, 'cleanup');
  const imgDir = path.join(dir, 'img');
  fs.mkdirSync(imgDir, { recursive: true });
  const jsonPath = path.join(dir, 'cleanup.json');
  const saved = new Map<string, CleanupEntry>(
    fs.existsSync(jsonPath) ? (JSON.parse(fs.readFileSync(jsonPath, 'utf-8')) as CleanupEntry[]).map((e) => [e.captureId, e]) : []
  );
  const isCurrent = (x: CullItem) => {
    const e = saved.get(x.captureId);
    if (options.force || !e || e.version !== CLEANUP_VERSION || e.processedSha !== x.outputSha) return false;
    return fs.existsSync(path.join(options.cleanedDir, e.outputPath)) && fs.existsSync(path.join(imgDir, `${idOf(x)}-after.jpg`));
  };
  const todo = items.filter((x) => !isCurrent(x));
  const errors: string[] = [];
  // A cleaned JPEG registered as a slide's display (cleanup-accept) is never overwritten, --force or not.
  const registered = new Set(allRows<{ path: string }>(db, `SELECT path FROM display_replacements WHERE kind = 'cleaned'`).map((r) => r.path));
  let cleaned = 0;
  const save = () => fs.writeFileSync(jsonPath, JSON.stringify([...saved.values()], null, 1));

  for (const [n, x] of todo.entries()) {
    options.onProgress?.(n, todo.length);
    const name = `${x.batch}/${x.stem}`;
    try {
      if (registered.has(x.outputPath)) throw new Error('its cleaned JPEG is registered as the slide\'s display, so it is not overwritten (display-unregister first to clean it again)');
      if (x.orientation !== x.renderedOrientation) throw new Error('orientation changed since it was rendered: run process-render first');
      const input = fs.readFileSync(path.join(options.processedDir, x.outputPath));
      if (createHash('sha256').update(input).digest('hex') !== x.outputSha) throw new Error('processed JPEG differs from the one recorded: run process-render first');
      const meta = await sharp(input).metadata();
      const { data, info } = await sharp(input).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
      const { width, height } = info;
      const r = removeSpecks(data, width, height);

      let image = sharp(r.rgb, { raw: { width, height, channels: 3 } }).withExif({ IFD0: { Orientation: '1' } }).withIccProfile('srgb');
      if (meta.xmp) image = image.withXmp(meta.xmp.toString('utf-8'));
      const jpeg = await image.jpeg({ quality: OUTPUT_QUALITY, chromaSubsampling: '4:4:4' }).toBuffer();
      const target = path.join(options.cleanedDir, x.outputPath);
      assertOutsideSource(options.sourceRoot, target);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const temp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`);
      fs.writeFileSync(temp, jpeg);
      fs.renameSync(temp, target);

      // Review images.
      const id = idOf(x);
      const raw = { raw: { width, height, channels: 3 as const } };
      const scale = Math.min(1, SHOW_EDGE / Math.max(width, height));
      const small = (buf: Buffer) => sharp(buf, raw).resize(Math.round(width * scale), Math.round(height * scale), { fit: 'fill' });
      await small(r.rgb).jpeg({ quality: 82 }).toFile(path.join(imgDir, `${id}-after.jpg`));
      await small(data).jpeg({ quality: 82 }).toFile(path.join(imgDir, `${id}-before.jpg`));
      const beforeSmall = await small(data).raw().toBuffer();
      await sharp(beforeSmall, { raw: { width: Math.round(width * scale), height: Math.round(height * scale), channels: 3 } })
        .composite([{ input: marksSvg(r.result.specks, width, height, scale), left: 0, top: 0 }])
        .jpeg({ quality: 75 })
        .toFile(path.join(imgDir, `${id}-marks.jpg`));
      const crops = pickCrops(r.result.specks, width, height);
      for (const [k, c] of crops.entries()) {
        const ex = { ...c, width: Math.min(CROP.width, width), height: Math.min(CROP.height, height) };
        await sharp(data, raw).extract(ex).jpeg({ quality: 88 }).toFile(path.join(imgDir, `${id}-c${k}b.jpg`));
        await sharp(r.rgb, raw).extract(ex).jpeg({ quality: 88 }).toFile(path.join(imgDir, `${id}-c${k}a.jpg`));
      }

      saved.set(x.captureId, {
        captureId: x.captureId,
        name,
        outputPath: x.outputPath,
        processedSha: x.outputSha,
        cleanedSha: createHash('sha256').update(jpeg).digest('hex'),
        version: CLEANUP_VERSION,
        width,
        height,
        specks: r.result.specks.length,
        healed: r.healed,
        changed: r.changed,
        density: r.result.density,
        smoothShare: r.result.smoothShare,
        crops
      });
      cleaned++;
      if (cleaned % 10 === 0) save();
    } catch (err) {
      errors.push(`${name}: ${(err as Error).message}`);
    }
  }
  options.onProgress?.(todo.length, todo.length);
  save();

  const rows = items.map((x) => ({ x, e: saved.get(x.captureId) })).filter((r): r is { x: CullItem; e: CleanupEntry } => !!r.e && r.e.version === CLEANUP_VERSION);
  rows.sort((a, b) => b.e.density - a.e.density || a.e.name.localeCompare(b.e.name));
  const html = path.join(dir, 'cleanup-sheet.html');
  fs.writeFileSync(html, sheetHtml(rows));
  return { considered: items.length, cleaned, current: items.length - todo.length, errors, html, seconds: (Date.now() - started) / 1000 };
}

const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);

export const CLEANUP_CHOICES = [
  { key: 'cleaned', label: 'Use cleaned' },
  { key: 'asis', label: 'Keep as is' },
  { key: 'hand', label: 'Needs hand fix' }
] as const;

function sheetHtml(rows: Array<{ x: CullItem; e: CleanupEntry }>): string {
  const body = rows
    .map(({ x, e }, i) => {
      const id = idOf(x);
      const views = [
        { a: `img/${id}-after.jpg`, b: `img/${id}-before.jpg`, m: `img/${id}-marks.jpg`, label: 'Whole slide' },
        ...e.crops.map((_, k) => ({ a: `img/${id}-c${k}a.jpg`, b: `img/${id}-c${k}b.jpg`, m: '', label: `1:1 crop ${k + 1}` }))
      ];
      const cells = views
        .map(
          (v, k) =>
            `<figure><img loading="lazy" src="${v.a}" data-a="${v.a}" data-b="${v.b}" data-m="${v.m}" data-row="${i}" data-k="${k}" alt=""><figcaption>${esc(v.label)}</figcaption></figure>`
        )
        .join('');
      const radios = CLEANUP_CHOICES.map((c, k) => `<label><input type="radio" name="r${i}" value="${c.key}"> ${k + 1} ${esc(c.label)}</label>`).join(' ');
      const facts = `${e.specks.toLocaleString()} specks filled · ${Math.round(e.density).toLocaleString()} per MP of smooth area${x.tone ? ' · also Pending: tone' : ''}`;
      return `<section class="row" data-name="${esc(e.name)}" data-i="${i}"><h3>${i + 1}. ${esc(e.name)} <small>${esc(facts)}</small><span class="pick">${radios}</span></h3><div class="cells">${cells}</div></section>`;
    })
    .join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>SlideScan — speck cleanup</title>
<style>
body{font:14px -apple-system,system-ui,sans-serif;margin:0;background:#1e1f22;color:#ddd}
header{position:sticky;top:0;z-index:2;background:#2a2b2f;padding:10px 16px;border-bottom:1px solid #3a3b40}
header p{margin:4px 0;color:#bbb}
button{font:inherit;padding:3px 10px;border-radius:4px;border:1px solid #666;background:#3a3b40;color:#eee;cursor:pointer}
.row{padding:10px 16px;border-bottom:1px solid #333}
.row h3{margin:0 0 6px;font-size:14px;font-weight:600} .row h3 small{font-weight:400;color:#999;margin-left:6px}
.pick{float:right;font-weight:400;font-size:13px;color:#ccc} .pick label{margin-left:10px;cursor:pointer}
.row.cleaned h3{color:#9fd49f} .row.asis h3{color:#d4c79f} .row.hand h3{color:#e89a9a}
.cells{display:grid;grid-template-columns:1.5fr 1fr 1fr;gap:8px;align-items:start}
figure{margin:0} figure img{width:100%;display:block;background:#000;cursor:zoom-in}
figcaption{font-size:12px;color:#999;padding:2px 0}
#tally{color:#9fd49f}
#zoom{position:fixed;inset:0;background:#000;display:none;z-index:5;align-items:center;justify-content:center;flex-direction:column}
#zoom.on{display:flex} #zoom img{max-width:100vw;max-height:calc(100vh - 40px);object-fit:contain;image-rendering:auto}
#zoom div{height:40px;line-height:40px;color:#ddd}
</style></head><body>
<header><b>Speck cleanup</b> — ${rows.length} slides marked Pending: cleanup, most specks first. Cleaned copies are in the cleaned folder; the processed JPEGs are unchanged.
<p>Each row: the whole slide and two 1:1 crops where the specks are densest, all shown <b>after</b> cleaning. Hold the mouse over a picture to see it <b>before</b>. Click to see it large: hold <b>Space</b> for before, <b>M</b> marks every filled speck (red circles; look for anything that wasn't dust), ← → switch views, ↑ ↓ previous or next slide, <b>1</b> ${CLEANUP_CHOICES[0].label}, <b>2</b> ${CLEANUP_CHOICES[1].label}, <b>3</b> ${CLEANUP_CHOICES[2].label}, Esc closes.
Choices are saved in this browser. <span id="tally"></span> <button id="copy">Copy choices</button></p>
</header>
${body}
<div id="zoom"><img alt=""><div></div></div>
<script>
const KEYS=${JSON.stringify(CLEANUP_CHOICES.map((c) => c.key))}, LABELS=${JSON.stringify(CLEANUP_CHOICES.map((c) => c.label))};
const rows=[...document.querySelectorAll('.row')]; const store='slidescan-cleanup-sheet-v1';
const saved=JSON.parse(localStorage.getItem(store)||'{}');
function mark(){const counts={};let n=0;for(const r of rows){const v=saved[r.dataset.name];r.classList.remove(...KEYS);if(v){r.classList.add(v);n++;counts[v]=(counts[v]||0)+1;}
 r.querySelectorAll('input').forEach(i=>i.checked=i.value===v);}
 document.getElementById('tally').textContent=n+' of '+rows.length+' chosen'+(n?': ':'.')+KEYS.filter(k=>counts[k]).map(k=>LABELS[KEYS.indexOf(k)]+' '+counts[k]).join(', ');}
function pick(i,v){saved[rows[i].dataset.name]=v;localStorage.setItem(store,JSON.stringify(saved));mark();}
document.addEventListener('change',e=>{const t=e.target;if(t.type==='radio')pick(Number(t.name.slice(1)),t.value);});
document.addEventListener('mouseover',e=>{const t=e.target;if(t.tagName==='IMG'&&t.dataset.b&&!zoom.contains(t))t.src=t.dataset.b;});
document.addEventListener('mouseout',e=>{const t=e.target;if(t.tagName==='IMG'&&t.dataset.a&&!zoom.contains(t))t.src=t.dataset.a;});
const zoom=document.getElementById('zoom'),zimg=zoom.querySelector('img'),zcap=zoom.querySelector('div');let zr=0,zk=0,mode='a';
function views(){return [...rows[zr].querySelectorAll('figure img')];}
function show(){const vs=views();zk=Math.min(zk,vs.length-1);const v=vs[zk];const m=mode==='m'&&v.dataset.m?'m':mode==='b'?'b':'a';zimg.src=v.dataset[m];
 const c=saved[rows[zr].dataset.name];zcap.textContent=(zr+1)+'. '+rows[zr].dataset.name+' — '+v.nextElementSibling.textContent+' — '+({a:'after',b:'BEFORE',m:'marks'})[m]+(c?'   (chosen: '+LABELS[KEYS.indexOf(c)]+')':'');}
document.addEventListener('click',e=>{const t=e.target;if(t.tagName==='IMG'&&t.dataset.row){zr=Number(t.dataset.row);zk=Number(t.dataset.k);mode='a';zoom.classList.add('on');show();}else if(zoom.contains(t))zoom.classList.remove('on');});
document.addEventListener('keydown',e=>{if(!zoom.classList.contains('on'))return;const n=views().length;
 if(e.key==='Escape')zoom.classList.remove('on');else if(e.key===' '){if(mode!=='b'){mode='b';show();}}
 else if(e.key==='m'||e.key==='M'){mode=mode==='m'?'a':'m';show();}
 else if(e.key==='ArrowRight'){zk=(zk+1)%n;show();}else if(e.key==='ArrowLeft'){zk=(zk+n-1)%n;show();}
 else if(e.key==='ArrowDown'&&zr<rows.length-1){zr++;show();rows[zr].scrollIntoView({block:'center'});}else if(e.key==='ArrowUp'&&zr>0){zr--;show();rows[zr].scrollIntoView({block:'center'});}
 else if(/^[1-3]$/.test(e.key)){pick(zr,KEYS[Number(e.key)-1]);show();}else return; e.preventDefault();});
document.addEventListener('keyup',e=>{if(e.key===' '&&zoom.classList.contains('on')){mode='a';show();e.preventDefault();}});
document.getElementById('copy').onclick=()=>{const lines=['slide,choice'];for(const r of rows)lines.push(r.dataset.name+','+(saved[r.dataset.name]||''));
 navigator.clipboard.writeText(lines.join('\\n')).then(()=>{document.getElementById('copy').textContent='Copied';});};
mark();
</script></body></html>`;
}
