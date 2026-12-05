import type { Db } from '../db.js';
import { allRows } from '../db.js';
import type { Decision } from '../decisions/decisions.js';
import { DETECTOR_VERSION } from '../duplicates/neighbors.js';
import { FAR_DETECTOR_VERSION } from '../duplicates/collection.js';

/**
 * Jam groups for the Duplicates view: captures joined by neighbor pairs that are
 * `repeat` or `possible`, minus pairs the user said are different (calibration
 * label 'different', or a 'not-same-slide' verdict), plus pairs the user confirmed
 * as the same slide. Derived on every request, so decisions never depend on it.
 */

export interface GroupMember {
  captureId: string;
  batch: string;
  stem: string;
  sequence: number;
  decision: Decision;
  duplicateOf: string | null;
  reason: string | null;
  note: string | null;
  /** Slide area: 'ok' | 'low-confidence' | ... */
  areaStatus: string | null;
  areaFlags: string[];
  touchesFrame: string[];
  sharpness: number | null;
  meanLuma: number | null;
  clippedShadows: number | null;
  clippedHighlights: number | null;
  /** Deskewed slide size at full resolution. */
  slideWidth: number | null;
  slideHeight: number | null;
  /** Position relative to the group's first member, so views can be synchronized. */
  align: { orientation: string; dx: number; dy: number; via: number } | null;
}

export interface GroupPair {
  a: string;
  b: string;
  class: string;
  film: number | null;
  peak: number;
  label: string | null;
  verdict: string | null;
}

export interface JamGroup {
  /** The first member's capture id. */
  id: string;
  members: GroupMember[];
  pairs: GroupPair[];
  suggestedKeeper: string;
  suggestionReasons: Record<string, string>;
  resolved: boolean;
}

interface PairRow {
  capture_a: string;
  capture_b: string;
  class: string;
  film: number | null;
  peak: number;
  dx: number;
  dy: number;
  orientation: string;
  label: string | null;
  verdict: string | null;
}

interface MemberRow {
  capture_id: string;
  batch: string;
  stem: string;
  sequence_number: number;
  decision: Decision | null;
  duplicate_of: string | null;
  reason: string | null;
  note: string | null;
  status: string | null;
  flags_json: string | null;
  touches_frame_json: string | null;
  sharpness: number | null;
  mean_luma: number | null;
  clipped_shadows_pct: number | null;
  clipped_highlights_pct: number | null;
  slide_width: number | null;
  slide_height: number | null;
}

function components(edges: Array<[string, string]>): string[][] {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    while (parent.get(x) !== x) {
      parent.set(x, parent.get(parent.get(x)!)!);
      x = parent.get(x)!;
    }
    return x;
  };
  for (const [a, b] of edges) {
    if (!parent.has(a)) parent.set(a, a);
    if (!parent.has(b)) parent.set(b, b);
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb);
  }
  const groups = new Map<string, string[]>();
  for (const id of parent.keys()) groups.set(find(id), [...(groups.get(find(id)) ?? []), id]);
  return [...groups.values()].filter((g) => g.length > 1);
}

/**
 * Keeper suggestion (approved decision 1): completeness first (whole slide inside the
 * frame, slide area found cleanly), then sharpness, then exposure. Advisory only.
 */
export function suggestKeeper(members: GroupMember[]): { keeper: string; reasons: Record<string, string> } {
  const maxSharp = Math.max(1e-9, ...members.map((m) => m.sharpness ?? 0));
  const scored = members.map((m) => {
    const complete = m.touchesFrame.length === 0 && m.areaStatus === 'ok';
    const clipped = (m.clippedShadows ?? 0) + (m.clippedHighlights ?? 0);
    const sharp = (m.sharpness ?? 0) / maxSharp;
    const score = (complete ? 10 : 0) + sharp - Math.min(1, clipped / 20) * 0.5;
    const parts = [complete ? 'whole slide in frame' : m.touchesFrame.length ? `touches frame (${m.touchesFrame.join(', ')})` : 'slide area uncertain'];
    parts.push(sharp >= 0.9995 ? 'sharpest' : `sharpness ${Math.min(99, Math.round(sharp * 100))}% of sharpest`);
    if (clipped >= 1) parts.push(`${clipped.toFixed(1)}% clipped`);
    return { id: m.captureId, sequence: m.sequence, score, reason: parts.join(', ') };
  });
  scored.sort((x, y) => y.score - x.score || x.sequence - y.sequence);
  return { keeper: scored[0]!.id, reasons: Object.fromEntries(scored.map((s) => [s.id, s.reason])) };
}

