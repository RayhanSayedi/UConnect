import * as fs from 'fs';
import * as path from 'path';

export interface UprojectFile {
  FileVersion: number;
  EngineAssociation?: string;
  Category?: string;
  Description?: string;
  Modules?: Array<{
    Name?: string;
    Type?: string;
    LoadingPhase?: string;
  }>;
  Plugins?: Array<{ Name?: string }>;
}

export class UprojectParseError extends Error {
  constructor(filePath: string, cause: unknown) {
    super(`Failed to parse .uproject file "${filePath}": ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'UprojectParseError';
  }
}

export function isUprojectFile(filePath: string): boolean {
  return filePath.toLowerCase().endsWith('.uproject');
}

export function projectNameFromUproject(fileName: string): string {
  return fileName.replace(/\.uproject$/i, '');
}

/** Parse a .uproject file. Throws UprojectParseError on invalid JSON. */
export function parseUproject(filePath: string): UprojectFile {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (e) {
    throw new UprojectParseError(filePath, e);
  }
  try {
    return JSON.parse(raw) as UprojectFile;
  } catch (e) {
    throw new UprojectParseError(filePath, e);
  }
}

/**
 * Find .uproject files in a project root. Checks the root itself first, then
 * one level of subdirectories (covers monorepos that nest the project).
 * Does not recurse deeper — Unreal projects are not deeply nested and deep
 * scans are expensive.
 */
export function findUprojectFiles(projectRoot: string): string[] {
  const results: string[] = [];
  try {
    for (const entry of fs.readdirSync(projectRoot, { withFileTypes: true })) {
      const full = path.join(projectRoot, entry.name);
      if (entry.isFile() && isUprojectFile(entry.name)) {
        results.push(full);
      } else if (entry.isDirectory() && entry.name !== 'Binaries' && entry.name !== 'Intermediate' && entry.name !== 'Saved' && entry.name !== 'DerivedDataCache') {
        try {
          for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
            if (sub.isFile() && isUprojectFile(sub.name)) {
              results.push(path.join(full, sub.name));
            }
          }
        } catch {
          // Unreadable subdirectory — skip.
        }
      }
    }
  } catch {
    return [];
  }
  return results.sort();
}
