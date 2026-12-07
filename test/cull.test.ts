import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import sharp from 'sharp';
import { setDecisions } from '../src/decisions/decisions.js';
import { applyCull, applyOrientation, CullError, cullCounts, cullItems, cullUndoAvailability, getCullState, loadCullPlace, planCull, redoCull, saveCullPlace, undoCull, type CullState } from '../src/cull/cull.js';
import { writeCullReport } from '../src/cull/report.js';
import { startCullServer, TILE_EDGE } from '../src/cull/server.js';
import { undoAvailability } from '../src/decisions/decisions.js';
import { mapPoint, ORIENTATION_CODES, orientationOps, relativeOrientation } from '../src/process/orientation.js';
import { getSettings } from '../src/process/settings.js';
import { createSandbox, stem, writePair, type Sandbox } from './helpers.js';

const st = (status: CullState['status'], tone = false, cleanup = false): CullState => ({ captureId: 'x', status, tone, cleanup });

describe('culling: states', () => {
  test('keep, discard and not reviewed clear the reasons', () => {
    for (const op of ['keep', 'discard', 'unreviewed'] as const) {
      assert.deepEqual(planCull([st('pending', true, true)], op), [{ captureId: 'x', status: op, tone: false, cleanup: false }]);
    }
  });

  test('tone and cleanup switch their reason; both can apply; none left goes back to not reviewed', () => {
    const [a] = planCull([st('unreviewed')], 'tone');
    assert.deepEqual(a, { captureId: 'x', status: 'pending', tone: true, cleanup: false });
    const [b] = planCull([a!], 'cleanup');
    assert.deepEqual(b, { captureId: 'x', status: 'pending', tone: true, cleanup: true });
    const [c] = planCull([b!], 'tone');
    assert.deepEqual(c, { captureId: 'x', status: 'pending', tone: false, cleanup: true });
    const [d] = planCull([c!], 'cleanup');
    assert.deepEqual(d, { captureId: 'x', status: 'unreviewed', tone: false, cleanup: false });
    // From Keep, T makes it pending for tone only.
    assert.deepEqual(planCull([st('keep')], 'tone')[0], { captureId: 'x', status: 'pending', tone: true, cleanup: false });
  });

  test('a reason switches the same way for every selected slide', () => {
    const mixed = [{ ...st('pending', true), captureId: 'a' }, { ...st('unreviewed'), captureId: 'b' }];
    assert.deepEqual(planCull(mixed, 'tone').map((s) => s.tone), [true, true]);
    const all = [{ ...st('pending', true), captureId: 'a' }, { ...st('pending', true, true), captureId: 'b' }];
    assert.deepEqual(planCull(all, 'tone').map((s) => [s.status, s.tone, s.cleanup]), [['unreviewed', false, false], ['pending', false, true]]);
  });

  test('relative orientation: the rendered image turned by it is the image in the new orientation', () => {
    const [w, h] = [5, 3];
    for (const from of ORIENTATION_CODES)
      for (const to of ORIENTATION_CODES) {
        const d = relativeOrientation(from, to);
        const [fw, fh] = orientationOps(from).rotate % 180 ? [h, w] : [w, h];
        for (const [x, y] of [[0, 0], [4, 0], [1, 2], [3, 1]] as const) {
          const a = mapPoint(from, x, y, w, h);
          assert.deepEqual(mapPoint(d, a.x, a.y, fw, fh), mapPoint(to, x, y, w, h), `${from} → ${to}`);
        }
      }
    assert.equal(relativeOrientation(3, 3), 1);
  });

  test('counts', () => {
    const c = cullCounts([st('keep'), st('discard'), st('pending', true), st('pending', true, true), st('unreviewed')]);
    assert.deepEqual(c, { total: 5, reviewed: 4, unreviewed: 1, keep: 1, discard: 1, pending: 2, tone: 2, cleanup: 1, both: 1 });
  });
});

