/**
 * Types + constants for the resumable engine-index build (schema v2).
 *
 * The build is orchestrated as ~200-TU chunks: a detached Node driver
 * (driver.js, run via ELECTRON_RUN_AS_NODE) runs clangd-indexer once per
 * chunk, marks each finished chunk with an atomic .done file, then runs
 * `clangd-indexer --merge-chunks` to produce the final .idx. Every unit of
 * committed work is a chunk on disk, so pause/VS Code restart/PC reboot
 * all resume from the last committed chunk.
 */

export type EngineIndexBuildStatus =
  | 'running'    // driver alive, chunks in progress
  | 'pausing'    // desiredState=paused persisted; SIGSTOP sent, confirming
  | 'paused'     // user-paused; progress checkpointed, no active worker required
  | 'stopped'    // user-stopped; chunks retained, resumable via Resume/Build
  | 'failed'     // driver exited non-zero; chunks retained up to the failure
  | 'interrupted'// worker died with desiredState=running; awaiting auto-resume
  | 'ready';     // merged .idx published

export type EngineIndexDesiredState = 'running' | 'paused';

export interface EngineIndexPathsV2 {
  /** Working dir inside the engine install: <engine>/.vscode/uconnect/indexer */
  workDir: string;
  dbPath: string;
  rspPath: string;
  /** Per-chunk compile DBs + .idx outputs + .done markers. */
  chunkDir: string;
  planPath: string;
  fingerprintPath: string;
  driverPath: string;
  exitCodePath: string;
  progressPath: string;
  mergeDonePath: string;
  logPath: string;
  /** Final static index file clangd loads via --index-file. */
  idxPath: string;
  /** Merge output; renamed to idxPath only after validation. */
  tmpIdxPath: string;
  metaPath: string;
  statePath: string;
}

export interface EngineIndexBuildStateV2 {
  schemaVersion: 2;
  engineRoot: string;
  engineVersion: string;
  /** sha256 of the compile DB + response file contents. */
  fingerprint: string;
  status: EngineIndexBuildStatus;
  /** What the user wants — survives restarts independently of `status`. */
  desiredState: EngineIndexDesiredState;
  phase: 'chunks' | 'merge';
  /** Driver (node) pid — process-group leader on POSIX. */
  pid: number;
  /** /proc/<pid>/stat field 22 — guards against PID reuse. */
  procStartTicks: string | null;
  /** /proc/sys/kernel/random/boot_id — guards against PID reuse across boots. */
  bootId: string | null;
  indexerPath: string;
  indexerVersion: string | null;
  threads: number;
  headerCount: number;
  totalChunks: number;
  /** Cached counts — authoritative source is progress.json/.done files. */
  doneChunks: number;
  doneHeaders: number;
  /** Driver (re)launches after external interruption. */
  restarts: number;
  startedAt: number;
  updatedAt: number;
  pausedAt: number | null;
  error: string | null;
  paths: EngineIndexPathsV2;
}

/** Progress snapshot the driver writes each chunk (progress.json). */
export interface EngineIndexDriverProgress {
  phase: 'chunks' | 'merge';
  doneChunks: number;
  totalChunks: number;
  doneHeaders: number;
  totalHeaders: number;
  current: string | null;
  /** In-chunk progress parsed from the indexer's [done/total] stderr. */
  currentDone?: number;
  currentTotal?: number;
  currentHeaders?: number;
  updatedAt: number;
}

export type EngineIndexControlResult =
  | { ok: true; state: EngineIndexBuildStateV2; message: string }
  | { ok: false; code: string; message: string };
