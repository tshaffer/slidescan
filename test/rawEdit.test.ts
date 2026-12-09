import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { allRows } from '../src/db.js';
import { setDecisions, setSettings } from '../src/decisions/decisions.js';
import { runFeatures } from '../src/features/run.js';
import type { Point } from '../src/features/geometry.js';
import type { Orientation } from '../src/process/orientation.js';
import type { Inset } from '../src/process/render.js';
import { runRender } from '../src/process/renderRun.js';
import { prepareRawEdits, RawEditError, checkWorkingDir, type RawEditOptions } from '../src/rawEdit/prepare.js';
import { cameraRawCrop, cameraRawSize, sidecarXml } from '../src/rawEdit/sidecar.js';
import { createSandbox, stem, writePair, type Sandbox } from './helpers.js';

/**
 * The slides tested in Camera Raw 19.0 (December 2026): SlideScan's settings, the sidecar
 * values that Camera Raw showed exactly as SlideScan's JPEG, and the sizes it reported.
 */
interface Validated {
  name: string;
  orientation: Orientation;
  quad: Point[];
  inset: Inset;
  slideScan: [number, number];
  sidecar: { top: number; left: number; bottom: number; right: number; angle: number };
}
const VALIDATED: Validated[] = [
  {
    name: 'T001/DSC02587 (180°)',
    orientation: 3,
    quad: [{ x: 427.1, y: 605.5 }, { x: 5247.3, y: 190.8 }, { x: 5529.8, y: 3473.9 }, { x: 709.5, y: 3888.6 }],
    inset: { top: 0.0118, right: 0.0072, bottom: 0.0163, left: 0.0111 },
    slideScan: [4750, 3203],
    sidecar: { top: 0.159909, left: 0.080652, bottom: 0.855843, right: 0.915078, angle: -4.917175 }
  },
  {
    name: 'TBatch-1/DSC03548 (90° counterclockwise)',
    orientation: 8,
    quad: [{ x: 515, y: 975.3 }, { x: 5053.2, y: 219.1 }, { x: 5552, y: 3212.4 }, { x: 1013.7, y: 3968.6 }],
    inset: { top: 0, right: 0, bottom: 0, left: 0 },
    slideScan: [3035, 4601],
    sidecar: { top: 0.243824, left: 0.085828, bottom: 0.803101, right: 0.92533, angle: -9.460006 }
  },
  {
    name: 'TBatch-2/DSC04251 (180° and mirrored)',
    orientation: 4,
    quad: [{ x: 383, y: 671.1 }, { x: 5220.4, y: 74.9 }, { x: 5634.7, y: 3436.7 }, { x: 797.3, y: 4032.8 }],
    inset: { top: 0.0222, right: 0.0248, bottom: 0.038, left: 0.0197 },
    slideScan: [4657, 3183],
    sidecar: { top: 0.183491, left: 0.081249, bottom: 0.830928, right: 0.916498, angle: -7.025628 }
  },
  {
    name: 'TBatch-5/DSC05392 (90° clockwise and mirrored)',
    orientation: 7,
    quad: [{ x: 426.3, y: 670.4 }, { x: 5256.2, y: 87.5 }, { x: 5656.1, y: 3400.2 }, { x: 826.1, y: 3983.1 }],
    inset: { top: 0.0208, right: 0.0154, bottom: 0.0237, left: 0.0168 },
    slideScan: [3188, 4708],
    sidecar: { top: 0.182383, left: 0.085959, bottom: 0.832662, right: 0.9287, angle: -6.881931 }
  }
];

