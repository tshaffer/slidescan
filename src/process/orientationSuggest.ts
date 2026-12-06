import { mirrorShown, orientationOps, type Orientation } from './orientation.js';

/**
 * Orientation suggestion from macOS Vision evidence (see vision/orient.swift), a batch
 * default and thresholds. Pure, so the calibration report can replay it against the
 * user's labels with any thresholds.
 *
 * Evidence, strongest first:
 * - text: real English words read clearly. The only automatic evidence for mirroring.
 *   It settles the mirror only: OCR reads the same words in several rotations, and in
 *   calibration its rotation was right 0 times in 5 (checkpoint decision);
 * - faces: found at every rotation, but upright (small roll) only at the right one;
 * - classifier: Vision's scene classifier is most confident when the picture is upright;
 *   trusted only with a clear margin over the next rotation;
 * - the batch default.
 */

export interface VisionEvidence {
  classify?: Record<string, Array<[string, number]>>;
  faces?: Record<string, Array<{ c: number; roll: number; size: number }>>;
  text?: Record<string, { words: string[]; letters: number; conf: number }>;
  horizon?: number | null;
  error?: string;
}

export const ROTATION_CODES: Orientation[] = [1, 6, 3, 8];

export interface OrientationThresholds {
  /** Classifier margin (best minus second-best top confidence) to use it at all. */
  classifierMargin: number;
  /** Margin at which the classifier alone is confident. */
  classifierConfident: number;
  /** Letters of valid words for text to count. */
  textLetters: number;
  /** Faces count as upright when |roll| is under this. */
  faceRoll: number;
}

/**
 * Adopted at the Stage A checkpoint (2026-12-05): the widest confident coverage with
 * confident suggestions at least 98% right on the 208 calibration labels.
 */
export const DEFAULT_THRESHOLDS: OrientationThresholds = { classifierMargin: 0.05, classifierConfident: 0.2, textLetters: 5, faceRoll: 35 };

/** The Stage A starting values, kept for comparison in the checkpoint report. */
export const STAGE_A_THRESHOLDS: OrientationThresholds = { classifierMargin: 0.15, classifierConfident: 0.3, textLetters: 5, faceRoll: 25 };

export type OrientationBasis = 'text' | 'faces' | 'classifier' | 'batch-default' | 'none';

export interface OrientationSuggestion {
  orientation: Orientation;
  confident: boolean;
  basis: OrientationBasis;
  mirrorEvidence: boolean;
  classifier: { best: Orientation; margin: number } | null;
  reasons: string[];
}

export function classifierScores(e: VisionEvidence): Map<Orientation, number> {
  const scores = new Map<Orientation, number>();
  for (const code of ROTATION_CODES) scores.set(code, e.classify?.[String(code)]?.[0]?.[1] ?? 0);
  return scores;
}

export function classifierVote(e: VisionEvidence): { best: Orientation; margin: number } | null {
  if (!e.classify) return null;
  const ranked = [...classifierScores(e).entries()].sort((a, b) => b[1] - a[1]);
  if (!ranked[0] || ranked[0][1] <= 0) return null;
  return { best: ranked[0][0], margin: Math.round((ranked[0][1] - (ranked[1]?.[1] ?? 0)) * 1000) / 1000 };
}

/** The rotation at which faces look upright, if exactly one rotation has upright faces. */
export function faceVote(e: VisionEvidence, maxRoll: number): Orientation | null {
  const upright = ROTATION_CODES.map((code) => ({
    code,
    weight: (e.faces?.[String(code)] ?? []).filter((f) => Math.abs(f.roll) < maxRoll).reduce((s, f) => s + f.c * Math.max(0.05, f.size), 0)
  })).filter((x) => x.weight > 0);
  return upright.length === 1 ? upright[0]!.code : null;
}

/** Text: whether it reads mirrored, and the rotation if it reads in one rotation only. */
export function textVote(e: VisionEvidence, minLetters: number): { mirrored: boolean; orientation: Orientation | null } | null {
  const reads = Object.entries(e.text ?? {})
    .map(([code, t]) => ({ code: Number(code) as Orientation, score: t.letters * t.conf, letters: t.letters }))
    .filter((t) => t.letters >= minLetters);
  if (!reads.length) return null;
  const mirrored = reads.filter((t) => orientationOps(t.code).mirror);
  const plain = reads.filter((t) => !orientationOps(t.code).mirror);
  const sum = (list: typeof reads) => list.reduce((s, t) => s + t.score, 0);
  // Mirrored only if mirrored readings clearly dominate.
  const isMirrored = sum(mirrored) > 2 * sum(plain);
  const side = isMirrored ? mirrored : plain;
  if (!side.length) return null;
  return { mirrored: isMirrored, orientation: side.length === 1 ? side[0]!.code : null };
}

export function suggestOrientation(e: VisionEvidence | null, batchDefault: Orientation | null, t: OrientationThresholds = DEFAULT_THRESHOLDS): OrientationSuggestion {
  const reasons: string[] = [];
  const fallback = batchDefault ?? 1;
  if (!e || e.error) {
    return { orientation: fallback, confident: false, basis: batchDefault ? 'batch-default' : 'none', mirrorEvidence: false, classifier: null, reasons: ['no Vision evidence'] };
  }
  const text = textVote(e, t.textLetters);
  const faces = faceVote(e, t.faceRoll);
  const cls = classifierVote(e);
  const mirror = text?.mirrored ?? false;
  if (mirror) reasons.push(`text reads mirrored (${Object.values(e.text ?? {})[0]?.words.slice(0, 2).join(' ')})`);

  // Rotation, as a non-mirrored code; the mirrored counterpart has the same "up".
  let rotation: Orientation | null = null;
  let basis: OrientationBasis = 'none';
  let confident = false;
  if (faces) {
    rotation = faces;
    basis = 'faces';
    confident = true;
    reasons.push('upright faces');
  } else if (cls && cls.margin >= t.classifierMargin) {
    rotation = cls.best;
    basis = 'classifier';
    confident = cls.margin >= t.classifierConfident || (batchDefault !== null && sameUp(cls.best, batchDefault));
    reasons.push(`scene classifier margin ${cls.margin.toFixed(2)}${confident && cls.margin < t.classifierConfident ? ', agrees with the batch default' : ''}`);
  } else if (batchDefault) {
    rotation = orientationOps(batchDefault).mirror ? mirrorShown(batchDefault) : batchDefault;
    basis = 'batch-default';
    reasons.push('no clear evidence: batch default');
  } else {
    rotation = 1;
    reasons.push('no clear evidence');
  }
  if (text) reasons.push(`text found (${text.mirrored ? 'mirrored' : 'not mirrored'})`);
  const orientation = mirror ? mirrorShown(rotation) : rotation;
  return { orientation, confident, basis, mirrorEvidence: mirror, classifier: cls, reasons };
}

/** Same "up" whether or not mirrored. */
export function sameUp(a: Orientation, b: Orientation): boolean {
  const norm = (o: Orientation) => (orientationOps(o).mirror ? mirrorShown(o) : o);
  return norm(a) === norm(b);
}
