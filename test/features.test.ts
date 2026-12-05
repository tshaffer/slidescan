import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import sharp from 'sharp';
import { allRows } from '../src/db.js';
import { writeContactSheet } from '../src/features/contactSheet.js';
import { extractFeatures } from '../src/features/extract.js';
import { hammingDistance, ORIENTATIONS, phash, PHASH_SIZE } from '../src/features/phash.js';
import { assertCacheOutsideSource, runFeatures } from '../src/features/run.js';
import { detectSlideArea } from '../src/features/slideArea.js';
import { readSourceFile } from '../src/features/sourceFiles.js';
import { createSandbox, sampleJpeg, stem, writeFakeArw, type Sandbox } from './helpers.js';

// ---- Synthetic captures: a lit slide on the scanner's black surround ----

interface SlideSpec {
  width?: number;
  height?: number;
  cx?: number;
  cy?: number;
  slideW?: number;
  slideH?: number;
  angle?: number; // degrees, clockwise on screen
  seed?: number;
  brightness?: number; // scales the slide content (dark slides < 1)
  blank?: boolean;
  /** A band across the slide (fractions of its height) as dark as the surround, e.g. a black treeline. */
  darkBand?: [number, number];
}

/** Deterministic texture: a few soft blobs and bands, different for each seed. */
function texture(u: number, v: number, seed: number): [number, number, number] {
  let value = 0.5 + 0.25 * Math.sin(u * (3 + (seed % 5)) + seed) * Math.cos(v * (2 + (seed % 3)));
  for (let k = 0; k < 5; k++) {
    const bx = ((seed * (k + 3) * 37) % 100) / 100;
    const by = ((seed * (k + 7) * 53) % 100) / 100;
    const d = (u - bx) ** 2 + (v - by) ** 2;
    value += (k % 2 ? 0.35 : -0.3) * Math.exp(-d * 40);
  }
  const clamp = (x: number) => Math.max(0, Math.min(1, x));
  return [clamp(value * 1.1), clamp(value * 0.9 + 0.05 * Math.sin(seed)), clamp(value * 0.7 + 0.1)];
}

function makeCaptureRaw(spec: SlideSpec): { data: Buffer; width: number; height: number } {
  const width = spec.width ?? 1200;
  const height = spec.height ?? 800;
  const cx = spec.cx ?? width / 2;
  const cy = spec.cy ?? height / 2;
  const sw = spec.slideW ?? 900;
  const sh = spec.slideH ?? 600;
  const t = ((spec.angle ?? 0) * Math.PI) / 180;
  const c = Math.cos(t);
  const s = Math.sin(t);
  const seed = spec.seed ?? 1;
  const brightness = spec.brightness ?? 1;
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      const u = dx * c + dy * s; // into the slide's own frame
      const v = -dx * s + dy * c;
      const i = (y * width + x) * 3;
      const band = spec.darkBand && v / sh + 0.5 >= spec.darkBand[0] && v / sh + 0.5 <= spec.darkBand[1];
      if (!spec.blank && !band && Math.abs(u) <= sw / 2 && Math.abs(v) <= sh / 2) {
        const [r, g, b] = texture(u / sw + 0.5, v / sh + 0.5, seed);
        data[i] = Math.round(20 + 225 * r * brightness);
        data[i + 1] = Math.round(20 + 225 * g * brightness);
        data[i + 2] = Math.round(20 + 225 * b * brightness);
      } else {
        const noise = (x * 7 + y * 13) % 3; // the surround is near black, not perfectly flat
        data[i] = noise;
        data[i + 1] = noise;
        data[i + 2] = noise;
      }
    }
  }
  return { data, width, height };
}

async function makeCaptureJpeg(spec: SlideSpec): Promise<Buffer> {
  const { data, width, height } = makeCaptureRaw(spec);
  return sharp(data, { raw: { width, height, channels: 3 } }).jpeg({ quality: 92 }).toBuffer();
}

async function grayOf(spec: SlideSpec, longEdge = 768) {
  const jpeg = await makeCaptureJpeg(spec);
  const out = await sharp(jpeg).resize(longEdge, longEdge, { fit: 'inside' }).grayscale().extractChannel(0).raw().toBuffer({ resolveWithObject: true });
  return { width: out.info.width, height: out.info.height, data: out.data, scale: out.info.width / (spec.width ?? 1200) };
}

// ---- Slide-area detection ----

