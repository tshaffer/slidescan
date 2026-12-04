import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { createSandbox, sampleArw, sampleJpeg, stem, writeFakeArw, writeJpeg, writePair, type Sandbox } from './helpers.js';

let sandbox: Sandbox;
beforeEach(() => {
  sandbox = createSandbox();
});
afterEach(() => {
  sandbox.cleanup();
});

const folder = (name: string) => path.join(sandbox.root, name);

describe('pairing (addendum acceptance tests)', () => {
  test('1: normal RAW+JPEG pairs', async () => {
    for (let i = 1; i <= 10; i++) await writePair(folder('T001'), stem(i));
    const { summary } = await sandbox.scan();
    assert.ok(summary);
    assert.equal(summary.files.imageFiles, 20);
    assert.equal(summary.captures.total, 10);
    assert.equal(summary.captures.validPairs, 10);
    assert.equal(summary.pairingValidation, 'passed');
  });

  test('2: missing JPEG', async () => {
    for (let i = 1; i <= 10; i++) writeFakeArw(path.join(folder('T001'), `${stem(i)}.ARW`));
    for (let i = 1; i <= 9; i++) await writeJpeg(path.join(folder('T001'), `${stem(i)}.JPG`));
    const { summary } = await sandbox.scan();
    assert.ok(summary);
    assert.equal(summary.files.imageFiles, 19);
    assert.equal(summary.captures.validPairs, 9);
    assert.equal(summary.captures.orphanedArw, 1);
    assert.equal(summary.pairingValidation, 'failed');
    const [issue] = sandbox.openIssues('missing-jpeg');
    assert.ok(issue);
    assert.equal(issue.severity, 'error');
    const details = JSON.parse(issue.details_json!);
    assert.equal(details.folder, 'T001');
    assert.equal(details.stem, stem(10));
    assert.equal(details.presentFile, `T001/${stem(10)}.ARW`);
    assert.equal(details.expectedCounterpart, `${stem(10)}.JPG`);
  });

  test('3: missing RAW', async () => {
    for (let i = 1; i <= 9; i++) writeFakeArw(path.join(folder('T001'), `${stem(i)}.ARW`));
    for (let i = 1; i <= 10; i++) await writeJpeg(path.join(folder('T001'), `${stem(i)}.JPG`));
    const { summary } = await sandbox.scan();
    assert.ok(summary);
    assert.equal(summary.files.imageFiles, 19);
    assert.equal(summary.captures.validPairs, 9);
    assert.equal(summary.captures.orphanedJpeg, 1);
    assert.equal(sandbox.openIssues('missing-raw').length, 1);
    assert.equal(summary.pairingValidation, 'failed');
  });

  test('4: cross-folder names are not paired', async () => {
    writeFakeArw(path.join(folder('A'), 'DSC02587.ARW'));
    await writeJpeg(path.join(folder('B'), 'DSC02587.JPG'));
    const { summary } = await sandbox.scan();
    assert.ok(summary);
    assert.equal(summary.captures.validPairs, 0);
    assert.equal(summary.captures.total, 2);
    const [missingJpeg] = sandbox.openIssues('missing-jpeg');
    const [missingRaw] = sandbox.openIssues('missing-raw');
    assert.equal(missingJpeg?.batch_path, 'A');
    assert.equal(missingRaw?.batch_path, 'B');
    assert.deepEqual(JSON.parse(missingJpeg!.details_json!).sameNameInOtherFolders, ['B/DSC02587.JPG']);
    assert.deepEqual(JSON.parse(missingRaw!.details_json!).sameNameInOtherFolders, ['A/DSC02587.ARW']);
    assert.equal(summary.pairingValidation, 'failed');
  });

  test('5: production-style collection across folders (counts not hardcoded)', async () => {
    let n = 1;
    for (const name of ['T001', 'T002', 'TBatch-1', 'TBatch-2']) {
      for (let i = 0; i < 40; i++) await writePair(folder(name), stem(n++));
    }
    const { summary } = await sandbox.scan();
    assert.ok(summary);
    assert.equal(summary.files.imageFiles, 320);
    assert.equal(summary.captures.validPairs, 160);
    assert.equal(summary.captures.orphanedArw + summary.captures.orphanedJpeg + summary.captures.ambiguous, 0);
    assert.equal(summary.pairingValidation, 'passed');
    assert.equal(summary.folders.length, 4);
    assert.deepEqual(summary.cameraSequence.gaps, []);
  });

  test('6: repeated captures of one slide stay separate captures', async () => {
    for (let i = 1; i <= 3; i++) await writePair(folder('TBatch-1'), stem(i));
    const { summary } = await sandbox.scan();
    assert.ok(summary);
    assert.equal(summary.files.imageFiles, 6);
    assert.equal(summary.captures.validPairs, 3);
    assert.equal(summary.pairingValidation, 'passed');
  });

  test('ambiguous: .JPG and .JPEG with one stem in a folder', async () => {
    writeFakeArw(path.join(folder('T001'), 'DSC00001.ARW'));
    await writeJpeg(path.join(folder('T001'), 'DSC00001.JPG'));
    await writeJpeg(path.join(folder('T001'), 'DSC00001.jpeg'));
    const { summary } = await sandbox.scan();
    assert.ok(summary);
    assert.equal(summary.captures.ambiguous, 1);
    assert.equal(sandbox.openIssues('ambiguous-pairing').length, 1);
    assert.equal(summary.pairingValidation, 'failed');
  });

  test('extension case is ignored when pairing', async () => {
    writeFakeArw(path.join(folder('T001'), 'DSC00001.arw'));
    await writeJpeg(path.join(folder('T001'), 'dsc00001.Jpg'));
    const { summary } = await sandbox.scan();
    assert.equal(summary?.captures.validPairs, 1);
  });
});

