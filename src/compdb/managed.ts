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

// ---------------------------------------------------------------------------
// UClangd shared-PCH substitution
//
// UBT's VS Code compileCommands reference per-project response files
// (.vscode/compileCommands_<Project>/*.rsp) that force-include the SharedPCH
// *source* header — clangd then parses every engine header into each TU's
// preamble (~30s). UClangd ships a `clang` driver that can emit a compatible
// .pch from UBT's .gch.rsp; when a fresh <header>.pch sits next to
// <header>.gch we rewrite the rsp so clangd loads the PCH instead.
// ---------------------------------------------------------------------------

/** Split a clang-style response file into argv tokens (quotes respected). */
function rspArgv(content: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuote = false;
  for (const ch of content) {
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (!inQuote && /\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function joinRspArgv(args: string[]): string {
  return args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ') + '\n';
}

function freshUclangdPch(headerPath: string, notBefore = 0): string | null {
  const gch = `${headerPath}.gch`;
  const pch = `${headerPath}.pch`;
  try {
    const g = fs.statSync(gch);
    const p = fs.statSync(pch);
    // .gch is rebuilt by UBT whenever PCH inputs change; require our .pch to
    // be at least as new or it could serve stale declarations. `notBefore`
    // additionally rejects PCHs built by an older clang driver.
    return p.mtimeMs >= g.mtimeMs && p.mtimeMs >= notBefore ? pch : null;
  } catch {
    return null;
  }
}

/**
 * For every @file.rsp referenced by the managed entries, write a rewritten
 * copy under .vscode/uconnect/rsps/ with `-include <SharedPCH.h>` swapped for
 * `-include-pch <SharedPCH.h.pch>` when a fresh UClangd PCH exists, and point
 * the entry at the rewritten file. Returns true when any entry changed.
 */
function rewriteRspEntries(entries: CompileCommandEntry[], projectDir: string, pchNotBefore = 0): boolean {
  const outDir = path.join(projectDir, MANAGED_DIR, 'rsps');
  let changed = false;
  const seen = new Map<string, string>(); // src rsp -> rewritten path

  const rewriteOne = (rspPath: string): string | null => {
    const cached = seen.get(rspPath);
    if (cached) return cached;
    let content: string;
    try {
      content = fs.readFileSync(rspPath, 'utf8');
    } catch {
      return null;
    }
    const args = rspArgv(content);
    const out: string[] = [];
    let touched = false;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '-include' && i + 1 < args.length) {
        const header = args[i + 1]!;
        const pch = freshUclangdPch(header, pchNotBefore);
        if (pch) {
          out.push('-include-pch', pch);
          i++;
          touched = true;
          continue;
        }
      }
      out.push(args[i]!);
    }
    if (!touched) {
      seen.set(rspPath, '');
      return null;
    }
    fs.mkdirSync(outDir, { recursive: true });
    const dest = path.join(outDir, `${path.basename(rspPath)}.uclangd`);
    fs.writeFileSync(dest, joinRspArgv(out));
    seen.set(rspPath, dest);
    return dest;
  };

  for (const entry of entries) {
    const rewriteToken = (tok: string): string | null => {
      if (!tok.startsWith('@')) return null;
      const rspPath = tok.slice(1);
      const dest = rewriteOne(rspPath);
      return dest ? `@${dest}` : null;
    };
    if (Array.isArray(entry.arguments)) {
      for (let i = 0; i < entry.arguments.length; i++) {
        const r = rewriteToken(entry.arguments[i]!);
        if (r) { entry.arguments[i] = r; changed = true; }
      }
    }
    if (typeof entry.command === 'string') {
      const before = entry.command;
      entry.command = entry.command.replace(/@\S+/g, (m) => rewriteToken(m) ?? m);
      if (entry.command !== before) changed = true;
    }
  }
  return changed;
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
  pchNotBefore = 0,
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

  const pchSubstituted = rewriteRspEntries(entries, projectDir, pchNotBefore);

  const destDir = path.join(projectDir, MANAGED_DIR);
  fs.mkdirSync(destDir, { recursive: true });
  const dest = managedDbPath(projectDir);
  const tmp = `${dest}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(entries, null, '\t'));
  fs.renameSync(tmp, dest);
  writeSidecar(projectDir, extraFlags, extraEntries);

  const count = entries.filter((e) => typeof e.file === 'string' && e.file.length > 0).length;
  log.info(`Materialized managed compile DB: ${dest} (${count} entries, +${extraFlags.length} flags${pchSubstituted ? ', UClangd PCH' : ''})`);
  return { path: dest, entryCount: count };
}

/**
 * Ensure a managed DB exists and is fresher than its UBT source.
 * Returns the managed path when up-to-date or newly written; null on failure.
 */
/** Newest mtime among UClangd-generated SharedPCH .pch files, or 0. */
function newestSharedPchMtime(projectDir: string): number {
  let newest = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 8) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && e.name.startsWith('SharedPCH.') && e.name.endsWith('.pch')) {
        try { newest = Math.max(newest, fs.statSync(full).mtimeMs); } catch { /* ignore */ }
      }
    }
  };
  walk(path.join(projectDir, 'Intermediate', 'Build'), 0);
  return newest;
}

export function syncManagedDb(
  projectDir: string,
  sourceDbPath: string,
  extraFlags: string[],
  extraEntries: CompileCommandEntry[] = [],
  pchNotBefore = 0,
): { path: string; entryCount: number; refreshed: boolean } | null {
  const dest = managedDbPath(projectDir);
  const sidecar = readSidecar(projectDir);
  const flagsChanged = JSON.stringify(sidecar?.flags ?? null) !== JSON.stringify(extraFlags);
  const extrasChanged = (sidecar?.extraHash ?? '') !== extraEntriesHash(extraEntries);
  try {
    const srcMtime = fs.statSync(sourceDbPath).mtimeMs;
    const destMtime = fs.statSync(dest).mtimeMs;
    // A freshly generated UClangd .pch also forces re-materialization so the
    // rsp rewrite picks it up without waiting for a UBT regen.
    const pchChanged = newestSharedPchMtime(projectDir) > destMtime;
    if (destMtime >= srcMtime && !flagsChanged && !extrasChanged && !pchChanged) {
      // Managed copy is current — count entries cheaply.
      const entries = JSON.parse(fs.readFileSync(dest, 'utf8')) as unknown[];
      return { path: dest, entryCount: Array.isArray(entries) ? entries.length : 0, refreshed: false };
    }
  } catch {
    // dest missing or unreadable → (re)generate below
  }

  try {
    const result = materializeManagedDb(sourceDbPath, projectDir, extraFlags, extraEntries, pchNotBefore);
    return { ...result, refreshed: true };
  } catch (e) {
    log.warn(`Failed to materialize managed compile DB from ${sourceDbPath}`, e);
    return null;
  }
}
