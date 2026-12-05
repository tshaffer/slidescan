import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, before, beforeEach, describe, test } from 'node:test';
import sharp from 'sharp';
import { allRows } from '../src/db.js';
import { importLabels, loadPairs, measureAccuracy, writeCalibrationSheet, writeGroupSheet, type PairRow } from '../src/duplicates/calibration.js';
import { compareAligned, prepare } from '../src/duplicates/compare.js';
import { classify, DETECTOR_VERSION, groupPairs, runNeighbors } from '../src/duplicates/neighbors.js';
import { runFeatures } from '../src/features/run.js';
import { createSandbox, stem, writeFakeArw, type Sandbox } from './helpers.js';

// ---- Synthetic captures with film grain ----
//
// A "slide" is a scene plus its own grain, both defined in the slide's own
// coordinates. Exposing the same slide again (shifted, skewed, even turned)
// keeps both; a second photograph of the scene keeps the scene but has new grain.

interface FilmSpec {
  scene: number; // which picture
  grain: number; // which piece of film
  angle?: number; // degrees
  cx?: number;
  cy?: number;
  /** A second photograph of the scene: reframed slightly, and a subject moved. */
  moved?: boolean;
}

const W = 2400;
const H = 1600;
const SW = 1800;
const SH = 1200;

function hashNoise(x: number, y: number, seed: number): number {
  let h = Math.imul(x * 374761393 + y * 668265263 + seed * 2147483647, 1274126177);
  h ^= h >>> 13;
  h = Math.imul(h, 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Smooth noise: hash values on a grid, interpolated, so it has no sharp cell edges. */
function valueNoise(x: number, y: number, seed: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const top = hashNoise(x0, y0, seed) * (1 - sx) + hashNoise(x0 + 1, y0, seed) * sx;
  const bottom = hashNoise(x0, y0 + 1, seed) * (1 - sx) + hashNoise(x0 + 1, y0 + 1, seed) * sx;
  return top * (1 - sy) + bottom * sy;
}

function scene(u: number, v: number, seed: number, moved: boolean): number {
  let value = 0.5 + 0.2 * Math.sin(u * (4 + (seed % 3)) * 3 + seed) * Math.cos(v * (3 + (seed % 4)) * 2);
  for (let k = 0; k < 6; k++) {
    let bx = ((seed * (k + 3) * 37) % 100) / 100;
    const by = ((seed * (k + 7) * 53) % 100) / 100;
    if (moved && k < 3) bx += 0.08; // a subject moved between frames
    value += (k % 2 ? 0.3 : -0.25) * Math.exp(-((u - bx) ** 2 + (v - by) ** 2) * 60);
  }
  return value;
}

async function filmCapture(spec: FilmSpec): Promise<Buffer> {
  const data = Buffer.alloc(W * H * 3);
  const t = ((spec.angle ?? -5) * Math.PI) / 180;
  const c = Math.cos(t);
  const s = Math.sin(t);
  const cx = spec.cx ?? W / 2;
  const cy = spec.cy ?? H / 2;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      const u = dx * c + dy * s;
      const v = -dx * s + dy * c;
      const i = (y * W + x) * 3;
      if (Math.abs(u) <= SW / 2 && Math.abs(v) <= SH / 2) {
        const su = u / SW + 0.5;
        const sv = v / SH + 0.5;
        // Grain: 3-px cells of the film, fixed to the slide.
        const grain = (hashNoise(Math.floor((su * SW) / 3), Math.floor((sv * SH) / 3), spec.grain) - 0.5) * 0.25;
        // Scene texture (leaves, rock): part of the picture, so shared by every photograph of it.
        // A second photograph is never framed exactly alike: here the camera zoomed in a little.
        const zoom = spec.moved ? 1.04 : 1;
        const pu = 0.5 + (su - 0.5) / zoom;
        const pv = 0.5 + (sv - 0.5) / zoom;
        const texture = (valueNoise((pu * SW) / 14, (pv * SH) / 14, spec.scene) - 0.5) * 0.35;
        const value = Math.max(0, Math.min(1, scene(pu, pv, spec.scene, spec.moved ?? false) + texture + grain));
        data[i] = Math.round(25 + 220 * value);
        data[i + 1] = Math.round(25 + 200 * value);
        data[i + 2] = Math.round(25 + 170 * value);
      } else {
        const noise = (x * 7 + y * 13) % 3;
        data[i] = noise;
        data[i + 1] = noise;
        data[i + 2] = noise;
      }
    }
  }
  return sharp(data, { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
}

function snapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const stat = fs.statSync(full);
        result[path.relative(root, full)] = `${createHash('sha256').update(fs.readFileSync(full)).digest('hex')} ${stat.size} ${stat.mtimeMs}`;
      }
    }
  };
  walk(root);
  return result;
}

