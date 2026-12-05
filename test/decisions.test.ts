import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { allRows, openDb } from '../src/db.js';
import {
  chooseKeeper,
  DecisionError,
  getDecision,
  getVerdict,
  integrityProblems,
  KeeperHasDependentsError,
  markNotSameSlide,
  redo,
  resumePlace,
  savePlace,
  setDecision,
  setDecisions,
  startSession,
  undo,
  undoAvailability
} from '../src/decisions/decisions.js';
import { exportDecisions } from '../src/decisions/export.js';
import { runNeighbors } from '../src/duplicates/neighbors.js';
import { createSandbox, stem, writePair, type Sandbox } from './helpers.js';

let sandbox: Sandbox;
/** Capture ids by camera number: c(1) is DSC00001. */
let c: (n: number) => string;

beforeEach(async () => {
  sandbox = createSandbox();
  for (let i = 1; i <= 8; i++) await writePair(path.join(sandbox.root, 'T001'), stem(i));
  await sandbox.scan();
  const ids = new Map(sandbox.captures().map((x) => [x.sequence_number, x.capture_id]));
  c = (n) => ids.get(n)!;
});

afterEach(() => sandbox.cleanup());

const state = (n: number) => getDecision(sandbox.db, c(n));
const decisionOf = (n: number) => {
  const s = state(n);
  return s.decision === 'duplicate' ? `duplicate of ${[...Array(9).keys()].find((k) => k > 0 && c(k) === s.duplicate_of)}` : s.decision;
};

function sourceSnapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const stat = fs.statSync(full);
        result[path.relative(root, full)] = `${createHash('sha256').update(fs.readFileSync(full)).digest('hex')} ${stat.size} ${stat.mtimeMs}`;
      }
    }
  };
  walk(root);
  return result;
}

