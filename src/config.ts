import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Config {
  sourceRoot: string;
  reportsDir: string;
  /** Phase 3 processed images (approved: outside the scan folders, configurable). Not written in Stage A. */
  processedDir: string;
  /** Cleaned copies of processed images (speck removal): same layout as processedDir. */
  cleanedDir: string;
  dbPath: string;
  excludeDirs: string[];
}

export const DEFAULT_PROCESSED_DIR = '/Volumes/ShMedia/Tedography/Slides/Processed';
export const DEFAULT_CLEANED_DIR = '/Volumes/ShMedia/Tedography/Slides/Cleaned';

const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function expandHome(value: string): string {
  return value === '~' ? os.homedir() : value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value;
}

/**
 * Settings come from slidescan.config.json (next to package.json), overridden
 * by command-line flags. The database lives with the reports unless --db says otherwise.
 */
export function loadConfig(flags: { root?: string; reports?: string; db?: string; config?: string }): Config {
  const configPath = flags.config ? path.resolve(flags.config) : path.join(projectDir, 'slidescan.config.json');
  let fileConfig: { sourceRoot?: string; reportsDir?: string; processedDir?: string; cleanedDir?: string; dbPath?: string; excludeDirs?: string[] } = {};
  if (fs.existsSync(configPath)) {
    fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as typeof fileConfig;
  }

  const sourceRoot = flags.root ?? fileConfig.sourceRoot;
  const reportsDir = flags.reports ?? fileConfig.reportsDir;
  if (!sourceRoot) throw new Error('No source root: set sourceRoot in slidescan.config.json or pass --root.');
  if (!reportsDir) throw new Error('No reports folder: set reportsDir in slidescan.config.json or pass --reports.');

  const resolvedRoot = path.resolve(expandHome(sourceRoot));
  const resolvedReports = path.resolve(expandHome(reportsDir));
  const dbPath = path.resolve(expandHome(flags.db ?? fileConfig.dbPath ?? path.join(resolvedReports, 'inventory.sqlite')));

  const inside = (child: string, parent: string) => {
    const relative = path.relative(parent, child);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  };
  // Outputs inside the source tree are allowed only if they're excluded from the walk.
  const excludeDirs = (fileConfig.excludeDirs ?? []).map((dir) => path.resolve(resolvedRoot, expandHome(dir)));
  for (const output of [resolvedReports, path.dirname(dbPath)]) {
    if (inside(output, resolvedRoot)) excludeDirs.push(output);
  }

  // Processed images never go inside the scans, and the scans are never inside the processed folder.
  const processedDir = path.resolve(expandHome(fileConfig.processedDir ?? DEFAULT_PROCESSED_DIR));
  if (inside(processedDir, resolvedRoot) || inside(resolvedRoot, processedDir)) {
    throw new Error(`processedDir (${processedDir}) must be outside the source folder (${resolvedRoot}), and must not contain it.`);
  }

  const cleanedDir = path.resolve(expandHome(fileConfig.cleanedDir ?? DEFAULT_CLEANED_DIR));
  for (const [a, b] of [[cleanedDir, resolvedRoot], [resolvedRoot, cleanedDir], [cleanedDir, processedDir], [processedDir, cleanedDir]] as const) {
    if (inside(a, b)) throw new Error(`cleanedDir (${cleanedDir}) must be separate from the source folder and the processed folder.`);
  }

  return { sourceRoot: resolvedRoot, reportsDir: resolvedReports, processedDir, cleanedDir, dbPath, excludeDirs };
}