describe('slide-area detection', () => {
  test('finds a skewed slide: angle, center and shape', async () => {
    const g = await grayOf({ angle: -5, cx: 610, cy: 395 });
    const r = detectSlideArea(g);
    assert.equal(r.status, 'ok', r.flags.join('; '));
    assert.ok(Math.abs(r.rect!.angle - -5) < 0.6, `angle ${r.rect!.angle}`);
    assert.ok(Math.abs(r.rect!.center.x / g.scale - 610) < 12, `cx ${r.rect!.center.x / g.scale}`);
    assert.ok(Math.abs(r.rect!.center.y / g.scale - 395) < 12, `cy ${r.rect!.center.y / g.scale}`);
    assert.ok(Math.abs(r.aspect! - 1.5) < 0.03, `aspect ${r.aspect}`);
    assert.equal(r.portrait, false);
    assert.deepEqual(r.touchesFrame, []);
  });

  test('a slide turned 90° is portrait, with the small skew as its angle', async () => {
    const g = await grayOf({ angle: 94, slideW: 690, slideH: 460 });
    const r = detectSlideArea(g);
    assert.equal(r.status, 'ok', r.flags.join('; '));
    assert.equal(r.portrait, true);
    assert.ok(Math.abs(r.rect!.angle - 4) < 0.6, `angle ${r.rect!.angle}`);
    assert.ok(Math.abs(r.aspect! - 1.5) < 0.04);
  });

  test('a dark slide is still found', async () => {
    const r = detectSlideArea(await grayOf({ angle: 3, brightness: 0.25, seed: 4 }));
    assert.notEqual(r.status, 'failed', r.flags.join('; '));
    assert.ok(Math.abs(r.aspect! - 1.5) < 0.04);
  });

  test('a slide split by a dark band is found whole', async () => {
    const r = detectSlideArea(await grayOf({ angle: -5, darkBand: [0.3, 0.4] }));
    assert.notEqual(r.status, 'failed');
    assert.ok(Math.abs(r.aspect! - 1.5) < 0.04, `aspect ${r.aspect}`);
    assert.ok(Math.abs(r.rect!.angle - -5) < 0.6);
    assert.match(r.flags.join(' '), /2 pieces/);
  });

  test('a blank frame fails, flagged as possibly blank (advisory only)', async () => {
    const r = detectSlideArea(await grayOf({ blank: true }));
    assert.equal(r.status, 'failed');
    assert.match(r.flags.join(' '), /blank/);
    assert.equal(r.rect, null);
  });

  test('a slide reaching the frame edge is flagged as possibly cut off', async () => {
    const r = detectSlideArea(await grayOf({ cx: 1200 - 420, slideW: 900 }));
    assert.equal(r.status, 'low-confidence');
    assert.ok(r.touchesFrame.includes('right'));
    assert.match(r.flags.join(' '), /cut off/);
  });

  test('an unusual shape is flagged', async () => {
    const r = detectSlideArea(await grayOf({ slideW: 600, slideH: 600 }));
    assert.equal(r.status, 'low-confidence');
    assert.match(r.flags.join(' '), /unusual shape/);
  });
});

// ---- Perceptual hash ----

function orient(pixels: number[], o: (typeof ORIENTATIONS)[number]): number[] {
  // Independent of phash.ts: build the oriented image explicitly.
  const n = PHASH_SIZE;
  let grid = Array.from({ length: n }, (_, y) => pixels.slice(y * n, (y + 1) * n));
  if (o.startsWith('m')) grid = grid.map((row) => [...row].reverse());
  const turns = Number(o.slice(1)) / 90;
  for (let t = 0; t < turns; t++) grid = grid[0]!.map((_, x) => grid.map((row) => row[x]!).reverse()); // 90° clockwise
  return grid.flat();
}

describe('perceptual hash', () => {
  const pixels = Array.from({ length: PHASH_SIZE * PHASH_SIZE }, (_, i) => {
    const x = i % PHASH_SIZE;
    const y = Math.floor(i / PHASH_SIZE);
    return Math.round(128 + 60 * Math.sin(x / 3) + 40 * Math.cos(y / 5) + (x > 20 && y < 10 ? 50 : 0));
  });

  test('each orientation hash equals the plain hash of the image turned that way', () => {
    for (const o of ORIENTATIONS) {
      assert.deepEqual(phash(pixels, o), phash(orient(pixels, o), 'r0'), o);
    }
  });

  test('different orientations of an asymmetric image hash differently', () => {
    assert.ok(hammingDistance(phash(pixels, 'r0'), phash(pixels, 'r180')) > 10);
  });
});

// ---- Feature extraction ----

