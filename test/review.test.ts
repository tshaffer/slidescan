import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import sharp from 'sharp';
import { getDecision, separateFromGroup, chooseKeeper, keepBoth, setDecision, undo } from '../src/decisions/decisions.js';
import { classifyFar, FAR_DETECTOR_VERSION, findFarCandidates } from '../src/duplicates/collection.js';
import { DETECTOR_VERSION } from '../src/duplicates/neighbors.js';
import { runFeatures } from '../src/features/run.js';
import { loadJamGroups, loadRescanGroups, runGroups, suggestKeeper, type GroupMember } from '../src/review/groups.js';
import { buildClient, startReviewServer, type ReviewServer } from '../src/review/server.js';
import { createSandbox, stem, writeFakeArw, writePair, type Sandbox } from './helpers.js';

let sandbox: Sandbox;
let c: (n: number) => string;

function addPair(a: number, b: number, cls: string, extra: { film?: number; dx?: number; dy?: number } = {}) {
  sandbox.db
    .prepare(
      `INSERT INTO pair_scores (capture_a, capture_b, detector_version, sequence_gap, jpeg_sha256_a, jpeg_sha256_b, feature_version,
         orientation, hash_distance, rotation, dx, dy, peak, ncc, detail, overlap, film, class, computed_at)
       VALUES (?, ?, ?, ?, 'x', 'y', 6, 'r0', 4, 0, ?, ?, 0.9, 0.9, 0.5, 0.9, ?, ?, '2026-12-05')`
    )
    .run(c(a), c(b), DETECTOR_VERSION, b - a, extra.dx ?? 0, extra.dy ?? 0, extra.film ?? 0.7, cls);
}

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

async function setup(count = 8) {
  sandbox = createSandbox();
  for (let i = 1; i <= count; i++) await writePair(path.join(sandbox.root, 'T001'), stem(i));
  await sandbox.scan();
  const ids = new Map(sandbox.captures().map((x) => [x.sequence_number, x.capture_id]));
  c = (n) => ids.get(n)!;
}

const stems = (ids: string[]) => ids.map((id) => sandbox.captures().find((x) => x.capture_id === id)!.sequence_number);

describe('jam groups', () => {
  beforeEach(() => setup());
  afterEach(() => sandbox.cleanup());

  test('groups join repeat and possible pairs; similar pairs and pairs labeled different do not', () => {
    addPair(1, 2, 'repeat');
    addPair(2, 3, 'possible', { film: 0.3 });
    addPair(3, 4, 'similar', { film: 0.05 });
    addPair(5, 6, 'repeat');
    addPair(6, 7, 'possible');
    sandbox.db.prepare(`INSERT INTO calibration_labels (capture_a, capture_b, label, source, labeled_at) VALUES (?, ?, 'different', 'user', 'now')`).run(c(6), c(7));
    const groups = loadJamGroups(sandbox.db);
    assert.deepEqual(groups.map((g) => stems(g.members.map((m) => m.captureId))), [[1, 2, 3], [5, 6]]);
    assert.equal(groups[0]!.resolved, false);
  });

  test('"not the same slide" removes a capture from its group; the rest stay together', () => {
    addPair(1, 2, 'repeat');
    addPair(1, 3, 'repeat');
    addPair(2, 3, 'repeat');
    addPair(3, 4, 'repeat');
    separateFromGroup(sandbox.db, c(4), [c(1), c(2), c(3)]);
    assert.deepEqual(loadJamGroups(sandbox.db).map((g) => stems(g.members.map((m) => m.captureId))), [[1, 2, 3]]);
  });

  test('a group is resolved once every member has a decision; offsets chain from the first member', () => {
    addPair(1, 2, 'repeat', { dx: 0.01, dy: -0.02 });
    addPair(2, 3, 'repeat', { dx: 0.03, dy: 0 });
    chooseKeeper(sandbox.db, [c(1), c(2)], c(1));
    let [g] = loadJamGroups(sandbox.db);
    assert.equal(g!.resolved, false);
    assert.deepEqual(g!.members.map((m) => m.decision), ['keep', 'duplicate', 'undecided']);
    const align = g!.members[2]!.align!;
    assert.ok(Math.abs(align.dx - 0.04) < 1e-9 && Math.abs(align.dy - -0.02) < 1e-9, JSON.stringify(align));
    chooseKeeper(sandbox.db, g!.members.map((m) => m.captureId), c(1));
    [g] = loadJamGroups(sandbox.db);
    assert.equal(g!.resolved, true);
  });

  test('the suggested keeper favors a complete slide over a sharper one that touches the frame', () => {
    const member = (id: string, sharpness: number, touches: string[] = [], status = 'ok'): GroupMember =>
      ({ captureId: id, sequence: Number(id.slice(1)), sharpness, touchesFrame: touches, areaStatus: status, clippedShadows: 0, clippedHighlights: 0 }) as GroupMember;
    assert.equal(suggestKeeper([member('a1', 900, ['left']), member('a2', 500), member('a3', 400)]).keeper, 'a2');
    assert.equal(suggestKeeper([member('a1', 300), member('a2', 500)]).keeper, 'a2');
    assert.equal(suggestKeeper([member('a1', 900, [], 'low-confidence'), member('a2', 100)]).keeper, 'a2');
    assert.equal(suggestKeeper([member('a1', 500), member('a2', 500)]).keeper, 'a1', 'ties go to the earlier capture');
  });
});

