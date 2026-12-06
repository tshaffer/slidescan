import type { Db } from '../db.js';
import { allRows, oneRow, transaction } from '../db.js';
import { newActionId, newEventId, newSessionId } from '../ids.js';
import { applyPatch, getSettings, sameSettings, writeSettings, type ProcessSettings, type SettingsPatch } from '../process/settings.js';

/**
 * Stage C: the user's decisions about captures.
 *
 * Every change is an action (one keystroke) made of events (one per capture or
 * pair it changed). Events are never deleted or edited. Each event stores the
 * state before it, so undo and redo write new events that restore a state; the
 * log is a full audit trail and the current-state tables are updated in the
 * same transaction.
 *
 * Integrity, enforced before anything is written:
 * - A Duplicate points to a capture that is not itself Duplicate or Reject.
 *   Pointing at a Duplicate follows it to its keeper; a capture's own duplicates
 *   follow it when it becomes Duplicate (chains collapse to the final keeper).
 * - A capture others point to can't become Reject, Needs Review or Undecided
 *   unless the caller says what happens to them (KeeperHasDependentsError).
 * - Decisions never reference detection rows: re-running detection changes
 *   suggestions only.
 */

export type Decision = 'keep' | 'reject' | 'duplicate' | 'needs-review' | 'undecided';
export const DECISIONS: Decision[] = ['keep', 'reject', 'duplicate', 'needs-review', 'undecided'];
/**
 * 'keep-both': the same image, reviewed, and both kept (approved decision 3: a duplicate
 * slide made from another is possible, and the user may keep both).
 */
export type Verdict = 'same-slide' | 'not-same-slide' | 'keep-both';

/** Optional quick picks for Reject (approved decision 2); any text is accepted. */
export const REJECT_REASONS = ['Faded/Damaged', 'Poor Photograph', 'Unwanted Subject', 'Other'];

export interface DecisionState {
  capture_id: string;
  decision: Decision;
  duplicate_of: string | null;
  reason: string | null;
  note: string | null;
}

export interface DecisionChange {
  captureId: string;
  decision: Decision;
  duplicateOf?: string;
  reason?: string | null;
  note?: string | null;
}

/** What happens to captures marked Duplicate of one that is no longer a keeper. */
export type DependentsPolicy = 'needs-review' | { moveTo: string };

export interface ActionOptions {
  sessionId?: string;
  label?: string;
  dependents?: DependentsPolicy;
}

export interface ActionResult {
  actionId: string;
  kind: 'do' | 'undo' | 'redo';
  changed: DecisionState[];
  verdicts: Array<{ capture_a: string; capture_b: string; verdict: Verdict | null }>;
  settings: Array<{ capture_id: string; settings: ProcessSettings }>;
}

export class DecisionError extends Error {}

export class KeeperHasDependentsError extends DecisionError {
  constructor(readonly captureId: string, readonly dependents: string[]) {
    super(`${captureId} is the keeper for ${dependents.length} duplicate(s); say whether they move to another keeper or go to Needs Review`);
  }
}

const CAPTURE_ID = /^cap_[0-9a-f-]{36}$/;

/** Ids come from the review API; anything that isn't a capture id (a path, say) is refused. */
export function assertCaptureId(db: Db, id: unknown): string {
  if (typeof id !== 'string' || !CAPTURE_ID.test(id)) throw new DecisionError(`Not a capture id: ${String(id).slice(0, 80)}`);
  if (!oneRow(db, 'SELECT 1 AS x FROM captures WHERE capture_id = ?', id)) throw new DecisionError(`Unknown capture: ${id}`);
  return id;
}

const undecided = (captureId: string): DecisionState => ({ capture_id: captureId, decision: 'undecided', duplicate_of: null, reason: null, note: null });

export function getDecision(db: Db, captureId: string): DecisionState {
  return (
    oneRow<DecisionState>(db, 'SELECT capture_id, decision, duplicate_of, reason, note FROM capture_decisions WHERE capture_id = ?', captureId) ??
    undecided(captureId)
  );
}

export function allDecisions(db: Db): DecisionState[] {
  return allRows<DecisionState>(db, 'SELECT capture_id, decision, duplicate_of, reason, note FROM capture_decisions ORDER BY capture_id');
}

