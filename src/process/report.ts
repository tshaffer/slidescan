import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db.js';
import { allRows } from '../db.js';
import type { CropSuggestion, Side } from './crop.js';
import type { CorrectionProposal } from './corrections.js';
import type { ImageStats } from './analysis.js';
import { describeOrientation, isOrientation, orientationOps, type Orientation } from './orientation.js';
import {
  classifierVote,
  DEFAULT_THRESHOLDS,
  faceVote,
  sameUp,
  suggestOrientation,
  textVote,
  type OrientationThresholds,
  type VisionEvidence
} from './orientationSuggest.js';
import { batchDefaults } from './suggest.js';

/**
 * Phase 3 Stage A checkpoint report: the user's calibration labels against every
 * orientation signal (batch defaults are leave-one-out, so a slide's own label never
 * predicts itself), confidence coverage across the collection, crop classes with the
 * estimated missing areas, insets, proposed corrections and errors. Read-only.
 */

interface Row {
  capture_id: string;
  batch: string;
  stem: string;
  vision_json: string | null;
  crop_json: string | null;
  corrections_json: string | null;
  error: string | null;
  label: number | null;
  confirmed: number | null;
  unclear: number | null;
}

export interface Labeled {
  id: string;
  batch: string;
  stem: string;
  label: Orientation;
  evidence: VisionEvidence | null;
}

export interface SignalScore {
  signal: string;
  votes: number;
  correct: number;
  coverage: number;
  accuracy: number | null;
}

const pct = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : 0);
const share = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 1000 : 0);
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const parse = <T>(s: string | null): T | null => (s ? (JSON.parse(s) as T) : null);

function mode(values: Orientation[]): { orientation: Orientation; count: number } | null {
  if (!values.length) return null;
  const counts = new Map<Orientation, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  const [orientation, count] = [...counts].sort((a, b) => b[1] - a[1])[0]!;
  return { orientation, count };
}

/** Batch default for one slide from the other labels in its batch (the same rule as batchDefaults). */
export function leaveOneOutDefault(all: Labeled[], item: Labeled): Orientation | null {
  const others = all.filter((x) => x.batch === item.batch && x.id !== item.id).map((x) => x.label);
  if (others.length < 5) return null;
  const m = mode(others)!;
  return m.count / others.length >= 0.6 ? m.orientation : null;
}

function score(signal: string, items: Labeled[], vote: (x: Labeled) => Orientation | null): SignalScore {
  let votes = 0;
  let correct = 0;
  for (const x of items) {
    const v = vote(x);
    if (v === null) continue;
    votes++;
    if (sameUp(v, x.label)) correct++;
  }
  return { signal, votes, correct, coverage: share(votes, items.length), accuracy: votes ? share(correct, votes) : null };
}

/** Replay the combined suggestion against the labels with the given thresholds. */
export function evaluateThresholds(items: Labeled[], t: OrientationThresholds) {
  let confident = 0;
  let confidentRight = 0;
  let right = 0;
  let mirrorFalse = 0;
  let mirrorMissed = 0;
  const wrongConfident: Array<{ batch: string; stem: string; label: Orientation; suggested: Orientation; basis: string; reasons: string[] }> = [];
  for (const x of items) {
    const s = suggestOrientation(x.evidence, leaveOneOutDefault(items, x), t);
    const ok = s.orientation === x.label;
    if (ok) right++;
    const labelMirror = orientationOps(x.label).mirror;
    if (s.mirrorEvidence && !labelMirror) mirrorFalse++;
    if (!s.mirrorEvidence && labelMirror) mirrorMissed++;
    if (s.confident) {
      confident++;
      if (ok) confidentRight++;
      else wrongConfident.push({ batch: x.batch, stem: x.stem, label: x.label, suggested: s.orientation, basis: s.basis, reasons: s.reasons });
    }
  }
  return {
    thresholds: t,
    labeled: items.length,
    right,
    accuracy: share(right, items.length),
    confident,
    confidentCoverage: share(confident, items.length),
    confidentAccuracy: confident ? share(confidentRight, confident) : null,
    mirrorFalse,
    mirrorMissed,
    wrongConfident
  };
}

