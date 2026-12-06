import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { Db } from '../db.js';
import { allRows } from '../db.js';
import type { Point } from '../features/geometry.js';
import { readSourceFile } from '../features/sourceFiles.js';
import { toCsv } from '../reports.js';
import { assertOutsideSource, SourceGuard } from '../process/safety.js';
import { accumulate, DUST, findCandidates, insetQuad, newAccumulator, radialProfile, darkestNearMiddle, isConfirmed, smoothWindow, type Candidate, type Profile } from './stack.js';

/**
 * `dust-check` (read-only): is some of the dust on the scanning rig rather than on the slides?
 * Stacks the camera JPEGs in runs of consecutive captures (scan order), finds dark spots
 * that stay put (stack.ts), confirms each candidate at full size by averaging that window
 * over the run's bright captures, and follows confirmed spots from run to run.
 * Writes <reports>/dust/. Source files are only read, through readSourceFile.
 */

export interface DustCapture {
  capture_id: string;
  sequence_number: number | null;
  batch: string;
  stem_key: string;
  jpeg: string;
  corners_json: string | null;
  original_width: number | null;
  original_height: number | null;
}

export interface RunSummary {
  run: number;
  first: string;
  last: string;
  batches: string[];
  captures: number;
  analyzed: number;
  usableShare: number;
  candidates: number;
  confirmed: number;
}

export interface SpotSighting {
  run: number;
  x: number;
  y: number;
  z: number;
  used: number;
  profile: Profile;
  avgImage: string;
  exampleImage: string | null;
  exampleStretched: string | null;
  example: string | null;
}

export interface Spot {
  id: number;
  x: number;
  y: number;
  sightings: SpotSighting[];
  maxDepth: number;
  visibility: string;
}

export interface DustResult {
  generatedAt: string;
  captures: number;
  analyzed: number;
  skipped: Array<{ capture: string; why: string }>;
  runs: RunSummary[];
  spots: Spot[];
  /** Spots no deeper than the noise floor (shown separately, not counted as rig dust). */
  withinNoise: Spot[];
  noiseFloor: number | null;
  seconds: number;
  dir: string;
  html: string;
}

const CROP = 240;

export function visibility(depth: number): string {
  if (depth >= 0.05) return 'noticeable: 5% or more darker, shows on smooth bright areas';
  if (depth >= 0.02) return 'faint: 2–5% darker, may show in smooth sky if you look for it';
  return 'very faint: under 2% darker, unlikely to be noticed';
}

function label(c: DustCapture): string {
  return `${c.batch}/${c.stem_key}`;
}

async function pool<T>(items: T[], concurrency: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
}

export function loadDustCaptures(db: Db, exclude: string[] = []): DustCapture[] {
  return allRows<DustCapture>(
    db,
    `SELECT c.capture_id, c.sequence_number, b.relative_path AS batch, c.stem_key, f.relative_path AS jpeg,
            cf.corners_json, cf.original_width, cf.original_height
       FROM captures c
       JOIN batches b ON b.batch_id = c.batch_id
       JOIN files f ON f.file_id = c.jpeg_file_id
       LEFT JOIN capture_features cf ON cf.capture_id = c.capture_id
      WHERE f.presence = 'present'
      ORDER BY c.sequence_number, b.relative_path, c.stem_key`
  ).filter((c) => !exclude.some((e) => c.batch === e || c.batch.startsWith(`${e}/`)));
}

