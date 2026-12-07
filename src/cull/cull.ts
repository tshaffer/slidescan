import type { Db } from '../db.js';
import { allRows, oneRow, transaction } from '../db.js';
import { setSettings } from '../decisions/decisions.js';
import { newActionId, newEventId } from '../ids.js';
import { isOrientation, mirrorShown, turn, type Orientation } from '../process/orientation.js';
import { getSettings } from '../process/settings.js';

/**
 * Culling: for each slide kept in Phase 2 and rendered in Phase 3, the user decides
 * Keep (import), Discard (don't import) or Pending, with one or both reasons:
 *   tone    — import if exposure / lighting / contrast can be improved;
 *   cleanup — import if dust / scratches / pitting can be corrected.
 * Every slide starts Not reviewed. Discard only records the choice: no file is touched.
 *
 * Like Phase 2 decisions, every change is an action of events that store the state before
 * them, so undo and redo write new events that restore a state; nothing is deleted. The log
 * is separate from decision_actions, so undo here never reaches Phase 2 or Phase 3 work.
 *
 * Orientation fixes (R, M) are made here too. They change the Phase 3 orientation setting
 * (process_settings, through the decision log, as the Process view did), and are also
 * recorded in this log so Z / ⇧Z here undo them with everything else. The processed JPEG is
 * not touched: the slide is "orientation changed" until `process-render` renders it again.
 */

export type CullStatus = 'unreviewed' | 'keep' | 'discard' | 'pending';
export const CULL_STATUSES: CullStatus[] = ['unreviewed', 'keep', 'discard', 'pending'];
export type CullOp = 'keep' | 'discard' | 'unreviewed' | 'tone' | 'cleanup';
export const CULL_OPS: CullOp[] = ['keep', 'discard', 'unreviewed', 'tone', 'cleanup'];

export interface CullState {
  captureId: string;
  status: CullStatus;
  tone: boolean;
  cleanup: boolean;
}

export interface CullItem extends CullState {
  batch: string;
  stem: string;
  sequence: number | null;
  /** The processed JPEG: path relative to the processed folder, its SHA-256 and size. */
  outputPath: string;
  outputSha: string;
  width: number;
  height: number;
  /** The orientation the slide will be rendered in (the person's setting). */
  orientation: Orientation;
  /** The orientation the processed JPEG was rendered in. Different: render again. */
  renderedOrientation: Orientation;
}

export type OrientOp = 'cw' | 'ccw' | 'half' | 'mirror';
export const ORIENT_OPS: OrientOp[] = ['cw', 'ccw', 'half', 'mirror'];

/** The person's orientation setting, as recorded before and after a change. */
interface OrientSetting {
  orientation: Orientation | null;
  confirmed: boolean;
  unclear: boolean;
}

export interface OrientChange {
  captureId: string;
  /** The orientation it will now be rendered in. */
  orientation: Orientation;
}

export interface CullResult {
  actionId: string;
  kind: 'do' | 'undo' | 'redo';
  changed: CullState[];
  oriented: OrientChange[];
}

export class CullError extends Error {}

const unreviewed = (captureId: string): CullState => ({ captureId, status: 'unreviewed', tone: false, cleanup: false });

interface StateRow {
  capture_id: string;
  status: CullStatus;
  tone: number;
  cleanup: number;
}
const fromRow = (r: StateRow): CullState => ({ captureId: r.capture_id, status: r.status, tone: r.tone === 1, cleanup: r.cleanup === 1 });

export function getCullState(db: Db, captureId: string): CullState {
  const r = oneRow<StateRow>(db, 'SELECT capture_id, status, tone, cleanup FROM cull_state WHERE capture_id = ?', captureId);
  return r ? fromRow(r) : unreviewed(captureId);
}

