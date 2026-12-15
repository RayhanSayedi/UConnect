import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { ClangdInfo } from '../core/types';
import { Logger } from '../core/logger';
import { exeCandidates, expandHome, pathEnvEntries, PlatformInfo } from '../platform/paths';
import { detectClangd, findClangdBinary, probeClangdVersion } from '../clangd/discovery';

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

async function toClangdInfo(binaryPath: string, info: PlatformInfo, managed: boolean): Promise<ClangdInfo> {
  const probe = await probeBinary(binaryPath);
  const kind: 'uclangd' | 'clangd' =
    probe.isUclangd || looksLikeUclangdPath(binaryPath, info) ? 'uclangd' : 'clangd';
  return { path: binaryPath, version: probe.version ?? 'unknown', managed, kind };
}

/** Resolve an explicit path setting that may point at a file or a directory. */
function resolveExplicitPath(explicit: string, info: PlatformInfo): string | null {
  const expanded = expandHome(explicit.trim());
  // As a file path first.
  const asFile = resolveCandidate(expanded, info);
  if (asFile) return asFile;
  // As a directory containing uclangd/clangd.
  for (const name of ['uclangd', 'clangd']) {
    const hit = resolveCandidate(path.join(expanded, name), info);
    if (hit) return hit;
  }
  return null;
}

/**
 * Full-profile clangd selection, in precedence order:
 *   1. uconnect.uclangdPath   (explicit UClangd)
 *   2. uconnect.clangdPath    (explicit stock/custom — respected verbatim)
 *   3. UClangd auto-detect     (~/.local/share/uclangd, ~/.local/bin, PATH 'uclangd')
 *   4. managed download        (when uconnect.clangdManaged)
 *   5. system clangd           (PATH + well-known dirs)
 *
 * `kind` is 'uclangd' when the binary self-identifies or lives in a UClangd
 * location; explicit clangdPath pointing at a UClangd binary is still honored.
 */
export async function detectClangdFull(
  uclangdPath: string,
  clangdPath: string,
  managedPath: string | null,
  info: PlatformInfo,
  pathEnv: string | undefined = process.env.PATH,
): Promise<ClangdInfo | null> {
  // 1. Explicit UClangd path.
  const up = uclangdPath.trim();
  if (up) {
    const p = resolveExplicitPath(up, info);
    if (p) return toClangdInfo(p, info, false);
    log.warn(`Configured uclangdPath "${up}" not found or not executable`);
  }

  // 2. Explicit clangd path (user override — wins over auto-detection).
  const cp = clangdPath.trim();
  if (cp) {
    const p = findClangdBinary(cp, info);
    if (p) return toClangdInfo(p, info, false);
    log.warn(`Configured clangdPath "${cp}" not found or not executable`);
  }

  // 3. UClangd auto-detect: install dirs, then PATH entries named 'uclangd'.
  for (const dir of uclangdDirs(info)) {
    for (const name of ['uclangd', 'clangd']) {
      const hit = resolveCandidate(path.join(dir, name), info);
      if (hit) {
        log.info(`UClangd auto-detected: ${hit}`);
        return toClangdInfo(hit, info, false);
      }
    }
  }
  for (const dir of pathEnvEntries(pathEnv)) {
    for (const c of exeCandidates(path.join(dir, 'uclangd'), info)) {
      if (isExecutableFile(c)) return toClangdInfo(c, info, false);
    }
  }

  // 4+5. Managed download, then system clangd — shared chain, tagged 'clangd'.
  const fallback = await detectClangd('', managedPath, info);
  if (fallback) {
    // Re-probe cheaply for a uclangd marker (e.g. user replaced the managed
    // binary); version was already probed but marker needs full stdout.
    const probe = await probeBinary(fallback.path);
    return { ...fallback, kind: probe.isUclangd ? 'uclangd' : 'clangd' };
  }
  return null;
}

/** Convenience wrapper matching detectClangd's call shape for Full profile. */
export async function detectClangdForProfile(
  config: { uclangdPath: string; clangdPath: string; clangdManaged: boolean },
  managedPath: string | null,
  info: PlatformInfo,
): Promise<ClangdInfo | null> {
  return detectClangdFull(
    config.uclangdPath,
    config.clangdPath,
    config.clangdManaged ? managedPath : null,
    info,
  );
}

export { probeClangdVersion };