describe('Camera Raw sidecars: the crop model', () => {
  for (const v of VALIDATED) {
    test(`${v.name}: the validated sidecar values, and Camera Raw's size equals SlideScan's`, () => {
      const crop = cameraRawCrop(v.quad, v.inset, v.orientation);
      for (const k of ['top', 'left', 'bottom', 'right', 'angle'] as const) assert.ok(Math.abs(crop[k] - v.sidecar[k]) < 1e-6, `${k}: ${crop[k]} vs ${v.sidecar[k]}`);
      assert.ok(crop.insideFrame);
      assert.ok(crop.misfit < 0.1);
      const size = cameraRawSize(crop);
      assert.deepEqual([size.width, size.height, size.scale], [...v.slideScan, 1]);
      // The sidecar carries these exact values.
      const xml = sidecarXml(crop);
      assert.match(xml, new RegExp(`tiff:Orientation="${v.orientation}"`));
      assert.match(xml, new RegExp(`crs:CropAngle="${v.sidecar.angle.toFixed(6)}"`));
      assert.match(xml, new RegExp(`crs:CropRight="${v.sidecar.right.toFixed(6)}"`));
    });
  }

  test("the sizes Camera Raw showed for the sidecars that didn't match (the model explains every one)", () => {
    // Test A/B on DSC02587: the straightened rectangle's edges given as corners.
    const ab = { orientation: 3 as Orientation, left: 0.102072, top: 0.107547, right: 0.893658, bottom: 0.908205 };
    assert.deepEqual(cameraRawSize({ ...ab, angle: -4.917263 }), { width: 4458, height: 3598, scale: 1 });
    assert.deepEqual(cameraRawSize({ ...ab, angle: 4.917263 }), { width: 5007, height: 2784, scale: 1 });
    // The display-frame (T) variants. DSC03548_T runs past the capture: Camera Raw shrank it to fit.
    const t3548 = cameraRawSize({ orientation: 8, left: 0.054777, top: 0.157796, right: 0.992148, bottom: 0.831045, angle: -9.460006 });
    assert.deepEqual([t3548.width, t3548.height], [3277, 4672]);
    assert.ok(t3548.scale < 0.92);
    assert.deepEqual(cameraRawSize({ orientation: 7, left: 0.167338, top: 0.0713, right: 0.817617, bottom: 0.914041, angle: 6.881931 }), { width: 2879, height: 4277, scale: 1 });
    assert.deepEqual(cameraRawSize({ orientation: 4, left: 0.146142, top: 0.026666, right: 0.851605, bottom: 0.958915, angle: 7.025628 }).width, 4657);
  });

  test('every orientation keeps the capture-frame corners; only tiff:Orientation and the turned size change', () => {
    const v = VALIDATED[0]!;
    const base = cameraRawCrop(v.quad, v.inset, 1);
    for (const o of [1, 2, 3, 4, 5, 6, 7, 8] as Orientation[]) {
      const c = cameraRawCrop(v.quad, v.inset, o);
      assert.deepEqual([c.left, c.top, c.right, c.bottom, c.angle], [base.left, base.top, base.right, base.bottom, base.angle]);
      const s = cameraRawSize(c);
      assert.deepEqual([s.width, s.height], [5, 6, 7, 8].includes(o) ? [3203, 4750] : [4750, 3203]);
      assert.match(sidecarXml(c), new RegExp(`tiff:Orientation="${o}"`));
    }
  });

  test('a crop past the edge of the capture is flagged, with the tighter size Camera Raw will show', () => {
    // A cut-off slide: the window runs 150 px off the top of the capture.
    const quad = [{ x: 300, y: -150 }, { x: 5700, y: -150 }, { x: 5700, y: 3500 }, { x: 300, y: 3500 }];
    const crop = cameraRawCrop(quad, { top: 0, right: 0, bottom: 0, left: 0 }, 1);
    assert.equal(crop.insideFrame, false);
    assert.deepEqual(cameraRawSize(crop), { width: 5400, height: 3650, scale: 1 }); // fits once moved down
    const tall = cameraRawCrop([{ x: 300, y: -150 }, { x: 5700, y: -150 }, { x: 5700, y: 4100 }, { x: 300, y: 4100 }], { top: 0, right: 0, bottom: 0, left: 0 }, 1);
    const s = cameraRawSize(tall);
    assert.equal(s.height, 4000);
    assert.ok(s.scale < 1);
    assert.equal(s.width, Math.round(5400 * (4000 / 4250)));
  });
});