describe('repeat and incremental runs', () => {
  test('7: repeat inventory keeps ids and counts and re-reads nothing', async () => {
    for (let i = 1; i <= 5; i++) await writePair(folder('T001'), stem(i));
    const first = await sandbox.scan();
    const filesBefore = sandbox.files();
    const capturesBefore = sandbox.captures();
    const second = await sandbox.scan();
    assert.deepEqual(sandbox.files().map((f) => f.file_id), filesBefore.map((f) => f.file_id));
    assert.deepEqual(sandbox.captures().map((c) => c.capture_id), capturesBefore.map((c) => c.capture_id));
    assert.deepEqual(second.summary?.captures, first.summary?.captures);
    const runs = sandbox.db.prepare('SELECT files_hashed FROM runs ORDER BY started_at').all() as Array<{ files_hashed: number }>;
    assert.equal(runs[1]?.files_hashed, 0);
  });

  test('8: a new pair adds one capture and leaves existing records alone', async () => {
    for (let i = 1; i <= 3; i++) await writePair(folder('T001'), stem(i));
    await sandbox.scan();
    const before = sandbox.captures();
    await writePair(folder('T001'), stem(4));
    const { summary } = await sandbox.scan();
    const after = sandbox.captures();
    assert.equal(after.length, 4);
    assert.equal(summary?.captures.validPairs, 4);
    for (const capture of before) assert.deepEqual(after.find((c) => c.capture_id === capture.capture_id), capture);
  });

  test('9: an added counterpart completes the existing capture', async () => {
    writeFakeArw(path.join(folder('T001'), 'DSC00001.ARW'));
    await sandbox.scan();
    const [orphan] = sandbox.captures();
    assert.equal(orphan?.pairing_status, 'missing-jpeg');
    assert.equal(sandbox.openIssues('missing-jpeg').length, 1);

    await writeJpeg(path.join(folder('T001'), 'DSC00001.JPG'));
    const { summary } = await sandbox.scan();
    const captures = sandbox.captures();
    assert.equal(captures.length, 1);
    assert.equal(captures[0]?.capture_id, orphan?.capture_id);
    assert.equal(captures[0]?.pairing_status, 'paired');
    assert.equal(sandbox.openIssues('missing-jpeg').length, 0);
    const resolved = sandbox.db.prepare(`SELECT status FROM issues WHERE type = 'missing-jpeg'`).get() as { status: string };
    assert.equal(resolved.status, 'resolved');
    assert.equal(summary?.pairingValidation, 'passed');
  });

  test('10: a removed file is kept, marked missing and reported', async () => {
    await writePair(folder('T001'), 'DSC00001');
    await sandbox.scan();
    const arw = sandbox.files().find((f) => f.format === 'ARW')!;
    const captureId = sandbox.captures()[0]!.capture_id;
    fs.rmSync(path.join(folder('T001'), 'DSC00001.ARW'));

    const { summary } = await sandbox.scan();
    const stored = sandbox.files().find((f) => f.file_id === arw.file_id);
    assert.equal(stored?.presence, 'missing');
    assert.equal(stored?.content_hash, arw.content_hash);
    assert.equal(sandbox.openIssues('file-missing').length, 1);
    const capture = sandbox.captures()[0]!;
    assert.equal(capture.capture_id, captureId);
    assert.equal(capture.raw_file_id, arw.file_id);
    assert.equal(capture.pairing_status, 'missing-raw');
    assert.equal(summary?.files.missing, 1);
  });

  test('11a: moving the whole tree to a new root keeps every id', async () => {
    for (let i = 1; i <= 3; i++) await writePair(folder('T001'), stem(i));
    await sandbox.scan();
    const fileIds = sandbox.files().map((f) => f.file_id);
    const captureIds = sandbox.captures().map((c) => c.capture_id);

    const newRoot = `${sandbox.root}-moved`;
    fs.renameSync(sandbox.root, newRoot);
    const { summary } = await sandbox.scan({ root: newRoot });
    assert.deepEqual(sandbox.files().map((f) => f.file_id), fileIds);
    assert.deepEqual(sandbox.captures().map((c) => c.capture_id), captureIds);
    assert.equal(summary?.files.missing, 0);
    fs.renameSync(newRoot, sandbox.root);
  });

  test('11b: a renamed folder is flagged as a possible relocation, not merged', async () => {
    await writePair(folder('T001'), 'DSC00001');
    await sandbox.scan();
    fs.renameSync(folder('T001'), folder('Tray 1'));
    await sandbox.scan();
    assert.equal(sandbox.openIssues('possible-relocation').length, 2);
    assert.equal(sandbox.openIssues('file-missing').length, 2);
    assert.equal(sandbox.files().length, 4);
  });

  test('content change is detected', async () => {
    await writePair(folder('T001'), 'DSC00001');
    await sandbox.scan();
    await writeJpeg(path.join(folder('T001'), 'DSC00001.JPG'), 9999);
    await sandbox.scan();
    assert.equal(sandbox.openIssues('content-changed').length, 1);
  });

  test('a JPEG saved long after its ARW is flagged', async () => {
    await writePair(folder('T001'), 'DSC00001');
    await writePair(folder('T001'), 'DSC00002');
    const march = new Date('2026-03-20T12:50:02');
    for (const name of ['DSC00001.ARW', 'DSC00001.JPG', 'DSC00002.ARW']) fs.utimesSync(path.join(folder('T001'), name), march, march);
    const december = new Date('2026-12-04T08:08:12');
    fs.utimesSync(path.join(folder('T001'), 'DSC00002.JPG'), december, december);
    const { summary } = await sandbox.scan();
    const issues = sandbox.openIssues('modified-after-capture');
    assert.equal(issues.length, 1);
    assert.equal(JSON.parse(issues[0]!.details_json!).laterFile, 'T001/DSC00002.JPG');
    assert.equal(summary?.pairingValidation, 'passed');
  });

  test('verify re-reads every file', async () => {
    await writePair(folder('T001'), 'DSC00001');
    await sandbox.scan();
    await sandbox.scan({ verify: true });
    const runs = sandbox.db.prepare('SELECT files_hashed, mode FROM runs ORDER BY started_at').all() as Array<{ files_hashed: number; mode: string }>;
    assert.equal(runs[1]?.mode, 'verify');
    assert.equal(runs[1]?.files_hashed, 2);
  });

  test('a dismissed issue stays dismissed on later runs', async () => {
    writeFakeArw(path.join(folder('T001'), 'DSC00001.ARW'));
    await sandbox.scan();
    const [issue] = sandbox.openIssues('missing-jpeg');
    sandbox.db.prepare(`UPDATE issues SET status = 'dismissed', note = 'known' WHERE issue_id = ?`).run(issue!.issue_id);
    await sandbox.scan();
    const row = sandbox.db.prepare('SELECT status, note FROM issues WHERE issue_id = ?').get(issue!.issue_id) as { status: string; note: string };
    assert.deepEqual({ ...row }, { status: 'dismissed', note: 'known' });
  });
});