/** Minimum labels before the report recommends thresholds; and the accuracy confident suggestions must keep. */
export const MIN_LABELS_FOR_RECOMMENDATION = 50;
export const CONFIDENT_ACCURACY_TARGET = 0.98;

export function buildProcessReport(db: Db) {
  const rows = allRows<Row>(
    db,
    `SELECT p.capture_id, b.relative_path AS batch, c.stem_key AS stem, p.vision_json, p.crop_json, p.corrections_json, p.error,
            s.orientation AS label, s.orientation_confirmed AS confirmed, s.orientation_unclear AS unclear
       FROM process_suggestions p JOIN captures c USING(capture_id) JOIN batches b ON b.batch_id = c.batch_id
       LEFT JOIN process_settings s USING(capture_id)
      ORDER BY b.relative_path, c.stem_key`
  );
  const sampleSize = allRows<{ n: number }>(db, `SELECT COUNT(*) AS n FROM calibration_samples WHERE purpose = 'orientation'`)[0]?.n ?? 0;

  // ---- Calibration ----
  const labeled: Labeled[] = rows
    .filter((r) => r.confirmed === 1 && r.unclear !== 1 && isOrientation(r.label))
    .map((r) => ({ id: r.capture_id, batch: r.batch, stem: r.stem, label: r.label as Orientation, evidence: parse<VisionEvidence>(r.vision_json) }));
  const unclear = rows.filter((r) => r.confirmed === 1 && r.unclear === 1).length;
  const labelCounts: Record<string, number> = {};
  for (const x of labeled) labelCounts[x.label] = (labelCounts[x.label] ?? 0) + 1;

  const perBatch = new Map<string, Orientation[]>();
  for (const x of labeled) perBatch.set(x.batch, [...(perBatch.get(x.batch) ?? []), x.label]);
  const batchLabels = [...perBatch].map(([batch, labels]) => {
    const m = mode(labels)!;
    const counts: Record<string, number> = {};
    for (const l of labels) counts[l] = (counts[l] ?? 0) + 1;
    return { batch, labels: labels.length, counts, mode: m.orientation, share: share(m.count, labels.length) };
  });

  const signals: SignalScore[] = [
    score('batch default (from the other labels in the batch)', labeled, (x) => leaveOneOutDefault(labeled, x)),
    ...[0.05, 0.1, 0.15, 0.2, 0.3, 0.4].map((m) =>
      score(`scene classifier, margin ≥ ${m}`, labeled, (x) => {
        const v = x.evidence ? classifierVote(x.evidence) : null;
        return v && v.margin >= m ? v.best : null;
      })
    ),
    ...[15, 25, 35].map((roll) => score(`upright faces, |roll| < ${roll}°`, labeled, (x) => (x.evidence ? faceVote(x.evidence, roll) : null))),
    ...[3, 5, 8].map((letters) =>
      score(`text in one rotation, ≥ ${letters} letters`, labeled, (x) => (x.evidence ? (textVote(x.evidence, letters)?.orientation ?? null) : null))
    )
  ];

  const current = evaluateThresholds(labeled, DEFAULT_THRESHOLDS);
  // Sweep: the widest confident coverage while confident suggestions stay at the accuracy target.
  const sweep: Array<Omit<ReturnType<typeof evaluateThresholds>, 'wrongConfident'> & { wrongConfident: number }> = [];
  for (const classifierMargin of [0.05, 0.1, 0.15, 0.2])
    for (const classifierConfident of [0.2, 0.3, 0.4, 0.5])
      for (const textLetters of [3, 5, 8])
        for (const faceRoll of [15, 25, 35]) {
          if (classifierConfident < classifierMargin) continue;
          const e = evaluateThresholds(labeled, { classifierMargin, classifierConfident, textLetters, faceRoll });
          sweep.push({ ...e, wrongConfident: e.wrongConfident.length });
        }
  const safe = sweep.filter((s) => s.confidentAccuracy !== null && s.confidentAccuracy >= CONFIDENT_ACCURACY_TARGET);
  safe.sort((a, b) => b.confidentCoverage - a.confidentCoverage || b.accuracy - a.accuracy);
  const recommended = labeled.length >= MIN_LABELS_FOR_RECOMMENDATION ? (safe[0] ?? null) : null;

  // ---- Collection-wide suggestions with the current batch defaults ----
  const defaults = batchDefaults(db);
  const withVision = rows.filter((r) => r.vision_json);
  const byBasis: Record<string, { confident: number; unsure: number }> = {};
  const suggestedCounts: Record<string, number> = {};
  const mirrorList: Array<{ batch: string; stem: string; words: string }> = [];
  let confidentAll = 0;
  for (const r of withVision) {
    const e = parse<VisionEvidence>(r.vision_json)!;
    const s = suggestOrientation(e, defaults.get(r.batch)?.orientation ?? null, recommended?.thresholds ?? DEFAULT_THRESHOLDS);
    const b = (byBasis[s.basis] ??= { confident: 0, unsure: 0 });
    if (s.confident) {
      b.confident++;
      confidentAll++;
    } else b.unsure++;
    suggestedCounts[s.orientation] = (suggestedCounts[s.orientation] ?? 0) + 1;
    if (s.mirrorEvidence) mirrorList.push({ batch: r.batch, stem: r.stem, words: Object.values(e.text ?? {}).flatMap((t) => t.words).slice(0, 4).join(' ') });
  }

  // ---- Crop ----
  type StoredCrop = CropSuggestion & { inset: Record<Side, number> & { basis: Record<Side, string> } };
  const crops = rows.map((r) => ({ r, c: parse<StoredCrop>(r.crop_json) })).filter((x): x is { r: Row; c: StoredCrop } => x.c !== null);
  const cropClasses: Record<string, number> = { confident: 0, uncertain: 0, 'cut-off': 0 };
  for (const { c } of crops) cropClasses[c.class] = (cropClasses[c.class] ?? 0) + 1;
  const missingBuckets = [
    { label: '0.5–2%', lo: 0.005, hi: 0.02 },
    { label: '2–5%', lo: 0.02, hi: 0.05 },
    { label: '5–8%', lo: 0.05, hi: 0.08 },
    { label: '8% or more', lo: 0.08, hi: Infinity }
  ].map((b) => ({ label: b.label, count: crops.filter(({ c }) => c.class === 'cut-off' && c.missing.total >= b.lo && c.missing.total < b.hi).length }));
  const sides: Side[] = ['top', 'right', 'bottom', 'left'];
  const cutOff = crops
    .filter(({ c }) => c.class === 'cut-off')
    .map(({ r, c }) => ({
      batch: r.batch,
      stem: r.stem,
      missing: c.missing.total,
      sides: sides.filter((s) => c.missing[s] > 0.0005).map((s) => `${s} ${(c.missing[s] * 100).toFixed(1)}%`),
      insideFrameLoss: c.insideFrameLoss
    }))
    .sort((a, b) => b.missing - a.missing);
  const uncertainCrops = crops.filter(({ c }) => c.class === 'uncertain').map(({ r, c }) => ({ batch: r.batch, stem: r.stem, reasons: c.reasons }));
  const extendedWeakSides = crops.filter(({ c }) => c.weakSides.length).length;
  const insetBasis: Record<string, number> = { profile: 0, dark: 0, cap: 0 };
  const insetValues: number[] = [];
  for (const { c } of crops)
    for (const s of sides) {
      insetBasis[c.inset.basis[s]] = (insetBasis[c.inset.basis[s]] ?? 0) + 1;
      insetValues.push(c.inset[s]);
    }
  insetValues.sort((a, b) => a - b);
  const q = (p: number) => insetValues[Math.min(insetValues.length - 1, Math.floor(p * insetValues.length))] ?? 0;

  // ---- Corrections ----
  type StoredCorrections = CorrectionProposal & { stats: ImageStats };
  const corr = rows.map((r) => parse<StoredCorrections>(r.corrections_json)).filter((c): c is StoredCorrections => c !== null);
  const capped = (c: StoredCorrections, prefix: string) => c.reasons.some((x) => x.startsWith(prefix) && x.includes('capped'));
  const proposals: Array<[string, number]> = [
    ['nothing proposed', corr.filter((c) => c.none).length],
    ['black point lowered', corr.filter((c) => c.blackPoint > 0).length],
    ['… at the cap', corr.filter((c) => capped(c, 'darkest')).length],
    ['white point raised', corr.filter((c) => c.whitePoint < 255).length],
    ['… at the cap', corr.filter((c) => capped(c, 'brightest')).length],
    ['fade: channel gains', corr.filter((c) => c.gains).length],
    ['… a gain at the cap', corr.filter((c) => c.gains?.some((g) => g >= 1.3)).length],
    ['midtones brightened', corr.filter((c) => c.exposureEv > 0).length],
    ['midtones darkened', corr.filter((c) => c.exposureEv < 0).length]
  ];
  const restoration: Record<string, number> = {};
  for (const c of corr)
    for (const x of c.restoration) {
      const k = x.replace(/\d+(\.\d+)?/g, 'n');
      restoration[k] = (restoration[k] ?? 0) + 1;
    }

  return {
    generatedAt: new Date().toISOString(),
    suggestions: rows.length,
    calibration: { sample: sampleSize, labeled: labeled.length, unclear, labelCounts, batches: batchLabels, signals, current, recommended, sweepSize: sweep.length },
    collection: {
      withVision: withVision.length,
      thresholds: recommended?.thresholds ?? DEFAULT_THRESHOLDS,
      batchDefaults: Object.fromEntries(defaults),
      byBasis,
      confident: confidentAll,
      suggestedCounts,
      mirrorList
    },
    crop: { classes: cropClasses, missingBuckets, extendedWeakSides, cutOff, uncertain: uncertainCrops, insetBasis, inset: { median: q(0.5), p90: q(0.9), max: q(1) } },
    corrections: { total: corr.length, proposals, restoration, restorationCandidates: corr.filter((c) => c.restoration.length).length },
    errors: {
      analysis: rows.filter((r) => r.error).map((r) => ({ batch: r.batch, stem: r.stem, error: r.error! })),
      vision: rows.filter((r) => parse<VisionEvidence>(r.vision_json)?.error).length,
      noVision: rows.filter((r) => !r.vision_json && !r.error).length
    }
  };
}