// ---- Server ----

function request(server: ReviewServer, pathname: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; body: string; type: string }> {
  const url = new URL(pathname, server.url);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: url.port, path: url.pathname, method: init.method ?? 'GET', headers: { Host: url.host, ...(init.headers ?? {}) } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('latin1'), type: String(res.headers['content-type'] ?? '') }));
      }
    );
    req.on('error', reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

const post = (server: ReviewServer, pathname: string, body: unknown, headers: Record<string, string> = {}) =>
  request(server, pathname, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

/** A capture with a slide on a black surround, big enough for slide-area detection. */
async function writeSlideCapture(folder: string, name: string, seed: number) {
  fs.mkdirSync(folder, { recursive: true });
  const sw = 900;
  const sh = 600;
  const pixels = Buffer.alloc(sw * sh * 3);
  for (let y = 0; y < sh; y++)
    for (let x = 0; x < sw; x++) {
      const v = 90 + 70 * Math.sin((x + seed * 31) / 37) * Math.cos((y + seed * 17) / 23);
      pixels.set([v, v * 0.9, v * 0.7], (y * sw + x) * 3);
    }
  const slide = await sharp(pixels, { raw: { width: sw, height: sh, channels: 3 } }).png().toBuffer();
  await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#000' } })
    .composite([{ input: slide, left: 150, top: 100 }])
    .jpeg({ quality: 92 })
    .toFile(path.join(folder, `${name}.JPG`));
  writeFakeArw(path.join(folder, `${name}.ARW`));
}

describe('review server', () => {
  let server: ReviewServer;
  let cacheDir: string;
  let clientJs: string;

  before(async () => {
    clientJs = await buildClient();
  });

  beforeEach(async () => {
    sandbox = createSandbox();
    for (let i = 1; i <= 4; i++) await writeSlideCapture(path.join(sandbox.root, 'T001'), stem(i), i);
    await sandbox.scan();
    const ids = new Map(sandbox.captures().map((x) => [x.sequence_number, x.capture_id]));
    c = (n) => ids.get(n)!;
    cacheDir = path.join(path.dirname(sandbox.root), 'out', 'cache');
    await runFeatures(sandbox.db, { sourceRoot: sandbox.root, cacheDir });
    addPair(1, 2, 'repeat');
    addPair(2, 3, 'repeat');
    server = await startReviewServer({ db: sandbox.db, cacheDir, sourceRoot: sandbox.root, clientJs });
  });

  afterEach(async () => {
    await server.close();
    sandbox.cleanup();
  });

  after(() => undefined);

  test('the client bundle builds and the page loads', async () => {
    assert.ok(clientJs.includes('Duplicates'));
    const page = await request(server, '/');
    assert.equal(page.status, 200);
    assert.match(page.body, /app\.js/);
    assert.equal((await request(server, '/app.js')).status, 200);
    assert.equal((await request(server, '/app.css')).status, 200);
  });

  test('state lists the jam groups; choosing a keeper and undo work through the API', async () => {
    const state = JSON.parse((await request(server, '/api/state')).body);
    assert.equal(state.groups.length, 1);
    assert.equal(state.groups[0].members.length, 3);
    assert.equal(state.progress.total, 4);

    const chosen = JSON.parse((await post(server, '/api/keeper', { members: [c(1), c(2), c(3)], keeperId: c(2) })).body);
    assert.equal(chosen.groups[0].resolved, true);
    assert.equal(getDecision(sandbox.db, c(1)).duplicate_of, c(2));
    assert.equal(chosen.progress.decided, 3);

    const undone = JSON.parse((await post(server, '/api/undo', {})).body);
    assert.equal(undone.kind, 'undo');
    assert.equal(getDecision(sandbox.db, c(1)).decision, 'undecided');
    assert.equal(undone.undo.canRedo, true);
  });

  test('rejecting a keeper with duplicates asks first (409), then accepts a choice', async () => {
    await post(server, '/api/keeper', { members: [c(1), c(2), c(3)], keeperId: c(1) });
    const refused = await post(server, '/api/decide', { captureId: c(1), decision: 'reject' });
    assert.equal(refused.status, 409);
    assert.equal(JSON.parse(refused.body).dependents.length, 2);
    const accepted = await post(server, '/api/decide', { captureId: c(1), decision: 'reject', dependents: 'needs-review' });
    assert.equal(accepted.status, 200);
    assert.equal(getDecision(sandbox.db, c(2)).decision, 'needs-review');
  });

  test('separate, place and resume', async () => {
    const reply = JSON.parse((await post(server, '/api/separate', { captureId: c(3), others: [c(1), c(2)] })).body);
    assert.equal(reply.groups[0].members.length, 2);
    await post(server, '/api/place', { view: 'duplicates', captureId: c(2) });
    const state = JSON.parse((await request(server, '/api/state')).body);
    assert.equal(state.resume.last_capture_id, c(2));
  });

  test('review images are made from the original at full resolution, deskewed and cached outside the source', async () => {
    const before = sourceSnapshot(sandbox.root);
    const res = await request(server, `/image/review/${c(1)}`);
    assert.equal(res.status, 200);
    assert.equal(res.type, 'image/jpeg');
    const meta = await sharp(Buffer.from(res.body, 'latin1')).metadata();
    assert.ok(Math.abs(meta.width! - 900 * 0.94) < 30 && Math.abs(meta.height! - 600 * 0.94) < 30, `${meta.width}x${meta.height}`);
    const cached = fs.readdirSync(path.join(cacheDir, 'review'), { recursive: true }).filter((f) => String(f).endsWith('.jpg'));
    assert.equal(cached.length, 1);
    assert.equal((await request(server, `/image/crop/${c(1)}`)).status, 200);
    assert.deepEqual(sourceSnapshot(sandbox.root), before);
  });

  test('refuses other hosts, other origins, non-JSON bodies and path-like ids', async () => {
    assert.equal((await request(server, '/api/state', { headers: { Host: 'evil.example:80' } })).status, 403);
    assert.equal((await post(server, '/api/undo', {}, { Origin: 'http://evil.example' })).status, 403);
    assert.equal((await request(server, '/api/undo', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
    for (const bad of ['..%2F..%2Fetc%2Fpasswd', encodeURIComponent('/etc/passwd'), 'T001%2FDSC00001.JPG', 'cap_nope']) {
      assert.equal((await request(server, `/image/review/${bad}`)).status, 404, bad);
      assert.equal((await request(server, `/image/crop/${bad}`)).status, 404, bad);
    }
    assert.equal((await request(server, '/image/review/../../etc/passwd')).status, 404);
    const decide = await post(server, '/api/decide', { captureId: '../../T001/DSC00001.JPG', decision: 'reject' });
    assert.equal(decide.status, 400);
    const dup = await post(server, '/api/decide', { captureId: c(1), decision: 'duplicate', duplicateOf: '/etc/passwd' });
    assert.equal(dup.status, 400);
    assert.equal(getDecision(sandbox.db, c(1)).decision, 'undecided');
  });

  test('the capture list has every capture with its decision, jam group and flags', async () => {
    await post(server, '/api/decide', { captureId: c(4), decision: 'reject', reason: 'Poor Photograph' });
    const { captures } = JSON.parse((await request(server, '/api/captures')).body);
    assert.equal(captures.length, 4);
    assert.deepEqual(captures.map((x: { stem: string }) => x.stem), [1, 2, 3, 4].map(stem));
    const byStem = (n: number) => captures.find((x: { stem: string }) => x.stem === stem(n));
    assert.equal(byStem(1).jamGroup, c(1));
    assert.equal(byStem(3).jamGroup, c(1));
    assert.equal(byStem(4).jamGroup, null);
    assert.equal(byStem(4).decision, 'reject');
    assert.equal(byStem(4).reason, 'Poor Photograph');
    assert.ok(Array.isArray(byStem(1).flags));
  });

  test('bulk keep is one action: one undo restores every capture; already-decided captures can be left out', async () => {
    await post(server, '/api/decide', { captureId: c(4), decision: 'reject' });
    const undecided = [c(1), c(2), c(3)];
    const reply = JSON.parse((await post(server, '/api/decide-many', { captureIds: undecided, decision: 'keep', label: 'keep every undecided capture in T001' })).body);
    assert.equal(reply.updates.length, 3);
    assert.ok(reply.updates.every((u: { decision: string }) => u.decision === 'keep'));
    assert.equal(getDecision(sandbox.db, c(4)).decision, 'reject');
    await post(server, '/api/undo', {});
    for (const id of undecided) assert.equal(getDecision(sandbox.db, id).decision, 'undecided');
    assert.equal(getDecision(sandbox.db, c(4)).decision, 'reject');
    assert.equal((await post(server, '/api/decide-many', { captureIds: [c(1)], decision: 'duplicate' })).status, 400, 'no bulk duplicates');
    assert.equal((await post(server, '/api/decide-many', { captureIds: ['../x'], decision: 'keep' })).status, 400);
  });

  test('the whole review flow leaves the source tree byte-identical', async () => {
    const before = sourceSnapshot(sandbox.root);
    await request(server, `/image/review/${c(2)}`);
    await post(server, '/api/keeper', { members: [c(1), c(2), c(3)], keeperId: c(2) });
    await post(server, '/api/decide', { captureId: c(4), decision: 'reject', reason: 'Poor Photograph' });
    await post(server, '/api/decide-many', { captureIds: [c(4)], decision: 'keep' });
    await request(server, '/api/captures');
    await post(server, '/api/undo', {});
    await post(server, '/api/redo', {});
    assert.deepEqual(sourceSnapshot(sandbox.root), before);
  });
});

describe('capture flags', () => {
  test('flags are advisory labels for uncertain slide areas, soft and flat captures', async () => {
    const { captureFlags } = await import('../src/review/captures.js');
    assert.deepEqual(captureFlags({ status: 'ok', touches_frame_json: '[]', sharpness: 500, contrast: 60 }), []);
    assert.deepEqual(captureFlags({ status: 'low-confidence', touches_frame_json: '["bottom"]', sharpness: 50, contrast: 10 }), [
      'slide area low-confidence',
      'slide touches frame (bottom)',
      'very soft',
      'very low contrast'
    ]);
    assert.deepEqual(captureFlags({ status: null, touches_frame_json: null, sharpness: null, contrast: null }), ['no slide features']);
  });
});

describe('rescans (collection-wide search)', () => {
  beforeEach(() => setup(12));
  afterEach(() => sandbox.cleanup());

  function addFar(a: number, b: number, cls: string, film = 0.7, peak = 0.9) {
    sandbox.db
      .prepare(
        `INSERT INTO far_pairs (capture_a, capture_b, detector_version, sequence_gap, same_batch, jpeg_sha256_a, jpeg_sha256_b, feature_version,
           orientation, hash_distance, rotation, dx, dy, peak, ncc, detail, overlap, film, class, computed_at)
         VALUES (?, ?, ?, ?, 1, 'x', 'y', 6, 'r0', 4, 0, 0, 0, ?, 0.9, 0.5, 0.9, ?, ?, '2026-12-05')`
      )
      .run(c(a), c(b), FAR_DETECTOR_VERSION, b - a, peak, film, cls);
  }
  const groupStems = (groups: Array<{ members: Array<{ captureId: string }> }>) => groups.map((g) => stems(g.members.map((m) => m.captureId)));

  test('hash candidates: far-apart pairs within the threshold in any orientation, with that orientation', () => {
    const hash = (seed: number) => {
      const h = new Uint8Array(64);
      for (let o = 0; o < 8; o++) for (let k = 0; k < 8; k++) h[o * 8 + k] = (seed * 37 + o * 101 + k * 13) & 0xff;
      return h;
    };
    const a = hash(1);
    const turned = new Uint8Array(64);
    // B's 180° hash equals A as captured: B is A put back upside down.
    for (let o = 0; o < 8; o++) for (let k = 0; k < 8; k++) turned[o * 8 + k] = (k * 29 + o * 7) & 0xff;
    turned.set(a.subarray(0, 8), 2 * 8);
    const other = hash(5);
    const near = hash(1); // identical to A, but only 2 apart in sequence
    const found = findFarCandidates([1, 3, 20, 40], [a, near, turned, other], 6);
    // A and its identical copy are only 2 apart (neighbors, skipped); both match the turned one far away.
    assert.deepEqual(found.map((f) => [f.i, f.j, f.distance, f.orientation]), [
      [0, 2, 0, 'r180'],
      [1, 2, 0, 'r180']
    ]);
  });

  test('far classes follow the film check, like neighbors', () => {
    assert.equal(classifyFar({ film: 0.8, peak: 0.9 }), 'rescan');
    assert.equal(classifyFar({ film: 0.1, peak: 0.85 }), 'possible');
    assert.equal(classifyFar({ film: 0.3, peak: 0.2 }), 'possible');
    assert.equal(classifyFar({ film: 0.05, peak: 0.3 }), 'similar');
    assert.equal(classifyFar({ film: null, peak: 0.9 }), 'different');
  });

  test('a duplicate is represented by its keeper; settled pairs drop out', () => {
    // 1-2 is a jam, decided: 2 is a duplicate of 1. 2 also matches 9 far away.
    addPair(1, 2, 'repeat');
    chooseKeeper(sandbox.db, [c(1), c(2)], c(1));
    addFar(2, 9, 'rescan');
    addFar(4, 11, 'possible', 0.1);
    addFar(5, 12, 'similar', 0.05);
    assert.deepEqual(groupStems(loadRescanGroups(sandbox.db)), [[1, 9], [4, 11]]);

    // Choosing a keeper settles it; "keep both" settles the other; neither joins a jam group.
    chooseKeeper(sandbox.db, [c(1), c(9)], c(1));
    assert.equal(getDecision(sandbox.db, c(9)).duplicate_of, c(1));
    keepBoth(sandbox.db, [c(4), c(11)]);
    assert.deepEqual(loadRescanGroups(sandbox.db), []);
    assert.deepEqual(groupStems(loadJamGroups(sandbox.db)), [[1, 2]]);

    // Undo brings the pair back for a decision.
    undo(sandbox.db);
    assert.deepEqual(groupStems(loadRescanGroups(sandbox.db)), [[4, 11]]);
  });

  test('picking the far capture as keeper moves the jammed copies to it', () => {
    addPair(1, 2, 'repeat');
    chooseKeeper(sandbox.db, [c(1), c(2)], c(1));
    addFar(1, 9, 'rescan');
    chooseKeeper(sandbox.db, [c(1), c(9)], c(9));
    assert.equal(getDecision(sandbox.db, c(9)).decision, 'keep');
    assert.equal(getDecision(sandbox.db, c(1)).duplicate_of, c(9));
    assert.equal(getDecision(sandbox.db, c(2)).duplicate_of, c(9), 'the jam copy follows its keeper');
    assert.deepEqual(loadRescanGroups(sandbox.db), []);
  });

  test('run groups: pairs in a run scanned twice that match strongly and are not rejected', async () => {
    sandbox.cleanup();
    await setup(45);
    // A run: 1–12 scanned again 20 later. Plus a weak match inside the run, a rejected
    // member, a run member also matching a third capture (a triple), and a stray pair.
    for (let i = 1; i <= 12; i++) addFar(i, i + 20, i % 2 ? 'rescan' : 'possible', i % 2 ? 0.7 : 0.1);
    addFar(13, 33, 'possible', 0.1, 0.6); // weak: left for a person
    addFar(14, 34, 'rescan'); // rejected below
    addFar(15, 35, 'rescan');
    addFar(15, 45, 'possible', 0.3); // makes 15 / 35 / 45 a triple
    addFar(36, 43, 'rescan'); // not in a run
    setDecision(sandbox.db, { captureId: c(14), decision: 'reject' });
    const all = loadRescanGroups(sandbox.db);
    assert.equal(all.length, 16);
    assert.deepEqual(groupStems(runGroups(all)).sort((x, y) => x[0]! - y[0]!), Array.from({ length: 12 }, (_, k) => [k + 1, k + 21]));

    const server = await startReviewServer({ db: sandbox.db, cacheDir: path.join(path.dirname(sandbox.root), 'cache'), sourceRoot: sandbox.root, clientJs: '' });
    try {
      const state = JSON.parse((await request(server, '/api/state')).body) as { runGroupIds: string[] };
      assert.equal(state.runGroupIds.length, 12);
      assert.equal((await post(server, '/api/accept-runs', { expected: 11 })).status, 409, 'a stale count is refused');
      const reply = await post(server, '/api/accept-runs', { expected: 12 });
      assert.equal(reply.status, 200);
      for (let i = 1; i <= 12; i++) {
        const [a, b] = [getDecision(sandbox.db, c(i)), getDecision(sandbox.db, c(i + 20))];
        assert.deepEqual([a.decision, b.decision].sort(), ['duplicate', 'keep'], `pair ${i}`);
      }
      assert.equal(getDecision(sandbox.db, c(14)).decision, 'reject', 'a rejected capture is never overridden');
      assert.equal(getDecision(sandbox.db, c(13)).decision, 'undecided');
      assert.equal(getDecision(sandbox.db, c(15)).decision, 'undecided');
      assert.equal(loadRescanGroups(sandbox.db).length, 4);
      assert.equal(JSON.parse((await request(server, '/api/state')).body).runGroupIds.length, 0);

      // One undo reverses the whole bulk accept.
      await post(server, '/api/undo', {});
      assert.equal(loadRescanGroups(sandbox.db).length, 16);
      assert.equal(getDecision(sandbox.db, c(1)).decision, 'undecided');
    } finally {
      await server.close();
    }
  });
});