describe('collisions, copies and odd files', () => {
  test('same filename, different content, in two folders', async () => {
    await writePair(folder('A'), 'DSC00001');
    await writePair(folder('B'), 'DSC00001');
    const { summary } = await sandbox.scan();
    assert.equal(sandbox.files().length, 4);
    assert.equal(summary?.captures.validPairs, 2);
    assert.equal(sandbox.openIssues('duplicate-filename').length, 2);
    assert.equal(sandbox.openIssues('identical-content').length, 0);
  });

  test('byte-identical copies keep separate records', async () => {
    await writePair(folder('A'), 'DSC00001');
    fs.mkdirSync(folder('B'));
    for (const ext of ['ARW', 'JPG']) fs.copyFileSync(path.join(folder('A'), `DSC00001.${ext}`), path.join(folder('B'), `DSC00001.${ext}`));
    await sandbox.scan();
    const files = sandbox.files();
    assert.equal(files.length, 4);
    const arws = files.filter((f) => f.format === 'ARW');
    assert.equal(arws[0]?.content_hash, arws[1]?.content_hash);
    assert.notEqual(arws[0]?.file_id, arws[1]?.file_id);
    assert.equal(sandbox.openIssues('identical-content').length, 2);
  });

  test('corrupt files are reported and the scan continues', async () => {
    for (let i = 1; i <= 3; i++) await writePair(folder('T001'), stem(i));
    const jpegPath = path.join(folder('T001'), `${stem(2)}.JPG`);
    const bytes = fs.readFileSync(jpegPath);
    fs.writeFileSync(jpegPath, bytes.subarray(0, Math.floor(bytes.length / 2)));
    const { summary } = await sandbox.scan();
    const truncated = sandbox.files().find((f) => f.relative_path.endsWith(`${stem(2)}.JPG`));
    assert.equal(truncated?.readability_status, 'unreadable');
    const good = sandbox.files().find((f) => f.relative_path.endsWith(`${stem(1)}.JPG`));
    assert.equal(good?.readability_status, 'valid');
    assert.equal(summary?.executionStatus, 'completed-with-errors');
    assert.equal(summary?.captures.validPairs, 3);
  });

  test('hidden and AppleDouble files are ignored; other files are reported', async () => {
    await writePair(folder('T001'), 'DSC00001');
    fs.writeFileSync(path.join(folder('T001'), '._DSC00001.JPG'), 'x');
    fs.writeFileSync(path.join(folder('T001'), '.DS_Store'), 'x');
    fs.writeFileSync(path.join(sandbox.root, 'Slide_Tray_Inventory.xlsx'), 'x');
    const { summary } = await sandbox.scan();
    assert.equal(summary?.files.imageFiles, 2);
    assert.equal(summary?.files.nonImage, 1);
    assert.equal(sandbox.openIssues('non-image-file').length, 1);
    assert.equal(summary?.pairingValidation, 'passed');
  });

  test('symlinks are not followed', async () => {
    await writePair(folder('T001'), 'DSC00001');
    fs.symlinkSync(folder('T001'), folder('link'));
    const { summary } = await sandbox.scan();
    assert.equal(summary?.files.imageFiles, 2);
    assert.equal(sandbox.openIssues('skipped-symlink').length, 1);
  });

  test('filenames with spaces and Unicode', async () => {
    await writePair(folder('Été 1991 – Tray 3'), 'DSC00001');
    const { summary } = await sandbox.scan();
    assert.equal(summary?.captures.validPairs, 1);
  });
});

