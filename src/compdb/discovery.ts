import * as fs from 'fs';
import * as path from 'path';
import { CompDbInfo, ProjectInfo } from '../core/types';
import { Logger } from '../core/logger';
import { isUprojectFile } from '../unreal/uproject';

const log = new Logger('compdb');

export const MANAGED_DIR = path.join('.vscode', 'uconnect');
export const MANAGED_DB_NAME = 'compile_commands.json';

interface CompileCommandEntry {
  file?: string;
  directory?: string;
  arguments?: string[];
  command?: string;
}

/** Parse and validate a compile_commands.json file. Returns null if invalid/missing. */
export function parseCompileCommands(filePath: string): CompileCommandEntry[] | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  try {
    const data = JSON.parse(raw);
    if (!Array.isArray(data)) return null;
    // Minimal structural validation: entries should be objects with file or arguments/command.
    const valid = data.every((e) => e && typeof e === 'object' && (typeof e.file === 'string' || typeof e.command === 'string' || Array.isArray(e.arguments)));
    return valid ? (data as CompileCommandEntry[]) : null;
  } catch (e) {
    log.warn(`Invalid JSON in ${filePath}`, e);
    return null;
  }
}

/** Count real translation units (exclude response-file-only or empty entries). */
export function countEntries(entries: CompileCommandEntry[]): number {
  return entries.filter((e) => typeof e.file === 'string' && e.file.length > 0).length;
}

/**
 * Enumerate candidate compilation databases for a project, best first.
 * UBT's VS Code generator emits .vscode/compileCommands_<Project>.json plus
 * a .vscode/compile_commands.json. We prefer, in order:
 *   1. UConnect-managed normalized DB (.vscode/uconnect/compile_commands.json)
 *   2. .vscode/compileCommands_<ProjectName>.json (project-specific UBT output)
 *   3. .vscode/compile_commands.json
 *   4. <root>/compile_commands.json (only if it is a real file, not a broken symlink)
 */
export function discoverCompileDatabases(project: ProjectInfo): CompDbInfo[] {
  const projectDir = project.projectDir;
  const vscodeDir = path.join(projectDir, '.vscode');
  const results: CompDbInfo[] = [];
  const seen = new Set<string>();

  const add = (filePath: string, source: CompDbInfo['source'], managed: boolean) => {
    const resolved = path.resolve(filePath);
    if (seen.has(resolved)) return;
    const entries = parseCompileCommands(resolved);
    if (!entries) return;
    seen.add(resolved);
    results.push({
      path: resolved,
      directory: path.dirname(resolved),
      source,
      entryCount: countEntries(entries),
      managed,
    });
  };

  add(path.join(projectDir, MANAGED_DIR, MANAGED_DB_NAME), 'vscode-managed', true);
  add(path.join(vscodeDir, `compileCommands_${project.name}.json`), 'ubt-vscode-json', false);
  add(path.join(vscodeDir, 'compile_commands.json'), 'compile-commands', false);

  // Root compile_commands.json — resolve symlinks; only accept if it parses.
  const rootDb = path.join(projectDir, 'compile_commands.json');
  try {
    const stat = fs.statSync(rootDb); // follows symlinks
    if (stat.isFile()) {
      add(fs.realpathSync(rootDb), 'symlink', false);
    }
  } catch {
    // missing or broken symlink — ignore
  }

  // Also accept a literal file at root.
  try {
    if (fs.lstatSync(rootDb).isFile()) {
      add(rootDb, 'compile-commands', false);
    }
  } catch {
    // ignore
  }

  // Prefer entries with more translation units when sources tie; otherwise keep order.
  results.sort((a, b) => {
    const srcRank = (s: CompDbInfo['source']) =>
      s === 'vscode-managed' ? 0 : s === 'ubt-vscode-json' ? 1 : s === 'compile-commands' ? 2 : 3;
    const r = srcRank(a.source) - srcRank(b.source);
    return r !== 0 ? r : b.entryCount - a.entryCount;
  });

  log.debug(`Found ${results.length} compilation database candidate(s)`);
  return results;
}

/** Pick the best compilation database for clangd. */
export function selectCompileDatabase(candidates: CompDbInfo[]): CompDbInfo | null {
  return candidates[0] ?? null;
}

/**
 * UBT also emits a directory of per-target response files
 * (.vscode/compileCommands_<Project>/). Detect it for diagnostics.
 */
export function findRspDirectory(projectDir: string, projectName: string): string | null {
  const dir = path.join(projectDir, '.vscode', `compileCommands_${projectName}`);
  try {
    return fs.statSync(dir).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}
