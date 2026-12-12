import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawn } from 'child_process';
import { EngineInfo } from '../core/types';
import { UConnectConfig } from '../core/config';
import { Logger } from '../core/logger';
import { PlatformInfo } from '../platform/paths';
import {
  engineHeaderFiles,
  engineIncludeInfo,
  engineUhtDirs,
  centralApiDefines,
  includeFlags,
  findEngineDefinitionsHeader,
} from '../unreal/includePaths';
import { resolveBundledCompiler } from '../unreal/engine';
import { findToolBinary } from '../clangd/discovery';

const log = new Logger('index.engine');

export interface EngineIndexPaths {
  /** Working dir for generated DB + rsp (inside the engine install). */
  workDir: string;
  dbPath: string;
  rspPath: string;
  /** Final static index file clangd loads via --index-file. */
  idxPath: string;
  tmpIdxPath: string;
  metaPath: string;
}

export interface EngineIndexMeta {
  engineRoot: string;
  engineVersion: string;
  builtAt: number;
  indexerVersion: string | null;
  headerCount: number;
  sizeBytes: number;
}

export type EngineIndexState = 'missing' | 'ready' | 'stale';

export interface EngineIndexStatus {
  state: EngineIndexState;
  idxPath: string;
  sizeBytes: number;
  builtAt: number | null;
  headerCount: number | null;
  meta: EngineIndexMeta | null;
}

function platformDirName(info: PlatformInfo): string {
  return info.isWindows ? 'Windows' : info.isMac ? 'Mac' : 'Linux';
}

/** Filesystem-safe version tag for the index filename. */
export function sanitizeVersionTag(version: string): string {
  const cleaned = version.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || 'unknown';
}

/** All paths for the per-engine static index. Shared across projects. */
export function engineIndexPaths(engine: EngineInfo): EngineIndexPaths {
  const uconnectDir = path.join(engine.rootPath, '.vscode', 'uconnect');
  const tag = sanitizeVersionTag(engine.version);
  const idxPath = path.join(
    uconnectDir, '.cache', 'clangd', 'index', `unreal_engine_${tag}.idx`,
  );
  const workDir = path.join(uconnectDir, 'indexer');
  return {
    workDir,
    dbPath: path.join(workDir, 'compile_commands.json'),
    rspPath: path.join(workDir, 'engine_index.rsp'),
    idxPath,
    tmpIdxPath: `${idxPath}.tmp-${process.pid}`,
    metaPath: `${idxPath}.json`,
  };
}

function readMeta(metaPath: string): EngineIndexMeta | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as EngineIndexMeta;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** Detect the static engine index state for an engine install. */
export function detectEngineIndex(engine: EngineInfo): EngineIndexStatus {
  const p = engineIndexPaths(engine);
  const base: EngineIndexStatus = {
    state: 'missing', idxPath: p.idxPath, sizeBytes: 0, builtAt: null, headerCount: null, meta: null,
  };
  let sizeBytes = 0;
  try {
    sizeBytes = fs.statSync(p.idxPath).size;
  } catch {
    return base;
  }
  const meta = readMeta(p.metaPath);
  const state: EngineIndexState =
    meta && (meta.engineRoot !== engine.rootPath || meta.engineVersion !== engine.version)
      ? 'stale'
      : 'ready';
  return {
    state,
    idxPath: p.idxPath,
    sizeBytes,
    builtAt: meta?.builtAt ?? null,
    headerCount: meta?.headerCount ?? null,
    meta,
  };
}

/** The compile command argv[0] used for index entries — prefer the bundled UE clang++. */
export function engineIndexCompiler(engine: EngineInfo, info: PlatformInfo): string {
  return resolveBundledCompiler(engine.rootPath, info) ?? 'clang++';
}

/**
 * Flags shared by every engine-header TU in the static index.
 * Mirrors what the managed compile DB injects, plus the UBT definitions
 * header and shader include dirs that engine headers require.
 */
