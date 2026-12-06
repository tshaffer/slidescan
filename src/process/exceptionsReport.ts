import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db.js';
import { toCsv } from '../reports.js';
import { ProcessService, type ProcessItem } from '../review/processView.js';
import { describeOrientation } from './orientation.js';
import { SIDES } from './crop.js';

/**
 * Phase 3, stage D report (`process-exceptions`), read-only: what still needs a person,
 * and the lists for later work — rescan candidates (may be cut off during scanning),
 * restoration candidates (flagged by you or suggested) and RAW candidates (large clipped
 * highlights). Written to <reports>/process/exceptions/.
 *
 * "Ready" for the full render (stage E) means no slide waits for review. Exceptions are
 * allowed: they are listed here deliberately.
 */

/** Clipped-highlight share at which a slide is listed as a RAW candidate (as in corrections.ts). */
export const RAW_CANDIDATE_CLIPPED = 0.1;

export interface ExceptionsReport {
  generatedAt: string;
  batches: Array<{ batch: string; total: number; approved: number; exception: number; needsReview: number; confident: number }>;
  totals: { total: number; approved: number; exception: number; needsReview: number; confident: number };
  ready: boolean;
  unresolved: Array<{ item: ProcessItem; why: string[] }>;
  rescan: ProcessItem[];
  restoration: Array<{ item: ProcessItem; flagged: boolean; hints: string[] }>;
  raw: Array<{ item: ProcessItem; clipped: number }>;
}

const call = (it: ProcessItem) =>
  it.status === 'approved' ? 'keep as captured (approved)' : it.status === 'exception' ? 'exception (rescan or handle separately)' : it.needsReview ? 'not decided (needs review)' : 'not decided';