/** The slides being culled: kept in Phase 2, with a processed output. In scan order. */
export function cullItems(db: Db): CullItem[] {
  return allRows<{
    capture_id: string;
    batch: string;
    stem: string;
    sequence_number: number | null;
    output_path: string;
    output_sha256: string;
    width: number;
    height: number;
    orientation: number | null;
    rendered_orientation: number | null;
    status: CullStatus | null;
    tone: number | null;
    cleanup: number | null;
  }>(
    db,
    `SELECT c.capture_id, b.relative_path AS batch, c.stem_key AS stem, c.sequence_number,
            o.output_path, o.output_sha256, o.width, o.height, ps.orientation,
            json_extract(o.settings_json, '$.orientation') AS rendered_orientation, s.status, s.tone, s.cleanup
       FROM captures c
       JOIN batches b ON b.batch_id = c.batch_id
       JOIN capture_decisions d ON d.capture_id = c.capture_id AND d.decision = 'keep'
       JOIN processed_outputs o ON o.capture_id = c.capture_id
       LEFT JOIN process_settings ps ON ps.capture_id = c.capture_id
       LEFT JOIN cull_state s ON s.capture_id = c.capture_id
      ORDER BY c.sequence_number, b.relative_path, c.stem_key`
  ).map((r) => {
    const rendered: Orientation = isOrientation(r.rendered_orientation) ? r.rendered_orientation : 1;
    return {
      captureId: r.capture_id,
      batch: r.batch,
      stem: r.stem,
      sequence: r.sequence_number,
      outputPath: r.output_path,
      outputSha: r.output_sha256,
      width: r.width,
      height: r.height,
      status: r.status ?? 'unreviewed',
      tone: r.tone === 1,
      cleanup: r.cleanup === 1,
      // No setting of its own: it follows the suggestion it was rendered with.
      orientation: isOrientation(r.orientation) ? r.orientation : rendered,
      renderedOrientation: rendered
    };
  });
}

function inScope(db: Db, captureId: string): boolean {
  return !!oneRow(
    db,
    `SELECT 1 AS x FROM capture_decisions d JOIN processed_outputs o ON o.capture_id = d.capture_id WHERE d.capture_id = ? AND d.decision = 'keep'`,
    captureId
  );
}

/**
 * What an operation does to the selected slides (all together):
 * - keep / discard / unreviewed: that state, reasons cleared.
 * - tone / cleanup: switches that reason, the same way for every slide: off if every selected
 *   slide already has it, otherwise on. A slide with a reason is Pending; one left with no
 *   reason goes back to Not reviewed. The other reason is kept only if the slide was Pending.
 */
export function planCull(states: CullState[], op: CullOp): CullState[] {
  if (!CULL_OPS.includes(op)) throw new CullError(`Unknown operation: ${String(op)}`);
  if (op === 'keep' || op === 'discard' || op === 'unreviewed') return states.map((s) => ({ captureId: s.captureId, status: op, tone: false, cleanup: false }));
  const has = (s: CullState) => s.status === 'pending' && s[op];
  const turnOn = !states.every(has);
  return states.map((s) => {
    const other = op === 'tone' ? 'cleanup' : 'tone';
    const next = { tone: false, cleanup: false };
    next[op] = turnOn;
    next[other] = s.status === 'pending' && s[other];
    return { captureId: s.captureId, status: next.tone || next.cleanup ? 'pending' : 'unreviewed', ...next };
  });
}

const same = (a: CullState, b: CullState) => a.status === b.status && a.tone === b.tone && a.cleanup === b.cleanup;

function nextSeq(db: Db): number {
  return (oneRow<{ seq: number | null }>(db, 'SELECT MAX(seq) AS seq FROM cull_actions')?.seq ?? 0) + 1;
}

function orientSetting(db: Db, captureId: string): OrientSetting {
  const s = getSettings(db, captureId);
  return { orientation: s.orientation, confirmed: s.orientationConfirmed, unclear: s.orientationUnclear };
}
const sameOrient = (a: OrientSetting, b: OrientSetting) => a.orientation === b.orientation && a.confirmed === b.confirmed && a.unclear === b.unclear;

