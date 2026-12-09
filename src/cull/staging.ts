import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db.js';
import { allRows } from '../db.js';
import { cullItems } from './cull.js';
import { groupOf, IMPORT_GROUPS, stageImport, type ImportGroup, type SlideAction } from '../import/stage.js';

/**
 * Staging from the culling screen: the slides selected there go through `stage-import`, one
 * run per import group (keep, tone, restoration, both), into the configured Tedography root.
 * The same command, with the same guards, as on the command line: ARWs copied and verified,
 * never overwritten, a manifest and report per group in <reports>/import/<root-id>/. A slide
 * that isn't in an import group (discarded or not reviewed) is skipped. One run at a time; it
 * runs in the background and the screen asks for its progress.
 */

export interface StagingOptions {
  sourceRoot: string;
  processedDir: string;
  cleanedDir: string;
  handEditsDir: string;
  reportsDir: string;
  rootId: string;
  rootPath: string;
}

/** staged: its ARW is in the root. gone: it was copied, but isn't there now (trashed in Tedography). */
export type StagedState = 'staged' | 'gone';

export interface StagePreview {
  rootId: string;
  rootPath: string;
  total: number;
  groups: Record<ImportGroup, number>;
  alreadyStaged: number;
  /** Copied before, now gone: staged again only if restore is asked for. */
  gone: Array<{ captureId: string; name: string }>;
  skipped: Array<{ captureId: string; name: string; reason: string }>;
}

export interface GroupRun {
  group: ImportGroup;
  slides: number;
  counts: Record<SlideAction, number>;
  manifest: string | null;
  report: string;
  problems: Array<{ name: string; action: SlideAction; detail: string | null }>;
}

export interface StageJob {
  running: boolean;
  startedAt: string;
  finishedAt: string | null;
  /** The group being staged now. */
  group: ImportGroup | null;
  done: number;
  total: number;
  runs: GroupRun[];
  skipped: StagePreview['skipped'];
  error: string | null;
}

export class StagingError extends Error {}

export class StagingService {
  private job: StageJob | null = null;

  constructor(
    private readonly db: Db,
    readonly options: StagingOptions
  ) {}

  /** Every slide recorded as copied into the root: still there, or gone. */
  states(): Record<string, StagedState> {
    const out: Record<string, StagedState> = {};
    const rows = allRows<{ capture_id: string; relative_path: string }>(this.db, 'SELECT capture_id, relative_path FROM import_copies WHERE root_id = ?', this.options.rootId);
    if (!rows.length) return out;
    // Drive not connected: report them staged rather than claim every one is gone.
    const rootThere = fs.existsSync(this.options.rootPath);
    for (const r of rows) out[r.capture_id] = !rootThere || fs.existsSync(path.join(this.options.rootPath, r.relative_path)) ? 'staged' : 'gone';
    return out;
  }

  private plan(captureIds: string[]) {
    const items = new Map(cullItems(this.db).map((x) => [x.captureId, x]));
    const states = this.states();
    const groups = new Map<ImportGroup, string[]>(IMPORT_GROUPS.map((g) => [g, []]));
    const skipped: StagePreview['skipped'] = [];
    const gone: StagePreview['gone'] = [];
    let alreadyStaged = 0;
    for (const id of new Set(captureIds)) {
      const x = items.get(id);
      if (!x) throw new StagingError(`Not a slide on this screen: ${id}`);
      const name = `${x.batch}/${x.stem}`;
      const g = groupOf(x);
      if (!g) {
        skipped.push({ captureId: id, name, reason: x.status === 'discard' ? 'discarded' : x.status === 'pending' ? 'pending with no tone or cleanup flag' : 'not reviewed' });
        continue;
      }
      groups.get(g)!.push(id);
      if (states[id] === 'staged') alreadyStaged++;
      if (states[id] === 'gone') gone.push({ captureId: id, name });
    }
    return { groups, skipped, gone, alreadyStaged };
  }

  preview(captureIds: string[]): StagePreview {
    const p = this.plan(captureIds);
    const groups = Object.fromEntries(IMPORT_GROUPS.map((g) => [g, p.groups.get(g)!.length])) as Record<ImportGroup, number>;
    return {
      rootId: this.options.rootId,
      rootPath: this.options.rootPath,
      total: Object.values(groups).reduce((a, b) => a + b, 0),
      groups,
      alreadyStaged: p.alreadyStaged,
      gone: p.gone,
      skipped: p.skipped
    };
  }

  current(): StageJob | null {
    return this.job;
  }

  /** Starts staging in the background; the returned promise is for tests. */
  start(captureIds: string[], options: { restore?: boolean } = {}): { job: StageJob; finished: Promise<void> } {
    if (this.job?.running) throw new StagingError('Staging is already running.');
    const p = this.plan(captureIds);
    const total = IMPORT_GROUPS.reduce((n, g) => n + p.groups.get(g)!.length, 0);
    if (!total) throw new StagingError('None of the selected slides is in an import group (keep, or pending with tone or cleanup).');
    const restore = options.restore ? p.gone.map((x) => x.captureId) : [];
    const job: StageJob = { running: true, startedAt: new Date().toISOString(), finishedAt: null, group: null, done: 0, total, runs: [], skipped: p.skipped, error: null };
    this.job = job;
    const finished = (async () => {
      try {
        for (const group of IMPORT_GROUPS) {
          const ids = p.groups.get(group)!;
          if (!ids.length) continue;
          job.group = group;
          const base = job.done;
          const r = await stageImport(this.db, {
            ...this.options,
            group,
            only: ids,
            restore: restore.filter((id) => ids.includes(id)),
            onProgress: (d) => {
              job.done = base + d;
            }
          });
          job.done = base + ids.length;
          job.runs.push({
            group,
            slides: ids.length,
            counts: r.counts,
            manifest: r.manifest,
            report: r.report,
            problems: r.slides.filter((s) => s.action === 'error' || s.action === 'missing').map((s) => ({ name: s.name, action: s.action, detail: s.detail }))
          });
        }
      } catch (error) {
        job.error = error instanceof Error ? error.message : String(error);
      } finally {
        job.running = false;
        job.group = null;
        job.finishedAt = new Date().toISOString();
      }
    })();
    return { job, finished };
  }
}
