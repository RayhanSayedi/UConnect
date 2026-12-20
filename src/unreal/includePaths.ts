import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '../core/logger';

const log = new Logger('unreal.includes');

const SKIP_DIRS = new Set(['Binaries', 'DerivedDataCache', 'Saved', '.git', 'Build']);

// Directories whose headers UE code includes by relative path
// (e.g. "#include "Camera/CameraComponent.h"" resolves under .../Classes).
const INCLUDE_DIR_NAMES = new Set(['Public', 'Classes']);

const cache = new Map<string, { dirs: string[]; apiDefines: string[] }>();

const DEFINE_RE = /^#define\s+([A-Za-z_]\w*)\s+DLLEXPORT/gm;

/**
 * Recursively scan `<dir>` for UBT `Definitions.*.h` files and collect the
 * module's own DLLEXPORT macro names (`<MOD>_API`, `<MOD>_NON_ATTRIBUTED_API`,
 * ...; dependency APIs appear as DLLIMPORT). Returned as `-D<NAME>=` flags
 * (empty define — the
 * real value only affects symbol visibility, irrelevant for IntelliSense).
 */
function scanApiDefines(dir: string, out: Set<string>): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) scanApiDefines(full, out);
    } else if (e.isFile() && /^(?:Shared)?Definitions(?:\..*)?\.h$/.test(e.name)) {
      try {
        const head = fs.readFileSync(full, 'utf8').slice(0, 16384);
        for (const m of head.matchAll(DEFINE_RE)) out.add(`-D${m[1]}=`);
      } catch {
        // unreadable — skip
      }
    }
  }
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Collect `<Module>/UHT` dirs under `<buildDir>/<platformDir>/<target>/Inc/`.
 * These contain .generated.h files that engine/plugin headers include.
 */
export function uhtDirsUnderBuildDir(buildDir: string, platformDir: string): string[] {
  const dirs: string[] = [];
  const platDir = path.join(buildDir, platformDir);
  let targets: fs.Dirent[];
  try {
    targets = fs.readdirSync(platDir, { withFileTypes: true });
  } catch {
    return dirs;
  }
  for (const t of targets) {
    if (!t.isDirectory()) continue;
    const incDir = path.join(platDir, t.name, 'Inc');
    let modules: fs.Dirent[];
    try {
      modules = fs.readdirSync(incDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const m of modules) {
      if (!m.isDirectory()) continue;
      const uht = path.join(incDir, m.name, 'UHT');
      if (isDir(uht)) dirs.push(uht);
    }
  }
  return dirs;
}

export interface EngineIncludeInfo {
  /** -I dirs: module Public/Classes + UHT generated-header dirs. */
  dirs: string[];
  /** -D flags defining every discovered module's *_API macro (empty value). */
  apiDefines: string[];
}

/**
 * Collect every engine module/plugin include directory
 * (<Module>/Public, <Module>/Classes) under Engine/Source and Engine/Plugins,
 * plus UHT generated-header dirs and module API defines discovered inside
 * Intermediate/Build trees (plugin modules keep their Intermediate next to
 * Sources; engine modules under Engine/Intermediate — added by caller).
 * Cached per engine root + platform.
 */
export function engineIncludeInfo(engineRoot: string, platformDir: string): EngineIncludeInfo {
  const key = `${engineRoot}|${platformDir}`;
  const cached = cache.get(key);
  if (cached) return cached;

  const start = Date.now();
  const dirs = new Set<string>();
  const apiDefines = new Set<string>();
  const roots = [
    path.join(engineRoot, 'Engine', 'Source'),
    path.join(engineRoot, 'Engine', 'Plugins'),
  ];

  const stack = [...roots];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    const base = path.basename(dir);
    // Module Intermediate trees hold UHT dirs + Definitions.*.h — scan them
    // but don't descend (nothing else in there is an include root).
    if (base === 'Intermediate') {
      const buildDir = path.join(dir, 'Build');
      for (const u of uhtDirsUnderBuildDir(buildDir, platformDir)) dirs.add(u);
      scanApiDefines(path.join(buildDir, platformDir), apiDefines);
      continue;
    }
    if (SKIP_DIRS.has(base) || base.startsWith('.')) continue;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name === 'Intermediate' || e.name.startsWith('.')) {
        stack.push(path.join(dir, e.name));
        continue;
      }
      if (SKIP_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (INCLUDE_DIR_NAMES.has(e.name)) {
        dirs.add(full);
        // Don't descend into Public/Classes — nested dirs aren't include roots.
        continue;
      }
      stack.push(full);
    }
  }

  const result = {
    // Non-module include dirs (e.g. Engine/Shaders/Shared) ride along so both
    // the managed compile DB and the engine index see them.
    dirs: [...new Set([...dirs, ...engineSharedIncludeDirs(engineRoot)])].sort(),
    apiDefines: [...apiDefines].sort(),
  };
  cache.set(key, result);
  log.info(`Engine include info: ${result.dirs.length} dirs, ${result.apiDefines.length} API defines in ${Date.now() - start}ms`);
  return result;
}

/** UHT + API defines for engine modules themselves (Engine/Intermediate/Build/...). */
export function engineUhtDirs(engineRoot: string, platformDir: string): string[] {
  return uhtDirsUnderBuildDir(path.join(engineRoot, 'Engine', 'Intermediate', 'Build'), platformDir);
}

