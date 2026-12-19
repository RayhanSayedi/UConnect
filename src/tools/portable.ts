import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFile, execFileSync } from 'child_process';
import { Logger } from '../core/logger';
import { PlatformInfo } from '../platform/paths';

const log = new Logger('tools.portable');

/**
 * Portable build-tool provisioning: downloads pinned cmake/ninja binaries
 * into ~/.local/share/uconnect/tools/<platform>/ so UClangd source builds
 * work without admin rights or system packages. System-installed tools are
 * preferred when present; portable copies are the fallback.
 */

export interface BuildTools {
  cmake: string;
  ninja: string;
  /** ccache/sccache if found — optional, builds work without it. */
  cache: string | null;
  /** True when both came from the portable cache (downloaded by us). */
  portable: boolean;
}

interface ToolSpec {
  name: string;
  /** system binary names to probe on PATH first */
  systemNames: string[];
  /** per-platform download descriptor */
  url: (info: PlatformInfo) => string | null;
  /** archive layout: relative path of the binary inside the archive */
  binPath: (info: PlatformInfo) => string;
}

const CMAKE_VERSION = '3.31.6';
const NINJA_VERSION = '1.12.1';

function cmakeSpec(info: PlatformInfo): ToolSpec {
  if (info.isWindows) {
    return {
      name: 'cmake',
      systemNames: ['cmake'],
      url: () => `https://github.com/Kitware/CMake/releases/download/v${CMAKE_VERSION}/cmake-${CMAKE_VERSION}-windows-x86_64.zip`,
      binPath: () => 'bin/cmake.exe',
    };
  }
  if (info.isMac) {
    return {
      name: 'cmake',
      systemNames: ['cmake'],
      url: () => `https://github.com/Kitware/CMake/releases/download/v${CMAKE_VERSION}/cmake-${CMAKE_VERSION}-macos-universal.tar.gz`,
      binPath: () => 'CMake.app/Contents/bin/cmake',
    };
  }
  const arch = info.platform === 'linux' && process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  return {
    name: 'cmake',
    systemNames: ['cmake'],
    url: () => `https://github.com/Kitware/CMake/releases/download/v${CMAKE_VERSION}/cmake-${CMAKE_VERSION}-linux-${arch}.tar.gz`,
    binPath: () => 'bin/cmake',
  };
}

function ninjaSpec(info: PlatformInfo): ToolSpec {
  const plat = info.isWindows ? 'win' : info.isMac ? 'mac' : 'linux';
  return {
    name: 'ninja',
    systemNames: ['ninja', 'ninja-build'],
    url: () => `https://github.com/ninja-build/ninja/releases/download/v${NINJA_VERSION}/ninja-${plat}.zip`,
    binPath: () => info.isWindows ? 'ninja.exe' : 'ninja',
  };
}

export function toolsRootDir(info: PlatformInfo, homeDir: string = os.homedir()): string {
  const tag = info.isWindows ? 'win32-x64' : info.isMac ? `darwin-${process.arch}` : `linux-${process.arch}`;
  return path.join(homeDir, '.local', 'share', 'uconnect', 'tools', tag);
}

export function whichOnPath(bin: string, pathEnv: string | undefined = process.env.PATH): string | null {
  const entries = (pathEnv ?? process.env.PATH ?? '').split(path.delimiter);
  for (const dir of entries) {
    if (!dir) continue;
    for (const name of [bin, `${bin}.exe`, `${bin}.bat`]) {
      const p = path.join(dir, name);
      try {
        if (fs.statSync(p).isFile()) return p;
      } catch { /* keep looking */ }
    }
  }
  return null;
}