export async function runDustCheck(
  db: Db,
  options: {
    sourceRoot: string;
    reportsDir: string;
    window?: number;
    /** Null test: shift every capture by its own random offset first, destroying real rig dust. What is still found is noise. */
    nullTest?: boolean;
    /** Depth found by the null test: spots no deeper than this are listed as within noise. */
    noiseFloor?: number;
    /** Write the report (default true; the null pass only needs the numbers). */
    writeReport?: boolean;
    concurrency?: number;
    exclude?: string[];
    onProgress?: (phase: string, done: number, total: number) => void;
  }
): Promise<DustResult> {
  const started = Date.now();
  const dir = path.join(options.reportsDir, 'dust');
  assertOutsideSource(options.sourceRoot, dir);
  const imgDir = path.join(dir, 'img');
  fs.rmSync(imgDir, { recursive: true, force: true });
  fs.mkdirSync(imgDir, { recursive: true });

  const all = loadDustCaptures(db, options.exclude);
  const guard = new SourceGuard(options.sourceRoot, [...new Set(all.map((c) => c.batch))]);
  const concurrency = options.concurrency ?? 4;
  const skipped: DustResult['skipped'] = [];
  const usable = all.filter((c) => {
    if (!c.corners_json) skipped.push({ capture: label(c), why: 'no slide area from Phase 2' });
    return !!c.corners_json;
  });
  // The frame size: every capture should share it; others are skipped.
  const sizes = new Map<string, number>();
  for (const c of usable) sizes.set(`${c.original_width}x${c.original_height}`, (sizes.get(`${c.original_width}x${c.original_height}`) ?? 0) + 1);
  const [frameKey] = [...sizes.entries()].sort((a, b) => b[1] - a[1])[0] ?? ['0x0'];
  const [fullW, fullH] = frameKey.split('x').map(Number) as [number, number];
  const captures = usable.filter((c) => {
    const ok = c.original_width === fullW && c.original_height === fullH;
    if (!ok) skipped.push({ capture: label(c), why: `frame ${c.original_width}×${c.original_height}, not ${fullW}×${fullH}` });
    return ok;
  });
  const W = Math.min(DUST.width, fullW);
  const H = Math.round((W * fullH) / fullW);
  const scale = W / fullW;
  const size = options.window ?? DUST.window;
  const runs: DustCapture[][] = [];
  for (let i = 0; i < captures.length; i += size) runs.push(captures.slice(i, i + size));
  // A short last run is merged into the one before, so every run has enough captures.
  if (runs.length > 1 && runs[runs.length - 1]!.length < size / 2) runs[runs.length - 2]!.push(...runs.pop()!);

  const runSummaries: RunSummary[] = [];
  const sightings: Array<SpotSighting & { key: number }> = [];
  let analyzed = 0;
  let done = 0;

  for (const [r, run] of runs.entries()) {
    const acc = newAccumulator(W, H);
    await pool(run, concurrency, async (c) => {
      try {
        const buf = await readSourceFile(options.sourceRoot, c.jpeg);
        const img = await sharp(buf, { failOn: 'truncated' }).resize(W, H, { fit: 'fill' }).toColourspace('b-w').raw().toBuffer();
        const bg = await sharp(img, { raw: { width: W, height: H, channels: 1 } }).blur(DUST.bgSigma).toColourspace('b-w').raw().toBuffer();
        if (img.length !== W * H || bg.length !== W * H) throw new Error('unexpected image layout');
        const quad = (JSON.parse(c.corners_json!) as Point[]).map((p) => ({ x: p.x * scale, y: p.y * scale }));
        const sh = options.nullTest ? nullShift(c.capture_id) : { x: 0, y: 0 };
        accumulate(acc, img, bg, quad, { x: Math.round(sh.x * scale), y: Math.round(sh.y * scale) });
        analyzed++;
      } catch (e) {
        skipped.push({ capture: label(c), why: (e as Error).message });
      }
      options.onProgress?.('stack', ++done, captures.length);
    });

    const map = findCandidates(acc);
    await writeMapImage(map.z, map.usable, W, H, path.join(imgDir, `run-${pad(r)}-map.png`));
    const top = map.candidates.slice(0, 25);
    const confirmed = top.length ? await confirm(options.sourceRoot, run, top, { scale, fullW, fullH, concurrency, imgDir, run: r, nullTest: options.nullTest === true }) : [];
    for (const s of confirmed) sightings.push({ ...s, key: sightings.length });
    runSummaries.push({
      run: r,
      first: label(run[0]!),
      last: label(run[run.length - 1]!),
      batches: [...new Set(run.map((c) => c.batch))],
      captures: run.length,
      analyzed: acc.captures,
      usableShare: map.usablePixels / (W * H),
      candidates: map.candidates.length,
      confirmed: confirmed.length
    });
    guard.check();
  }

  // Follow spots from run to run: the same place (within matchDistance) is the same spot.
  const spots: Spot[] = [];
  for (const s of sightings.sort((a, b) => a.run - b.run || b.profile.depth - a.profile.depth)) {
    const near = spots.find((p) => Math.hypot(p.x - s.x, p.y - s.y) <= DUST.matchDistance && !p.sightings.some((q) => q.run === s.run));
    if (near) {
      near.sightings.push(s);
      near.x = Math.round(near.sightings.reduce((a, q) => a + q.x, 0) / near.sightings.length);
      near.y = Math.round(near.sightings.reduce((a, q) => a + q.y, 0) / near.sightings.length);
    } else spots.push({ id: 0, x: s.x, y: s.y, sightings: [s], maxDepth: 0, visibility: '' });
  }
  for (const p of spots) {
    p.maxDepth = Math.max(...p.sightings.map((s) => s.profile.depth));
    p.visibility = visibility(p.maxDepth);
  }
  spots.sort((a, b) => b.maxDepth - a.maxDepth);
  spots.forEach((p, i) => (p.id = i + 1));
  guard.check();

  const floor = options.noiseFloor ?? null;
  const result: DustResult = {
    generatedAt: new Date().toISOString(),
    captures: all.length,
    analyzed,
    skipped,
    runs: runSummaries,
    spots: floor === null ? spots : spots.filter((p) => p.maxDepth > floor),
    withinNoise: floor === null ? [] : spots.filter((p) => p.maxDepth <= floor),
    noiseFloor: floor,
    seconds: (Date.now() - started) / 1000,
    dir,
    html: path.join(dir, 'dust.html')
  };
  result.spots.forEach((p, i) => (p.id = i + 1));
  result.withinNoise.forEach((p, i) => (p.id = result.spots.length + i + 1));
  if (options.writeReport !== false) writeDustReport(result, { width: fullW, height: fullH });
  return result;
}

