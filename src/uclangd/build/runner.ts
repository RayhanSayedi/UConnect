import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { Logger } from '../../core/logger';
import { PlatformInfo } from '../../platform/paths';
import { ensureBuildTools, BuildTools } from '../../tools/portable';
import { ensureSource, UCLANGD_REPO, UCLANGD_REF, ProgressFn } from '../source';

const log = new Logger('uclangd.build');

export type BuildPhase = 'tools' | 'source' | 'configure' | 'build' | 'install' | 'done';

export interface BuildProgress {
  phase: BuildPhase;
  message: string;
}

export interface BuildOptions {
  /** Existing llvm-project checkout to reuse; otherwise ensureSource fetches one. */
  srcDir?: string;
  /** Where the checkout lives (default ~/Programs/UClangd). */
  destDir: string;
  /** Install prefix for the resulting binaries (default ~/.local/share/uclangd). */
  installDir: string;
  /** Host C++ compiler override (e.g. UE bundled clang++ or system clang++). */
  cxx?: string;
  /** C compiler override; defaults to cxx's clang sibling or 'clang'. */
  cc?: string;
  /** GitHub repo override (fork once it exists). */
  repo?: string;
  ref?: string;
  signal?: AbortSignal;
}

export interface BuildResult {
  clangdPath: string;
  indexerPath: string | null;
  buildDir: string;
  sourceDir: string;
  method: 'existing' | 'git' | 'tarball';
}

function killTree(child: ReturnType<typeof spawn>): void {
  try {
    if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* already dead */ }
  }
}

/** Spawn a long-running build step; streams output lines to onLine. */
function runStep(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; onLine?: (l: string) => void },
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return reject(new Error('cancelled'));
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      // Own process group so cancel kills the whole tree (ninja → compilers).
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let buf = '';
    const onData = (d: Buffer) => {
      buf += d.toString();
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trimEnd();
        buf = buf.slice(idx + 1);
        if (line) opts.onLine?.(line);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const onAbort = () => { killTree(child); reject(new Error('cancelled')); };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (e) => { opts.signal?.removeEventListener('abort', onAbort); reject(e); });
    child.on('close', (code) => {
      opts.signal?.removeEventListener('abort', onAbort);
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited with code ${code}`));
    });
  });
}

function defaultInstallDir(platform: PlatformInfo): string {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? '.';
  return platform.isWindows
    ? path.join(home, 'AppData', 'Local', 'uclangd')
    : path.join(home, '.local', 'share', 'uclangd');
}

/**
 * Full UClangd source build: portable tools → source → cmake → ninja → install.
 * Resumable: re-running skips completed phases (ninja/ccache make rebuilds cheap).
 */
export async function buildUclangd(
  platform: PlatformInfo,
  opts: BuildOptions,
  onProgress?: ProgressFn,
): Promise<BuildResult> {
  const destDir = opts.destDir;
  const installDir = opts.installDir || defaultInstallDir(platform);
  const buildDir = path.join(destDir, 'build');

  // Phase: build tools (cmake/ninja, portable fallback).
  onProgress?.('tools: resolving cmake/ninja…');
  const tools: BuildTools = await ensureBuildTools(platform, onProgress);

  // Phase: source.
  onProgress?.('source: ensuring llvm-project checkout…');
  const src = opts.srcDir && fs.existsSync(path.join(opts.srcDir, 'llvm', 'CMakeLists.txt'))
    ? { path: opts.srcDir, method: 'existing' as const }
    : await ensureSource(destDir, { repo: opts.repo ?? UCLANGD_REPO, ref: opts.ref ?? UCLANGD_REF }, onProgress);
  const srcDir = src.path;

  // Phase: configure.
  const cxx = opts.cxx ?? 'clang++';
  const cc = opts.cc ?? cxx.replace(/\+\+$/, '');
  const cacheLaunchers: string[] = [];
  if (tools.cache) {
    cacheLaunchers.push(
      `-DCMAKE_C_COMPILER_LAUNCHER=${tools.cache}`,
      `-DCMAKE_CXX_COMPILER_LAUNCHER=${tools.cache}`,
    );
  }
  const cmakeArgs = [
    '-G', 'Ninja',
    '-S', path.join(srcDir, 'llvm'),
    '-B', buildDir,
    '-DCMAKE_BUILD_TYPE=Release',
    '-DLLVM_ENABLE_PROJECTS=clang;clang-tools-extra',
    `-DCMAKE_C_COMPILER=${cc}`,
    `-DCMAKE_CXX_COMPILER=${cxx}`,
    ...cacheLaunchers,
  ];
  onProgress?.(`configure: ${tools.cmake} ${cmakeArgs.slice(0, 6).join(' ')} …`);
  await runStep(tools.cmake, cmakeArgs, {
    signal: opts.signal,
    onLine: (l) => { if (/error|warning: CMake/i.test(l)) onProgress?.(`configure: ${l.slice(0, 160)}`); },
  });

  // Phase: build clangd + clangd-indexer (indexer powers the engine static index).
  onProgress?.('build: ninja clangd clangd-indexer (first build can take 30–60 min)…');
  let lastLine = '';
  await runStep(tools.ninja, ['-C', buildDir, 'clangd', 'clangd-indexer'], {
    signal: opts.signal,
    onLine: (l) => {
      lastLine = l;
      // Surface only meaningful progress: ninja edges and link steps.
      if (/\[\d+\/\d+\]|Linking|clangd/.test(l)) onProgress?.(`build: ${l.slice(0, 160)}`);
    },
  });
  void lastLine;

  // Phase: install binaries + clang resource headers. clangd resolves its
  // resource dir as <exe>/../lib/clang/<version> — without include/
  // (stddef.h, stdint.h, …) every TU parses with a broken builtin-header
  // environment and UE types silently degrade.
  onProgress?.('install: copying binaries…');
  const binDir = path.join(installDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const clangdSrc = path.join(buildDir, 'bin', `clangd${platform.exeSuffix}`);
  const indexerSrc = path.join(buildDir, 'bin', `clangd-indexer${platform.exeSuffix}`);
  if (!fs.existsSync(clangdSrc)) throw new Error(`clangd binary not found at ${clangdSrc}`);
  fs.copyFileSync(clangdSrc, path.join(binDir, `clangd${platform.exeSuffix}`));
  let indexerPath: string | null = null;
  if (fs.existsSync(indexerSrc)) {
    fs.copyFileSync(indexerSrc, path.join(binDir, `clangd-indexer${platform.exeSuffix}`));
    indexerPath = path.join(binDir, `clangd-indexer${platform.exeSuffix}`);
  }
  const clangLibSrc = path.join(buildDir, 'lib', 'clang');
  if (fs.existsSync(clangLibSrc)) {
    onProgress?.('install: copying clang resource headers…');
    fs.cpSync(clangLibSrc, path.join(installDir, 'lib', 'clang'), { recursive: true });
  }
  const clangdPath = path.join(binDir, `clangd${platform.exeSuffix}`);
  onProgress?.(`done: ${clangdPath}`);

  return { clangdPath, indexerPath, buildDir, sourceDir: srcDir, method: src.method };
}
