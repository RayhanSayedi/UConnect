import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { spawn } from 'child_process';
import { EngineInfo } from '../core/types';
import {
  EngineIndexBuildStateV2,
  EngineIndexControlResult,
  EngineIndexDriverProgress,
  EngineIndexPathsV2,
} from './engineIndexTypes';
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
  /** Resumable-build artifacts (schema v2). */
  chunkDir: string;
  planPath: string;
  fingerprintPath: string;
  driverPath: string;
  exitCodePath: string;
  progressPath: string;
  mergeDonePath: string;
  logPath: string;
  statePath: string;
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
    // Stable name — the merge output lands here and is renamed into place
    // only after validation. Orphans are swept by prepareEngineIndexDb.
    tmpIdxPath: `${idxPath}.tmp`,
    metaPath: `${idxPath}.json`,
    chunkDir: path.join(workDir, 'chunks'),
    planPath: path.join(workDir, 'plan.json'),
    fingerprintPath: path.join(workDir, 'fingerprint.json'),
    driverPath: path.join(workDir, 'driver.js'),
    exitCodePath: path.join(workDir, 'driver.exitcode'),
    progressPath: path.join(workDir, 'progress.json'),
    mergeDonePath: path.join(workDir, 'merge.done'),
    logPath: path.join(workDir, 'indexer.log'),
    statePath: path.join(workDir, 'build_state.json'),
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
  // Real UBT toolchain flags harvested from a project .o.rsp — without them
  // the indexer uses host libstdc++/glibc instead of UE's bundled SDK.
  if (projectDir) flags.push(...harvestUbtToolchainFlags(projectDir, engine.rootPath));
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

// ---------------------------------------------------------------------------
// UBT .o.rsp toolchain harvest
// ---------------------------------------------------------------------------
//
// Engine .o.rsp files are cleaned after UBT builds, but project .o.rsp files
// persist under <Project>/Intermediate/Build. They carry the exact toolchain
// flags engine headers need (-nostdinc++, bundled libc++ -isystem, --sysroot,
// -target, -f/-m codegen flags). The engine index rsp historically lacked
// them, so clangd-indexer parsed engine headers against the HOST libstdc++/
// glibc instead of UE's bundled SDK — subtle AST differences, wrong STL decls.

/** Tokenize a UBT response file: whitespace-separated, "..." quoting, @file
 * expansion (relative to the including file's dir, depth-limited). */
function rspTokens(file: string, depth = 0): string[] {
  if (depth > 4) return [];
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const dir = path.dirname(file);
  const out: string[] = [];
  let cur = '';
  let has = false;
  let quote = false;
  const flush = () => {
    if (has) {
      if (cur.startsWith('@') && cur.length > 1) {
        out.push(...rspTokens(path.resolve(dir, cur.slice(1)), depth + 1));
      } else {
        out.push(cur);
      }
    }
    cur = '';
    has = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === '"') quote = false;
      else cur += c;
      continue;
    }
    if (c === '"') { quote = true; has = true; continue; }
    if (c === '\\' && i + 1 < text.length) { cur += text[++i]; has = true; continue; }
    if (/\s/.test(c)) { flush(); continue; }
    cur += c;
    has = true;
  }
  flush();
  return out;
}

/** Flags that consume the NEXT token as a non-path value we keep verbatim. */
const RSP_VALUE_FLAGS = new Set(['-target', '-stdlib', '-rtlib', '-unwindlib', '-D', '-U']);
/** Separate-token path flags whose value must be absolutized. */
const RSP_PATH_FLAGS = new Set([
  '-I', '-isystem', '-isystem-after', '-idirafter', '-iprefix',
  '-iwithprefix', '-iwithprefixbefore', '-isysroot', '-iframework', '-F',
  '--sysroot', '--gcc-toolchain',
]);
/** Flags dropped together with their separate value. */
const RSP_DROP_WITH_VALUE = new Set([
  '-o', '-MF', '-MT', '-MQ', '-include', '-include-pch', '-x', '-u',
  '-Xclang', '-Xassembler', '-Xlinker', '-Xpreprocessor', '-Xcuda-ptxas',
  '-Xcuda-device-only', '-dependency-file', '-ivfsoverlay',
]);
/** Joined-form path prefixes, longest first so -isystem-after wins over
 * -isystem and -iwithprefixbefore over -iwithprefix. */
const RSP_JOINED_PATH_PREFIXES = [
  '-iwithprefixbefore', '-iwithprefix', '-isystem-after', '-isystem',
  '-idirafter', '-iprefix', '-isysroot', '-iframework', '-I',
  '--sysroot=', '--gcc-toolchain=',
];

/** -f flags that must not reach the indexer (diagnostics cosmetics, coverage,
 * LTO/module machinery, prefix remaps irrelevant to indexing). */
function isDeniedFArg(arg: string): boolean {
  const denied = [
    '-fdiagnostics', '-fmacro-prefix-map', '-ffile-prefix-map',
    '-fcoverage', '-fprofile', '-fsanitize', '-flto', '-fmodules',
    '-fmodule-', '-fwhole-program',
  ];
  return denied.some((d) => arg === d || arg.startsWith(d));
}

function keepRspArg(arg: string): boolean {
  if (arg === '-nostdinc++' || arg === '-pthread' || arg === '-fPIC' || arg === '-fpic') return true;
  if (arg.startsWith('-D') || arg.startsWith('-U')) return arg.length > 2;
  if (arg.startsWith('--sysroot=') || arg.startsWith('--gcc-toolchain=')) return true;
  if (arg.startsWith('-stdlib=') || arg.startsWith('-rtlib=') || arg.startsWith('-unwindlib=')) return true;
  if (arg.startsWith('-target=')) return true;
  if (arg.startsWith('-m') && !arg.startsWith('-mllvm')) return true; // -msse4.2 etc.
  if (arg.startsWith('-f') && !isDeniedFArg(arg)) return true;
  return false;
}

const toolchainCache = new Map<string, string[]>();

/**
 * Harvest toolchain flags from the best project .o.rsp under
 * <projectDir>/Intermediate/Build. Returns flags with engine-relative paths
 * absolutized against <engineRoot>/Engine/Source (UBT's working dir).
 * Empty when no built project exists — callers keep their fallback flags.
 */
