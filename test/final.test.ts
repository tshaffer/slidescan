import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { chooseKeeper, setDecisions } from '../src/decisions/decisions.js';
import { DETECTOR_VERSION } from '../src/duplicates/neighbors.js';
import { buildFinalSummary, writeFinalReport } from '../src/final/report.js';
import { verifySource } from '../src/final/verifySource.js';
import { createSandbox, stem, writePair, type Sandbox } from './helpers.js';

let sandbox: Sandbox;
let c: (n: number) => string;

function snapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const stat = fs.statSync(full);
      if (entry.isDirectory()) {
        result[`${path.relative(root, full)}/`] = String(stat.mtimeMs);
        walk(full);
      } else result[path.relative(root, full)] = `${createHash('sha256').update(fs.readFileSync(full)).digest('hex')} ${stat.size} ${stat.mtimeMs}`;
    }
  };
  walk(root);
  return result;
}

const past = new Date('2026-01-01T00:00:00Z');
const future = new Date(Date.now() + 3600_000);

beforeEach(async () => {
  sandbox = createSandbox();
  for (let i = 1; i <= 6; i++) await writePair(path.join(sandbox.root, i <= 3 ? 'T001' : 'T002'), stem(i));
  // Folders older than the inventory, as on the real drive.
  for (const d of ['T001', 'T002', '.']) fs.utimesSync(path.join(sandbox.root, d), past, past);
  await sandbox.scan();
  const ids = new Map(sandbox.captures().map((x) => [x.sequence_number, x.capture_id]));
  c = (n) => ids.get(n)!;
});
afterEach(() => sandbox.cleanup());

describe('source verification', () => {
  test('an untouched tree passes, and verifying changes nothing in it', async () => {
    const before = snapshot(sandbox.root);
    const v = await verifySource(sandbox.db, sandbox.root);
    assert.equal(v.ok, true);
    assert.equal(v.filesExpected, 12);
    assert.equal(v.filesHashed, 12);
    assert.deepEqual([v.missing, v.changed, v.unexpected, v.foldersChanged, v.hiddenChanged], [[], [], [], [], []]);
    assert.deepEqual(snapshot(sandbox.root), before);
  });

  test('finds changed content (same size and time), missing, new and hidden files, and changed folders', async () => {
    const jpeg = path.join(sandbox.root, 'T001', `${stem(1)}.JPG`);
    const stat = fs.statSync(jpeg);
    const bytes = fs.readFileSync(jpeg);
    bytes.writeUInt8(bytes.readUInt8(bytes.length - 3) ^ 0xff, bytes.length - 3);
    fs.writeFileSync(jpeg, bytes);
    fs.utimesSync(jpeg, stat.atime, stat.mtime);
    fs.rmSync(path.join(sandbox.root, 'T002', `${stem(5)}.ARW`));
    fs.writeFileSync(path.join(sandbox.root, 'T002', 'extra.txt'), 'x');
    fs.writeFileSync(path.join(sandbox.root, 'T001', '._DSC00002.JPG'), 'metadata');
    for (const f of ['T002/extra.txt', 'T001/._DSC00002.JPG']) fs.utimesSync(path.join(sandbox.root, f), future, future);

    const quick = await verifySource(sandbox.db, sandbox.root, { hash: false });
    assert.equal(quick.changed.length, 0, 'same size and time: only the hash can tell');
    const v = await verifySource(sandbox.db, sandbox.root);
    assert.equal(v.ok, false);
    assert.deepEqual(v.changed, [{ path: `T001/${stem(1)}.JPG`, what: 'content (SHA-256) differs' }]);
    assert.deepEqual(v.missing, [`T002/${stem(5)}.ARW`]);
    assert.deepEqual(v.unexpected, ['T002/extra.txt']);
    assert.deepEqual(v.hiddenChanged.map((h) => h.path), ['T001/._DSC00002.JPG']);
    assert.deepEqual(v.foldersChanged.map((f) => f.path).sort(), ['T001', 'T002']);
  });
});

describe('final report', () => {
  test('ready only when every capture is decided and the source is unchanged; duplicate kinds', async () => {
    const v = await verifySource(sandbox.db, sandbox.root);
    assert.equal(buildFinalSummary(sandbox.db, v).readyForPhase3, false, 'undecided captures');

    // 1-2 a jam (via a neighbor pair), 4 a rescan of 1, 3 a neighbor marked by hand.
    sandbox.db
      .prepare(
        `INSERT INTO pair_scores (capture_a, capture_b, detector_version, sequence_gap, jpeg_sha256_a, jpeg_sha256_b, feature_version,
           orientation, hash_distance, rotation, dx, dy, peak, ncc, detail, overlap, film, class, computed_at)
         VALUES (?, ?, ?, 1, 'x', 'y', 6, 'r0', 4, 0, 0, 0, 0.9, 0.9, 0.5, 0.9, 0.8, 'repeat', '2026-12-05')`
      )
      .run(c(1), c(2), DETECTOR_VERSION);
    chooseKeeper(sandbox.db, [c(1), c(2)], c(1));
    chooseKeeper(sandbox.db, [c(1), c(6)], c(1));
    setDecisions(sandbox.db, [
      { captureId: c(3), decision: 'duplicate', duplicateOf: c(1) },
      { captureId: c(4), decision: 'reject', reason: 'Faded/Damaged' },
      { captureId: c(5), decision: 'keep' }
    ]);

    const s = writeFinalReport(sandbox.db, path.join(path.dirname(sandbox.root), 'reports'), v);
    assert.equal(s.readyForPhase3, true);
    assert.deepEqual(s.counts, { keep: 2, reject: 1, duplicate: 3, 'needs-review': 0, undecided: 0 });
    assert.deepEqual(s.duplicates, { jam: 1, neighbor: 1, rescan: 1 });
    assert.equal(s.keepersWithDuplicates, 1);
    assert.deepEqual(s.rejectReasons, { 'Faded/Damaged': 1 });
    assert.deepEqual(
      s.byBatch.map((b) => [b.batch, b.captures, b.keep, b.duplicate, b.reject]),
      [
        ['T001', 3, 1, 2, 0],
        ['T002', 3, 1, 1, 1]
      ]
    );
    for (const f of Object.values(s.files)) assert.ok(fs.existsSync(f), f);
    assert.match(fs.readFileSync(s.files.report, 'utf8'), /Ready for Phase 3/);

    // A failed verification means not ready, whatever the decisions.
    assert.equal(buildFinalSummary(sandbox.db, { ...v, ok: false }).readyForPhase3, false);
    assert.equal(buildFinalSummary(sandbox.db, { ...v, hashed: false }).readyForPhase3, false, 'a quick check is not proof');
  });
});