/** Null test offset for a capture: deterministic, up to ±400 full-size pixels each way. */
export function nullShift(captureId: string): { x: number; y: number } {
  let h = 2166136261;
  for (const ch of captureId) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return { x: ((h >>> 0) % 801) - 400, y: ((h >>> 12) % 801) - 400 };
}

const pad = (n: number) => String(n + 1).padStart(2, '0');

async function writeMapImage(z: Float32Array, usable: Uint8Array, W: number, H: number, file: string): Promise<void> {
  const out = Buffer.alloc(W * H * 3);
  for (let i = 0; i < W * H; i++) {
    if (!usable[i]) {
      out[i * 3] = 70; out[i * 3 + 1] = 70; out[i * 3 + 2] = 80;
      continue;
    }
    const v = Math.max(0, Math.min(255, Math.round(160 - z[i]! * 14)));
    out[i * 3] = v; out[i * 3 + 1] = v; out[i * 3 + 2] = v;
  }
  await sharp(out, { raw: { width: W, height: H, channels: 3 } }).resize(Math.round(W / 2)).png().toFile(file);
}

/**
 * Full-size check of a run's candidates: for each, average image/background over a
 * CROP×CROP window across the run's captures where that window is inside the slide and bright.
 */
async function confirm(
  sourceRoot: string,
  run: DustCapture[],
  candidates: Candidate[],
  o: { scale: number; fullW: number; fullH: number; concurrency: number; imgDir: string; run: number; nullTest: boolean }
): Promise<SpotSighting[]> {
  const half = CROP / 2;
  const wins = candidates.map((c) => {
    const x = Math.round(c.ax / o.scale);
    const y = Math.round(c.ay / o.scale);
    return { c, x, y, left: Math.max(0, Math.min(o.fullW - CROP, x - half)), top: Math.max(0, Math.min(o.fullH - CROP, y - half)), sum: [new Float64Array(CROP * CROP), new Float64Array(CROP * CROP)], cnt: [new Uint16Array(CROP * CROP), new Uint16Array(CROP * CROP)], used: [0, 0], best: null as null | { jpeg: string; spread: number } };
  });
  await pool(run, o.concurrency, async (cap, index) => {
    const half2 = index % 2;
    let full: Buffer;
    try {
      full = await sharp(await readSourceFile(sourceRoot, cap.jpeg)).toColourspace('b-w').raw().toBuffer();
    } catch {
      return;
    }
    if (full.length !== o.fullW * o.fullH) return;
    const quad = insetQuad(JSON.parse(cap.corners_json!) as Point[], DUST.inset);
    const sh = o.nullTest ? nullShift(cap.capture_id) : { x: 0, y: 0 };
    const sx = Math.round(Math.round(sh.x * o.scale) / o.scale);
    const sy = Math.round(Math.round(sh.y * o.scale) / o.scale);
    for (const w of wins) {
      const left = w.left + sx;
      const top = w.top + sy;
      if (left < 0 || top < 0 || left + CROP > o.fullW || top + CROP > o.fullH) continue;
      if (!pointInQuad(quad, w.x + sx, w.y + sy)) continue;
      const crop = Buffer.alloc(CROP * CROP);
      for (let y = 0; y < CROP; y++) full.copy(crop, y * CROP, (top + y) * o.fullW + left, (top + y) * o.fullW + left + CROP);
      const bg = await sharp(crop, { raw: { width: CROP, height: CROP, channels: 1 } }).blur(DUST.bgSigma / o.scale).toColourspace('b-w').raw().toBuffer();
      let bright = 0;
      for (let i = 0; i < bg.length; i++) if (bg[i]! >= DUST.minBg) bright++;
      if (bright < bg.length * 0.2) continue;
      // Per pixel, as in the stack: each bright pixel counts, clipped the same way.
      let s = 0;
      let s2 = 0;
      for (let i = 0; i < crop.length; i++) {
        if (bg[i]! < DUST.minBg) continue;
        const v = Math.min(1 + DUST.clip, Math.max(1 - DUST.clip, crop[i]! / bg[i]!));
        w.sum[half2]![i] = w.sum[half2]![i]! + v;
        w.cnt[half2]![i] = w.cnt[half2]![i]! + 1;
        s += v;
        s2 += v * v;
      }
      w.used[half2]!++;
      if (bright === bg.length) {
        const spread = Math.sqrt(Math.max(0, s2 / crop.length - (s / crop.length) ** 2));
        if (!w.best || spread < w.best.spread) w.best = { jpeg: cap.jpeg, spread };
      }
    }
  });

  const out: SpotSighting[] = [];
  for (const [k, w] of wins.entries()) {
    const used = w.used[0]! + w.used[1]!;
    if (w.used[0]! < 10 || w.used[1]! < 10) continue;
    const avg = new Float32Array(CROP * CROP);
    const halves = [new Float32Array(CROP * CROP), new Float32Array(CROP * CROP)] as const;
    const mean = (s: number, n: number) => (n >= 5 ? s / n : 1);
    for (let i = 0; i < avg.length; i++) {
      avg[i] = mean(w.sum[0]![i]! + w.sum[1]![i]!, w.cnt[0]![i]! + w.cnt[1]![i]!);
      halves[0][i] = mean(w.sum[0]![i]!, w.cnt[0]![i]!);
      halves[1][i] = mean(w.sum[1]![i]!, w.cnt[1]![i]!);
    }
    const { cx, cy } = darkestNearMiddle(smoothWindow(avg, CROP), CROP);
    const p = radialProfile(avg, CROP, cx, cy);
    if (!isConfirmed(p, [radialProfile(halves[0], CROP, cx, cy), radialProfile(halves[1], CROP, cx, cy)])) continue;
    const name = `run-${pad(o.run)}-c${k + 1}`;
    const avgImage = `${name}-avg.png`;
    const stretch = 0.5 / Math.max(0.02, p.depth * 2);
    const vis = Buffer.alloc(avg.length);
    for (let i = 0; i < avg.length; i++) vis[i] = Math.max(0, Math.min(255, Math.round(160 + (avg[i]! - 1) * 255 * stretch * 2)));
    await sharp(vis, { raw: { width: CROP, height: CROP, channels: 1 } }).resize(CROP * 2, CROP * 2, { kernel: 'nearest' }).png().toFile(path.join(o.imgDir, avgImage));
    let exampleImage: string | null = null;
    let exampleStretched: string | null = null;
    if (w.best) {
      const buf = await readSourceFile(sourceRoot, w.best.jpeg);
      exampleImage = `${name}-example.png`;
      await sharp(buf).extract({ left: w.left, top: w.top, width: CROP, height: CROP }).png().toFile(path.join(o.imgDir, exampleImage));
      const g = await sharp(buf).extract({ left: w.left, top: w.top, width: CROP, height: CROP }).toColourspace('b-w').raw().toBuffer();
      const gb = await sharp(g, { raw: { width: CROP, height: CROP, channels: 1 } }).blur(DUST.bgSigma / o.scale).toColourspace('b-w').raw().toBuffer();
      const st = Buffer.alloc(g.length);
      for (let i = 0; i < g.length; i++) st[i] = Math.max(0, Math.min(255, Math.round(160 + (g[i]! / Math.max(1, gb[i]!) - 1) * 255 * 4)));
      exampleStretched = `${name}-example-stretched.png`;
      await sharp(st, { raw: { width: CROP, height: CROP, channels: 1 } }).png().toFile(path.join(o.imgDir, exampleStretched));
    }
    out.push({
      run: o.run,
      x: w.left + cx,
      y: w.top + cy,
      z: w.c.z,
      used,
      profile: { depth: p.depth, noise: p.noise, diameter: p.diameter },
      avgImage,
      exampleImage,
      exampleStretched,
      example: w.best?.jpeg ?? null
    });
  }
  return out;
}

