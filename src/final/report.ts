import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db.js';
import { allRows } from '../db.js';
import { DECISIONS, integrityProblems, type Decision } from '../decisions/decisions.js';
import { exportDecisions } from '../decisions/export.js';
import { escapeHtml } from '../duplicates/calibration.js';
import { DEFAULT_WINDOW } from '../duplicates/neighbors.js';
import { toCsv } from '../reports.js';
import { loadCaptureSummaries, type CaptureSummary } from '../review/captures.js';
import type { SourceVerification } from './verifySource.js';

/**
 * Stage G: the Phase 2 final report (<reports>/final/). Counts by decision and
 * batch, what the duplicates are, flags on kept captures for Phase 3, the
 * decision log, and the source verification. Regenerated from the database each
 * time; decisions.csv/.json are refreshed with it.
 */

export type DuplicateKind = 'jam' | 'neighbor' | 'rescan';

export interface FinalSummary {
  generatedAt: string;
  captures: number;
  counts: Record<Decision, number>;
  byBatch: Array<{ batch: string; captures: number } & Record<Decision, number>>;
  duplicates: Record<DuplicateKind, number>;
  keepersWithDuplicates: number;
  verdicts: Record<string, number>;
  rejectReasons: Record<string, number>;
  keptFlags: { captures: number; byFlag: Record<string, number> };
  log: { actions: number; undos: number; redos: number; sessions: number; integrityProblems: string[] };
  verification: SourceVerification | null;
  readyForPhase3: boolean;
  files: { report: string; summary: string; byBatch: string; flaggedKeeps: string; decisionsCsv: string; decisionsJson: string };
}

/** Where a duplicate came from: its jam group, a neighbor marked by hand, or a rescan elsewhere. */
export function duplicateKind(d: CaptureSummary, keeper: CaptureSummary | undefined): DuplicateKind {
  if (keeper && d.jamGroup && d.jamGroup === keeper.jamGroup) return 'jam';
  if (keeper && keeper.batch === d.batch && Math.abs(keeper.sequence - d.sequence) <= DEFAULT_WINDOW) return 'neighbor';
  return 'rescan';
}

const flagType = (flag: string) => flag.replace(/ \(.*\)$/, '');

export function buildFinalSummary(db: Db, verification: SourceVerification | null): Omit<FinalSummary, 'files'> {
  const captures = loadCaptureSummaries(db);
  const byId = new Map(captures.map((c) => [c.captureId, c]));
  const zero = () => Object.fromEntries(DECISIONS.map((d) => [d, 0])) as Record<Decision, number>;

  const counts = zero();
  const batches = new Map<string, { batch: string; captures: number } & Record<Decision, number>>();
  const duplicates: Record<DuplicateKind, number> = { jam: 0, neighbor: 0, rescan: 0 };
  const keepers = new Set<string>();
  const rejectReasons: Record<string, number> = {};
  const byFlag: Record<string, number> = {};
  let flaggedKeeps = 0;
  for (const c of captures) {
    counts[c.decision]++;
    const b = batches.get(c.batch) ?? { batch: c.batch, captures: 0, ...zero() };
    b.captures++;
    b[c.decision]++;
    batches.set(c.batch, b);
    if (c.decision === 'duplicate') {
      duplicates[duplicateKind(c, c.duplicateOf ? byId.get(c.duplicateOf) : undefined)]++;
      if (c.duplicateOf) keepers.add(c.duplicateOf);
    }
    if (c.decision === 'reject') rejectReasons[c.reason ?? '(no reason)'] = (rejectReasons[c.reason ?? '(no reason)'] ?? 0) + 1;
    if (c.decision === 'keep' && c.flags.length) {
      flaggedKeeps++;
      for (const f of new Set(c.flags.map(flagType))) byFlag[f] = (byFlag[f] ?? 0) + 1;
    }
  }
  const verdicts = Object.fromEntries(
    allRows<{ verdict: string; n: number }>(db, 'SELECT verdict, COUNT(*) AS n FROM relation_verdicts GROUP BY verdict ORDER BY verdict').map((r) => [r.verdict, r.n])
  );
  const kinds = Object.fromEntries(allRows<{ kind: string; n: number }>(db, 'SELECT kind, COUNT(*) AS n FROM decision_actions GROUP BY kind').map((r) => [r.kind, r.n]));
  const sessions = allRows<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM review_sessions')[0]?.n ?? 0;
  const problems = integrityProblems(db);
  const ready = counts.undecided === 0 && counts['needs-review'] === 0 && !problems.length && verification?.ok === true && verification.hashed;

  return {
    generatedAt: new Date().toISOString(),
    captures: captures.length,
    counts,
    byBatch: [...batches.values()].sort((a, b) => a.batch.localeCompare(b.batch, 'en', { numeric: true })),
    duplicates,
    keepersWithDuplicates: keepers.size,
    verdicts,
    rejectReasons,
    keptFlags: { captures: flaggedKeeps, byFlag },
    log: { actions: kinds.do ?? 0, undos: kinds.undo ?? 0, redos: kinds.redo ?? 0, sessions, integrityProblems: problems },
    verification,
    readyForPhase3: ready
  };
}