export function harvestUbtToolchainFlags(
  projectDir: string,
  engineRoot: string,
): string[] {
  const cacheKey = `${projectDir}|${engineRoot}`;
  const hit = toolchainCache.get(cacheKey);
  if (hit) return hit;

  const buildRoot = path.join(projectDir, 'Intermediate', 'Build');
  const rsps: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 10 || rsps.length > 64) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!e.name.startsWith('.') && e.name !== 'Saved') walk(full, depth + 1);
      } else if (e.isFile() && e.name.endsWith('.o.rsp')) {
        rsps.push(full);
      }
    }
  };
  walk(buildRoot, 0);
  if (rsps.length === 0) {
    toolchainCache.set(cacheKey, []);
    return [];
  }

  // Prefer UnrealEditor/Development project-module TUs — they carry the
  // full editor toolchain (correct -isystem libc++, sysroot, defines).
  const score = (p: string) =>
    (p.includes('/UnrealEditor/') ? 4 : 0) +
    (p.includes('/Development/') ? 2 : 0) +
    (p.includes('/UnrealGame/') ? 1 : 0);
  rsps.sort((a, b) => score(b) - score(a));

  const engineSrc = path.join(engineRoot, 'Engine', 'Source');
  const abs = (p: string) =>
    path.isAbsolute(p) ? p : path.resolve(engineSrc, p);

  const out: string[] = [];
  const seen = new Set<string>();
  const push = (flag: string, value?: string) => {
    const pair = value === undefined ? flag : `${flag} ${value}`;
    if (seen.has(pair)) return;
    seen.add(pair);
    out.push(flag);
    if (value !== undefined) out.push(value);
  };

  const raw = rspTokens(rsps[0]!);
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i]!;
    if (RSP_DROP_WITH_VALUE.has(a)) { i++; continue; }
    if (RSP_PATH_FLAGS.has(a)) {
      if (i + 1 < raw.length) push(a, abs(raw[++i]!));
      continue;
    }
    if (RSP_VALUE_FLAGS.has(a)) {
      if (i + 1 < raw.length) push(a, raw[++i]!);
      continue;
    }
    // Joined forms: -isystem<path>, -I<path>, --sysroot=<path>, -DNAME=V.
    let handled = false;
    for (const prefix of RSP_JOINED_PATH_PREFIXES) {
      if (!a.startsWith(prefix) || a.length === prefix.length) continue;
      let val = a.slice(prefix.length);
      if (val.startsWith('=')) val = val.slice(1);
      if (val.startsWith('-') || val.length === 0) break; // flag-like: not a path
      const flag = prefix.endsWith('=') ? prefix.slice(0, -1) : prefix;
      push(flag, abs(val));
      handled = true;
      break;
    }
    if (handled) continue;
    if (keepRspArg(a)) { push(a); continue; }
    // Unknown/dropped flags and bare operands are skipped.
  }

  toolchainCache.set(cacheKey, out);
  log.info(`Harvested ${out.length} toolchain flags from ${path.basename(rsps[0]!)} (${rsps.length} rsps found)`);
  return out;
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

// ---------------------------------------------------------------------------
// Resumable chunked engine-index build (schema v2)
// ---------------------------------------------------------------------------
//
// Layout under <engine>/.vscode/uconnect/indexer/:
//   compile_commands.json   full CDB (kept for reference / fresh builds)
//   plan.json               chunk plan {chunks:[{file,headers}]}
//   fingerprint.json        {fingerprint} of db+rsp contents
//   chunks/chunk-NNNN/compile_commands.json  per-chunk compile DB
//   chunks/chunk-NNNN.idx   chunk index (RIFF)
//   chunks/chunk-NNNN.done  atomic commit marker {headers,sizeBytes}
//   driver.js               detached Node driver (ELECTRON_RUN_AS_NODE)
//   progress.json           driver-written progress snapshot
//   merge.done              merge completed marker
//   driver.exitcode         driver exit status
//   indexer.log             clangd-indexer stderr
//   build_state.json        control record (this file's schema v2)
//
// Pause = persist desiredState then SIGSTOP the driver process group.
// Resume = SIGCONT a live stopped driver, or relaunch it — it skips every
// chunk that already has a .done marker. A PC reboot kills the driver but
// loses at most the in-flight chunk.

const CHUNK_SIZE = 128;
const MAX_RESTARTS = 5;

function stateFilePath(workDir: string): string {
  return path.join(workDir, 'build_state.json');
}