describe('feature extraction', () => {
  test('a repeated exposure of the same slide (shifted, skewed) gets a close hash; another slide does not', async () => {
    const a = await extractFeatures(await makeCaptureJpeg({ seed: 7, angle: -5 }));
    const repeat = await extractFeatures(await makeCaptureJpeg({ seed: 7, angle: -3.5, cx: 630, cy: 380 }));
    const other = await extractFeatures(await makeCaptureJpeg({ seed: 12, angle: -5 }));
    const h = (f: typeof a) => f.phash8!.subarray(0, 8);
    assert.ok(hammingDistance(h(a), h(repeat)) <= 8, `repeat distance ${hammingDistance(h(a), h(repeat))}`);
    assert.ok(hammingDistance(h(a), h(other)) >= 16, `other distance ${hammingDistance(h(a), h(other))}`);
    assert.equal(a.normalized!.length, 256 * 256);
    assert.equal(a.phash8!.length, 64);
    assert.ok(a.quality!.sharpness > 0);
  });

  test('a slide rescanned upside down matches through the 180° orientation hash', async () => {
    const a = await extractFeatures(await makeCaptureJpeg({ seed: 9, angle: 2 }));
    const flipped = await extractFeatures(await makeCaptureJpeg({ seed: 9, angle: 182 }));
    const r0 = a.phash8!.subarray(0, 8);
    const best = Math.min(...ORIENTATIONS.map((_, i) => hammingDistance(r0, flipped.phash8!.subarray(i * 8, i * 8 + 8))));
    assert.ok(best <= 8, `best ${best}`);
  });

  test('corners are reported in full-resolution pixels', async () => {
    const f = await extractFeatures(await makeCaptureJpeg({ angle: 0, width: 2400, height: 1600, slideW: 1800, slideH: 1200 }));
    const xs = f.cornersFull!.map((p) => p.x);
    assert.ok(Math.abs(Math.min(...xs) - 300) < 12 && Math.abs(Math.max(...xs) - 2100) < 12, xs.join(','));
    assert.ok(Math.abs(f.slideSizeFull!.width - 1800) < 20);
  });
});

// ---- Cache, persistence and source safety ----

interface Snapshot {
  [relative: string]: { sha: string; size: number; mtimeMs: number };
}

function snapshot(root: string): Snapshot {
  const result: Snapshot = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const stat = fs.statSync(full);
        result[path.relative(root, full)] = { sha: createHash('sha256').update(fs.readFileSync(full)).digest('hex'), size: stat.size, mtimeMs: stat.mtimeMs };
      }
    }
  };
  walk(root);
  return result;
}

