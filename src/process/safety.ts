import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isInside } from '../features/sourceFiles.js';

/**
 * Source safeguards for Phase 3 (approved decision 4: software safeguards, no permission
 * changes). Learned in testing: an external tool given an output argument it did not
 * understand tried to write beside its input in the source folder.
 *
 * - External tools get only paths outside the source root (checked here), and run in a
 *   scratch folder under the cache.
 * - SourceGuard snapshots the folders it watches (modification time and entry names)
 *   and stops the run if anything is created, renamed or deleted in them. By default
 *   that is everything under the source root; a run can watch only the batch folders
 *   it reads, so a new batch copied in elsewhere doesn't stop it (checkpoint decision).
 *   A tool writing beside its input would still be caught, since inputs live there.
 */

export class SourceSafetyError extends Error {}

export function assertOutsideSource(sourceRoot: string, candidate: string): void {
  const resolved = path.resolve(candidate);
  if (isInside(resolved, path.resolve(sourceRoot)) || resolved === path.resolve(sourceRoot)) {
    throw new SourceSafetyError(`Refused: ${candidate} is inside the source folder`);
  }
}

interface FolderState {
  mtimeMs: number;
  entries: string;
}

export class SourceGuard {
  private before: Map<string, FolderState>;
  private readonly roots: string[];
  /** `only`: folders relative to the source root to watch (each with everything under it). */
  constructor(sourceRoot: string, only?: string[]) {
    const root = path.resolve(sourceRoot);
    this.roots = only === undefined ? [root] : [...new Set(only.map((rel) => path.resolve(root, rel)))];
    for (const r of this.roots) if (r !== root && !isInside(r, root)) throw new SourceSafetyError(`${r} is not inside the source folder`);
    this.before = this.snapshotAll();
  }

  private snapshotAll(): Map<string, FolderState> {
    const out = new Map<string, FolderState>();
    for (const r of this.roots) for (const [k, v] of SourceGuard.snapshot(r)) out.set(k, v);
    return out;
  }

  static snapshot(root: string): Map<string, FolderState> {
    const out = new Map<string, FolderState>();
    if (!fs.existsSync(root)) return out;
    const walk = (dir: string) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      out.set(dir, { mtimeMs: fs.lstatSync(dir).mtimeMs, entries: entries.map((e) => e.name).sort().join('\n') });
      for (const e of entries) if (e.isDirectory() && !e.isSymbolicLink()) walk(path.join(dir, e.name));
    };
    walk(root);
    return out;
  }

  /** Throws if any watched folder changed since the guard was made. */
  check(): void {
    const now = this.snapshotAll();
    const changed: string[] = [];
    for (const [dir, state] of now) {
      const prev = this.before.get(dir);
      if (!prev) changed.push(`${dir} (new folder)`);
      else if (prev.entries !== state.entries) changed.push(`${dir} (entries changed)`);
      else if (prev.mtimeMs !== state.mtimeMs) changed.push(`${dir} (modified)`);
    }
    for (const dir of this.before.keys()) if (!now.has(dir)) changed.push(`${dir} (removed)`);
    if (changed.length) throw new SourceSafetyError(`Stopped: the source folder changed during processing:\n  ${changed.join('\n  ')}`);
  }
}

/** Run an external tool on lines of input, collecting its stdout lines. Every path argument is checked. */
export function runTool(
  sourceRoot: string,
  command: string,
  args: string[],
  options: { cwd: string; input?: string[]; onLine?: (line: string) => void }
): Promise<{ code: number; stderr: string }> {
  assertOutsideSource(sourceRoot, command);
  assertOutsideSource(sourceRoot, options.cwd);
  for (const a of args) if (a.startsWith('/') || a.startsWith('.')) assertOutsideSource(sourceRoot, a);
  for (const line of options.input ?? []) if (line.startsWith('/')) assertOutsideSource(sourceRoot, line);
  fs.mkdirSync(options.cwd, { recursive: true });
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    let buffered = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffered += chunk;
      let nl: number;
      while ((nl = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        if (line.trim()) options.onLine?.(line);
      }
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (buffered.trim()) options.onLine?.(buffered);
      resolve({ code: code ?? -1, stderr });
    });
    child.stdin.end((options.input ?? []).map((l) => `${l}\n`).join(''));
  });
}
