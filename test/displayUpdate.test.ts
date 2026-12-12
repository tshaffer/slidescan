import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import sharp from 'sharp';
import { allRows } from '../src/db.js';
import { setDecisions, setSettings } from '../src/decisions/decisions.js';
import { runFeatures } from '../src/features/run.js';
import { runRender } from '../src/process/renderRun.js';
import { applyCull } from '../src/cull/cull.js';
import { DisplayError, getRegistration, registerHandEdit } from '../src/import/displays.js';
import { dismissPending, displayUpdate, displayUpdateText, iccDescription, type DisplayUpdateOptions } from '../src/import/displayUpdate.js';
import { displayHistory, displayRestage, displayRestore } from '../src/import/displayHistory.js';
import { createSandbox, stem, writePair, type Sandbox } from './helpers.js';

const rect = (w: number, h: number) => [
  { x: 0, y: 0 },
  { x: w, y: 0 },
  { x: w, y: h },
  { x: 0, y: h }
];
const sha = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** A textured, asymmetric picture the render comparison can judge. */
const picture = (variant = 0) =>
  sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300">
        <rect width="400" height="300" fill="rgb(${30 + variant * 90},60,90)"/>
        <circle cx="${variant ? 300 : 110}" cy="${variant ? 220 : 90}" r="60" fill="rgb(240,200,80)"/>
        <rect x="${variant ? 40 : 220}" y="${variant ? 30 : 170}" width="140" height="90" fill="rgb(20,180,120)"/>
        <polygon points="20,280 ${variant ? 390 : 160},200 ${variant ? 200 : 60},150" fill="rgb(250,250,250)"/>
      </svg>`
    )
  );

describe('display-update', () => {
  let sandbox: Sandbox;
  let base: string;
  let dirs: { processedDir: string; cleanedDir: string; handEditsDir: string; reportsDir: string };
  let renderFile: string;
  let hand: string;
  const S = 'T001/DSC00001';

  const update = (more: Partial<DisplayUpdateOptions> = {}) =>
    displayUpdate(sandbox.db, {
      sourceRoot: sandbox.root,
      ...dirs,
      dbPath: path.join(base, 'out', 'inventory.sqlite'),
      rootId: 'slides',
      rootPath: path.join(base, 'lib'),
      slide: S,
      minLongEdge: 1,
      ...more
    });
  /** An edit of the render, written into the slide's hand-edits folder. */
  const edit = async (name: string, img: ReturnType<typeof sharp> = sharp(renderFile).linear(1.1, -10), when?: number) => {
    const file = path.join(hand, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, await img.jpeg().toBuffer());
    if (when) fs.utimesSync(file, when, when);
    return file;
  };
  const touch = (rel: string, body = rel) => {
    const file = path.join(hand, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    return file;
  };
  const events = () => allRows(sandbox.db, 'SELECT * FROM display_events').length;
  const backups = () => (fs.existsSync(path.join(dirs.reportsDir, 'backups')) ? fs.readdirSync(path.join(dirs.reportsDir, 'backups')) : []);
  const manifests = () => {
    const dir = path.join(dirs.reportsDir, 'import', 'slides');
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^keep-.*\.json$/.test(f)) : [];
  };

  beforeEach(async () => {
    sandbox = createSandbox();
    base = path.dirname(sandbox.root);
    dirs = {
      processedDir: path.join(base, 'processed'),
      cleanedDir: path.join(base, 'cleaned'),
      handEditsDir: path.join(base, 'hand'),
      reportsDir: path.join(base, 'reports')
    };
    hand = path.join(dirs.handEditsDir, 'T001');
    fs.mkdirSync(dirs.handEditsDir);
    for (let i = 1; i <= 2; i++) await writePair(path.join(sandbox.root, 'T001'), stem(i));
    await sandbox.scan();
    const caps = allRows<{ capture_id: string }>(sandbox.db, 'SELECT capture_id FROM captures');
    const all = caps.map((c) => c.capture_id);
    setDecisions(sandbox.db, all.map((captureId) => ({ captureId, decision: 'keep' as const })));
    await runFeatures(sandbox.db, { sourceRoot: sandbox.root, cacheDir: path.join(base, 'out', 'cache') });
    const quad = rect(32, 24);
    sandbox.db.prepare(`UPDATE capture_features SET corners_json = ?, angle = 0, slide_width = 32, slide_height = 24`).run(JSON.stringify(quad));
    for (const r of allRows<{ capture_id: string; jpeg_sha256: string; feature_version: number }>(sandbox.db, 'SELECT capture_id, jpeg_sha256, feature_version FROM capture_features')) {
      const crop = { class: 'confident', quad, detected: quad, weakSides: [], extendedBy: {}, missing: { top: 0, right: 0, bottom: 0, left: 0, total: 0 }, insideFrameLoss: 0, reasons: [], inset: { top: 0, right: 0, bottom: 0, left: 0 } };
      sandbox.db
        .prepare(`INSERT INTO process_suggestions (capture_id, suggest_version, jpeg_sha256, feature_version, crop_json, computed_at) VALUES (?, 3, ?, ?, ?, 'now')`)
        .run(r.capture_id, r.jpeg_sha256, r.feature_version, JSON.stringify(crop));
    }
    setSettings(sandbox.db, all.map((captureId) => ({ captureId, patch: { status: 'approved' } })));
    await runRender(sandbox.db, { sourceRoot: sandbox.root, processedDir: dirs.processedDir });
    const id1 = allRows<{ capture_id: string }>(sandbox.db, `SELECT c.capture_id FROM captures c WHERE c.stem_key = 'DSC00001'`)[0]!.capture_id;
    const id2 = allRows<{ capture_id: string }>(sandbox.db, `SELECT c.capture_id FROM captures c WHERE c.stem_key = 'DSC00002'`)[0]!.capture_id;
    applyCull(sandbox.db, [id1], 'keep');
    applyCull(sandbox.db, [id2], 'discard');
    // A textured stand-in for the slide's render, so the comparison means something.
    renderFile = path.join(dirs.processedDir, 'T001', 'DSC00001.jpg');
    fs.writeFileSync(renderFile, await picture(0).jpeg().toBuffer());
  });
  afterEach(() => sandbox.cleanup());

  test('--check suggests the newest JPEG, reports every check and the working files, and writes nothing', async () => {
    const t = Date.now() / 1000;
    await edit('DSC00001-v1.jpg', undefined, t - 100);
    const v2 = await edit('DSC00001-v2.jpg', sharp(renderFile).linear(1.05, 0).withIccProfile('srgb'), t - 10);
    await edit('work/DSC00001-old.jpg', undefined, t - 1000);
    await edit('DSC00002.jpg'); // another slide's
    const psd = touch('DSC00001.psd');
    const xmp = touch('work/DSC00001.xmp');
    const tif = touch('cleaned/DSC00001-PreDustMagic.tif');
    touch('work/_archive/DSC00001.adobe-original.xmp'); // archived: not a working file
    touch('notes.txt');

    const r = await update({ check: true });
    assert.equal(r.mode, 'check');
    assert.equal(r.suggested, v2);
    assert.equal(r.file!.path, v2);
    assert.deepEqual(r.candidates.map((c) => path.relative(hand, c.path)), ['DSC00001-v2.jpg', 'DSC00001-v1.jpg', path.join('work', 'DSC00001-old.jpg')]);
    assert.deepEqual(r.checks.map((c) => [c.name, c.ok]), [['decode', true], ['size', true], ['orientation', true], ['color', true], ['render', true]]);
    assert.match(r.checks.find((c) => c.name === 'color')!.detail, /sRGB/);
    assert.deepEqual(r.work.found, [tif, psd, xmp].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })));
    assert.equal(r.registration, 'new');
    assert.equal(r.group, 'keep');
    assert.equal(r.ok, true);
    assert.equal(events(), 0);
    assert.deepEqual(backups(), []);
    assert.deepEqual(manifests(), []);
    assert.match(displayUpdateText(r), new RegExp(`--expect-sha ${r.file!.sha256}`));
  });

  test('without a named JPEG it refuses to write, even though there is a suggestion', async () => {
    await edit('DSC00001-v1.jpg');
    const r = await update();
    assert.equal(r.ok, false);
    assert.match(r.problems.join('\n'), /never chosen automatically/);
    assert.equal(events(), 0);
    assert.deepEqual(backups(), []);
  });

  test('a first update backs up the database, registers, records the working files and stages one slide', async () => {
    const jpg = await edit('DSC00001-final.jpg');
    const psd = touch('DSC00001.psd');
    const before = await update({ file: jpg, check: true });
    assert.deepEqual([before.currentDisplay.kind, before.currentDisplay.path], ['render', renderFile]);
    assert.equal(before.renderPath, renderFile);
    const r = await update({ file: jpg, note: 'first restoration' });
    assert.equal(r.ok, true, r.problems.join('\n'));
    assert.deepEqual([r.currentDisplay.kind, r.currentDisplay.path, r.currentDisplay.sha256], ['hand', jpg, sha(jpg)]);
    assert.equal(backups().length, 1);
    assert.ok(fs.statSync(r.backup!).size > 0);
    assert.equal(r.registered!.path, path.join('T001', 'DSC00001-final.jpg'));
    assert.deepEqual(r.registered!.work, [psd]);
    assert.equal(r.registered!.note, 'first restoration');
    assert.equal(r.stage!.slide!.action, 'copied');
    const manifest = JSON.parse(fs.readFileSync(r.stage!.manifest!, 'utf-8')) as { entries: Array<{ displayPath: string; displaySha256: string }> };
    assert.equal(manifest.entries.length, 1);
    assert.equal(manifest.entries[0]!.displayPath, jpg);
    assert.equal(manifest.entries[0]!.displaySha256, sha(jpg));
  });

  test('a revision keeps every recorded working file, adds new ones, needs a note, and drops one only when asked', async () => {
    const v1 = await edit('DSC00001-v1.jpg');
    const psd = touch('DSC00001.psd');
    const arw = touch('work/DSC00001.ARW');
    await update({ file: v1, note: 'v1' });

    // The ARW copy is gone from disk: still recorded. A TIFF appeared: added.
    fs.rmSync(arw);
    const tif = touch('DSC00001-PreDustMagic.tif');
    const v2 = await edit('DSC00001-v2.jpg', sharp(renderFile).extract({ left: 20, top: 20, width: 360, height: 260 }));
    const noNote = await update({ file: v2 });
    assert.equal(noNote.ok, false);
    assert.match(noNote.problems.join('\n'), /--note.*replaces T001\/DSC00001-v1\.jpg, whose note was: "v1"/);
    assert.equal(events(), 1);

    const r = await update({ file: v2, note: 'v2: tighter crop' });
    assert.equal(r.ok, true, r.problems.join('\n'));
    assert.equal(r.registration, 'replace');
    assert.deepEqual(r.work.recorded, [{ path: psd, exists: true }, { path: arw, exists: false }]);
    assert.deepEqual(r.registered!.work, [psd, arw, tif]);
    assert.match(r.warnings.join('\n'), /recorded working file is missing.*DSC00001\.ARW/);
    assert.equal(r.previous!.path, path.join('T001', 'DSC00001-v1.jpg'));

    // Dropping one is explicit; a file that isn't recorded can't be "removed".
    const bad = await update({ file: v2, removeWork: [path.join(hand, 'nope.psd')] });
    assert.equal(bad.ok, false);
    const dropped = await update({ file: v2, removeWork: [arw] });
    assert.equal(dropped.ok, true, dropped.problems.join('\n'));
    assert.deepEqual(dropped.registered!.work, [psd, tif]);
    assert.equal(dropped.registered!.note, 'v2: tighter crop'); // same JPEG: the note carries over
  });

  test('running again with the same JPEG changes no registration and stages again (the retry)', async () => {
    const jpg = await edit('DSC00001-final.jpg');
    const first = await update({ file: jpg, note: 'done' });
    assert.equal(first.ok, true);
    const n = events();
    const again = await update({ file: jpg });
    assert.equal(again.ok, true, again.problems.join('\n'));
    assert.equal(again.registration, 'unchanged');
    assert.equal(events(), n);
    assert.equal(again.stage!.slide!.action, 'reused');
    assert.ok(again.stage!.manifest && again.stage!.manifest !== first.stage!.manifest);
  });

  test('a non-sRGB or rotated JPEG fails, and --allow-mismatch cannot override it', async () => {
    const p3 = await edit('DSC00001-p3.jpg', sharp(renderFile).withIccProfile('p3'));
    const r = await update({ file: p3, allowMismatch: true, note: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.checks.find((c) => c.name === 'color')!.ok, false);
    assert.match(r.problems.join('\n'), /Color Space sRGB/);

    const rotated = await edit('DSC00001-rot.jpg', sharp(renderFile).withMetadata({ orientation: 6 }));
    const r2 = await update({ file: rotated, allowMismatch: true, note: 'x' });
    assert.equal(r2.ok, false);
    assert.equal(r2.checks.find((c) => c.name === 'orientation')!.ok, false);
    assert.equal(events(), 0);
  });

  test('a picture that does not match the render needs --allow-mismatch and a note', async () => {
    const flipped = await edit('DSC00001-flipped.jpg', sharp(renderFile).flop());
    const plain = await update({ file: flipped });
    assert.equal(plain.ok, false);
    assert.match(plain.problems.join('\n'), /--allow-mismatch with a --note/);
    const noNote = await update({ file: flipped, allowMismatch: true });
    assert.equal(noNote.ok, false);
    assert.match(noNote.problems.join('\n'), /needs a --note/);
    const r = await update({ file: flipped, allowMismatch: true, note: 'mirrored on purpose' });
    assert.equal(r.ok, true, r.problems.join('\n'));
    assert.equal(r.checks.find((c) => c.name === 'render')!.overridden, true);
    assert.match(r.registered!.note!, /^mirrored on purpose \[--allow-mismatch: /);
  });

  test('--expect-sha refuses a JPEG that changed after it was checked', async () => {
    const jpg = await edit('DSC00001-final.jpg');
    const checked = await update({ check: true });
    await edit('DSC00001-final.jpg', sharp(renderFile).linear(1.3, -30));
    const r = await update({ file: jpg, expectSha: checked.file!.sha256, note: 'x' });
    assert.equal(r.ok, false);
    assert.match(r.problems.join('\n'), /changed since it was checked/);
    assert.equal(events(), 0);
  });

  test('a JPEG outside the hand-edits folder, or a slide in no import group, is refused', async () => {
    const outside = path.join(base, 'elsewhere', 'DSC00001.jpg');
    fs.mkdirSync(path.dirname(outside));
    fs.writeFileSync(outside, await sharp(renderFile).jpeg().toBuffer());
    const r = await update({ file: outside });
    assert.equal(r.ok, false);
    assert.match(r.problems.join('\n'), /must be inside/);

    const other = path.join(hand, 'DSC00002.jpg');
    fs.mkdirSync(hand, { recursive: true });
    fs.writeFileSync(other, await sharp(renderFile).jpeg().toBuffer());
    const r2 = await update({ slide: 'T001/DSC00002', file: other, check: true });
    assert.match(r2.problems.join('\n'), /in no import group \(discard\)/);
    assert.equal(events(), 0);
  });

  test('a sidecar SlideScan wrote and nobody edited raises the Lightroom warning; an edited one does not', async () => {
    const jpg = await edit('DSC00001-final.jpg');
    const xmp = touch('work/DSC00001.xmp', 'slidescan framing only');
    const id = allRows<{ capture_id: string }>(sandbox.db, `SELECT capture_id FROM captures WHERE stem_key = 'DSC00001'`)[0]!.capture_id;
    sandbox.db
      .prepare(`INSERT INTO raw_edit_files (xmp_path, capture_id, arw_path, arw_sha256, xmp_sha256, settings_hash, crop_json, created_at, updated_at) VALUES (?, ?, ?, 'a', ?, 's', '{}', 'now', 'now')`)
      .run(xmp, id, path.join(hand, 'work', 'DSC00001.ARW'), sha(xmp));
    const r = await update({ file: jpg, check: true });
    assert.equal(r.ok, true);
    assert.match(r.warnings.join('\n'), /Save Metadata to File/);
    fs.writeFileSync(xmp, 'edited in Lightroom');
    assert.doesNotMatch((await update({ file: jpg, check: true })).warnings.join('\n'), /Save Metadata/);
  });

  test('display-register keeps recorded working files when replacing; --remove-work drops one', async () => {
    const reg = (file: string, more: { work?: string[]; removeWork?: string[] } = {}) =>
      registerHandEdit(sandbox.db, dirs, { slide: S, file, processedDir: dirs.processedDir, minLongEdge: 1, replace: true, ...more });
    const psd = touch('DSC00001.psd');
    const xmp = touch('work/DSC00001.xmp');
    await reg(await edit('DSC00001-v1.jpg'), { work: [psd, xmp] });
    const r = await reg(await edit('DSC00001-v2.jpg', sharp(renderFile).linear(1.2, -5)));
    assert.deepEqual(r.registration.work, [psd, xmp]);
    const tif = touch('DSC00001.tif');
    assert.deepEqual((await reg(await edit('DSC00001-v3.jpg', sharp(renderFile).linear(0.9, 5)), { work: [tif], removeWork: [xmp] })).registration.work, [psd, tif]);
    await assert.rejects(reg(path.join(hand, 'DSC00001-v3.jpg'), { removeWork: [xmp] }), DisplayError);
    assert.deepEqual(getRegistration(sandbox.db, r.slide.captureId)!.work, [psd, tif]);
  });

  test('pending lists files changed since the display was registered (all of them while it uses its render)', async () => {
    const t = Date.now() / 1000;
    const v1 = await edit('DSC00001-v1.jpg', undefined, t - 1000);
    const psd = touch('DSC00001.psd');
    fs.utimesSync(psd, t - 900, t - 900);
    assert.deepEqual((await update({ check: true })).pending.map((f) => [path.basename(f.path), f.kind]), [['DSC00001.psd', 'work'], ['DSC00001-v1.jpg', 'jpeg']]);
    const done = await update({ file: v1 });
    assert.equal(done.ok, true, done.problems.join('\n'));
    assert.deepEqual(done.pending, []);
    fs.writeFileSync(psd, 'saved again'); // after the registration
    const v2 = await edit('DSC00001-v2.jpg', sharp(renderFile).linear(1.2, -5));
    assert.deepEqual((await update({ check: true })).pending.map((f) => path.basename(f.path)).sort(), ['DSC00001-v2.jpg', 'DSC00001.psd']);
    assert.ok(v2);
  });

  test('a dismissed edit in progress stays dismissed until a file changes again', async () => {
    const t = Date.now() / 1000;
    const v1 = await edit('DSC00001-v1.jpg', undefined, t - 1000);
    assert.equal((await update({ file: v1 })).ok, true);
    const psd = touch('DSC00001.psd'); // saved after the registration, but nothing was edited
    fs.utimesSync(psd, t + 10, t + 10);
    assert.deepEqual((await update({ check: true })).pending.map((f) => path.basename(f.path)), ['DSC00001.psd']);

    // Dismissing only what was shown: a file changed after that time stays pending.
    const shown = (await update({ check: true })).pending[0]!.modified;
    const tif = touch('DSC00001.tif');
    fs.utimesSync(tif, t + 20, t + 20);
    const d = dismissPending(sandbox.db, dirs, { slide: S, through: shown });
    assert.deepEqual(d.dismissed.map((f) => path.basename(f.path)), ['DSC00001.psd']);
    assert.deepEqual(d.pending.map((f) => path.basename(f.path)), ['DSC00001.tif']);
    assert.deepEqual(dismissPending(sandbox.db, dirs, { slide: S }).pending, []);
    assert.deepEqual((await update({ check: true })).pending, []);

    // Saved again later: it's back.
    fs.utimesSync(psd, t + 30, t + 30);
    assert.deepEqual((await update({ check: true })).pending.map((f) => path.basename(f.path)), ['DSC00001.psd']);
    assert.throws(() => dismissPending(sandbox.db, dirs, { slide: S, through: 'yesterday' }), DisplayError);
  });

  test('display-history lists every registered version and the render; display-restore goes back to one and stages it', async () => {
    sandbox.db.prepare('UPDATE processed_outputs SET output_sha256 = ? WHERE output_path = ?').run(sha(renderFile), path.join('T001', 'DSC00001.jpg'));
    const psd = touch('DSC00001.psd');
    const v1 = await edit('DSC00001-v1.jpg');
    assert.equal((await update({ file: v1, work: [psd] })).ok, true);
    const v2 = await edit('DSC00001-v2.jpg', sharp(renderFile).linear(1.2, -5));
    assert.equal((await update({ file: v2, note: 'v2: brighter' })).ok, true);

    let h = displayHistory(sandbox.db, { ...dirs, slide: S, processedDir: dirs.processedDir });
    assert.deepEqual(h.versions.map((v) => [v.kind, path.basename(v.path), v.current, v.status]), [
      ['hand', 'DSC00001-v2.jpg', true, 'available'],
      ['hand', 'DSC00001-v1.jpg', false, 'available'],
      ['render', 'DSC00001.jpg', false, 'available']
    ]);
    assert.equal(h.versions[0]!.note, 'v2: brighter');

    const restore = (to: string, more: { check?: boolean; expectSha?: string; note?: string } = {}) =>
      displayRestore(sandbox.db, { sourceRoot: sandbox.root, ...dirs, dbPath: '', rootId: 'slides', rootPath: path.join(base, 'lib'), slide: S, to, minLongEdge: 1, ...more });

    // Refusals write nothing.
    const before = [events(), backups().length, manifests().length];
    assert.match((await restore(v2)).problems.join('\n'), /already/);
    assert.match((await restore(path.join(hand, 'nope.jpg'))).problems.join('\n'), /not one of/);
    assert.match((await restore(v1, { expectSha: 'f'.repeat(64) })).problems.join('\n'), /isn't the version that was shown/);
    const check = await restore(v1, { check: true });
    assert.equal(check.ok, true, check.problems.join('\n'));
    assert.deepEqual([events(), backups().length, manifests().length], before);

    // Back to v1: registered with a default note, working files kept, staged alone.
    const r1 = await restore(v1, { expectSha: sha(v1) });
    assert.equal(r1.ok, true, r1.problems.join('\n'));
    assert.match(r1.note!, /^Restored DSC00001-v1\.jpg \(first registered/);
    assert.equal(r1.registered!.sha256, sha(v1));
    assert.deepEqual(r1.registered!.work, [psd]);
    assert.ok(r1.backup && r1.stage?.manifest);
    const m1 = JSON.parse(fs.readFileSync(r1.stage!.manifest!, 'utf-8')) as { entries: Array<{ displaySha256: string }> };
    assert.deepEqual(m1.entries.map((e) => e.displaySha256), [sha(v1)]);

    // Back to the render: unregistered, and the manifest carries the render.
    const r0 = await restore('render');
    assert.equal(r0.ok, true, r0.problems.join('\n'));
    assert.equal(getRegistration(sandbox.db, r0.slide.captureId), null);
    const m0 = JSON.parse(fs.readFileSync(r0.stage!.manifest!, 'utf-8')) as { entries: Array<{ displaySha256: string }> };
    assert.deepEqual(m0.entries.map((e) => e.displaySha256), [sha(renderFile)]);
    assert.match((await restore('render')).problems.join('\n'), /already/);

    // A version whose file changed can't be restored; history says why.
    fs.writeFileSync(v2, 'not the same');
    h = displayHistory(sandbox.db, { ...dirs, slide: S, processedDir: dirs.processedDir });
    assert.equal(h.versions.find((v) => v.path === v2)!.status, 'changed');
    assert.equal(h.versions.find((v) => v.path === v1)!.note, null); // first registered without a note
    assert.match((await restore(v2)).problems.join('\n'), /changed since it was registered/);
    assert.equal(h.events.length, 4);

    // Re-staging takes the current display (the render here) and registers nothing.
    const n = events();
    const rs = await displayRestage(sandbox.db, { sourceRoot: sandbox.root, ...dirs, dbPath: '', rootId: 'slides', rootPath: path.join(base, 'lib'), slide: S });
    assert.equal(rs.ok, true, rs.problems.join('\n'));
    assert.equal(rs.currentDisplay.kind, 'render');
    assert.deepEqual((JSON.parse(fs.readFileSync(rs.stage!.manifest!, 'utf-8')) as { entries: Array<{ displaySha256: string }> }).entries.map((e) => e.displaySha256), [sha(renderFile)]);
    assert.equal(events(), n);
  });

  test('iccDescription reads v2 and v4 profile names', async () => {
    for (const [profile, expected] of [['srgb', /sRGB/], ['p3', /P3/]] as const) {
      const buf = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#808080' } }).withIccProfile(profile).jpeg().toBuffer();
      const meta = await sharp(buf).metadata();
      assert.match(iccDescription(meta.icc) ?? '', expected);
    }
    assert.equal(iccDescription(undefined), null);
  });
});