describe('culling: stored decisions, undo and the screen', () => {
  let sandbox: Sandbox;
  let ids: string[];
  let processed: string;

  beforeEach(async () => {
    sandbox = createSandbox();
    for (let i = 1; i <= 4; i++) await writePair(path.join(sandbox.root, 'T001'), stem(i));
    await sandbox.scan();
    ids = sandbox.captures().map((c) => c.capture_id);
    // Three kept, one rejected; outputs for all four (only kept ones are culled).
    setDecisions(sandbox.db, ids.map((captureId, i) => ({ captureId, decision: i === 3 ? ('reject' as const) : ('keep' as const) })));
    processed = path.join(path.dirname(sandbox.root), 'processed');
    for (const [i, id] of ids.entries()) {
      const rel = path.join('T001', `${stem(i + 1)}.jpg`);
      fs.mkdirSync(path.join(processed, 'T001'), { recursive: true });
      await sharp({ create: { width: 1200, height: 800, channels: 3, background: { r: 40 * i, g: 90, b: 140 } } }).jpeg().toFile(path.join(processed, rel));
      sandbox.db
        .prepare(
          `INSERT INTO processed_outputs (capture_id, settings_hash, settings_json, source, source_sha256, output_path, output_sha256, bytes, width, height, processor_version, rendered_at)
           VALUES (?, 'h', '{}', 'camera-jpeg', 's', ?, ?, 1, 1200, 800, 1, 'now')`
        )
        .run(id, rel, `${String(i).repeat(64)}`.slice(0, 64));
    }
  });
  afterEach(() => sandbox.cleanup());

  test('only kept, processed slides are culled; changes are logged, undoable, and separate from Phase 2 undo', () => {
    assert.equal(cullItems(sandbox.db).length, 3);
    assert.throws(() => applyCull(sandbox.db, [ids[3]!], 'keep'), CullError);
    const phase2Undo = undoAvailability(sandbox.db);

    applyCull(sandbox.db, [ids[0]!], 'keep');
    applyCull(sandbox.db, [ids[1]!, ids[2]!], 'tone');
    applyCull(sandbox.db, [ids[2]!], 'cleanup');
    assert.deepEqual(
      cullItems(sandbox.db).map((x) => [x.status, x.tone, x.cleanup]),
      [['keep', false, false], ['pending', true, false], ['pending', true, true]]
    );
    assert.equal(applyCull(sandbox.db, [ids[0]!], 'keep'), null, 'no change, no action');

    undoCull(sandbox.db);
    assert.deepEqual(getCullState(sandbox.db, ids[2]!), { captureId: ids[2], status: 'pending', tone: true, cleanup: false });
    undoCull(sandbox.db); // the two-slide action, in one step
    assert.equal(getCullState(sandbox.db, ids[1]!).status, 'unreviewed');
    assert.equal(getCullState(sandbox.db, ids[2]!).status, 'unreviewed');
    redoCull(sandbox.db);
    assert.equal(getCullState(sandbox.db, ids[1]!).status, 'pending');
    assert.deepEqual(cullUndoAvailability(sandbox.db), { canUndo: true, canRedo: true });
    // Back to not reviewed removes the current row but keeps the history.
    applyCull(sandbox.db, [ids[0]!], 'unreviewed');
    assert.equal(sandbox.db.prepare('SELECT COUNT(*) AS n FROM cull_state WHERE capture_id = ?').get(ids[0]!)!.n, 0);
    assert.ok((sandbox.db.prepare('SELECT COUNT(*) AS n FROM cull_events WHERE capture_id = ?').get(ids[0]!)!.n as number) >= 2);
    assert.deepEqual(undoAvailability(sandbox.db), phase2Undo);

    saveCullPlace(sandbox.db, { view: 'loupe', captureId: ids[1]!, filters: { show: 'pending' } });
    assert.deepEqual(loadCullPlace(sandbox.db), { view: 'loupe', captureId: ids[1], filters: { show: 'pending' } });

    const r = writeCullReport(sandbox.db, path.join(path.dirname(sandbox.root), 'reports'));
    assert.match(r.summary, /Pending 2 \(tone 2, cleanup 0/);
    assert.match(fs.readFileSync(path.join(r.dir, 'cull.csv'), 'utf8'), /pending: tone/);
  });

  test('orientation: R / M change the setting, undo with the cull log, and mark the slide for rendering again', () => {
    applyCull(sandbox.db, [ids[0]!], 'keep');
    const r = applyOrientation(sandbox.db, [ids[0]!], 'cw')!;
    assert.deepEqual(r.oriented.find((o) => o.captureId === ids[0]), { captureId: ids[0], orientation: 6 });
    const item = () => cullItems(sandbox.db).find((x) => x.captureId === ids[0])!;
    assert.deepEqual([item().orientation, item().renderedOrientation], [6, 1]);
    assert.deepEqual(
      { o: getSettings(sandbox.db, ids[0]!).orientation, c: getSettings(sandbox.db, ids[0]!).orientationConfirmed },
      { o: 6, c: true }
    );
    // Other slides in the batch had no setting: pinned where they were rendered, not labels.
    assert.deepEqual([getSettings(sandbox.db, ids[1]!).orientation, getSettings(sandbox.db, ids[1]!).orientationConfirmed], [1, false]);
    assert.equal(cullItems(sandbox.db).filter((x) => x.orientation !== x.renderedOrientation).length, 1);

    applyOrientation(sandbox.db, [ids[0]!], 'mirror');
    assert.equal(item().orientation, 5, 'mirror what is shown after a clockwise turn');
    applyOrientation(sandbox.db, [ids[0]!, ids[1]!], 'half');
    assert.deepEqual([item().orientation, getSettings(sandbox.db, ids[1]!).orientation], [7, 3]);
    assert.throws(() => applyOrientation(sandbox.db, [ids[3]!], 'cw'), CullError);

    undoCull(sandbox.db); // the two-slide half turn
    assert.deepEqual([item().orientation, getSettings(sandbox.db, ids[1]!).orientation], [5, 1]);
    undoCull(sandbox.db);
    undoCull(sandbox.db); // the first turn, with the pins
    assert.equal(item().orientation, 1);
    assert.equal(getSettings(sandbox.db, ids[0]!).orientation, null);
    assert.equal(getSettings(sandbox.db, ids[1]!).orientation, null);
    assert.equal(item().status, 'keep', 'the earlier mark is untouched');
    redoCull(sandbox.db);
    assert.equal(item().orientation, 6);
    assert.equal(getCullState(sandbox.db, ids[0]!).status, 'keep');
    undoCull(sandbox.db);
    undoCull(sandbox.db); // the keep
    assert.equal(item().status, 'unreviewed');

    applyOrientation(sandbox.db, [ids[2]!], 'ccw');
    const rep = writeCullReport(sandbox.db, path.join(path.dirname(sandbox.root), 'reports'));
    assert.match(rep.summary, /Orientation changed on 1/);
    assert.match(fs.readFileSync(path.join(rep.dir, 'cull.csv'), 'utf8'), /turned 270°,yes/);
  });

  test('the server lists slides, marks them, serves thumbnails, and refuses other sites', async () => {
    const server = await startCullServer({
      db: sandbox.db,
      cacheDir: path.join(path.dirname(sandbox.root), 'cache'),
      sourceRoot: sandbox.root,
      processedDir: processed,
      clientJs: '',
      prewarm: false
    });
    try {
      const base = server.url.replace(/\/cull$/, '');
      const state = (await (await fetch(`${base}/api/cull/state`)).json()) as { items: Array<{ captureId: string; outputSha: string }>; counts: { total: number } };
      assert.equal(state.counts.total, 3);
      const post = (p: string, body: unknown, headers: Record<string, string> = {}) =>
        fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
      const r = (await (await post('/api/cull/set', { captureIds: [ids[0]], op: 'discard' })).json()) as { changed: Array<{ status: string }>; counts: { discard: number } };
      assert.equal(r.changed[0]!.status, 'discard');
      assert.equal(r.counts.discard, 1);
      assert.equal((await post('/api/cull/set', { captureIds: [ids[3]], op: 'keep' })).status, 400, 'rejected in Phase 2: not culled');
      assert.equal((await post('/api/cull/set', { captureIds: [ids[0]], op: 'delete' })).status, 400);
      assert.equal((await post('/api/cull/set', { captureIds: [ids[0]], op: 'keep' }, { Origin: 'http://evil.example' })).status, 403);
      assert.equal((await post('/api/cull/undo', {})).status, 200);
      assert.equal(getCullState(sandbox.db, ids[0]!).status, 'unreviewed');

      const first = state.items[0]!;
      const tile = await fetch(`${base}/cull/img/${first.captureId}/tile?v=${first.outputSha}`);
      assert.equal(tile.status, 200);
      assert.match(tile.headers.get('cache-control') ?? '', /immutable/);
      const meta = await sharp(Buffer.from(await tile.arrayBuffer())).metadata();
      assert.equal(Math.max(meta.width!, meta.height!), Math.min(TILE_EDGE, 1200));
      assert.equal((await fetch(`${base}/cull/img/${ids[3]}/tile`)).status, 404, 'not a culled slide');

      // A turned slide: its copies are turned until it is rendered again.
      const o = (await (await post('/api/cull/orient', { captureIds: [first.captureId], op: 'cw' })).json()) as { oriented: Array<{ captureId: string; orientation: number }> };
      assert.equal(o.oriented.find((x) => x.captureId === first.captureId)!.orientation, 6);
      assert.equal((await post('/api/cull/orient', { captureIds: [first.captureId], op: 'flip' })).status, 400);
      for (const kind of ['tile', 'full'] as const) {
        const turned = await sharp(Buffer.from(await (await fetch(`${base}/cull/img/${first.captureId}/${kind}?v=${first.outputSha}&d=6`)).arrayBuffer())).metadata();
        assert.ok(turned.height! > turned.width!, `${kind} turned a quarter`);
      }
      assert.equal((await post('/api/cull/undo', {})).status, 200);
      assert.equal(getSettings(sandbox.db, first.captureId).orientation, null);
      assert.equal((await fetch(`${base}/cull/img/..%2F..%2Fetc/full`)).status, 404);
    } finally {
      await server.close();
    }
  });
});
