import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import type { CaptureRow, Db, FileRow, IssueRow } from '../src/db.js';
import { allRows, openDb } from '../src/db.js';
import { runScan, type ScanResult } from '../src/scan.js';

export interface Sandbox {
  root: string;
  db: Db;
  scan: (options?: { verify?: boolean; root?: string }) => Promise<ScanResult>;
  files: () => FileRow[];
  captures: () => CaptureRow[];
  openIssues: (type?: string) => IssueRow[];
  cleanup: () => void;
}

export function createSandbox(): Sandbox {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'slidescan-test-'));
  const root = path.join(base, 'source');
  fs.mkdirSync(root);
  const db = openDb(path.join(base, 'out', 'inventory.sqlite'));
  return {
    root,
    db,
    scan: (options = {}) => runScan(db, { sourceRoot: options.root ?? root, excludeDirs: [], verify: options.verify ?? false, concurrency: 4 }),
    files: () => allRows<FileRow>(db, 'SELECT * FROM files ORDER BY relative_path'),
    captures: () => allRows<CaptureRow>(db, 'SELECT * FROM captures ORDER BY stem_key, batch_id'),
    openIssues: (type) =>
      allRows<IssueRow>(db, `SELECT * FROM issues WHERE status = 'open' ORDER BY issue_key`).filter((i) => !type || i.type === type),
    cleanup: () => {
      db.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  };
}

let colorSeed = 1;

/** A small, valid JPEG with distinct pixel content. */
export async function writeJpeg(filePath: string, seed = colorSeed++): Promise<void> {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const buffer = await sharp({
    create: { width: 32, height: 24, channels: 3, background: { r: seed % 256, g: (seed * 7) % 256, b: (seed * 13) % 256 } }
  })
    .jpeg()
    .toBuffer();
  fs.writeFileSync(filePath, buffer);
}

/**
 * A stand-in ARW: random bytes. It pairs like a real ARW but will be reported
 * as invalid, since it isn't a real raw file. Pairing tests don't depend on that.
 */
export function writeFakeArw(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, randomBytes(4096));
}

export async function writePair(folder: string, stem: string): Promise<void> {
  writeFakeArw(path.join(folder, `${stem}.ARW`));
  await writeJpeg(path.join(folder, `${stem}.JPG`));
}

export const stem = (n: number): string => `DSC${String(n).padStart(5, '0')}`;

/** A real ARW from the scanned collection, if the drive is connected. */
export const sampleArw = '/Volumes/ShMedia/Tedography/Slides/Scans/T001/DSC02587.ARW';
export const sampleJpeg = '/Volumes/ShMedia/Tedography/Slides/Scans/T001/DSC02587.JPG';
