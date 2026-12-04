import type { PairingStatus } from './db.js';

/**
 * RAW/JPEG pairing. For this collection a valid capture is exactly one ARW and
 * one JPEG with the same filename stem (case-insensitive) in the same folder.
 * Files are never paired across folders.
 */

export interface PairableFile {
  fileId: string;
  batchId: string;
  stemKey: string;
  format: 'ARW' | 'JPEG';
  present: boolean;
}

export interface PairingGroup {
  batchId: string;
  stemKey: string;
  presentRawIds: string[];
  presentJpegIds: string[];
  status: PairingStatus;
}

export function pairingStatusFor(rawCount: number, jpegCount: number): PairingStatus {
  if (rawCount > 1 || jpegCount > 1) return 'ambiguous';
  if (rawCount === 1 && jpegCount === 1) return 'paired';
  if (rawCount === 1) return 'missing-jpeg';
  if (jpegCount === 1) return 'missing-raw';
  return 'no-files-present';
}

export function groupKey(batchId: string, stemKey: string): string {
  return `${batchId}\u0000${stemKey}`;
}

/**
 * Groups image files by (folder, stem). Every group that has ever had a file
 * appears, so a capture whose files have all gone missing is still reported.
 */
export function buildPairingGroups(files: PairableFile[]): PairingGroup[] {
  const groups = new Map<string, PairingGroup>();
  for (const file of files) {
    const key = groupKey(file.batchId, file.stemKey);
    let group = groups.get(key);
    if (!group) {
      group = { batchId: file.batchId, stemKey: file.stemKey, presentRawIds: [], presentJpegIds: [], status: 'no-files-present' };
      groups.set(key, group);
    }
    if (!file.present) continue;
    (file.format === 'ARW' ? group.presentRawIds : group.presentJpegIds).push(file.fileId);
  }
  for (const group of groups.values()) {
    group.presentRawIds.sort();
    group.presentJpegIds.sort();
    group.status = pairingStatusFor(group.presentRawIds.length, group.presentJpegIds.length);
  }
  return [...groups.values()];
}

/** Camera sequence number from a stem like DSC02587; null if the stem has no trailing digits. */
export function sequenceNumberFromStem(stemKey: string): number | null {
  const match = /(\d+)$/.exec(stemKey);
  return match ? Number(match[1]) : null;
}

export interface PairMetadata {
  captureTimeRaw: string | null;
  cameraModel: string | null;
  cameraSerial: string | null;
  shutterCount: number | null;
}

/**
 * Fields that must agree between the ARW and JPEG of one exposure. Only fields
 * present in both files are compared; image dimensions legitimately differ
 * (the ARW keeps sensor borders), so they are not.
 */
export function comparePairMetadata(raw: PairMetadata, jpeg: PairMetadata): Array<{ field: string; raw: string; jpeg: string }> {
  const differences: Array<{ field: string; raw: string; jpeg: string }> = [];
  const fields: Array<[string, unknown, unknown]> = [
    ['DateTimeOriginal', raw.captureTimeRaw, jpeg.captureTimeRaw],
    ['Camera model', raw.cameraModel, jpeg.cameraModel],
    ['Camera serial', raw.cameraSerial, jpeg.cameraSerial],
    ['Shutter count', raw.shutterCount, jpeg.shutterCount]
  ];
  for (const [field, rawValue, jpegValue] of fields) {
    if (rawValue === null || jpegValue === null) continue;
    if (String(rawValue) !== String(jpegValue)) {
      differences.push({ field, raw: String(rawValue), jpeg: String(jpegValue) });
    }
  }
  return differences;
}

/** Ranges of camera numbers missing between the lowest and highest seen. Informational only. */
export function findSequenceGaps(numbers: number[]): Array<{ from: number; to: number }> {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b);
  const gaps: Array<{ from: number; to: number }> = [];
  for (let i = 1; i < sorted.length; i++) {
    const previous = sorted[i - 1]!;
    const current = sorted[i]!;
    if (current - previous > 1) gaps.push({ from: previous + 1, to: current - 1 });
  }
  return gaps;
}
