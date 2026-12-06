import sharp, { type Sharp } from 'sharp';
import { orientationOps, type Orientation } from './orientation.js';

/**
 * Show an image in an orientation: mirror first, then turn clockwise (the meaning of the
 * codes in orientation.ts). Two separate sharp passes, so the order never depends on how
 * sharp arranges its own pipeline.
 */
export async function orientImage(input: string | Buffer, o: Orientation): Promise<Sharp> {
  const { rotate, mirror } = orientationOps(o);
  const mirrored = mirror ? await sharp(input).flop().toBuffer() : input;
  return sharp(mirrored).rotate(rotate);
}