const sameState = (x: DecisionState, y: DecisionState) =>
  x.decision === y.decision && x.duplicate_of === y.duplicate_of && x.reason === y.reason && x.note === y.note;

const pairKey = (a: string, b: string): [string, string] => (a < b ? [a, b] : [b, a]);

/** Planned states for one action, read through to the database. */
class Plan {
  readonly states = new Map<string, DecisionState>();
  readonly verdicts = new Map<string, { capture_a: string; capture_b: string; verdict: Verdict | null }>();
  /** Phase 3 processing settings planned in this action. */
  readonly settings = new Map<string, ProcessSettings>();
  constructor(private readonly db: Db) {}

  getSettings(id: string): ProcessSettings {
    return this.settings.get(id) ?? getSettings(this.db, id);
  }

  setSettings(id: string, s: ProcessSettings): void {
    this.settings.set(id, s);
  }

  get(id: string): DecisionState {
    return this.states.get(id) ?? getDecision(this.db, id);
  }

  set(state: DecisionState): void {
    this.states.set(state.capture_id, state);
  }

  /** Captures currently planned to be Duplicate of `id`. */
  dependentsOf(id: string): string[] {
    const fromDb = allRows<{ capture_id: string }>(this.db, 'SELECT capture_id FROM capture_decisions WHERE duplicate_of = ?', id).map((r) => r.capture_id);
    const ids = new Set([...fromDb, ...[...this.states.values()].filter((s) => s.duplicate_of === id).map((s) => s.capture_id)]);
    return [...ids].filter((d) => this.get(d).duplicate_of === id).sort();
  }

  /** Follow Duplicate references to the capture that is kept. */
  finalKeeper(id: string, changing: string): string {
    const seen = new Set<string>();
    let current = id;
    for (;;) {
      if (current === changing) throw new DecisionError(`${changing} can't be a duplicate of itself (directly or through ${id})`);
      if (seen.has(current)) throw new DecisionError(`Duplicate references loop at ${current}`);
      seen.add(current);
      const state = this.get(current);
      if (state.decision !== 'duplicate' || !state.duplicate_of) break;
      current = state.duplicate_of;
    }
    if (this.get(current).decision === 'reject') throw new DecisionError(`${current} is rejected; it can't be the keeper for a duplicate`);
    return current;
  }

  apply(change: DecisionChange, dependentsPolicy: DependentsPolicy | undefined): void {
    const id = change.captureId;
    const before = this.get(id);
    if (!DECISIONS.includes(change.decision)) throw new DecisionError(`Unknown decision: ${String(change.decision)}`);
    const next: DecisionState = {
      capture_id: id,
      decision: change.decision,
      duplicate_of: null,
      reason: change.reason === undefined ? (change.decision === before.decision ? before.reason : null) : change.reason,
      note: change.note === undefined ? before.note : change.note
    };
    if (change.decision === 'duplicate') {
      if (!change.duplicateOf) throw new DecisionError('A Duplicate needs the capture it duplicates');
      next.duplicate_of = this.finalKeeper(assertCaptureId(this.db, change.duplicateOf), id);
    } else if (change.duplicateOf) {
      throw new DecisionError(`Only a Duplicate refers to another capture (got ${change.decision})`);
    }

    const dependents = this.dependentsOf(id);
    this.set(next);
    if (!dependents.length) return;
    if (next.decision === 'duplicate') {
      for (const d of dependents) this.set({ ...this.get(d), duplicate_of: next.duplicate_of });
      return;
    }
    if (next.decision === 'keep') return;
    if (!dependentsPolicy) {
      this.set(before);
      throw new KeeperHasDependentsError(id, dependents);
    }
    if (dependentsPolicy === 'needs-review') {
      for (const d of dependents) this.set({ ...this.get(d), decision: 'needs-review', duplicate_of: null, reason: 'keeper changed' });
      return;
    }
    const target = assertCaptureId(this.db, dependentsPolicy.moveTo);
    if (target === id) throw new DecisionError('Duplicates must move to a different keeper');
    if (dependents.includes(target)) {
      // One of the duplicates becomes the keeper; the rest point to it.
      this.set({ ...this.get(target), decision: 'keep', duplicate_of: null, reason: null });
      for (const d of dependents) if (d !== target) this.set({ ...this.get(d), duplicate_of: target });
      return;
    }
    const keeper = this.finalKeeper(target, id);
    for (const d of dependents) this.set({ ...this.get(d), duplicate_of: keeper });
  }