describe('decisions', () => {
  test('every decision type is saved; no decision means undecided, not keep', () => {
    const db = sandbox.db;
    setDecision(db, { captureId: c(1), decision: 'keep' });
    setDecision(db, { captureId: c(2), decision: 'reject', reason: 'Faded/Damaged' });
    setDecision(db, { captureId: c(3), decision: 'duplicate', duplicateOf: c(1) });
    setDecision(db, { captureId: c(4), decision: 'needs-review', note: 'check focus' });
    assert.deepEqual([1, 2, 3, 4, 5].map(decisionOf), ['keep', 'reject', 'duplicate of 1', 'needs-review', 'undecided']);
    assert.equal(state(2).reason, 'Faded/Damaged');
    assert.equal(state(4).note, 'check focus');

    // Survives closing and reopening the database.
    const file = (db as unknown as { location(): string }).location();
    const reopened = openDb(file);
    assert.equal(getDecision(reopened, c(3)).duplicate_of, c(1));
    reopened.close();

    setDecision(db, { captureId: c(4), decision: 'undecided', note: null });
    assert.equal(allRows(db, 'SELECT * FROM capture_decisions WHERE capture_id = ?', c(4)).length, 0, 'plain undecided has no state row');
    assert.equal(allRows(db, 'SELECT * FROM decision_events').length, 5, 'the log keeps every change');
  });

  test('choosing a keeper writes the whole group as one action; undo restores every member', () => {
    const db = sandbox.db;
    setDecision(db, { captureId: c(3), decision: 'reject', reason: 'Poor Photograph' });
    const result = chooseKeeper(db, [c(1), c(2), c(3), c(4)], c(2))!;
    assert.equal(result.changed.length, 4);
    assert.deepEqual([1, 2, 3, 4].map(decisionOf), ['duplicate of 2', 'keep', 'duplicate of 2', 'duplicate of 2']);
    assert.equal(getVerdict(db, c(1), c(2)), 'same-slide');

    undo(db);
    assert.deepEqual([1, 2, 3, 4].map(decisionOf), ['undecided', 'undecided', 'reject', 'undecided']);
    assert.equal(state(3).reason, 'Poor Photograph');
    assert.equal(getVerdict(db, c(1), c(2)), null);

    undo(db);
    assert.equal(decisionOf(3), 'undecided');
    assert.equal(undo(db), null, 'nothing left to undo');
  });

  test('redo (undo of an undo) restores the original, and is itself undoable', () => {
    const db = sandbox.db;
    chooseKeeper(db, [c(1), c(2)], c(1));
    undo(db);
    assert.deepEqual(undoAvailability(db), { canUndo: false, canRedo: true });
    redo(db);
    assert.deepEqual([1, 2].map(decisionOf), ['keep', 'duplicate of 1']);
    undo(db);
    assert.deepEqual([1, 2].map(decisionOf), ['undecided', 'undecided']);
    redo(db);
    assert.deepEqual([1, 2].map(decisionOf), ['keep', 'duplicate of 1']);
    const kinds = allRows<{ kind: string }>(db, 'SELECT kind FROM decision_actions ORDER BY seq').map((r) => r.kind);
    assert.deepEqual(kinds, ['do', 'undo', 'redo', 'undo', 'redo'], 'history is never deleted');
  });

  test('a new action clears redo; undo walks back through several actions in order', () => {
    const db = sandbox.db;
    setDecision(db, { captureId: c(1), decision: 'keep' });
    setDecision(db, { captureId: c(1), decision: 'reject' });
    setDecision(db, { captureId: c(1), decision: 'needs-review' });
    undo(db);
    assert.equal(decisionOf(1), 'reject');
    setDecision(db, { captureId: c(2), decision: 'keep' });
    assert.equal(undoAvailability(db).canRedo, false);
    undo(db);
    undo(db);
    assert.equal(decisionOf(1), 'keep');
    assert.equal(decisionOf(2), 'undecided');
  });

  test('duplicate chains collapse to the final keeper', () => {
    const db = sandbox.db;
    setDecision(db, { captureId: c(1), decision: 'duplicate', duplicateOf: c(2) });
    setDecision(db, { captureId: c(5), decision: 'duplicate', duplicateOf: c(1) });
    assert.equal(decisionOf(5), 'duplicate of 2', 'pointing at a duplicate follows it to its keeper');
    setDecision(db, { captureId: c(2), decision: 'duplicate', duplicateOf: c(3) });
    assert.deepEqual([1, 2, 5].map(decisionOf), ['duplicate of 3', 'duplicate of 3', 'duplicate of 3'], "a keeper's duplicates follow it");
    assert.deepEqual(integrityProblems(db), []);
    undo(db);
    assert.deepEqual([1, 2, 5].map(decisionOf), ['duplicate of 2', 'undecided', 'duplicate of 2']);
  });

  test('a capture cannot be a duplicate of itself, of a rejected capture, or of a path', () => {
    const db = sandbox.db;
    assert.throws(() => setDecision(db, { captureId: c(1), decision: 'duplicate', duplicateOf: c(1) }), DecisionError);
    setDecision(db, { captureId: c(2), decision: 'duplicate', duplicateOf: c(1) });
    assert.throws(() => setDecision(db, { captureId: c(1), decision: 'duplicate', duplicateOf: c(2) }), DecisionError, 'loop through 2');
    setDecision(db, { captureId: c(3), decision: 'reject' });
    assert.throws(() => setDecision(db, { captureId: c(4), decision: 'duplicate', duplicateOf: c(3) }), DecisionError);
    assert.throws(() => setDecision(db, { captureId: c(4), decision: 'duplicate' }), DecisionError);
    for (const bad of ['../../T001/DSC00001.JPG', '/etc/passwd', 'T001/DSC00001', `${c(1)}/..`, '']) {
      assert.throws(() => setDecision(db, { captureId: bad, decision: 'keep' }), DecisionError, bad);
      assert.throws(() => setDecision(db, { captureId: c(4), decision: 'duplicate', duplicateOf: bad }), DecisionError, bad);
    }
    assert.equal(decisionOf(4), 'undecided');
    assert.deepEqual(integrityProblems(db), []);
  });

  test('rejecting a keeper is guarded: its duplicates move or go to Needs Review', () => {
    const db = sandbox.db;
    chooseKeeper(db, [c(1), c(2), c(3)], c(1));
    assert.throws(() => setDecision(db, { captureId: c(1), decision: 'reject' }), (e: unknown) => e instanceof KeeperHasDependentsError && e.dependents.length === 2);
    assert.equal(decisionOf(1), 'keep', 'nothing changed');
    assert.throws(() => setDecision(db, { captureId: c(1), decision: 'undecided' }), KeeperHasDependentsError);

    // Promote one of the duplicates: the other follows it.
    setDecision(db, { captureId: c(1), decision: 'reject' }, { dependents: { moveTo: c(3) } });
    assert.deepEqual([1, 2, 3].map(decisionOf), ['reject', 'duplicate of 3', 'keep']);
    undo(db);
    assert.deepEqual([1, 2, 3].map(decisionOf), ['keep', 'duplicate of 1', 'duplicate of 1']);

    setDecision(db, { captureId: c(1), decision: 'reject' }, { dependents: 'needs-review' });
    assert.deepEqual([1, 2, 3].map(decisionOf), ['reject', 'needs-review', 'needs-review']);
    assert.deepEqual(integrityProblems(db), []);
  });

  test('changing the keeper of a group swaps in one action', () => {
    const db = sandbox.db;
    chooseKeeper(db, [c(1), c(2), c(3)], c(1));
    chooseKeeper(db, [c(1), c(2), c(3)], c(2));
    assert.deepEqual([1, 2, 3].map(decisionOf), ['duplicate of 2', 'keep', 'duplicate of 2']);
    undo(db);
    assert.deepEqual([1, 2, 3].map(decisionOf), ['keep', 'duplicate of 1', 'duplicate of 1']);
  });

  test('"not the same slide" splits a pair, is undoable, and survives re-running detection', async () => {
    const db = sandbox.db;
    chooseKeeper(db, [c(1), c(2)], c(1));
    markNotSameSlide(db, c(2), c(1));
    assert.equal(decisionOf(2), 'undecided');
    assert.equal(decisionOf(1), 'keep');
    assert.equal(getVerdict(db, c(1), c(2)), 'not-same-slide');
    undo(db);
    assert.equal(decisionOf(2), 'duplicate of 1');
    assert.equal(getVerdict(db, c(1), c(2)), 'same-slide');
    redo(db);

    setDecision(db, { captureId: c(6), decision: 'reject' });
    await runNeighbors(db, { sourceRoot: sandbox.root, force: true });
    assert.equal(getVerdict(db, c(1), c(2)), 'not-same-slide');
    assert.equal(decisionOf(6), 'reject');
  });

  test('several captures in one action are undone together', () => {
    const db = sandbox.db;
    setDecisions(db, [1, 2, 3].map((n) => ({ captureId: c(n), decision: 'keep' as const })), { label: 'bulk accept' });
    assert.equal(allRows(db, 'SELECT * FROM decision_actions').length, 1);
    undo(db);
    assert.deepEqual([1, 2, 3].map(decisionOf), ['undecided', 'undecided', 'undecided']);
    assert.equal(setDecisions(db, []), null, 'an empty change writes nothing');
    setDecision(db, { captureId: c(1), decision: 'keep' });
    assert.equal(setDecision(db, { captureId: c(1), decision: 'keep' }), null, 'no change, no event');
  });

  test('a failed action writes nothing', () => {
    const db = sandbox.db;
    const before = allRows(db, 'SELECT * FROM decision_events').length;
    assert.throws(() =>
      setDecisions(db, [
        { captureId: c(1), decision: 'keep' },
        { captureId: c(2), decision: 'duplicate', duplicateOf: c(2) }
      ])
    );
    assert.equal(allRows(db, 'SELECT * FROM decision_events').length, before);
    assert.equal(decisionOf(1), 'undecided');
  });

  test('resume returns to the saved place of the most recent session', () => {
    const db = sandbox.db;
    assert.equal(resumePlace(db), null);
    const first = startSession(db);
    savePlace(db, first, { view: 'grid', captureId: c(3), filters: { batch: 'T001', undecided: true } });
    const second = startSession(db);
    savePlace(db, second, { view: 'duplicates', captureId: c(5) });
    const place = resumePlace(db)!;
    assert.equal(place.session_id, second);
    assert.equal(place.last_view, 'duplicates');
    assert.equal(place.last_capture_id, c(5));
    savePlace(db, first, { view: 'loupe', captureId: c(4), filters: { batch: 'T001' } });
    assert.deepEqual(resumePlace(db)!.filters, { batch: 'T001' });
    assert.throws(() => savePlace(db, first, { captureId: '../x' }), DecisionError);
  });

  test('export lists every capture, undecided included, with files and hashes', () => {
    const db = sandbox.db;
    chooseKeeper(db, [c(1), c(2)], c(1));
    setDecision(db, { captureId: c(3), decision: 'reject', reason: 'Other', note: 'blank, frame "x", y' });
    const reportsDir = path.join(path.dirname(sandbox.root), 'out');
    const result = exportDecisions(db, reportsDir);
    assert.deepEqual(result.counts, { keep: 1, reject: 1, duplicate: 1, 'needs-review': 0, undecided: 5 });
    assert.deepEqual(result.problems, []);
    const json = JSON.parse(fs.readFileSync(result.json, 'utf8'));
    assert.equal(json.captures.length, 8);
    const second = json.captures.find((x: { stem: string }) => x.stem === stem(2));
    assert.equal(second.decision, 'duplicate');
    assert.equal(second.duplicate_of_name, `T001/${stem(1)}`);
    assert.match(second.jpeg_sha256, /^[0-9a-f]{64}$/);
    assert.equal(second.raw_path, `T001/${stem(2)}.ARW`);
    const csv = fs.readFileSync(result.csv, 'utf8').trim().split('\n');
    assert.equal(csv.length, 9);
    assert.ok(csv.some((line) => line.includes('"blank, frame ""x"", y"')));
  });

  test('decisions, undo and export never touch the source tree', () => {
    const db = sandbox.db;
    const before = sourceSnapshot(sandbox.root);
    chooseKeeper(db, [c(1), c(2), c(3)], c(2));
    markNotSameSlide(db, c(4), c(5));
    setDecision(db, { captureId: c(6), decision: 'reject' });
    undo(db);
    redo(db);
    exportDecisions(db, path.join(path.dirname(sandbox.root), 'out'));
    assert.deepEqual(sourceSnapshot(sandbox.root), before);
  });
});
