import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, before, beforeEach, describe, test } from 'node:test';
import { allRows } from '../src/db.js';
import { setDecisions, setSettings } from '../src/decisions/decisions.js';
import { runFeatures } from '../src/features/run.js';
import { getSettings } from '../src/process/settings.js';
import { resolveAll } from '../src/process/renderRun.js';
import { frameEdgeLoss, frameEdgeSides } from '../src/process/crop.js';
import { writeExceptionsReport } from '../src/process/exceptionsReport.js';
import { cropRectFor, rectToQuad } from '../src/review/processView.js';
import { buildClient, startReviewServer, type ReviewServer } from '../src/review/server.js';
import { createSandbox, stem, writePair, type Sandbox } from './helpers.js';

// The fixture frame is 32 × 24 px; the window stays clear of its edges.
const quad = [
  { x: 4, y: 4 },
  { x: 28, y: 4 },
  { x: 28, y: 20 },
  { x: 4, y: 20 }
];

function request(server: ReviewServer, pathname: string, body?: unknown): Promise<{ status: number; body: string }> {
  const url = new URL(pathname, server.url);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: url.port,
        path: url.pathname + url.search,
        method: body === undefined ? 'GET' : 'POST',
        headers: { Host: url.host, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

function sourceSnapshot(root: string): string {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(`${path.relative(root, p)} ${fs.statSync(p).mtimeMs} ${createHash('sha256').update(fs.readFileSync(p)).digest('hex')}`);
    }
  };
  walk(root);
  return out.join('\n');
}

