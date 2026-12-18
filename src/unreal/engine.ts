import * as fs from 'fs';
import * as path from 'path';
import { EngineInfo } from '../core/types';
import { expandHome, exeCandidates, PlatformInfo } from '../platform/paths';
import { Logger } from '../core/logger';

interface BuildVersion {
  MajorVersion?: number;
  MinorVersion?: number;
  PatchVersion?: number;
  Changelist?: number;
  CompatibleChangelist?: number;
  IsLicenseeVersion?: number;
  IsPromotedBuild?: number;
}

const log = new Logger('unreal.engine');

/** Validate that a path looks like an Unreal Engine installation root. */
export function isEngineRoot(candidate: string): boolean {
  try {
    const engineDir = path.join(candidate, 'Engine');
    return fs.statSync(engineDir).isDirectory()
      && fs.existsSync(path.join(engineDir, 'Build'));
  } catch {
    return false;
  }
}

/** Read Engine/Build/Build.version and produce a friendly version string. */
export function readEngineVersion(engineRoot: string): Pick<EngineInfo, 'version' | 'major' | 'minor' | 'patch' | 'changelist'> {
  const versionFile = path.join(engineRoot, 'Engine', 'Build', 'Build.version');
  try {
    const data = JSON.parse(fs.readFileSync(versionFile, 'utf8')) as BuildVersion;
    const major = data.MajorVersion ?? 0;
    const minor = data.MinorVersion ?? 0;
    const patch = data.PatchVersion ?? 0;
    // PatchVersion 0 is a real version component (UE 5.9.0), not "absent".
    const version = `${major}.${minor}${data.PatchVersion !== undefined ? `.${patch}` : ''}`;
    return {
      version,
      major,
      minor,
      patch: patch || undefined,
      changelist: data.Changelist,
    };
  } catch (e) {
    log.warn(`Could not read Build.version at ${versionFile}`, e);
    return { version: 'unknown' };
  }
}

/**
 * Locate UBT launcher for the engine on this platform.
 * Linux: Engine/Build/BatchFiles/Linux/Build.sh
 * Windows: Engine/Build/BatchFiles/Build.bat
 * macOS: Engine/Build/BatchFiles/Mac/Build.sh
 */
