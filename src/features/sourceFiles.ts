import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * The only way Phase 2 code reads an original. Files are opened read-only
 * ('r'), symbolic links are refused, and the path must stay inside the source
 * root. Nothing here, or anywhere in Phase 2, writes to the source tree.
 */
export async function readSourceFile(sourceRoot: string, relativePath: string): Promise<Buffer> {
  const absolute = resolveInside(sourceRoot, relativePath);
  const info = await fs.lstat(absolute);
  if (info.isSymbolicLink()) throw new Error(`Refusing to follow a symbolic link: ${relativePath}`);
  if (!info.isFile()) throw new Error(`Not a file: ${relativePath}`);
  return fs.readFile(absolute, { flag: 'r' });
}

export function resolveInside(root: string, relativePath: string): string {
  if (path.isAbsolute(relativePath)) throw new Error(`Expected a path relative to the source root: ${relativePath}`);
  const absolute = path.resolve(root, relativePath);
  const relative = path.relative(root, absolute);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Path leaves the source root: ${relativePath}`);
  }
  return absolute;
}

/** True when `child` is `parent` or inside it. */
export function isInside(child: string, parent: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}
