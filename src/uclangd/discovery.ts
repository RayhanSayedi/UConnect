import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { ClangdInfo } from '../core/types';
import { Logger } from '../core/logger';
import { exeCandidates, expandHome, pathEnvEntries, PlatformInfo } from '../platform/paths';

const log = new Logger('uclangd.discovery');

/** Install locations UClangd uses, per platform (matches the source-build installer). */
export function uclangdDirs(info: PlatformInfo): string[] {
  const home = info.homeDir;
  if (info.isWindows) {
    return [
      path.join(home, 'AppData', 'Local', 'uclangd', 'bin'),
      path.join(home, 'AppData', 'Local', 'Programs', 'uclangd'),
    ];
  }
  return [
    path.join(home, '.local', 'share', 'uclangd', 'bin'),
    path.join(home, '.local', 'share', 'uclangd'),
    path.join(home, '.local', 'bin'),
  ];
}

function isExecutableFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile() && fs.accessSync(p, fs.constants.X_OK) === undefined;
  } catch {
    return false;
  }
}

/** First existing executable among exeCandidates of `base`. */
function resolveCandidate(base: string, info: PlatformInfo): string | null {
  for (const c of exeCandidates(base, info)) {
    if (isExecutableFile(c)) return c;
  }
  return null;
}

interface VersionProbe {
  version: string | null;
  /** True when --version output mentions uclangd (set by the fork's identity patch). */
  isUclangd: boolean;
}

function probeBinary(binaryPath: string, timeoutMs = 5000): Promise<VersionProbe> {
  return new Promise((resolve) => {
    execFile(binaryPath, ['--version'], { timeout: timeoutMs }, (err, stdout, stderr) => {
      const out = `${stdout ?? ''}\n${stderr ?? ''}`;
      if (err && !stdout) {
        resolve({ version: null, isUclangd: false });
        return;
      }
      const firstLine = (stdout ?? '').split('\n')[0]?.trim() ?? '';
      const m = firstLine.match(/(?:clangd|uclangd|LLVM) version\s+(\S+)/i)
        ?? firstLine.match(/version\s+(\S+)/i);
      resolve({
        version: m ? m[1]! : firstLine || null,
        isUclangd: /uclangd/i.test(out),
      });
    });
  });
}

function looksLikeUclangdPath(binaryPath: string, info: PlatformInfo): boolean {
  const base = path.basename(binaryPath).toLowerCase();
  if (base.startsWith('uclangd')) return true;
  return uclangdDirs(info).some((d) => binaryPath.startsWith(d + path.sep));
}

async function toClangdInfo(binaryPath: string, info: PlatformInfo): Promise<ClangdInfo> {
  const probe = await probeBinary(binaryPath);
  const kind: 'uclangd' | 'clangd' =
    probe.isUclangd || looksLikeUclangdPath(binaryPath, info) ? 'uclangd' : 'clangd';
  return { path: binaryPath, version: probe.version ?? 'unknown', managed: false, kind };
}

/**
 * Resolve an explicit path setting that may point at a file or a directory.
 * Accepts the clangd binary itself, a bin/ dir, or an install/extraction
 * root containing bin/ (the prebuilt archive layout).
 */
export function resolveExplicitPath(explicit: string, info: PlatformInfo): string | null {
  const expanded = expandHome(explicit.trim());
  // As a file path first.
  const asFile = resolveCandidate(expanded, info);
  if (asFile) return asFile;
  // As a directory — check the dir itself and its bin/ subdir for
  // uclangd/clangd (covers both "…/bin" and "…/" extraction roots).
  for (const base of [expanded, path.join(expanded, 'bin')]) {
    for (const name of ['uclangd', 'clangd']) {
      const hit = resolveCandidate(path.join(base, name), info);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * UClangd-only clangd selection, in precedence order:
 *   1. uconnect.uclangdPath  (explicit custom path — file or directory)
 *   2. UClangd auto-detect    (~/.local/share/uclangd, ~/.local/bin, PATH 'uclangd')
 *
 * Stock/system clangd is intentionally not a fallback — UConnect requires
 * UClangd. `kind` still reports what the binary actually is, so a custom
 * path pointing at a stock clangd is surfaced honestly in the UI.
 */
export async function detectUeClangd(
  uclangdPath: string,
  info: PlatformInfo,
  pathEnv: string | undefined = process.env.PATH,
): Promise<ClangdInfo | null> {
  // 1. Explicit custom path.
  const up = uclangdPath.trim();
  if (up) {
    const p = resolveExplicitPath(up, info);
    if (p) return toClangdInfo(p, info);
    log.warn(`Configured uclangdPath "${up}" not found or not executable`);
  }

  // 2. UClangd auto-detect: install dirs, then PATH entries named 'uclangd'.
  for (const dir of uclangdDirs(info)) {
    for (const name of ['uclangd', 'clangd']) {
      const hit = resolveCandidate(path.join(dir, name), info);
      if (hit) {
        log.info(`UClangd auto-detected: ${hit}`);
        return toClangdInfo(hit, info);
      }
    }
  }
  for (const dir of pathEnvEntries(pathEnv)) {
    for (const c of exeCandidates(path.join(dir, 'uclangd'), info)) {
      if (isExecutableFile(c)) return toClangdInfo(c, info);
    }
  }
  return null;
}
