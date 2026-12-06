import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import sharp from 'sharp';
import { redo, setDecisions, setSettings, undo } from '../src/decisions/decisions.js';
import { CONFIDENT_ACCURACY_TARGET, evaluateThresholds, leaveOneOutDefault, type Labeled } from '../src/process/report.js';
import { insideFrameLoss, missingArea, suggestCrop, type CropInput } from '../src/process/crop.js';
import { LIMITS, proposeCorrections } from '../src/process/corrections.js';
import type { ImageStats } from '../src/process/analysis.js';
import { fromOps, mapPoint, mirrorShown, ORIENTATION_CODES, orientationOps, turn, type Orientation } from '../src/process/orientation.js';
import { orientImage } from '../src/process/orientImage.js';
import { DEFAULT_THRESHOLDS, faceVote, sameUp, suggestOrientation, textVote, type VisionEvidence } from '../src/process/orientationSuggest.js';
import { assertOutsideSource, runTool, SourceGuard, SourceSafetyError } from '../src/process/safety.js';
import { applyPatch, DEFAULT_SETTINGS, getSettings, SettingsError } from '../src/process/settings.js';
import { ensureCalibrationSample } from '../src/process/suggest.js';
import { createSandbox, stem, writePair, type Sandbox } from './helpers.js';

