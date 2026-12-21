import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawn, execFileSync } from 'child_process';
import { Logger } from '../../core/logger';
import { PlatformInfo } from '../../platform/paths';
import { ensureBuildTools, ensurePython, BuildTools } from '../../tools/portable';
import { ensureSource, UCLANGD_REPO, UCLANGD_REF, ProgressFn } from '../source';
import { writeInstallStamp } from '../binary';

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
  /** Engine root — used to find UE's bundled Python for the LLVM build. */
  engineRoot?: string | null;
  signal?: AbortSignal;
  /** Awaited right before binaries are copied into installDir — use to stop
      a running clangd so the install doesn't hit ETXTBSY/file locks. */
  onBeforeInstall?: () => void | Promise<void>;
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
    let tail = '';
    const onData = (d: Buffer) => {
      const s = d.toString();
      tail = (tail + s).slice(-6000);
      buf += s;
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
      else {
        const t = tail.trim();
        reject(new Error(`${cmd} exited with code ${code}${t ? `\n--- output tail ---\n${t.slice(-1500)}` : ''}`));
      }
    });
  });
}

/** Default install prefix — matches uclangdDirs() discovery on every OS. */
export function uclangdInstallDir(platform: PlatformInfo): string {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? os.homedir();
  return platform.isWindows
    ? path.join(home, 'AppData', 'Local', 'uclangd')
    : path.join(home, '.local', 'share', 'uclangd');
}

/**
 * Locate vcvars64.bat via vswhere (Visual Studio Installer). Returns null on
 * non-Windows or when no VS with the C++ workload is installed. LLVM builds
 * on Windows need the MSVC environment (INCLUDE/LIB/PATH) for every step.
 */
