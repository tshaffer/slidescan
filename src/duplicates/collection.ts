import type { Db } from '../db.js';
import { allRows, transaction } from '../db.js';
import { FEATURE_VERSION } from '../features/extract.js';
import type { Point } from '../features/geometry.js';
import { compareAligned, ORIENTATIONS, prepare, type AlignedComparison, type Orientation } from './compare.js';
import { compareFilm, loadHires, type HiresImage } from './hires.js';
import { DEFAULT_WINDOW, isCandidate, NORMALIZED_N } from './neighbors.js';

/**
 * Stage F (§3): the same image anywhere in the collection, not just among neighbors.
 *
 * 1. Every pair more than the neighbor window apart is compared by perceptual hash in
 *    all 8 orientations (A as captured against B turned each way): ~8.7 million pairs,
 *    about a second. Pairs within HASH_THRESHOLD bits are candidates (broad: every
 *    jam pair but one is within 8 bits; the farthest is 18).
 * 2. Candidates are verified exactly like neighbor pairs: aligned comparison at
 *    256 px in the matching orientation, then the film check at 1024 px for any that
 *    pass the broad gate.
 *
 * Classes (suggestions only; approved decisions 3 and 10):
 * - rescan: film matches, one physical slide scanned again;
 * - possible: the whole picture lines up (or film is borderline): the same image, but
 *   perhaps a duplicate slide made from it, or one scan out of focus. Always a person's call;
 * - similar / different: context only.
 */

export const FAR_DETECTOR_VERSION = 1;
export const HASH_THRESHOLD = 18;
/** Pairs this close in sequence were compared as neighbors in Stage B. */
export const MIN_GAP = DEFAULT_WINDOW + 1;
export const FAR_THRESHOLDS = { rescan: { film: 0.5 }, possible: { film: 0.2, peak: 0.7 } };

export type FarClass = 'rescan' | 'possible' | 'similar' | 'different';
export const FAR_CLASSES: FarClass[] = ['rescan', 'possible', 'similar', 'different'];

export function classifyFar(s: { film: number | null; peak: number }): FarClass {
  if (s.film === null) return 'different';
  if (s.film >= FAR_THRESHOLDS.rescan.film) return 'rescan';
  if (s.film >= FAR_THRESHOLDS.possible.film || s.peak >= FAR_THRESHOLDS.possible.peak) return 'possible';
  return 'similar';
}

interface CaptureRow {
  capture_id: string;
  sequence_number: number;
  batch_id: string;
  jpeg_sha256: string;
  relative_path: string;
  corners_json: string;
  normalized: Uint8Array;
  phash8: Uint8Array;
}

export interface FarCandidate {
  i: number;
  j: number;
  distance: number;
  orientation: Orientation;
  /** Other orientations within a few bits of the best, also tried. */
  alternatives: Orientation[];
}

const POPCOUNT = (() => {
  const table = new Uint8Array(256);
  for (let i = 1; i < 256; i++) table[i] = (i & 1) + table[i >> 1]!;
  return table;
})();

/** Hash candidates among far-apart captures. `hashes[k]` is the 64-byte (8 orientations) hash. */
export function findFarCandidates(sequences: number[], hashes: Uint8Array[], threshold = HASH_THRESHOLD, minGap = MIN_GAP): FarCandidate[] {
  const result: FarCandidate[] = [];
  const distances = new Array<number>(8);
  for (let i = 0; i < hashes.length; i++) {
    const a = hashes[i]!;
    for (let j = i + 1; j < hashes.length; j++) {
      if (Math.abs(sequences[j]! - sequences[i]!) < minGap) continue;
      const b = hashes[j]!;
      let best = 64;
      for (let o = 0; o < 8; o++) {
        let d = 0;
        for (let k = 0; k < 8; k++) d += POPCOUNT[a[k]! ^ b[o * 8 + k]!]!;
        distances[o] = d;
        if (d < best) best = d;
      }
      if (best > threshold) continue;
      const order = ORIENTATIONS.map((o, k) => ({ o, d: distances[k]! })).sort((x, y) => x.d - y.d);
      result.push({
        i,
        j,
        distance: best,
        orientation: order[0]!.o,
        alternatives: order.slice(1).filter((x) => x.d <= best + 4).map((x) => x.o)
      });
    }
  }
  return result;
}

export interface FarRunOptions {
  sourceRoot: string;
  threshold?: number;
  force?: boolean;
  onProgress?: (done: number, total: number, verified: number) => void;
}

export interface FarRunResult {
  captures: number;
  candidates: number;
  computed: number;
  skipped: number;
  verified: number;
  errors: string[];
  seconds: number;
  byClass: Record<FarClass, number>;
}

/** A small cache of high-resolution images; far pairs revisit captures in no particular order. */
class HiresCache {
  private readonly items = new Map<number, Promise<HiresImage>>();
  constructor(private readonly limit: number, private readonly load: (index: number) => Promise<HiresImage>) {}
  get(index: number): Promise<HiresImage> {
    let item = this.items.get(index);
    if (item) {
      this.items.delete(index);
    } else {
      item = this.load(index);
      if (this.items.size >= this.limit) this.items.delete(this.items.keys().next().value!);
    }
    this.items.set(index, item);
    return item;
  }
  drop(index: number): void {
    this.items.delete(index);
  }
}