export function resolveUbtLauncher(engineRoot: string, info: PlatformInfo): string | null {
  const candidates: string[] = [];
  if (info.isWindows) {
    candidates.push(path.join(engineRoot, 'Engine', 'Build', 'BatchFiles', 'Build.bat'));
  } else if (info.isMac) {
    candidates.push(path.join(engineRoot, 'Engine', 'Build', 'BatchFiles', 'Mac', 'Build.sh'));
  } else {
    candidates.push(path.join(engineRoot, 'Engine', 'Build', 'BatchFiles', 'Linux', 'Build.sh'));
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

/** Locate the project-file generator script used to produce compile_commands.json. */
export function resolveProjectGenerator(engineRoot: string, info: PlatformInfo): string | null {
  const candidates: string[] = [];
  if (info.isWindows) {
    candidates.push(path.join(engineRoot, 'Engine', 'Binaries', 'DotNET', 'UnrealBuildTool', 'UnrealBuildTool.exe'));
  } else {
    const linux = path.join(engineRoot, 'Engine', 'Build', 'BatchFiles', 'Linux', 'GenerateProjectFiles.sh');
    const mac = path.join(engineRoot, 'Engine', 'Build', 'BatchFiles', 'Mac', 'GenerateProjectFiles.sh');
    candidates.push(info.isMac ? mac : linux, linux, mac);
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

/** Locate the bundled clang++ compiler shipped with the engine (used for --query-driver). */
export function resolveBundledCompiler(engineRoot: string, info: PlatformInfo): string | null {
  const candidates: string[] = [];
  if (info.isWindows) {
    candidates.push(path.join(engineRoot, 'Engine', 'Extras', 'ThirdPartyNotUE', 'SDKs', 'HostWin64', 'Win64', 'clang', 'bin', 'clang++.exe'));
    candidates.push(path.join(engineRoot, 'Engine', 'Extras', 'ThirdPartyNotUE', 'SDKs', 'HostWin64', 'Win64', 'bin', 'clang++.exe'));
  } else if (info.isMac) {
    candidates.push(path.join(engineRoot, 'Engine', 'Extras', 'ThirdPartyNotUE', 'SDKs', 'HostMac', 'Mac_arm64', 'clang', 'bin', 'clang++'));
  } else {
    // Linux SDK dir name varies by UE version (e.g. v26_clang-20.1.8-rockylinux8).
    const sdkRoot = path.join(engineRoot, 'Engine', 'Extras', 'ThirdPartyNotUE', 'SDKs', 'HostLinux', 'Linux_x64');
    try {
      for (const sdk of fs.readdirSync(sdkRoot, { withFileTypes: true })) {
        if (!sdk.isDirectory()) continue;
        candidates.push(
          path.join(sdkRoot, sdk.name, 'x86_64-unknown-linux-gnu', 'bin', 'clang++'),
          path.join(sdkRoot, sdk.name, 'bin', 'clang++'),
        );
      }
    } catch {
      // SDK dir missing — fall through to generic candidates.
    }
    candidates.push(path.join(engineRoot, 'Engine', 'Extras', 'ThirdPartyNotUE', 'SDKs', 'HostLinux', 'Linux_x64', 'v26_clang-20.1.8-rockylinux8', 'x86_64-unknown-linux-gnu', 'bin', 'clang++'));
  }
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      // ignore
    }
  }
  return null;
}

/**
 * Discover engine installations from explicit search roots.
 * Each entry may be an engine root itself or a directory containing engine roots
 * (one level deep, names starting with "UnrealEngine" or "UE_" are preferred but
 * any directory that validates as an engine root is accepted).
 */
export function discoverEngines(searchRoots: string[], info: PlatformInfo): EngineInfo[] {
  const found = new Map<string, EngineInfo>();
  const add = (root: string, source: EngineInfo['source']) => {
    const resolved = path.resolve(expandHome(root));
    if (found.has(resolved)) return;
    if (!isEngineRoot(resolved)) {
      log.debug(`Not an engine root, skipping: ${resolved}`);
      return;
    }
    found.set(resolved, { rootPath: resolved, source, ...readEngineVersion(resolved) });
  };

  for (const root of searchRoots) {
    const expanded = expandHome(root);
    if (isEngineRoot(expanded)) {
      add(expanded, 'search-path');
      continue;
    }
    // Treat as a container directory: scan one level deep.
    try {
      for (const entry of fs.readdirSync(expanded, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          add(path.join(expanded, entry.name), 'search-path');
        }
      }
    } catch (e) {
      log.warn(`Cannot scan engine search path ${expanded}`, e);
    }
  }
  return [...found.values()].sort((a, b) => a.rootPath.localeCompare(b.rootPath));
}

/** Epic Games Launcher install manifests → engine roots it manages. */
function epicLauncherEngineRoots(info: PlatformInfo): string[] {
  if (!info.isWindows) return [];
  const programData = process.env.ProgramData ?? 'C:\\ProgramData';
  const dir = path.join(programData, 'Epic', 'EpicGamesLauncher', 'Data', 'Manifests');
  const roots: string[] = [];
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.item')) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as { InstallLocation?: string };
        if (typeof j.InstallLocation === 'string' && j.InstallLocation) roots.push(j.InstallLocation);
      } catch {
        // malformed manifest — skip
      }
    }
  } catch {
    // no launcher manifests — not an error
  }
  return roots;
}

/** Build default search roots: ~/Programs (or similar) is NOT assumed — use config + common locations. */
export function defaultEngineSearchRoots(info: PlatformInfo): string[] {
  const roots: string[] = [];
  const home = info.homeDir ?? '';
  // Common installation locations. Kept shallow; never scans whole home dir.
  const candidates = [
    path.join(home, 'Programs'),
    path.join(home, 'UnrealEngine'),
    '/opt/unreal-engine',
    '/opt/UnrealEngine',
  ];
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isDirectory()) roots.push(c);
    } catch {
      // doesn't exist
    }
  }
  // Epic Games Launcher installs (Windows default: C:\Program Files\Epic Games\UE_5.x).
  roots.push(...epicLauncherEngineRoots(info));
  if (info.isWindows) {
    const epicGames = 'C:\\Program Files\\Epic Games';
    try {
      if (fs.statSync(epicGames).isDirectory()) roots.push(epicGames);
    } catch {
      // doesn't exist
    }
  }
  return roots;
}