const n = (v: number) => v.toLocaleString('en-US');

function verificationHtml(v: SourceVerification | null): string {
  if (!v) return '<p class="bad">Source verification was not run.</p>';
  const list = (title: string, items: string[]) =>
    items.length ? `<p class="bad">${escapeHtml(title)} (${items.length}):</p><ul>${items.slice(0, 50).map((i) => `<li>${escapeHtml(i)}</li>`).join('')}${items.length > 50 ? `<li>… ${items.length - 50} more in phase2-summary.json</li>` : ''}</ul>` : '';
  return `
    <p class="${v.ok ? 'good' : 'bad'}"><b>${v.ok ? 'Unchanged.' : 'Problems found.'}</b>
      ${n(v.filesFound)} files found, ${n(v.filesExpected)} expected from the Phase 1 inventory;
      ${v.hashed ? `${n(v.filesHashed)} re-hashed (${(v.bytesHashed / 1e9).toFixed(1)} GB), every SHA-256 compared` : '<b>not re-hashed</b> (sizes and times only)'};
      ${(v.seconds / 60).toFixed(1)} minutes, started ${escapeHtml(v.startedAt)}.</p>
    <ul>
      <li>Missing files: ${v.missing.length}</li>
      <li>Changed files (size, modification time or content): ${v.changed.length}</li>
      <li>Files not in the inventory: ${v.unexpected.length}</li>
      <li>Unreadable: ${v.unreadable.length}</li>
      <li>Captures whose review images came from a JPEG that no longer matches: ${v.featureMismatches.length}</li>
      <li>Folders changed after the last Phase 1 run (${escapeHtml(v.inventoryCompletedAt ?? 'never')}): ${v.foldersChanged.length}
        <span class="dim">(a folder's time changes when anything in it is created, renamed or deleted)</span></li>
      <li>Hidden macOS files (._ and .DS_Store, ignored by the inventory): ${v.hiddenFiles}, changed after the last Phase 1 run: ${v.hiddenChanged.length}</li>
    </ul>
    ${list('Missing', v.missing)}
    ${list('Changed', v.changed.map((c) => `${c.path}: ${c.what}`))}
    ${list('Not in the inventory', v.unexpected)}
    ${list('Unreadable', v.unreadable.map((u) => `${u.path}: ${u.message}`))}
    ${list('Feature hash mismatches', v.featureMismatches)}
    ${list('Folders changed', v.foldersChanged.map((f) => `${f.path} (${f.modified})`))}
    ${v.hiddenChanged.length ? `<p>Hidden files changed after the inventory (macOS metadata, not image content):</p><ul>${v.hiddenChanged.map((h) => `<li>${escapeHtml(h.path)} (${escapeHtml(h.modified)})</li>`).join('')}</ul>` : ''}`;
}

