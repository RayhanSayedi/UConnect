import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { headerIncludePath } from './includePaths';
import { findModuleForPath, includePathForFile, listProjectModules } from './classGen';
import { createLogger } from '../core/logger';

const log = createLogger('classcatalog');

/** One reflectable class that can be used as a parent in the class wizard. */
export interface CatalogEntry {
  /** Reflected class name with prefix, e.g. "ACharacter". */
  name: string;
  /** Direct C++ base class name, e.g. "APawn". Null for rootless decls. */
  base: string | null;
  /** `#include "..."` spelling for this class's header. */
  includePath: string;
  /** Absolute header path (for diagnostics/future use). */
  headerPath: string;
}

interface CatalogCache {
  v: number;
  engineRoot: string;
  projectDir: string;
  entries: CatalogEntry[];
}

const CACHE_VERSION = 1;
const MAX_HEADER_BYTES = 512 * 1024;

function cachePath(projectDir: string): string {
  return path.join(projectDir, '.vscode', 'uconnect', 'class-catalog.json');
}

function loadCache(projectDir: string, engineRoot: string): CatalogEntry[] | null {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath(projectDir), 'utf8')) as CatalogCache;
    if (raw.v === CACHE_VERSION && raw.engineRoot === engineRoot && raw.projectDir === projectDir && Array.isArray(raw.entries)) {
      return raw.entries;
    }
  } catch { /* no/invalid cache */ }
  return null;
}

function saveCache(projectDir: string, engineRoot: string, entries: CatalogEntry[]): void {
  try {
    const p = cachePath(projectDir);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ v: CACHE_VERSION, engineRoot, projectDir, entries } satisfies CatalogCache));
  } catch (e) {
    log.warn('failed to write class catalog cache', e);
  }
}

/** ripgrep file list; null when rg is unavailable. */
function rgFiles(dirs: string[], pattern: string): Promise<string[] | null> {
  return new Promise((resolve) => {
    execFile('rg', [
      '-l', '--no-ignore', '--hidden',
      '-g', '*.h', '-g', '!*.generated.h', '-g', '!*/Intermediate/*', '-g', '!*/UHT/*',
      '-g', '!*/ThirdParty/*', '-g', '!*/DerivedDataCache/*',
      pattern, ...dirs,
    ], { maxBuffer: 64 * 1024 * 1024, timeout: 120_000 }, (err, stdout) => {
      if (err && !stdout) { resolve(null); return; }
      resolve(stdout.split('\n').map((s) => s.trim()).filter(Boolean));
    });
  });
}

/** Node fallback when rg is missing: walk dirs for .h files containing UCLASS(. */
function walkHeaders(dirs: string[], out: string[] = []): string[] {
  const SKIP = new Set(['Intermediate', 'UHT', 'ThirdParty', 'DerivedDataCache', 'Binaries', '.git', 'node_modules']);
  const walk = (dir: string) => {
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP.has(e.name) && !e.name.startsWith('.')) walk(full);
      } else if (e.isFile() && /\.h(pp)?$/i.test(e.name) && !e.name.endsWith('.generated.h')) {
        out.push(full);
      }
    }
  };
  for (const d of dirs) walk(d);
  return out;
}

function headersWithUclass(files: string[]): string[] {
  const out: string[] = [];
  for (const f of files) {
    try {
      const fd = fs.openSync(f, 'r');
      const buf = Buffer.alloc(64 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      if (buf.subarray(0, n).includes('UCLASS')) out.push(f);
    } catch { /* unreadable */ }
  }
  return out;
}

/**
 * Extract every `UCLASS()`-annotated `class X : public Y` declaration from a
 * header. A UCLASS macro is followed within a few KB by its class decl.
 */
export function parseUclassDecls(headerPath: string): Array<{ name: string; base: string | null }> {
  let text: string;
  try {
    const st = fs.statSync(headerPath);
    const fd = fs.openSync(headerPath, 'r');
    const buf = Buffer.alloc(Math.min(st.size, MAX_HEADER_BYTES));
    fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    text = buf.toString('utf8');
  } catch { return []; }

  const out: Array<{ name: string; base: string | null }> = [];
  const macroRe = /UCLASS\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = macroRe.exec(text))) {
    const window = text.slice(m.index, m.index + 6000);
    const cls = /class\s+(?:[A-Za-z_]\w*_API\s+|API\s+)*([A-Za-z_]\w*)\s*(?:final\s*)?:(?:\s*public\s+([A-Za-z_]\w*))?/.exec(window);
    if (!cls) continue;
    const name = cls[1]!;
    // Skip non-UObject-looking decls (helpers, forward noise) — UE classes
    // are A/U/I/F/E/T prefixed; interfaces' I-classes carry no UCLASS anyway.
    if (!/^[AUTIFES]\w/.test(name)) continue;
    out.push({ name, base: cls[2] ?? null });
  }
  return out;
}

