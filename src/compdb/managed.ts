import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '../core/logger';

const log = new Logger('compdb.managed');

export interface CompileCommandEntry {
  file?: string;
  directory?: string;
  arguments?: string[];
  command?: string;
}

export const MANAGED_DIR = path.join('.vscode', 'uconnect');
export const MANAGED_DB_NAME = 'compile_commands.json';

export function managedDbPath(projectDir: string): string {
  return path.join(projectDir, MANAGED_DIR, MANAGED_DB_NAME);
}

function flagsSidecarPath(projectDir: string): string {
  return path.join(projectDir, MANAGED_DIR, 'compile_commands.flags.json');
}

interface FlagsSidecar {
  flags: string[];
  /** Hash over extra-entry file paths so toggling engine index regenerates the DB. */
  extraHash: string;
}

function extraEntriesHash(entries: CompileCommandEntry[]): string {
  // FNV-1a over file paths — cheap and deterministic for the same engine scan.
  let h = 0x811c9dc5;
  const files = entries.map((e) => e.file ?? '').sort();
  for (const f of files) {
    for (let i = 0; i < f.length; i++) {
      h ^= f.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    h ^= 0xff;
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

function readSidecar(projectDir: string): FlagsSidecar | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(flagsSidecarPath(projectDir), 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as FlagsSidecar).flags)) {
      return parsed as FlagsSidecar;
    }
    // Legacy sidecar was a bare flags array.
    if (Array.isArray(parsed)) {
      return { flags: parsed as string[], extraHash: '' };
    }
    return null;
  } catch {
    return null;
  }
}

function writeSidecar(projectDir: string, flags: string[], extraEntries: CompileCommandEntry[]): void {
  try {
    const sidecar: FlagsSidecar = { flags, extraHash: extraEntriesHash(extraEntries) };
    fs.writeFileSync(flagsSidecarPath(projectDir), JSON.stringify(sidecar));
  } catch (e) {
    log.warn('Failed to write compile DB flags sidecar', e);
  }
}

/**
 * Create a UConnect-managed normalized copy of a UBT compile_commands.json.
 * Extra flags (e.g. "-std=c++20") are appended to each entry so they take
 * precedence over flags inside response files. Written atomically via
 * tmp+rename. The source file is never modified.
 */
export function materializeManagedDb(
  sourcePath: string,
  projectDir: string,
  extraFlags: string[],
  extraEntries: CompileCommandEntry[] = [],
): { path: string; entryCount: number } {
  const raw = fs.readFileSync(sourcePath, 'utf8');
  const entries = JSON.parse(raw) as CompileCommandEntry[];
  if (!Array.isArray(entries)) {
    throw new Error(`Compile DB at ${sourcePath} is not a JSON array`);
  }

  for (const entry of entries) {
    if (Array.isArray(entry.arguments)) {
      // Append at end so these flags win over response-file contents.
      entry.arguments.push(...extraFlags);
    } else if (typeof entry.command === 'string' && extraFlags.length > 0) {
      entry.command = `${entry.command} ${extraFlags.join(' ')}`;
    }
  }
  entries.push(...extraEntries);

  const destDir = path.join(projectDir, MANAGED_DIR);
  fs.mkdirSync(destDir, { recursive: true });
  const dest = managedDbPath(projectDir);
  const tmp = `${dest}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(entries, null, '\t'));
  fs.renameSync(tmp, dest);
  writeSidecar(projectDir, extraFlags, extraEntries);

  const count = entries.filter((e) => typeof e.file === 'string' && e.file.length > 0).length;
  log.info(`Materialized managed compile DB: ${dest} (${count} entries, +${extraFlags.length} flags)`);
  return { path: dest, entryCount: count };
}

/**
 * Ensure a managed DB exists and is fresher than its UBT source.
 * Returns the managed path when up-to-date or newly written; null on failure.
 */
export function syncManagedDb(
  projectDir: string,
  sourceDbPath: string,
  extraFlags: string[],
  extraEntries: CompileCommandEntry[] = [],
): { path: string; entryCount: number; refreshed: boolean } | null {
  const dest = managedDbPath(projectDir);
  const sidecar = readSidecar(projectDir);
  const flagsChanged = JSON.stringify(sidecar?.flags ?? null) !== JSON.stringify(extraFlags);
  const extrasChanged = (sidecar?.extraHash ?? '') !== extraEntriesHash(extraEntries);
  try {
    const srcMtime = fs.statSync(sourceDbPath).mtimeMs;
    const destMtime = fs.statSync(dest).mtimeMs;
    if (destMtime >= srcMtime && !flagsChanged && !extrasChanged) {
      // Managed copy is current — count entries cheaply.
      const entries = JSON.parse(fs.readFileSync(dest, 'utf8')) as unknown[];
      return { path: dest, entryCount: Array.isArray(entries) ? entries.length : 0, refreshed: false };
    }
  } catch {
    // dest missing or unreadable → (re)generate below
  }

  try {
    const result = materializeManagedDb(sourceDbPath, projectDir, extraFlags, extraEntries);
    return { ...result, refreshed: true };
  } catch (e) {
    log.warn(`Failed to materialize managed compile DB from ${sourceDbPath}`, e);
    return null;
  }
}