type ReportData = ReturnType<typeof buildProcessReport>;

export function writeProcessReport(db: Db, reportsDir: string): { summary: string; html: string; json: string } {
  const d = buildProcessReport(db);
  const outDir = path.join(reportsDir, 'process');
  fs.mkdirSync(outDir, { recursive: true });
  const json = path.join(outDir, 'stage-a-checkpoint.json');
  const html = path.join(outDir, 'stage-a-checkpoint.html');
  fs.writeFileSync(json, `${JSON.stringify(d, null, 2)}\n`);
  fs.writeFileSync(html, renderHtml(d));
  const c = d.calibration;
  const summary = [
    `Stage A checkpoint: ${d.suggestions} suggestions, ${d.collection.withVision} with Vision evidence, ${d.errors.analysis.length} errors.`,
    `Calibration: ${c.labeled} labeled + ${c.unclear} can't tell, of ${c.sample}.`,
    c.labeled
      ? `Current thresholds: ${pct(c.current.right, c.labeled)}% right; confident on ${pct(c.current.confident, c.labeled)}%, of which ${c.current.confidentAccuracy !== null ? (c.current.confidentAccuracy * 100).toFixed(1) : '–'}% right.`
      : 'No labels yet: label the sample in the review screen (Orient, key O).',
    `Collection: ${d.collection.confident} of ${d.collection.withVision} orientations confident (${pct(d.collection.confident, d.collection.withVision)}%), ${d.collection.mirrorList.length} with mirror evidence.`,
    `Crop: ${d.crop.classes.confident} confident, ${d.crop.classes.uncertain} uncertain, ${d.crop.classes['cut-off']} cut-off.`,
    `Corrections: ${d.corrections.proposals[0]![1]} slides need none; ${d.corrections.restorationCandidates} restoration candidates.`
  ].join('\n');
  return { summary, html, json };
}

