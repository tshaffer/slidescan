import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import type { Db } from '../db.js';
import { isInside } from '../features/sourceFiles.js';
import { isOrientation, type Orientation } from '../process/orientation.js';
import { orientImage } from '../process/orientImage.js';
import { assertOutsideSource } from '../process/safety.js';
import { ProcessService } from '../review/processView.js';
import {
  applyCull,
  applyOrientation,
  ORIENT_OPS,
  CULL_OPS,
  CullError,
  cullCounts,
  cullItems,
  cullUndoAvailability,
  loadCullPlace,
  redoCull,
  saveCullPlace,
  undoCull,
  type CullItem,
  type CullOp,
  type CullResult,
  type OrientOp
} from './cull.js';
import { StagingError, StagingService, type StagingOptions } from './staging.js';

/**
 * The culling screen's server, bound to 127.0.0.1. Shows the processed JPEGs (what would be
 * imported): grid thumbnails and screen-size copies are made from them into the cache; full
 * size is the processed file itself. The camera original (hold \) comes from Phase 3's
 * analysis image. The browser asks by capture id only, never by path.
 *
 * A slide whose orientation was changed here still has its old processed JPEG until
 * `process-render` runs. The browser then asks for its images with ?d=<orientation>: the
 * turn from the rendered JPEG to the new orientation, applied to these copies only.
 *
 * As in the review server: the Host header must name this server, and changes must be JSON
 * POSTs whose Origin, if sent, is this server.
 */

export interface CullServerOptions {
  db: Db;
  cacheDir: string;
  sourceRoot: string;
  processedDir: string;
  port?: number;
  clientJs?: string;
  /** Make every grid thumbnail in the background after starting (default true). */
  prewarm?: boolean;
  /** Where the Stage button copies to; without it, staging is off. */
  staging?: StagingOptions;
}

export interface CullServer {
  url: string;
  server: http.Server;
  close: () => Promise<void>;
}

export const TILE_EDGE = 480;
export const SCREEN_EDGE = 2560;

const here = path.dirname(fileURLToPath(import.meta.url));