  setVerdict(a: string, b: string, verdict: Verdict | null): void {
    const [x, y] = pairKey(a, b);
    if (x === y) throw new DecisionError('A verdict needs two different captures');
    this.verdicts.set(`${x}|${y}`, { capture_a: x, capture_b: y, verdict });
  }
}

function nextSeq(db: Db): number {
  return (oneRow<{ seq: number | null }>(db, 'SELECT MAX(seq) AS seq FROM decision_actions')?.seq ?? 0) + 1;
}

function currentVerdict(db: Db, a: string, b: string): Verdict | null {
  return oneRow<{ verdict: Verdict }>(db, 'SELECT verdict FROM relation_verdicts WHERE capture_a = ? AND capture_b = ?', a, b)?.verdict ?? null;
}

/** Write one action: an event for every capture or pair whose state differs from the database. */
function commit(db: Db, plan: Plan, kind: ActionResult['kind'], target: string | null, options: ActionOptions): ActionResult | null {
  const now = new Date().toISOString();
  const changed = [...plan.states.values()].filter((s) => !sameState(s, getDecision(db, s.capture_id)));
  const verdicts = [...plan.verdicts.values()].filter((v) => v.verdict !== currentVerdict(db, v.capture_a, v.capture_b));
  const settings = [...plan.settings.entries()].filter(([id, st]) => !sameSettings(st, getSettings(db, id))).map(([capture_id, st]) => ({ capture_id, settings: st }));
  if (!changed.length && !verdicts.length && !settings.length) return null;
  const actionId = newActionId();
  db.prepare('INSERT INTO decision_actions (action_id, seq, kind, target_action_id, label, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    actionId, nextSeq(db), kind, target, options.label ?? null, options.sessionId ?? null, now
  );
  for (const state of changed) {
    const prev = getDecision(db, state.capture_id);
    const eventId = newEventId();
    db.prepare(
      `INSERT INTO decision_events (event_id, action_id, capture_id, decision, duplicate_of, reason, note,
         prev_decision, prev_duplicate_of, prev_reason, prev_note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(eventId, actionId, state.capture_id, state.decision, state.duplicate_of, state.reason, state.note, prev.decision, prev.duplicate_of, prev.reason, prev.note, now);
    if (state.decision === 'undecided' && state.reason === null && state.note === null) {
      db.prepare('DELETE FROM capture_decisions WHERE capture_id = ?').run(state.capture_id);
    } else {
      db.prepare(
        `INSERT INTO capture_decisions (capture_id, decision, duplicate_of, reason, note, event_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(capture_id) DO UPDATE SET decision = excluded.decision, duplicate_of = excluded.duplicate_of, reason = excluded.reason,
           note = excluded.note, event_id = excluded.event_id, updated_at = excluded.updated_at`
      ).run(state.capture_id, state.decision, state.duplicate_of, state.reason, state.note, eventId, now);
    }
  }
  for (const v of verdicts) {
    const eventId = newEventId();
    db.prepare('INSERT INTO verdict_events (event_id, action_id, capture_a, capture_b, verdict, prev_verdict, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      eventId, actionId, v.capture_a, v.capture_b, v.verdict, currentVerdict(db, v.capture_a, v.capture_b), now
    );
    if (v.verdict === null) db.prepare('DELETE FROM relation_verdicts WHERE capture_a = ? AND capture_b = ?').run(v.capture_a, v.capture_b);
    else
      db.prepare(
        `INSERT INTO relation_verdicts (capture_a, capture_b, verdict, event_id, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(capture_a, capture_b) DO UPDATE SET verdict = excluded.verdict, event_id = excluded.event_id, updated_at = excluded.updated_at`
      ).run(v.capture_a, v.capture_b, v.verdict, eventId, now);
  }
  for (const { capture_id, settings: st } of settings) {
    const eventId = newEventId();
    db.prepare('INSERT INTO settings_events (event_id, action_id, capture_id, settings_json, prev_json, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      eventId, actionId, capture_id, JSON.stringify(st), JSON.stringify(getSettings(db, capture_id)), now
    );
    writeSettings(db, capture_id, st, eventId, now);
  }
  if (options.sessionId) touchSession(db, options.sessionId, now);
  const problems = integrityProblems(db);
  if (problems.length) throw new DecisionError(`Refused: the change would leave inconsistent decisions (${problems[0]})`);
  return { actionId, kind, changed, verdicts, settings };
}

function run(db: Db, kind: ActionResult['kind'], target: string | null, options: ActionOptions, build: (plan: Plan) => void): ActionResult | null {
  return transaction(db, () => {
    const plan = new Plan(db);
    build(plan);
    return commit(db, plan, kind, target, options);
  });
}

/** Set decisions for one or more captures as one action. Returns null if nothing changed. */
export function setDecisions(db: Db, changes: DecisionChange[], options: ActionOptions = {}): ActionResult | null {
  return run(db, 'do', null, options, (plan) => {
    for (const change of changes) {
      assertCaptureId(db, change.captureId);
      plan.apply(change, options.dependents);
    }
  });
}

export function setDecision(db: Db, change: DecisionChange, options: ActionOptions = {}): ActionResult | null {
  return setDecisions(db, [change], options);
}

/** In a group: keep one capture; every other member becomes its Duplicate. One action. */
export function chooseKeeper(db: Db, members: string[], keeperId: string, options: ActionOptions = {}): ActionResult | null {
  return chooseKeepers(db, [{ members, keeperId }], { label: 'keeper chosen in group', ...options });
}

/** chooseKeeper for several groups at once, as one action (one undo). */
export function chooseKeepers(db: Db, groups: Array<{ members: string[]; keeperId: string }>, options: ActionOptions = {}): ActionResult | null {
  const plans = groups.map((g) => {
    const unique = [...new Set(g.members)];
    if (!unique.includes(g.keeperId)) throw new DecisionError('The keeper must be one of the group');
    return { unique, keeperId: g.keeperId };
  });
  return run(db, 'do', null, { label: `keepers chosen in ${groups.length} groups`, ...options }, (plan) => {
    for (const { unique, keeperId } of plans) {
      for (const id of unique) assertCaptureId(db, id);
      plan.apply({ captureId: keeperId, decision: 'keep' }, options.dependents);
      for (const id of unique) if (id !== keeperId) plan.apply({ captureId: id, decision: 'duplicate', duplicateOf: keeperId }, options.dependents);
      for (const id of unique) if (id !== keeperId) plan.setVerdict(keeperId, id, 'same-slide');
    }
  });
}

/**
 * "Not the same slide": recorded so detection doesn't suggest the pair again. If one of
 * the two is marked Duplicate of the other, that capture goes back to Undecided.
 */
export function markNotSameSlide(db: Db, a: string, b: string, options: ActionOptions = {}): ActionResult | null {
  return run(db, 'do', null, { label: 'not the same slide', ...options }, (plan) => {
    assertCaptureId(db, a);
    assertCaptureId(db, b);
    for (const [x, y] of [[a, b], [b, a]] as const) {
      if (plan.get(x).decision === 'duplicate' && plan.get(x).duplicate_of === y) plan.apply({ captureId: x, decision: 'undecided' }, options.dependents);
    }
    plan.setVerdict(a, b, 'not-same-slide');
  });
}

/**
 * In a group: this capture is not the same slide as any of the others. Records a
 * 'not-same-slide' verdict with each, as one action; if it was Duplicate of one of
 * them (or one of them of it), that link goes back to Undecided.
 */
export function separateFromGroup(db: Db, captureId: string, others: string[], options: ActionOptions = {}): ActionResult | null {
  return run(db, 'do', null, { label: 'not the same slide as the group', ...options }, (plan) => {
    assertCaptureId(db, captureId);
    for (const other of new Set(others)) {
      if (other === captureId) continue;
      assertCaptureId(db, other);
      for (const [x, y] of [[captureId, other], [other, captureId]] as const) {
        if (plan.get(x).decision === 'duplicate' && plan.get(x).duplicate_of === y) plan.apply({ captureId: x, decision: 'undecided' }, options.dependents);
      }
      plan.setVerdict(captureId, other, 'not-same-slide');
    }
  });
}

/** Same image, both kept: records 'keep-both' between every pair of members, as one action. */
export function keepBoth(db: Db, members: string[], options: ActionOptions = {}): ActionResult | null {
  const unique = [...new Set(members)];
  if (unique.length < 2) throw new DecisionError('Keep both needs at least two captures');
  return run(db, 'do', null, { label: 'same image, keep both', ...options }, (plan) => {
    for (const id of unique) assertCaptureId(db, id);
    for (let i = 0; i < unique.length; i++) for (let j = i + 1; j < unique.length; j++) plan.setVerdict(unique[i]!, unique[j]!, 'keep-both');
  });
}

/** Change processing settings for one or more captures as one action (one undo). */
export function setSettings(db: Db, changes: Array<{ captureId: string; patch: SettingsPatch }>, options: ActionOptions = {}): ActionResult | null {
  return run(db, 'do', null, { label: changes.length === 1 ? 'processing setting changed' : `processing settings changed for ${changes.length} captures`, ...options }, (plan) => {
    for (const { captureId, patch } of changes) {
      assertCaptureId(db, captureId);
      plan.setSettings(captureId, applyPatch(plan.getSettings(captureId), patch));
    }
  });
}

export function clearVerdict(db: Db, a: string, b: string, options: ActionOptions = {}): ActionResult | null {
  return run(db, 'do', null, { label: 'verdict cleared', ...options }, (plan) => {
    assertCaptureId(db, a);
    assertCaptureId(db, b);
    plan.setVerdict(a, b, null);
  });
}

export function getVerdict(db: Db, a: string, b: string): Verdict | null {
  const [x, y] = pairKey(a, b);
  return currentVerdict(db, x, y);
}

// ---- Undo / redo ----

interface ActionRow {
  action_id: string;
  kind: ActionResult['kind'];
  target_action_id: string | null;
}

/** Undo and redo stacks, derived from the action log. */
function stacks(db: Db): { undo: string[]; redo: string[] } {
  const undo: string[] = [];
  let redo: string[] = [];
  for (const a of allRows<ActionRow>(db, 'SELECT action_id, kind, target_action_id FROM decision_actions ORDER BY seq')) {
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

export function undoAvailability(db: Db): { canUndo: boolean; canRedo: boolean } {
  const { undo, redo } = stacks(db);
  return { canUndo: undo.length > 0, canRedo: redo.length > 0 };
}

/** Restore the states an action recorded, before (undo) or after (redo) it. */
function restore(db: Db, actionId: string, which: 'before' | 'after', kind: 'undo' | 'redo', options: ActionOptions): ActionResult | null {
  const events = allRows<DecisionState & { prev_decision: Decision; prev_duplicate_of: string | null; prev_reason: string | null; prev_note: string | null }>(
    db,
    'SELECT capture_id, decision, duplicate_of, reason, note, prev_decision, prev_duplicate_of, prev_reason, prev_note FROM decision_events WHERE action_id = ?',
    actionId
  );
  const verdicts = allRows<{ capture_a: string; capture_b: string; verdict: Verdict | null; prev_verdict: Verdict | null }>(
    db,
    'SELECT capture_a, capture_b, verdict, prev_verdict FROM verdict_events WHERE action_id = ?',
    actionId
  );
  const settingsEvents = allRows<{ capture_id: string; settings_json: string; prev_json: string }>(
    db,
    'SELECT capture_id, settings_json, prev_json FROM settings_events WHERE action_id = ?',
    actionId
  );
  const label = oneRow<{ label: string | null }>(db, 'SELECT label FROM decision_actions WHERE action_id = ?', actionId)?.label;
  const result = transaction(db, () => {
    const plan = new Plan(db);
    for (const e of events) {
      plan.set(
        which === 'before'
          ? { capture_id: e.capture_id, decision: e.prev_decision, duplicate_of: e.prev_duplicate_of, reason: e.prev_reason, note: e.prev_note }
          : { capture_id: e.capture_id, decision: e.decision, duplicate_of: e.duplicate_of, reason: e.reason, note: e.note }
      );
    }
    for (const v of verdicts) plan.setVerdict(v.capture_a, v.capture_b, which === 'before' ? v.prev_verdict : v.verdict);
    for (const e of settingsEvents) plan.setSettings(e.capture_id, JSON.parse(which === 'before' ? e.prev_json : e.settings_json) as ProcessSettings);
    return commit(db, plan, kind, actionId, { ...options, label: `${kind}: ${label ?? 'change'}` });
  });
  if (result) return result;
  // Nothing to restore (already in that state): still record the step so the stacks move on.
  return transaction(db, () => {
    const id = newActionId();
    db.prepare('INSERT INTO decision_actions (action_id, seq, kind, target_action_id, label, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      id, nextSeq(db), kind, actionId, `${kind}: ${label ?? 'change'}`, options.sessionId ?? null, new Date().toISOString()
    );
    return { actionId: id, kind, changed: [], verdicts: [], settings: [] };
  });
}

/** Undo the most recent action not yet undone. Returns null if there is none. */
export function undo(db: Db, options: ActionOptions = {}): ActionResult | null {
  const target = stacks(db).undo.at(-1);
  return target ? restore(db, target, 'before', 'undo', options) : null;
}

/** Redo the most recently undone action. A new action clears the redo stack. */
export function redo(db: Db, options: ActionOptions = {}): ActionResult | null {
  const target = stacks(db).redo.at(-1);
  return target ? restore(db, target, 'after', 'redo', options) : null;
}

// ---- Integrity ----

/** Every way the current state could be inconsistent; empty when it's sound. */
export function integrityProblems(db: Db): string[] {
  const problems: string[] = [];
  const states = new Map(allDecisions(db).map((s) => [s.capture_id, s]));
  for (const s of states.values()) {
    if (!DECISIONS.includes(s.decision)) problems.push(`${s.capture_id}: unknown decision ${s.decision}`);
    if (s.decision === 'duplicate') {
      if (!s.duplicate_of) problems.push(`${s.capture_id}: Duplicate without a keeper`);
      else if (s.duplicate_of === s.capture_id) problems.push(`${s.capture_id}: Duplicate of itself`);
      else {
        const keeper = states.get(s.duplicate_of)?.decision ?? 'undecided';
        if (keeper === 'duplicate' || keeper === 'reject') problems.push(`${s.capture_id}: Duplicate of a capture that is ${keeper}`);
      }
    } else if (s.duplicate_of) {
      problems.push(`${s.capture_id}: ${s.decision} but refers to ${s.duplicate_of}`);
    }
  }
  return problems;
}

// ---- Sessions (resume) ----

export interface ReviewPlace {
  view?: string | null;
  captureId?: string | null;
  filters?: unknown;
}

export interface ReviewSession {
  session_id: string;
  started_at: string;
  updated_at: string;
  last_view: string | null;
  last_capture_id: string | null;
  filters: unknown;
}

function touchSession(db: Db, sessionId: string, now: string): void {
  db.prepare('UPDATE review_sessions SET updated_at = ?, activity = (SELECT COALESCE(MAX(activity), 0) + 1 FROM review_sessions) WHERE session_id = ?').run(now, sessionId);
}

export function startSession(db: Db): string {
  const id = newSessionId();
  const now = new Date().toISOString();
  db.prepare('INSERT INTO review_sessions (session_id, started_at, updated_at) VALUES (?, ?, ?)').run(id, now, now);
  return id;
}

export function savePlace(db: Db, sessionId: string, place: ReviewPlace): void {
  if (place.captureId) assertCaptureId(db, place.captureId);
  db.prepare('UPDATE review_sessions SET last_view = ?, last_capture_id = ?, filters_json = ? WHERE session_id = ?').run(
    place.view ?? null, place.captureId ?? null, place.filters === undefined ? null : JSON.stringify(place.filters), sessionId
  );
  touchSession(db, sessionId, new Date().toISOString());
}

/** The place to return to: the most recently active session with a saved place. */
export function resumePlace(db: Db): ReviewSession | null {
  const row = oneRow<Omit<ReviewSession, 'filters'> & { filters_json: string | null }>(
    db,
    `SELECT session_id, started_at, updated_at, last_view, last_capture_id, filters_json FROM review_sessions
      WHERE last_view IS NOT NULL OR last_capture_id IS NOT NULL ORDER BY activity DESC LIMIT 1`
  );
  if (!row) return null;
  const { filters_json, ...rest } = row;
  return { ...rest, filters: filters_json ? JSON.parse(filters_json) : null };
}
