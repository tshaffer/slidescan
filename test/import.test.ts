import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import sharp from 'sharp';
import { allRows, oneRow } from '../src/db.js';
import { setDecisions, setSettings } from '../src/decisions/decisions.js';
import { runFeatures } from '../src/features/run.js';
import { runRender } from '../src/process/renderRun.js';
import { applyCull, cullItems } from '../src/cull/cull.js';
import { runCleanup } from '../src/cleanup/cleanupRun.js';
import { StagingError, StagingService } from '../src/cull/staging.js';
import { startCullServer } from '../src/cull/server.js';
import { databaseOfUri, importStatus, readEnvValue, statusSummary, StatusError, writeStatusReport, type TedographyAsset } from '../src/import/status.js';
import { acceptCleanups, DisplayError, listDisplays, registerHandEdit, unregisterDisplay } from '../src/import/displays.js';
import { groupOf, stageImport, StageError, type ImportGroup, type StageOptions } from '../src/import/stage.js';
import { MANIFEST_KIND } from '../src/process/stageE.js';
import { createSandbox, stem, writePair, type Sandbox } from './helpers.js';

const rect = (w: number, h: number) => [
  { x: 0, y: 0 },
  { x: w, y: 0 },
  { x: w, y: h },
  { x: 0, y: h }
];
const sha = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** Every file under a folder with its SHA-256, for before/after comparisons. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = `${sha(p)} ${fs.statSync(p).mtimeMs}`;
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

async function writeImage(file: string, options: { width?: number; height?: number; seed?: number; orientation?: number; format?: 'jpeg' | 'png' } = {}): Promise<string> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const seed = options.seed ?? 50;
  let img = sharp({ create: { width: options.width ?? 40, height: options.height ?? 30, channels: 3, background: { r: seed, g: 255 - seed, b: (seed * 3) % 256 } } });
  if (options.orientation) img = img.withMetadata({ orientation: options.orientation });
  fs.writeFileSync(file, await (options.format === 'png' ? img.png() : img.jpeg()).toBuffer());
  return file;
}