// Sequence: 1 scene A; 2 the same slide again (jam, shifted and skewed); 3 another photograph
// of scene A (new film, subject moved); 4 an unrelated slide; 5 slide 4 put back upside down.
const SEQUENCE: FilmSpec[] = [
  { scene: 11, grain: 101, angle: -5 },
  { scene: 11, grain: 101, angle: -4.2, cx: 1230, cy: 790 },
  { scene: 11, grain: 102, angle: -5, moved: true },
  { scene: 23, grain: 201, angle: -6 },
  { scene: 23, grain: 201, angle: 174, cx: 1190 }
];

describe('neighbor duplicate detection', () => {
  let sandbox: Sandbox;
  let reportsDir: string;
  let cacheDir: string;
  let jpegs: Buffer[];

  before(async () => {
    jpegs = await Promise.all(SEQUENCE.map(filmCapture));
  });

  beforeEach(async () => {
    sandbox = createSandbox();
    reportsDir = path.join(path.dirname(sandbox.root), 'out');
    cacheDir = path.join(reportsDir, 'cache');
    for (const [i, jpeg] of jpegs.entries()) {
      writeFakeArw(path.join(sandbox.root, 'T001', `${stem(i + 1)}.ARW`));
      fs.writeFileSync(path.join(sandbox.root, 'T001', `${stem(i + 1)}.JPG`), jpeg);
    }
    await sandbox.scan();
    await runFeatures(sandbox.db, { sourceRoot: sandbox.root, cacheDir });
  });
  afterEach(() => sandbox.cleanup());

  const pairOf = (pairs: PairRow[], a: number, b: number) => pairs.find((p) => p.stem_a === stem(a) && p.stem_b === stem(b))!;

  test('the same slide exposed again is a repeat; another photograph of the scene is only similar', async () => {
    const result = await runNeighbors(sandbox.db, { sourceRoot: sandbox.root });
    assert.equal(result.errors.length, 0, result.errors.join('\n'));
    const pairs = loadPairs(sandbox.db);
    const jam = pairOf(pairs, 1, 2);
    assert.equal(jam.class, 'repeat', `film ${jam.film}`);
    const retake = pairOf(pairs, 1, 3);
    assert.ok(retake.film !== null, `a look-alike is verified at film level (peak ${retake.peak} corr ${retake.ncc} detail ${retake.detail})`);
    assert.equal(retake.class, 'similar', `film ${retake.film}`);
    assert.equal(pairOf(pairs, 2, 3).class, 'similar');
    assert.equal(pairOf(pairs, 1, 4).class, 'different');
  });

  test('a slide put back upside down is still recognized as the same film', async () => {
    await runNeighbors(sandbox.db, { sourceRoot: sandbox.root });
    const turned = pairOf(loadPairs(sandbox.db), 4, 5);
    assert.equal(turned.orientation, 'r180');
    assert.equal(turned.class, 'repeat', `film ${turned.film}`);
  });

  test('a second run is a no-op; results are kept per detector version', async () => {
    const first = await runNeighbors(sandbox.db, { sourceRoot: sandbox.root });
    const again = await runNeighbors(sandbox.db, { sourceRoot: sandbox.root });
    assert.equal(again.computed, 0);
    assert.equal(again.skipped, first.pairs);
    sandbox.db.prepare('UPDATE pair_scores SET detector_version = 1').run(); // pretend these came from an older detector
    await runNeighbors(sandbox.db, { sourceRoot: sandbox.root });
    const versions = allRows<{ v: number }>(sandbox.db, 'SELECT DISTINCT detector_version AS v FROM pair_scores ORDER BY v').map((r) => r.v);
    assert.deepEqual(versions, [1, DETECTOR_VERSION]);
  });

  test('labels are never changed by re-running detection', async () => {
    await runNeighbors(sandbox.db, { sourceRoot: sandbox.root });
    const pairs = loadPairs(sandbox.db);
    const retake = pairOf(pairs, 1, 3);
    importLabels(sandbox.db, `capture_a,capture_b,label\n${retake.capture_a},${retake.capture_b},different\n`);
    await runNeighbors(sandbox.db, { sourceRoot: sandbox.root, force: true });
    const after = pairOf(loadPairs(sandbox.db), 1, 3);
    assert.equal(after.label, 'different');
    assert.equal(after.label_source, 'user');
  });

  test('a JPEG changed since its features were computed is not used; the pair stays in review', async () => {
    fs.writeFileSync(path.join(sandbox.root, 'T001', `${stem(2)}.JPG`), await filmCapture({ scene: 11, grain: 999 }));
    const result = await runNeighbors(sandbox.db, { sourceRoot: sandbox.root });
    assert.ok(result.errors.some((e) => /has changed/.test(e)));
    assert.equal(pairOf(loadPairs(sandbox.db), 1, 2).class, 'possible');
  });

  test('never writes to the source tree; review material goes to the reports folder', async () => {
    const before = snapshot(sandbox.root);
    await runNeighbors(sandbox.db, { sourceRoot: sandbox.root });
    const sheet = await writeCalibrationSheet(sandbox.db, reportsDir, cacheDir, 20);
    const groups = await writeGroupSheet(sandbox.db, reportsDir, cacheDir);
    assert.deepEqual(snapshot(sandbox.root), before);
    assert.ok(sheet.html.startsWith(reportsDir) && fs.existsSync(sheet.html));
    assert.equal(groups.groups, 2); // 1+2, and 4+5
    const html = fs.readFileSync(sheet.html, 'utf-8');
    assert.match(html, /Download labels CSV/);
  });
});