function pointInQuad(quad: Point[], x: number, y: number): boolean {
  let pos = 0;
  let neg = 0;
  for (let k = 0; k < quad.length; k++) {
    const a = quad[k]!;
    const b = quad[(k + 1) % quad.length]!;
    const c = (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
    if (c > 0) pos++;
    else if (c < 0) neg++;
  }
  return pos === 0 || neg === 0;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const pct = (v: number, d = 1) => `${(v * 100).toFixed(d)}%`;

export function dustSummary(r: DustResult): string {
  const seen = r.spots.filter((s) => s.maxDepth >= 0.02);
  return (
    `Dust check: ${r.analyzed} of ${r.captures} captures stacked in ${r.runs.length} runs (${r.seconds.toFixed(0)}s).\n` +
    (r.noiseFloor !== null ? `Noise floor (null test: every capture shifted at random): ${pct(r.noiseFloor)}; ${r.withinNoise.length} spot(s) within it.\n` : '') +
    `Fixed spots (rig dust) above the noise floor: ${r.spots.length}` +
    (r.spots.length ? `; ${seen.length} at 2% or more darker; deepest ${pct(r.spots[0]!.maxDepth)}.` : '.') +
    (r.skipped.length ? `\nSkipped ${r.skipped.length} capture(s).` : '')
  );
}

function writeDustReport(r: DustResult, frame: { width: number; height: number }): void {
  fs.writeFileSync(
    path.join(r.dir, 'spots.csv'),
    toCsv(
      ['spot', 'x', 'y', 'deepest', 'visibility', 'runs', 'first_seen', 'last_seen', 'run', 'depth', 'diameter_px', 'captures_averaged', 'example'],
      r.spots.flatMap((s) =>
        s.sightings.map((q) => [
          s.id,
          s.x,
          s.y,
          pct(s.maxDepth),
          s.visibility,
          s.sightings.length,
          r.runs[Math.min(...s.sightings.map((x) => x.run))]!.first,
          r.runs[Math.max(...s.sightings.map((x) => x.run))]!.last,
          q.run + 1,
          pct(q.profile.depth),
          q.profile.diameter,
          q.used,
          q.example
        ])
      )
    )
  );
  fs.writeFileSync(
    path.join(r.dir, 'runs.csv'),
    toCsv(['run', 'first', 'last', 'batches', 'captures', 'stacked', 'usable_share', 'candidates', 'confirmed'], r.runs.map((x) => [x.run + 1, x.first, x.last, x.batches.join(' '), x.captures, x.analyzed, x.usableShare.toFixed(3), x.candidates, x.confirmed]))
  );
  fs.writeFileSync(path.join(r.dir, 'dust.json'), JSON.stringify(r, null, 2));

  const runOf = (s: Spot) => {
    const runsSeen = s.sightings.map((x) => x.run).sort((a, b) => a - b);
    return `runs ${runsSeen.map((x) => x + 1).join(', ')}: ${esc(r.runs[runsSeen[0]!]!.first)} – ${esc(r.runs[runsSeen[runsSeen.length - 1]!]!.last)}`;
  };
  const spotRows = r.spots
    .map((s) => {
      const q = [...s.sightings].sort((a, b) => b.profile.depth - a.profile.depth)[0]!;
      return `<tr><td><b>${s.id}</b><br>(${s.x}, ${s.y})</td><td><b>${pct(s.maxDepth)}</b><br>${esc(s.visibility)}<br>about ${q.profile.diameter ?? '?'} px across<br>${runOf(s)}</td>
<td><img src="img/${q.avgImage}" width="240"><br><small>run ${q.run + 1} average of ${q.used} captures (contrast raised)</small></td>
<td>${q.exampleImage ? `<img src="img/${q.exampleImage}" width="240"><br><small>${esc(q.example ?? '')} at 1:1, as scanned</small>` : ''}</td>
<td>${q.exampleStretched ? `<img src="img/${q.exampleStretched}" width="240"><br><small>same, contrast ×4</small>` : ''}</td></tr>`;
    })
    .join('\n');
  const dots = r.spots.map((s) => `<circle cx="${s.x}" cy="${s.y}" r="60" fill="none" stroke="${s.maxDepth >= 0.05 ? '#c62828' : s.maxDepth >= 0.02 ? '#ef6c00' : '#9e9e9e'}" stroke-width="14"/><text x="${s.x + 80}" y="${s.y + 30}" font-size="110" fill="#333">${s.id}</text>`).join('');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>SlideScan — dust check</title>
<style>body{font:14px -apple-system,system-ui,sans-serif;margin:24px;color:#222;max-width:1300px}table{border-collapse:collapse;margin:8px 0 24px}td,th{border:1px solid #ddd;padding:4px 8px;text-align:left;vertical-align:top}th{background:#f4f4f4}img{image-rendering:pixelated;display:block}.maps{display:flex;flex-wrap:wrap;gap:10px}.maps figure{margin:0;font-size:12px}</style></head><body>
<h1>Dust check: dust on the scanning rig?</h1>
<p>${esc(r.generatedAt.slice(0, 16).replace('T', ' '))} UTC. Read-only. ${r.analyzed} of ${r.captures} captures stacked in camera-frame position, in ${r.runs.length} runs of consecutive captures (scan order), ${r.seconds.toFixed(0)} s.</p>
<p>Dust on the camera sensor or the SlideSnap stays in the same place in the frame whichever slide is in front of it; picture detail and dust on the slides land in a different place each time and average out. A spot is listed only if the full-size average confirms it. Depth is how much darker the spot makes the picture beneath it.</p>
${r.noiseFloor !== null ? `<p><b>Noise floor: ${pct(r.noiseFloor)}.</b> The same check was first run with every capture shifted by its own random offset, which scatters any real rig dust; the deepest "spot" it still found sets the floor. Only spots deeper than that are counted below. ${r.withinNoise.length} more were found that are no deeper than the floor: indistinguishable from noise (listed at the end).</p>` : ''}
<h2>Fixed spots above the noise floor (${r.spots.length})</h2>
${r.spots.length ? `<svg viewBox="0 0 ${frame.width} ${frame.height}" width="600" style="border:1px solid #ccc;background:#fafafa"><rect x="0" y="0" width="${frame.width}" height="${frame.height}" fill="none"/>${dots}</svg><p><small>Positions in the camera frame (red 5%+, orange 2–5%, gray under 2%).</small></p>
<table><tr><th>Spot</th><th>Depth and when</th><th>Stacked average</th><th>Real slide</th><th>Real slide, contrast raised</th></tr>${spotRows}</table>` : '<p>None found: the dust visible in the scans is on the slides themselves.</p>'}
<h2>Runs</h2>
<table><tr><th>Run</th><th>Captures</th><th>Batches</th><th>Stacked</th><th>Usable frame</th><th>Candidates</th><th>Confirmed</th></tr>
${r.runs.map((x) => `<tr><td>${x.run + 1}</td><td>${esc(x.first)} – ${esc(x.last)}</td><td>${esc(x.batches.join(', '))}</td><td>${x.analyzed}</td><td>${pct(x.usableShare, 0)}</td><td>${x.candidates}</td><td>${x.confirmed}</td></tr>`).join('\n')}</table>
<h2>Run maps</h2><p>Each run's stack: darker dots are places that are darker on many captures. Gray-blue: not enough bright slide area to tell.</p>
<div class="maps">${r.runs.map((x) => `<figure><img src="img/run-${pad(x.run)}-map.png" width="300" style="image-rendering:auto"><figcaption>Run ${x.run + 1}: ${esc(x.first)}</figcaption></figure>`).join('')}</div>
${r.withinNoise.length ? `<h2>Within noise (${r.withinNoise.length})</h2><p>No deeper than the null test's ${pct(r.noiseFloor ?? 0)}; not counted.</p><table><tr><th>Spot</th><th>Position</th><th>Depth</th><th>Run</th></tr>${r.withinNoise.map((s) => `<tr><td>${s.id}</td><td>(${s.x}, ${s.y})</td><td>${pct(s.maxDepth)}</td><td>${s.sightings.map((q) => q.run + 1).join(', ')}</td></tr>`).join('')}</table>` : ''}
${r.skipped.length ? `<h2>Skipped (${r.skipped.length})</h2><table>${r.skipped.slice(0, 100).map((s) => `<tr><td>${esc(s.capture)}</td><td>${esc(s.why)}</td></tr>`).join('')}</table>` : ''}
</body></html>`;
  fs.writeFileSync(r.html, html);
}
