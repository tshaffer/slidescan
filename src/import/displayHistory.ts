import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db.js';
import { allRows, oneRow } from '../db.js';
import { cullItems } from '../cull/cull.js';
import {
  absolutePathOf,
  checkDisplayImage,
  compareWithRender,
  DisplayError,
  findSlide,
  folderOf,
  getRegistration,
  register,
  unregisterDisplay,
  type DisplayFolders,
  type DisplayKind,
  type Registration,
  type Slide
} from './displays.js';
import { backupDatabase, displayUpdate, stageSlide, type DisplayUpdateOptions } from './displayUpdate.js';
import { groupOf } from './stage.js';

/**
 * `display-history` and `display-restore`: every display a slide has had (its render, and
 * each cleaned or hand-edited JPEG ever registered, from display_events), and going back to
 * one of them. A restore is an ordinary registration: checked, backed up, logged, and the
 * slide staged on its own, so Tedography imports it like any replacement. No file is
 * written, moved or deleted.
 */

export type VersionStatus = 'available' | 'missing' | 'changed';

export interface DisplayVersion {
  kind: 'render' | DisplayKind;
  /** Absolute path. */
  path: string;
  sha256: string;
  /** The note it was first registered with: what that version is (null for the render). */
  note: string | null;
  work: string[];
  /** When it was first and last registered (null for the render). */
  firstRegistered: string | null;
  lastRegistered: string | null;
  current: boolean;
  /** The file is there with the same content as when it was registered. */
  status: VersionStatus;
  /** It was registered with --allow-mismatch. */
  mismatchOverride: boolean;
}

export interface DisplayEvent {
  at: string;
  action: 'register' | 'unregister';
  kind: DisplayKind | null;
  path: string | null;
  note: string | null;
}

export interface DisplayHistory {
  slide: Slide;
  current: { kind: 'render' | DisplayKind; path: string; sha256: string };
  /** Newest registration first; the render last. */
  versions: DisplayVersion[];
  /** Oldest first. */
  events: DisplayEvent[];
}

const OVERRIDE = /\s*\[--allow-mismatch:[^\]]*\]/g;

function statusOf(file: string, sha256: string): VersionStatus {
  if (!fs.existsSync(file)) return 'missing';
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex') === sha256 ? 'available' : 'changed';
}

function renderOf(db: Db, slide: Slide, processedDir: string): { path: string; sha256: string } {
  const r = oneRow<{ output_path: string; output_sha256: string }>(db, 'SELECT output_path, output_sha256 FROM processed_outputs WHERE capture_id = ?', slide.captureId)!;
  return { path: path.join(processedDir, r.output_path), sha256: r.output_sha256 };
}