export function buildExceptionsReport(db: Db, cacheDir: string, sourceRoot: string): ExceptionsReport {
  const service = new ProcessService(db, cacheDir, sourceRoot);
  const resolved = service.resolve();
  const items = service.items();
  const clipped = new Map(resolved.map((x) => [x.row.capture_id, (x.proposal?.stats?.clippedHighlights ?? 0) as number]));

  const byBatch = new Map<string, ExceptionsReport['batches'][number]>();
  const totals = { total: 0, approved: 0, exception: 0, needsReview: 0, confident: 0 };
  for (const it of items) {
    const b = byBatch.get(it.batch) ?? { batch: it.batch, total: 0, approved: 0, exception: 0, needsReview: 0, confident: 0 };
    for (const t of [b, totals]) {
      t.total++;
      if (it.status === 'approved') t.approved++;
      else if (it.status === 'exception') t.exception++;
      else if (it.needsReview) t.needsReview++;
      else t.confident++;
    }
    byBatch.set(it.batch, b);
  }

  const unresolved = items
    .filter((it) => it.needsReview)
    .map((it) => ({
      item: it,
      why: [
        ...(it.badges.orient ? ['orientation not confident'] : []),
        ...(it.badges.cutOff ? ['may be cut off'] : it.badges.crop ? [`crop ${it.cropClass}`] : [])
      ]
    }));
  const rescan = items.filter((it) => it.cutOff !== null).sort((a, b) => (b.cutOff!.missing ?? 1) - (a.cutOff!.missing ?? 1) || a.batch.localeCompare(b.batch) || a.sequence - b.sequence);
  const restoration = items
    .map((it) => ({ item: it, flagged: it.restoration, hints: it.restorationHints.filter((h) => !h.includes('clipped bright')) }))
    .filter((r) => r.flagged || r.hints.length);
  const raw = items
    .map((it) => ({ item: it, clipped: clipped.get(it.captureId) ?? 0 }))
    .filter((r) => r.clipped >= RAW_CANDIDATE_CLIPPED)
    .sort((a, b) => b.clipped - a.clipped);

  return {
    generatedAt: new Date().toISOString(),
    batches: [...byBatch.values()].sort((a, b) => a.batch.localeCompare(b.batch, undefined, { numeric: true })),
    totals,
    ready: totals.needsReview === 0 && totals.confident === 0,
    unresolved,
    rescan,
    restoration,
    raw
  };
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const pct = (v: number | null) => (v === null ? 'unknown' : `${(v * 100).toFixed(1)}%`);

export function writeExceptionsReport(db: Db, options: { cacheDir: string; sourceRoot: string; reportsDir: string }): { report: ExceptionsReport; dir: string; html: string; summary: string } {
  const r = buildExceptionsReport(db, options.cacheDir, options.sourceRoot);
  const dir = path.join(options.reportsDir, 'process', 'exceptions');
  fs.mkdirSync(dir, { recursive: true });
  const id = (it: ProcessItem) => [it.batch, it.stem, it.captureId];

  fs.writeFileSync(
    path.join(dir, 'rescan-candidates.csv'),
    toCsv(
      ['batch', 'stem', 'capture_id', 'your_call', 'crop', 'estimated_missing', ...SIDES.map((s) => `past_frame_${s}`), 'on_frame_edge', 'details'],
      r.rescan.map((it) => [
        ...id(it),
        call(it),
        it.cropSource === 'person' ? 'yours' : it.cropClass,
        pct(it.cutOff!.missing),
        ...SIDES.map((s) => it.cutOff!.measured[s]),
        it.cutOff!.frameEdge.join(' '),
        it.cutOff!.text
      ])
    )
  );
  fs.writeFileSync(
    path.join(dir, 'restoration-candidates.csv'),
    toCsv(['batch', 'stem', 'capture_id', 'status', 'flagged_by_you', 'suggested_because'], r.restoration.map((x) => [...id(x.item), x.item.status, x.flagged ? 'yes' : '', x.hints.join('; ')]))
  );
  fs.writeFileSync(
    path.join(dir, 'raw-candidates.csv'),
    toCsv(['batch', 'stem', 'capture_id', 'status', 'clipped_bright'], r.raw.map((x) => [...id(x.item), x.item.status, x.clipped]))
  );
  fs.writeFileSync(
    path.join(dir, 'unresolved.csv'),
    toCsv(
      ['batch', 'stem', 'capture_id', 'why', 'orientation', 'crop'],
      r.unresolved.map((x) => [...id(x.item), x.why.join('; '), describeOrientation(x.item.orientation), x.item.cropClass])
    )
  );
  fs.writeFileSync(path.join(dir, 'exceptions.json'), JSON.stringify(r, null, 2));

  const t = r.totals;
  const summary =
    `Phase 3 stage D — ${t.total} kept slides: ${t.approved} approved, ${t.exception} exceptions, ${t.needsReview} need review, ${t.confident} confident not yet approved.\n` +
    `Ready for the full render: ${r.ready ? 'yes' : 'no'}${r.ready ? '' : ` (${t.needsReview + t.confident} slides still to approve or mark)`}\n` +
    `Rescan candidates (may be cut off): ${r.rescan.length} — ${r.rescan.filter((x) => x.cutOff!.missing === null).length} can't be measured, ` +
    `${r.rescan.filter((x) => x.status === 'exception').length} marked by you for rescan, ${r.rescan.filter((x) => x.status === 'approved').length} kept as captured.\n` +
    `Restoration candidates: ${r.restoration.length} (${r.restoration.filter((x) => x.flagged).length} flagged by you). RAW candidates (≥ ${RAW_CANDIDATE_CLIPPED * 100}% clipped bright): ${r.raw.length}.`;

  const table = (head: string[], rows: string[][]) =>
    `<table><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr>${rows.map((row) => `<tr>${row.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</table>`;
  const name = (it: ProcessItem) => `${esc(it.batch)} / <b>${esc(it.stem)}</b>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>SlideScan — Phase 3 exceptions</title>
<style>body{font:14px -apple-system,system-ui,sans-serif;margin:24px;color:#222;max-width:1200px}table{border-collapse:collapse;margin:8px 0 24px}td,th{border:1px solid #ddd;padding:3px 8px;text-align:left;vertical-align:top}th{background:#f4f4f4}.ok{color:#2e7d32}.no{color:#b26a00}td.n{text-align:right}</style></head><body>
<h1>Phase 3 — exceptions and lists</h1>
<p>${esc(r.generatedAt.slice(0, 16).replace('T', ' '))} UTC. Read-only report; nothing was changed. Work through these in the review screen's Process view (P): Badge → <i>weak edge queue</i> or <i>may be cut off queue</i>, Batch → All batches.</p>
<p class="${r.ready ? 'ok' : 'no'}"><b>${r.ready ? 'Ready for the full render.' : `Not ready yet: ${t.needsReview} slides need review and ${t.confident} confident slides are not yet approved.`}</b></p>
<h2>By batch</h2>
${table(
  ['Batch', 'Slides', 'Approved', 'Exceptions', 'Need review', 'Confident, not approved'],
  [...r.batches, { batch: 'Total', ...t }].map((b) => [esc(b.batch), String(b.total), String(b.approved), String(b.exception), String(b.needsReview), String(b.confident)])
)}
<h2>Rescan candidates: may be cut off during scanning (${r.rescan.length})</h2>
<p>Picture that never reached the camera can't be recovered; the output is what was captured, never filled or stretched. Your call per slide: Enter keeps it as captured, X marks it for rescan. "Unknown": the slide lies on the camera frame edge and its true size can't be measured.</p>
${table(
  ['Slide', 'Estimated missing', 'Details', 'Your call'],
  r.rescan.map((it) => [name(it), pct(it.cutOff!.missing), esc(it.cutOff!.text), esc(call(it))])
)}
<h2>Still needs review (${r.unresolved.length})</h2>
${r.unresolved.length ? table(['Slide', 'Why'], r.unresolved.map((x) => [name(x.item), esc(x.why.join('; '))])) : '<p>None.</p>'}
<h2>Restoration candidates (${r.restoration.length})</h2>
<p>For Lightroom or Photoshop work later, from the ARW. Flag more with F in the Process view.</p>
${table(['Slide', 'Flagged by you', 'Suggested because', 'Status'], r.restoration.map((x) => [name(x.item), x.flagged ? '⚑ yes' : '', esc(x.hints.join('; ')), esc(x.item.status)]))}
<h2>RAW candidates: ${RAW_CANDIDATE_CLIPPED * 100}% or more clipped bright (${r.raw.length})</h2>
<p>Developing from the ARW may recover some highlight detail (Stage A measured 0.1–1.4 stops on typical bright slides; little on the worst ones). The optional RAW developer is not built; this is the list it would start from.</p>
${table(['Slide', 'Clipped bright', 'Status'], r.raw.map((x) => [name(x.item), `${(x.clipped * 100).toFixed(0)}%`, esc(x.item.status)]))}
</body></html>`;
  const htmlPath = path.join(dir, 'exceptions.html');
  fs.writeFileSync(htmlPath, html);
  return { report: r, dir, html: htmlPath, summary };
}
