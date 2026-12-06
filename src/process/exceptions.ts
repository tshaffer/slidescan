import type { Point } from '../features/geometry.js';
import { frameEdgeLoss, NEGLIGIBLE_MISSING, SIDES, type Side } from './crop.js';
import type { Resolved } from './renderRun.js';

/**
 * Stage D: whether a slide was cut off during scanning, and by how much. Two sources:
 * the suggested window running past the camera frame (measured, `crop.missing`), and a
 * window side lying on the frame edge, where Stage A stopped the window and the slide may
 * continue past it (estimated from the slide's shape, or unknown).
 */
export interface CutOffInfo {
  /** Worth a look: measured loss of 0.5% or more, or loss beyond the frame edge that can't be ruled out. */
  possible: boolean;
  sides: Side[];
  /** Estimated missing share of the slide; null when part of it can't be estimated. */
  missing: number | null;
  /** Measured share per side (window past the frame); frame-edge sides read 0 here. */
  measured: Record<Side, number>;
  frameEdge: Side[];
  text: string;
}

const pct = (v: number) => `${(v * 100).toFixed(1)}%`;

export function cutOffInfo(x: Resolved, aspect: number): CutOffInfo {
  const m = x.crop.missing;
  const edge = frameEdgeLoss(JSON.parse(x.row.corners_json) as Point[], x.row.original_width, x.row.original_height, x.crop.weakSides ?? [], aspect);
  const measuredSides = SIDES.filter((s) => m[s] > 0);
  const sides = SIDES.filter((s) => measuredSides.includes(s) || edge.sides.includes(s));
  const edgeMatters = edge.sides.length > 0 && (edge.missing === null || edge.missing >= NEGLIGIBLE_MISSING);
  const possible = x.crop.class === 'cut-off' || edgeMatters;
  const missing = edgeMatters ? (edge.missing === null ? null : Math.round((m.total + edge.missing) * 10000) / 10000) : m.total;
  const parts: string[] = [];
  if (measuredSides.length) parts.push(`past the camera frame: ${measuredSides.map((s) => `${s} ~${pct(m[s])}`).join(', ')}`);
  if (edgeMatters)
    parts.push(
      edge.missing === null
        ? `lies on the frame edge at ${edge.sides.join(', ')}: how much is missing there can't be measured (${edge.basis})`
        : `lies on the frame edge at ${edge.sides.join(', ')}: about ${pct(edge.missing)} more missing (${edge.basis})`
    );
  return { possible, sides, missing, measured: { top: m.top, right: m.right, bottom: m.bottom, left: m.left }, frameEdge: edge.sides, text: parts.join('; ') };
}
