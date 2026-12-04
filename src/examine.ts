import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { ExifTool } from 'exiftool-vendored';
import sharp from 'sharp';
import { describeError, type DiscoveredFile } from './walk.js';

/**
 * Per-file examination: SHA-256, ExifTool metadata and a readability check.
 * Every operation here only reads the source file.
 */

export interface FileExamination {
  contentHash: string | null;
  hashError: string | null;
  captureTimeRaw: string | null;
  captureTimeOffset: string | null;
  cameraMake: string | null;
  cameraModel: string | null;
  cameraSerial: string | null;
  shutterCount: number | null;
  imageWidth: number | null;
  imageHeight: number | null;
  orientation: number | null;
  detectedFileType: string | null;
  readabilityStatus: 'valid' | 'invalid' | 'unreadable' | 'unsupported' | 'unverified';
  readabilityDetail: string | null;
  metadataStatus: 'extracted' | 'missing' | 'failed' | 'not-applicable';
  metadataDetail: string | null;
}

/** Streams the file through SHA-256; never holds the whole file in memory. */
export function sha256File(absolutePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(absolutePath, { highWaterMark: 1024 * 1024 });
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

type RawTags = Record<string, unknown>;

export class Examiner {
  private readonly exiftool = new ExifTool({ maxProcs: 4, taskTimeoutMillis: 60_000 });

  async end(): Promise<void> {
    await this.exiftool.end();
  }

  async examine(file: DiscoveredFile): Promise<FileExamination> {
    const result: FileExamination = {
      contentHash: null,
      hashError: null,
      captureTimeRaw: null,
      captureTimeOffset: null,
      cameraMake: null,
      cameraModel: null,
      cameraSerial: null,
      shutterCount: null,
      imageWidth: null,
      imageHeight: null,
      orientation: null,
      detectedFileType: null,
      readabilityStatus: 'unverified',
      readabilityDetail: null,
      metadataStatus: 'not-applicable',
      metadataDetail: null
    };

    try {
      result.contentHash = await sha256File(file.absolutePath);
    } catch (error) {
      result.hashError = describeError(error);
      result.readabilityStatus = 'unreadable';
      result.readabilityDetail = `Could not read file: ${result.hashError}`;
      return result;
    }

    if (file.format === null) {
      result.readabilityStatus = 'unsupported';
      result.readabilityDetail = `Not a supported image type (${file.extension || 'no extension'})`;
      return result;
    }

    let tags: RawTags | null = null;
    try {
      // No "-fast": the full file is parsed so structural problems surface.
      tags = (await this.exiftool.readRaw(file.absolutePath, { readArgs: ['-G1', '-n', '-a'] })) as RawTags;
    } catch (error) {
      result.metadataStatus = 'failed';
      result.metadataDetail = describeError(error);
    }

    if (tags) {
      applyMetadata(result, tags, file);
    }

    if (file.format === 'JPEG') {
      await checkJpeg(result, file);
    } else {
      checkArw(result, tags, file);
    }

    return result;
  }
}

function firstString(tags: RawTags, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = tags[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    if (typeof value === 'number') return String(value);
  }
  return null;
}

function firstNumber(tags: RawTags, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = tags[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  }
  return null;
}

function applyMetadata(result: FileExamination, tags: RawTags, file: DiscoveredFile): void {
  const tagErrors = Array.isArray(tags.errors) ? (tags.errors as unknown[]).map(String) : [];
  const tagWarnings = Array.isArray(tags.warnings) ? (tags.warnings as unknown[]).map(String) : [];

  result.detectedFileType = firstString(tags, 'File:FileType');
  result.captureTimeRaw = firstString(tags, 'ExifIFD:DateTimeOriginal', 'IFD0:DateTimeOriginal');
  result.captureTimeOffset = firstString(tags, 'ExifIFD:OffsetTimeOriginal');
  result.cameraMake = firstString(tags, 'IFD0:Make');
  result.cameraModel = firstString(tags, 'IFD0:Model');
  result.cameraSerial = firstString(tags, 'Sony:InternalSerialNumber', 'ExifIFD:SerialNumber', 'ExifIFD:BodySerialNumber');
  result.shutterCount = firstNumber(tags, 'Sony:ShutterCount', 'Sony:ShutterCount2');
  result.orientation = firstNumber(tags, 'IFD0:Orientation');
  if (file.format === 'ARW') {
    // The raw sensor image lives in SubIFD; IFD0 is a small preview.
    result.imageWidth = firstNumber(tags, 'SubIFD:ImageWidth', 'ExifIFD:ExifImageWidth');
    result.imageHeight = firstNumber(tags, 'SubIFD:ImageHeight', 'ExifIFD:ExifImageHeight');
  } else {
    result.imageWidth = firstNumber(tags, 'File:ImageWidth', 'ExifIFD:ExifImageWidth');
    result.imageHeight = firstNumber(tags, 'File:ImageHeight', 'ExifIFD:ExifImageHeight');
  }

  const problems = [...tagErrors, ...tagWarnings];
  if (tagErrors.length > 0) {
    result.metadataStatus = 'failed';
  } else if (!result.captureTimeRaw || !result.cameraModel) {
    result.metadataStatus = 'missing';
    problems.unshift(`Missing ${[!result.captureTimeRaw && 'DateTimeOriginal', !result.cameraModel && 'camera model'].filter(Boolean).join(' and ')}`);
  } else {
    result.metadataStatus = 'extracted';
  }
  result.metadataDetail = problems.length > 0 ? problems.join('; ') : null;
}

async function checkJpeg(result: FileExamination, file: DiscoveredFile): Promise<void> {
  if (result.detectedFileType && result.detectedFileType !== 'JPEG') {
    result.readabilityStatus = 'invalid';
    result.readabilityDetail = `Named .jpg but ExifTool identifies it as ${result.detectedFileType}`;
    return;
  }
  try {
    // A reduced-size decode still reads every compressed byte, so a truncated
    // or damaged stream fails here. Nothing is written anywhere.
    await sharp(file.absolutePath, { failOn: 'truncated', sequentialRead: true })
      .resize(320, 320, { fit: 'inside' })
      .raw()
      .toBuffer();
    result.readabilityStatus = 'valid';
    result.readabilityDetail = null;
  } catch (error) {
    result.readabilityStatus = 'unreadable';
    result.readabilityDetail = `JPEG decode failed: ${describeError(error)}`;
  }
}

function checkArw(result: FileExamination, tags: RawTags | null, file: DiscoveredFile): void {
  if (!tags) {
    result.readabilityStatus = 'unreadable';
    result.readabilityDetail = `ExifTool could not read the file: ${result.metadataDetail ?? 'unknown error'}`;
    return;
  }
  if (result.detectedFileType !== 'ARW') {
    result.readabilityStatus = 'invalid';
    result.readabilityDetail = `Named .arw but ExifTool identifies it as ${result.detectedFileType ?? 'an unknown type'}`;
    return;
  }

  // Truncation check: every image data block the file declares must end inside it.
  const blocks: Array<[string, string]> = [
    ['SubIFD:StripOffsets', 'SubIFD:StripByteCounts'],
    ['IFD0:PreviewImageStart', 'IFD0:PreviewImageLength'],
    ['IFD1:ThumbnailOffset', 'IFD1:ThumbnailLength']
  ];
  let checkedRawData = false;
  for (const [offsetKey, lengthKey] of blocks) {
    const offset = firstNumber(tags, offsetKey);
    const length = firstNumber(tags, lengthKey);
    if (offset === null || length === null) continue;
    if (offsetKey === 'SubIFD:StripOffsets') checkedRawData = true;
    if (offset + length > file.size) {
      result.readabilityStatus = 'invalid';
      result.readabilityDetail = `Truncated: ${offsetKey.split(':')[1]} block ends at byte ${offset + length} but the file is ${file.size} bytes`;
      return;
    }
  }
  if (!checkedRawData) {
    result.readabilityStatus = 'invalid';
    result.readabilityDetail = 'No raw image data block found';
    return;
  }
  result.readabilityStatus = 'valid';
  result.readabilityDetail = 'Header and data block bounds verified (raw data not decoded)';
}
