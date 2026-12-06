import type { ImageStats } from './analysis.js';

/**
 * Proposed automatic corrections (Stage A: computed and recorded, not applied).
 * Conservative and per slide, from the picture's own statistics; every step capped and
 * explained. A strongly colored but saturated slide (sunset, tungsten light) is not
 * "faded": fading means unbalanced channel ranges *and* low saturation.
 */

export const LIMITS = {
  /** Black point moves down only if the darkest picture is at least this light. */
  blackFloor: 6,
  maxBlackShift: 24,
  /** White point moves up only if the brightest picture is at most this. */
  whiteCeiling: 245,
  maxWhiteShift: 30,
  fadeImbalance: 1.25,
  fadeSaturation: 0.22,
  maxGain: 1.3,
  heavyFadeImbalance: 1.6,
  darkLuma: 60,
  brightLuma: 170,
  maxExposureEv: 0.5,
  largeClipped: 0.1
};

export interface CorrectionProposal {
  /** Levels applied to all channels alike: input black and white points (0–255). */
  blackPoint: number;
  whitePoint: number;
  /** Per-channel gains (R, G, B) for fading, or null. */
  gains: [number, number, number] | null;
  /** Midtone adjustment in EV (gamma), 0 for none. */
  exposureEv: number;
  reasons: string[];
  /** Advisory: candidates for detailed restoration, not fixed automatically. */
  restoration: string[];
  /** Nothing proposed: the slide is left as scanned. */
  none: boolean;
}

const round = (v: number, d = 3) => Math.round(v * 10 ** d) / 10 ** d;

export function proposeCorrections(s: ImageStats, quality: { sharpness: number | null; contrast: number | null }): CorrectionProposal {
  const reasons: string[] = [];
  const restoration: string[] = [];
  const darkest = Math.min(...s.percentiles.map((p) => p.p001));
  const brightest = Math.max(...s.percentiles.map((p) => p.p999));

  let blackPoint = 0;
  if (darkest >= LIMITS.blackFloor) {
    blackPoint = Math.min(darkest, LIMITS.maxBlackShift);
    reasons.push(`darkest tones at ${darkest}: black point to ${blackPoint}${darkest > LIMITS.maxBlackShift ? ' (capped)' : ''}`);
  }
  let whitePoint = 255;
  if (brightest <= LIMITS.whiteCeiling) {
    whitePoint = Math.max(brightest, 255 - LIMITS.maxWhiteShift);
    reasons.push(`brightest tones at ${brightest}: white point to ${whitePoint}${255 - brightest > LIMITS.maxWhiteShift ? ' (capped)' : ''}`);
  }

  const ranges = s.percentiles.map((p) => Math.max(1, p.p995 - p.p005));
  const imbalance = Math.max(...ranges) / Math.min(...ranges);
  let gains: [number, number, number] | null = null;
  if (imbalance >= LIMITS.fadeImbalance && s.meanSaturation < LIMITS.fadeSaturation) {
    const widest = Math.max(...ranges);
    gains = ranges.map((r) => round(Math.min(LIMITS.maxGain, widest / r))) as [number, number, number];
    const names = ['red', 'green', 'blue'];
    reasons.push(
      `faded: channel ranges unbalanced ${imbalance.toFixed(2)}× at low saturation (${s.meanSaturation.toFixed(2)}); boost ${gains
        .map((g, i) => (g > 1.005 ? `${names[i]} ×${g.toFixed(2)}` : ''))
        .filter(Boolean)
        .join(', ')}`
    );
    if (imbalance >= LIMITS.heavyFadeImbalance) restoration.push(`heavy fading (${imbalance.toFixed(2)}×), beyond the capped correction`);
  }

  let exposureEv = 0;
  if (s.meanLuma < LIMITS.darkLuma) {
    exposureEv = round(Math.min(LIMITS.maxExposureEv, Math.log2(90 / Math.max(1, s.meanLuma))), 2);
    reasons.push(`dark (mean ${s.meanLuma}): midtones +${exposureEv} EV`);
  } else if (s.meanLuma > LIMITS.brightLuma) {
    exposureEv = round(Math.max(-LIMITS.maxExposureEv, Math.log2(150 / s.meanLuma)), 2);
    reasons.push(`bright (mean ${s.meanLuma}): midtones ${exposureEv} EV`);
  }

  if (s.clippedHighlights >= LIMITS.largeClipped) restoration.push(`${(s.clippedHighlights * 100).toFixed(0)}% of the picture clipped bright (possible RAW candidate)`);
  if (quality.sharpness !== null && quality.sharpness < 100) restoration.push('very soft');
  if (quality.contrast !== null && quality.contrast < 22) restoration.push('very low contrast');

  const none = blackPoint === 0 && whitePoint === 255 && !gains && exposureEv === 0;
  return { blackPoint, whitePoint, gains, exposureEv, reasons, restoration, none };
}
