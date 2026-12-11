import * as path from 'path';
import * as os from 'os';

export interface PlatformInfo {
  platform: NodeJS.Platform;
  isLinux: boolean;
  isWindows: boolean;
  isMac: boolean;
  homeDir: string;
  exeSuffix: string;
}

export function getPlatform(): PlatformInfo {
  const platform = process.platform;
  return {
    platform,
    isLinux: platform === 'linux',
    isWindows: platform === 'win32',
    isMac: platform === 'darwin',
    homeDir: os.homedir(),
    exeSuffix: platform === 'win32' ? '.exe' : '',
  };
}

/** Expand a leading ~ in a user-supplied path. */
export function expandHome(p: string, homeDir: string = os.homedir()): string {
  if (p === '~') return homeDir;
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(homeDir, p.slice(2));
  }
  return p;
}

/** Split a PATH-style environment variable into entries. */
export function pathEnvEntries(envVar: string | undefined, delimiter: string = path.delimiter): string[] {
  if (!envVar) return [];
  return envVar.split(delimiter).filter((e) => e.length > 0);
}

export function exeCandidates(base: string, info: PlatformInfo): string[] {
  if (info.isWindows) {
    return [base, `${base}.exe`, `${base}.bat`, `${base}.cmd`];
  }
  return [base];
}