export async function runFarSearch(db: Db, options: FarRunOptions): Promise<FarRunResult> {
  const started = Date.now();
  const captures = allRows<CaptureRow>(
    db,
    `SELECT c.capture_id, c.sequence_number, c.batch_id, cf.jpeg_sha256, f.relative_path, cf.corners_json, cf.normalized, cf.phash8
       FROM captures c
       JOIN capture_features cf ON cf.capture_id = c.capture_id
       JOIN files f ON f.file_id = cf.jpeg_file_id
      WHERE cf.normalized IS NOT NULL AND cf.phash8 IS NOT NULL AND cf.corners_json IS NOT NULL AND c.sequence_number IS NOT NULL
      ORDER BY c.sequence_number, c.capture_id`
  );
  const candidates = findFarCandidates(
    captures.map((c) => c.sequence_number),
    captures.map((c) => c.phash8),
    options.threshold ?? HASH_THRESHOLD
  );
  const existing = new Set(
    allRows<{ key: string }>(
      db,
      `SELECT capture_a || '|' || capture_b || '|' || jpeg_sha256_a || '|' || jpeg_sha256_b || '|' || feature_version AS key
         FROM far_pairs WHERE detector_version = ?`,
      FAR_DETECTOR_VERSION
    ).map((r) => r.key)
  );
  const insert = db.prepare(
    `INSERT INTO far_pairs (capture_a, capture_b, detector_version, sequence_gap, same_batch, jpeg_sha256_a, jpeg_sha256_b, feature_version,
       orientation, hash_distance, rotation, dx, dy, peak, ncc, detail, overlap, coarse_tiles, film, film_tiles, class, computed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(capture_a, capture_b, detector_version) DO UPDATE SET
       sequence_gap = excluded.sequence_gap, same_batch = excluded.same_batch, jpeg_sha256_a = excluded.jpeg_sha256_a,
       jpeg_sha256_b = excluded.jpeg_sha256_b, feature_version = excluded.feature_version, orientation = excluded.orientation,
       hash_distance = excluded.hash_distance, rotation = excluded.rotation, dx = excluded.dx, dy = excluded.dy, peak = excluded.peak,
       ncc = excluded.ncc, detail = excluded.detail, overlap = excluded.overlap, coarse_tiles = excluded.coarse_tiles,
       film = excluded.film, film_tiles = excluded.film_tiles, class = excluded.class, computed_at = excluded.computed_at`
  );

  const hires = new HiresCache(24, (index) => {
    const c = captures[index]!;
    return loadHires(options.sourceRoot, c.relative_path, c.jpeg_sha256, JSON.parse(c.corners_json) as Point[]);
  });

  let computed = 0;
  let skipped = 0;
  let verified = 0;
  const errors: string[] = [];
  let prepared = null as { index: number; image: ReturnType<typeof prepare> } | null;
  const pending: Array<() => void> = [];
  const flush = () => transaction(db, () => pending.splice(0).forEach((write) => write()));
  for (const [n, candidate] of candidates.entries()) {
    const a = captures[candidate.i]!;
    const b = captures[candidate.j]!;
    const key = `${a.capture_id}|${b.capture_id}|${a.jpeg_sha256}|${b.jpeg_sha256}|${FEATURE_VERSION}`;
    if (!options.force && existing.has(key)) {
      skipped++;
    } else {
      if (prepared?.index !== candidate.i) prepared = { index: candidate.i, image: prepare(a.normalized, NORMALIZED_N) };
      let best: AlignedComparison | null = null;
      for (const orientation of [candidate.orientation, ...candidate.alternatives]) {
        const result = compareAligned(prepared.image, b.normalized, orientation);
        if (!best || result.detail + result.peak > best.detail + best.peak) best = result;
      }
      const s = best!;
      let film: number | null = null;
      let filmTiles: number | null = null;
      if (isCandidate(s)) {
        try {
          const result = compareFilm(await hires.get(candidate.i), await hires.get(candidate.j), s);
          film = result.film;
          filmTiles = result.filmTiles;
          verified++;
        } catch (error) {
          errors.push(`${a.relative_path} / ${b.relative_path}: ${error instanceof Error ? error.message : String(error)}`);
          hires.drop(candidate.i);
          hires.drop(candidate.j);
        }
      }
      // A candidate that could not be verified stays in review rather than looking unrelated.
      const farClass: FarClass = isCandidate(s) && film === null ? 'possible' : classifyFar({ film, peak: s.peak });
      const now = new Date().toISOString();
      const round4 = (v: number) => Math.round(v * 10000) / 10000;
      pending.push(() =>
        insert.run(
          a.capture_id, b.capture_id, FAR_DETECTOR_VERSION, b.sequence_number - a.sequence_number, a.batch_id === b.batch_id ? 1 : 0,
          a.jpeg_sha256, b.jpeg_sha256, FEATURE_VERSION, s.orientation, candidate.distance, s.rotation, round4(s.dx), round4(s.dy),
          round4(s.peak), round4(s.ncc), round4(s.detail), round4(s.overlap), round4(s.tilesMatching),
          film === null ? null : round4(film), filmTiles === null ? null : round4(filmTiles), farClass, now
        )
      );
      computed++;
      if (pending.length >= 200) flush();
    }
    options.onProgress?.(n + 1, candidates.length, verified);
  }
  flush();

  const byClass = Object.fromEntries(FAR_CLASSES.map((c) => [c, 0])) as Record<FarClass, number>;
  for (const row of allRows<{ class: FarClass; n: number }>(db, 'SELECT class, COUNT(*) AS n FROM far_pairs WHERE detector_version = ? GROUP BY class', FAR_DETECTOR_VERSION)) {
    byClass[row.class] = row.n;
  }
  return { captures: captures.length, candidates: candidates.length, computed, skipped, verified, errors, seconds: (Date.now() - started) / 1000, byClass };
}
