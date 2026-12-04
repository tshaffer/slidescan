import fs from 'node:fs/promises';
import path from 'node:path';

export interface DiscoveredFile {
  absolutePath: string;
  relativePath: string;     // always '/'-separated, relative to the source root
  batchPath: string;        // folder containing the file, relative to the root ('' = root)
  filename: string;
  stemKey: string;
  extension: string;        // lower-case with dot, '' if none
  format: 'ARW' | 'JPEG' | null;
  size: number;
  modifiedTimeMs: number;
}

export interface WalkProblem {
  relativePath: string;
  message: string;
}

export interface WalkResult {
  files: DiscoveredFile[];
  directories: string[];    // relative paths of every directory walked, including '' for the root
  problems: WalkProblem[];
  skippedSymlinks: string[];
}

const formatsByExtension: Record<string, 'ARW' | 'JPEG'> = {
  '.arw': 'ARW',
  '.jpg': 'JPEG',
  '.jpeg': 'JPEG'
};

/** Hidden files: .DS_Store, macOS AppleDouble "._name" files, and other dotfiles. */
export function isIgnoredName(name: string): boolean {
  return name.startsWith('.');
}

export function classifyFilename(filename: string): Pick<DiscoveredFile, 'stemKey' | 'extension' | 'format'> {
  const extension = path.extname(filename).toLowerCase();
  const stem = extension ? filename.slice(0, -extension.length) : filename;
  return {
    stemKey: stem.normalize('NFC').toUpperCase(),
    extension,
    format: formatsByExtension[extension] ?? null
  };
}

/**
 * Recursively lists files under `root`. Read-only: only readdir and lstat are used.
 * Symlinks are never followed (so there are no filesystem cycles to chase), and
 * excluded directories (absolute paths) are skipped entirely. Problems reading a
 * directory or file are collected rather than thrown.
 */
export async function walkSourceTree(root: string, excludeDirs: string[] = []): Promise<WalkResult> {
  const excluded = new Set(excludeDirs.map((dir) => path.resolve(dir)));
  const result: WalkResult = { files: [], directories: [], problems: [], skippedSymlinks: [] };

  async function walk(absoluteDir: string, relativeDir: string): Promise<void> {
    result.directories.push(relativeDir);
    let entries;
    try {
      entries = await fs.readdir(absoluteDir, { withFileTypes: true });
    } catch (error) {
      result.problems.push({ relativePath: relativeDir || '.', message: `Cannot read directory: ${describeError(error)}` });
      return;
    }

    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (isIgnoredName(entry.name)) {
        continue;
      }
      const absolutePath = path.join(absoluteDir, entry.name);
      const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;

      if (entry.isSymbolicLink()) {
        result.skippedSymlinks.push(relativePath);
        continue;
      }
      if (entry.isDirectory()) {
        if (!excluded.has(path.resolve(absolutePath))) {
          await walk(absolutePath, relativePath);
        }
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }

      try {
        const stat = await fs.lstat(absolutePath);
        result.files.push({
          absolutePath,
          relativePath,
          batchPath: relativeDir,
          filename: entry.name,
          ...classifyFilename(entry.name),
          size: stat.size,
          modifiedTimeMs: stat.mtimeMs
        });
      } catch (error) {
        result.problems.push({ relativePath, message: `Cannot read file information: ${describeError(error)}` });
      }
    }
  }

  await walk(path.resolve(root), '');
  return result;
}

export function describeError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code ? `${code}: ${error.message}` : error.message;
  }
  return String(error);
}