/** The orientation a slide is rendered in now: its setting, else what its output was rendered with. */
function effectiveOrientation(db: Db, captureId: string): Orientation {
  const own = getSettings(db, captureId).orientation;
  if (own) return own;
  const r = oneRow<{ o: number | null }>(db, "SELECT json_extract(settings_json, '$.orientation') AS o FROM processed_outputs WHERE capture_id = ?", captureId);
  return isOrientation(r?.o) ? r.o : 1;
}

function commit(
  db: Db,
  states: CullState[],
  kind: CullResult['kind'],
  target: string | null,
  label: string,
  orients: Array<{ captureId: string; setting: OrientSetting }> = []
): CullResult | null {
  const now = new Date().toISOString();
  const changed = states.filter((s) => !same(s, getCullState(db, s.captureId)));
  const orientChanged = orients.filter((o) => !sameOrient(o.setting, orientSetting(db, o.captureId)));
  if (!changed.length && !orientChanged.length) return null;
  const actionId = newActionId();
  db.prepare('INSERT INTO cull_actions (action_id, seq, kind, target_action_id, label, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(actionId, nextSeq(db), kind, target, label, now);
  if (orientChanged.length) {
    const prev = new Map(orientChanged.map((o) => [o.captureId, orientSetting(db, o.captureId)]));
    // The setting itself, through the decision log (joins this transaction).
    setSettings(
      db,
      orientChanged.map((o) => ({ captureId: o.captureId, patch: { orientation: o.setting.orientation, orientationConfirmed: o.setting.confirmed, orientationUnclear: o.setting.unclear } })),
      { label: `cull: ${label}` }
    );
    for (const o of orientChanged) {
      db.prepare('INSERT INTO cull_orient_events (event_id, action_id, capture_id, orient_json, prev_orient_json, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        newEventId(), actionId, o.captureId, JSON.stringify(o.setting), JSON.stringify(prev.get(o.captureId)), now
      );
    }
  }
  for (const s of changed) {
    const prev = getCullState(db, s.captureId);
    const eventId = newEventId();
    db.prepare(
      `INSERT INTO cull_events (event_id, action_id, capture_id, status, tone, cleanup, prev_status, prev_tone, prev_cleanup, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(eventId, actionId, s.captureId, s.status, s.tone ? 1 : 0, s.cleanup ? 1 : 0, prev.status, prev.tone ? 1 : 0, prev.cleanup ? 1 : 0, now);
    if (s.status === 'unreviewed') db.prepare('DELETE FROM cull_state WHERE capture_id = ?').run(s.captureId);
    else
      db.prepare(
        `INSERT INTO cull_state (capture_id, status, tone, cleanup, event_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(capture_id) DO UPDATE SET status = excluded.status, tone = excluded.tone, cleanup = excluded.cleanup,
           event_id = excluded.event_id, updated_at = excluded.updated_at`
      ).run(s.captureId, s.status, s.tone ? 1 : 0, s.cleanup ? 1 : 0, eventId, now);
  }
  return { actionId, kind, changed, oriented: orientChanged.map((o) => ({ captureId: o.captureId, orientation: effectiveOrientation(db, o.captureId) })) };
}

const OP_LABEL: Record<CullOp, string> = { keep: 'keep', discard: 'discard', unreviewed: 'not reviewed', tone: 'pending: tone', cleanup: 'pending: cleanup' };

/** Apply an operation to one or more slides as one action (one undo). Null if nothing changed. */
export function applyCull(db: Db, captureIds: string[], op: CullOp): CullResult | null {
  const ids = [...new Set(captureIds)];
  if (!ids.length) throw new CullError('No slides selected');
  return transaction(db, () => {
    for (const id of ids) if (!inScope(db, id)) throw new CullError(`Not a slide being culled: ${String(id).slice(0, 80)}`);
    const next = planCull(ids.map((id) => getCullState(db, id)), op);
    return commit(db, next, 'do', null, ids.length === 1 ? OP_LABEL[op] : `${OP_LABEL[op]} (${ids.length} slides)`);
  });
}

const ORIENT_LABEL: Record<OrientOp, string> = { cw: 'turn 90° clockwise', ccw: 'turn 90° counterclockwise', half: 'turn 180°', mirror: 'mirror' };

/**
 * Turn or mirror what is shown, for one or more slides as one action (one undo). Each slide
 * turns from its own current orientation. The setting is marked confirmed, as in the Process
 * view. Confirmed settings feed each batch's default orientation, which only slides with no
 * setting of their own follow; so any such slide in the same batch is first pinned to the
 * orientation it was rendered in, and nothing else can turn with it.
 */
export function applyOrientation(db: Db, captureIds: string[], op: OrientOp): CullResult | null {
  if (!ORIENT_OPS.includes(op)) throw new CullError(`Unknown operation: ${String(op)}`);
  const ids = [...new Set(captureIds)];
  if (!ids.length) throw new CullError('No slides selected');
  return transaction(db, () => {
    for (const id of ids) if (!inScope(db, id)) throw new CullError(`Not a slide being culled: ${String(id).slice(0, 80)}`);
    const f = (o: Orientation): Orientation => (op === 'cw' ? turn(o, 90) : op === 'ccw' ? turn(o, -90) : op === 'half' ? turn(o, 180) : mirrorShown(o));
    const orients = ids.map((captureId) => ({ captureId, setting: { orientation: f(effectiveOrientation(db, captureId)), confirmed: true, unclear: false } }));
    const unpinned = allRows<{ capture_id: string }>(
      db,
      `SELECT o.capture_id FROM processed_outputs o JOIN captures c ON c.capture_id = o.capture_id
        LEFT JOIN process_settings ps ON ps.capture_id = o.capture_id
        WHERE (ps.orientation IS NULL) AND c.batch_id IN (SELECT batch_id FROM captures WHERE capture_id IN (${ids.map(() => '?').join(', ')}))`,
      ...ids
    ).filter((r) => !ids.includes(r.capture_id));
    for (const r of unpinned) {
      // Without a setting, a confirmed slide can only be "no clear up", which is never a label.
      orients.push({ captureId: r.capture_id, setting: { ...orientSetting(db, r.capture_id), orientation: effectiveOrientation(db, r.capture_id) } });
    }
    return commit(db, [], 'do', null, ids.length === 1 ? ORIENT_LABEL[op] : `${ORIENT_LABEL[op]} (${ids.length} slides)`, orients);
  });
}

// ---- Undo / redo ----

function stacks(db: Db): { undo: string[]; redo: string[] } {
  const undo: string[] = [];
  let redo: string[] = [];
  for (const a of allRows<{ action_id: string; kind: CullResult['kind']; target_action_id: string | null }>(db, 'SELECT action_id, kind, target_action_id FROM cull_actions ORDER BY seq')) {
    if (a.kind === 'do') {
      undo.push(a.action_id);
      redo = [];
    } else if (a.kind === 'undo') {
      const i = undo.lastIndexOf(a.target_action_id!);
      if (i >= 0) undo.splice(i, 1);
      redo.push(a.target_action_id!);
    } else {
      const i = redo.lastIndexOf(a.target_action_id!);
      if (i >= 0) redo.splice(i, 1);
      undo.push(a.action_id);
    }
  }
  return { undo, redo };
}

export function cullUndoAvailability(db: Db): { canUndo: boolean; canRedo: boolean } {
  const { undo, redo } = stacks(db);
  return { canUndo: undo.length > 0, canRedo: redo.length > 0 };
}

function restore(db: Db, actionId: string, which: 'before' | 'after', kind: 'undo' | 'redo'): CullResult {
  const events = allRows<{ capture_id: string; status: CullStatus; tone: number; cleanup: number; prev_status: CullStatus; prev_tone: number; prev_cleanup: number }>(
    db,
    'SELECT capture_id, status, tone, cleanup, prev_status, prev_tone, prev_cleanup FROM cull_events WHERE action_id = ? ORDER BY rowid',
    actionId
  );
  const orientEvents = allRows<{ capture_id: string; orient_json: string; prev_orient_json: string }>(
    db,
    'SELECT capture_id, orient_json, prev_orient_json FROM cull_orient_events WHERE action_id = ? ORDER BY rowid',
    actionId
  );
  const label = oneRow<{ label: string | null }>(db, 'SELECT label FROM cull_actions WHERE action_id = ?', actionId)?.label ?? 'change';
  return transaction(db, () => {
    const states = events.map((e) =>
      which === 'before'
        ? { captureId: e.capture_id, status: e.prev_status, tone: e.prev_tone === 1, cleanup: e.prev_cleanup === 1 }
        : { captureId: e.capture_id, status: e.status, tone: e.tone === 1, cleanup: e.cleanup === 1 }
    );
    const orients = orientEvents.map((e) => ({ captureId: e.capture_id, setting: JSON.parse(which === 'before' ? e.prev_orient_json : e.orient_json) as OrientSetting }));
    const result = commit(db, states, kind, actionId, `${kind}: ${label}`, orients);
    if (result) return result;
    // Already in that state: still record the step so the stacks move on.
    const id = newActionId();
    db.prepare('INSERT INTO cull_actions (action_id, seq, kind, target_action_id, label, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      id, nextSeq(db), kind, actionId, `${kind}: ${label}`, new Date().toISOString()
    );
    return { actionId: id, kind, changed: [], oriented: [] };
  });
}

export function undoCull(db: Db): CullResult | null {
  const target = stacks(db).undo.at(-1);
  return target ? restore(db, target, 'before', 'undo') : null;
}

export function redoCull(db: Db): CullResult | null {
  const target = stacks(db).redo.at(-1);
  return target ? restore(db, target, 'after', 'redo') : null;
}

// ---- Place (resume) ----

export interface CullPlace {
  view: string | null;
  captureId: string | null;
  filters: unknown;
}

export function saveCullPlace(db: Db, place: CullPlace): void {
  db.prepare(
    `INSERT INTO cull_place (id, view, capture_id, filters_json, updated_at) VALUES (1, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET view = excluded.view, capture_id = excluded.capture_id, filters_json = excluded.filters_json, updated_at = excluded.updated_at`
  ).run(place.view, place.captureId, place.filters === undefined ? null : JSON.stringify(place.filters), new Date().toISOString());
}

export function loadCullPlace(db: Db): CullPlace | null {
  const r = oneRow<{ view: string | null; capture_id: string | null; filters_json: string | null }>(db, 'SELECT view, capture_id, filters_json FROM cull_place WHERE id = 1');
  if (!r) return null;
  let filters: unknown = null;
  try {
    filters = r.filters_json ? JSON.parse(r.filters_json) : null;
  } catch {
    filters = null;
  }
  return { view: r.view, captureId: r.capture_id, filters };
}

// ---- Counts ----

export interface CullCounts {
  total: number;
  reviewed: number;
  unreviewed: number;
  keep: number;
  discard: number;
  pending: number;
  tone: number;
  cleanup: number;
  both: number;
}

export function cullCounts(items: CullState[]): CullCounts {
  const c: CullCounts = { total: items.length, reviewed: 0, unreviewed: 0, keep: 0, discard: 0, pending: 0, tone: 0, cleanup: 0, both: 0 };
  for (const s of items) {
    c[s.status]++;
    if (s.status !== 'unreviewed') c.reviewed++;
    if (s.status === 'pending') {
      if (s.tone) c.tone++;
      if (s.cleanup) c.cleanup++;
      if (s.tone && s.cleanup) c.both++;
    }
  }
  return c;
}
