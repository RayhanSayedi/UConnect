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
    // Unique per launch but stored in build_state.json, so the detached
    // build stays addressable across extension-host restarts. Orphans
    // from crashed builds are cleaned by prepareEngineIndexDb.
    tmpIdxPath: `${idxPath}.tmp-${Date.now()}`,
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

const PROGRESS_RE = /\[(\d+)\/(\d+)\]/g;

export interface EngineIndexBuildState {
  pid: number;
  idxPath: string;
  tmpIdxPath: string;
  logPath: string;
  exitCodePath: string;
  headerCount: number;
  threads: number;
  indexerVersion: string | null;
  startedAt: number;
  /** Consecutive auto-restarts after external interruption (reboot/crash). */
  restarts: number;
}

export interface EngineIndexProgress {
  done: number;
  total: number;
  paused: boolean;
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\''`)}'`;
}

function stateFilePath(workDir: string): string {
  return path.join(workDir, 'build_state.json');
}

function exitCodePath(workDir: string): string {
  return path.join(workDir, 'indexer.exitcode');
}

function logPath(workDir: string): string {
  return path.join(workDir, 'indexer.log');
}

function runnerScriptPath(workDir: string): string {
  return path.join(workDir, 'run_indexer.sh');
}

/** Read the persisted build state, or null when no build was ever started. */
export function readEngineIndexBuild(engine: EngineInfo): EngineIndexBuildState | null {
  const p = engineIndexPaths(engine);
  try {
    const st = JSON.parse(fs.readFileSync(stateFilePath(p.workDir), 'utf8')) as EngineIndexBuildState;
    return st && typeof st.pid === 'number' ? st : null;
  } catch {
    return null;
  }
}