describe('real Sony files (skipped when the scan drive is not connected)', { skip: !fs.existsSync(sampleArw) }, () => {
  test('a real pair is valid, with matching metadata', async () => {
    fs.mkdirSync(folder('T001'));
    fs.copyFileSync(sampleArw, path.join(folder('T001'), 'DSC02587.ARW'));
    fs.copyFileSync(sampleJpeg, path.join(folder('T001'), 'DSC02587.JPG'));
    const { summary, status } = await sandbox.scan();
    assert.equal(status, 'completed');
    assert.equal(summary?.pairingValidation, 'passed');
    const arw = sandbox.files().find((f) => f.format === 'ARW')!;
    assert.equal(arw.readability_status, 'valid');
    assert.equal(arw.metadata_status, 'extracted');
    assert.equal(arw.camera_model, 'ILCE-5100');
    assert.ok(arw.shutter_count && arw.shutter_count > 0);
    assert.equal(sandbox.openIssues('pair-metadata-mismatch').length, 0);
  });

  test('a truncated real ARW is reported invalid', async () => {
    fs.mkdirSync(folder('T001'));
    const bytes = fs.readFileSync(sampleArw);
    fs.writeFileSync(path.join(folder('T001'), 'DSC02587.ARW'), bytes.subarray(0, bytes.length - 5_000_000));
    fs.copyFileSync(sampleJpeg, path.join(folder('T001'), 'DSC02587.JPG'));
    await sandbox.scan();
    const arw = sandbox.files().find((f) => f.format === 'ARW')!;
    assert.equal(arw.readability_status, 'invalid');
    assert.match(arw.readability_detail ?? '', /Truncated/);
    assert.equal(sandbox.openIssues('unreadable-file').length, 1);
  });

  test('a mismatched real pair (JPEG from another exposure) is flagged', async () => {
    const otherJpeg = sampleJpeg.replace('DSC02587', 'DSC02588');
    fs.mkdirSync(folder('T001'));
    fs.copyFileSync(sampleArw, path.join(folder('T001'), 'DSC02587.ARW'));
    fs.copyFileSync(otherJpeg, path.join(folder('T001'), 'DSC02587.JPG'));
    await sandbox.scan();
    const [issue] = sandbox.openIssues('pair-metadata-mismatch');
    assert.ok(issue);
    assert.ok(JSON.parse(issue.details_json!).differences.some((d: { field: string }) => d.field === 'Shutter count'));
  });
});
