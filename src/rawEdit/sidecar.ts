import type { Point } from '../features/geometry.js';
import type { Inset } from '../process/render.js';
import { orientationOps, type Orientation } from '../process/orientation.js';

/**
 * Camera Raw sidecars that open a slide's ARW the way SlideScan rendered it: turned and
 * mirrored (tiff:Orientation), straightened and cropped (crs:Crop*). No tone settings.
 *
 * How Camera Raw reads the crop, established by tests in Camera Raw 19.0 (December 2026):
 *
 * - CropLeft/CropTop is the crop's top-left CORNER and CropRight/CropBottom its bottom-right
 *   corner, as fractions of the capture's width and height (6000 × 4000), measured in the
 *   capture as the camera recorded it: before tiff:Orientation turns or mirrors it. The
 *   corners are the rectangle's own (the one at the start of its top edge, and the opposite
 *   one), not the edges of a box around it.
 * - CropAngle is the rectangle's rotation in degrees, in the same frame: the angle of its
 *   top edge, positive clockwise (image y runs down).
 * - Width and height follow from the two corners and the angle; tiff:Orientation then turns
 *   and mirrors the cropped picture. Validated for orientations 3, 4, 7 and 8, sizes exact.
 * - A crop that runs past the capture's edges is shrunk by Camera Raw to the largest
 *   rectangle of the same shape and angle that fits, and moved inside. SlideScan keeps such
 *   a crop (the uncaptured part is black), so for those slides Camera Raw's crop is tighter.
 */

/** The capture size Camera Raw's crop fractions were validated against (the camera's full frame). */
export const CAMERA_RAW_FRAME = { width: 6000, height: 4000 };

export interface CameraRawCrop {
  /** tiff:Orientation, the same codes as SlideScan's. */
  orientation: Orientation;
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** Degrees. */
  angle: number;
  /** The crop rectangle in capture pixels, before turning. */
  width: number;
  height: number;
  /** Largest distance, in pixels, from SlideScan's crop corners to the rectangle written (0 for a straight-sided crop). */
  misfit: number;
  /** All four corners inside the capture: Camera Raw shows exactly SlideScan's crop. */
  insideFrame: boolean;
}

export interface CameraRawSize {
  width: number;
  height: number;
  /** Camera Raw shrinks a crop that doesn't fit the capture; 1 when it fits. */
  scale: number;
}

const len = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);
const ang = (a: Point, b: Point) => Math.atan2(b.y - a.y, b.x - a.x);
const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;

/** SlideScan's final crop in capture pixels (TL TR BR BL of the output before turning): the quad less the total inset, as the renderer maps it. */
export function finalCorners(quad: Point[], inset: Inset): Point[] {
  const [q0, q1, q2, q3] = quad as [Point, Point, Point, Point];
  const at = (u: number, v: number): Point => {
    const lx = q0.x + (q3.x - q0.x) * v, ly = q0.y + (q3.y - q0.y) * v;
    const rx = q1.x + (q2.x - q1.x) * v, ry = q1.y + (q2.y - q1.y) * v;
    return { x: lx + (rx - lx) * u, y: ly + (ry - ly) * u };
  };
  return [at(inset.left, inset.top), at(1 - inset.right, inset.top), at(1 - inset.right, 1 - inset.bottom), at(inset.left, 1 - inset.bottom)];
}

/**
 * The Camera Raw crop for SlideScan's settings: the rectangle through the final crop's
 * corners (its mean side angle, centre and side lengths), as corner fractions of the capture.
 */
export function cameraRawCrop(quad: Point[], inset: Inset, orientation: Orientation, frame = CAMERA_RAW_FRAME): CameraRawCrop {
  const c = finalCorners(quad, inset) as [Point, Point, Point, Point];
  const th = (ang(c[0], c[1]) + ang(c[3], c[2]) + ang(c[0], c[3]) - Math.PI / 2 + ang(c[1], c[2]) - Math.PI / 2) / 4;
  const e1 = { x: Math.cos(th), y: Math.sin(th) };
  const e2 = { x: -Math.sin(th), y: Math.cos(th) };
  const ctr = { x: (c[0].x + c[1].x + c[2].x + c[3].x) / 4, y: (c[0].y + c[1].y + c[2].y + c[3].y) / 4 };
  const w = (len(c[0], c[1]) + len(c[3], c[2])) / 2;
  const h = (len(c[0], c[3]) + len(c[1], c[2])) / 2;
  const tl = { x: ctr.x - (e1.x * w) / 2 - (e2.x * h) / 2, y: ctr.y - (e1.y * w) / 2 - (e2.y * h) / 2 };
  const rect = [tl, { x: tl.x + e1.x * w, y: tl.y + e1.y * w }, { x: tl.x + e1.x * w + e2.x * h, y: tl.y + e1.y * w + e2.y * h }, { x: tl.x + e2.x * h, y: tl.y + e2.y * h }];
  const br = rect[2]!;
  const slack = 0.5;
  return {
    orientation,
    left: tl.x / frame.width,
    top: tl.y / frame.height,
    right: br.x / frame.width,
    bottom: br.y / frame.height,
    angle: (th * 180) / Math.PI,
    width: w,
    height: h,
    misfit: Math.max(...c.map((p, i) => len(p, rect[i]!))),
    insideFrame: rect.every((p) => p.x >= -slack && p.y >= -slack && p.x <= frame.width + slack && p.y <= frame.height + slack)
  };
}

/** The size Camera Raw shows for these crop values, after turning: the validated reading, with its shrink for a crop that doesn't fit. */
export function cameraRawSize(crop: Pick<CameraRawCrop, 'orientation' | 'left' | 'top' | 'right' | 'bottom' | 'angle'>, frame = CAMERA_RAW_FRAME): CameraRawSize {
  const t = (crop.angle * Math.PI) / 180;
  const dx = (crop.right - crop.left) * frame.width;
  const dy = (crop.bottom - crop.top) * frame.height;
  const w = dx * Math.cos(t) + dy * Math.sin(t);
  const h = -dx * Math.sin(t) + dy * Math.cos(t);
  const c = Math.abs(Math.cos(t)), s = Math.abs(Math.sin(t));
  const scale = Math.min(1, frame.width / (w * c + h * s), frame.height / (w * s + h * c));
  const quarter = orientationOps(crop.orientation).rotate % 180 !== 0;
  const [ow, oh] = quarter ? [h, w] : [w, h];
  return { width: Math.round(ow * scale), height: Math.round(oh * scale), scale };
}

/**
 * The sidecar: exactly the attributes the validation tests used. Fractions to 6 places
 * (under 0.01 px on 6000 × 4000), angle to 6.
 */
export function sidecarXml(crop: CameraRawCrop): string {
  const f = (v: number) => round(v, 6).toFixed(6);
  return `<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:tiff="http://ns.adobe.com/tiff/1.0/"
    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
   tiff:Orientation="${crop.orientation}"
   crs:HasCrop="True"
   crs:CropTop="${f(crop.top)}"
   crs:CropLeft="${f(crop.left)}"
   crs:CropBottom="${f(crop.bottom)}"
   crs:CropRight="${f(crop.right)}"
   crs:CropAngle="${f(crop.angle)}"
   crs:CropConstrainToWarp="0"/>
 </rdf:RDF>
</x:xmpmeta>
`;
}