/** UHT dirs for project modules (Project/Intermediate/Build/...). */
export function projectUhtDirs(projectDir: string, platformDir: string): string[] {
  return uhtDirsUnderBuildDir(path.join(projectDir, 'Intermediate', 'Build'), platformDir);
}

/** API defines for engine modules + project modules. */
export function centralApiDefines(roots: string[], platformDir: string): string[] {
  const out = new Set<string>();
  for (const root of roots) {
    scanApiDefines(path.join(root, platformDir), out);
  }
  return [...out].sort();
}

/** `-I<dir>` flags for every collected include dir. */
export function includeFlags(dirs: string[]): string[] {
  return dirs.map((d) => `-I${d}`);
}

/**
 * Extra engine include dirs outside the Public/Classes convention —
 * e.g. Engine/Shaders/Shared holds LightDefinitions.h etc.
 */
export function engineSharedIncludeDirs(engineRoot: string): string[] {
  const dirs: string[] = [];
  const candidates = [
    path.join(engineRoot, 'Engine', 'Shaders', 'Shared'),
  ];
  for (const c of candidates) {
    if (isDir(c) && !dirs.includes(c)) dirs.push(c);
  }
  return dirs;
}

/**
 * Locate a UBT-generated `Definitions.h` that carries the core build defines
 * (UE_BUILD_*, WITH_EDITOR, IS_MONOLITHIC, ...). Prefers the engine's own
 * Intermediate tree; falls back to any `Development` target dir, then to a
 * caller-supplied project Intermediate root (binary engine installs may not
 * ship Engine/Intermediate/Build).
 */
export function findEngineDefinitionsHeader(
  engineRoot: string,
  platformDir: string,
  projectDir?: string | null,
): string | null {
  const roots = [
    path.join(engineRoot, 'Engine', 'Intermediate', 'Build'),
    projectDir ? path.join(projectDir, 'Intermediate', 'Build') : null,
  ].filter((r): r is string => !!r);

  for (const buildRoot of roots) {
    const platDir = path.join(buildRoot, platformDir);
    const candidates = collectDefinitionsHeaders(platDir);
    if (candidates.length === 0) continue;
    // The Engine module's Definitions.h is the cumulative one — it defines
    // every engine module's *_API macro plus the core UE_BUILD_* defines.
    // Other modules' headers only carry a subset, so prefer 'Engine' parent.
    const engineModule = candidates.find(
      (c) => c.inDevelopment && c.bare && path.basename(path.dirname(c.path)) === 'Engine',
    );
    if (engineModule) return engineModule.path;
    // Prefer a bare Definitions.h inside a Development config dir.
    const devBare = candidates.find((c) => c.inDevelopment && c.bare);
    if (devBare) return devBare.path;
    const devAny = candidates.find((c) => c.inDevelopment);
    if (devAny) return devAny.path;
    return candidates[0]!.path;
  }
  return null;
}

interface DefinitionsCandidate {
  path: string;
  bare: boolean;
  inDevelopment: boolean;
}

/** Bounded recursive scan for `Definitions*.h` under a Build/<platform> tree. */
function collectDefinitionsHeaders(dir: string, inDevelopment = false, depth = 0, out: DefinitionsCandidate[] = []): DefinitionsCandidate[] {
  if (depth > 8) return out;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue;
      collectDefinitionsHeaders(full, inDevelopment || e.name === 'Development', depth + 1, out);
    } else if (e.isFile() && /^Definitions(\..*)?\.h$/.test(e.name)) {
      out.push({ path: full, bare: e.name === 'Definitions.h', inDevelopment });
    }
  }
  return out;
}

/**
 * Convert an absolute header path to the `#include "..."` form UE expects:
 * the path relative to its nearest Public/Classes ancestor, posix-style,
 * keeping the extension (e.g. "Camera/CameraComponent.h").
 */
export function headerIncludePath(headerPath: string): string {
  const parts = headerPath.split(path.sep);
  for (let i = parts.length - 2; i >= 0; i--) {
    if (parts[i] === 'Public' || parts[i] === 'Classes') {
      return parts.slice(i + 1).join('/');
    }
  }
  return parts[parts.length - 1] ?? headerPath;
}

const headerCache = new Map<string, string[]>();

/**
 * All .h/.hpp files under the engine's Public/Classes include dirs —
 * the set of headers worth indexing for broad engine completion.
 * Excludes UHT/Intermediate trees and .generated.h fragments.
 */
export function engineHeaderFiles(engineRoot: string, platformDir: string): string[] {
  const key = `${engineRoot}|${platformDir}`;
  const cached = headerCache.get(key);
  if (cached) return cached;

  const start = Date.now();
  const info = engineIncludeInfo(engineRoot, platformDir);
  const headers: string[] = [];

  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || e.name.startsWith('.') || e.name === 'UHT') continue;
        walk(full);
      } else if (e.isFile() && /\.(h|hpp)$/i.test(e.name) && !e.name.endsWith('.generated.h')) {
        headers.push(full);
      }
    }
  };

  for (const dir of info.dirs) {
    // Skip UHT dirs (they live under */Inc/*/UHT) — generated fragments,
    // not real translation units. Skip ThirdParty too — it accounts for a
    // large share of engine headers and is rarely needed for game code.
    if (/[\\/]Inc[\\/]/.test(dir) || dir.endsWith(`${path.sep}UHT`)) continue;
    if (dir.split(path.sep).includes('ThirdParty')) continue;
    walk(dir);
  }

  headerCache.set(key, headers);
  log.info(`Engine header files: ${headers.length} in ${Date.now() - start}ms`);
  return headers;
}
