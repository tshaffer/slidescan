import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { nullShift, visibility } from '../src/dust/dustCheck.js';
import { accumulate, boxBlur, DUST, findCandidates, isConfirmed, newAccumulator, radialProfile } from '../src/dust/stack.js';

const W = 300;
const H = 200;
// The slide sits inside the frame, as in real captures (blurs run out at the frame edge).
const quad = [
  { x: 40, y: 35 },
  { x: W - 40, y: 35 },
  { x: W - 40, y: H - 35 },
  { x: 40, y: H - 35 }
];

/** Deterministic pseudo-random numbers. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = Math.imul(s ^ (s >>> 15), 2246822507) + 0x9e3779b9) >>> 0) / 4294967296;
}

/** A bright, textured "slide" (different each seed), optionally with a fixed dark disc. */
function capture(seed: number, spot: { x: number; y: number; r: number; depth: number } | null): { img: Uint8Array; bg: Uint8Array } {
  const rand = rng(seed);
  const coarse = new Float32Array(W * H);
  for (let i = 0; i < coarse.length; i++) coarse[i] = rand();
  const texture = boxBlur(boxBlur(coarse, W, H, 6), W, H, 6);
  const img = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      let v = 110 + (texture[i]! - 0.5) * 400 + (rand() - 0.5) * 16;
      if (spot && Math.hypot(x - spot.x, y - spot.y) <= spot.r) v *= 1 - spot.depth;
      img[i] = Math.max(0, Math.min(255, Math.round(v)));
    }
  }
  const f = Float32Array.from(img);
  const bgF = boxBlur(boxBlur(boxBlur(f, W, H, DUST.bgSigma), W, H, DUST.bgSigma), W, H, DUST.bgSigma);
  return { img, bg: Uint8Array.from(bgF, (v) => Math.round(v)) };
}

function stack(n: number, spot: { x: number; y: number; r: number; depth: number } | null) {
  const acc = newAccumulator(W, H);
  for (let k = 0; k < n; k++) {
    const { img, bg } = capture(k + 1, spot);
    accumulate(acc, img, bg, quad);
  }
  return findCandidates(acc);
}

describe('dust check', () => {
  test('a fixed dark spot shared by every capture is found at its place', () => {
    const m = stack(60, { x: 150, y: 100, r: 4, depth: 0.06 });
    assert.ok(m.candidates.length >= 1);
    const top = m.candidates[0]!;
    assert.ok(Math.hypot(top.ax - 150, top.ay - 100) <= 3, `top candidate at ${top.ax},${top.ay}`);
    assert.ok(top.z >= DUST.zThreshold, `z ${top.z}`);
  });

  test('without the fixed spot, nothing is found there', () => {
    const m = stack(60, null);
    assert.ok(m.candidates.every((c) => Math.hypot(c.ax - 150, c.ay - 100) > 10));
  });

  test('a stack of too few captures gives no usable area', () => {
    const m = stack(DUST.minCount - 1, { x: 150, y: 100, r: 4, depth: 0.06 });
    assert.equal(m.usablePixels, 0);
    assert.deepEqual(m.candidates, []);
  });

  test('the full-size profile measures depth and size, and confirmation needs both halves', () => {
    const size = 240;
    const disc = (depth: number, seed: number) => {
      const rand = rng(seed);
      const a = new Float32Array(size * size);
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) a[y * size + x] = 1 + (rand() - 0.5) * 0.02 - (Math.hypot(x - 120, y - 120) <= 12 ? depth : 0);
      return a;
    };
    const p = radialProfile(disc(0.04, 1), size, 120, 120);
    assert.ok(Math.abs(p.depth - 0.04) < 0.008, `depth ${p.depth}`);
    assert.ok(p.diameter !== null && p.diameter >= 18 && p.diameter <= 30, `diameter ${p.diameter}`);
    const half = (d: number, s: number) => radialProfile(disc(d, s), size, 120, 120);
    assert.equal(isConfirmed(p, [half(0.04, 2), half(0.04, 3)]), true);
    assert.equal(isConfirmed(p, [half(0.04, 2), half(0, 3)]), false, 'missing from one half');
    assert.equal(isConfirmed(radialProfile(disc(0, 4), size, 120, 120), [half(0, 5), half(0, 6)]), false, 'no spot');
  });

  test('null-test offsets are deterministic and bounded; visibility wording follows depth', () => {
    assert.deepEqual(nullShift('abc'), nullShift('abc'));
    for (const id of ['a', 'b', 'capture-123', 'x'.repeat(40)]) {
      const s = nullShift(id);
      assert.ok(Math.abs(s.x) <= 400 && Math.abs(s.y) <= 400);
    }
    assert.match(visibility(0.06), /noticeable/);
    assert.match(visibility(0.03), /faint/);
    assert.match(visibility(0.01), /very faint/);
  });
});