describe('orientation codes', () => {
  test('ops round-trip and turns compose', () => {
    for (const o of ORIENTATION_CODES) {
      const { rotate, mirror } = orientationOps(o);
      assert.equal(fromOps(rotate, mirror), o);
      assert.equal(turn(turn(turn(turn(o, 90), 90), 90), 90), o);
      assert.equal(turn(turn(o, 90), -90), o);
      assert.equal(turn(o, 180), turn(turn(o, 90), 90));
      assert.equal(mirrorShown(mirrorShown(o)), o);
      assert.notEqual(orientationOps(mirrorShown(o)).mirror, mirror);
    }
  });

  test('mirroring what is shown equals mirroring the picture on screen', () => {
    // Shown = mapPoint(o); mirrorShown(o) must show the left-right mirror of that.
    const w = 6, h = 4;
    for (const o of ORIENTATION_CODES) {
      const m = mirrorShown(o);
      const shownW = orientationOps(o).rotate % 180 ? h : w;
      for (const [x, y] of [[0, 0], [5, 1], [2, 3]] as const) {
        const a = mapPoint(o, x, y, w, h);
        const b = mapPoint(m, x, y, w, h);
        assert.deepEqual(b, { x: shownW - 1 - a.x, y: a.y }, `orientation ${o}`);
      }
    }
  });

  test('the rendered image matches mapPoint for all 8 codes', async () => {
    const w = 5, h = 3;
    const pixels = Buffer.alloc(w * h * 3);
    pixels.writeUInt8(255, (1 * w + 4) * 3); // one red pixel at (4, 1)
    const png = await sharp(pixels, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
    for (const o of ORIENTATION_CODES) {
      const { data, info } = await (await orientImage(png, o)).raw().toBuffer({ resolveWithObject: true });
      let found: { x: number; y: number } | null = null;
      for (let i = 0; i < info.width * info.height; i++) if (data[i * info.channels]! > 128) found = { x: i % info.width, y: Math.floor(i / info.width) };
      assert.deepEqual(found, mapPoint(o, 4, 1, w, h), `orientation ${o}`);
    }
  });
});

describe('processing settings', () => {
  test('patches are validated', () => {
    assert.throws(() => applyPatch(DEFAULT_SETTINGS, { orientation: 9 as Orientation }), SettingsError);
    assert.throws(() => applyPatch(DEFAULT_SETTINGS, { bogus: 1 } as never), SettingsError);
    assert.throws(() => applyPatch(DEFAULT_SETTINGS, { orientationConfirmed: true }), SettingsError);
    assert.throws(() => applyPatch(DEFAULT_SETTINGS, { crop: [{ x: 0, y: 0 }] }), SettingsError);
    assert.throws(() => applyPatch(DEFAULT_SETTINGS, { corrections: 'max' as never }), SettingsError);
    assert.equal(applyPatch(DEFAULT_SETTINGS, { orientationConfirmed: true, orientationUnclear: true }).orientation, null);
    assert.equal(applyPatch(DEFAULT_SETTINGS, { orientation: 3, orientationConfirmed: true }).orientation, 3);
  });
});

describe('settings in the decision log', () => {
  let sandbox: Sandbox;
  let ids: string[];
  beforeEach(async () => {
    sandbox = createSandbox();
    for (let i = 1; i <= 3; i++) await writePair(path.join(sandbox.root, 'T001'), stem(i));
    for (let i = 4; i <= 6; i++) await writePair(path.join(sandbox.root, 'T002'), stem(i));
    await sandbox.scan();
    ids = sandbox.captures().map((c) => c.capture_id);
  });
  afterEach(() => sandbox.cleanup());

  test('undo and redo cover settings, and decisions stay untouched', () => {
    setDecisions(sandbox.db, [{ captureId: ids[0]!, decision: 'keep' }]);
    setSettings(sandbox.db, [
      { captureId: ids[0]!, patch: { orientation: 3, orientationConfirmed: true } },
      { captureId: ids[1]!, patch: { orientation: 6 } }
    ]);
    assert.equal(getSettings(sandbox.db, ids[0]!).orientation, 3);
    setSettings(sandbox.db, [{ captureId: ids[0]!, patch: { orientation: 8 } }]);
    assert.equal(getSettings(sandbox.db, ids[0]!).orientation, 8);

    const u = undo(sandbox.db);
    assert.deepEqual(u?.settings.map((s) => s.capture_id), [ids[0]]);
    assert.equal(getSettings(sandbox.db, ids[0]!).orientation, 3);
    undo(sandbox.db);
    assert.deepEqual(getSettings(sandbox.db, ids[0]!), DEFAULT_SETTINGS);
    assert.deepEqual(getSettings(sandbox.db, ids[1]!), DEFAULT_SETTINGS);
    redo(sandbox.db);
    assert.equal(getSettings(sandbox.db, ids[1]!).orientation, 6);
    // Defaults leave no row behind.
    setSettings(sandbox.db, [{ captureId: ids[1]!, patch: { orientation: null } }]);
    assert.equal((sandbox.db.prepare('SELECT COUNT(*) AS n FROM process_settings WHERE capture_id = ?').get(ids[1]!) as { n: number }).n, 0);
  });

  test('an invalid patch changes nothing', () => {
    assert.throws(() => setSettings(sandbox.db, [{ captureId: ids[0]!, patch: { orientation: 3 } }, { captureId: ids[1]!, patch: { status: 'done' as never } }]), SettingsError);
    assert.deepEqual(getSettings(sandbox.db, ids[0]!), DEFAULT_SETTINGS);
  });

  test('the calibration sample is stratified by batch and fixed once made', () => {
    setDecisions(sandbox.db, ids.map((captureId) => ({ captureId, decision: 'keep' as const })));
    const first = ensureCalibrationSample(sandbox.db, 2);
    // At least 6 per batch, or the whole batch when smaller.
    assert.equal(first.length, 6);
    setDecisions(sandbox.db, [{ captureId: ids[0]!, decision: 'reject', reason: 'Other' }]);
    assert.deepEqual(ensureCalibrationSample(sandbox.db, 2), first);
  });
});

describe('crop suggestions', () => {
  const W = 6000, H = 4000;
  const rect = (x0: number, y0: number, x1: number, y1: number) => [
    { x: x0, y: y0 },
    { x: x1, y: y0 },
    { x: x1, y: y1 },
    { x: x0, y: y1 }
  ];
  const input = (corners: CropInput['corners'], extra: Partial<CropInput> = {}): CropInput => ({
    corners,
    frameWidth: W,
    frameHeight: H,
    areaStatus: 'ok',
    areaFlags: [],
    edgeSupport: [1, 1, 1, 1],
    batchSize: null,
    ...extra
  });

  test('missing area is estimated per side', () => {
    assert.equal(missingArea(rect(1000, 500, 5000, 3500), W, H).total, 0);
    const m = missingArea(rect(2000, 500, 6400, 3500), W, H); // 400 of 4400 past the right edge
    assert.ok(Math.abs(m.right - 400 / 4400) < 0.01, String(m.right));
    assert.equal(m.left, 0);
    assert.ok(insideFrameLoss(rect(2000, 500, 6400, 3500), W, H) < 0.01, 'a square cut loses nothing extra');
  });

  test('classes: confident, cut-off and uncertain stay apart', () => {
    assert.equal(suggestCrop(input(rect(1000, 500, 5000, 3500))).class, 'confident');
    const cut = suggestCrop(input(rect(2000, 500, 6400, 3500), { areaStatus: 'low-confidence', areaFlags: ['window reaches the frame edge'] }));
    assert.equal(cut.class, 'cut-off');
    assert.deepEqual(cut.quad, cut.detected, 'a cut-off crop keeps the whole window');
    const weak = suggestCrop(input(rect(1000, 500, 4800, 3500), { areaStatus: 'low-confidence', areaFlags: ['weak edge'], edgeSupport: [1, 0.2, 1, 1], batchSize: { width: 4000, height: 3000 } }));
    assert.equal(weak.class, 'uncertain');
    assert.deepEqual(weak.weakSides, ['right']);
    // Widened to the usual 4000 plus a 1% margin, never narrowed.
    assert.ok(Math.abs(weak.quad[1]!.x - (4800 + 200 + 38)) < 1, String(weak.quad[1]!.x));
    assert.equal(weak.quad[0]!.x, 1000);
  });

  test('a corner past two frame edges trims only what it must', () => {
    // 300 px past the right and 200 px past the bottom of a 4000 × 3000 window.
    const q = rect(2300, 1200, 6300, 4200);
    const m = missingArea(q, W, H);
    assert.ok(m.right > 0 && m.bottom > 0 && m.top === 0 && m.left === 0, JSON.stringify(m));
    const loss = insideFrameLoss(q, W, H);
    const expected = 1 - (3700 * 2800) / (4000 * 3000 - (4000 * 3000 - 3700 * 2800));
    assert.ok(Math.abs(loss - expected) < 0.01, `${loss} vs ${expected}`);
  });

  test('touching the frame by a negligible amount is not cut-off', () => {
    const tilted = [{ x: 1000, y: 500 }, { x: 6000, y: 480 }, { x: 6020, y: 3500 }, { x: 1020, y: 3520 }];
    const s = suggestCrop(input(tilted, { areaStatus: 'low-confidence', areaFlags: ['window reaches the frame edge'] }));
    assert.equal(s.class, 'confident');
    assert.ok(s.missing.total > 0 && s.missing.total < 0.005);
  });
});

describe('proposed corrections', () => {
  const stats = (over: Partial<ImageStats> & { lo?: number[]; hi?: number[] } = {}): ImageStats => ({
    percentiles: [0, 1, 2].map((c) => ({ p001: over.lo?.[c] ?? 0, p005: (over.lo?.[c] ?? 0) + 2, p50: 120, p995: (over.hi?.[c] ?? 255) - 2, p999: over.hi?.[c] ?? 255 })),
    meanLuma: over.meanLuma ?? 120,
    meanSaturation: over.meanSaturation ?? 0.3,
    clippedHighlights: over.clippedHighlights ?? 0,
    clippedShadows: 0
  });
  const q = { sharpness: 500, contrast: 50 };

  test('a full-range, balanced slide is left alone', () => {
    const p = proposeCorrections(stats(), q);
    assert.ok(p.none);
    assert.deepEqual(p.restoration, []);
  });

  test('levels and exposure are capped', () => {
    const p = proposeCorrections(stats({ lo: [60, 60, 60], hi: [180, 180, 180], meanLuma: 20 }), q);
    assert.equal(p.blackPoint, LIMITS.maxBlackShift);
    assert.equal(p.whitePoint, 255 - LIMITS.maxWhiteShift);
    assert.equal(p.exposureEv, LIMITS.maxExposureEv);
  });

  test('fading needs unbalanced channels and low saturation', () => {
    const faded = stats({ lo: [0, 0, 60], hi: [255, 255, 150], meanSaturation: 0.1 });
    const p = proposeCorrections(faded, q);
    assert.ok(p.gains && p.gains[2] === LIMITS.maxGain && p.gains[0] === 1);
    assert.ok(p.restoration.some((r) => r.includes('heavy fading')));
    assert.equal(proposeCorrections({ ...faded, meanSaturation: 0.4 }, q).gains, null, 'a strongly colored slide is not faded');
  });
});

describe('orientation suggestions', () => {
  const cls = (scores: Record<number, number>): VisionEvidence['classify'] =>
    Object.fromEntries(Object.entries(scores).map(([k, v]) => [k, [['outdoor', v]] as Array<[string, number]>]));

  test('faces: upright in exactly one rotation', () => {
    const e: VisionEvidence = { faces: { 1: [{ c: 0.9, roll: 90, size: 0.1 }], 3: [{ c: 0.9, roll: 4, size: 0.1 }] } };
    assert.equal(faceVote(e, 25), 3);
    assert.equal(faceVote({ faces: { 1: [{ c: 0.9, roll: 3, size: 0.1 }], 3: [{ c: 0.9, roll: 4, size: 0.1 }] } }, 25), null);
  });

  test('text: mirrored only when mirrored readings clearly dominate', () => {
    assert.deepEqual(textVote({ text: { 2: { words: ['HOTEL'], letters: 5, conf: 0.9 } } }, 5), { mirrored: true, orientation: 2 });
    assert.deepEqual(textVote({ text: { 1: { words: ['HOTEL'], letters: 5, conf: 0.9 }, 2: { words: ['HOTEL'], letters: 5, conf: 0.6 } } }, 5), { mirrored: false, orientation: 1 });
    assert.equal(textVote({ text: { 1: { words: ['AT'], letters: 2, conf: 0.9 } } }, 5), null);
  });

  test('classifier confident at a wide margin, or when it agrees with the batch default', () => {
    const wide = suggestOrientation({ classify: cls({ 1: 0.1, 6: 0.1, 3: 0.6, 8: 0.1 }) }, null);
    assert.deepEqual([wide.orientation, wide.basis, wide.confident], [3, 'classifier', true]);
    const narrow = { classify: cls({ 1: 0.1, 6: 0.1, 3: 0.3, 8: 0.2 }) };
    assert.equal(suggestOrientation(narrow, null).confident, false);
    assert.equal(suggestOrientation(narrow, 3).confident, true);
    const none = suggestOrientation({ classify: cls({ 1: 0.3, 6: 0.3, 3: 0.32, 8: 0.3 }) }, 3);
    assert.deepEqual([none.orientation, none.basis, none.confident], [3, 'batch-default', false]);
  });

  test('mirror is applied only from text, keeping the same up', () => {
    const s = suggestOrientation({ classify: cls({ 1: 0.1, 6: 0.1, 3: 0.6, 8: 0.1 }), text: { 4: { words: ['HOTEL'], letters: 5, conf: 0.9 } } }, null);
    assert.ok(s.mirrorEvidence);
    assert.ok(orientationOps(s.orientation).mirror);
    assert.ok(sameUp(s.orientation, 3));
    assert.equal(suggestOrientation(null, 3).confident, false);
  });

  test('calibration replay: batch defaults never use the slide’s own label', () => {
    const items: Labeled[] = Array.from({ length: 6 }, (_, i) => ({ id: `c${i}`, batch: 'T1', stem: `s${i}`, label: (i === 0 ? 1 : 3) as Orientation, evidence: null }));
    assert.equal(leaveOneOutDefault(items, items[1]!), 3);
    assert.equal(leaveOneOutDefault(items.slice(0, 5), items[1]!), null, 'needs 5 other labels');
    const e = evaluateThresholds(items, DEFAULT_THRESHOLDS);
    assert.equal(e.right, 5);
    assert.equal(e.confident, 0, 'a batch default alone is never confident');
    assert.ok(CONFIDENT_ACCURACY_TARGET >= 0.95);
  });
});

describe('source safeguards', () => {
  let base: string;
  let source: string;
  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'slidescan-safety-'));
    source = path.join(base, 'source');
    fs.mkdirSync(path.join(source, 'T001'), { recursive: true });
    fs.writeFileSync(path.join(source, 'T001', 'a.jpg'), 'x');
  });
  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

  test('tools never get a path inside the source', async () => {
    assert.throws(() => assertOutsideSource(source, path.join(source, 'T001', 'a.jpg')), SourceSafetyError);
    assert.throws(() => assertOutsideSource(source, source), SourceSafetyError);
    assertOutsideSource(source, path.join(base, 'cache'));
    assert.throws(() => runTool(source, '/bin/cat', [path.join(source, 'T001', 'a.jpg')], { cwd: path.join(base, 'scratch') }), SourceSafetyError);
    assert.throws(() => runTool(source, '/bin/cat', [], { cwd: path.join(base, 'scratch'), input: [path.join(source, 'T001', 'a.jpg')] }), SourceSafetyError);
    assert.throws(() => runTool(source, '/bin/cat', [], { cwd: path.join(source, 'T001') }), SourceSafetyError);
    const lines: string[] = [];
    const r = await runTool(source, '/bin/cat', [], { cwd: path.join(base, 'scratch'), input: ['hello'], onLine: (l) => lines.push(l) });
    assert.equal(r.code, 0);
    assert.deepEqual(lines, ['hello']);
  });

  test('the guard stops when anything appears in the source', () => {
    const guard = new SourceGuard(source);
    guard.check();
    fs.writeFileSync(path.join(source, 'T001', 'a.jpg.tmp'), 'oops');
    assert.throws(() => guard.check(), SourceSafetyError);
  });

  test('a guard watching some batches ignores a new batch elsewhere, but not writes in its own', () => {
    const guard = new SourceGuard(source, ['T001']);
    fs.mkdirSync(path.join(source, 'TAaron-1'));
    fs.writeFileSync(path.join(source, 'TAaron-1', 'new.jpg'), 'x');
    guard.check();
    fs.writeFileSync(path.join(source, 'T001', 'a.jpg.tmp'), 'oops');
    assert.throws(() => guard.check(), SourceSafetyError);
    assert.throws(() => new SourceGuard(source, ['../elsewhere']), SourceSafetyError);
  });
});

describe('processed-output folder', () => {
  test('defaults outside the scans and refuses a folder inside them', async () => {
    const { DEFAULT_PROCESSED_DIR, loadConfig } = await import('../src/config.js');
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'slidescan-config-'));
    try {
      const write = (extra: object) => {
        const file = path.join(base, `config-${Math.random()}.json`);
        fs.writeFileSync(file, JSON.stringify({ sourceRoot: path.join(base, 'scans'), reportsDir: path.join(base, 'reports'), ...extra }));
        return file;
      };
      assert.equal(loadConfig({ config: write({}) }).processedDir, DEFAULT_PROCESSED_DIR);
      assert.throws(() => loadConfig({ config: write({ processedDir: path.join(base, 'scans', 'out') }) }), /outside the source/);
      assert.throws(() => loadConfig({ config: write({ processedDir: base }) }), /outside the source/);
      assert.equal(loadConfig({ config: write({ processedDir: path.join(base, 'processed') }) }).processedDir, path.join(base, 'processed'));
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