export function engineIndexFlags(
  engine: EngineInfo,
  info: PlatformInfo,
  projectDir?: string | null,
  standard = 'c++20',
): { flags: string[]; definitionsHeader: string | null } {
  const platformDir = platformDirName(info);
  const includeInfo = engineIncludeInfo(engine.rootPath, platformDir);
  const dirs = [
    // Engine/Source root resolves "Runtime/..." includes (CoreRedirects'
    // PM-k.h, Launch/Resources/Version.h, ...) that UBT also puts on the path.
    path.join(engine.rootPath, 'Engine', 'Source'),
    ...includeInfo.dirs,
    ...engineUhtDirs(engine.rootPath, platformDir),
  ];
  const definitionsHeader = findEngineDefinitionsHeader(engine.rootPath, platformDir, projectDir);

  const flags: string[] = [];
  if (definitionsHeader) flags.push('-include', definitionsHeader);
  if (standard) flags.push(`-std=${standard}`);
  flags.push(...includeFlags(dirs));
  // includeInfo.apiDefines covers plugin Intermediate/Build trees, but
  // engine modules' Definitions.*.h live under Engine/Intermediate — a
  // sibling of Engine/Source that the include-dir walk never visits.
  flags.push(...includeInfo.apiDefines);
  flags.push(...centralApiDefines(
    [path.join(engine.rootPath, 'Engine', 'Intermediate', 'Build')],
    platformDir,
  ));
  return { flags, definitionsHeader };
}

/**
 * Generate the engine-only compile_commands.json + response file used by
 * clangd-indexer. Project-independent: only absolute engine paths are
 * embedded, so one DB serves every project on this engine.
 */
