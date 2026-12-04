import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPairingGroups, comparePairMetadata, findSequenceGaps, pairingStatusFor, sequenceNumberFromStem } from '../src/pairing.js';
import { toCsv } from '../src/reports.js';
import { classifyFilename } from '../src/walk.js';

test('pairingStatusFor', () => {
  assert.equal(pairingStatusFor(1, 1), 'paired');
  assert.equal(pairingStatusFor(1, 0), 'missing-jpeg');
  assert.equal(pairingStatusFor(0, 1), 'missing-raw');
  assert.equal(pairingStatusFor(2, 1), 'ambiguous');
  assert.equal(pairingStatusFor(1, 2), 'ambiguous');
  assert.equal(pairingStatusFor(0, 0), 'no-files-present');
});

test('groups by folder and stem, ignoring missing files', () => {
  const groups = buildPairingGroups([
    { fileId: 'a', batchId: 'A', stemKey: 'DSC1', format: 'ARW', present: true },
    { fileId: 'b', batchId: 'A', stemKey: 'DSC1', format: 'JPEG', present: true },
    { fileId: 'c', batchId: 'B', stemKey: 'DSC1', format: 'JPEG', present: true },
    { fileId: 'd', batchId: 'B', stemKey: 'DSC2', format: 'ARW', present: false }
  ]);
  const byKey = Object.fromEntries(groups.map((g) => [`${g.batchId}/${g.stemKey}`, g.status]));
  assert.deepEqual(byKey, { 'A/DSC1': 'paired', 'B/DSC1': 'missing-raw', 'B/DSC2': 'no-files-present' });
});

test('classifyFilename', () => {
  assert.deepEqual(classifyFilename('DSC02587.ARW'), { stemKey: 'DSC02587', extension: '.arw', format: 'ARW' });
  assert.deepEqual(classifyFilename('dsc02587.Jpeg'), { stemKey: 'DSC02587', extension: '.jpeg', format: 'JPEG' });
  assert.deepEqual(classifyFilename('notes.txt'), { stemKey: 'NOTES', extension: '.txt', format: null });
});

test('comparePairMetadata ignores fields missing from either file', () => {
  const base = { captureTimeRaw: '2026:03:18 19:26:10', cameraModel: 'ILCE-5100', cameraSerial: '0 0 186 13', shutterCount: 12684 };
  assert.deepEqual(comparePairMetadata(base, { ...base }), []);
  assert.deepEqual(comparePairMetadata(base, { ...base, shutterCount: null }), []);
  assert.deepEqual(comparePairMetadata(base, { ...base, shutterCount: 12685 }), [{ field: 'Shutter count', raw: '12684', jpeg: '12685' }]);
});

test('sequence numbers and gaps', () => {
  assert.equal(sequenceNumberFromStem('DSC02587'), 2587);
  assert.equal(sequenceNumberFromStem('SCAN'), null);
  assert.deepEqual(findSequenceGaps([5, 1, 2, 3, 9]), [{ from: 4, to: 4 }, { from: 6, to: 8 }]);
});

test('toCsv quotes commas, quotes and newlines', () => {
  assert.equal(toCsv(['a', 'b'], [['x,y', 'say "hi"'], [null, 3]]), 'a,b\n"x,y","say ""hi"""\n,3\n');
});