export function findVcvars64(): string | null {
  if (process.platform !== 'win32') return null;
  const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const vswhere = path.join(pf86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  if (!fs.existsSync(vswhere)) return null;
  try {
    const out = execFileSync(vswhere, [
      '-latest', '-products', '*',
      '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
      '-property', 'installationPath',
    ], { encoding: 'utf8', timeout: 15000 }).trim();
    if (!out) return null;
    const vc = path.join(out, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
    return fs.existsSync(vc) ? vc : null;
  } catch {
    return null;
  }
}

/**
 * Write a .cmd wrapper that enters the MSVC environment (vcvars64.bat) then
 * runs the step. A real batch file avoids cmd.exe quote-escaping issues that
 * mangle inline `cmd /c "call \"vcvars\" … && …"` strings, and captures
 * vcvars output so failures are diagnosable instead of a bare exit code.
 */
function msvcWrapFile(dir: string, name: string, vcvars: string, cmd: string, args: string[]): string {
  const bat = path.join(dir, name);
  const vcvarsLog = path.join(dir, 'vcvars.log');
  const q = (a: string) => `"${String(a).replace(/"/g, '""')}"`;
  const inner = [cmd, ...args].map(q).join(' ');
  fs.writeFileSync(bat, [
    '@echo off',
    `call ${q(vcvars)} > ${q(vcvarsLog)} 2>&1`,
    `if errorlevel 1 (echo UCONNECT_VCVARS_FAILED 1>&2 & type ${q(vcvarsLog)} 1>&2 & exit /b 1)`,
    inner,
    'exit /b %errorlevel%',
    '',
  ].join('\r\n'));
  return bat;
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
  const installDir = opts.installDir || uclangdInstallDir(platform);
  const buildDir = path.join(destDir, 'build');

  // Windows: LLVM needs the MSVC environment (INCLUDE/LIB) for every step —
  // locate vcvars64.bat via vswhere and wrap cmake/ninja in generated .cmd files.
  const vcvars = platform.isWindows ? findVcvars64() : null;
  const msvcDir = vcvars ? fs.mkdtempSync(path.join(os.tmpdir(), 'uconnect-msvc-')) : null;
  const wrap = (name: string, cmd: string, args: string[]) =>
    vcvars && msvcDir
      ? { cmd: 'cmd.exe', args: ['/d', '/s', '/c', msvcWrapFile(msvcDir, name, vcvars, cmd, args)] }
      : { cmd, args };
  if (platform.isWindows && !vcvars && !opts.cxx) {
    onProgress?.('warn: no Visual Studio C++ workload found — install "Desktop development with C++" or provide cxx.');
  }

  // Phase: build tools (cmake/ninja, portable fallback).
  onProgress?.('tools: resolving cmake/ninja…');
  const tools: BuildTools = await ensureBuildTools(platform, onProgress);

  // Phase: Python 3.8+ — LLVM's CMake requires it (find_package(Python3)).
  // UE bundles one; otherwise system PATH, else portable download.
  const python = await ensurePython(platform, { engineRoot: opts.engineRoot ?? null }, onProgress);
  if (!python) onProgress?.('warn: no Python 3.8+ found and no portable build for this platform');

  // Phase: source.
  onProgress?.('source: ensuring llvm-project checkout…');
  const src = opts.srcDir && fs.existsSync(path.join(opts.srcDir, 'llvm', 'CMakeLists.txt'))
    ? { path: opts.srcDir, method: 'existing' as const }
    : await ensureSource(destDir, { repo: opts.repo ?? UCLANGD_REPO, ref: opts.ref ?? UCLANGD_REF }, onProgress, opts.signal);
  const srcDir = src.path;

  // Phase: configure.
  const cxx = opts.cxx ?? (platform.isWindows && vcvars ? 'cl' : 'clang++');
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
    ...(python ? [`-DPython3_EXECUTABLE=${python}`] : []),
    ...cacheLaunchers,
  ];
  onProgress?.(`configure: ${tools.cmake} ${cmakeArgs.slice(0, 6).join(' ')} …`);
  const cfgStep = wrap('configure.cmd', tools.cmake, cmakeArgs);
  await runStep(cfgStep.cmd, cfgStep.args, {
    signal: opts.signal,
    onLine: (l) => { if (/error|warning: CMake/i.test(l)) onProgress?.(`configure: ${l.slice(0, 160)}`); },
  });

  // Phase: build clangd + clangd-indexer + clang driver. The indexer powers
  // the engine static index; clang generates the shared PCHs clangd consumes
  // (without it ensureSharedPchs has no driver and stale PCHs break AST loads).
  onProgress?.('build: ninja clangd clangd-indexer clang (first build can take 30–60 min)…');
  let lastLine = '';
  const ninjaArgs = ['-C', buildDir, 'clangd', 'clangd-indexer', 'clang'];
  const bldStep = wrap('build.cmd', tools.ninja, ninjaArgs);
  await runStep(bldStep.cmd, bldStep.args, {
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
  await opts.onBeforeInstall?.();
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
  // clang driver — needed by ensureSharedPchs to (re)generate .pch files.
  // build/bin/clang is a symlink to clang-<ver> on unix; copyFileSync
  // dereferences it so installDir/bin/clang is a real binary.
  const clangSrc = path.join(buildDir, 'bin', `clang${platform.exeSuffix}`);
  if (fs.existsSync(clangSrc)) {
    fs.copyFileSync(clangSrc, path.join(binDir, `clang${platform.exeSuffix}`));
  } else {
    onProgress?.('warn: clang driver not found in build output — PCH generation disabled');
  }
  const clangLibSrc = path.join(buildDir, 'lib', 'clang');
  if (fs.existsSync(clangLibSrc)) {
    onProgress?.('install: copying clang resource headers…');
    fs.cpSync(clangLibSrc, path.join(installDir, 'lib', 'clang'), { recursive: true });
  }
  const clangdPath = path.join(binDir, `clangd${platform.exeSuffix}`);
  // Ship the license text with the install — Apache-2.0 requires it to
  // accompany binary distributions.
  const licSrc = path.join(srcDir, 'LICENSE.TXT');
  if (fs.existsSync(licSrc)) fs.copyFileSync(licSrc, path.join(installDir, 'LICENSE.TXT'));
  onProgress?.(`done: ${clangdPath}`);
  writeInstallStamp(installDir, { method: 'source', at: new Date().toISOString() });

  return { clangdPath, indexerPath, buildDir, sourceDir: srcDir, method: src.method };
}