describe('scoring and grouping', () => {
  test('aligned comparison finds the shift between two copies of one image', () => {
    const n = 256;
    const base = new Uint8Array(n * n).map((_, i) => Math.round(128 + 100 * Math.sin((i % n) / 9) * Math.cos(Math.floor(i / n) / 7) + ((i * 2654435761) % 17)));
    const shifted = new Uint8Array(n * n);
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) shifted[y * n + x] = base[Math.min(n - 1, y + 6) * n + Math.min(n - 1, x + 10)]!;
    const r = compareAligned(prepare(base, n), shifted);
    assert.ok(Math.abs(r.dx * n - 10) <= 1 && Math.abs(r.dy * n - 6) <= 1, `shift ${r.dx * n}, ${r.dy * n}`);
    assert.ok(r.ncc > 0.95 && r.detail > 0.9, `ncc ${r.ncc} detail ${r.detail}`);
  });

  test('film agreement decides a repeat; a rigid whole-picture match with weak film goes to review', () => {
    assert.equal(classify({ film: null, peak: 0.9 }), 'different');
    assert.equal(classify({ film: 0.9, peak: 0.9 }), 'repeat');
    assert.equal(classify({ film: 0.3, peak: 0.3 }), 'possible');
    assert.equal(classify({ film: 0.1, peak: 0.85 }), 'possible');
    assert.equal(classify({ film: 0.02, peak: 0.4 }), 'similar');
  });

  test('chained repeats form one group; unrelated pairs stay apart', () => {
    const groups = groupPairs([
      { capture_a: 'a', capture_b: 'b' },
      { capture_a: 'b', capture_b: 'c' },
      { capture_a: 'x', capture_b: 'y' }
    ]).map((g) => g.sort());
    assert.deepEqual(groups.sort(), [['a', 'b', 'c'], ['x', 'y']]);
  });

  test('accuracy lists false positives and missed same-slide pairs', () => {
    const pair = (film: number | null, label: string): PairRow => ({ film, peak: 0.3, label, label_source: 'user' }) as PairRow;
    const accuracy = measureAccuracy([pair(0.9, 'different'), pair(0.05, 'same-slide'), pair(0.3, 'same-slide'), pair(0.95, 'same-slide')]);
    assert.equal(accuracy.falsePositives.length, 1);
    assert.equal(accuracy.missed.length, 1); // 0.05 would be shown only as 'similar'
    assert.equal(accuracy.sentToReview.length, 1);
  });
});