describe('raw-edit: ready-to-edit RAW/XMP pairs', () => {
  let sandbox: Sandbox;
  let base: string;
  let ids: Map<string, string>;
  let options: RawEditOptions;
  const sha = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const id = (name: string) => ids.get(name)!;
  const snapshot = (dir: string) => {
    const out: Record<string, string> = {};
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else out[path.relative(dir, p)] = `${sha(p)} ${fs.statSync(p).mtimeMs}`;
      }
    };
    walk(dir);
    return out;
  };

  beforeEach(async () => {
    sandbox = createSandbox();
    base = path.dirname(sandbox.root);
    for (let i = 1; i <= 3; i++) await writePair(path.join(sandbox.root, 'T001'), stem(i));
    await sandbox.scan();
    ids = new Map(
      allRows<{ capture_id: string; batch: string; stem: string }>(sandbox.db, 'SELECT c.capture_id, b.relative_path AS batch, c.stem_key AS stem FROM captures c JOIN batches b ON b.batch_id = c.batch_id').map((c) => [
        `${c.batch}/${c.stem}`,
        c.capture_id
      ])
    );
    const all = [...ids.values()];
    setDecisions(sandbox.db, all.map((captureId) => ({ captureId, decision: 'keep' as const })));
    await runFeatures(sandbox.db, { sourceRoot: sandbox.root, cacheDir: path.join(base, 'cache') });
    // A slightly tilted window in the 32 × 24 fixture.
    const quad = [{ x: 3, y: 4 }, { x: 28, y: 2 }, { x: 29.5, y: 19 }, { x: 4.5, y: 21 }];
    for (const r of allRows<{ capture_id: string; jpeg_sha256: string; feature_version: number }>(sandbox.db, 'SELECT capture_id, jpeg_sha256, feature_version FROM capture_features')) {
      const crop = { class: 'manual', quad, detected: quad, weakSides: [], extendedBy: {}, missing: { top: 0, right: 0, bottom: 0, left: 0, total: 0 }, insideFrameLoss: 0, reasons: [], inset: {} };
      sandbox.db
        .prepare(`INSERT INTO process_suggestions (capture_id, suggest_version, jpeg_sha256, feature_version, crop_json, computed_at) VALUES (?, 3, ?, ?, ?, 'now')`)
        .run(r.capture_id, r.jpeg_sha256, r.feature_version, JSON.stringify(crop));
    }
    setSettings(sandbox.db, all.map((captureId) => ({ captureId, patch: { status: 'approved', orientation: 8, crop: quad } })));
    await runRender(sandbox.db, { sourceRoot: sandbox.root, processedDir: path.join(base, 'processed') });
    fs.mkdirSync(path.join(base, 'hand'));
    options = {
      sourceRoot: sandbox.root,
      handEditsDir: path.join(base, 'hand'),
      protectedDirs: { 'import root': path.join(base, 'library'), processed: path.join(base, 'processed') },
      frame: { width: 32, height: 24 }
    };
  });
  afterEach(() => sandbox.cleanup());

  test('copies the ARW and writes the sidecar; again is a no-op; the masters are never touched', async () => {
    const before = snapshot(sandbox.root);
    const [l] = await prepareRawEdits(sandbox.db, ['T001/DSC00001'], options);
    assert.equal(l!.error, null);
    assert.deepEqual([l!.ok, l!.arw, l!.xmp], [true, 'copied', 'created']);
    const work = path.join(base, 'hand', 'T001', 'work');
    assert.equal(l!.arwPath, path.join(work, 'DSC00001.ARW'));
    assert.equal(l!.xmpPath, path.join(work, 'DSC00001.xmp'));
    assert.equal(sha(l!.arwPath!), sha(path.join(sandbox.root, 'T001', 'DSC00001.ARW')));
    const xml = fs.readFileSync(l!.xmpPath!, 'utf-8');
    assert.match(xml, /tiff:Orientation="8"/);
    assert.match(xml, /crs:HasCrop="True"/);
    assert.equal(l!.crop!.orientation, 8);
    assert.deepEqual([l!.cameraRaw!.width, l!.cameraRaw!.height], [l!.slideScan!.width, l!.slideScan!.height].map((x) => x));
    const [again] = await prepareRawEdits(sandbox.db, ['T001/DSC00001'], options);
    assert.deepEqual([again!.arw, again!.xmp], ['present', 'current']);
    assert.deepEqual(snapshot(sandbox.root), before);
    assert.equal(allRows(sandbox.db, 'SELECT * FROM raw_edit_files').length, 1);
  });

  test("never overwrites a sidecar it didn't write unedited; updates its own when the settings change", async () => {
    const [l] = await prepareRawEdits(sandbox.db, ['T001/DSC00002'], options);
    const xmp = l!.xmpPath!;
    // The framing changes in Phase 3: SlideScan's own, unedited sidecar follows.
    setSettings(sandbox.db, [{ captureId: id('T001/DSC00002'), patch: { orientation: 6 } }]);
    await runRender(sandbox.db, { sourceRoot: sandbox.root, processedDir: path.join(base, 'processed') });
    const [u] = await prepareRawEdits(sandbox.db, ['T001/DSC00002'], options);
    assert.equal(u!.xmp, 'updated');
    assert.match(fs.readFileSync(xmp, 'utf-8'), /tiff:Orientation="6"/);
    // Camera Raw saves edits into it: from now on it's left alone, whatever changes.
    const edited = fs.readFileSync(xmp, 'utf-8').replace('crs:HasCrop="True"', 'crs:HasCrop="True" crs:Exposure2012="+0.50"');
    fs.writeFileSync(xmp, edited);
    setSettings(sandbox.db, [{ captureId: id('T001/DSC00002'), patch: { orientation: 8 } }]);
    await runRender(sandbox.db, { sourceRoot: sandbox.root, processedDir: path.join(base, 'processed') });
    const [k] = await prepareRawEdits(sandbox.db, ['T001/DSC00002'], options);
    assert.equal(k!.xmp, 'kept');
    assert.equal(fs.readFileSync(xmp, 'utf-8'), edited);
    assert.match(k!.notes.join(' '), /may hold your Camera Raw or Lightroom edits/);
    // A sidecar someone else made (e.g. Camera Raw on an earlier copy) is never replaced either.
    const work = path.dirname(xmp);
    fs.copyFileSync(path.join(sandbox.root, 'T001', 'DSC00003.ARW'), path.join(work, 'DSC00003.ARW'));
    fs.writeFileSync(path.join(work, 'DSC00003.xmp'), '<x:xmpmeta>Adobe</x:xmpmeta>');
    const [o] = await prepareRawEdits(sandbox.db, ['T001/DSC00003'], options);
    assert.deepEqual([o!.arw, o!.xmp], ['present', 'kept']);
    assert.equal(fs.readFileSync(path.join(work, 'DSC00003.xmp'), 'utf-8'), '<x:xmpmeta>Adobe</x:xmpmeta>');
  });

  test('refuses working folders in or around the scans, the import root or Processed; a stray ARW; an out-of-date render', async () => {
    for (const dest of [path.join(sandbox.root, 'T001'), sandbox.root, path.dirname(sandbox.root), path.join(base, 'library', 'T001'), path.join(base, 'processed')]) {
      const [l] = await prepareRawEdits(sandbox.db, ['T001/DSC00001'], { ...options, dest });
      assert.equal(l!.ok, false, dest);
      assert.match(l!.error!, /Refused/);
    }
    assert.throws(() => checkWorkingDir(path.join(base, 'library'), sandbox.root, options.protectedDirs), RawEditError);
    // A different file where the ARW would go.
    const dest = path.join(base, 'elsewhere');
    fs.mkdirSync(dest);
    fs.writeFileSync(path.join(dest, 'DSC00001.ARW'), 'not this slide');
    const [stray] = await prepareRawEdits(sandbox.db, ['T001/DSC00001'], { ...options, dest });
    assert.match(stray!.error!, /a different file is already/);
    assert.equal(fs.existsSync(path.join(dest, 'DSC00001.xmp')), false);
    // Settings changed but not rendered: SlideScan's framing isn't known yet.
    setSettings(sandbox.db, [{ captureId: id('T001/DSC00003'), patch: { orientation: 6 } }]);
    const [old] = await prepareRawEdits(sandbox.db, ['T001/DSC00003'], options);
    assert.match(old!.error!, /older than the current settings/);
    // Only the validated capture size.
    const [size] = await prepareRawEdits(sandbox.db, ['T001/DSC00001'], { ...options, frame: undefined });
    assert.match(size!.error!, /only validated for 6000 × 4000/);
  });

  test('a dry run writes nothing', async () => {
    const [l] = await prepareRawEdits(sandbox.db, ['T001/DSC00001'], { ...options, dryRun: true });
    assert.deepEqual([l!.ok, l!.arw, l!.xmp], [true, 'copied', 'created']);
    assert.equal(fs.existsSync(path.join(base, 'hand', 'T001', 'work')), false);
    assert.equal(allRows(sandbox.db, 'SELECT * FROM raw_edit_files').length, 0);
  });
});
