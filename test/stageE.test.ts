import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { allRows } from '../src/db.js';
import { setDecisions, setSettings } from '../src/decisions/decisions.js';
import { runFeatures } from '../src/features/run.js';
import { runRender } from '../src/process/renderRun.js';
import { checkOutputs, MANIFEST_KIND, MANIFEST_NAME, writeManifest } from '../src/process/stageE.js';
import { SourceSafetyError } from '../src/process/safety.js';
import { createSandbox, stem, writePair, type Sandbox } from './helpers.js';

const rect = (w: number, h: number) => [
  { x: 0, y: 0 },
  { x: w, y: 0 },
  { x: w, y: h },
  { x: 0, y: h }
];

describe('stage E: output check and manifest', () => {
  let sandbox: Sandbox;
  let processed: string;
  let ids: string[];
  const check = () => checkOutputs(sandbox.db, { processedDir: processed, minLongEdge: 1 });

  beforeEach(async () => {
    sandbox = createSandbox();
    for (let i = 1; i <= 3; i++) await writePair(path.join(sandbox.root, 'T001'), stem(i));
    await sandbox.scan();
    ids = sandbox.captures().map((c) => c.capture_id);
    setDecisions(sandbox.db, ids.map((captureId) => ({ captureId, decision: 'keep' as const })));
    await runFeatures(sandbox.db, { sourceRoot: sandbox.root, cacheDir: path.join(path.dirname(sandbox.root), 'out', 'cache') });
    const quad = rect(32, 24);
    sandbox.db.prepare(`UPDATE capture_features SET corners_json = ?, angle = 0, slide_width = 32, slide_height = 24`).run(JSON.stringify(quad));
    for (const r of allRows<{ capture_id: string; jpeg_sha256: string; feature_version: number }>(sandbox.db, 'SELECT capture_id, jpeg_sha256, feature_version FROM capture_features')) {
      const crop = { class: 'confident', quad, detected: quad, weakSides: [], extendedBy: {}, missing: { top: 0, right: 0, bottom: 0, left: 0, total: 0 }, insideFrameLoss: 0, reasons: [], inset: { top: 0, right: 0, bottom: 0, left: 0 } };
      sandbox.db
        .prepare(`INSERT INTO process_suggestions (capture_id, suggest_version, jpeg_sha256, feature_version, crop_json, computed_at) VALUES (?, 3, ?, ?, ?, 'now')`)
        .run(r.capture_id, r.jpeg_sha256, r.feature_version, JSON.stringify(crop));
    }
    processed = path.join(path.dirname(sandbox.root), 'processed');
    setSettings(sandbox.db, ids.map((captureId) => ({ captureId, patch: { status: 'approved' } })));
    await runRender(sandbox.db, { sourceRoot: sandbox.root, processedDir: processed });
  });
  afterEach(() => sandbox.cleanup());

  test('fresh outputs pass; each kind of damage is caught', async () => {
    const q = await check();
    assert.deepEqual(q.checks.map((c) => c.problems), [[], [], []]);
    assert.deepEqual([q.ok, q.slides, q.strayFiles, q.staleRows], [3, 3, [], []]);

    const [a, b, c] = q.checks;
    // A setting changed after the render; an output altered on disk; one not approved; a stray file.
    setSettings(sandbox.db, [{ captureId: a!.captureId, patch: { orientation: 6 } }]);
    const file = path.join(processed, b!.outputPath!);
    const bytes = fs.readFileSync(file);
    bytes[bytes.length - 3] = bytes[bytes.length - 3]! ^ 0xff;
    fs.writeFileSync(file, bytes);
    setSettings(sandbox.db, [{ captureId: c!.captureId, patch: { status: 'unreviewed' } }]);
    fs.writeFileSync(path.join(processed, 'T001', 'extra.jpg'), 'x');

    const q2 = await check();
    const by = new Map(q2.checks.map((x) => [x.captureId, x.problems.join('; ')]));
    assert.match(by.get(a!.captureId)!, /older than the current settings/);
    assert.match(by.get(b!.captureId)!, /differs from the recorded SHA-256/);
    assert.match(by.get(c!.captureId)!, /not approved/);
    assert.deepEqual(q2.strayFiles, [path.join('T001', 'extra.jpg')]);
    assert.equal(q2.ok, 0);
  });

  test('the manifest lists every passing slide with re-hashed files, and leaves the rest out with a reason', async () => {
    setSettings(sandbox.db, [{ captureId: ids[2]!, patch: { status: 'exception' } }]);
    const q = await check();
    const m = await writeManifest(sandbox.db, q, { sourceRoot: sandbox.root, processedDir: processed, storageRootId: 'slides' });
    assert.equal(m.file, path.join(processed, MANIFEST_NAME));
    const json = JSON.parse(fs.readFileSync(m.file, 'utf8'));
    assert.equal(json.kind, MANIFEST_KIND);
    assert.equal(json.manifestVersion, 1);
    assert.equal(json.storageRootId, 'slides');
    assert.equal(json.cameraRole, 'scanner');
    assert.equal(json.entries.length, 2);
    for (const e of json.entries) {
      assert.match(e.originalRelativePath, /^T001\/DSC0000\d\.ARW$/);
      assert.equal(e.originalSha256, createHash('sha256').update(fs.readFileSync(path.join(sandbox.root, e.originalRelativePath))).digest('hex'));
      assert.equal(e.displaySha256, createHash('sha256').update(fs.readFileSync(path.join(processed, e.displayPath))).digest('hex'));
      assert.equal(e.historicalDate, null);
      assert.ok(ids.includes(e.externalId));
    }
    assert.deepEqual(m.left.map((l) => [l.captureId, l.why]), [[ids[2], 'marked as an exception']]);
    // The manifest itself is not a stray file.
    assert.deepEqual((await check()).strayFiles, []);
  });

  test('an ARW that no longer matches the inventory is left out, and the manifest is never written into the source', async () => {
    const q = await check();
    const arw = allRows<{ p: string }>(sandbox.db, `SELECT f.relative_path AS p FROM captures c JOIN files f ON f.file_id = c.raw_file_id WHERE c.capture_id = ?`, ids[0]!)[0]!.p;
    sandbox.db.prepare(`UPDATE files SET content_hash = ? WHERE relative_path = ?`).run('0'.repeat(64), arw);
    const m = await writeManifest(sandbox.db, q, { sourceRoot: sandbox.root, processedDir: processed, storageRootId: 'slides' });
    assert.equal(m.entries.length, 2);
    assert.deepEqual(m.left.map((l) => l.why), ['ARW content differs from the inventory']);
    await assert.rejects(writeManifest(sandbox.db, q, { sourceRoot: sandbox.root, processedDir: path.join(sandbox.root, 'x'), storageRootId: 'slides' }), SourceSafetyError);
  });
});