describe('feature runs', () => {
  let sandbox: Sandbox;
  let cacheDir: string;
  let reportsDir: string;

  beforeEach(async () => {
    sandbox = createSandbox();
    reportsDir = path.join(path.dirname(sandbox.root), 'out');
    cacheDir = path.join(reportsDir, 'cache');
    const specs: SlideSpec[] = [
      { seed: 1, angle: -5 },
      { seed: 1, angle: -4, cx: 620 }, // a repeat
      { seed: 2, angle: 3, brightness: 0.3 }, // dark
      { blank: true }, // empty frame
      { seed: 3, cx: 790 } // reaches the edge
    ];
    for (const [i, spec] of specs.entries()) {
      writeFakeArw(path.join(sandbox.root, 'T001', `${stem(i + 1)}.ARW`));
      fs.writeFileSync(path.join(sandbox.root, 'T001', `${stem(i + 1)}.JPG`), await makeCaptureJpeg(spec));
    }
    await sandbox.scan();
  });
  afterEach(() => sandbox.cleanup());

  const features = () => allRows<{ capture_id: string; status: string; thumb_path: string | null; error: string | null; jpeg_sha256: string }>(
    sandbox.db, 'SELECT capture_id, status, thumb_path, error, jpeg_sha256 FROM capture_features ORDER BY capture_id'
  );

  test('computes every capture, caches thumbnails, and records failures without guessing', async () => {
    const result = await runFeatures(sandbox.db, { sourceRoot: sandbox.root, cacheDir });
    assert.equal(result.computed, 5);
    assert.equal(result.errors, 0);
    const rows = features();
    assert.equal(rows.length, 5);
    for (const row of rows) assert.ok(fs.existsSync(path.join(cacheDir, row.thumb_path!)));
    assert.deepEqual(rows.map((r) => r.status).sort(), ['failed', 'low-confidence', 'ok', 'ok', 'ok']);
  });

  test('a second run is a no-op; --force rebuilds', async () => {
    await runFeatures(sandbox.db, { sourceRoot: sandbox.root, cacheDir });
    const again = await runFeatures(sandbox.db, { sourceRoot: sandbox.root, cacheDir });
    assert.equal(again.computed, 0);
    assert.equal(again.skipped, 5);
    const forced = await runFeatures(sandbox.db, { sourceRoot: sandbox.root, cacheDir, force: true });
    assert.equal(forced.computed, 5);
  });

  test('a changed JPEG is refused until rescanned, then rebuilt from its new hash', async () => {
    await runFeatures(sandbox.db, { sourceRoot: sandbox.root, cacheDir });
    const file = path.join(sandbox.root, 'T001', `${stem(1)}.JPG`);
    fs.writeFileSync(file, await makeCaptureJpeg({ seed: 30 }));
    await runFeatures(sandbox.db, { sourceRoot: sandbox.root, cacheDir, force: true });
    const changed = features().filter((r) => r.status === 'error');
    assert.equal(changed.length, 1);
    assert.match(changed[0]!.error!, /changed since the inventory/);

    await sandbox.scan();
    const rebuilt = await runFeatures(sandbox.db, { sourceRoot: sandbox.root, cacheDir });
    assert.equal(rebuilt.computed, 1);
    assert.equal(features().filter((r) => r.status === 'error').length, 0);
  });

  test('an interrupted run keeps what it finished and resumes', async () => {
    let calls = 0;
    const first = await runFeatures(sandbox.db, { sourceRoot: sandbox.root, cacheDir, concurrency: 1, shouldStop: () => calls++ >= 2 });
    assert.equal(first.interrupted, true);
    assert.equal(features().length, 2);
    const second = await runFeatures(sandbox.db, { sourceRoot: sandbox.root, cacheDir });
    assert.equal(second.skipped, 2);
    assert.equal(second.computed, 3);
  });

  test('never writes to, renames or touches anything in the source tree', async () => {
    const before = snapshot(sandbox.root);
    await runFeatures(sandbox.db, { sourceRoot: sandbox.root, cacheDir, force: true });
    await writeContactSheet(sandbox.db, reportsDir, cacheDir, 10);
    assert.deepEqual(snapshot(sandbox.root), before);
  });

  test('refuses a cache folder inside the source root', async () => {
    const inside = path.join(sandbox.root, 'cache');
    assert.throws(() => assertCacheOutsideSource(inside, sandbox.root), /inside the source root/);
    await assert.rejects(runFeatures(sandbox.db, { sourceRoot: sandbox.root, cacheDir: inside }), /inside the source root/);
    assert.equal(fs.existsSync(inside), false);
  });

  test('the contact sheet includes the exceptions, with reasons, and lists them in a CSV', async () => {
    await runFeatures(sandbox.db, { sourceRoot: sandbox.root, cacheDir });
    const out = await writeContactSheet(sandbox.db, reportsDir, cacheDir, 5);
    const html = fs.readFileSync(out.html, 'utf-8');
    assert.match(html, /failed/);
    assert.match(html, /reaches frame edge/);
    assert.ok(out.pages.length >= 1 && fs.existsSync(out.pages[0]!));
    const csv = fs.readFileSync(out.exceptionsCsv, 'utf-8').trim().split('\n');
    assert.equal(csv.length, 1 + 2); // header + the blank frame + the cut-off slide
  });
});

describe('reading originals', () => {
  test('refuses paths outside the source root and symbolic links', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slidescan-src-'));
    try {
      fs.writeFileSync(path.join(root, 'a.jpg'), 'x');
      fs.symlinkSync(path.join(root, 'a.jpg'), path.join(root, 'link.jpg'));
      await assert.rejects(readSourceFile(root, '../etc/passwd'), /leaves the source root/);
      await assert.rejects(readSourceFile(root, '/etc/passwd'), /relative to the source root/);
      await assert.rejects(readSourceFile(root, 'link.jpg'), /symbolic link/);
      assert.equal((await readSourceFile(root, 'a.jpg')).toString(), 'x');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('real collection sample (skipped without the scan drive)', () => {
  test('finds the slide in DSC02587', { skip: !fs.existsSync(sampleJpeg) }, async () => {
    const f = await extractFeatures(fs.readFileSync(sampleJpeg));
    assert.equal(f.slide.status, 'ok', f.slide.flags.join('; '));
    assert.ok(f.slide.aspect! > 1.45 && f.slide.aspect! < 1.52);
    assert.ok(Math.abs(f.slide.rect!.angle) < 10);
  });
});