/** Offsets of each member relative to the first, by breadth-first search over the group's pairs. */
function alignments(memberIds: string[], pairs: PairRow[]): Map<string, GroupMember['align']> {
  const result = new Map<string, GroupMember['align']>();
  const reference = memberIds[0]!;
  result.set(reference, { orientation: 'r0', dx: 0, dy: 0, via: 0 });
  const queue = [reference];
  while (queue.length) {
    const from = queue.shift()!;
    const base = result.get(from)!;
    for (const p of pairs) {
      // A(u) ≈ B(u − d): a point at u in A is at u − d in B.
      let to: string, dx: number, dy: number;
      if (p.capture_a === from) [to, dx, dy] = [p.capture_b, p.dx, p.dy];
      else if (p.capture_b === from) [to, dx, dy] = [p.capture_a, -p.dx, -p.dy];
      else continue;
      if (result.has(to) || !base) continue;
      // Offsets only compose for captures in the same orientation; turned ones are shown turned, not offset.
      const turned = p.orientation !== 'r0' || base.orientation !== 'r0';
      result.set(to, turned ? { orientation: p.capture_a === from ? p.orientation : 'r0', dx: 0, dy: 0, via: base.via + 1 } : { orientation: 'r0', dx: base.dx + dx, dy: base.dy + dy, via: base.via + 1 });
      queue.push(to);
    }
  }
  return result;
}

export function loadJamGroups(db: Db, detectorVersion = DETECTOR_VERSION): JamGroup[] {
  const pairs = allRows<PairRow>(
    db,
    `SELECT p.capture_a, p.capture_b, p.class, p.film, p.peak, p.dx, p.dy, p.orientation, l.label, v.verdict
       FROM pair_scores p
       LEFT JOIN calibration_labels l ON l.capture_a = p.capture_a AND l.capture_b = p.capture_b
       LEFT JOIN relation_verdicts v ON v.capture_a = MIN(p.capture_a, p.capture_b) AND v.capture_b = MAX(p.capture_a, p.capture_b)
      WHERE p.detector_version = ?`,
    detectorVersion
  );
  // Confirmed same-slide verdicts join a jam group only between neighbors; rescans confirmed
  // in the Rescans view stay out of jam groups (approved decision 10: no silent merging).
  const linked = pairs.filter(
    (p) => p.verdict === 'same-slide' || ((p.class === 'repeat' || p.class === 'possible') && p.label !== 'different' && p.verdict !== 'not-same-slide' && p.verdict !== 'keep-both')
  );
  const groups = components(linked.map((p) => [p.capture_a, p.capture_b] as [string, string]));
  return buildGroups(db, groups, pairs, (members) => members.every((m) => m.decision !== 'undecided'));
}

/** Members, alignment and keeper suggestion for each set of capture ids. */
function buildGroups(db: Db, groups: string[][], pairs: PairRow[], isResolved: (members: GroupMember[]) => boolean): JamGroup[] {
  if (!groups.length) return [];

  const ids = groups.flat();
  const members = new Map(
    allRows<MemberRow>(
      db,
      `SELECT c.capture_id, b.relative_path AS batch, c.stem_key AS stem, c.sequence_number,
              d.decision, d.duplicate_of, d.reason, d.note,
              f.status, f.flags_json, f.touches_frame_json, f.sharpness, f.mean_luma, f.clipped_shadows_pct, f.clipped_highlights_pct,
              f.slide_width, f.slide_height
         FROM captures c
         JOIN batches b ON b.batch_id = c.batch_id
         LEFT JOIN capture_decisions d ON d.capture_id = c.capture_id
         LEFT JOIN capture_features f ON f.capture_id = c.capture_id
        WHERE c.capture_id IN (${ids.map(() => '?').join(',')})`,
      ...ids
    ).map((r) => [r.capture_id, r])
  );

  return groups
    .map((memberIds) => {
      const rows = memberIds.map((id) => members.get(id)!).sort((x, y) => x.sequence_number - y.sequence_number);
      const ordered = rows.map((r) => r.capture_id);
      const inGroup = new Set(ordered);
      const groupPairs = pairs.filter((p) => inGroup.has(p.capture_a) && inGroup.has(p.capture_b));
      const align = alignments(ordered, groupPairs.filter((p) => p.class === 'repeat' || p.class === 'rescan' || p.class === 'possible'));
      const list: GroupMember[] = rows.map((r) => ({
        captureId: r.capture_id,
        batch: r.batch,
        stem: r.stem,
        sequence: r.sequence_number,
        decision: r.decision ?? 'undecided',
        duplicateOf: r.duplicate_of,
        reason: r.reason,
        note: r.note,
        areaStatus: r.status,
        areaFlags: r.flags_json ? (JSON.parse(r.flags_json) as string[]) : [],
        touchesFrame: r.touches_frame_json ? (JSON.parse(r.touches_frame_json) as string[]) : [],
        sharpness: r.sharpness,
        meanLuma: r.mean_luma,
        clippedShadows: r.clipped_shadows_pct,
        clippedHighlights: r.clipped_highlights_pct,
        slideWidth: r.slide_width,
        slideHeight: r.slide_height,
        align: align.get(r.capture_id) ?? null
      }));
      const suggestion = suggestKeeper(list);
      return {
        id: ordered[0]!,
        members: list,
        pairs: groupPairs
          .filter((p) => p.class === 'repeat' || p.class === 'rescan' || p.class === 'possible' || p.label || p.verdict)
          .map((p) => ({ a: p.capture_a, b: p.capture_b, class: p.class, film: p.film, peak: p.peak, label: p.label, verdict: p.verdict })),
        suggestedKeeper: suggestion.keeper,
        suggestionReasons: suggestion.reasons,
        resolved: isResolved(list)
      };
    })
    .sort((x, y) => x.members[0]!.sequence - y.members[0]!.sequence);
}