export function prepareEngineIndexDb(
  engine: EngineInfo,
  info: PlatformInfo,
  projectDir?: string | null,
  standard = 'c++20',
): { dbPath: string; rspPath: string; headerCount: number; definitionsHeader: string | null } {
  const p = engineIndexPaths(engine);
  fs.mkdirSync(p.workDir, { recursive: true });

  const { flags, definitionsHeader } = engineIndexFlags(engine, info, projectDir, standard);
  fs.writeFileSync(p.rspPath, flags.join('\n') + '\n');

  const headers = engineHeaderFiles(engine.rootPath, platformDirName(info));
  const compiler = engineIndexCompiler(engine, info);
  const directory = path.join(engine.rootPath, 'Engine', 'Source');
  const rspRef = `@${p.rspPath}`;
  const entries = headers.map((file) => ({
    file,
    arguments: [compiler, rspRef],
    directory,
  }));
  const tmp = `${p.dbPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(entries));
  fs.renameSync(tmp, p.dbPath);

  log.info(`Engine index DB: ${headers.length} header TUs -> ${p.dbPath} (${definitionsHeader ? 'definitions header found' : 'NO definitions header'})`);
  return { dbPath: p.dbPath, rspPath: p.rspPath, headerCount: headers.length, definitionsHeader };
}

/**
 * Locate clangd-indexer. Order: explicit config → sibling of the clangd
 * binary → managed install dir → PATH/search dirs.
 */
export function findClangdIndexer(
  clangdPath: string | null,
  configIndexerPath: string,
  managedIndexerDir: string | null,
  info: PlatformInfo,
): string | null {
  const explicit = configIndexerPath.trim();
  if (explicit) {
    const p = findToolBinary('clangd-indexer', explicit, info);
    if (p) return p;
    log.warn(`Configured clangdIndexerPath "${explicit}" not found`);
  }

  // Sibling of the clangd binary (distro packages ship them together).
  if (clangdPath) {
    const sibling = path.join(path.dirname(clangdPath), `clangd-indexer${info.exeSuffix}`);
    try {
      if (fs.statSync(sibling).isFile()) return sibling;
    } catch { /* not present */ }
  }

  // Managed install layout: <dir>/bin/clangd-indexer.
  if (managedIndexerDir) {
    for (const cand of [
      path.join(managedIndexerDir, 'bin', `clangd-indexer${info.exeSuffix}`),
      path.join(managedIndexerDir, `clangd-indexer${info.exeSuffix}`),
    ]) {
      try {
        if (fs.statSync(cand).isFile()) return cand;
      } catch { /* not present */ }
    }
  }

  // User-level installs (~/.local) — not necessarily on the host PATH.
  for (const cand of userIndexerCandidates(info)) {
    try {
      if (fs.statSync(cand).isFile()) return cand;
    } catch { /* not present */ }
  }

  return findToolBinary('clangd-indexer', '', info);
}

/** Common install locations for a user-level indexer (no sudo). */
export function userIndexerCandidates(info: PlatformInfo): string[] {
  if (!info.isLinux && !info.isMac) return [];
  return [
    path.join(info.homeDir, '.local', 'opt', 'uconnect-clangd-indexer', 'bin', `clangd-indexer${info.exeSuffix}`),
    path.join(info.homeDir, '.local', 'bin', `clangd-indexer${info.exeSuffix}`),
  ];
}

export interface EngineIndexBuildCallbacks {
  onProgress?: (done: number, total: number) => void;
  onLog?: (line: string) => void;
  isCancelled?: () => boolean;
}

export interface EngineIndexBuildResult {
  idxPath: string;
  meta: EngineIndexMeta;
}

const PROGRESS_RE = /\[(\d+)\/(\d+)\]/;

// ── Active build control (pause/resume/cancel) ─────────────────────
// SIGSTOP/SIGCONT freeze the whole indexer process (workers are threads,
// not subprocesses, so one signal covers everything).
let activeBuild: { proc: ReturnType<typeof spawn>; paused: boolean } | null = null;
let buildCancelRequested = false;

export function engineIndexBuildActive(): boolean {
  return activeBuild !== null;
}

export function engineIndexBuildPaused(): boolean {
  return activeBuild?.paused ?? false;
}

export function pauseEngineIndexBuild(): boolean {
  if (!activeBuild || activeBuild.paused) return false;
  try {
    activeBuild.proc.kill('SIGSTOP');
    activeBuild.paused = true;
    return true;
  } catch {
    return false;
  }
}

export function resumeEngineIndexBuild(): boolean {
  if (!activeBuild?.paused) return false;
  try {
    activeBuild.proc.kill('SIGCONT');
    activeBuild.paused = false;
    return true;
  } catch {
    return false;
  }
}

export function cancelEngineIndexBuild(): void {
  buildCancelRequested = true;
  try { activeBuild?.proc.kill('SIGTERM'); } catch { /* ignore */ }
}

/**
 * Run clangd-indexer over the prepared engine DB and produce the static
 * .idx file clangd loads via --index-file. Streams stdout to a temp file,
 * parses stderr for progress, renames atomically on success.
 */
export async function runEngineIndexBuild(
  engine: EngineInfo,
  indexerPath: string,
  indexerVersion: string | null,
  info: PlatformInfo,
  config: UConnectConfig,
  callbacks: EngineIndexBuildCallbacks = {},
  projectDir?: string | null,
): Promise<EngineIndexBuildResult> {
  const p = engineIndexPaths(engine);
  const { headerCount } = prepareEngineIndexDb(engine, info, projectDir ?? null, config.clangdStandard || 'c++20');

  fs.mkdirSync(path.dirname(p.idxPath), { recursive: true });
  const out = fs.createWriteStream(p.tmpIdxPath);
  // Default to all cores (capped at 8); each worker is a full clang
  // instance (~2-3 GB on UE headers), so very large core counts can OOM
  // small-RAM machines — users can pin engineIndexThreads lower.
  const threads = config.engineIndexThreads > 0
    ? config.engineIndexThreads
    : Math.max(1, Math.min(8, os.cpus().length));

  const args = [
    '--executor=all-TUs',
    `--execute-concurrency=${threads}`,
    p.dbPath,
  ];
  // nice on Linux keeps the batch job from starving the editor.
  const cmd = info.isLinux ? 'nice' : indexerPath;
  const cmdArgs = info.isLinux ? ['-n', '10', indexerPath, ...args] : args;

  log.info(`Building engine index: ${indexerPath} ${args.join(' ')} (${headerCount} TUs, ${threads} threads)`);

  buildCancelRequested = false;
  return await new Promise<EngineIndexBuildResult>((resolve, reject) => {
    const proc = spawn(cmd, cmdArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    activeBuild = { proc, paused: false };
    let stderrTail = '';
    let cancelled = false;

    const kill = () => {
      cancelled = true;
      try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    };

    proc.stdout?.pipe(out);
    // clangd-indexer echoes full clang diagnostics to stderr — tens of
    // thousands of lines with macro backtraces. Forwarding all of them to
    // the output channel can exhaust extension-host memory on big engines,
    // so keep progress + per-TU failure lines and cap raw diagnostics.
    let diagForwarded = 0;
    let diagSuppressed = 0;
    const DIAG_CAP = 300;
    proc.stderr?.on('data', (d: Buffer) => {
      const text = d.toString();
      stderrTail = (stderrTail + text).slice(-8192);
      for (const line of text.split('\n')) {
        const m = PROGRESS_RE.exec(line);
        if (m) {
          callbacks.onProgress?.(parseInt(m[1]!, 10), parseInt(m[2]!, 10));
          continue;
        }
        const trimmed = line.trim();
        if (!trimmed) continue;
        const isFailure = /error while processing|failed to run action/i.test(trimmed);
        if (isFailure || diagForwarded < DIAG_CAP) {
          if (!isFailure) diagForwarded++;
          callbacks.onLog?.(trimmed);
        } else {
          diagSuppressed++;
        }
      }
    });
    proc.on('close', () => {
      if (diagSuppressed > 0) {
        callbacks.onLog?.(`… ${diagSuppressed} further diagnostic lines suppressed (see indexer log for details)`);
      }
    });
    proc.on('error', (e) => {
      out.destroy();
      fs.rmSync(p.tmpIdxPath, { force: true });
      activeBuild = null;
      reject(e);
    });
    proc.on('close', (code) => {
      activeBuild = null;
      out.end(() => {
        if (cancelled || buildCancelRequested || callbacks.isCancelled?.()) {
          fs.rmSync(p.tmpIdxPath, { force: true });
          reject(new Error('Engine index build cancelled'));
          return;
        }
        if (code !== 0) {
          fs.rmSync(p.tmpIdxPath, { force: true });
          reject(new Error(`clangd-indexer exited with code ${code}: ${stderrTail.slice(-500)}`));
          return;
        }
        try {
          fs.renameSync(p.tmpIdxPath, p.idxPath);
        } catch (e) {
          fs.rmSync(p.tmpIdxPath, { force: true });
          reject(e instanceof Error ? e : new Error(String(e)));
          return;
        }
        const sizeBytes = fs.statSync(p.idxPath).size;
        const meta: EngineIndexMeta = {
          engineRoot: engine.rootPath,
          engineVersion: engine.version,
          builtAt: Date.now(),
          indexerVersion,
          headerCount,
          sizeBytes,
        };
        fs.writeFileSync(p.metaPath, JSON.stringify(meta, null, 2));
        log.info(`Engine index built: ${p.idxPath} (${(sizeBytes / 1024 / 1024).toFixed(0)} MB, ${headerCount} TUs)`);
        resolve({ idxPath: p.idxPath, meta });
      });
    });
    // Poll cancellation since spawn has no token API.
    const cancelTimer = setInterval(() => { if (buildCancelRequested || callbacks.isCancelled?.()) kill(); }, 500);
    cancelTimer?.unref?.();
    proc.on('close', () => { if (cancelTimer) clearInterval(cancelTimer); });
  });
}

/** True when clangd should be launched with --index-file for this engine. */
export function engineStaticIndexFile(
  engine: EngineInfo | null,
  config: UConnectConfig,
): string | null {
  if (!engine || !config.clangdEngineStaticIndex) return null;
  const status = detectEngineIndex(engine);
  return status.state === 'ready' ? status.idxPath : null;
}