export function displayHistory(db: Db, options: DisplayFolders & { slide: string; processedDir: string }): DisplayHistory {
  const slide = findSlide(db, options.slide);
  const render = renderOf(db, slide, options.processedDir);
  const reg = getRegistration(db, slide.captureId);
  const current = reg ? { kind: reg.kind, path: absolutePathOf(reg, options), sha256: reg.sha256 } : { kind: 'render' as const, ...render };

  const rows = allRows<{ action: 'register' | 'unregister'; kind: DisplayKind | null; path: string | null; sha256: string | null; note: string | null; work_json: string | null; created_at: string }>(
    db,
    'SELECT action, kind, path, sha256, note, work_json, created_at FROM display_events WHERE capture_id = ? ORDER BY seq',
    slide.captureId
  );
  const byKey = new Map<string, DisplayVersion>();
  for (const e of rows) {
    if (e.action !== 'register' || !e.kind || !e.path || !e.sha256) continue;
    const abs = path.join(folderOf(e.kind, options), e.path);
    const key = `${e.kind}\n${e.path}\n${e.sha256}`;
    const seen = byKey.get(key);
    const work = e.work_json ? (JSON.parse(e.work_json) as string[]) : [];
    if (seen) {
      seen.lastRegistered = e.created_at;
      seen.work = work;
      seen.mismatchOverride ||= /\[--allow-mismatch:/.test(e.note ?? '');
    } else {
      byKey.set(key, {
        kind: e.kind,
        path: abs,
        sha256: e.sha256,
        note: e.note,
        work,
        firstRegistered: e.created_at,
        lastRegistered: e.created_at,
        current: false,
        status: statusOf(abs, e.sha256),
        mismatchOverride: /\[--allow-mismatch:/.test(e.note ?? '')
      });
    }
  }
  const versions = [...byKey.values()].sort((a, b) => b.lastRegistered!.localeCompare(a.lastRegistered!));
  versions.push({
    kind: 'render',
    path: render.path,
    sha256: render.sha256,
    note: null,
    work: [],
    firstRegistered: null,
    lastRegistered: null,
    current: false,
    status: statusOf(render.path, render.sha256),
    mismatchOverride: false
  });
  for (const v of versions) v.current = v.kind === current.kind && v.path === current.path && v.sha256 === current.sha256;
  return {
    slide,
    current,
    versions,
    events: rows.map((e) => ({ at: e.created_at, action: e.action, kind: e.kind, path: e.path ? path.join(folderOf(e.kind!, options), e.path) : null, note: e.note }))
  };
}

export function displayHistoryText(h: DisplayHistory): string {
  const lines = [`${h.slide.name} — display history (current first marked →)`];
  for (const v of h.versions) {
    const when = v.firstRegistered ? (v.firstRegistered === v.lastRegistered ? `registered ${v.firstRegistered}` : `registered ${v.firstRegistered}, again ${v.lastRegistered}`) : "SlideScan's render";
    lines.push(`${v.current ? '→ ' : '  '}${v.kind.padEnd(7)} ${v.path}`);
    lines.push(`          ${when}; ${v.status === 'available' ? 'file available' : v.status === 'missing' ? 'FILE MISSING' : 'FILE CHANGED since registration'}`);
    if (v.note) lines.push(`          note: ${v.note}`);
  }
  lines.push(`\nTo go back to one: display-restore ${h.slide.name} --to <render | path above> --note "why"`);
  return `${lines.join('\n')}\n`;
}

export interface DisplayRestoreOptions extends Omit<DisplayUpdateOptions, 'file' | 'work' | 'skipWork' | 'removeWork' | 'allowMismatch' | 'check'> {
  /** 'render', or the absolute path of a version from display-history. */
  to: string;
  /** Check only: nothing is written. */
  check?: boolean;
}

export interface DisplayRestoreResult {
  slide: Slide;
  mode: 'check' | 'restore';
  to: DisplayVersion | null;
  note: string | null;
  ok: boolean;
  problems: string[];
  warnings: string[];
  backup: string | null;
  registered: Registration | null;
  /** What a manifest uses after the restore (the registered file, or the render). */
  currentDisplay: DisplayHistory['current'];
  stage: { manifest: string | null; report: string } | null;
}

/**
 * Goes back to an earlier display. A hand edit goes through display-update (same checks,
 * its recorded override honored, working files carried forward); a cleaned JPEG is
 * re-registered after the same image and render checks; the render is restored by
 * unregistering. Then the slide alone is staged.
 */
export async function displayRestore(db: Db, options: DisplayRestoreOptions): Promise<DisplayRestoreResult> {
  const folders: DisplayFolders = { cleanedDir: options.cleanedDir, handEditsDir: options.handEditsDir };
  const history = displayHistory(db, { ...folders, slide: options.slide, processedDir: options.processedDir });
  const { slide } = history;
  const mode = options.check ? 'check' : 'restore';
  const wanted = options.to === 'render' ? history.versions.find((v) => v.kind === 'render') : history.versions.find((v) => v.path === path.resolve(options.to));
  const result: DisplayRestoreResult = {
    slide,
    mode,
    to: wanted ?? null,
    note: null,
    ok: false,
    problems: [],
    warnings: [],
    backup: null,
    registered: null,
    currentDisplay: history.current,
    stage: null
  };
  const v = wanted;
  if (!v) {
    result.problems.push(`${options.to} is not one of ${slide.name}'s displays (see display-history)`);
    return result;
  }
  if (v.current) result.problems.push(`${path.basename(v.path)} is already ${slide.name}'s display`);
  if (v.status !== 'available') result.problems.push(`${v.path} is ${v.status === 'missing' ? 'missing' : 'changed since it was registered'}; it can't be restored`);
  if (options.expectSha && options.expectSha !== v.sha256) result.problems.push(`${path.basename(v.path)} isn't the version that was shown; look at the history again`);
  const item = cullItems(db).find((x) => x.captureId === slide.captureId);
  const group = item ? groupOf(item) : null;
  if (!group) result.problems.push(`${slide.name} is in no import group (${item?.status ?? 'not culled'}), so it can't be staged`);

  const when = v.firstRegistered ? ` (first registered ${v.firstRegistered.slice(0, 10)})` : '';
  const earlier = v.note?.replace(OVERRIDE, '').trim();
  result.note = options.note?.trim() || `Restored ${v.kind === 'render' ? "SlideScan's render" : path.basename(v.path)}${when}${earlier ? `; its note: ${earlier}` : ''}`;

  if (v.kind === 'hand' && result.problems.length === 0) {
    // display-update does the checks, the backup, the registration and the staging.
    const u = await displayUpdate(db, {
      ...options,
      file: v.path,
      expectSha: v.sha256,
      note: result.note,
      allowMismatch: v.mismatchOverride,
      work: v.work.filter((w) => fs.existsSync(w)),
      check: options.check
    });
    result.ok = u.ok;
    result.problems.push(...u.problems);
    result.warnings.push(...u.warnings.filter((w) => !/--allow-mismatch was given/.test(w)));
    result.backup = u.backup;
    result.registered = u.registered;
    if (u.registered) result.currentDisplay = u.currentDisplay;
    result.stage = u.stage ? { manifest: u.stage.manifest, report: u.stage.report } : null;
    return result;
  }

  if (v.kind === 'cleaned' && result.problems.length === 0) {
    try {
      const image = await checkDisplayImage(v.path);
      const comparison = await compareWithRender(renderOf(db, slide, options.processedDir).path, fs.readFileSync(v.path), image.width, image.height);
      if (comparison.problems.length) result.problems.push(`${path.basename(v.path)} no longer matches the slide's render (${comparison.problems.join('; ')}); it was cleaned from an older render`);
    } catch (error) {
      if (!(error instanceof DisplayError)) throw error;
      result.problems.push(error.message);
    }
  }
  result.ok = result.problems.length === 0;
  if (!result.ok || mode === 'check') return result;

  result.backup = backupDatabase(db, options.reportsDir, slide, 'display-restore');
  if (v.kind === 'render') {
    unregisterDisplay(db, slide.captureId);
    result.currentDisplay = { kind: 'render', path: v.path, sha256: v.sha256 };
  } else {
    const image = await checkDisplayImage(v.path);
    const r = register(db, slide, { kind: 'cleaned', path: path.relative(options.cleanedDir, v.path), ...image, note: result.note, work: [] }, true);
    result.registered = r.registration;
    result.currentDisplay = { kind: 'cleaned', path: v.path, sha256: image.sha256 };
  }
  const staged = await stageSlide(db, options, slide, group!);
  result.stage = { manifest: staged.manifest, report: staged.report };
  if (staged.problem) {
    result.ok = false;
    result.problems.push(`restored, but not staged: ${staged.problem}. Fix that, then stage-import --only ${slide.name}`);
  }
  return result;
}

export function displayRestoreText(r: DisplayRestoreResult): string {
  const lines = [`${r.slide.name} — ${r.mode === 'check' ? 'restore check, nothing written' : 'restore'}`];
  if (r.to) lines.push(`To: ${r.to.kind} ${r.to.path}`);
  lines.push(`Note: ${r.note ?? '(none)'}`);
  if (r.warnings.length) lines.push(`\nWarnings:\n${r.warnings.map((w) => `  - ${w}`).join('\n')}`);
  if (r.problems.length) lines.push(`\n${r.registered || r.backup ? 'Not finished' : 'Not done'}:\n${r.problems.map((p) => `  - ${p}`).join('\n')}`);
  if (r.backup) lines.push(`\nDatabase backup: ${r.backup}`);
  if (r.stage?.manifest) lines.push(`Manifest: ${r.stage.manifest}`);
  if (r.mode === 'check' && r.ok) lines.push(`\nRestorable. To do it, run again without --check.`);
  if (r.mode === 'restore' && r.ok) lines.push(`\nNext: import the manifest in Tedography with Replace changed displays on (or use Display History… there).`);
  return `${lines.join('\n')}\n`;
}

export interface DisplayRestageResult {
  slide: Slide;
  ok: boolean;
  problems: string[];
  currentDisplay: DisplayHistory['current'];
  stage: { manifest: string | null; report: string } | null;
}

/**
 * `display-restage`: stages just this slide with the display it has now (registered file or
 * render), changing no registration. Tedography's Retry import, after an import didn't finish.
 */
export async function displayRestage(db: Db, options: Omit<DisplayRestoreOptions, 'to' | 'check' | 'note' | 'expectSha'>): Promise<DisplayRestageResult> {
  const folders: DisplayFolders = { cleanedDir: options.cleanedDir, handEditsDir: options.handEditsDir };
  const { slide, current, versions } = displayHistory(db, { ...folders, slide: options.slide, processedDir: options.processedDir });
  const result: DisplayRestageResult = { slide, ok: false, problems: [], currentDisplay: current, stage: null };
  const v = versions.find((x) => x.current);
  if (v && v.status !== 'available') result.problems.push(`the current display ${v.path} is ${v.status === 'missing' ? 'missing' : 'changed since it was registered'}`);
  const item = cullItems(db).find((x) => x.captureId === slide.captureId);
  const group = item ? groupOf(item) : null;
  if (!group) result.problems.push(`${slide.name} is in no import group (${item?.status ?? 'not culled'}), so it can't be staged`);
  if (result.problems.length) return result;
  const staged = await stageSlide(db, options, slide, group!);
  result.stage = { manifest: staged.manifest, report: staged.report };
  if (staged.problem) result.problems.push(`not staged: ${staged.problem}`);
  result.ok = result.problems.length === 0;
  return result;
}
