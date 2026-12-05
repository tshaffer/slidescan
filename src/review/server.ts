import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Db } from '../db.js';
import { oneRow } from '../db.js';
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
    const changed = result ? [...new Set([...result.changed.map((c) => c.capture_id), ...result.verdicts.flatMap((v) => [v.capture_a, v.capture_b])])] : [];
    return { changed, updates: loadCaptureSummaries(db, changed), kind: result?.kind ?? null, ...state() };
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
