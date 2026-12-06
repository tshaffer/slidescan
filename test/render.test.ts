import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import sharp from 'sharp';
import { allRows } from '../src/db.js';
import { setDecisions, setSettings } from '../src/decisions/decisions.js';
import { runFeatures } from '../src/features/run.js';
import { MAX_INSET, measureInset, type AnalysisImage } from '../src/process/analysis.js';
const round4 = (v: number) => Math.round(v * 10000) / 10000;
import { mapPoint, ORIENTATION_CODES, type Orientation } from '../src/process/orientation.js';
import {
  appliedInset,
  buildLuts,
  correctionParams,
  measureBlackTrim,
  NO_INSET,
  renderSlide,
  settingsHash,
  warpQuad,
  type EffectiveSettings
} from '../src/process/render.js';
import { resolveAll, runRender } from '../src/process/renderRun.js';
import { pickSheetSample } from '../src/process/sheet.js';
import { SourceSafetyError } from '../src/process/safety.js';
import { createSandbox, stem, writePair, type Sandbox } from './helpers.js';

const identity = buildLuts(null);
const rect = (w: number, h: number) => [
  { x: 0, y: 0 },
  { x: w, y: 0 },
  { x: w, y: h },
  { x: 0, y: h }
];

describe('renderer geometry', () => {
  test('an axis-aligned quad over the whole image copies it exactly; mirroring flips it', () => {
    const w = 7, h = 5;
    const src = Buffer.alloc(w * h * 3);
    for (let i = 0; i < src.length; i++) src[i] = (i * 37) % 256;
    assert.deepEqual(warpQuad(src, w, h, rect(w, h), NO_INSET, w, h, false, identity), src);
    const mirrored = warpQuad(src, w, h, rect(w, h), NO_INSET, w, h, true, identity);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++)
        for (let c = 0; c < 3; c++) assert.equal(mirrored[(y * w + x) * 3 + c], src[(y * w + (w - 1 - x)) * 3 + c]);
  });

  test('picture outside the camera frame stays black, never stretched from the edge', () => {
    const w = 4, h = 4;
    const src = Buffer.alloc(w * h * 3, 200);
    // The window runs 4 px past the right edge: the right half of the output was never captured.
    const out = warpQuad(src, w, h, rect(8, 4), NO_INSET, 8, 4, false, identity);
    for (let y = 0; y < 4; y++) {
      assert.equal(out[(y * 8 + 1) * 3], 200);
      assert.equal(out[(y * 8 + 6) * 3], 0);
    }
  });

  test('every orientation lands a marked pixel where mapPoint says', async () => {
    const w = 6, h = 4;
    const src = Buffer.alloc(w * h * 3);
    src.writeUInt8(255, (1 * w + 5) * 3);
    for (const o of ORIENTATION_CODES) {
      const e: EffectiveSettings = { orientation: o, orientationSource: 'person', quad: rect(w, h), cropSource: 'suggestion', cropClass: 'confident', inset: NO_INSET, autoTrim: false, corrections: null };
      const { jpeg } = await renderSlide({ data: src, width: w, height: h }, e, { quality: 100 });
      const { data, info } = await sharp(jpeg).raw().toBuffer({ resolveWithObject: true });
      let best = { v: -1, x: 0, y: 0 };
      for (let i = 0; i < info.width * info.height; i++) {
        const v = data[i * info.channels]! - data[i * info.channels + 1]!;
        if (v > best.v) best = { v, x: i % info.width, y: Math.floor(i / info.width) };
      }
      assert.deepEqual({ x: best.x, y: best.y }, mapPoint(o as Orientation, 5, 1, w, h), `orientation ${o}`);
    }
  });

  test('the same settings give the same bytes, and the hash follows the settings', async () => {
    const w = 40, h = 30;
    const src = Buffer.alloc(w * h * 3);
    for (let i = 0; i < src.length; i++) src[i] = (i * 13) % 251;
    const e: EffectiveSettings = { orientation: 3, orientationSource: 'suggestion', quad: rect(w, h), cropSource: 'suggestion', cropClass: 'confident', inset: { top: 0.01, right: 0, bottom: 0, left: 0.02 }, autoTrim: false, corrections: null };
    const ident = { captureId: 'cap_x', jpegSha256: 'a'.repeat(64), arwSha256: null, settingsHash: settingsHash('a'.repeat(64), e) };
    const a = await renderSlide({ data: src, width: w, height: h }, e, { identity: ident });
    const b = await renderSlide({ data: Buffer.from(src), width: w, height: h }, { ...e }, { identity: ident });
    assert.ok(a.jpeg.equals(b.jpeg));
    assert.notEqual(settingsHash('a'.repeat(64), e), settingsHash('a'.repeat(64), { ...e, orientation: 1 }));
    assert.notEqual(settingsHash('a'.repeat(64), e), settingsHash('b'.repeat(64), e));
    assert.equal(settingsHash('a'.repeat(64), e), settingsHash('a'.repeat(64), { ...e, orientationSource: 'person' }), 'only what shapes the pixels counts');
  });
});