describe('Phase 4: registered displays and stage-import', () => {
  let sandbox: Sandbox;
  let base: string;
  let dirs: { processedDir: string; cleanedDir: string; handEditsDir: string; reportsDir: string };
  /** name (T001/DSC00001) → capture ID */
  let ids: Map<string, string>;
  const id = (name: string) => ids.get(name)!;
  const opts = (rootId: string, root: string, group: ImportGroup, more: Partial<StageOptions> = {}): StageOptions => ({
    sourceRoot: sandbox.root,
    ...dirs,
    rootId,
    rootPath: path.join(base, root),
    group,
    ...more
  });
  const stage = (group: ImportGroup = 'keep', more: Partial<StageOptions> = {}, rootId = 'pilot', root = 'lib1') => stageImport(sandbox.db, opts(rootId, root, group, more));
  // The fixtures are flat single-color images the render comparison can't judge; test 17 covers it.
  const register = (slide: string, file: string, more: { replace?: boolean; work?: string[]; note?: string } = {}) =>
    registerHandEdit(sandbox.db, dirs, { slide, file, processedDir: dirs.processedDir, minLongEdge: 1, allowMismatch: true, ...more });
  const copyRows = () => allRows<{ root_id: string; capture_id: string; how: string }>(sandbox.db, 'SELECT root_id, capture_id, how FROM import_copies ORDER BY root_id, capture_id');

  beforeEach(async () => {
    sandbox = createSandbox();
    base = path.dirname(sandbox.root);
    dirs = {
      processedDir: path.join(base, 'processed'),
      cleanedDir: path.join(base, 'cleaned'),
      handEditsDir: path.join(base, 'hand'),
      reportsDir: path.join(base, 'reports')
    };
    fs.mkdirSync(dirs.handEditsDir);
    for (let i = 1; i <= 4; i++) await writePair(path.join(sandbox.root, 'T001'), stem(i));
    for (let i = 5; i <= 7; i++) await writePair(path.join(sandbox.root, 'T002'), stem(i));
    await sandbox.scan();
    const caps = allRows<{ capture_id: string; batch: string; stem: string }>(
      sandbox.db,
      'SELECT c.capture_id, b.relative_path AS batch, c.stem_key AS stem FROM captures c JOIN batches b ON b.batch_id = c.batch_id'
    );
    ids = new Map(caps.map((c) => [`${c.batch}/${c.stem}`, c.capture_id]));
    const all = [...ids.values()];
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
    // Cull: T001: 1, 2 keep; 3 tone; 4 cleanup. T002: 5 keep; 6 tone + cleanup; 7 discard.
    applyCull(sandbox.db, [id('T001/DSC00001'), id('T001/DSC00002'), id('T002/DSC00005')], 'keep');
    applyCull(sandbox.db, [id('T001/DSC00003'), id('T002/DSC00006')], 'tone');
    applyCull(sandbox.db, [id('T001/DSC00004'), id('T002/DSC00006')], 'cleanup');
    applyCull(sandbox.db, [id('T002/DSC00007')], 'discard');
  });
  afterEach(() => sandbox.cleanup());

  // ------------------------------------------------------------ registration

  test('1. a registered hand edit is the manifest display; unregistered, the render is again', async () => {
    const edit = await writeImage(path.join(dirs.handEditsDir, 'T001', 'DSC00001.jpg'));
    const psd = path.join(dirs.handEditsDir, 'T001', 'DSC00001.psd');
    fs.writeFileSync(psd, 'psd');
    const r = await register('T001/DSC00001', edit, { work: [psd], note: 'dust' });
    assert.equal(r.registration.kind, 'hand');
    assert.equal(r.registration.path, path.join('T001', 'DSC00001.jpg'));
    assert.deepEqual(r.registration.work, [psd]);

    const m1 = await stage();
    const e1 = m1.entries.find((e) => e.externalId === id('T001/DSC00001'))!;
    assert.equal(e1.displayPath, edit);
    assert.equal(e1.displaySha256, sha(edit));
    assert.equal(m1.slides.find((s) => s.captureId === id('T001/DSC00001'))!.display, 'hand');

    // Same file again: nothing changes. A different file needs --replace.
    assert.equal((await register('T001/DSC00001', edit, { work: [psd], note: 'dust' })).unchanged, true);
    const edit2 = await writeImage(path.join(dirs.handEditsDir, 'T001', 'DSC00001-v2.jpg'), { seed: 90 });
    await assert.rejects(register('T001/DSC00001', edit2), /--replace/);
    assert.equal((await register('T001/DSC00001', edit2, { replace: true })).replaced?.path, path.join('T001', 'DSC00001.jpg'));

    unregisterDisplay(sandbox.db, 'T001/DSC00001');
    const m2 = await stage();
    const e2 = m2.entries.find((e) => e.externalId === id('T001/DSC00001'))!;
    assert.equal(e2.displayPath, path.join(dirs.processedDir, 'T001', 'DSC00001.jpg'));
    const log = allRows<{ action: string }>(sandbox.db, 'SELECT action FROM display_events ORDER BY seq').map((r) => r.action);
    assert.deepEqual(log, ['register', 'register', 'unregister']);
  });

  test('2. a registered file that changed or is missing is an error and left out, never a fallback to the render', async () => {
    const a = await writeImage(path.join(dirs.handEditsDir, 'a.jpg'), { seed: 1 });
    const b = await writeImage(path.join(dirs.handEditsDir, 'b.jpg'), { seed: 2 });
    await register('T001/DSC00001', a);
    await register('T001/DSC00002', b);
    await writeImage(a, { seed: 3 }); // changed
    fs.rmSync(b); // missing
    const r = await stage();
    const by = new Map(r.slides.map((s) => [s.captureId, s]));
    assert.equal(by.get(id('T001/DSC00001'))!.action, 'error');
    assert.match(by.get(id('T001/DSC00001'))!.detail!, /changed since it was registered/);
    assert.match(by.get(id('T001/DSC00002'))!.detail!, /missing/);
    assert.deepEqual(r.entries.map((e) => e.externalId), [id('T002/DSC00005')]);
    // The other slides' copies were still made; the errored ones' were not.
    assert.equal(r.counts.copied, 1);
  });

  test('17. a hand edit must look made from the render: crops, tone and smaller exports pass; flipped, larger or other pictures need --allow-mismatch', async () => {
    // A textured, asymmetric picture in place of the slide's render.
    const picture = (variant: number) =>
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
    const renderFile = path.join(dirs.processedDir, 'T001', 'DSC00001.jpg');
    fs.writeFileSync(renderFile, await picture(0).jpeg().toBuffer());
    const write = async (name: string, img: ReturnType<typeof sharp>) => {
      const file = path.join(dirs.handEditsDir, 'T001', name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, await img.jpeg().toBuffer());
      return file;
    };
    const reg = (file: string, more: { allowMismatch?: boolean; replace?: boolean; note?: string } = {}) =>
      registerHandEdit(sandbox.db, dirs, { slide: 'T001/DSC00001', file, processedDir: dirs.processedDir, minLongEdge: 1, replace: true, ...more });

    const toned = await reg(await write('toned.jpg', sharp(renderFile).linear(1.2, -20)));
    assert.ok(toned.comparison!.similarity > 0.95, `toned ${toned.comparison!.similarity}`);
    assert.deepEqual(toned.comparison!.problems, []);
    assert.equal((await reg(await write('cropped.jpg', sharp(renderFile).extract({ left: 40, top: 30, width: 320, height: 240 })))).comparison!.problems.length, 0);
    assert.equal((await reg(await write('smaller.jpg', sharp(renderFile).resize(200)))).comparison!.problems.length, 0);

    await assert.rejects(reg(await write('mirrored.jpg', sharp(renderFile).flop())), /doesn't match the render.*\n.*--allow-mismatch/s);
    await assert.rejects(reg(await write('upside-down.jpg', sharp(renderFile).rotate(180))), /doesn't match the render/);
    await assert.rejects(reg(await write('larger.jpg', sharp(renderFile).resize(600, 450))), /larger than the render \(400×300\)/);
    await assert.rejects(reg(await write('other.jpg', picture(1))), /doesn't match the render/);
    const refusedLog = allRows(sandbox.db, 'SELECT * FROM display_events').length;
    assert.equal(refusedLog, 3); // only the three that passed

    // Deliberate: registered, and the override is recorded in the note and the log.
    const forced = await reg(path.join(dirs.handEditsDir, 'T001', 'mirrored.jpg'), { allowMismatch: true, note: 'flipped on purpose' });
    assert.match(forced.registration.note!, /^flipped on purpose \[--allow-mismatch: 400×300 vs render 400×300, similarity -?\d\.\d\d\]$/);
    const last = allRows<{ note: string }>(sandbox.db, 'SELECT note FROM display_events ORDER BY seq DESC LIMIT 1')[0]!;
    assert.match(last.note, /--allow-mismatch/);

    fs.rmSync(renderFile);
    await assert.rejects(reg(path.join(dirs.handEditsDir, 'T001', 'toned.jpg')), /run process-render/);
  });

  test('3. registration refuses a file outside the hand-edits folder, a non-JPEG, a small image, or a rotated one', async () => {
    const outside = await writeImage(path.join(base, 'elsewhere', 'x.jpg'));
    await assert.rejects(register('T001/DSC00001', outside), /must be inside/);
    const png = await writeImage(path.join(dirs.handEditsDir, 'x.jpg'), { format: 'png' });
    await assert.rejects(register('T001/DSC00001', png), /not a JPEG/);
    const small = await writeImage(path.join(dirs.handEditsDir, 'small.jpg'));
    await assert.rejects(registerHandEdit(sandbox.db, dirs, { slide: 'T001/DSC00001', file: small, processedDir: dirs.processedDir }), /at least 1000 px/);
    const turned = await writeImage(path.join(dirs.handEditsDir, 'turned.jpg'), { orientation: 6 });
    await assert.rejects(register('T001/DSC00001', turned), /EXIF orientation 6/);
    const truncated = path.join(dirs.handEditsDir, 'cut.jpg');
    fs.writeFileSync(truncated, fs.readFileSync(await writeImage(path.join(base, 'whole.jpg'))).subarray(0, 200));
    await assert.rejects(register('T001/DSC00001', truncated), DisplayError);
    // Not a Phase 3 slide, and not a slide at all.
    setDecisions(sandbox.db, [{ captureId: id('T002/DSC00007'), decision: 'reject' }]);
    const ok = await writeImage(path.join(dirs.handEditsDir, 'ok.jpg'));
    await assert.rejects(register('T002/DSC00007', ok), /not a Phase 3 slide/);
    await assert.rejects(register('T009/DSC00001', ok), /no such capture/);
    assert.equal(allRows(sandbox.db, 'SELECT * FROM display_events').length, 0);
  });

  test('4. cleanup-accept registers "Use cleaned" slides; cleanup-run --force will not overwrite them', async () => {
    const cleanupOpts = { sourceRoot: sandbox.root, processedDir: dirs.processedDir, cleanedDir: dirs.cleanedDir, reportsDir: dirs.reportsDir };
    const first = await runCleanup(sandbox.db, cleanupOpts);
    assert.deepEqual(first.errors, []);
    assert.equal(first.cleaned, 2); // T001/DSC00004 and T002/DSC00006
    const choices = 'slide,choice\nT001/DSC00004,cleaned\nT002/DSC00006,hand\nT009/DSC00001,cleaned\n';
    const r = await acceptCleanups(sandbox.db, dirs, { choicesText: choices, reportsDir: dirs.reportsDir, minLongEdge: 1 });
    assert.deepEqual(r.registered, ['T001/DSC00004']);
    assert.deepEqual(r.handFix, ['T002/DSC00006']);
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0]!, /T009\/DSC00001/);
    // Accepting again changes nothing.
    assert.deepEqual((await acceptCleanups(sandbox.db, dirs, { choicesText: choices, reportsDir: dirs.reportsDir, minLongEdge: 1 })).unchanged, ['T001/DSC00004']);

    const cleaned = path.join(dirs.cleanedDir, 'T001', 'DSC00004.jpg');
    const before = sha(cleaned);
    const forced = await runCleanup(sandbox.db, { ...cleanupOpts, force: true });
    assert.equal(sha(cleaned), before);
    assert.equal(forced.errors.length, 1);
    assert.match(forced.errors[0]!, /T001\/DSC00004: .*registered/);
    assert.equal(forced.cleaned, 1); // the other one is redone

    const m = await stage('restoration');
    assert.equal(m.entries[0]!.displayPath, cleaned);
    assert.equal(m.slides[0]!.display, 'cleaned');
  });

  // ------------------------------------------------------------ copying

  test('5. the first run copies and verifies; the second reuses everything, writes nothing, same manifest', async () => {
    const first = await stage();
    assert.deepEqual(first.counts, { copied: 3, reused: 0, adopted: 0, restored: 0, missing: 0, error: 0 });
    for (const e of first.entries) assert.equal(sha(path.join(base, 'lib1', e.originalRelativePath)), e.originalSha256);
    const lib = snapshot(path.join(base, 'lib1'));
    const rows = copyRows();
    const second = await stage();
    assert.deepEqual(second.counts, { copied: 0, reused: 3, adopted: 0, restored: 0, missing: 0, error: 0 });
    assert.deepEqual(snapshot(path.join(base, 'lib1')), lib);
    assert.deepEqual(copyRows(), rows);
    assert.deepEqual(second.entries, first.entries);
    assert.notEqual(second.manifest, first.manifest);
    // --quick checks size and time only, with the same result.
    assert.deepEqual((await stage('keep', { quick: true })).entries, first.entries);
    // No temporary files are left behind.
    assert.ok(Object.keys(lib).every((f) => !path.basename(f).startsWith('.')));
  });

  test('6. a destination file with the wrong content is an error, left untouched, and the slide left out', async () => {
    const dest = path.join(base, 'lib1', 'T001', 'DSC00001.ARW');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, 'not the scan');
    const r = await stage();
    const s = r.slides.find((x) => x.captureId === id('T001/DSC00001'))!;
    assert.equal(s.action, 'error');
    assert.match(s.detail!, /different file is already/);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'not the scan');
    assert.ok(!r.entries.some((e) => e.externalId === id('T001/DSC00001')));

    // A recorded copy that has since changed is an error too.
    fs.rmSync(dest);
    await stage();
    fs.writeFileSync(dest, 'changed later');
    const again = await stage();
    assert.match(again.slides.find((x) => x.captureId === id('T001/DSC00001'))!.detail!, /differs from the one recorded/);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'changed later');
  });

  test('7. a recorded copy that was deleted is reported missing and left out; --restore copies it back', async () => {
    await stage();
    const dest = path.join(base, 'lib1', 'T002', 'DSC00005.ARW');
    fs.rmSync(dest); // as if Tedography trashed it
    const r = await stage();
    const s = r.slides.find((x) => x.captureId === id('T002/DSC00005'))!;
    assert.equal(s.action, 'missing');
    assert.ok(!fs.existsSync(dest));
    assert.equal(r.entries.length, 2);
    // --restore for a slide not selected is an error, and doesn't restore anything else.
    const wrong = await stage('keep', { restore: ['T001/DSC00003'] });
    assert.ok(wrong.slides.some((x) => x.name === 'T001/DSC00003' && x.action === 'error'));
    assert.ok(!fs.existsSync(dest));
    const restored = await stage('keep', { restore: ['T002/DSC00005'] });
    assert.equal(restored.slides.find((x) => x.captureId === id('T002/DSC00005'))!.action, 'restored');
    assert.equal(sha(dest), sha(path.join(sandbox.root, 'T002', 'DSC00005.ARW')));
    assert.equal(restored.entries.length, 3);
    assert.equal(copyRows().find((c) => c.capture_id === id('T002/DSC00005'))!.how, 'restored');
  });

  test('8. a file already in the root but never recorded is adopted if it matches', async () => {
    const dest = path.join(base, 'lib1', 'T001', 'DSC00002.ARW');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(sandbox.root, 'T001', 'DSC00002.ARW'), dest);
    const r = await stage();
    assert.equal(r.slides.find((x) => x.captureId === id('T001/DSC00002'))!.action, 'adopted');
    assert.equal(r.counts.copied, 2);
    assert.equal(copyRows().find((c) => c.capture_id === id('T001/DSC00002'))!.how, 'adopted');
  });

  test('9. two roots are independent; one root ID never points at two folders', async () => {
    await stage('keep', {}, 'pilot', 'lib1');
    await stage('keep', {}, 'slides', 'lib2');
    fs.rmSync(path.join(base, 'lib1', 'T001', 'DSC00001.ARW'));
    const one = await stage('keep', {}, 'pilot', 'lib1');
    const two = await stage('keep', {}, 'slides', 'lib2');
    assert.equal(one.counts.missing, 1);
    assert.deepEqual(two.counts, { copied: 0, reused: 3, adopted: 0, restored: 0, missing: 0, error: 0 });
    await assert.rejects(stage('keep', {}, 'pilot', 'lib2'), /recorded with/);
    await assert.rejects(stage('keep', {}, 'other', 'lib1'), /already recorded as root "pilot"/);
    assert.equal(copyRows().length, 6);
  });

  // ------------------------------------------------------------ safety

  test('10. staging never writes to the source tree', async () => {
    const before = snapshot(sandbox.root);
    await stage('keep');
    await stage('both');
    fs.rmSync(path.join(base, 'lib1', 'T001', 'DSC00001.ARW'));
    await stage('keep', { restore: ['T001/DSC00001'] });
    assert.deepEqual(snapshot(sandbox.root), before);
  });

  test('11. a root inside, or containing, a protected folder is refused; a dry run writes nothing', async () => {
    for (const root of [path.join(sandbox.root, 'lib'), path.join(dirs.processedDir, 'lib'), path.join(dirs.cleanedDir, 'lib'), path.join(dirs.handEditsDir, 'lib'), base]) {
      await assert.rejects(stageImport(sandbox.db, { ...opts('pilot', 'x', 'keep'), rootPath: root }), StageError, root);
    }
    const dry = await stage('keep', { dryRun: true });
    assert.equal(dry.counts.copied, 3);
    assert.equal(dry.manifest, null);
    assert.ok(!fs.existsSync(path.join(base, 'lib1')));
    assert.equal(copyRows().length, 0);
    assert.equal(allRows(sandbox.db, 'SELECT * FROM import_roots').length, 0);
    assert.match(fs.readFileSync(dry.report, 'utf8'), /DRY RUN/);
  });

  // ------------------------------------------------------------ groups and manifests

  test('12. groups select by cull state, and no slide is in two groups', async () => {
    const got: Record<string, string[]> = {};
    for (const g of ['keep', 'tone', 'restoration', 'both'] as const) got[g] = (await stage(g)).entries.map((e) => e.originalRelativePath).sort();
    assert.deepEqual(got, {
      keep: ['T001/DSC00001.ARW', 'T001/DSC00002.ARW', 'T002/DSC00005.ARW'],
      tone: ['T001/DSC00003.ARW'],
      restoration: ['T001/DSC00004.ARW'],
      both: ['T002/DSC00006.ARW']
    });
    assert.equal(groupOf(cullItems(sandbox.db).find((x) => x.captureId === id('T002/DSC00007'))!), null);
  });

  test('13. --batch and --only narrow the selection and combine; unknown names are errors', async () => {
    assert.deepEqual((await stage('keep', { batches: ['T002'] })).entries.map((e) => e.originalRelativePath), ['T002/DSC00005.ARW']);
    const both = await stage('keep', { batches: ['T001'], only: ['T001/DSC00002', 'T002/DSC00005'] });
    assert.deepEqual(both.entries.map((e) => e.originalRelativePath), ['T001/DSC00002.ARW']);
    const wrongGroup = await stage('keep', { only: ['T001/DSC00003'] });
    assert.match(wrongGroup.slides[0]!.detail!, /in the tone group/);
    assert.equal(wrongGroup.entries.length, 0);
    await assert.rejects(stage('keep', { batches: ['T009'] }), /Unknown batch: T009/);
    await assert.rejects(stage('keep', { only: ['T001/DSC00099'] }), /no such capture/);
  });

  test('a slide that is not approved, or whose render is out of date, is an error', async () => {
    setSettings(sandbox.db, [{ captureId: id('T001/DSC00001'), patch: { status: 'unreviewed' } }]);
    setSettings(sandbox.db, [{ captureId: id('T001/DSC00002'), patch: { orientation: 3 } }]);
    const r = await stage();
    const by = new Map(r.slides.map((s) => [s.name, s.detail]));
    assert.match(by.get('T001/DSC00001')!, /not approved/);
    assert.match(by.get('T001/DSC00002')!, /older than the current settings/);
    assert.equal(r.entries.length, 1);
  });

  test('14. display-list classifies registered, superseded, never-registered, missing and changed files, and writes nothing', async () => {
    const a = await writeImage(path.join(dirs.handEditsDir, 'T001', 'a.jpg'), { seed: 1 });
    const a2 = await writeImage(path.join(dirs.handEditsDir, 'T001', 'a2.jpg'), { seed: 2 });
    const b = await writeImage(path.join(dirs.handEditsDir, 'T001', 'b.jpg'), { seed: 3 });
    const c = await writeImage(path.join(dirs.handEditsDir, 'T002', 'c.jpg'), { seed: 4 });
    await writeImage(path.join(dirs.handEditsDir, 'T002', 'never.jpg'), { seed: 5 });
    fs.writeFileSync(path.join(dirs.handEditsDir, 'README.txt'), 'notes');
    const psd = path.join(dirs.handEditsDir, 'T001', 'a2.psd');
    fs.writeFileSync(psd, 'psd');
    await register('T001/DSC00001', a);
    await register('T001/DSC00001', a2, { replace: true, work: [psd] });
    await register('T001/DSC00002', b);
    await register('T002/DSC00005', c);
    fs.rmSync(b);
    await writeImage(c, { seed: 6 });
    const before = { hand: snapshot(dirs.handEditsDir), rows: allRows(sandbox.db, 'SELECT * FROM display_events').length };

    const list = listDisplays(sandbox.db, dirs);
    const status = Object.fromEntries(list.files.map((f) => [f.path, f.status]));
    assert.deepEqual(status, {
      [path.join('T001', 'a.jpg')]: 'superseded',
      [path.join('T001', 'a2.jpg')]: 'registered',
      [path.join('T001', 'b.jpg')]: 'missing',
      [path.join('T002', 'c.jpg')]: 'changed',
      [path.join('T002', 'never.jpg')]: 'never-registered'
    });
    assert.deepEqual(list.files.find((f) => f.status === 'registered')!.work, [psd]);
    assert.deepEqual(list.otherFiles, ['README.txt']);
    assert.deepEqual(listDisplays(sandbox.db, dirs, { batches: ['T002'] }).files.map((f) => f.path).sort(), [path.join('T002', 'c.jpg'), path.join('T002', 'never.jpg')]);
    assert.deepEqual({ hand: snapshot(dirs.handEditsDir), rows: allRows(sandbox.db, 'SELECT * FROM display_events').length }, before);
  });

  test('15. manifest fields: absolute display paths, re-hashed SHAs, capture IDs; written to the reports folder', async () => {
    const r = await stage();
    assert.equal(path.dirname(r.manifest!), path.join(dirs.reportsDir, 'import', 'pilot'));
    assert.match(path.basename(r.manifest!), /^keep-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.json$/);
    const json = JSON.parse(fs.readFileSync(r.manifest!, 'utf8'));
    assert.equal(json.kind, MANIFEST_KIND);
    assert.equal(json.manifestVersion, 1);
    assert.equal(json.storageRootId, 'pilot');
    assert.equal(json.cameraRole, 'scanner');
    assert.equal(json.generatedBy, 'slidescan');
    assert.equal(json.entries.length, 3);
    for (const e of json.entries) {
      assert.ok(path.isAbsolute(e.displayPath));
      assert.equal(e.displaySha256, sha(e.displayPath));
      assert.equal(e.originalSha256, sha(path.join(sandbox.root, e.originalRelativePath)));
      assert.equal(e.originalSha256, sha(path.join(base, 'lib1', e.originalRelativePath)));
      assert.equal(e.externalId, id(e.originalRelativePath.replace(/\.ARW$/, '')));
      assert.equal(e.historicalDate, null);
    }
    assert.ok(fs.existsSync(r.report) && fs.existsSync(r.reportJson));
    // Nothing but ARWs in the root.
    assert.ok(Object.keys(snapshot(path.join(base, 'lib1'))).every((f) => f.endsWith('.ARW')));
  });

  // ------------------------------------------------------------ import-status

  test('18. import-status: imported, display out of date, no longer in a group, staged, trashed, not staged', async () => {
    await stage('keep'); // copies 1, 2, 5 into lib1
    await stage('tone'); // copies 3
    const copyOf = (name: string) =>
      oneRow<{ relative_path: string }>(sandbox.db, 'SELECT relative_path FROM import_copies WHERE root_id = ? AND capture_id = ?', 'pilot', id(name))!.relative_path;
    fs.rmSync(path.join(base, 'lib1', copyOf('T001/DSC00003'))); // trashed in Tedography
    const renderSha = (name: string) => sha(path.join(dirs.processedDir, `${name}.jpg`));
    const asset = (name: string, displayContentHash: string | null, more: Partial<TedographyAsset> = {}): TedographyAsset => ({
      id: `ted-${name}`,
      externalSourceId: id(name),
      displayContentHash,
      originalStorageRootId: 'pilot',
      photoState: 'New',
      albums: ['Slide Pilot'],
      ...more
    });
    const before = snapshot(base);
    const r = importStatus(sandbox.db, {
      rootId: 'pilot',
      database: 'tedography_test',
      assets: [
        asset('T001/DSC00001', renderSha('T001/DSC00001')),
        asset('T001/DSC00002', 'an-older-display'),
        asset('T002/DSC00007', renderSha('T002/DSC00007')), // discarded since
        { ...asset('T001/DSC00001', renderSha('T001/DSC00001')), id: 'ted-dup' },
        { ...asset('T001/DSC00001', null), externalSourceId: 'cap_not-a-slide' }
      ]
    });
    const by = new Map(r.rows.map((x) => [x.name, x]));
    assert.equal(by.get('T001/DSC00001')!.status, 'imported');
    assert.match(by.get('T001/DSC00001')!.detail!, /2 Tedography photos carry this capture ID/);
    assert.deepEqual(by.get('T001/DSC00001')!.albums, ['Slide Pilot']);
    assert.equal(by.get('T001/DSC00002')!.status, 'display-out-of-date');
    assert.equal(by.get('T002/DSC00007')!.status, 'imported-not-in-group');
    assert.equal(by.get('T002/DSC00005')!.status, 'staged');
    assert.equal(by.get('T001/DSC00003')!.status, 'trashed');
    assert.match(by.get('T001/DSC00003')!.detail!, /--restore T001\/DSC00003/);
    for (const n of ['T001/DSC00004', 'T002/DSC00006']) {
      assert.equal(by.get(n)!.status, 'not-staged');
      assert.equal(by.get(n)!.ready, true);
    }
    assert.equal(r.rows.length, 7);
    assert.deepEqual(r.unknownAssets.map((a) => a.externalSourceId), ['cap_not-a-slide']);
    assert.deepEqual(snapshot(base), before, 'import-status changed a file');

    // A newly registered hand edit puts the imported slide out of date.
    const edit = await writeImage(path.join(dirs.handEditsDir, 'T001', 'e1.jpg'));
    await register('T001/DSC00001', edit);
    const r2 = importStatus(sandbox.db, { rootId: 'pilot', database: 'x', assets: [asset('T001/DSC00001', renderSha('T001/DSC00001'))] });
    const one = r2.rows.find((x) => x.name === 'T001/DSC00001')!;
    assert.equal(one.status, 'display-out-of-date');
    assert.equal(one.display, 'hand');

    // Not approved: not staged, and not ready.
    setSettings(sandbox.db, [{ captureId: id('T001/DSC00004'), patch: { status: 'unreviewed' } }]);
    const r3 = importStatus(sandbox.db, { rootId: 'pilot', database: 'x', assets: [] });
    const four = r3.rows.find((x) => x.name === 'T001/DSC00004')!;
    assert.equal(four.ready, false);
    assert.match(four.detail!, /not approved/);

    const files = writeStatusReport(r, dirs.reportsDir);
    assert.equal(fs.readFileSync(files.csv, 'utf-8').trim().split('\n').length, 8);
    const text = fs.readFileSync(files.text, 'utf-8');
    assert.match(text, /imported, display out of date \(1\):\n  T001\/DSC00002/);
    assert.match(statusSummary(r), /staged, not imported +1 +0 +0 +0 +0 +1/);
  });

  test('19. import-status reads MONGODB_URI from the .env and its database name', () => {
    const env = path.join(base, 'test.env');
    fs.writeFileSync(env, '# comment\nOTHER=1\nexport MONGODB_URI="mongodb+srv://u:p@cluster.example/tedography?retryWrites=true"\n');
    const uri = readEnvValue(env, 'MONGODB_URI');
    assert.equal(databaseOfUri(uri), 'tedography');
    assert.equal(databaseOfUri('mongodb://localhost:27017'), null);
    assert.throws(() => readEnvValue(env, 'MISSING'), StatusError);
    assert.throws(() => readEnvValue(path.join(base, 'nope.env'), 'MONGODB_URI'), /isn't readable/);
  });

  // ------------------------------------------------------------ staging from the cull screen

  test('20. cull-screen staging: one stage-import per group, skips slides in no group, restores only when asked', async () => {
    const staging = new StagingService(sandbox.db, { sourceRoot: sandbox.root, ...dirs, rootId: 'pilot', rootPath: path.join(base, 'lib1') });
    const pick = ['T001/DSC00001', 'T001/DSC00002', 'T001/DSC00003', 'T001/DSC00004', 'T002/DSC00006', 'T002/DSC00007'].map(id);
    const p = staging.preview(pick);
    assert.deepEqual(p.groups, { keep: 2, tone: 1, restoration: 1, both: 1 });
    assert.equal(p.total, 5);
    assert.deepEqual(p.skipped.map((x) => [x.name, x.reason]), [['T002/DSC00007', 'discarded']]);
    assert.throws(() => staging.start([id('T002/DSC00007')]), StagingError);

    const { finished } = staging.start(pick);
    assert.throws(() => staging.start(pick), /already running/);
    await finished;
    const job = staging.current()!;
    assert.equal(job.running, false);
    assert.equal(job.error, null);
    assert.equal(job.done, 5);
    assert.deepEqual(job.runs.map((r) => [r.group, r.slides, r.counts.copied]), [['keep', 2, 2], ['tone', 1, 1], ['restoration', 1, 1], ['both', 1, 1]]);
    for (const r of job.runs) assert.ok(r.manifest && fs.existsSync(r.manifest));
    const keepManifest = JSON.parse(fs.readFileSync(job.runs[0]!.manifest!, 'utf-8')) as { entries: Array<{ externalId: string }> };
    assert.deepEqual(keepManifest.entries.map((e) => e.externalId).sort(), [id('T001/DSC00001'), id('T001/DSC00002')].sort());
    const states = staging.states();
    assert.equal(Object.keys(states).length, 5);
    assert.ok(Object.values(states).every((v) => v === 'staged'));

    // Trashed in Tedography: shown as gone; left out unless restore is asked for.
    const rel = oneRow<{ relative_path: string }>(sandbox.db, 'SELECT relative_path FROM import_copies WHERE capture_id = ?', id('T001/DSC00001'))!.relative_path;
    fs.rmSync(path.join(base, 'lib1', rel));
    assert.equal(staging.states()[id('T001/DSC00001')], 'gone');
    const p2 = staging.preview([id('T001/DSC00001'), id('T001/DSC00002')]);
    assert.deepEqual(p2.gone.map((g) => g.name), ['T001/DSC00001']);
    assert.equal(p2.alreadyStaged, 1);
    const second = staging.start([id('T001/DSC00001'), id('T001/DSC00002')]);
    await second.finished;
    assert.deepEqual([staging.current()!.runs[0]!.counts.missing, staging.current()!.runs[0]!.counts.reused], [1, 1]);
    assert.equal(staging.states()[id('T001/DSC00001')], 'gone');
    const third = staging.start([id('T001/DSC00001')], { restore: true });
    await third.finished;
    assert.equal(staging.current()!.runs[0]!.counts.restored, 1);
    assert.equal(staging.states()[id('T001/DSC00001')], 'staged');

    // The Manifests window: every manifest written, newest first, with its slides and batches.
    const listed = staging.manifests();
    assert.equal(listed.length, 6);
    assert.ok(listed.every((m) => fs.existsSync(m.path) && m.path.startsWith(staging.manifestDir)));
    assert.deepEqual([listed[0]!.group, listed[0]!.slides, listed[0]!.batches], ['keep', 1, ['T001']]);
    const both = listed.find((m) => m.group === 'both')!;
    assert.equal(both.slides, 1);
    assert.ok(!listed.some((m) => m.name.startsWith('stage-import')));
    fs.writeFileSync(path.join(staging.manifestDir, 'keep-zz-broken.json'), '{');
    assert.equal(staging.manifests().find((m) => m.name === 'keep-zz-broken.json')!.slides, null);
    assert.equal(staging.manifests(2).length, 2);
  });

  test('21. the cull server stages over HTTP when set up for it, and refuses when not', async () => {
    const common = { db: sandbox.db, cacheDir: path.join(base, 'cache'), sourceRoot: sandbox.root, processedDir: dirs.processedDir, clientJs: '', prewarm: false };
    const plain = await startCullServer(common);
    const origin = plain.url.replace('/cull', '');
    const post = (o: string, url: string, body: unknown) => fetch(`${o}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    try {
      const st = (await (await fetch(`${origin}/api/cull/state`)).json()) as { staging: unknown };
      assert.equal(st.staging, null);
      assert.equal((await post(origin, '/api/stage/preview', { captureIds: [id('T001/DSC00001')] })).status, 400);
    } finally {
      await plain.close();
    }
    const server = await startCullServer({ ...common, staging: { sourceRoot: sandbox.root, ...dirs, rootId: 'pilot', rootPath: path.join(base, 'lib1') } });
    const o = server.url.replace('/cull', '');
    try {
      const preview = (await (await post(o, '/api/stage/preview', { captureIds: [id('T001/DSC00001'), id('T002/DSC00007')] })).json()) as { total: number; skipped: unknown[] };
      assert.equal(preview.total, 1);
      assert.equal(preview.skipped.length, 1);
      const started = await post(o, '/api/stage/start', { captureIds: [id('T001/DSC00001')] });
      assert.equal(started.status, 200);
      type JobReply = { running: boolean; runs: Array<{ manifest: string | null }> };
      let job: JobReply | null = null;
      let states: Record<string, string> | null = null;
      for (let i = 0; i < 100; i++) {
        const r = (await (await fetch(`${o}/api/stage/job`)).json()) as { job: JobReply | null; states: Record<string, string> | null };
        job = r.job;
        states = r.states;
        if (job && !job.running) break;
        await new Promise((res) => setTimeout(res, 50));
      }
      assert.equal(job!.running, false);
      assert.ok(job!.runs[0]!.manifest);
      assert.deepEqual(states, { [id('T001/DSC00001')]: 'staged' });
      const st = (await (await fetch(`${o}/api/cull/state`)).json()) as { staging: { rootId: string; states: Record<string, string> } };
      assert.equal(st.staging.rootId, 'pilot');
      assert.equal(st.staging.states[id('T001/DSC00001')], 'staged');
      const ml = (await (await fetch(`${o}/api/stage/manifests`)).json()) as { dir: string; manifests: Array<{ slides: number }> };
      assert.ok(ml.dir.endsWith(path.join('import', 'pilot')));
      assert.ok(ml.manifests.length >= 1);
      // Another site can't start staging.
      const cross = await fetch(`${o}/api/stage/start`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: JSON.stringify({ captureIds: [id('T001/DSC00002')] }) });
      assert.equal(cross.status, 403);
    } finally {
      await server.close();
    }
  });
});