// ---- Rescans (Stage F) ----

/**
 * Rescan groups: the same image found more than 4 captures apart (another batch, or
 * later in the same one), from `far_pairs` classed rescan or possible.
 *
 * A capture marked Duplicate is represented by its keeper, so a rescan of a jammed
 * slide shows once, next to the copy that is kept. A pair is settled, and drops out,
 * when both sides already lead to the same keeper or the user said "not the same
 * slide" or "keep both" for it. So every group listed still needs a decision.
 */
export function loadRescanGroups(db: Db, detectorVersion = FAR_DETECTOR_VERSION): JamGroup[] {
  const far = allRows<PairRow>(
    db,
    `SELECT p.capture_a, p.capture_b, p.class, p.film, p.peak, p.dx, p.dy, p.orientation, NULL AS label, v.verdict
       FROM far_pairs p
       LEFT JOIN relation_verdicts v ON v.capture_a = MIN(p.capture_a, p.capture_b) AND v.capture_b = MAX(p.capture_a, p.capture_b)
      WHERE p.detector_version = ? AND p.class IN ('rescan', 'possible')`,
    detectorVersion
  );
  if (!far.length) return [];
  const keeperOf = new Map(
    allRows<{ capture_id: string; duplicate_of: string }>(db, `SELECT capture_id, duplicate_of FROM capture_decisions WHERE decision = 'duplicate'`).map((r) => [
      r.capture_id,
      r.duplicate_of
    ])
  );
  const verdicts = new Map(
    allRows<{ capture_a: string; capture_b: string; verdict: string }>(db, 'SELECT capture_a, capture_b, verdict FROM relation_verdicts').map((v) => [
      `${v.capture_a}|${v.capture_b}`,
      v.verdict
    ])
  );
  const verdictOf = (x: string, y: string) => verdicts.get(x < y ? `${x}|${y}` : `${y}|${x}`);
  const settled = (v: string | undefined) => v === 'not-same-slide' || v === 'keep-both';
  const represent = (id: string) => keeperOf.get(id) ?? id;

  const edges: Array<[string, string]> = [];
  const shown: PairRow[] = [];
  for (const p of far) {
    const a = represent(p.capture_a);
    const b = represent(p.capture_b);
    if (a === b || settled(p.verdict ?? undefined) || settled(verdictOf(a, b))) continue;
    edges.push([a, b]);
    // Scores are shown between the members displayed: the representatives.
    shown.push({ ...p, capture_a: a, capture_b: b, ...(a === p.capture_a && b === p.capture_b ? {} : { dx: 0, dy: 0, orientation: 'r0' }) });
  }
  return buildGroups(db, components(edges), shown, () => false);
}

/** A run: at least this many rescan groups between the same two batches at the same sequence offset. */
export const RUN_MIN_GROUPS = 10;
/** Weaker matches than this (unless the film matches) are left for a person even inside a run. */
export const RUN_MIN_PEAK = 0.7;

/**
 * Rescan groups whose suggested keeper can be accepted in bulk: pairs (not larger
 * groups) that belong to a run of slides scanned twice (the same batches, the same
 * sequence offset, RUN_MIN_GROUPS or more times), match strongly (film ≥ 0.5 or
 * peak ≥ RUN_MIN_PEAK), and whose members are Keep or Undecided (a reject or
 * needs-review is never overridden). Everything else stays for review one by one.
 */
export function runGroups(groups: JamGroup[]): JamGroup[] {
  const keyOf = (g: JamGroup) => {
    const [a, b] = [...g.members].sort((x, y) => x.sequence - y.sequence);
    return `${a!.batch}|${b!.batch}|${b!.sequence - a!.sequence}`;
  };
  const pairsOnly = groups.filter((g) => g.members.length === 2);
  const counts = new Map<string, number>();
  for (const g of pairsOnly) counts.set(keyOf(g), (counts.get(keyOf(g)) ?? 0) + 1);
  return pairsOnly.filter((g) => {
    if ((counts.get(keyOf(g)) ?? 0) < RUN_MIN_GROUPS) return false;
    if (!g.members.every((m) => m.decision === 'keep' || m.decision === 'undecided')) return false;
    const film = Math.max(...g.pairs.map((p) => p.film ?? 0));
    const peak = Math.max(...g.pairs.map((p) => p.peak));
    return film >= 0.5 || peak >= RUN_MIN_PEAK;
  });
}
