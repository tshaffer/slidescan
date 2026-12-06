import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Db } from '../db.js';
import { allRows, oneRow } from '../db.js';
import {
  assertCaptureId,
  chooseKeeper,
  chooseKeepers,
  keepBoth,
  DecisionError,
  KeeperHasDependentsError,
  redo,
  resumePlace,
  savePlace,
  separateFromGroup,
  setDecision,
  setDecisions,
  startSession,
  undo,
  undoAvailability,
  type ActionResult,
  type Decision,
  type DependentsPolicy
} from '../decisions/decisions.js';
import { cropImagePath, reviewImagePath } from './images.js';
import { loadJamGroups, loadRescanGroups, runGroups } from './groups.js';
import { loadCaptureSummaries } from './captures.js';
import { setSettings } from '../decisions/decisions.js';
import { isOrientation } from '../process/orientation.js';
import { orientImage } from '../process/orientImage.js';
import { SettingsError, type SettingsPatch } from '../process/settings.js';
import { capturedRect, ProcessService, rectToQuad, type Rect } from './processView.js';

/**
 * The local review server (§5). Bound to 127.0.0.1 only. Images are requested by
 * capture id and looked up in the cache; the browser never sends a path, and
 * nothing here opens an original for writing (review images are made from a
 * read-only copy in memory).
 *
 * Requests from other web pages are refused: the Host header must name this
 * server (DNS rebinding), and changes must be JSON POSTs whose Origin, if sent,
 * is this server.
 */

export interface ReviewServerOptions {
  db: Db;
  cacheDir: string;
  sourceRoot: string;
  port?: number;
  /** Client bundle; built with esbuild on start if omitted. */
  clientJs?: string;
}

export interface ReviewServer {
  url: string;
  sessionId: string;
  server: http.Server;
  close: () => Promise<void>;
}

const here = path.dirname(fileURLToPath(import.meta.url));

export async function buildClient(): Promise<string> {
  const esbuild = await import('esbuild');
  const result = await esbuild.build({
    entryPoints: [path.join(here, 'client', 'app.ts')],
    bundle: true,
    write: false,
    format: 'iife',
    target: 'es2022',
    minify: false
  });
  return result.outputFiles[0]!.text;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly body?: unknown) {
    super(message);
  }
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  if (!(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415, 'Expected JSON');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) throw new HttpError(413, 'Request too large');
    chunks.push(chunk as Buffer);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

const stringList = (value: unknown, name: string): string[] => {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw new HttpError(400, `${name} must be a list of capture ids`);
  return value as string[];
};

const optionalString = (value: unknown): string | null | undefined =>
  value === undefined ? undefined : value === null ? null : typeof value === 'string' ? value.slice(0, 500) : undefined;

function dependentsPolicy(value: unknown): DependentsPolicy | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === 'needs-review') return 'needs-review';
  if (typeof value === 'object' && typeof (value as { moveTo?: unknown }).moveTo === 'string') return { moveTo: (value as { moveTo: string }).moveTo };
  throw new HttpError(400, 'dependents must be "needs-review" or { moveTo }');
}