describe('inset', () => {
  test('the soft edge is applied on mount edges only, beyond the black, and capped', () => {
    const measured = { top: 0.01, right: 0.2, bottom: 0.012, left: 0.008, black: { top: 0.004, right: 0.1 } };
    const i = appliedInset(measured, { left: 30 }, { bottom: 0.03 }, true);
    assert.equal(i.left, 0, 'a widened weak side keeps its margin');
    assert.equal(i.bottom, 0, 'a side past the frame on a cut-off slide has no mount edge');
    assert.equal(i.top, 0.006);
    assert.equal(i.right, MAX_INSET);
    assert.equal(appliedInset(measured, {}, { bottom: 0.001 }, false).bottom, 0.012, 'a negligible touch is still inset');
  });

  test('render-time black trim removes plain black on every side, widened ones included, and nothing else', async () => {
    // A 100 × 60 picture (value 150) inside 10 px of black on the left and 6 px on top.
    const w = 110, h = 66;
    const data = Buffer.alloc(w * h * 3);
    for (let y = 6; y < h; y++) for (let x = 10; x < w; x++) data.fill(150, (y * w + x) * 3, (y * w + x) * 3 + 3);
    const trim = measureBlackTrim(data, w, h);
    assert.deepEqual([trim.top, trim.left, trim.right, trim.bottom], [round4(6 / h), round4(10 / w), 0, 0]);
    // A dark but not black row stops the trim.
    for (let x = 0; x < w; x++) data.fill(40, (0 * w + x) * 3, (0 * w + x) * 3 + 3);
    assert.equal(measureBlackTrim(data, w, h).top, 0);
    const e: EffectiveSettings = { orientation: 1, orientationSource: 'suggestion', quad: rect(w, h), cropSource: 'suggestion', cropClass: 'uncertain', inset: NO_INSET, autoTrim: true, corrections: null };
    data.fill(0, 0, w * 3);
    const out = await renderSlide({ data, width: w, height: h }, e);
    assert.deepEqual([out.width, out.height], [100, 60]);
    const manual = await renderSlide({ data, width: w, height: h }, { ...e, autoTrim: false });
    assert.deepEqual([manual.width, manual.height], [w, h], 'a person’s crop is never trimmed');
  });

  test('plain black inside a loose window is trimmed before the soft edge', () => {
    // 200 × 100 window inside a 4% margin; the top 3 rows of the window are black.
    const winW = 200, winH = 100, mx = 8, my = 4;
    const w = winW + 2 * mx, h = winH + 2 * my;
    const pixels = Buffer.alloc(w * h * 3);
    for (let y = my + 3; y < my + winH; y++) for (let x = mx; x < mx + winW; x++) pixels.fill(180, (y * w + x) * 3, (y * w + x) * 3 + 3);
    const img: AnalysisImage = { path: '', width: w, height: h, pixels, margin: { x: mx, y: my } };
    const inset = measureInset(img);
    assert.equal(inset.black.top, 0.03);
    assert.equal(inset.top, 0.03);
    assert.equal(inset.black.left, 0);
    assert.equal(inset.left, 0);
  });
});

describe('corrections', () => {
  test('off drops the automatic part but keeps a person’s overrides', () => {
    const proposal = { blackPoint: 10, whitePoint: 240, gains: null, exposureEv: 0.4, reasons: [], restoration: [], none: false };
    assert.equal(correctionParams(proposal, 'off', null), null);
    assert.equal(correctionParams(null, 'auto', null), null);
    const off = correctionParams(proposal, 'off', { exposureEv: 0.3 })!;
    assert.deepEqual([off.blackPoint, off.whitePoint, off.exposureEv], [0, 255, 0.3]);
    const auto = correctionParams(proposal, 'auto', { exposureEv: -0.1, warmth: 2 })!;
    assert.deepEqual([auto.blackPoint, auto.whitePoint, auto.exposureEv, auto.warmth], [10, 240, 0.3, 2]);
  });

  test('tables: levels map the end points, midtones brighten for +EV, and stay monotonic', () => {
    const [r] = buildLuts({ blackPoint: 10, whitePoint: 240, gains: null, gainPivots: [0, 0, 0], exposureEv: 0, warmth: 0 });
    assert.equal(r[10], 0);
    assert.equal(r[240], 255);
    const [g] = buildLuts({ blackPoint: 0, whitePoint: 255, gains: null, gainPivots: [0, 0, 0], exposureEv: 0.5, warmth: 0 });
    assert.ok(g[128]! > 140);
    assert.equal(g[0], 0);
    assert.equal(g[255], 255);
    for (const lut of buildLuts({ blackPoint: 6, whitePoint: 230, gains: [1, 1.2, 1.3], gainPivots: [5, 8, 12], exposureEv: -0.3, warmth: 3 }))
      for (let v = 1; v < 256; v++) assert.ok(lut[v]! >= lut[v - 1]!);
  });
});

