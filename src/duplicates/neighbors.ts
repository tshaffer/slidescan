import type { Db } from '../db.js';
import { allRows, transaction } from '../db.js';
import { FEATURE_VERSION } from '../features/extract.js';
import type { Point } from '../features/geometry.js';
import { hammingDistance } from '../features/phash.js';
import { compareAligned, ORIENTATIONS, prepare, type AlignedComparison, type Orientation } from './compare.js';
import { compareFilm, loadHires, type HiresImage } from './hires.js';

/**
 * Stage B: compare each capture with the next few in sequence.
 *
 * 1. Every neighbor pair is aligned and compared at 256 px (no hash prefilter).
 * 2. Pairs that look at all alike there (a broad gate) are verified at film level:
 *    grain and dust at 1024 px, read from the original JPEG.
 *
 * Only film-level agreement means one physical slide exposed again. A pair that
 * looks alike but whose film differs is two photographs of one scene ('similar'),
 * which is common: the photographer often took several frames in a row.
 */

/** Bump when the comparison or the classification changes. Earlier rows are kept. */
export const DETECTOR_VERSION = 3;
export const DEFAULT_WINDOW = 4;
export const NORMALIZED_N = 256;

/** A pair goes to film-level verification when any coarse score passes. Deliberately broad. */
export const CANDIDATE_GATE = { peak: 0.12, ncc: 0.6, detail: 0.1 };

/**
 * Provisional thresholds, to be confirmed from calibration labels.
 * Film agreement decides a repeat. A whole-picture rigid alignment (high peak) with weak
 * film agreement is sent to review instead of being filed as similar: a capture slightly
 * out of focus loses its grain, and in v2 every pair with peak >= 0.7 and low film looked
 * like one slide, while no pair known to be two photographs reached 0.7.
 */
export const THRESHOLDS = {
  repeat: { film: 0.5 },
  possible: { film: 0.2, peak: 0.7 }
};

export type PairClass = 'repeat' | 'possible' | 'similar' | 'different';
export const PAIR_CLASSES: PairClass[] = ['repeat', 'possible', 'similar', 'different'];

export function isCandidate(s: Pick<AlignedComparison, 'detail' | 'peak' | 'ncc'>): boolean {
  return s.peak >= CANDIDATE_GATE.peak || s.ncc >= CANDIDATE_GATE.ncc || s.detail >= CANDIDATE_GATE.detail;
}

export function classify(s: { film: number | null; peak: number }): PairClass {
  if (s.film === null) return 'different';
  if (s.film >= THRESHOLDS.repeat.film) return 'repeat';
  if (s.film >= THRESHOLDS.possible.film || s.peak >= THRESHOLDS.possible.peak) return 'possible';
  return 'similar';
}

interface CaptureFeatures {
  capture_id: string;
  sequence_number: number;
  jpeg_sha256: string;
  relative_path: string;
  corners_json: string;
  normalized: Uint8Array;
  phash8: Uint8Array;
}

export interface NeighborRunOptions {
  sourceRoot: string;
  window?: number;
  force?: boolean;
  onProgress?: (done: number, total: number, verified: number) => void;
}

export interface NeighborRunResult {
  pairs: number;
  computed: number;
  skipped: number;
  verified: number;
  errors: string[];
  seconds: number;
  byClass: Record<PairClass, number>;
}

/** Hash distance from A (as captured) to B turned each way; also the closest other orientation, if clearly closer. */
export function orientationsToTry(a: Uint8Array, b: Uint8Array): Array<{ orientation: Orientation; distance: number }> {
  const aHash = Buffer.from(a.subarray(0, 8));
  const distances = ORIENTATIONS.map((orientation, i) => ({ orientation, distance: hammingDistance(aHash, Buffer.from(b.subarray(i * 8, i * 8 + 8))) }));
  const asCaptured = distances[0]!;
  const best = distances.slice(1).reduce((x, y) => (y.distance < x.distance ? y : x));
  // A slide put back turned or flipped: worth an aligned check in that orientation too.
  return best.distance <= 22 && best.distance + 6 <= asCaptured.distance ? [asCaptured, best] : [asCaptured];
}