function writeEngineIndexBuild(engine: EngineInfo, st: EngineIndexBuildState): void {
  const p = engineIndexPaths(engine);
  fs.mkdirSync(p.workDir, { recursive: true });
  const tmp = `${stateFilePath(p.workDir)}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2));
  fs.renameSync(tmp, stateFilePath(p.workDir));
}

function clearEngineIndexBuild(engine: EngineInfo): void {
  const p = engineIndexPaths(engine);
  try { fs.rmSync(stateFilePath(p.workDir), { force: true }); } catch { /* ignore */ }
}

/** True while the recorded indexer pid is alive (signal-0 probe). */
export function engineIndexPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Process state via /proc on Linux; falls back to alive/dead elsewhere. */
function engineIndexProcState(pid: number): 'running' | 'paused' | 'dead' {
  if (!engineIndexPidAlive(pid)) return 'dead';
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
    if (state === 'T' || state === 't') return 'paused';
    if (state === 'Z' || state === 'X') return 'dead';
  } catch { /* non-Linux or gone */ }
  return 'running';
}

function killEngineIndexGroup(pid: number, sig: NodeJS.Signals): void {
  try {
    // Negative pid targets the whole process group (sh wrapper + indexer).
    process.kill(-pid, sig);
  } catch {
    try { process.kill(pid, sig); } catch { /* ignore */ }
  }
}

/** Pause (SIGSTOP) the detached build. Works across VS Code restarts. */
export function pauseEngineIndexBuild(engine: EngineInfo): boolean {
  const st = readEngineIndexBuild(engine);
  if (!st || engineIndexProcState(st.pid) !== 'running') return false;
  killEngineIndexGroup(st.pid, 'SIGSTOP');
  return true;
}

export function resumeEngineIndexBuild(engine: EngineInfo): boolean {
  const st = readEngineIndexBuild(engine);
  if (!st || engineIndexProcState(st.pid) !== 'paused') return false;
  killEngineIndexGroup(st.pid, 'SIGCONT');
  return true;
}

/** Stop the detached build. SIGCONT first so a paused process can die. */
export function stopEngineIndexBuild(engine: EngineInfo): void {
  const st = readEngineIndexBuild(engine);
  if (!st) return;
  if (engineIndexProcState(st.pid) === 'paused') killEngineIndexGroup(st.pid, 'SIGCONT');
  killEngineIndexGroup(st.pid, 'SIGTERM');
  // Clear state immediately: otherwise finalize would see a dead pid with
  // no exit code and mistake the user-initiated stop for an interruption,
  // triggering an auto-restart. The tmp idx is orphaned and cleaned by the
  // next build's prepareEngineIndexDb.
  clearEngineIndexBuild(engine);
  try { fs.rmSync(st.tmpIdxPath, { force: true }); } catch { /* ignore */ }
}

export function engineIndexBuildActive(engine: EngineInfo): boolean {
  const st = readEngineIndexBuild(engine);
  return !!st && engineIndexProcState(st.pid) !== 'dead';
}

/** Live progress parsed from the detached indexer's stderr log. */
export function engineIndexBuildProgress(engine: EngineInfo): EngineIndexProgress | null {
  const st = readEngineIndexBuild(engine);
  if (!st) return null;
  const procState = engineIndexProcState(st.pid);
  if (procState === 'dead') return null;
  let done = 0;
  const total = st.headerCount;
  try {
    const fd = fs.openSync(st.logPath, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const chunk = Math.min(size, 128 * 1024);
      const buf = Buffer.alloc(chunk);
      fs.readSync(fd, buf, 0, chunk, size - chunk);
      const text = buf.toString('utf8');
      const matches = [...text.matchAll(PROGRESS_RE)];
      const last = matches[matches.length - 1];
      if (last) done = parseInt(last[1]!, 10);
    } finally {
      fs.closeSync(fd);
    }
  } catch { /* log unreadable — report 0 */ }
  return { done, total, paused: procState === 'paused' };
}

/**
 * Launch clangd-indexer as a DETACHED process writing stdout→tmp idx and
 * stderr→log, wrapped by a shell script that records the exit code.
 * Survives VS Code restarts; the extension adopts it via the state file.
 */
export function startEngineIndexBuild(
  engine: EngineInfo,
  indexerPath: string,
  indexerVersion: string | null,
  info: PlatformInfo,
  config: UConnectConfig,
  projectDir?: string | null,
  opts?: { autoRestart?: boolean },
): EngineIndexBuildState {
  const p = engineIndexPaths(engine);
  const prev = readEngineIndexBuild(engine);
  const { headerCount } = prepareEngineIndexDb(engine, info, projectDir ?? null, config.clangdStandard || 'c++20');

  fs.mkdirSync(path.dirname(p.idxPath), { recursive: true });
  // Remove orphaned temp indexes from previous (possibly crashed) builds.
  try {
    for (const f of fs.readdirSync(path.dirname(p.idxPath))) {
      if (f.startsWith(`${path.basename(p.idxPath)}.tmp`)) {
        fs.rmSync(path.join(path.dirname(p.idxPath), f), { force: true });
      }
    }
  } catch { /* ignore */ }
  fs.rmSync(p.tmpIdxPath, { force: true });
  fs.rmSync(exitCodePath(p.workDir), { force: true });

  // Auto mode: all cores capped at 8, but also capped by RAM — each worker
  // is a full clang instance needing ~3-4 GB on UE headers. On a 16 GB
  // machine 4 workers + VS Code can OOM; ~4 GB per worker keeps headroom.
  const threads = config.engineIndexThreads > 0
    ? config.engineIndexThreads
    : Math.max(1, Math.min(8, os.cpus().length, Math.floor(os.totalmem() / (4 * 1024 ** 3))));

  const args = [
    '--executor=all-TUs',
    `--execute-concurrency=${threads}`,
    p.dbPath,
  ];

  const state: EngineIndexBuildState = {
    pid: 0,
    idxPath: p.idxPath,
    tmpIdxPath: p.tmpIdxPath,
    logPath: logPath(p.workDir),
    exitCodePath: exitCodePath(p.workDir),
    headerCount,
    threads,
    indexerVersion,
    startedAt: Date.now(),
    restarts: opts?.autoRestart ? (prev?.restarts ?? 0) + 1 : 0,
  };

  if (info.isLinux || info.isMac) {
    // POSIX: wrapper script records the exit code, process group killable.
    const nicePrefix = info.isLinux ? `nice -n 10 ${shQuote(indexerPath)}` : shQuote(indexerPath);
    const script = [
      '#!/bin/sh',
      `${nicePrefix} ${args.map(shQuote).join(' ')} > ${shQuote(p.tmpIdxPath)} 2> ${shQuote(state.logPath)}`,
      `echo $? > ${shQuote(state.exitCodePath)}`,
      '',
    ].join('\n');
    const scriptPath = runnerScriptPath(p.workDir);
    fs.writeFileSync(scriptPath, script, { mode: 0o755 });
    const proc = spawn('sh', [scriptPath], { detached: true, stdio: 'ignore' });
    proc.unref();
    state.pid = proc.pid!;
  } else {
    // Windows: detached indexer, stdout/stderr to files; exit code tracked
    // via a cmd wrapper.
    const out = fs.openSync(p.tmpIdxPath, 'a');
    const err = fs.openSync(state.logPath, 'a');
    const batPath = path.join(p.workDir, 'run_indexer.cmd');
    const bat = [
      '@echo off',
      `"${indexerPath}" ${args.map((a) => `"${a}"`).join(' ')} >> "${p.tmpIdxPath}" 2>> "${state.logPath}"`,
      `echo %ERRORLEVEL% > "${state.exitCodePath}"`,
      '',
    ].join('\r\n');
    fs.writeFileSync(batPath, bat);
    const proc = spawn('cmd', ['/c', batPath], { detached: true, stdio: ['ignore', out, err] });
    fs.closeSync(out);
    fs.closeSync(err);
    proc.unref();
    state.pid = proc.pid!;
  }

  writeEngineIndexBuild(engine, state);
  log.info(`Engine index build started (pid ${state.pid}): ${headerCount} TUs, ${threads} threads -> ${p.idxPath}`);
  return state;
}

export type EngineIndexFinalizeResult = 'none' | 'running' | 'done' | 'failed' | 'interrupted';

/**
 * Check a finished detached build: on exit-code 0, atomically rename the
 * tmp idx into place and write the meta sidecar; otherwise clean up.
 * Returns 'running' while the pid is alive, and 'interrupted' when the
 * wrapper was killed externally (reboot, power loss, group kill) — the
 * exit-code file was never written. State and tmp are left in place so
 * the caller can auto-restart or discard.
 */
export function finalizeEngineIndexBuild(engine: EngineInfo): EngineIndexFinalizeResult {
  const st = readEngineIndexBuild(engine);
  if (!st) return 'none';
  if (engineIndexProcState(st.pid) !== 'dead') return 'running';

  // No exit-code file means the wrapper script itself was killed before
  // it could record the indexer's status — an external interruption.
  if (!fs.existsSync(st.exitCodePath)) return 'interrupted';

  let code = -1;
  try {
    code = parseInt(fs.readFileSync(st.exitCodePath, 'utf8').trim(), 10);
  } catch { /* unreadable */ }

  const tmpSize = (() => { try { return fs.statSync(st.tmpIdxPath).size; } catch { return 0; } })();

  clearEngineIndexBuild(engine);
  if (code === 0 && tmpSize > 0) {
    try {
      fs.renameSync(st.tmpIdxPath, st.idxPath);
    } catch (e) {
      log.warn('Failed to rename engine index into place', e);
      fs.rmSync(st.tmpIdxPath, { force: true });
      return 'failed';
    }
    const sizeBytes = fs.statSync(st.idxPath).size;
    const meta: EngineIndexMeta = {
      engineRoot: engine.rootPath,
      engineVersion: engine.version,
      builtAt: Date.now(),
      indexerVersion: st.indexerVersion,
      headerCount: st.headerCount,
      sizeBytes,
    };
    fs.writeFileSync(engineIndexPaths(engine).metaPath, JSON.stringify(meta, null, 2));
    log.info(`Engine index built: ${st.idxPath} (${(sizeBytes / 1024 / 1024).toFixed(0)} MB, ${st.headerCount} TUs)`);
    return 'done';
  }

  fs.rmSync(st.tmpIdxPath, { force: true });
  log.warn(`Engine index build failed (exit code ${code}, tmp size ${tmpSize}) — see ${st.logPath}`);
  return 'failed';
}

/** Give up on an interrupted build: clear state and remove the tmp idx. */
export function discardEngineIndexBuild(engine: EngineInfo): void {
  const st = readEngineIndexBuild(engine);
  clearEngineIndexBuild(engine);
  if (st) {
    try { fs.rmSync(st.tmpIdxPath, { force: true }); } catch { /* ignore */ }
  }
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
