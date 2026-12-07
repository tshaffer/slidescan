import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pickCrops } from '../src/cleanup/cleanupRun.js';
import { findSpecks, removeSpecks } from '../src/cleanup/specks.js';

/** A smooth sky-like gradient with mild grain (deterministic), plus dark dots and a dark line. */
function scene() {
  const w = 400, h = 300;
  const rgb = Buffer.alloc(w * h * 3);
  let seed = 7;
  const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const g = (rand() - 0.5) * 6;
      const i = (y * w + x) * 3;
      rgb[i] = 150 + x / 20 + g;
      rgb[i + 1] = 180 + y / 30 + g;
      rgb[i + 2] = 220 + g;
    }
  }
  const clean = Buffer.from(rgb);
  const dots = [[60, 60], [200, 80], [320, 110], [120, 220], [260, 240]] as const;
  for (const [cx, cy] of dots) {
    for (let y = cy - 4; y <= cy + 4; y++) {
      for (let x = cx - 4; x <= cx + 4; x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (d > 4) continue;
        const i = (y * w + x) * 3;
        const k = d < 3 ? 0.15 : 0.5;
        rgb[i] = rgb[i]! * k;
        rgb[i + 1] = rgb[i + 1]! * k;
        rgb[i + 2] = rgb[i + 2]! * k;
      }
    }
  }
  // A long thin dark line (a horizon wire, a branch): detail, not a speck.
  for (let x = 30; x < 370; x++) for (const y of [150, 151]) for (let c = 0; c < 3; c++) rgb[(y * w + x) * 3 + c] = 40;
  return { w, h, rgb, clean, dots };
}

test('findSpecks finds dark dots on a smooth background and ignores a long line', () => {
  const { w, h, rgb, dots } = scene();
  const r = findSpecks(rgb, w, h);
  assert.equal(r.specks.length, dots.length, JSON.stringify(r.specks.map((s) => [s.x, s.y])));
  for (const [cx, cy] of dots) assert.ok(r.specks.some((s) => Math.abs(s.x - cx) <= 1 && Math.abs(s.y - cy) <= 1), `dot ${cx},${cy}`);
  assert.ok(r.smoothShare > 0.8);
});

test('removeSpecks fills the dots to match their surroundings and leaves everything else alone', () => {
  const { w, h, rgb, clean, dots } = scene();
  const before = Buffer.from(rgb);
  const r = removeSpecks(rgb, w, h);
  assert.deepEqual(rgb, before, 'input untouched');
  assert.equal(r.healed, dots.length);
  for (const [cx, cy] of dots) {
    for (let c = 0; c < 3; c++) {
      const i = (cy * w + cx) * 3 + c;
      assert.ok(Math.abs(r.rgb[i]! - clean[i]!) <= 12, `dot ${cx},${cy} ch ${c}: ${r.rgb[i]} vs ${clean[i]}`);
    }
  }
  // Nothing far from a dot changes (the line included).
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (dots.some(([cx, cy]) => Math.abs(x - cx) <= 8 && Math.abs(y - cy) <= 8)) continue;
      const i = (y * w + x) * 3;
      assert.ok(r.rgb[i] === before[i] && r.rgb[i + 1] === before[i + 1] && r.rgb[i + 2] === before[i + 2], `changed at ${x},${y}`);
    }
  }
});

test('pickCrops takes the densest windows, not overlapping, inside the picture', () => {
  const specks = [
    ...Array.from({ length: 30 }, (_, k) => ({ x: 3000 + (k % 6) * 40, y: 1000 + Math.floor(k / 6) * 40 })),
    ...Array.from({ length: 10 }, (_, k) => ({ x: 500 + k * 30, y: 2500 })),
    { x: 5900, y: 3900 }
  ];
  const crops = pickCrops(specks, 6000, 4000);
  assert.equal(crops.length, 2);
  const has = (c: { left: number; top: number }, x: number, y: number) => x >= c.left && x < c.left + 640 && y >= c.top && y < c.top + 427;
  assert.ok(has(crops[0]!, 3100, 1080));
  assert.ok(has(crops[1]!, 600, 2500));
  for (const c of crops) assert.ok(c.left >= 0 && c.top >= 0 && c.left + 640 <= 6000 && c.top + 427 <= 4000);
  assert.deepEqual(pickCrops([], 6000, 4000), [{ left: 2680, top: 1787 }]);
});