export async function runNeighbors(db: Db, options: NeighborRunOptions): Promise<NeighborRunResult> {
  const started = Date.now();
  const window = options.window ?? DEFAULT_WINDOW;
  const captures = allRows<CaptureFeatures>(
    db,
    `SELECT c.capture_id, c.sequence_number, cf.jpeg_sha256, f.relative_path, cf.corners_json, cf.normalized, cf.phash8
       FROM captures c
       JOIN capture_features cf ON cf.capture_id = c.capture_id
       JOIN files f ON f.file_id = cf.jpeg_file_id
      WHERE cf.normalized IS NOT NULL AND cf.phash8 IS NOT NULL AND cf.corners_json IS NOT NULL AND c.sequence_number IS NOT NULL
      ORDER BY c.sequence_number, c.capture_id`
  );
  const existing = new Set(
    allRows<{ key: string }>(
      db,
      `SELECT capture_a || '|' || capture_b || '|' || jpeg_sha256_a || '|' || jpeg_sha256_b || '|' || feature_version AS key
         FROM pair_scores WHERE detector_version = ?`,
      DETECTOR_VERSION
    ).map((r) => r.key)
  );

  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < captures.length; i++) {
    for (let j = i + 1; j < captures.length && captures[j]!.sequence_number - captures[i]!.sequence_number <= window; j++) pairs.push([i, j]);
  }
  const insert = db.prepare(
    `INSERT INTO pair_scores (capture_a, capture_b, detector_version, sequence_gap, jpeg_sha256_a, jpeg_sha256_b, feature_version,
       orientation, hash_distance, rotation, dx, dy, peak, ncc, detail, overlap, coarse_tiles, film, film_tiles, class, computed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(capture_a, capture_b, detector_version) DO UPDATE SET
       sequence_gap = excluded.sequence_gap, jpeg_sha256_a = excluded.jpeg_sha256_a, jpeg_sha256_b = excluded.jpeg_sha256_b,
       feature_version = excluded.feature_version, orientation = excluded.orientation, hash_distance = excluded.hash_distance,
       rotation = excluded.rotation, dx = excluded.dx, dy = excluded.dy, peak = excluded.peak, ncc = excluded.ncc,
       detail = excluded.detail, overlap = excluded.overlap, coarse_tiles = excluded.coarse_tiles, film = excluded.film,
       film_tiles = excluded.film_tiles, class = excluded.class, computed_at = excluded.computed_at`
  );

  // High-resolution crops are decoded at most once per capture while its neighbors are compared.
  const hiresCache = new Map<number, Promise<HiresImage>>();
  const hires = (index: number) => {
    let image = hiresCache.get(index);
    if (!image) {
      const c = captures[index]!;
      image = loadHires(options.sourceRoot, c.relative_path, c.jpeg_sha256, JSON.parse(c.corners_json) as Point[]);
      hiresCache.set(index, image);
    }
    return image;
  };

  let computed = 0;
  let skipped = 0;
  let verified = 0;
  const errors: string[] = [];
  let prepared = null as { index: number; image: ReturnType<typeof prepare> } | null;
  const pending: Array<() => void> = [];
  const flush = () => transaction(db, () => pending.splice(0).forEach((write) => write()));
  for (const [n, [i, j]] of pairs.entries()) {
    for (const key of hiresCache.keys()) if (key < i) hiresCache.delete(key);
    const a = captures[i]!;
    const b = captures[j]!;
    const key = `${a.capture_id}|${b.capture_id}|${a.jpeg_sha256}|${b.jpeg_sha256}|${FEATURE_VERSION}`;
    if (!options.force && existing.has(key)) {
      skipped++;
    } else {
      if (prepared?.index !== i) prepared = { index: i, image: prepare(a.normalized, NORMALIZED_N) };
      let best: (AlignedComparison & { distance: number }) | null = null;
      for (const { orientation, distance } of orientationsToTry(a.phash8, b.phash8)) {
        const result = { ...compareAligned(prepared.image, b.normalized, orientation), distance };
        if (!best || result.detail + result.peak > best.detail + best.peak) best = result;
      }
      const s = best!;
      let film: number | null = null;
      let filmTiles: number | null = null;
      if (isCandidate(s)) {
        try {
          const result = compareFilm(await hires(i), await hires(j), s);
          film = result.film;
          filmTiles = result.filmTiles;
          verified++;
        } catch (error) {
          errors.push(`${a.relative_path} / ${b.relative_path}: ${error instanceof Error ? error.message : String(error)}`);
          hiresCache.delete(i);
          hiresCache.delete(j);
        }
      }
      // A candidate that could not be verified stays in review rather than looking unrelated.
      const pairClass = isCandidate(s) && film === null ? 'possible' : classify({ film, peak: s.peak });
      const now = new Date().toISOString();
      pending.push(() =>
        insert.run(
          a.capture_id, b.capture_id, DETECTOR_VERSION, b.sequence_number - a.sequence_number, a.jpeg_sha256, b.jpeg_sha256, FEATURE_VERSION,
          s.orientation, s.distance, s.rotation, round4(s.dx), round4(s.dy), round4(s.peak), round4(s.ncc), round4(s.detail), round4(s.overlap),
          round4(s.tilesMatching), film === null ? null : round4(film), filmTiles === null ? null : round4(filmTiles), pairClass, now
        )
      );
      computed++;
      if (pending.length >= 200) flush();
    }
    options.onProgress?.(n + 1, pairs.length, verified);
  }
  flush();

  const byClass = Object.fromEntries(PAIR_CLASSES.map((c) => [c, 0])) as Record<PairClass, number>;
  for (const row of allRows<{ class: PairClass; n: number }>(db, 'SELECT class, COUNT(*) AS n FROM pair_scores WHERE detector_version = ? GROUP BY class', DETECTOR_VERSION)) {
    byClass[row.class] = row.n;
  }
  return { pairs: pairs.length, computed, skipped, verified, errors, seconds: (Date.now() - started) / 1000, byClass };
}

const round4 = (v: number) => Math.round(v * 10000) / 10000;

/** Groups of captures joined by the given pairs (union-find); only groups of two or more. */
export function groupPairs(pairs: Array<{ capture_a: string; capture_b: string }>): string[][] {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root)!;
    let node = x;
    while (node !== root) {
      const next = parent.get(node)!;
      parent.set(node, root);
      node = next;
    }
    return root;
  };
  for (const { capture_a, capture_b } of pairs) {
    for (const id of [capture_a, capture_b]) if (!parent.has(id)) parent.set(id, id);
    const ra = find(capture_a);
    const rb = find(capture_b);
    if (ra !== rb) parent.set(rb < ra ? ra : rb, rb < ra ? rb : ra);
  }
  const groups = new Map<string, string[]>();
  for (const id of parent.keys()) {
    const root = find(id);
    groups.set(root, [...(groups.get(root) ?? []), id]);
  }
  return [...groups.values()].filter((g) => g.length > 1);
}
