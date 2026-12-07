import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db.js';
import { toCsv } from '../reports.js';
import { describeOrientation } from '../process/orientation.js';
import { cullCounts, cullItems, type CullItem } from './cull.js';

/**
 * `cull-report` (read-only): every slide's culling state, and counts by state and batch.
 * Writes <reports>/cull/: cull.csv, cull.json, cull.html.
 */

export const stateLabel = (x: CullItem): string =>
  x.status === 'keep'
    ? 'keep'
    : x.status === 'discard'
      ? 'discard'
      : x.status === 'pending'
        ? `pending: ${[x.tone ? 'tone' : '', x.cleanup ? 'cleanup' : ''].filter(Boolean).join(' + ')}`
        : 'not reviewed';

export function writeCullReport(db: Db, reportsDir: string): { dir: string; html: string; summary: string } {
  const items = cullItems(db);
  const c = cullCounts(items);
  const dir = path.join(reportsDir, 'cull');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'cull.csv'),
    toCsv(
      ['batch', 'stem', 'capture_id', 'state', 'status', 'pending_tone', 'pending_cleanup', 'orientation', 'orientation_changed', 'processed_jpeg'],
      items.map((x) => [
        x.batch, x.stem, x.captureId, stateLabel(x), x.status, x.tone ? 'yes' : '', x.cleanup ? 'yes' : '',
        describeOrientation(x.orientation), x.orientation !== x.renderedOrientation ? 'yes' : '', x.outputPath
      ])
    )
  );
  const batches = new Map<string, CullItem[]>();
  for (const x of items) batches.set(x.batch, [...(batches.get(x.batch) ?? []), x]);
  const byBatch = [...batches.entries()].map(([batch, xs]) => ({ batch, ...cullCounts(xs) }));
  const generatedAt = new Date().toISOString();
  const toRender = items.filter((x) => x.orientation !== x.renderedOrientation).length;
  fs.writeFileSync(path.join(dir, 'cull.json'), JSON.stringify({ generatedAt, totals: c, orientationChanged: toRender, byBatch }, null, 2));

  const summary =
    `Cull: ${c.reviewed} of ${c.total} reviewed. Keep ${c.keep} · Discard ${c.discard} · Pending ${c.pending} ` +
    `(tone ${c.tone}, cleanup ${c.cleanup}, both ${c.both}) · Not reviewed ${c.unreviewed}.` +
    (toRender ? ` Orientation changed on ${toRender}, not yet rendered (run process-render).` : '');
  const row = (name: string, x: ReturnType<typeof cullCounts>) =>
    `<tr><td>${name}</td><td>${x.total}</td><td>${x.keep}</td><td>${x.discard}</td><td>${x.pending}</td><td>${x.tone}</td><td>${x.cleanup}</td><td>${x.both}</td><td>${x.unreviewed}</td></tr>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>SlideScan — cull</title>
<style>body{font:14px -apple-system,system-ui,sans-serif;margin:24px;color:#222;max-width:1100px}table{border-collapse:collapse;margin:8px 0 24px}td,th{border:1px solid #ddd;padding:3px 8px;text-align:right}td:first-child,th:first-child{text-align:left}th{background:#f4f4f4}</style></head><body>
<h1>Culling</h1>
<p>${generatedAt.slice(0, 16).replace('T', ' ')} UTC. Read-only report. ${summary}</p>
<p>Every slide's state: cull.csv. Discard only records the choice; no file has been moved or deleted.</p>
<table><tr><th>Batch</th><th>Slides</th><th>Keep</th><th>Discard</th><th>Pending</th><th>…tone</th><th>…cleanup</th><th>…both</th><th>Not reviewed</th></tr>
${byBatch.map((b) => row(b.batch, b)).join('\n')}
${row('<b>Total</b>', c)}</table>
</body></html>`;
  const htmlPath = path.join(dir, 'cull.html');
  fs.writeFileSync(htmlPath, html);
  return { dir, html: htmlPath, summary };
}