export function writeFinalReport(db: Db, reportsDir: string, verification: SourceVerification | null): FinalSummary {
  const dir = path.join(reportsDir, 'final');
  fs.mkdirSync(dir, { recursive: true });
  const exported = exportDecisions(db, reportsDir);
  const s = buildFinalSummary(db, verification);
  const files = {
    report: path.join(dir, 'phase2-report.html'),
    summary: path.join(dir, 'phase2-summary.json'),
    byBatch: path.join(dir, 'decisions-by-batch.csv'),
    flaggedKeeps: path.join(dir, 'kept-with-flags.csv'),
    decisionsCsv: exported.csv,
    decisionsJson: exported.json
  };

  fs.writeFileSync(
    files.byBatch,
    toCsv(['batch', 'captures', ...DECISIONS], [...s.byBatch.map((b) => [b.batch, b.captures, ...DECISIONS.map((d) => b[d])]), ['total', s.captures, ...DECISIONS.map((d) => s.counts[d])]])
  );
  const flagged = loadCaptureSummaries(db).filter((c) => c.decision === 'keep' && c.flags.length);
  fs.writeFileSync(files.flaggedKeeps, toCsv(['capture_id', 'batch', 'stem', 'flags', 'sharpness'], flagged.map((c) => [c.captureId, c.batch, c.stem, c.flags.join('; '), c.sharpness === null ? null : Math.round(c.sharpness)])));

  const summary: FinalSummary = { ...s, files };
  fs.writeFileSync(files.summary, `${JSON.stringify(summary, null, 2)}\n`);

  const row = (cells: Array<string | number>, tag = 'td') => `<tr>${cells.map((c) => `<${tag}>${typeof c === 'number' ? n(c) : escapeHtml(c)}</${tag}>`).join('')}</tr>`;
  const decisionTable = `<table>${row(['Batch', 'Captures', 'Keep', 'Reject', 'Duplicate', 'Needs review', 'Undecided'], 'th')}
    ${s.byBatch.map((b) => row([b.batch, b.captures, b.keep, b.reject, b.duplicate, b['needs-review'], b.undecided])).join('')}
    ${row(['Total', s.captures, s.counts.keep, s.counts.reject, s.counts.duplicate, s.counts['needs-review'], s.counts.undecided], 'th')}</table>`;
  const kv = (o: Record<string, number>) => Object.entries(o).map(([k, v]) => `${escapeHtml(k)} ${n(v)}`).join(' · ') || 'none';

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>SlideScan Phase 2 report</title>
<style>
body { font: 14px/1.5 -apple-system, system-ui, sans-serif; margin: 24px auto; max-width: 980px; padding: 0 16px; color: #222; }
h1 { font-size: 22px; } h2 { font-size: 17px; margin-top: 28px; border-bottom: 1px solid #ddd; }
table { border-collapse: collapse; } td, th { padding: 3px 10px; text-align: right; border-bottom: 1px solid #eee; }
td:first-child, th:first-child { text-align: left; } .good { color: #186a2b; } .bad { color: #a11; } .dim { color: #777; }
.verdict { font-size: 16px; padding: 10px 14px; border-radius: 6px; background: ${s.readyForPhase3 ? '#e8f5ea' : '#fdeaea'}; }
</style></head><body>
<h1>SlideScan Phase 2: final report</h1>
<p class="dim">Generated ${escapeHtml(s.generatedAt)}</p>
<p class="verdict">${
    s.readyForPhase3
      ? `<b>Ready for Phase 3.</b> Every capture is decided, the decision log is consistent and the source scans are unchanged. ${n(s.counts.keep)} captures are marked Keep.`
      : `<b>Not ready for Phase 3.</b> ${[
          s.counts.undecided ? `${n(s.counts.undecided)} undecided` : '',
          s.counts['needs-review'] ? `${n(s.counts['needs-review'])} need review` : '',
          s.log.integrityProblems.length ? 'decision log problems' : '',
          !s.verification?.ok ? 'source verification did not pass' : !s.verification.hashed ? 'the source files were not re-hashed (--quick)' : ''
        ].filter(Boolean).join(', ')}.`
  }</p>

<h2>Decisions</h2>
${decisionTable}
<p>Duplicates: ${n(s.counts.duplicate)} extra copies of ${n(s.keepersWithDuplicates)} kept captures:
  ${n(s.duplicates.jam)} from scanner jams, ${n(s.duplicates.neighbor)} neighbors marked by hand, ${n(s.duplicates.rescan)} rescans elsewhere in the collection.
  Duplicates and rejects are only left out of later phases; every file stays where it is.</p>
<p>Reject reasons: ${kv(s.rejectReasons)}</p>
<p>Same-image verdicts: ${kv(s.verdicts)} <span class="dim">(same-slide: one kept, the rest duplicates · keep-both: the same picture, both kept · not-same-slide: a suggestion turned down)</span></p>

<h2>Kept captures with flags (for Phase 3)</h2>
<p>${n(s.keptFlags.captures)} kept captures carry an advisory flag: ${kv(s.keptFlags.byFlag)}. Listed in kept-with-flags.csv.
  Some slides were also scanned mirrored (text reads backwards); orientation and mirroring are Phase 3.</p>

<h2>Source verification</h2>
${verificationHtml(s.verification)}

<h2>Decision log</h2>
<p>${n(s.log.actions)} actions, ${n(s.log.undos)} undos, ${n(s.log.redos)} redos over ${n(s.log.sessions)} review sessions.
  Integrity: ${s.log.integrityProblems.length ? `<span class="bad">${s.log.integrityProblems.map(escapeHtml).join('; ')}</span>` : '<span class="good">consistent</span>'}.</p>

<h2>Files</h2>
<ul>${Object.values(files).map((f) => `<li>${escapeHtml(f)}</li>`).join('')}</ul>
</body></html>
`;
  fs.writeFileSync(files.report, html);
  return summary;
}