export async function buildCullClient(): Promise<string> {
  const esbuild = await import('esbuild');
  const result = await esbuild.build({ entryPoints: [path.join(here, 'client', 'cull.ts')], bundle: true, write: false, format: 'iife', target: 'es2022', minify: false });
  return result.outputFiles[0]!.text;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  if (!(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415, 'Expected JSON');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 512 * 1024) throw new HttpError(413, 'Request too large');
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

const INDEX_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>SlideScan — cull</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/cull.css"></head>
<body><div id="app">Loading…</div><script src="/cull.js"></script></body></html>
`;

export async function startCullServer(options: CullServerOptions): Promise<CullServer> {
  const { db, cacheDir, sourceRoot, processedDir } = options;
  assertOutsideSource(sourceRoot, cacheDir);
  const clientJs = options.clientJs ?? (await buildCullClient());
  const clientCss = fs.readFileSync(path.join(here, 'client', 'cull.css'), 'utf8');
  const processing = new ProcessService(db, cacheDir, sourceRoot);
  const staging = options.staging ? new StagingService(db, options.staging) : null;
  const needStaging = () => {
    if (!staging) throw new HttpError(400, 'Staging is not set up for this screen.');
    return staging;
  };
  const captureIdsOf = (body: Record<string, unknown>) => {
    const ids = body.captureIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 5000 || ids.some((v) => typeof v !== 'string')) throw new HttpError(400, 'captureIds: 1–5000 capture ids');
    return ids as string[];
  };
  const imgDir = path.join(cacheDir, 'cull');
  let port = options.port ?? 0;

  // The slides being culled, by id (the scope doesn't change while the screen is open).
  let byId = new Map<string, CullItem>(cullItems(db).map((x) => [x.captureId, x]));
  const item = (id: string) => {
    const x = byId.get(id);
    if (!x) throw new HttpError(404, 'Not a slide being culled');
    return x;
  };

  const outputFile = (x: CullItem) => {
    const file = path.resolve(processedDir, x.outputPath);
    if (!isInside(file, processedDir)) throw new HttpError(400, 'Output path leaves the processed folder');
    return file;
  };

  // Derived images: one at a time per file, a few files at once.
  const inflight = new Map<string, Promise<string>>();
  let running = 0;
  const queue: Array<() => void> = [];
  const slot = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (running >= 3) await new Promise<void>((r) => queue.push(r));
    running++;
    try {
      return await fn();
    } finally {
      running--;
      queue.shift()?.();
    }
  };
  /** A copy of the processed JPEG: at most `edge` px (0: full size), turned by `d`. */
  const derived = (x: CullItem, edge: number, d: Orientation = 1): Promise<string> => {
    const target = path.join(imgDir, x.outputSha.slice(0, 2), `${x.outputSha}-${edge}${d === 1 ? '' : `-o${d}`}.jpg`);
    if (fs.existsSync(target)) return Promise.resolve(target);
    const pending = inflight.get(target);
    if (pending) return pending;
    const quality = edge && edge <= TILE_EDGE ? 80 : edge ? 88 : 92;
    // A turned copy is made from the unturned one (made first, outside this slot).
    const base = d === 1 ? Promise.resolve(outputFile(x)) : edge ? derived(x, edge) : Promise.resolve(outputFile(x));
    const p = base
      .then((from) =>
        slot(async () => {
          if (fs.existsSync(target)) return target;
          fs.mkdirSync(path.dirname(target), { recursive: true });
          const temp = `${target}.${process.pid}.tmp`;
          if (d === 1) await sharp(from, { failOn: 'truncated' }).resize(edge, edge, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality }).toFile(temp);
          else await (await orientImage(fs.readFileSync(from), d)).jpeg({ quality }).toFile(temp);
          fs.renameSync(temp, target);
          return target;
        })
      )
      .finally(() => inflight.delete(target));
    inflight.set(target, p);
    return p;
  };

  const state = () => {
    const items = [...byId.values()];
    return { counts: cullCounts(items), undo: cullUndoAvailability(db) };
  };
  const reply = (result: CullResult | null) => {
    byId = new Map(cullItems(db).map((x) => [x.captureId, x]));
    return { changed: result?.changed ?? [], oriented: result?.oriented ?? [], kind: result?.kind ?? null, ...state() };
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const host = req.headers.host ?? '';
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) throw new HttpError(403, 'Unexpected Host');
    const url = new URL(req.url ?? '/', `http://${host}`);
    const method = req.method ?? 'GET';

    if (method === 'GET') {
      if (url.pathname === '/') {
        res.writeHead(302, { Location: '/cull' });
        res.end();
        return;
      }
      if (url.pathname === '/cull') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(INDEX_HTML);
        return;
      }
      if (url.pathname === '/cull.js' || url.pathname === '/cull.css') {
        res.writeHead(200, { 'Content-Type': url.pathname.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(url.pathname.endsWith('.js') ? clientJs : clientCss);
        return;
      }
      if (url.pathname === '/api/cull/state') {
        return send(res, 200, {
          items: [...byId.values()],
          place: loadCullPlace(db),
          ...state(),
          staging: staging ? { rootId: staging.options.rootId, rootPath: staging.options.rootPath, states: staging.states() } : null
        });
      }
      if (url.pathname === '/api/stage/manifests') {
        const s = needStaging();
        return send(res, 200, { dir: s.manifestDir, manifests: s.manifests() });
      }
      if (url.pathname === '/api/stage/job') {
        const s = needStaging();
        const job = s.current();
        return send(res, 200, { job, states: job && !job.running ? s.states() : null });
      }
      const img = /^\/cull\/img\/([^/]+)\/(tile|screen|full|original)$/.exec(url.pathname);
      if (img) {
        const x = item(decodeURIComponent(img[1]!));
        const kind = img[2]!;
        const dParam = Number(url.searchParams.get('d') ?? 1);
        const d: Orientation = isOrientation(dParam) ? dParam : 1;
        let file: string | null;
        if (kind === 'tile') file = await derived(x, TILE_EDGE, d);
        else if (kind === 'screen') file = await derived(x, SCREEN_EDGE, d);
        else if (kind === 'full') file = d === 1 ? outputFile(x) : await derived(x, 0, d);
        else file = await processing.image(x.captureId, 'original');
        if (!file || !fs.existsSync(file)) throw new HttpError(404, 'No image for this slide');
        // Processed images are named by their content (?v=sha), so the browser may keep them.
        const v = url.searchParams.get('v');
        const cache = kind !== 'original' && v === x.outputSha ? 'private, max-age=604800, immutable' : 'no-store';
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': cache });
        fs.createReadStream(file).pipe(res);
        return;
      }
      throw new HttpError(404, 'Not found');
    }

    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) throw new HttpError(403, 'Cross-origin request refused');
    const body = await readJson(req);
    switch (url.pathname) {
      case '/api/cull/set': {
        const ids = body.captureIds;
        if (!Array.isArray(ids) || !ids.length || ids.length > 5000 || ids.some((v) => typeof v !== 'string')) throw new HttpError(400, 'captureIds: 1–5000 capture ids');
        const op = String(body.op) as CullOp;
        if (!CULL_OPS.includes(op)) throw new HttpError(400, `op must be one of ${CULL_OPS.join(', ')}`);
        return send(res, 200, reply(applyCull(db, ids as string[], op)));
      }
      case '/api/cull/orient': {
        const ids = body.captureIds;
        if (!Array.isArray(ids) || !ids.length || ids.length > 5000 || ids.some((v) => typeof v !== 'string')) throw new HttpError(400, 'captureIds: 1–5000 capture ids');
        const op = String(body.op) as OrientOp;
        if (!ORIENT_OPS.includes(op)) throw new HttpError(400, `op must be one of ${ORIENT_OPS.join(', ')}`);
        return send(res, 200, reply(applyOrientation(db, ids as string[], op)));
      }
      case '/api/stage/preview':
        return send(res, 200, needStaging().preview(captureIdsOf(body)));
      case '/api/stage/start': {
        const { job } = needStaging().start(captureIdsOf(body), { restore: body.restore === true });
        return send(res, 200, { job });
      }
      case '/api/cull/undo':
        return send(res, 200, reply(undoCull(db)));
      case '/api/cull/redo':
        return send(res, 200, reply(redoCull(db)));
      case '/api/cull/place': {
        const captureId = typeof body.captureId === 'string' && byId.has(body.captureId) ? body.captureId : null;
        saveCullPlace(db, { view: typeof body.view === 'string' ? body.view.slice(0, 20) : null, captureId, filters: body.filters ?? null });
        return send(res, 200, { ok: true });
      }
      default:
        throw new HttpError(404, 'Not found');
    }
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) return res.destroy();
      if (error instanceof CullError || error instanceof StagingError) return send(res, 400, { error: error.message });
      if (error instanceof HttpError) return send(res, error.status, { error: error.message });
      process.stderr.write(`cull server: ${error instanceof Error ? error.stack : String(error)}\n`);
      send(res, 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  port = (server.address() as AddressInfo).port;

  let closed = false;
  if (options.prewarm !== false) {
    // Make the grid thumbnails ahead of time, in scan order, so scrolling never waits long.
    void (async () => {
      for (const x of byId.values()) {
        if (closed) return;
        await derived(x, TILE_EDGE).catch(() => undefined);
      }
    })();
  }
  return {
    url: `http://127.0.0.1:${port}/cull`,
    server,
    close: () =>
      new Promise<void>((resolve) => {
        closed = true;
        server.close(() => resolve());
        server.closeAllConnections();
      })
  };
}