describe('process view', () => {
  let sandbox: Sandbox;
  let server: ReviewServer;
  let clientJs: string;
  let ids: string[];

  before(async () => {
    clientJs = await buildClient();
  });

  beforeEach(async () => {
    sandbox = createSandbox();
    for (let i = 1; i <= 4; i++) await writePair(path.join(sandbox.root, 'T001'), stem(i));
    await sandbox.scan();
    ids = sandbox.captures().map((c) => c.capture_id);
    setDecisions(sandbox.db, ids.map((captureId) => ({ captureId, decision: 'keep' as const })));
    const cacheDir = path.join(path.dirname(sandbox.root), 'out', 'cache');
    await runFeatures(sandbox.db, { sourceRoot: sandbox.root, cacheDir });
    sandbox.db.prepare(`UPDATE capture_features SET corners_json = ?, angle = 0, slide_width = 24, slide_height = 16`).run(JSON.stringify(quad));
    // Slides 1–3 have confident crops, slide 4 a weak one. Orientation is set by hand on all four,
    // so only the crop decides whether a slide needs review.
    const rows = allRows<{ capture_id: string; jpeg_sha256: string; feature_version: number }>(sandbox.db, 'SELECT capture_id, jpeg_sha256, feature_version FROM capture_features ORDER BY capture_id');
    for (const r of rows) {
      const cls = r.capture_id === ids[3] ? 'weak' : 'confident';
      const crop = { class: cls, quad, detected: quad, weakSides: [], extendedBy: {}, missing: { top: 0, right: 0, bottom: 0, left: 0, total: 0 }, insideFrameLoss: 0, reasons: [], inset: { top: 0, right: 0, bottom: 0, left: 0 } };
      sandbox.db
        .prepare(`INSERT INTO process_suggestions (capture_id, suggest_version, jpeg_sha256, feature_version, crop_json, computed_at) VALUES (?, 3, ?, ?, ?, 'now')`)
        .run(r.capture_id, r.jpeg_sha256, r.feature_version, JSON.stringify(crop));
    }
    setSettings(sandbox.db, ids.map((captureId) => ({ captureId, patch: { orientation: 3 } })));
    server = await startReviewServer({ db: sandbox.db, cacheDir, sourceRoot: sandbox.root, clientJs });
  });

  afterEach(async () => {
    await server.close();
    sandbox.cleanup();
  });

  test('the client bundle includes the Process view', () => {
    assert.ok(clientJs.includes('Process'));
  });

  test('a crop rectangle and its quad round-trip', () => {
    const x = resolveAll(sandbox.db, { ids: [ids[0]!] })[0]!;
    const r = cropRectFor(x, { top: 0, right: 0, bottom: 0, left: 0 });
    const back = rectToQuad(x, r);
    back.forEach((p, i) => {
      assert.ok(Math.abs(p.x - quad[i]!.x) < 0.11, `x ${p.x} vs ${quad[i]!.x}`);
      assert.ok(Math.abs(p.y - quad[i]!.y) < 0.11, `y ${p.y} vs ${quad[i]!.y}`);
    });
    // The window fills the analysis image less its 4% margin on each side.
    assert.ok(Math.abs(r.x0 - 0.04 / 1.08) < 0.001 && Math.abs(r.x1 - 1.04 / 1.08) < 0.001);
  });

  test('items report which slides need review', async () => {
    const items = JSON.parse((await request(server, `/api/process?ids=${ids.join(',')}`)).body).items as Array<{ captureId: string; needsReview: boolean; badges: { crop: boolean } }>;
    assert.equal(items.length, 4);
    const weak = items.find((it) => it.captureId === ids[3])!;
    assert.equal(weak.needsReview, true);
    assert.equal(weak.badges.crop, true);
    assert.equal(items.filter((it) => !it.needsReview).length, 3);
  });

  test('group approval skips slides that need review; undo restores them', async () => {
    const before = sourceSnapshot(sandbox.root);
    const reply = JSON.parse((await request(server, '/api/process/approve', { captureIds: ids, onlyConfident: true })).body);
    assert.equal(reply.approved, 3);
    assert.deepEqual(ids.map((id) => getSettings(sandbox.db, id).status), ['approved', 'approved', 'approved', 'unreviewed']);
    // Approving one by hand works even when it needs review.
    assert.equal(JSON.parse((await request(server, '/api/process/approve', { captureIds: [ids[3]] })).body).approved, 1);
    assert.equal(getSettings(sandbox.db, ids[3]!).status, 'approved');
    await request(server, '/api/undo', {});
    await request(server, '/api/undo', {});
    assert.deepEqual(ids.map((id) => getSettings(sandbox.db, id).status), ['unreviewed', 'unreviewed', 'unreviewed', 'unreviewed']);
    assert.equal(sourceSnapshot(sandbox.root), before);
  });

  test('approval freezes the suggested orientation', async () => {
    setSettings(sandbox.db, [{ captureId: ids[0]!, patch: { orientation: null } }]);
    const shown = resolveAll(sandbox.db, { ids: [ids[0]!] })[0]!.effective.orientation;
    await request(server, '/api/process/approve', { captureIds: [ids[0]] });
    assert.equal(getSettings(sandbox.db, ids[0]!).orientation, shown);
  });

  test('a crop is saved as a quad, validated, and can be reset', async () => {
    const small = await request(server, '/api/process/crop', { captureId: ids[0], rect: { x0: 0.2, y0: 0.2, x1: 0.22, y1: 0.8 } });
    assert.equal(small.status, 400);
    const bad = await request(server, '/api/process/crop', { captureId: ids[0], rect: { x0: 'a', y0: 0, x1: 1, y1: 1 } });
    assert.equal(bad.status, 400);
    const ok = JSON.parse((await request(server, '/api/process/crop', { captureId: ids[0], rect: { x0: 0.25, y0: 0.25, x1: 0.75, y1: 0.75 } })).body);
    assert.deepEqual(ok.settingsChanged, [ids[0]]);
    const saved = getSettings(sandbox.db, ids[0]!).crop!;
    assert.equal(saved.length, 4);
    assert.ok(Math.abs(saved[0]!.x - (16 - 0.5 * 24 * 1.08 * 0.5)) < 0.11);
    const item = JSON.parse((await request(server, `/api/process?ids=${ids[0]}`)).body).items[0];
    assert.equal(item.cropSource, 'person');
    assert.equal(item.needsReview, false);
    await request(server, '/api/process/crop', { captureId: ids[0], rect: null });
    assert.equal(getSettings(sandbox.db, ids[0]!).crop, null);
  });

  test('a window on the frame edge with weak sides is in the cut-off queue and needs review', async () => {
    const dims = sandbox.db.prepare('SELECT original_width AS w, original_height AS h FROM capture_features WHERE capture_id = ?').get(ids[1]!) as { w: number; h: number };
    const edgeQuad = [
      { x: 6, y: 0 },
      { x: 26, y: 0 },
      { x: 26, y: dims.h },
      { x: 6, y: dims.h }
    ];
    sandbox.db.prepare('UPDATE capture_features SET corners_json = ? WHERE capture_id = ?').run(JSON.stringify(edgeQuad), ids[1]!);
    const crop = { class: 'uncertain', quad: edgeQuad, detected: edgeQuad, weakSides: ['right', 'left'], extendedBy: {}, missing: { top: 0, right: 0, bottom: 0, left: 0, total: 0 }, insideFrameLoss: 0, reasons: [], inset: { top: 0, right: 0, bottom: 0, left: 0 } };
    sandbox.db.prepare('UPDATE process_suggestions SET crop_json = ? WHERE capture_id = ?').run(JSON.stringify(crop), ids[1]!);
    const item = JSON.parse((await request(server, `/api/process?ids=${ids[1]}`)).body).items[0];
    assert.equal(item.badges.cutOff, true);
    assert.equal(item.needsReview, true);
    assert.equal(item.cutOff.missing, null);
    assert.deepEqual(item.cutOff.frameEdge, ['top', 'bottom']);

    // Marked for rescan (X → exception): listed in the report with your call; nothing else changes.
    setSettings(sandbox.db, [{ captureId: ids[1]!, patch: { status: 'exception' } }]);
    const before = sourceSnapshot(sandbox.root);
    const reportsDir = path.join(path.dirname(sandbox.root), 'reports');
    const out = writeExceptionsReport(sandbox.db, { cacheDir: path.join(path.dirname(sandbox.root), 'out', 'cache'), sourceRoot: sandbox.root, reportsDir });
    assert.equal(out.report.rescan.length, 1);
    assert.equal(out.report.rescan[0]!.captureId, ids[1]);
    assert.equal(out.report.totals.exception, 1);
    assert.equal(out.report.totals.needsReview, 1, 'the weak slide 4');
    assert.equal(out.report.ready, false);
    const csv = fs.readFileSync(path.join(out.dir, 'rescan-candidates.csv'), 'utf8');
    assert.match(csv, /exception \(rescan or handle separately\),uncertain,unknown/);
    assert.equal(sourceSnapshot(sandbox.root), before);
  });

  test('T trims a slide that ran past the frame to the captured picture; others are left alone', async () => {
    // Slide 3's window runs 4 px past the top of the 32 × 24 frame.
    const past = [
      { x: 4, y: -4 },
      { x: 28, y: -4 },
      { x: 28, y: 20 },
      { x: 4, y: 20 }
    ];
    sandbox.db.prepare('UPDATE capture_features SET corners_json = ?, slide_height = 24 WHERE capture_id = ?').run(JSON.stringify(past), ids[2]!);
    const crop = { class: 'cut-off', quad: past, detected: past, weakSides: [], extendedBy: {}, missing: { top: 0.16, right: 0, bottom: 0, left: 0, total: 0.16 }, insideFrameLoss: 0, reasons: [], inset: { top: 0, right: 0, bottom: 0, left: 0 } };
    sandbox.db.prepare('UPDATE process_suggestions SET crop_json = ? WHERE capture_id = ?').run(JSON.stringify(crop), ids[2]!);
    const before = sourceSnapshot(sandbox.root);

    const none = JSON.parse((await request(server, '/api/process/trim', { captureIds: [ids[0]] })).body);
    assert.match(none.message, /Nothing to trim/);
    assert.equal(getSettings(sandbox.db, ids[0]!).crop, null);

    const reply = JSON.parse((await request(server, '/api/process/trim', { captureIds: [ids[0], ids[2]] })).body);
    assert.match(reply.message, /Trimmed .*1 had nothing/);
    const q = getSettings(sandbox.db, ids[2]!).crop!;
    const ys = q.map((p) => p.y), xs = q.map((p) => p.x);
    assert.ok(Math.min(...ys) >= 2 && Math.min(...ys) < 3.5, `top ${Math.min(...ys)} moved just inside the frame`);
    assert.ok(Math.max(...ys) > 19.5, 'bottom kept');
    assert.ok(Math.min(...xs) < 4.5 && Math.max(...xs) > 27.5, 'sides kept');
    await request(server, '/api/undo', {});
    assert.equal(getSettings(sandbox.db, ids[2]!).crop, null);
    assert.equal(sourceSnapshot(sandbox.root), before);
  });

  test('an image is cached for good only under the hash of the settings it was rendered with', async () => {
    const header = (pathname: string) =>
      new Promise<string>((resolve, reject) => {
        const url = new URL(pathname, server.url);
        http.get({ host: '127.0.0.1', port: url.port, path: url.pathname + url.search, headers: { Host: url.host } }, (res) => {
          res.resume();
          resolve(String(res.headers['cache-control']));
        }).on('error', reject);
      });
    const items = async () => JSON.parse((await request(server, `/api/process?ids=${ids[0]}`)).body).items[0].hash as string;
    const h1 = await items();
    assert.match(await header(`/image/processed/${ids[0]}/loupe?h=${h1}`), /immutable/);
    setSettings(sandbox.db, [{ captureId: ids[0]!, patch: { orientation: 1 } }]);
    // The browser still asks for the old hash: it gets the current picture, not cacheable.
    assert.equal(await header(`/image/processed/${ids[0]}/loupe?h=${h1}`), 'no-store');
    assert.match(await header(`/image/processed/${ids[0]}/loupe?h=${await items()}`), /immutable/);
  });

  test('processed previews render and are served', async () => {
    const before = sourceSnapshot(sandbox.root);
    for (const kind of ['tile', 'loupe', 'off', 'full']) {
      const res = await request(server, `/image/processed/${ids[0]}/${kind}`);
      assert.equal(res.status, 200, kind);
    }
    // No Stage A analysis image in this sandbox, so no annotated original: a 404, not an error.
    assert.equal((await request(server, `/image/processed/${ids[0]}/original`)).status, 404);
    assert.equal((await request(server, '/image/processed/nope/tile')).status, 404);
    assert.equal(sourceSnapshot(sandbox.root), before);
  });
});