describe('render runs', () => {
  let sandbox: Sandbox;
  let processed: string;
  const snapshot = (root: string) => {
    const out: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        const st = fs.lstatSync(p);
        out.push(`${path.relative(root, p)} ${st.mtimeMs} ${st.mode}`);
        if (e.isDirectory()) walk(p);
        else out.push(createHash('sha256').update(fs.readFileSync(p)).digest('hex'));
      }
      out.push(`${path.relative(root, d)}/ ${fs.lstatSync(d).mtimeMs}`);
    };
    walk(root);
    return out.join('\n');
  };

  beforeEach(async () => {
    sandbox = createSandbox();
    for (let i = 1; i <= 3; i++) await writePair(path.join(sandbox.root, 'T001'), stem(i));
    await sandbox.scan();
    const ids = sandbox.captures().map((c) => c.capture_id);
    setDecisions(sandbox.db, ids.map((captureId) => ({ captureId, decision: 'keep' as const })));
    await runFeatures(sandbox.db, { sourceRoot: sandbox.root, cacheDir: path.join(path.dirname(sandbox.root), 'out', 'cache') });
    // Stand-in suggestions (stage A needs macOS Vision): the window is the whole 32 × 24 frame.
    const quad = rect(32, 24);
    sandbox.db.prepare(`UPDATE capture_features SET corners_json = ?, angle = 0, slide_width = 32, slide_height = 24`).run(JSON.stringify(quad));
    for (const r of allRows<{ capture_id: string; jpeg_sha256: string; feature_version: number }>(sandbox.db, 'SELECT capture_id, jpeg_sha256, feature_version FROM capture_features')) {
      const crop = { class: 'confident', quad, detected: quad, weakSides: [], extendedBy: {}, missing: { top: 0, right: 0, bottom: 0, left: 0, total: 0 }, insideFrameLoss: 0, reasons: [], inset: { top: 0, right: 0, bottom: 0, left: 0 } };
      sandbox.db
        .prepare(`INSERT INTO process_suggestions (capture_id, suggest_version, jpeg_sha256, feature_version, crop_json, computed_at) VALUES (?, 3, ?, ?, ?, 'now')`)
        .run(r.capture_id, r.jpeg_sha256, r.feature_version, JSON.stringify(crop));
    }
    processed = path.join(path.dirname(sandbox.root), 'processed');
  });
  afterEach(() => sandbox.cleanup());

  test('incremental, resumable, repeatable, and the source is untouched', async () => {
    const before = snapshot(sandbox.root);
    const first = await runRender(sandbox.db, { sourceRoot: sandbox.root, processedDir: processed });
    assert.deepEqual([first.rendered, first.current, first.errors], [3, 0, []]);
    const outputs = () => allRows<{ capture_id: string; output_path: string; output_sha256: string; settings_hash: string }>(sandbox.db, 'SELECT * FROM processed_outputs ORDER BY capture_id');
    const o1 = outputs();
    for (const o of o1) {
      const bytes = fs.readFileSync(path.join(processed, o.output_path));
      assert.equal(createHash('sha256').update(bytes).digest('hex'), o.output_sha256);
      assert.match(o.output_path, /^T001\/DSC0000\d\.jpg$/);
    }

    const again = await runRender(sandbox.db, { sourceRoot: sandbox.root, processedDir: processed });
    assert.deepEqual([again.rendered, again.current], [0, 3]);

    // A changed setting re-renders that slide only.
    setSettings(sandbox.db, [{ captureId: o1[0]!.capture_id, patch: { orientation: 6 } }]);
    // A missing file is redone (an interrupted or damaged run resumes).
    fs.rmSync(path.join(processed, o1[1]!.output_path));
    const third = await runRender(sandbox.db, { sourceRoot: sandbox.root, processedDir: processed });
    assert.deepEqual([third.rendered, third.current], [2, 1]);
    const o3 = outputs();
    assert.notEqual(o3[0]!.settings_hash, o1[0]!.settings_hash);
    assert.equal(o3[1]!.output_sha256, o1[1]!.output_sha256, 'the same settings give the same bytes');

    const forced = await runRender(sandbox.db, { sourceRoot: sandbox.root, processedDir: processed, force: true });
    assert.equal(forced.rendered, 3);
    assert.deepEqual(outputs().map((o) => o.output_sha256), o3.map((o) => o.output_sha256));

    assert.equal(snapshot(sandbox.root), before, 'source bytes, times and folders unchanged');
  });

  test('refuses an output folder inside the source', async () => {
    await assert.rejects(runRender(sandbox.db, { sourceRoot: sandbox.root, processedDir: path.join(sandbox.root, 'out') }), SourceSafetyError);
  });

  test('the comparison sample is deterministic and has no repeats', () => {
    const all = resolveAll(sandbox.db);
    const a = pickSheetSample(all, 2);
    assert.equal(a.length, 2);
    assert.deepEqual(pickSheetSample([...all].reverse(), 2).map((x) => x.row.capture_id), a.map((x) => x.row.capture_id));
    assert.equal(new Set(pickSheetSample(all, 10).map((x) => x.row.capture_id)).size, 3);
  });
});
