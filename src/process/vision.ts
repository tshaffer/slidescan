import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { VisionEvidence } from './orientationSuggest.js';
import { runTool } from './safety.js';

/**
 * The macOS Vision helper (vision/orient.swift), compiled once into the cache by
 * content hash, then fed analysis-image paths from the cache. It never sees an
 * original: it only reads the paths it is given and writes JSON to stdout.
 */

const swiftSource = path.join(path.dirname(fileURLToPath(import.meta.url)), 'vision', 'orient.swift');

export async function visionHelper(sourceRoot: string, cacheDir: string): Promise<string> {
  const source = fs.readFileSync(swiftSource);
  const binary = path.join(cacheDir, 'bin', `slidescan-vision-${createHash('sha256').update(source).digest('hex').slice(0, 12)}`);
  if (fs.existsSync(binary)) return binary;
  const scratch = path.join(cacheDir, 'scratch', 'swift');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  const temp = `${binary}.${process.pid}.tmp`;
  const result = await runTool(sourceRoot, '/usr/bin/swiftc', ['-O', swiftSource, '-o', temp], { cwd: scratch });
  if (result.code !== 0) throw new Error(`Compiling the Vision helper failed:\n${result.stderr}`);
  fs.renameSync(temp, binary);
  return binary;
}

/** Run the helper over images; results arrive as they are ready. */
export async function runVision(
  sourceRoot: string,
  cacheDir: string,
  binary: string,
  images: string[],
  onResult: (imagePath: string, evidence: VisionEvidence & { ms?: number }) => void
): Promise<void> {
  const result = await runTool(sourceRoot, binary, [], {
    cwd: path.join(cacheDir, 'scratch', 'vision'),
    input: images,
    onLine: (line) => {
      const parsed = JSON.parse(line) as VisionEvidence & { path: string; ms?: number };
      onResult(parsed.path, parsed);
    }
  });
  if (result.code !== 0) throw new Error(`Vision helper exited with ${result.code}: ${result.stderr.slice(-500)}`);
}