function writeJsonAtomic(file: string, obj: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

function readJsonFile<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function sha256File(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function sha256Text(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

// ---------------------------------------------------------------------------
// Process identity (PID-reuse safety)
// ---------------------------------------------------------------------------

function linuxBootId(): string | null {
  try {
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** Field 22 (starttime, clock ticks) + state char of /proc/<pid>/stat. */
function procStartTicks(pid: number): string | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    // rest[0] = state (field 3); field 22 -> index 19.
    return rest[19] ?? null;
  } catch {
    return null;
  }
}

/** 'running' | 'paused' | 'dead' for a pid, 'dead' when identity mismatches. */
function workerProcState(st: EngineIndexBuildStateV2): 'running' | 'paused' | 'dead' {
  const pid = st.pid;
  if (!pid || pid <= 0) return 'dead';
  try {
    process.kill(pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM' ? 'running' : 'dead';
  }
  // Identity check: same boot + same start time => same process.
  if (st.bootId && linuxBootId() && st.bootId !== linuxBootId()) return 'dead';
  if (st.procStartTicks) {
    const ticks = procStartTicks(pid);
    if (ticks !== null && ticks !== st.procStartTicks) return 'dead';
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
    if (state === 'T' || state === 't') return 'paused';
    if (state === 'Z' || state === 'X') return 'dead';
  } catch { /* non-Linux: alive check above is all we have */ }
  return 'running';
}

function killWorkerGroup(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
  } catch {
    try { process.kill(pid, sig); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// State file (schema v2)
// ---------------------------------------------------------------------------

/** Read the persisted v2 build state; null for missing/legacy/invalid. */
export function readEngineIndexBuild(engine: EngineInfo): EngineIndexBuildStateV2 | null {
  const p = engineIndexPaths(engine);
  const st = readJsonFile<EngineIndexBuildStateV2>(stateFilePath(p.workDir));
  if (!st || st.schemaVersion !== 2 || typeof st.pid !== 'number') return null;
  return st;
}

/** True when a legacy (pre-v2) build_state.json exists — one-time migration. */
export function hasLegacyEngineIndexBuild(engine: EngineInfo): boolean {
  const p = engineIndexPaths(engine);
  const raw = readJsonFile<Record<string, unknown>>(stateFilePath(p.workDir));
  return !!raw && raw.schemaVersion !== 2;
}

function writeEngineIndexBuild(engine: EngineInfo, st: EngineIndexBuildStateV2): void {
  writeJsonAtomic(stateFilePath(engineIndexPaths(engine).workDir), st);
}

function touchEngineIndexBuild(engine: EngineInfo, patch: Partial<EngineIndexBuildStateV2>): EngineIndexBuildStateV2 | null {
  const st = readEngineIndexBuild(engine);
  if (!st) return null;
  const next = { ...st, ...patch, updatedAt: Date.now() };
  writeEngineIndexBuild(engine, next);
  return next;
}

// ---------------------------------------------------------------------------
// Chunk plan
// ---------------------------------------------------------------------------

interface ChunkPlanEntry {
  /** Chunk directory name (chunk-NNNN) containing its own compile_commands.json. */
  dir: string;
  headers: number;
}

interface ChunkPlan {
  schemaVersion: 1;
  fingerprint: string;
  chunkSize: number;
  totalHeaders: number;
  totalChunks: number;
  chunks: ChunkPlanEntry[];
}

/** Ordering weight: foundational modules first so partial builds are useful. */
function chunkRank(file: string): number {
  const p = file.replace(/\\/g, '/');
  if (p.includes('/Runtime/Core/')) return 0;
  if (p.includes('/Runtime/CoreUObject/')) return 1;
  if (p.includes('/Runtime/Engine/')) return 2;
  if (p.includes('/Developer/')) return 3;
  if (p.includes('/Editor/')) return 4;
  if (p.includes('/Plugins/')) return 5;
  if (p.includes('ThirdParty')) return 6;
  return 7;
}

function engineIndexFingerprint(engine: EngineInfo): string | null {
  const p = engineIndexPaths(engine);
  try {
    return sha256Text(sha256File(p.dbPath) + '\n' + sha256File(p.rspPath));
  } catch {
    return null;
  }
}

/**
 * Build (or reuse) the chunk plan: splits compile_commands.json into
 * chunk-*.json files of CHUNK_SIZE TUs, ordered core-first. Reuses the
 * existing plan+chunks when the db/rsp fingerprint is unchanged.
 * Returns the plan, or null when the DB is missing.
 */
export function prepareEngineIndexChunks(engine: EngineInfo): ChunkPlan | null {
  const p = engineIndexPaths(engine);
  const fingerprint = engineIndexFingerprint(engine);
  if (!fingerprint) return null;

  const existingFp = readJsonFile<{ fingerprint?: string }>(p.fingerprintPath);
  const existingPlan = readJsonFile<ChunkPlan>(p.planPath);
  if (
    existingFp?.fingerprint === fingerprint &&
    existingPlan && existingPlan.fingerprint === fingerprint &&
    fs.existsSync(p.chunkDir)
  ) {
    return existingPlan;
  }

  interface CdbEntry { file: string; arguments: string[]; directory: string }
  let entries: CdbEntry[];
  try {
    entries = JSON.parse(fs.readFileSync(p.dbPath, 'utf8')) as CdbEntry[];
  } catch {
    return null;
  }
  entries.sort((a, b) => {
    const ra = chunkRank(a.file); const rb = chunkRank(b.file);
    return ra !== rb ? ra - rb : a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
  });

  // Fresh fingerprint => previous chunks are invalid; wipe them.
  fs.rmSync(p.chunkDir, { recursive: true, force: true });
  fs.mkdirSync(p.chunkDir, { recursive: true });

  const chunks: ChunkPlanEntry[] = [];
  for (let i = 0; i < entries.length; i += CHUNK_SIZE) {
    const slice = entries.slice(i, i + CHUNK_SIZE);
    // Each chunk gets its own directory with a file literally named
    // compile_commands.json — clangd-indexer auto-detects the CDB from the
    // positional arg's parent directory, it does NOT parse the arg as JSON.
    const dirName = `chunk-${String(chunks.length).padStart(4, '0')}`;
    const chunkDir = path.join(p.chunkDir, dirName);
    fs.mkdirSync(chunkDir, { recursive: true });
    const tmp = path.join(chunkDir, `compile_commands.json.tmp-${process.pid}`);
    fs.writeFileSync(tmp, JSON.stringify(slice));
    fs.renameSync(tmp, path.join(chunkDir, 'compile_commands.json'));
    chunks.push({ dir: dirName, headers: slice.length });
  }

  const plan: ChunkPlan = {
    schemaVersion: 1,
    fingerprint,
    chunkSize: CHUNK_SIZE,
    totalHeaders: entries.length,
    totalChunks: chunks.length,
    chunks,
  };
  writeJsonAtomic(p.planPath, plan);
  writeJsonAtomic(p.fingerprintPath, { fingerprint, chunkSize: CHUNK_SIZE, totalChunks: chunks.length, createdAt: Date.now() });
  log.info(`Engine index chunk plan: ${entries.length} TUs -> ${chunks.length} chunks of ${CHUNK_SIZE} (${p.chunkDir})`);
  return plan;
}

// ---------------------------------------------------------------------------
// Detached driver (Node, via ELECTRON_RUN_AS_NODE)
// ---------------------------------------------------------------------------

const DRIVER_JS = `'use strict';
// UConnect engine-index driver — sequential chunk builds + final merge.
// Runs detached via ELECTRON_RUN_AS_NODE; survives VS Code restarts.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const cfg = JSON.parse(process.argv[2]);

function logLine(m) {
  try { fs.appendFileSync(cfg.logPath, new Date().toISOString() + ' [driver] ' + m + '\\n'); } catch (e) {}
}
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { return e && e.code === 'EPERM'; }
}
// Single-driver lock: mkdir is atomic; the lock holds the owner pid so a
// stale lock from a dead driver is broken automatically.
function acquireLock() {
  for (var attempt = 0; attempt < 2; attempt++) {
    try {
      fs.mkdirSync(cfg.lockDir);
      fs.writeFileSync(path.join(cfg.lockDir, 'pid'), String(process.pid));
      return true;
    } catch (e) {
      var owner = 0;
      try { owner = parseInt(fs.readFileSync(path.join(cfg.lockDir, 'pid'), 'utf8'), 10); } catch (e2) {}
      if (owner > 0 && pidAlive(owner)) return false;
      try { fs.rmSync(cfg.lockDir, { recursive: true, force: true }); } catch (e3) {}
    }
  }
  return false;
}
if (!acquireLock()) {
  logLine('another driver is active (lock held); exiting');
  process.exit(0);
}
function writeJson(p, o) {
  try {
    const t = p + '.tmp';
    fs.writeFileSync(t, JSON.stringify(o));
    fs.renameSync(t, p);
  } catch (e) { logLine('writeJson ' + p + ' failed: ' + e.message); }
}
function finish(code) {
  try { fs.writeFileSync(cfg.exitCodePath, String(code)); } catch (e) {}
  try { fs.rmSync(cfg.lockDir, { recursive: true, force: true }); } catch (e) {}
  process.exit(code);
}
process.on('SIGTERM', function () { finish(143); });
process.on('SIGINT', function () { finish(130); });
process.on('uncaughtException', function (e) { logLine('driver crash: ' + (e && e.stack || e)); finish(1); });

function runIndexer(args, outPath, onProgress) {
  return new Promise(function (resolve) {
    var outFd, errFd;
    try {
      outFd = outPath ? fs.openSync(outPath, 'w') : fs.openSync(cfg.logPath, 'a');
      errFd = onProgress ? null : fs.openSync(cfg.logPath, 'a');
    } catch (e) { logLine('open failed: ' + e.message); resolve(-1); return; }
    var stdio = onProgress ? ['ignore', outFd, 'pipe'] : ['ignore', outFd, errFd];
    var child;
    try {
      child = spawn(cfg.indexer, args, { stdio: stdio });
    } catch (e) {
      try { if (outFd) fs.closeSync(outFd); if (errFd) fs.closeSync(errFd); } catch (e2) {}
      logLine('spawn failed: ' + e.message);
      resolve(-1);
      return;
    }
    fs.closeSync(outFd);
    if (errFd) fs.closeSync(errFd);
    if (onProgress && child.stderr) {
      // Stream stderr to the log AND parse "[done/total] Processing file"
      // lines so UConnect can show in-chunk progress (chunks take minutes,
      // doneChunks alone would sit at 0 the whole time).
      var pending = '';
      child.stderr.on('data', function (d) {
        var s = d.toString('utf8');
        try { fs.appendFileSync(cfg.logPath, s); } catch (e) {}
        pending += s;
        var idx;
        while ((idx = pending.indexOf('\\n')) >= 0) {
          var line = pending.slice(0, idx);
          pending = pending.slice(idx + 1);
          var m = line.match(/^\\[(\\d+)\\/(\\d+)\\]/);
          if (m) onProgress(parseInt(m[1], 10), parseInt(m[2], 10));
        }
      });
    }
    child.on('error', function (e) { logLine('indexer spawn error: ' + e.message); resolve(-1); });
    child.on('close', function (code) { resolve(code === null ? 1 : code); });
  });
}

function validIdx(p) {
  try {
    var fd = fs.openSync(p, 'r');
    var b = Buffer.alloc(4);
    fs.readSync(fd, b, 0, 4, 0);
    var size = fs.fstatSync(fd).size;
    fs.closeSync(fd);
    return size > 1024 && b.toString('latin1') === 'RIFF';
  } catch (e) { return false; }
}

function chunkHeaders(donePath, fallback) {
  try {
    var d = JSON.parse(fs.readFileSync(donePath, 'utf8'));
    if (typeof d.headers === 'number') return d.headers;
  } catch (e) {}
  return fallback || 0;
}

// A killed indexer leaves chunk-NNNN.idx behind with no .done marker; the
// merge step globs every *.idx, so uncommitted shards must be pruned or the
// merge would read a truncated/corrupt file.
function pruneStaleIdx() {
  try {
    fs.readdirSync(cfg.chunkDir).forEach(function (n) {
      if (!/^chunk-\d+\.idx$/.test(n)) return;
      if (!fs.existsSync(path.join(cfg.chunkDir, n.replace(/\.idx$/, '.done')))) {
        try { fs.unlinkSync(path.join(cfg.chunkDir, n)); } catch (e) {}
      }
    });
  } catch (e) {}
}

(async function main() {
  pruneStaleIdx();
  var plan;
  try { plan = JSON.parse(fs.readFileSync(cfg.planPath, 'utf8')); }
  catch (e) { logLine('cannot read plan: ' + e.message); finish(1); return; }
  var chunks = plan.chunks || [];
  var doneHeaders = 0, doneChunks = 0;
  var curDone = 0, curTotal = 0, curHeaders = 0;

  function progress(phase, current) {
    writeJson(cfg.progressPath, {
      phase: phase,
      doneChunks: doneChunks,
      totalChunks: chunks.length,
      doneHeaders: doneHeaders,
      totalHeaders: plan.totalHeaders || 0,
      current: current || null,
      currentDone: curDone,
      currentTotal: curTotal,
      currentHeaders: curHeaders,
      updatedAt: Date.now(),
    });
  }

  for (var i = 0; i < chunks.length; i++) {
    var c = chunks[i];
    var base = c.dir;
    var cdb = path.join(cfg.chunkDir, c.dir, 'compile_commands.json');
    var idxPath = path.join(cfg.chunkDir, base + '.idx');
    var donePath = path.join(cfg.chunkDir, base + '.done');
    if (fs.existsSync(donePath)) {
      doneHeaders += chunkHeaders(donePath, c.headers);
      doneChunks++;
      continue;
    }
    try { fs.rmSync(idxPath, { force: true }); } catch (e) {}
    curDone = 0; curTotal = c.headers || 0; curHeaders = c.headers || 0;
    progress('chunks', base);
    var code = await runIndexer(
      ['--executor=all-TUs', '--execute-concurrency=' + cfg.concurrency, cdb],
      idxPath,
      function (d, t) {
        curDone = d; curTotal = t;
        progress('chunks', base);
      }
    );
    if (code !== 0 || !validIdx(idxPath)) {
      logLine('chunk ' + base + ' failed (exit ' + code + ')');
      progress('chunks', base);
      finish(code === 0 ? 1 : code);
      return;
    }
    writeJson(donePath, {
      exitCode: 0,
      headers: c.headers || 0,
      sizeBytes: fs.statSync(idxPath).size,
      finishedAt: Date.now(),
    });
    doneHeaders += c.headers || 0;
    doneChunks++;
    logLine('chunk ' + base + ' done (' + doneChunks + '/' + chunks.length + ')');
  }

  curDone = 0; curTotal = 0; curHeaders = 0;
  pruneStaleIdx();
  progress('merge', null);
  var mcode = await runIndexer(
    ['--merge-chunks=' + cfg.chunkDir, '--output=' + cfg.tmpIdxPath],
    null
  );
  if (mcode === 0 && validIdx(cfg.tmpIdxPath)) {
    writeJson(cfg.mergeDonePath, { finishedAt: Date.now() });
    progress('merge', null);
    finish(0);
    return;
  }
  logLine('merge failed (exit ' + mcode + ')');
  progress('merge', null);
  finish(mcode === 0 ? 1 : mcode);
})().catch(function (e) {
  logLine('driver error: ' + (e && e.stack || e));
  finish(1);
});
`;

function driverConfig(engine: EngineInfo, indexerPath: string, concurrency: number) {
  const p = engineIndexPaths(engine);
  return {
    indexer: indexerPath,
    concurrency,
    chunkDir: p.chunkDir,
    planPath: p.planPath,
    tmpIdxPath: p.tmpIdxPath,
    logPath: p.logPath,
    exitCodePath: p.exitCodePath,
    progressPath: p.progressPath,
    mergeDonePath: p.mergeDonePath,
    lockDir: path.join(p.workDir, 'driver.lock'),
  };
}

/** Pid of a live driver holding driver.lock, or null. */
function liveDriverPid(workDir: string): number | null {
  try {
    const pid = parseInt(fs.readFileSync(path.join(workDir, 'driver.lock', 'pid'), 'utf8').trim(), 10);
    if (pid > 0) {
      process.kill(pid, 0);
      return pid;
    }
  } catch { /* no lock or dead owner */ }
  return null;
}

/** Spawn the detached chunk driver. Returns the driver pid, or -1 when
 * another live driver already holds the lock. */
function launchEngineIndexDriver(engine: EngineInfo, indexerPath: string, concurrency: number): number {
  const p = engineIndexPaths(engine);
  fs.mkdirSync(p.workDir, { recursive: true });
  fs.mkdirSync(p.chunkDir, { recursive: true });
  const existing = liveDriverPid(p.workDir);
  if (existing) return -1;
  if (!fs.existsSync(p.driverPath) || fs.readFileSync(p.driverPath, 'utf8') !== DRIVER_JS) {
    fs.writeFileSync(p.driverPath, DRIVER_JS);
  }
  // Clean stale merge artifacts — a fresh driver run re-does the merge.
  try { fs.rmSync(p.mergeDonePath, { force: true }); } catch { /* ignore */ }
  try { fs.rmSync(p.exitCodePath, { force: true }); } catch { /* ignore */ }

  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  const proc = spawn(process.execPath, [p.driverPath, JSON.stringify(driverConfig(engine, indexerPath, concurrency))], {
    detached: true,
    stdio: 'ignore',
    env,
  });
  proc.unref();
  return proc.pid!;
}

/** Count committed chunks directly from .done markers (authoritative). */
export function engineIndexChunkProgress(engine: EngineInfo): { doneChunks: number; totalChunks: number; doneHeaders: number } | null {
  const p = engineIndexPaths(engine);
  const plan = readJsonFile<ChunkPlan>(p.planPath);
  if (!plan) return null;
  let doneChunks = 0;
  let doneHeaders = 0;
  try {
    for (const name of fs.readdirSync(p.chunkDir)) {
      if (!name.endsWith('.done')) continue;
      doneChunks++;
      const d = readJsonFile<{ headers?: number }>(path.join(p.chunkDir, name));
      doneHeaders += d?.headers ?? 0;
    }
  } catch { /* chunkDir unreadable */ }
  return { doneChunks, totalChunks: plan.totalChunks, doneHeaders };
}

/** Driver-written progress snapshot (progress.json). */
export function engineIndexDriverProgress(engine: EngineInfo): EngineIndexDriverProgress | null {
  const p = engineIndexPaths(engine);
  return readJsonFile<EngineIndexDriverProgress>(p.progressPath);
}

// ---------------------------------------------------------------------------
// Control API — typed results, engine resolved by caller
// ---------------------------------------------------------------------------

export function engineIndexBuildActive(engine: EngineInfo): boolean {
  const st = readEngineIndexBuild(engine);
  return !!st && st.status !== 'ready';
}

/** Live progress for the UI. `paused` covers paused/stopped/pausing. */
export function engineIndexBuildProgress(engine: EngineInfo): {
  done: number; total: number; paused: boolean; phase?: string;
  doneChunks: number; totalChunks: number;
  currentChunk: string | null; chunkDone: number; chunkTotal: number;
} | null {
  const st = readEngineIndexBuild(engine);
  if (!st || st.status === 'ready') return null;
  const prog = engineIndexDriverProgress(engine);
  const chunks = engineIndexChunkProgress(engine);
  const doneHeaders = prog?.doneHeaders ?? chunks?.doneHeaders ?? st.doneHeaders;
  // Add the in-flight chunk's fractional progress so the UI doesn't sit
  // at 0 for the ~5 min each 128-TU chunk takes. Suppressed while paused —
  // uncommitted chunk progress is lost on stop, so showing it is misleading.
  const inFlight = st.desiredState === 'running' && prog && prog.currentTotal && prog.currentTotal > 0 && prog.currentHeaders
    ? Math.round((prog.currentHeaders * (prog.currentDone ?? 0)) / prog.currentTotal)
    : 0;
  const phase = prog?.phase ?? st.phase;
  const paused = st.desiredState === 'paused'
    || st.status === 'paused' || st.status === 'pausing' || st.status === 'stopped'
    || st.status === 'interrupted' || st.status === 'failed';
  return {
    done: doneHeaders + inFlight,
    total: st.headerCount || prog?.totalHeaders || 0,
    paused,
    phase: phase === 'merge' ? 'merging' : phase,
    doneChunks: prog?.doneChunks ?? chunks?.doneChunks ?? st.doneChunks,
    totalChunks: prog?.totalChunks ?? chunks?.totalChunks ?? st.totalChunks,
    currentChunk: prog?.current ?? null,
    chunkDone: prog?.currentDone ?? 0,
    chunkTotal: prog?.currentTotal ?? 0,
  };
}

/**
 * Pause: persist desiredState FIRST (survives a crash/power loss in the next
 * ~100ms), then SIGSTOP the driver process group. The driver freezes with
 * its in-flight chunk; committed .done chunks are untouched.
 */
export async function pauseEngineIndexBuild(engine: EngineInfo): Promise<EngineIndexControlResult> {
  const st = readEngineIndexBuild(engine);
  if (!st) return { ok: false, code: 'NO_BUILD', message: 'No engine index build found for this engine.' };
  if (st.status === 'ready') return { ok: false, code: 'READY', message: 'The engine index is already built.' };
  if (st.desiredState === 'paused' && (st.status === 'paused' || st.status === 'pausing' || st.status === 'stopped')) {
    return { ok: true, state: st, message: 'Engine index is already paused.' };
  }

  // Durable intent before signaling.
  const pausing = touchEngineIndexBuild(engine, {
    desiredState: 'paused',
    status: 'pausing',
    pausedAt: Date.now(),
  });
  if (!pausing) return { ok: false, code: 'STATE_INVALID', message: 'Build state disappeared while pausing.' };

  const proc = workerProcState(pausing);
  if (proc === 'dead') {
    // Nothing running — chunks are safe; just record paused.
    const s = touchEngineIndexBuild(engine, { status: 'paused' });
    return { ok: true, state: s ?? pausing, message: 'Engine index paused (worker was not running).' };
  }
  if (proc === 'paused') {
    const s = touchEngineIndexBuild(engine, { status: 'paused' });
    return { ok: true, state: s ?? pausing, message: 'Engine index paused.' };
  }
  killWorkerGroup(pausing.pid, 'SIGSTOP');
  // Confirm the group actually stopped (up to ~2s).
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const cur = workerProcState(pausing);
    if (cur === 'paused' || cur === 'dead') break;
  }
  const s = touchEngineIndexBuild(engine, { status: 'paused' });
  return { ok: true, state: s ?? pausing, message: 'Engine index paused.' };
}

/**
 * Resume: SIGCONT a live stopped driver; relaunch the driver when it is
 * dead (VS Code restart with live worker, PC reboot, crash, stopped state).
 * The driver skips every chunk with a .done marker, so resume is cheap.
 */
export async function resumeEngineIndexBuild(
  engine: EngineInfo,
  opts?: { resolveIndexer?: () => string | null; auto?: boolean },
): Promise<EngineIndexControlResult> {
  const st = readEngineIndexBuild(engine);
  if (!st) return { ok: false, code: 'NO_BUILD', message: 'No engine index build found for this engine.' };
  if (st.status === 'ready') return { ok: false, code: 'READY', message: 'The engine index is already built.' };

  touchEngineIndexBuild(engine, { desiredState: 'running', pausedAt: null });

  const proc = workerProcState(st);
  if (proc === 'running') {
    const s = touchEngineIndexBuild(engine, { status: 'running' });
    return { ok: true, state: s ?? st, message: 'Engine index is already running.' };
  }
  if (proc === 'paused') {
    killWorkerGroup(st.pid, 'SIGCONT');
    const s = touchEngineIndexBuild(engine, { status: 'running' });
    return { ok: true, state: s ?? st, message: 'Engine index resumed.' };
  }

  // Worker dead or identity mismatch — relaunch from committed chunks.
  const p = engineIndexPaths(engine);
  const plan = readJsonFile<ChunkPlan>(p.planPath);
  if (!plan) {
    touchEngineIndexBuild(engine, { status: 'failed', error: 'chunk plan missing' });
    return { ok: false, code: 'STATE_INVALID', message: 'Chunk plan is missing — cannot resume. Rebuild the engine index.' };
  }
  if (opts?.auto && st.restarts >= MAX_RESTARTS) {
    touchEngineIndexBuild(engine, { status: 'failed', error: 'too many restarts' });
    return { ok: false, code: 'RESTARTS_EXHAUSTED', message: `Engine index build failed after ${MAX_RESTARTS} automatic restarts. See indexer.log.` };
  }
  let indexer = st.indexerPath && fs.existsSync(st.indexerPath) ? st.indexerPath : null;
  if (!indexer) indexer = opts?.resolveIndexer?.() ?? null;
  if (!indexer) {
    return { ok: false, code: 'NO_INDEXER', message: 'clangd-indexer not found — cannot resume the build.' };
  }
  try {
    const pid = launchEngineIndexDriver(engine, indexer, st.threads);
    if (pid < 0) {
      return { ok: true, state: st, message: 'Engine index driver is already active — it will continue from committed chunks.' };
    }
    const ticks = procStartTicks(pid);
    const next = touchEngineIndexBuild(engine, {
      status: 'running',
      phase: 'chunks',
      pid,
      procStartTicks: ticks,
      bootId: linuxBootId(),
      indexerPath: indexer,
      restarts: st.restarts + 1,
      error: null,
    });
    return { ok: true, state: next ?? st, message: `Engine index resumed — continuing from committed chunks.` };
  } catch (e) {
    return { ok: false, code: 'SPAWN_FAILED', message: `Failed to relaunch indexer: ${e instanceof Error ? e.message : e}` };
  }
}

/**
 * Stop: terminate the worker but KEEP committed chunks — the build stays
 * resumable. Use Rebuild (fresh build) to discard progress.
 */
export async function stopEngineIndexBuild(engine: EngineInfo): Promise<EngineIndexControlResult> {
  const st = readEngineIndexBuild(engine);
  if (!st) return { ok: false, code: 'NO_BUILD', message: 'No engine index build found for this engine.' };
  const proc = workerProcState(st);
  if (proc === 'paused') killWorkerGroup(st.pid, 'SIGCONT');
  if (proc !== 'dead') killWorkerGroup(st.pid, 'SIGTERM');
  const s = touchEngineIndexBuild(engine, { status: 'stopped', desiredState: 'paused', pausedAt: Date.now() });
  return { ok: true, state: s ?? st, message: 'Engine index build stopped — committed chunks were kept.' };
}

/**
 * Rebuild the current chunk: stop the worker (keeping committed chunks),
 * delete the first uncommitted chunk's partial artifacts, then relaunch —
 * the driver re-indexes that chunk and continues. Use when a chunk's output
 * is suspect or it appears stuck; committed .done chunks are untouched.
 */
export async function rebuildEngineIndexChunk(
  engine: EngineInfo,
  opts?: { resolveIndexer?: () => string | null },
): Promise<EngineIndexControlResult> {
  const st = readEngineIndexBuild(engine);
  if (!st) return { ok: false, code: 'NO_BUILD', message: 'No engine index build found for this engine.' };
  if (st.status === 'ready') return { ok: false, code: 'READY', message: 'The engine index is already built.' };

  const p = engineIndexPaths(engine);
  const plan = readJsonFile<ChunkPlan>(p.planPath);
  if (!plan) {
    return { ok: false, code: 'STATE_INVALID', message: 'Chunk plan is missing — cannot rebuild a chunk. Rebuild the engine index.' };
  }
  // Current chunk = first plan entry without a .done marker.
  let target: string | null = null;
  for (const c of plan.chunks) {
    if (!fs.existsSync(path.join(p.chunkDir, `${c.dir}.done`))) { target = c.dir; break; }
  }
  if (!target) {
    return { ok: true, state: st, message: 'All chunks are committed — nothing to rebuild (merge pending or done).' };
  }

  // Persist paused intent BEFORE killing so a watcher tick between SIGTERM
  // and the state update cannot misread the exit as a failure.
  touchEngineIndexBuild(engine, { desiredState: 'paused', status: 'pausing', pausedAt: Date.now() });
  const proc = workerProcState(st);
  if (proc === 'paused') killWorkerGroup(st.pid, 'SIGCONT');
  if (proc !== 'dead') killWorkerGroup(st.pid, 'SIGTERM');
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (workerProcState(st) === 'dead') break;
  }
  touchEngineIndexBuild(engine, { status: 'stopped' });

  // Drop the target chunk's artifacts — .done included, so a committed-but-
  // suspect chunk can be redone too. The driver re-creates them.
  for (const suffix of ['.idx', '.done']) {
    try { fs.rmSync(path.join(p.chunkDir, `${target}${suffix}`), { force: true }); } catch { /* ignore */ }
  }
  log.info(`Engine index chunk ${target} marked for rebuild`);

  const res = await resumeEngineIndexBuild(engine, opts);
  if (res.ok) {
    return { ok: true, state: res.state, message: `Engine index chunk ${target} will be rebuilt — continuing from committed chunks.` };
  }
  return res;
}

/** Discard everything: state, chunks, plan, tmp idx. Next build starts at 0. */
export function discardEngineIndexBuild(engine: EngineInfo): void {
  const p = engineIndexPaths(engine);
  const st = readEngineIndexBuild(engine);
  if (st) {
    const proc = workerProcState(st);
    if (proc === 'paused') killWorkerGroup(st.pid, 'SIGCONT');
    if (proc !== 'dead') killWorkerGroup(st.pid, 'SIGTERM');
  }
  for (const f of [p.statePath, p.progressPath, p.exitCodePath, p.mergeDonePath, p.tmpIdxPath]) {
    try { fs.rmSync(f, { force: true }); } catch { /* ignore */ }
  }
  try { fs.rmSync(p.chunkDir, { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(p.planPath, { force: true }); } catch { /* ignore */ }
  try { fs.rmSync(p.fingerprintPath, { force: true }); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Build start
// ---------------------------------------------------------------------------

/**
 * Launch a fresh chunked engine-index build. Regenerates the compile DB +
 * chunk plan (reusing committed chunks when the fingerprint matches),
 * then spawns the detached driver.
 */
export function startEngineIndexBuild(
  engine: EngineInfo,
  indexerPath: string,
  indexerVersion: string | null,
  info: PlatformInfo,
  config: UConnectConfig,
  projectDir?: string | null,
  opts?: { autoRestart?: boolean; registryDir?: string },
): EngineIndexBuildStateV2 {
  const p = engineIndexPaths(engine);

  // One-time migration: a legacy monolithic build state cannot resume —
  // its in-memory progress was never checkpointed.
  if (hasLegacyEngineIndexBuild(engine)) {
    log.info('Discarding legacy (pre-chunked) engine index build state — restarting with resumable chunks.');
    try { fs.rmSync(p.statePath, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(p.tmpIdxPath, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(path.join(p.workDir, 'run_indexer.sh'), { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(path.join(p.workDir, 'run_indexer.cmd'), { force: true }); } catch { /* ignore */ }
  }

  const { headerCount } = prepareEngineIndexDb(engine, info, projectDir ?? null, config.clangdStandard || 'c++20');
  const plan = prepareEngineIndexChunks(engine);
  if (!plan) throw new Error('Failed to build engine index chunk plan (compile DB unreadable)');

  fs.mkdirSync(path.dirname(p.idxPath), { recursive: true });
  // Remove orphaned temp indexes from previous builds.
  try {
    for (const f of fs.readdirSync(path.dirname(p.idxPath))) {
      if (f.startsWith(`${path.basename(p.idxPath)}.tmp`)) {
        fs.rmSync(path.join(path.dirname(p.idxPath), f), { force: true });
      }
    }
  } catch { /* ignore */ }
  try { fs.rmSync(p.tmpIdxPath, { force: true }); } catch { /* ignore */ }

  const prev = readEngineIndexBuild(engine);
  // ~6 GB per worker budget — 2 workers on 16 GB, leaving headroom for
  // VS Code + clangd + the merge stage.
  const threads = config.engineIndexThreads > 0
    ? config.engineIndexThreads
    : Math.max(1, Math.min(8, os.cpus().length, Math.floor(os.totalmem() / (6 * 1024 ** 3))));

  const pid = launchEngineIndexDriver(engine, indexerPath, threads);
  if (pid < 0) throw new Error('Another engine index driver is already running for this engine.');
  const ticks = procStartTicks(pid);
  const state: EngineIndexBuildStateV2 = {
    schemaVersion: 2,
    engineRoot: engine.rootPath,
    engineVersion: engine.version,
    fingerprint: plan.fingerprint,
    status: 'running',
    desiredState: 'running',
    phase: 'chunks',
    pid,
    procStartTicks: ticks,
    bootId: linuxBootId(),
    indexerPath,
    indexerVersion,
    threads,
    headerCount: plan.totalHeaders,
    totalChunks: plan.totalChunks,
    doneChunks: 0,
    doneHeaders: 0,
    restarts: opts?.autoRestart ? (prev?.restarts ?? 0) + 1 : 0,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    pausedAt: null,
    error: null,
    paths: {
      workDir: p.workDir, dbPath: p.dbPath, rspPath: p.rspPath,
      chunkDir: p.chunkDir, planPath: p.planPath, fingerprintPath: p.fingerprintPath,
      driverPath: p.driverPath, exitCodePath: p.exitCodePath, progressPath: p.progressPath,
      mergeDonePath: p.mergeDonePath, logPath: p.logPath,
      idxPath: p.idxPath, tmpIdxPath: p.tmpIdxPath, metaPath: p.metaPath, statePath: p.statePath,
    },
  };
  writeEngineIndexBuild(engine, state);
  if (opts?.registryDir) registerEngineIndex(engine, opts.registryDir);
  log.info(`Engine index build started (driver pid ${pid}): ${plan.totalHeaders} TUs in ${plan.totalChunks} chunks, ${threads} threads -> ${p.idxPath}`);
  return state;
}

// ---------------------------------------------------------------------------
// Finalize / reconcile
// ---------------------------------------------------------------------------

export type EngineIndexFinalizeResult =
  | 'none' | 'running' | 'paused' | 'done' | 'failed' | 'interrupted';

function idxFileLooksValid(file: string): boolean {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(4);
    fs.readSync(fd, buf, 0, 4, 0);
    const size = fs.fstatSync(fd).size;
    fs.closeSync(fd);
    return size > 1024 && buf.toString('latin1') === 'RIFF';
  } catch {
    return false;
  }
}

function publishEngineIndex(engine: EngineInfo, st: EngineIndexBuildStateV2): boolean {
  const p = engineIndexPaths(engine);
  if (!fs.existsSync(st.paths.mergeDonePath) || !idxFileLooksValid(st.paths.tmpIdxPath)) return false;
  try {
    fs.renameSync(st.paths.tmpIdxPath, st.paths.idxPath);
  } catch (e) {
    log.warn('Failed to rename engine index into place', e);
    return false;
  }
  const sizeBytes = fs.statSync(st.paths.idxPath).size;
  const meta: EngineIndexMeta = {
    engineRoot: engine.rootPath,
    engineVersion: engine.version,
    builtAt: Date.now(),
    indexerVersion: st.indexerVersion,
    headerCount: st.headerCount,
    sizeBytes,
  };
  writeJsonAtomic(p.metaPath, meta);
  touchEngineIndexBuild(engine, { status: 'ready', phase: 'merge', error: null });
  log.info(`Engine index built: ${st.paths.idxPath} (${(sizeBytes / 1024 / 1024).toFixed(0)} MB, ${st.headerCount} TUs, ${st.totalChunks} chunks)`);
  return true;
}

/**
 * Reconcile the build against the live process + on-disk artifacts.
 * Called by the watcher every few seconds and on activation.
 *
 * Transitions:
 *  - driver alive            -> 'running' (progress read separately)
 *  - merge.done + valid tmp  -> publish -> 'done'
 *  - driver exit != 0        -> 'failed' (chunks kept)
 *  - driver dead, no exitcode, desiredState=paused/stopped -> 'paused'
 *  - driver dead, no exitcode, desiredState=running       -> 'interrupted'
 */
export function finalizeEngineIndexBuild(engine: EngineInfo): EngineIndexFinalizeResult {
  const st = readEngineIndexBuild(engine);
  if (!st) return 'none';
  if (st.status === 'ready') return 'none';
  if (st.status === 'stopped') return 'paused';

  const proc = workerProcState(st);
  if (proc !== 'dead') {
    // Alive: detect pausing -> paused once the group actually stops.
    if (st.status === 'pausing' && proc === 'paused') {
      touchEngineIndexBuild(engine, { status: 'paused' });
      return 'paused';
    }
    return 'running';
  }

  // Driver is dead.
  let exitRaw: string | null = null;
  try { exitRaw = fs.readFileSync(st.paths.exitCodePath, 'utf8').trim(); } catch { /* none */ }
  const hasExit = exitRaw !== null && exitRaw !== '';
  const exitCode = hasExit ? parseInt(exitRaw ?? '', 10) : NaN;

  if (publishEngineIndex(engine, st)) return 'done';

  // Paused intent wins over any exit code: a paused build whose worker died
  // anyway (shutdown SIGTERM wrote 143, reboot, crash) is resumable, not
  // failed. Also self-heals a stale 'failed' status left by an older build.
  if (st.desiredState === 'paused' || st.status === 'pausing' || st.status === 'paused') {
    if (st.status !== 'paused') {
      touchEngineIndexBuild(engine, { status: 'paused', phase: st.phase });
    }
    return 'paused';
  }

  if (hasExit) {
    // Notify once: afterwards status is already 'failed' -> 'none', so the
    // watcher does not re-log/re-warn every tick.
    if (st.status !== 'failed') {
      touchEngineIndexBuild(engine, {
        status: 'failed',
        error: `driver exited with code ${exitCode}`,
      });
      return 'failed';
    }
    return 'none';
  }

  // No exit code: killed externally (reboot, power loss, SIGKILL).
  touchEngineIndexBuild(engine, { status: 'interrupted', error: null });
  return 'interrupted';
}

// ---------------------------------------------------------------------------
// Engine registry — lets control commands find the build WITHOUT the env
// snapshot (which is null until buildEnvSnapshot() finishes after a restart).
// ---------------------------------------------------------------------------

export interface EngineIndexRegistryEntry {
  rootPath: string;
  version: string;
  registeredAt: number;
}

export function engineIndexRegistryPath(storageDir: string): string {
  return path.join(storageDir, 'engine-index-registry.json');
}

export function registerEngineIndex(engine: EngineInfo, storageDir: string): void {
  const file = engineIndexRegistryPath(storageDir);
  const reg = readJsonFile<{ engines?: EngineIndexRegistryEntry[] }>(file) ?? { engines: [] };
  const engines = reg.engines ?? [];
  const i = engines.findIndex((e) => e.rootPath === engine.rootPath);
  // Already registered with the same version — nothing to do (called every
  // watcher tick; avoid a disk write each time).
  if (i >= 0 && engines[i]!.version === engine.version) return;
  const entry: EngineIndexRegistryEntry = {
    rootPath: engine.rootPath,
    version: engine.version,
    registeredAt: Date.now(),
  };
  if (i >= 0) engines[i] = entry; else engines.push(entry);
  writeJsonAtomic(file, { engines });
}

export function listRegisteredEngines(storageDir: string): EngineInfo[] {
  const reg = readJsonFile<{ engines?: EngineIndexRegistryEntry[] }>(engineIndexRegistryPath(storageDir));
  return (reg?.engines ?? []).map((e) => ({
    rootPath: e.rootPath,
    version: e.version,
    source: 'manual' as const,
  }));
}

/**
 * Resolve which engine has (or had) an index build. Prefers the snapshot
 * engine, then falls back to every registered engine — this is the fix for
 * "Resume does nothing after a VS Code restart" where getSnapshot() is
 * still null when the command fires.
 */
export function findEngineIndexTarget(
  preferred: EngineInfo | null | undefined,
  storageDir: string,
): EngineInfo | null {
  const candidates: EngineInfo[] = [];
  if (preferred) candidates.push(preferred);
  for (const e of listRegisteredEngines(storageDir)) {
    if (!candidates.some((c) => c.rootPath === e.rootPath)) candidates.push(e);
  }
  for (const e of candidates) {
    if (readEngineIndexBuild(e)) return e;
  }
  return preferred ?? null;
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
