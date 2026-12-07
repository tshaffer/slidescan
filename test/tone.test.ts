import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyRawFit, FIT_KNEE, fitRawToJpeg, softCurve, softLut, srgbDecode, srgbEncode } from '../src/process/tone.js';

test('softCurve keeps black, white and mid-gray, lifts shadows and pulls highlights in', () => {
  for (const s of [0.35, 0.7]) {
    assert.ok(Math.abs(softCurve(0, s)) < 1e-9);
    assert.ok(Math.abs(softCurve(1, s) - 1) < 1e-9);
    assert.ok(Math.abs(softCurve(0.5, s) - 0.5) < 1e-9);
    assert.ok(softCurve(0.15, s) > 0.15);
    assert.ok(softCurve(0.85, s) < 0.85);
  }
  assert.ok(softCurve(0.15, 0.7) > softCurve(0.15, 0.35));
  const lut = softLut(0.35);
  for (let v = 1; v < 256; v++) assert.ok(lut[v]! >= lut[v - 1]!, 'monotonic');
});

test('srgb encode and decode are inverses', () => {
  for (const x of [0, 0.002, 0.18, 0.5, 1]) assert.ok(Math.abs(srgbDecode(srgbEncode(x)) - x) < 1e-9);
});

test('fitRawToJpeg learns the camera curve and rolls off what the JPEG clipped', () => {
  // A synthetic "camera": JPEG = contrasty curve of linear RAW × 3, clipped at 255.
  const camera = (v: number) => Math.min(255, Math.round(255 * Math.pow(Math.min(1, (v / 65535) * 3), 0.5)));
  const w = 200, h = 200;
  const lin = new Uint16Array(w * h * 3);
  const jpeg = Buffer.alloc(w * h * 3);
  for (let p = 0; p < w * h; p++) {
    const v = Math.round(65535 * Math.pow(2, -10 + (p / (w * h)) * 10)); // −10 stops … 0, so the top 1.6 stops clip
    for (let ch = 0; ch < 3; ch++) {
      lin[p * 3 + ch] = v;
      jpeg[p * 3 + ch] = camera(v);
    }
  }
  const fit = fitRawToJpeg(lin, jpeg, w, { x0: 0, y0: 0, x1: w, y1: h });
  const out = applyRawFit(lin, fit);
  // Unclipped midtones reproduce the JPEG.
  for (const p of [Math.floor(w * h * 0.4), Math.floor(w * h * 0.6)]) assert.ok(Math.abs(out[p * 3]! - jpeg[p * 3]!) <= 3, `p ${p}: ${out[p * 3]} vs ${jpeg[p * 3]}`);
  // Where the JPEG is flat at 255, the fit still rises, and stays below 255.
  const clipped = [0.9, 0.95, 0.999].map((f) => out[Math.floor(w * h * f) * 3]!);
  assert.ok(clipped[0]! < clipped[1]! && clipped[1]! < clipped[2]!, `rising: ${clipped}`);
  assert.ok(clipped[2]! <= 255 && clipped[0]! >= FIT_KNEE);
  // Monotonic tables.
  for (let v = 1; v < 65536; v++) assert.ok(fit.luts[0][v]! >= fit.luts[0][v - 1]!);
});
