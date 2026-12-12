import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { ClangdInfo } from '../core/types';
import { Logger } from '../core/logger';
import { exeCandidates, expandHome, pathEnvEntries, PlatformInfo } from '../platform/paths';

const log = new Logger('clangd.discovery');

/** Directories checked in addition to PATH, in order. */
export function extraSearchDirs(info: PlatformInfo): string[] {
  const dirs: string[] = [];
  if (info.isLinux) {
    dirs.push(
      '/usr/bin',
      '/usr/local/bin',
      path.join(info.homeDir, '.local', 'bin'),
      path.join(info.homeDir, '.local', 'share', 'clangd'),
      path.join(info.homeDir, '.vscode-server', 'bin'), // remote fallback
    );
  } else if (info.isMac) {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', path.join(info.homeDir, '.local', 'bin'));
  } else {
    dirs.push(path.join(info.homeDir, 'AppData', 'Local', 'Programs'), 'C:\\Program Files\\LLVM\\bin');
  }
  return dirs;
}

export function findToolBinary(
  toolName: string,
  explicitPath: string,
  info: PlatformInfo,
  pathEnv: string | undefined = process.env.PATH,
): string | null {
  const candidates: string[] = [];

  if (explicitPath && explicitPath.trim().length > 0) {
    const expanded = expandHome(explicitPath.trim());
    candidates.push(...exeCandidates(expanded, info));
  }

  for (const dir of [...pathEnvEntries(pathEnv), ...extraSearchDirs(info)]) {
    for (const exe of exeCandidates(toolName, info)) {
      candidates.push(path.join(dir, exe));
    }
  }

  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile() && isExecutable(c)) return c;
    } catch {
      // not found
    }
  }
  return null;
}

export function findClangdBinary(
  explicitPath: string,
  info: PlatformInfo,
  pathEnv: string | undefined = process.env.PATH,
): string | null {
  return findToolBinary('clangd', explicitPath, info, pathEnv);
}

function isExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Run `<binary> --version` and extract a version string. Returns null on failure. */
export function probeToolVersion(binaryPath: string, timeoutMs = 5000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(binaryPath, ['--version'], { timeout: timeoutMs }, (err, stdout) => {
      if (err) {
        log.warn(`--version failed for ${binaryPath}`, err.message);
        resolve(null);
        return;
      }
      const firstLine = stdout.split('\n')[0]?.trim() ?? '';
      // e.g. "clangd version 23.1.5" or "LLVM version 23.1.0"
      const m = firstLine.match(/(?:clangd|LLVM) version\s+(\S+)/i) ?? firstLine.match(/version\s+(\S+)/i);
      resolve(m ? m[1]! : firstLine || null);
    });
  });
}

export function probeClangdVersion(binaryPath: string, timeoutMs = 5000): Promise<string | null> {
  return probeToolVersion(binaryPath, timeoutMs);
}

export async function detectClangd(
  explicitPath: string,
  managedPath: string | null,
  info: PlatformInfo,
): Promise<ClangdInfo | null> {
  // Prefer explicit config, then managed install, then system.
  if (explicitPath.trim()) {
    const p = findClangdBinary(explicitPath, info);
    if (p) {
      const version = await probeClangdVersion(p);
      return { path: p, version: version ?? 'unknown', managed: false };
    }
    log.warn(`Configured clangdPath "${explicitPath}" not found or not executable`);
  }

  if (managedPath) {
    const candidates = exeCandidates(managedPath, info);
    for (const c of candidates) {
      try {
        if (fs.statSync(c).isFile() && isExecutable(c)) {
          const version = await probeClangdVersion(c);
          return { path: c, version: version ?? 'unknown', managed: true };
        }
      } catch {
        // not present
      }
    }
  }

  const system = findClangdBinary('', info);
  if (system) {
    const version = await probeClangdVersion(system);
    return { path: system, version: version ?? 'unknown', managed: false };
  }
  return null;
}
