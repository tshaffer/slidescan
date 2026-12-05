/**
 * Perceptual hash (DCT, 64 bits) of a 32×32 grayscale image, computed for all
 * eight orientations (four rotations, each with and without a horizontal
 * mirror), so a slide scanned turned or flipped can still be matched.
 */

export const PHASH_SIZE = 32;
export const ORIENTATIONS = ['r0', 'r90', 'r180', 'r270', 'm0', 'm90', 'm180', 'm270'] as const;
export type Orientation = (typeof ORIENTATIONS)[number];

const N = PHASH_SIZE;
const cosTable: number[][] = Array.from({ length: 8 }, (_, u) =>
  Array.from({ length: N }, (_, x) => Math.cos(((2 * x + 1) * u * Math.PI) / (2 * N)))
);

/** Pixel of the oriented image at (x, y), read from the original. Rotations are clockwise; 'm' mirrors first. */
function sourceIndex(orientation: Orientation, x: number, y: number): number {
  const last = N - 1;
  let sx: number;
  let sy: number;
  switch (orientation.slice(1)) {
    case '90': sx = y; sy = last - x; break;
    case '180': sx = last - x; sy = last - y; break;
    case '270': sx = last - y; sy = x; break;
    default: sx = x; sy = y;
  }
  if (orientation.startsWith('m')) sx = last - sx;
  return sy * N + sx;
}

export function phash(pixels: ArrayLike<number>, orientation: Orientation = 'r0'): Buffer {
  if (pixels.length !== N * N) throw new Error(`phash expects ${N}×${N} pixels`);
  // Separable 2-D DCT-II, keeping the 8×8 lowest frequencies.
  const rows: number[][] = [];
  for (let y = 0; y < N; y++) {
    const row: number[] = [];
    for (let u = 0; u < 8; u++) {
      let sum = 0;
      for (let x = 0; x < N; x++) sum += pixels[sourceIndex(orientation, x, y)]! * cosTable[u]![x]!;
      row.push(sum);
    }
    rows.push(row);
  }
  const coefficients: number[] = [];
  for (let v = 0; v < 8; v++) {
    for (let u = 0; u < 8; u++) {
      let sum = 0;
      for (let y = 0; y < N; y++) sum += rows[y]![u]! * cosTable[v]![y]!;
      coefficients.push(sum);
    }
  }
  const ac = coefficients.slice(1).sort((a, b) => a - b);
  const median = (ac[31]! + ac[32]!) / 2;
  const hash = Buffer.alloc(8);
  for (let i = 1; i < 64; i++) {
    if (coefficients[i]! > median) hash[i >> 3]! |= 1 << (7 - (i & 7));
  }
  return hash;
}

/** All eight orientation hashes, concatenated in ORIENTATIONS order (64 bytes). */
export function phashAllOrientations(pixels: ArrayLike<number>): Buffer {
  return Buffer.concat(ORIENTATIONS.map((o) => phash(pixels, o)));
}

export function hammingDistance(a: Buffer, b: Buffer): number {
  let distance = 0;
  for (let i = 0; i < a.length; i++) {
    let v = a[i]! ^ b[i]!;
    while (v) {
      distance += v & 1;
      v >>= 1;
    }
  }
  return distance;
}