describe('frame-edge loss (stage D)', () => {
  const frame = { w: 6000, h: 4000 };
  const q = (x0: number, y0: number, x1: number, y1: number) => [
    { x: x0, y: y0 },
    { x: x1, y: y0 },
    { x: x1, y: y1 },
    { x: x0, y: y1 }
  ];

  test('sides on the frame edge are found; sides past it or inside are not', () => {
    assert.deepEqual(frameEdgeSides(q(300, 0, 5700, 4000), frame.w, frame.h), ['top', 'bottom']);
    assert.deepEqual(frameEdgeSides(q(300, 1.5, 5700, 3800), frame.w, frame.h), ['top']);
    assert.deepEqual(frameEdgeSides(q(300, -50, 5700, 3800), frame.w, frame.h), []);
    assert.deepEqual(frameEdgeSides(q(300, 100, 5700, 3900), frame.w, frame.h), []);
  });

  test('estimated from the shape when the other axis is clear, unknown when it is weak', () => {
    // 5400 wide at aspect 1.5 should be 3600 tall; only 3000 (y 0–3000) was captured.
    const clear = frameEdgeLoss(q(300, 0, 5700, 3000), frame.w, frame.h, [], 1.5);
    assert.deepEqual(clear.sides, ['top']);
    assert.ok(Math.abs(clear.missing! - 600 / 3600) < 0.001);
    assert.equal(frameEdgeLoss(q(300, 0, 5700, 3000), frame.w, frame.h, ['left'], 1.5).missing, null);
    assert.equal(frameEdgeLoss(q(0, 0, 5700, 3000), frame.w, frame.h, [], 1.5).missing, null, 'both directions');
    // A full-size window that merely touches the edge loses nothing.
    assert.equal(frameEdgeLoss(q(300, 0, 5700, 3600), frame.w, frame.h, [], 1.5).missing, 0);
  });
});