const INDEX_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>SlideScan review</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/app.css"></head>
<body><div id="app">Loading…</div><script src="/app.js"></script></body></html>
`;

export async function startReviewServer(options: ReviewServerOptions): Promise<ReviewServer> {
  const { db, cacheDir, sourceRoot } = options;
  const clientJs = options.clientJs ?? (await buildClient());
  const clientCss = fs.readFileSync(path.join(here, 'client', 'app.css'), 'utf8');
  const sessionId = startSession(db);
  const processing = new ProcessService(db, cacheDir, sourceRoot);
  let port = options.port ?? 0;

  const state = () => ({
    sessionId,
    groups: loadJamGroups(db),
    ...(() => {
      const rescans = loadRescanGroups(db);
      return { rescans, runGroupIds: runGroups(rescans).map((g) => g.id) };
    })(),
    undo: undoAvailability(db),
    progress: oneRow<{ decided: number; total: number }>(
      db,
      `SELECT (SELECT COUNT(*) FROM capture_decisions WHERE decision != 'undecided') AS decided, (SELECT COUNT(*) FROM captures) AS total`
    )
  });
  const actionReply = (result: ActionResult | null) => {
    if (result?.settings.length) processing.invalidate();
    const changed = result ? [...new Set([...result.changed.map((c) => c.capture_id), ...result.verdicts.flatMap((v) => [v.capture_a, v.capture_b])])] : [];
    return { changed, updates: loadCaptureSummaries(db, changed), settingsChanged: result?.settings.map((x) => x.capture_id) ?? [], kind: result?.kind ?? null, ...state() };
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const host = req.headers.host ?? '';
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) throw new HttpError(403, 'Unexpected Host');
    const url = new URL(req.url ?? '/', `http://${host}`);
    const method = req.method ?? 'GET';

    if (method === 'GET') {
      if (url.pathname === '/' || url.pathname === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(INDEX_HTML);
        return;
      }
      if (url.pathname === '/app.js' || url.pathname === '/app.css') {
        res.writeHead(200, { 'Content-Type': url.pathname.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(url.pathname.endsWith('.js') ? clientJs : clientCss);
        return;
      }
      if (url.pathname === '/api/state') return send(res, 200, { ...state(), resume: resumePlace(db) });
      if (url.pathname === '/api/captures') return send(res, 200, { captures: loadCaptureSummaries(db) });
      if (url.pathname === '/api/orientation-calibration') return send(res, 200, { items: orientationCalibration(db) });
      if (url.pathname === '/api/process') {
        const ids = url.searchParams.get('ids');
        return send(res, 200, { items: processing.items(ids ? ids.split(',').filter(Boolean).slice(0, 2000) : undefined) });
      }
      const processed = /^\/image\/processed\/([^/]+)\/(tile|loupe|full|off|original)$/.exec(url.pathname);
      if (processed) {
        const id = decodeURIComponent(processed[1]!);
        try {
          assertCaptureId(db, id);
        } catch {
          throw new HttpError(404, 'No such capture');
        }
        // The image is rendered from the current settings. The browser may keep it for good
        // only when those are the settings the URL names (?h=): after a quick change the
        // request can arrive with an older hash, and must not be cached under it.
        const current = processing.resolve([id])[0]?.hash;
        const file = await processing.image(id, processed[2] as 'tile' | 'loupe' | 'full' | 'off' | 'original');
        if (!file || !fs.existsSync(file)) throw new HttpError(404, 'No processed image for this capture');
        const named = url.searchParams.get('h');
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': named && named === current ? 'private, max-age=604800, immutable' : 'no-store' });
        fs.createReadStream(file).pipe(res);
        return;
      }
      const oriented = /^\/image\/oriented\/([^/]+)$/.exec(url.pathname);
      if (oriented) {
        const id = decodeURIComponent(oriented[1]!);
        try {
          assertCaptureId(db, id);
        } catch {
          throw new HttpError(404, 'No such capture');
        }
        const o = Number(url.searchParams.get('o') ?? '1');
        const size = Math.min(1600, Math.max(64, Number(url.searchParams.get('s') ?? '400') || 400));
        if (!isOrientation(o)) throw new HttpError(400, 'Orientation must be 1–8');
        const file = analysisImagePath(db, cacheDir, id) ?? cropImagePath(db, cacheDir, id);
        if (!file || !fs.existsSync(file)) throw new HttpError(404, 'No image for this capture');
        const out = await (await orientImage(file, o)).resize(size, size, { fit: 'inside' }).jpeg({ quality: 85 }).toBuffer();
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' });
        res.end(out);
        return;
      }
      const image = /^\/image\/(crop|review)\/([^/]+)$/.exec(url.pathname);
      if (image) {
        const id = decodeURIComponent(image[2]!);
        try {
          assertCaptureId(db, id);
        } catch {
          throw new HttpError(404, 'No such capture');
        }
        const file = image[1] === 'crop' ? cropImagePath(db, cacheDir, id) : await reviewImagePath(db, cacheDir, sourceRoot, id);
        if (!file || !fs.existsSync(file)) throw new HttpError(404, 'No image for this capture');
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' });
        fs.createReadStream(file).pipe(res);
        return;
      }
      throw new HttpError(404, 'Not found');
    }

    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) throw new HttpError(403, 'Cross-origin request refused');
    const body = await readJson(req);
    const common = { sessionId, dependents: dependentsPolicy(body.dependents) };
    switch (url.pathname) {
      case '/api/decide': {
        const result = setDecision(
          db,
          {
            captureId: String(body.captureId),
            decision: String(body.decision) as Decision,
            duplicateOf: typeof body.duplicateOf === 'string' ? body.duplicateOf : undefined,
            reason: optionalString(body.reason),
            note: optionalString(body.note)
          },
          common
        );
        return send(res, 200, actionReply(result));
      }
      case '/api/decide-many': {
        const ids = stringList(body.captureIds, 'captureIds');
        if (ids.length > 2000) throw new HttpError(413, 'Too many captures in one action');
        const decision = String(body.decision) as Decision;
        if (!['keep', 'reject', 'needs-review', 'undecided'].includes(decision)) throw new HttpError(400, 'Bulk decisions are Keep, Reject, Needs Review or Undecided');
        const result = setDecisions(db, ids.map((captureId) => ({ captureId, decision, reason: optionalString(body.reason) })), {
          ...common,
          label: typeof body.label === 'string' ? body.label.slice(0, 80) : `bulk ${decision}`
        });
        return send(res, 200, actionReply(result));
      }
      case '/api/keeper':
        return send(res, 200, actionReply(chooseKeeper(db, stringList(body.members, 'members'), String(body.keeperId), common)));
      case '/api/accept-runs': {
        // Recomputed here, never taken from the client; `expected` guards against a stale screen.
        const eligible = runGroups(loadRescanGroups(db));
        if (body.expected !== eligible.length) throw new HttpError(409, `The list changed (${eligible.length} groups now); reload and try again`);
        const result = chooseKeepers(db, eligible.map((g) => ({ members: g.members.map((m) => m.captureId), keeperId: g.suggestedKeeper })), {
          ...common,
          label: `accepted suggested keepers in ${eligible.length} rescan groups`
        });
        return send(res, 200, actionReply(result));
      }
      case '/api/keep-both':
        return send(res, 200, actionReply(keepBoth(db, stringList(body.members, 'members'), common)));
      case '/api/separate':
        return send(res, 200, actionReply(separateFromGroup(db, String(body.captureId), stringList(body.others, 'others'), common)));
      case '/api/settings': {
        if (!Array.isArray(body.changes) || !body.changes.length || body.changes.length > 2000) throw new HttpError(400, 'changes: 1–2000 items');
        const changes = (body.changes as Array<{ captureId?: unknown; patch?: unknown }>).map((c) => {
          if (typeof c.captureId !== 'string' || !c.patch || typeof c.patch !== 'object') throw new HttpError(400, 'Each change is { captureId, patch }');
          return { captureId: c.captureId, patch: c.patch as SettingsPatch };
        });
        try {
          return send(res, 200, actionReply(setSettings(db, changes, { ...common, label: typeof body.label === 'string' ? body.label.slice(0, 80) : undefined })));
        } catch (error) {
          if (error instanceof SettingsError) throw new HttpError(400, error.message);
          throw error;
        }
      }
      case '/api/process/approve': {
        // Approve: the slide is right as shown. The orientation it is shown with is kept, so a
        // later change to the suggestions can't turn an approved slide. Group approval
        // (onlyConfident) is recomputed here and never touches slides that need review.
        const ids = stringList(body.captureIds, 'captureIds');
        if (!ids.length || ids.length > 2000) throw new HttpError(400, 'captureIds: 1–2000');
        const onlyConfident = body.onlyConfident === true;
        const items = processing.resolve(ids);
        const changes = items
          .filter((x) => !onlyConfident || (x.settings.status === 'unreviewed' && !processing.item(x).needsReview))
          .map((x) => ({
            captureId: x.row.capture_id,
            patch: { status: 'approved', ...(x.settings.orientation === null ? { orientation: x.effective.orientation } : {}) } as SettingsPatch
          }));
        if (!changes.length) return send(res, 200, { ...actionReply(null), approved: 0 });
        const label = onlyConfident ? `approved ${changes.length} confident slides` : changes.length === 1 ? 'approved' : `approved ${changes.length} slides`;
        return send(res, 200, { ...actionReply(setSettings(db, changes, { ...common, label })), approved: changes.length });
      }
      case '/api/process/trim': {
        // Crop each slide to the largest upright rectangle of captured picture inside its
        // current crop (drops the black left where the slide ran past the camera frame).
        const ids = stringList(body.captureIds, 'captureIds');
        if (!ids.length || ids.length > 500) throw new HttpError(400, 'captureIds: 1–500');
        const changes: Array<{ captureId: string; patch: SettingsPatch }> = [];
        let nothing = 0;
        for (const id of ids) {
          if (!processing.resolve([id])[0]) continue;
          await processing.image(id, 'loupe'); // the preview's sidecar holds the insets actually applied
          const x = processing.resolve([id])[0]!;
          const it = processing.item(x);
          const base = it.cropRect ?? it.suggestedRect;
          const r = base ? capturedRect(x, base) : null;
          if (!r) {
            nothing++;
            continue;
          }
          if (r.x1 - r.x0 < 0.05 || r.y1 - r.y0 < 0.05) throw new HttpError(400, `${x.row.stem}: too little captured picture to trim to`);
          changes.push({ captureId: id, patch: { crop: rectToQuad(x, r) } });
        }
        const note = nothing ? ` ${nothing} had nothing past the camera frame.` : '';
        if (!changes.length) return send(res, 200, { ...actionReply(null), message: `Nothing to trim.${note}` });
        const label = changes.length === 1 ? 'trimmed to captured picture' : `trimmed ${changes.length} slides to captured picture`;
        return send(res, 200, { ...actionReply(setSettings(db, changes, { ...common, label })), message: `Trimmed ${changes.length === 1 ? 'to the captured picture' : `${changes.length} slides`}.${note}` });
      }
      case '/api/process/crop': {
        const id = String(body.captureId);
        const x = processing.resolve([id])[0];
        if (!x) throw new HttpError(404, 'No such capture');
        let crop = null;
        if (body.rect !== null) {
          const r = body.rect as Partial<Rect> | undefined;
          const nums = [r?.x0, r?.y0, r?.x1, r?.y1];
          if (!nums.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= -0.5 && v <= 1.5)) throw new HttpError(400, 'rect: { x0, y0, x1, y1 } as shares of the image');
          const rect = r as Rect;
          if (Math.abs(rect.x1 - rect.x0) < 0.05 || Math.abs(rect.y1 - rect.y0) < 0.05) throw new HttpError(400, 'That crop is too small');
          crop = rectToQuad(x, rect);
        }
        return send(res, 200, actionReply(setSettings(db, [{ captureId: id, patch: { crop } }], { ...common, label: crop ? 'crop' : 'crop reset to the suggestion' })));
      }
      case '/api/undo':
        return send(res, 200, actionReply(undo(db, { sessionId })));
      case '/api/redo':
        return send(res, 200, actionReply(redo(db, { sessionId })));
      case '/api/place':
        savePlace(db, sessionId, {
          view: typeof body.view === 'string' ? body.view.slice(0, 40) : null,
          captureId: typeof body.captureId === 'string' ? body.captureId : null,
          filters: body.filters ?? null
        });
        return send(res, 200, { ok: true });
      default:
        throw new HttpError(404, 'Not found');
    }
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) return res.destroy();
      if (error instanceof KeeperHasDependentsError) return send(res, 409, { error: error.message, dependents: error.dependents, captureId: error.captureId });
      if (error instanceof DecisionError) return send(res, 400, { error: error.message });
      if (error instanceof HttpError) return send(res, error.status, { error: error.message, ...(error.body ?? {}) });
      process.stderr.write(`review server: ${error instanceof Error ? error.stack : String(error)}\n`);
      send(res, 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/`,
    sessionId,
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  };
}

function analysisImagePath(db: Db, cacheDir: string, captureId: string): string | null {
  const row = oneRow<{ analysis_path: string | null }>(db, 'SELECT analysis_path FROM process_suggestions WHERE capture_id = ?', captureId);
  return row?.analysis_path ? path.join(cacheDir, row.analysis_path) : null;
}

/** The orientation calibration sample with each capture's current label (never the suggestion: labels stay unbiased). */
function orientationCalibration(db: Db) {
  return allRows<{ capture_id: string; batch: string; stem: string; orientation: number | null; confirmed: number | null; unclear: number | null }>(
    db,
    `SELECT k.capture_id, b.relative_path AS batch, c.stem_key AS stem, s.orientation, s.orientation_confirmed AS confirmed, s.orientation_unclear AS unclear
       FROM calibration_samples k JOIN captures c USING(capture_id) JOIN batches b ON b.batch_id = c.batch_id
       LEFT JOIN process_settings s USING(capture_id)
      WHERE k.purpose = 'orientation' ORDER BY k.ordinal`
  ).map((r) => ({ captureId: r.capture_id, batch: r.batch, stem: r.stem, orientation: r.orientation, confirmed: r.confirmed === 1, unclear: r.unclear === 1 }));
}