function run(cmd: string, args: string[], timeoutMs = 120000): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs }, (err, _stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args.join(' ')} failed: ${stderr || err.message}`));
      else resolve();
    });
  });
}

/** Extract .tar.gz/.zip using system tar (bsdtar on Win/macOS handles zip), unzip, or python3. */
export async function extract(archive: string, destDir: string): Promise<void> {
  fs.mkdirSync(destDir, { recursive: true });
  const attempts: Array<[string, string[]]> = [
    ['tar', ['-xf', archive, '-C', destDir]],
    ['unzip', ['-o', '-q', archive, '-d', destDir]],
    ['python3', ['-m', 'zipfile', '-e', archive, destDir]],
  ];
  let lastErr: unknown = null;
  for (const [cmd, args] of attempts) {
    try {
      await run(cmd, args);
      return;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('archive extraction failed');
}

/** Structured download progress — pct/bytes plus avg speed and ETA estimate. */
export interface DownloadProgress {
  pct: number;
  got: number;
  total: number;
  /** Average bytes/sec since the transfer started (0 until first byte). */
  speedBps: number;
  /** Seconds remaining at current average speed (null if total unknown). */
  etaSec: number | null;
}

/** Download a URL to a file with optional progress callbacks. Exported for source.ts. */
export async function downloadToFile(
  url: string,
  dest: string,
  onProgress?: (msg: string, info?: DownloadProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  const https = await import('https');
  await new Promise<void>((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    const t0 = Date.now();
    const req = https.get(url, { headers: { 'User-Agent': 'uconnect' } }, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        file.close();
        fs.rmSync(dest, { force: true });
        void downloadToFile(res.headers.location!, dest, onProgress, signal).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        file.close();
        fs.rmSync(dest, { force: true });
        reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        return;
      }
      const total = Number(res.headers['content-length'] ?? 0);
      let got = 0;
      let lastPct = -1;
      res.on('data', (chunk: Buffer) => {
        got += chunk.length;
        if (onProgress) {
          const elapsed = Math.max(0.001, (Date.now() - t0) / 1000);
          const speedBps = got / elapsed;
          const etaSec = total > 0 ? Math.max(0, (total - got) / speedBps) : null;
          const info: DownloadProgress = {
            pct: total > 0 ? Math.min(100, Math.floor((got / total) * 100)) : 0,
            got, total, speedBps, etaSec,
          };
          if (total > 0 && info.pct !== lastPct) {
            lastPct = info.pct;
            onProgress(`${info.pct}%`, info);
          } else if (total <= 0) {
            onProgress(`${(got / 1048576).toFixed(1)} MB`, info);
          }
        }
      });
      res.pipe(file);
      file.on('finish', () => file.close(() => { signal?.removeEventListener('abort', onAbort); resolve(); }));
    });
    const onAbort = () => { req.destroy(new Error('cancelled')); };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', (e) => { signal?.removeEventListener('abort', onAbort); file.close(); fs.rmSync(dest, { force: true }); reject(e); });
  });
}

/** Locate a cached portable tool or download+extract it. */
async function ensureTool(
  spec: ToolSpec,
  info: PlatformInfo,
  onProgress?: (msg: string) => void,
): Promise<string> {
  // Prefer a system install.
  for (const name of spec.systemNames) {
    const sys = whichOnPath(name, process.env.PATH);
    if (sys) return sys;
  }

  const root = toolsRootDir(info);
  const toolDir = path.join(root, spec.name);
  const marker = path.join(toolDir, '.complete');
  if (fs.existsSync(marker)) {
    // Marker stores {url, bin} — bin is the binary's path relative to payload/,
    // which differs per archive layout (versioned dirs, flat zips, …).
    try {
      const meta = JSON.parse(fs.readFileSync(marker, 'utf8')) as { bin?: string };
      const rel = typeof meta.bin === 'string' && meta.bin ? meta.bin : spec.binPath(info);
      const p = path.join(toolDir, 'payload', rel);
      if (fs.existsSync(p)) return p;
    } catch {
      const cached = path.join(toolDir, 'payload', spec.binPath(info));
      if (fs.existsSync(cached)) return cached;
    }
  }

  const url = spec.url(info);
  if (!url) throw new Error(`No ${spec.name} build available for this platform`);

  const staging = path.join(root, `.dl-${spec.name}-${process.pid}`);
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  const archive = path.join(staging, path.basename(url));
  onProgress?.(`Downloading ${spec.name}…`);
  await downloadToFile(url, archive, onProgress);
  onProgress?.(`Extracting ${spec.name}…`);
  const payloadDir = path.join(staging, 'payload');
  await extract(archive, payloadDir);
  fs.rmSync(archive, { force: true });

  // Locate the binary inside the extracted tree (layout differs per archive).
  const binRel = spec.binPath(info);
  let binPath = path.join(payloadDir, binRel);
  if (!fs.existsSync(binPath)) {
    // Fallback: search for the binary by name one or two levels deep.
    const name = path.basename(binRel);
    const found = findFile(payloadDir, name, 3);
    if (!found) throw new Error(`${spec.name} binary '${name}' not found in archive`);
    binPath = found;
  }
  if (!info.isWindows) fs.chmodSync(binPath, 0o755);

  // Keep the whole extracted payload; record where the binary actually is so
  // the next run resolves it regardless of archive nesting (cmake-3.31.6-…/).
  const binRelActual = path.relative(payloadDir, binPath);
  fs.rmSync(toolDir, { recursive: true, force: true });
  fs.mkdirSync(toolDir, { recursive: true });
  fs.renameSync(payloadDir, path.join(toolDir, 'payload'));
  fs.writeFileSync(marker, JSON.stringify({ url, bin: binRelActual }));
  const installedBin = path.join(toolDir, 'payload', binRelActual);
  fs.rmSync(staging, { recursive: true, force: true });
  log.info(`Installed portable ${spec.name}: ${installedBin}`);
  return installedBin;
}

function findFile(dir: string, name: string, depth: number): string | null {
  if (depth < 0) return null;
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name === name) return p;
    if (e.isDirectory()) {
      const hit = findFile(p, name, depth - 1);
      if (hit) return hit;
    }
  }
  return null;
}

/** Locate a compiler cache (ccache/sccache) — optional accelerator. */
export function findCacheTool(info: PlatformInfo): string | null {
  for (const name of ['sccache', 'ccache']) {
    const hit = whichOnPath(name, process.env.PATH);
    if (hit) return hit;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Python 3.8+ — required by LLVM's CMake (find_package(Python3)).
// Resolution order: system PATH → UE bundled → portable python-build-standalone.
// ---------------------------------------------------------------------------

function pythonAssetNeedle(info: PlatformInfo): string | null {
  const a = process.arch;
  const arch = a === 'arm64' ? 'aarch64' : 'x86_64';
  if (info.isWindows) return `${arch}-pc-windows-msvc`;
  if (info.isMac) return `${arch}-apple-darwin`;
  return `${arch}-unknown-linux-gnu`;
}

function pythonExeName(info: PlatformInfo): string {
  return info.isWindows ? 'python.exe' : 'python3';
}

/** True when `exe --version` reports Python >= 3.8. */
function pythonVersionOk(exe: string): boolean {
  try {
    const out = execFileSync(exe, ['--version'], {
      encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const m = out.match(/Python (\d+)\.(\d+)/);
    return !!m && (Number(m[1]) > 3 || (Number(m[1]) === 3 && Number(m[2]) >= 8));
  } catch {
    return false;
  }
}

function httpsJson(url: string): Promise<{ assets?: Array<{ name: string; browser_download_url: string }> }> {
  return new Promise((resolve, reject) => {
    void import('https').then(({ get }) => {
      get(url, { headers: { 'User-Agent': 'uconnect', Accept: 'application/vnd.github+json' } }, (res) => {
        if (res.statusCode === 301 || res.statusCode === 302) {
          res.resume();
          return resolve(httpsJson(res.headers.location!));
        }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); } });
      }).on('error', reject);
    }).catch(reject);
  });
}

/**
 * Resolve a Python >= 3.8 interpreter for the LLVM build.
 * Order: UE bundled → system PATH → portable python-build-standalone download.
 * Returns the interpreter path, or null when the platform has no portable build.
 */
export async function ensurePython(
  info: PlatformInfo,
  opts: { engineRoot?: string | null } = {},
  onProgress?: (msg: string) => void,
): Promise<string | null> {
  const exeName = pythonExeName(info);

  // 1. UE's bundled Python (Engine/Binaries/ThirdParty/Python3).
  if (opts.engineRoot) {
    const pyRoot = path.join(opts.engineRoot, 'Engine', 'Binaries', 'ThirdParty', 'Python3');
    const hit = findFile(pyRoot, exeName, 4);
    if (hit && pythonVersionOk(hit)) {
      onProgress?.(`python: using UE bundled ${hit}`);
      return hit;
    }
  }

  // 2. System interpreter on PATH (python3, then python — py launcher on Windows).
  for (const name of info.isWindows ? ['python3', 'python', 'py'] : ['python3', 'python']) {
    const sys = whichOnPath(name, process.env.PATH);
    if (sys && pythonVersionOk(sys)) {
      onProgress?.(`python: using system ${sys}`);
      return sys;
    }
  }

  // 3. Portable python-build-standalone (astral-sh) — cached under tools dir.
  const needle = pythonAssetNeedle(info);
  if (!needle) return null;
  const root = toolsRootDir(info);
  const toolDir = path.join(root, 'python');
  const marker = path.join(toolDir, '.complete');
  if (fs.existsSync(marker)) {
    try {
      const meta = JSON.parse(fs.readFileSync(marker, 'utf8')) as { bin?: string };
      const rel = typeof meta.bin === 'string' && meta.bin ? meta.bin : `python/${exeName}`;
      const p = path.join(toolDir, 'payload', rel);
      if (fs.existsSync(p)) return p;
    } catch { /* fall through to re-download */ }
  }

  onProgress?.('python: resolving python-build-standalone release…');
  const release = await httpsJson('https://api.github.com/repos/astral-sh/python-build-standalone/releases/latest');
  const asset = (release.assets ?? [])
    .filter((a) => a.name.includes('install_only.tar.gz') && a.name.includes(needle))
    .sort((a, b) => b.name.localeCompare(a.name))[0];
  if (!asset) return null;

  const staging = path.join(root, `.dl-python-${process.pid}`);
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  const archive = path.join(staging, 'python.tar.gz');
  onProgress?.('Downloading portable Python 3…');
  await downloadToFile(asset.browser_download_url, archive, onProgress);
  onProgress?.('Extracting Python…');
  const payloadDir = path.join(staging, 'payload');
  await extract(archive, payloadDir);
  fs.rmSync(archive, { force: true });

  let binPath = findFile(payloadDir, exeName, 4);
  if (!binPath) throw new Error(`python binary '${exeName}' not found in archive`);
  const binRel = path.relative(payloadDir, binPath);
  fs.rmSync(toolDir, { recursive: true, force: true });
  fs.mkdirSync(toolDir, { recursive: true });
  fs.renameSync(payloadDir, path.join(toolDir, 'payload'));
  fs.writeFileSync(marker, JSON.stringify({ url: asset.browser_download_url, bin: binRel }));
  fs.rmSync(staging, { recursive: true, force: true });
  const installed = path.join(toolDir, 'payload', binRel);
  log.info(`Installed portable python: ${installed}`);
  return installed;
}

/** Resolve cmake+ninja(+cache) for a source build, downloading if needed. */
export async function ensureBuildTools(
  info: PlatformInfo,
  onProgress?: (msg: string) => void,
): Promise<BuildTools> {
  const portable = !whichOnPath('cmake', process.env.PATH)
    || (!whichOnPath('ninja', process.env.PATH) && !whichOnPath('ninja-build', process.env.PATH));
  const cmake = await ensureTool(cmakeSpec(info), info, onProgress);
  const ninja = await ensureTool(ninjaSpec(info), info, onProgress);
  return { cmake, ninja, cache: findCacheTool(info), portable };
}