function projectIncludePath(projectDir: string, headerPath: string): string {
  const modules = listProjectModules(projectDir);
  const mod = findModuleForPath(headerPath, modules) ?? modules[0];
  if (mod) return includePathForFile(headerPath, mod);
  return path.relative(path.join(projectDir, 'Source'), headerPath).replace(/\\/g, '/');
}

export interface CatalogOptions {
  engineRoot: string;
  projectDir: string;
  /** Progress callback (0..1) while scanning — optional. */
  onProgress?: (fraction: number, message: string) => void;
  /** Bypass the disk cache. */
  force?: boolean;
}

/**
 * Build (or load) the full catalog of reflectable classes: project Source +
 * engine Runtime + engine plugins. Cached per project+engine on disk.
 */
export async function buildClassCatalog(opts: CatalogOptions): Promise<CatalogEntry[]> {
  const { engineRoot, projectDir } = opts;
  if (!opts.force) {
    const cached = loadCache(projectDir, engineRoot);
    if (cached) return cached;
  }

  const t0 = Date.now();
  const scanDirs = [
    path.join(projectDir, 'Source'),
    path.join(engineRoot, 'Engine', 'Source', 'Runtime'),
    path.join(engineRoot, 'Engine', 'Plugins'),
  ].filter((d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } });

  let files = await rgFiles(scanDirs, 'UCLASS\\s*\\(');
  if (files === null) {
    log.info('rg unavailable — falling back to node walk');
    const all = walkHeaders(scanDirs);
    files = headersWithUclass(all);
  }
  files = [...new Set(files)];
  opts.onProgress?.(0.1, `Found ${files.length} candidate headers`);

  const entries: CatalogEntry[] = [];
  const seen = new Set<string>();
  const isProject = (p: string) => p.startsWith(projectDir + path.sep);

  // Project classes first so they win name collisions with engine stubs.
  files.sort((a, b) => Number(isProject(b)) - Number(isProject(a)));

  for (let i = 0; i < files.length; i++) {
    const f = files[i]!;
    const rel = path.relative(engineRoot, f);
    if (!isProject(f) && (rel.includes(`${path.sep}Intermediate${path.sep}`) || rel.includes(`${path.sep}UHT${path.sep}`))) continue;
    for (const d of parseUclassDecls(f)) {
      if (seen.has(d.name)) continue;
      seen.add(d.name);
      entries.push({
        name: d.name,
        base: d.base,
        includePath: isProject(f) ? projectIncludePath(projectDir, f) : headerIncludePath(f),
        headerPath: f,
      });
    }
    if (i % 500 === 0) opts.onProgress?.(0.1 + 0.9 * (i / files.length), `Scanning ${i}/${files.length}`);
  }

  saveCache(projectDir, engineRoot, entries);
  log.info(`Class catalog: ${entries.length} classes from ${files.length} headers in ${Date.now() - t0}ms`);
  opts.onProgress?.(1, `Done — ${entries.length} classes`);
  return entries;
}

/**
 * Children lookup for tree rendering: base name → child names.
 * Entries whose base isn't in the catalog are orphans (attached to root).
 */
export function catalogChildren(entries: CatalogEntry[]): Map<string, string[]> {
  const names = new Set(entries.map((e) => e.name));
  const map = new Map<string, string[]>();
  for (const e of entries) {
    const parent = e.base && names.has(e.base) ? e.base : '(root)';
    const list = map.get(parent) ?? [];
    list.push(e.name);
    map.set(parent, list);
  }
  for (const list of map.values()) list.sort();
  return map;
}
