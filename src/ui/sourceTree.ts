import * as fs from 'fs';
import * as path from 'path';

const MAX_DIR_ENTRIES = 500;
const SOURCE_IGNORE = new Set(['.git', '.vs', 'Binaries', 'Intermediate', '.idea']);

export interface SourceEntry {
  name: string;
  path: string;
  kind: 'dir' | 'file';
}

export interface SourceListing {
  entries: SourceEntry[];
  error: string | null;
  /** Absolute path of <project>/Source — the only listable root. */
  root: string;
}

/** Absolute path of the project's Source directory (null without a project). */
export function sourceRoot(projectDir: string | null): string | null {
  return projectDir ? path.join(projectDir, 'Source') : null;
}

/**
 * List one directory inside <project>/Source. Containment is enforced:
 * paths outside the Source root are rejected. Directories sort first,
 * then files, both alphabetically; hidden entries and build artifacts
 * (Binaries/Intermediate) are skipped; listings cap at MAX_DIR_ENTRIES.
 */
export function listSourceDir(dirPath: string, projectDir: string | null): SourceListing | { error: string } {
  const root = sourceRoot(projectDir);
  if (!root) return { error: 'No Unreal project resolved.' };
  const resolved = path.resolve(dirPath || root);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    return { error: 'Outside project Source tree.' };
  }
  try {
    const dirents = fs.readdirSync(resolved, { withFileTypes: true });
    const filtered = dirents.filter((d) => !SOURCE_IGNORE.has(d.name) && !d.name.startsWith('.'));
    filtered.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    const truncated = filtered.length > MAX_DIR_ENTRIES;
    const entries: SourceEntry[] = filtered.slice(0, MAX_DIR_ENTRIES).map((d) => ({
      name: d.name,
      path: path.join(resolved, d.name),
      kind: d.isDirectory() ? 'dir' : 'file',
    }));
    if (truncated) {
      entries.push({ name: `… ${filtered.length - MAX_DIR_ENTRIES} more (not shown)`, path: '', kind: 'file' });
    }
    return { entries, error: null, root };
  } catch (e) {
    return { entries: [], error: e instanceof Error ? e.message : String(e), root };
  }
}