function renderHtml(d: ReportData): string {
  const table = (head: string[], body: Array<Array<string | number>>) =>
    `<table><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr>${body
      .map((r) => `<tr>${r.map((c) => `<td>${typeof c === 'number' ? c : esc(c)}</td>`).join('')}</tr>`)
      .join('')}</table>`;
  const o = (code: number | string) => `${code} (${describeOrientation(Number(code) as Orientation)})`;
  const p = (v: number | null) => (v === null ? '–' : `${(v * 100).toFixed(1)}%`);
  const c = d.calibration;
  const thresholdRow = (
    label: string,
    e: { thresholds: OrientationThresholds; accuracy: number; confidentCoverage: number; confidentAccuracy: number | null; mirrorFalse: number; mirrorMissed: number },
    wrong: number
  ) => [
    label,
    `margin ${e.thresholds.classifierMargin}, confident ${e.thresholds.classifierConfident}, text ${e.thresholds.textLetters} letters, roll ${e.thresholds.faceRoll}°`,
    p(e.accuracy),
    p(e.confidentCoverage),
    p(e.confidentAccuracy),
    wrong,
    `${e.mirrorFalse} / ${e.mirrorMissed}`
  ];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>SlideScan Phase 3 · Stage A checkpoint</title>
<style>
body { font: 14px -apple-system, system-ui, sans-serif; margin: 24px auto; max-width: 1100px; color: #222; padding: 0 16px; }
table { border-collapse: collapse; margin: 8px 0 18px; } th, td { border: 1px solid #ddd; padding: 3px 8px; text-align: left; vertical-align: top; }
th { background: #f3f3f3; } h2 { margin-top: 30px; border-bottom: 1px solid #ddd; } .dim { color: #777; } details { margin: 6px 0 16px; }
</style></head><body>
<h1>Phase 3 · Stage A checkpoint</h1>
<p class="dim">Generated ${esc(d.generatedAt)} · ${d.suggestions} kept slides with suggestions. Nothing here has been applied: these are suggestions and proposals only.</p>

<h2>1. Orientation calibration</h2>
<p>${c.labeled} slides labeled upright, ${c.unclear} marked “can't tell”, of a sample of ${c.sample}.</p>
${table(['Label', 'Slides'], Object.entries(c.labelCounts).sort((a, b) => b[1] - a[1]).map(([k, v]) => [o(k), v]))}
<h3>Per batch (labels → recommended batch default)</h3>
${table(['Batch', 'Labels', 'Breakdown', 'Most common', 'Share'], c.batches.map((b) => [b.batch, b.labels, Object.entries(b.counts).map(([k, v]) => `${k}: ${v}`).join(', '), o(b.mode), p(b.share)]))}
<h3>Each signal on its own (rotation only: a mirrored label counts as right if “up” matches)</h3>
${table(['Signal', 'Votes', 'Coverage', 'Right', 'Accuracy'], c.signals.map((s) => [s.signal, s.votes, p(s.coverage), s.correct, p(s.accuracy)]))}
<h3>Combined suggestion (exact orientation, mirror included)</h3>
${table(
  ['', 'Thresholds', 'All right', 'Confident on', 'Confident right', 'Wrong but confident', 'Mirror: false / missed'],
  [thresholdRow('Current', c.current, c.current.wrongConfident.length), ...(c.recommended ? [thresholdRow('Recommended', c.recommended, c.recommended.wrongConfident)] : [])]
)}
<p class="dim">${
    c.recommended
      ? `Recommended = the widest confident coverage with confident suggestions at least ${CONFIDENT_ACCURACY_TARGET * 100}% right, from ${c.sweepSize} combinations.`
      : `A recommendation needs at least ${MIN_LABELS_FOR_RECOMMENDATION} labels and a combination that reaches ${CONFIDENT_ACCURACY_TARGET * 100}%.`
  }</p>
${
  c.current.wrongConfident.length
    ? `<h3>Wrong but confident (current thresholds)</h3>${table(
        ['Slide', 'Label', 'Suggested', 'Basis', 'Reasons'],
        c.current.wrongConfident.map((w) => [`${w.batch}/${w.stem}`, o(w.label), o(w.suggested), w.basis, w.reasons.join('; ')])
      )}`
    : ''
}

<h2>2. Orientation across the collection</h2>
<p>${d.collection.confident} of ${d.collection.withVision} suggestions confident (${pct(d.collection.confident, d.collection.withVision)}%), with ${c.recommended ? 'the recommended' : 'the current'} thresholds and these batch defaults:</p>
${table(['Batch', 'Default', 'Share', 'From', 'Basis'], Object.entries(d.collection.batchDefaults).map(([b, x]) => [b, o(x.orientation), p(x.share), x.count, x.basis]))}
${table(['Basis', 'Confident', 'Needs a look'], Object.entries(d.collection.byBasis).map(([k, v]) => [k, v.confident, v.unsure]))}
${table(['Suggested', 'Slides'], Object.entries(d.collection.suggestedCounts).sort((a, b) => b[1] - a[1]).map(([k, v]) => [o(k), v]))}
<p>Mirror evidence (text reading backwards) on ${d.collection.mirrorList.length} slides. Never applied automatically.</p>
${d.collection.mirrorList.length ? `<details><summary>Slides with mirror evidence</summary>${table(['Slide', 'Words read'], d.collection.mirrorList.map((m) => [`${m.batch}/${m.stem}`, m.words]))}</details>` : ''}

<h2>3. Crop</h2>
${table(['Class', 'Slides'], Object.entries(d.crop.classes).map(([k, v]) => [k, v]))}
<p>${d.crop.extendedWeakSides} slides had a weak edge extended to the batch's usual window size (never shrunk).</p>
<h3>Cut-off slides: estimated missing area (estimates only; nothing is generated or filled)</h3>
${table(['Missing', 'Slides'], d.crop.missingBuckets.map((b) => [b.label, b.count]))}
<details><summary>All ${d.crop.cutOff.length} cut-off slides, most missing first</summary>
${table(['Slide', 'Missing', 'By side', 'Picture lost if cropped inside the frame instead'], d.crop.cutOff.map((x) => [`${x.batch}/${x.stem}`, p(x.missing), x.sides.join(', '), p(x.insideFrameLoss)]))}</details>
<details><summary>${d.crop.uncertain.length} uncertain crops</summary>${table(['Slide', 'Reasons'], d.crop.uncertain.map((x) => [`${x.batch}/${x.stem}`, x.reasons.join('; ')]))}</details>
<h3>Mount-edge inset (per side)</h3>
${table(['Basis', 'Sides'], Object.entries(d.crop.insetBasis).map(([k, v]) => [k === 'cap' ? 'cap (1.5%) reached' : k === 'dark' ? 'dark slide: fixed 0.5%' : 'measured', v]))}
<p>Inset median ${(d.crop.inset.median * 100).toFixed(2)}%, 90th percentile ${(d.crop.inset.p90 * 100).toFixed(2)}%, largest ${(d.crop.inset.max * 100).toFixed(2)}% of the side.</p>

<h2>4. Proposed automatic corrections (not applied)</h2>
${table(['Proposal', 'Slides'], d.corrections.proposals)}
<h3>Restoration candidates (advisory)</h3>
<p>${d.corrections.restorationCandidates} of ${d.corrections.total} slides.</p>
${table(['Reason', 'Slides'], Object.entries(d.corrections.restoration).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, v]))}

<h2>5. Errors and exceptions</h2>
<p>${d.errors.analysis.length} analysis errors · ${d.errors.vision} Vision errors · ${d.errors.noVision} without Vision evidence yet.</p>
${d.errors.analysis.length ? table(['Slide', 'Error'], d.errors.analysis.map((e) => [`${e.batch}/${e.stem}`, e.error])) : ''}
</body></html>
`;
}
