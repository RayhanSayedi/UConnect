import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { EngineInfo, ProjectInfo, BuildTargetInfo, EnvSnapshot } from '../core/types';
import { UConnectConfig } from '../core/config';
import { PlatformInfo } from '../platform/paths';
import { resolveUbtLauncher } from './engine';
import { stripAnsi } from '../core/ansi';
import { Logger } from '../core/logger';
import {
  analyzeHeader,
  findGeneratedHeaders,
  StalenessVerdict,
} from './uht';

const log = new Logger('uht');

/** Delay before auto-retrying a failed UHT run. */
const UHT_RETRY_DELAY_MS = 15_000;
/** Max consecutive auto-retries for the same drift before giving up. */
const UHT_MAX_AUTO_RETRIES = 5;

export interface UhtRunResult {
  success: boolean;
  exitCode: number | null;
  durationMs: number;
  /** UBT target names that were regenerated. */
  targets: string[];
}

export interface UhtRunOptions {
  engine: EngineInfo;
  project: ProjectInfo;
  /** UBT target names to run UHT for (e.g. ['UConnectProbeEditor']). */
  targetNames: string[];
  config: UConnectConfig;
  platform: PlatformInfo;
  /** Sink for raw UBT output (e.g. -> "UConnect Build" channel). */
  output?: (text: string) => void;
  timeoutMs?: number;
}

function platformDirName(platform: PlatformInfo): string {
  return platform.isWindows ? 'Windows' : platform.isMac ? 'Mac' : 'Linux';
}

function platformTargetName(platform: PlatformInfo): string {
  return platform.isWindows ? 'Win64' : platform.isMac ? 'Mac' : 'Linux';
}

/**
 * Run UnrealHeaderTool via the engine's UBT launcher:
 *   Build.sh -Mode=UnrealHeaderTool "-Target=<name> <Platform> <Config> -Project=<uproject>" -NoMutex
 * Regenerates .generated.h/.gen.cpp in seconds — no C++ compilation.
 * Runs once per target name, sequentially.
 */
export async function runUnrealHeaderTool(opts: UhtRunOptions): Promise<UhtRunResult> {
  const launcher = resolveUbtLauncher(opts.engine.rootPath, opts.platform);
  if (!launcher) {
    throw new Error(`UBT launcher not found for engine ${opts.engine.version} at ${opts.engine.rootPath}`);
  }
  const plat = platformTargetName(opts.platform);
  const config = opts.config.buildConfiguration;
  const started = Date.now();
  const result: UhtRunResult = { success: true, exitCode: 0, durationMs: 0, targets: [] };

  for (const targetName of opts.targetNames) {
    const targetArg = `-Target=${targetName} ${plat} ${config} -Project=${opts.project.uprojectPath}`;
    const args = ['-Mode=UnrealHeaderTool', targetArg, '-NoMutex'];
    log.info(`Running UHT for ${targetName}: bash ${launcher} ${args.join(' ')}`);
    opts.output?.(`\n=== UConnect UHT: ${targetName} | ${plat} ${config} ===\n$ bash ${launcher} ${args.join(' ')}\n`);

    const res = await runOnce(launcher, args, opts.output, opts.timeoutMs ?? 600_000);
    if (res.exitCode !== 0) {
      result.success = false;
      result.exitCode = res.exitCode;
      break;
    }
    result.targets.push(targetName);
  }
  result.durationMs = Date.now() - started;
  opts.output?.(`=== UHT ${result.success ? 'succeeded' : 'failed'} in ${(result.durationMs / 1000).toFixed(1)}s ===\n`);
  return result;
}

function runOnce(
  launcher: string,
  args: string[],
  output: ((text: string) => void) | undefined,
  timeoutMs: number,
): Promise<{ exitCode: number | null; durationMs: number }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const proc = spawn('bash', [launcher, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill('SIGTERM'); } catch { /* ignore */ }
      setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }, 5000);
    }, timeoutMs);
    const forward = (data: Buffer) => {
      output?.(stripAnsi(data.toString('utf8')));
    };
    proc.stdout?.on('data', forward);
    proc.stderr?.on('data', forward);
    proc.on('error', (err) => {
      clearTimeout(timer);
      output?.(`UHT spawn error: ${err.message}\n`);
      resolve({ exitCode: null, durationMs: Date.now() - started });
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: timedOut ? -1 : code, durationMs: Date.now() - started });
    });
  });
}

// ── UhtService: staleness tracking + auto UHT orchestration ──────────────

export interface UhtHeaderStatus {
  path: string;
  verdict: StalenessVerdict;
  staleCount: number;
  /** Sorted expected FID keys that are missing — part of the run signature. */
  staleKeys: string[];
  /** UFUNCTION names missing their exec thunk — part of the run signature. */
  missingFns: string[];
}

export interface UhtServiceStatus {
  /** Number of tracked headers currently stale or missing generated code. */
  staleCount: number;
  /** Number of tracked headers analyzed. */
  trackedCount: number;
  uhtRunning: boolean;
  lastRunAt: number | null;
  lastRunOk: boolean | null;
  /** Milliseconds UHT has been running (0 when idle). */
  uhtElapsedMs: number;
  /** Estimated ms until UHT finishes (from last run's duration; null if unknown). */
  uhtEtaMs: number | null;
  /** ms until the next debounced analyze fires (which may trigger UHT). */
  nextAnalyzeInMs: number | null;
  /** ms until the idle-gated clangd restart fires (null when none pending). */
  restartInMs: number | null;
}export interface UhtError {
  filePath: string;
  line: number;
  column: number;
  message: string;
}

/** Parse `path/File.h(50): Error: msg` / `(50,5):` lines from UHT output. */
export function parseUhtErrors(output: string): UhtError[] {
  const errors: UhtError[] = [];
  const re = /^(.+)\((\d+)(?:,(\d+))?\):\s*Error:\s*(.+)$/;
  for (const line of output.split('\n')) {
    const m = re.exec(line.trim());
    if (!m) continue;
    errors.push({
      filePath: m[1]!.trim(),
      line: parseInt(m[2]!, 10),
      column: m[3] ? parseInt(m[3], 10) : 1,
      message: m[4]!.trim(),
    });
  }
  return errors;
}

export interface UhtServiceDeps {
  getSnapshot: () => EnvSnapshot | null;
  getConfig: () => UConnectConfig;
  /** True while a full UBT build is running (UHT must not race it). */
  isUbtBuilding: () => boolean;
  /** Milliseconds since the user last edited any document (for idle gate). */
  idleMs: () => number;
  /** Restart clangd (called once idle after a successful UHT run). */
  restartClangd: () => Promise<void>;
  /**
   * Notify clangd that files changed on disk (workspace/didChangeWatchedFiles).
   * Preferred over restartClangd: UClangd invalidates only TUs whose preamble
   * includes the changed files. When absent, falls back to idle-gated restart.
   */
  notifyClangdFilesChanged?: (paths: string[]) => void;
  /** Raw UBT output sink -> "UConnect Build" channel. */
  buildOutput: (text: string) => void;
  /** Lifecycle line sink -> "UConnect clangd" channel. */
  logLine: (text: string) => void;
  /** UHT parse errors for editor diagnostics ([] on success). */
  reportUhtErrors?: (errors: UhtError[]) => void;
  /**
   * Save dirty editor buffers before UHT runs — UHT reads headers from
   * disk, so unsaved CodeLens/manual fixes would be invisible to it.
   */
  saveDirtyDocs?: () => Promise<void>;
  /** Called whenever tracked status changes (refresh UI). */
  onChange: () => void;
  platform: PlatformInfo;
  /**
   * Optional text resolver — lets the host prefer dirty editor buffers over
   * disk so analysis reflects what clangd actually parses. Falls back to fs.
   */
  readText?: (filePath: string) => string | null;
}

const ANALYZE_DEBOUNCE_MS = 750;

/**
 * Tracks project-header staleness and runs UHT-only regeneration when
 * reflection thunk line numbers drift. Orchestrates:
 *   edit -> debounced analyze -> stale? -> UHT (single-flight, coalesced)
 *   -> idle-gated clangd restart -> re-analyze.
 */
export class UhtService {
  private readonly deps: UhtServiceDeps;
  private readonly statuses = new Map<string, UhtHeaderStatus>();
  private readonly analyzeTimers = new Map<string, NodeJS.Timeout>();
  private readonly analyzeScheduledAt = new Map<string, number>();
  private readonly tracked = new Set<string>();
  private uhtRunning = false;
  private uhtStartedAt: number | null = null;
  private rerunRequested = false;
  private lastRunAt: number | null = null;
  private lastRunOk: boolean | null = null;
  private lastRunDurationMs: number | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private restartPending = false;
  private warnedNoTargets = false;
  /** Signature of the stale set the last auto-UHT run targeted — prevents
   *  infinite UHT respawns when regeneration can't fix the drift. */
  private lastAutoSig: string | null = null;
  /** Retry state for failed UHT runs — a failed run must not block forever. */
  private uhtRetryTimer: NodeJS.Timeout | null = null;
  private nextUhtAttemptAt = 0;
  private uhtFailCount = 0;
  private failSig: string | null = null;
  private blockedSig: string | null = null;

  constructor(deps: UhtServiceDeps) {
    this.deps = deps;
  }

  /** Debounced entry point for document change/save events. */
  onHeaderChanged(headerPath: string): void {
    this.tracked.add(headerPath);
    const existing = this.analyzeTimers.get(headerPath);
    if (existing) clearTimeout(existing);
    this.analyzeScheduledAt.set(headerPath, Date.now());
    this.analyzeTimers.set(headerPath, setTimeout(() => {
      this.analyzeTimers.delete(headerPath);
      this.analyzeScheduledAt.delete(headerPath);
      this.analyze(headerPath);
    }, ANALYZE_DEBOUNCE_MS));
  }

  /** Analyze a header now (bypasses debounce). Reads text from disk. */
  analyze(headerPath: string): void {
    this.tracked.add(headerPath);
    const snap = this.deps.getSnapshot();
    const project = snap?.project;
    if (!project) return;
    const platformDir = platformDirName(this.deps.platform);
    const headerText = this.deps.readText?.(headerPath) ?? readHeaderText(headerPath);
    if (headerText === null) {
      this.statuses.delete(headerPath);
      this.deps.onChange();
      return;
    }
    const candidates = findGeneratedHeaders(headerPath, project.projectDir, platformDir);
    const result = analyzeHeader(headerText, candidates);
    const prev = this.statuses.get(headerPath);
    const status: UhtHeaderStatus = {
      path: headerPath,
      verdict: result.verdict,
      staleCount: result.staleSites.length,
      staleKeys: result.staleSites.map((s) => s.expectedKey).sort(),
      missingFns: [...result.missingFunctions].sort(),
    };
    this.statuses.set(headerPath, status);
    if (prev?.verdict !== status.verdict || prev?.staleCount !== status.staleCount) {
      log.debug(`${path.basename(headerPath)}: ${status.verdict} (${status.staleCount} stale sites)`);
      this.deps.onChange();
    }
    this.maybeRunUht();
  }

  /** Re-analyze all tracked headers (e.g. after a build or clangd restart). */
  reanalyzeAll(): void {
    for (const p of [...this.tracked]) this.analyze(p);
  }

  status(): UhtServiceStatus {
    let staleCount = 0;
    for (const s of this.statuses.values()) {
      if (s.verdict === 'stale' || s.verdict === 'missing') staleCount++;
    }
    // Earliest pending debounced analyze — the soonest a UHT run could start.
    let nextAnalyzeInMs: number | null = null;
    const now = Date.now();
    for (const at of this.analyzeScheduledAt.values()) {
      const inMs = Math.max(0, at + ANALYZE_DEBOUNCE_MS - now);
      if (nextAnalyzeInMs === null || inMs < nextAnalyzeInMs) nextAnalyzeInMs = inMs;
    }
    // Idle-gated restart ETA: fires once the user has been idle for the delay.
    let restartInMs: number | null = null;
    if (this.restartPending) {
      const delay = this.deps.getConfig().uhtRestartDelayMs;
      restartInMs = Math.max(0, delay - this.deps.idleMs());
    }
    return {
      staleCount,
      trackedCount: this.tracked.size,
      uhtRunning: this.uhtRunning,
      lastRunAt: this.lastRunAt,
      lastRunOk: this.lastRunOk,
      uhtElapsedMs: this.uhtStartedAt === null ? 0 : now - this.uhtStartedAt,
      uhtEtaMs: this.uhtStartedAt !== null && this.lastRunDurationMs !== null
        ? Math.max(0, this.lastRunDurationMs - (now - this.uhtStartedAt))
        : null,
      nextAnalyzeInMs,
      restartInMs,
    };
  }

  private staleHeaders(): UhtHeaderStatus[] {
    return [...this.statuses.values()].filter((s) => s.verdict === 'stale' || s.verdict === 'missing');
  }

  /** UBT targets that need a UHT run, resolved against snapshot targets. */
  private neededTargets(): BuildTargetInfo[] {
    const snap = this.deps.getSnapshot();
    if (!snap?.project) return [];
    const platformDir = platformDirName(this.deps.platform);
    // Intermediate/Build/<plat>/<DIR>/Inc/... uses UBT *platform* target
    // monikers (UnrealEditor/UnrealGame/UnrealServer), NOT project target
    // names (UConnectProbeEditor). Map dir -> target kind.
    const DIR_TO_KIND: Record<string, BuildTargetInfo['kind']> = {
      UnrealEditor: 'editor',
      UnrealGame: 'game',
      UnrealServer: 'server',
    };
    const needed = new Set<string>();
    const editorFallback = () => {
      const editor = snap.buildTargets.find((t) => t.kind === 'editor') ?? snap.buildTargets[0];
      if (editor) needed.add(editor.name);
    };
    const addForDir = (dirName: string | null) => {
      if (!dirName) return;
      const kind = DIR_TO_KIND[dirName];
      if (kind) {
        for (const t of snap.buildTargets.filter((t) => t.kind === kind)) needed.add(t.name);
        return;
      }
      // Non-standard dir name — try exact target-name match.
      if (snap.buildTargets.some((t) => t.name === dirName)) needed.add(dirName);
    };
    for (const s of this.staleHeaders()) {
      const candidates = findGeneratedHeaders(s.path, snap.project.projectDir, platformDir);
      if (candidates.length === 0) {
        // 'missing' — no generated.h anywhere; UHT for the editor target is
        // the best guess (covers the common single-module case).
        editorFallback();
        continue;
      }
      for (const cand of candidates) addForDir(cand.targetName);
    }
    return snap.buildTargets.filter((t) => needed.has(t.name));
  }

  /** Signature of the current stale/missing set — changes when line numbers move. */
  private staleSignature(): string {
    return this.staleHeaders()
      .map((s) => `${s.path}:${s.verdict}:${s.staleKeys.join(',')}:${s.missingFns.join(',')}`)
      .sort()
      .join('|');
  }

  /** Kick a UHT run if anything is stale and preconditions hold. */
  maybeRunUht(): void {
    const config = this.deps.getConfig();
    if (!config.autoRefreshGeneratedHeaders) return;
    if (this.staleHeaders().length === 0) {
      this.lastAutoSig = null;
      this.resetRetryState();
      // Everything fresh — any squiggled UHT errors are resolved (UHT may
      // have run via build/manual regen), so clear them.
      this.deps.reportUhtErrors?.([]);
      return;
    }
    const sig = this.staleSignature();
    if (sig === this.blockedSig || sig === this.lastAutoSig) return;
    if (Date.now() < this.nextUhtAttemptAt) return; // failure cooldown
    if (sig !== this.failSig) {
      // New drift — fresh retry budget.
      this.uhtFailCount = 0;
      this.failSig = sig;
      this.blockedSig = null;
    }
    if (this.uhtRunning) {
      // Only queue a rerun when the drift actually changed — a clangd
      // restart mid-UHT re-analyzes the same stale set the running UHT
      // already targets, which would otherwise chain a wasted 2nd run.
      if (this.staleSignature() !== this.lastAutoSig) this.rerunRequested = true;
      return;
    }
    if (this.deps.isUbtBuilding()) {
      // A full build regenerates everything anyway; re-analyze afterwards.
      return;
    }
    this.lastAutoSig = sig;
    void this.runUht();
  }

  /**
   * Run UHT for every target that has stale generated headers.
   * Single-flight: concurrent requests coalesce into one rerun.
   */
  async runUht(): Promise<UhtRunResult | null> {
    if (this.uhtRunning) {
      this.rerunRequested = true;
      return null;
    }
    const snap = this.deps.getSnapshot();
    if (!snap?.project || !snap.engine) return null;
    const targets = this.neededTargets();
    if (targets.length === 0) {
      if (!this.warnedNoTargets) {
        this.warnedNoTargets = true;
        this.deps.logLine('UConnect: stale generated headers detected but no matching build targets — run a build instead.');
      }
      return null;
    }
    this.uhtRunning = true;
    this.uhtStartedAt = Date.now();
    this.deps.onChange();
    this.deps.logLine(`UConnect: refreshing generated headers via UHT (${targets.map((t) => t.name).join(', ')})…`);
    const config = this.deps.getConfig();
    await this.deps.saveDirtyDocs?.();
    let uhtOutput = '';
    try {
      const result = await runUnrealHeaderTool({
        engine: snap.engine,
        project: snap.project,
        targetNames: targets.map((t) => t.name),
        config,
        platform: this.deps.platform,
        output: (t) => {
          uhtOutput += t;
          this.deps.buildOutput(t);
        },
        timeoutMs: config.uhtTimeoutMs,
      });
      this.lastRunAt = Date.now();
      this.lastRunOk = result.success;
      this.lastRunDurationMs = result.durationMs;
      if (result.success) {
        this.resetRetryState();
        this.deps.reportUhtErrors?.([]);
        this.refreshClangdAfterUht(this.uhtStartedAt ?? Date.now());
      } else {
        this.deps.reportUhtErrors?.(parseUhtErrors(uhtOutput));
        this.noteUhtFailure(`UHT failed (exit ${result.exitCode})`);
      }
      return result;
    } catch (e) {
      this.lastRunAt = Date.now();
      this.lastRunOk = false;
      this.noteUhtFailure(`UHT failed to start — ${e instanceof Error ? e.message : e}`);
      return null;
    } finally {
      this.uhtRunning = false;
      this.uhtStartedAt = null;
      this.deps.onChange();
      // Re-analyze so statuses reflect regenerated files, then honor any
      // coalesced rerun request.
      this.reanalyzeAll();
      if (this.rerunRequested) {
        this.rerunRequested = false;
        this.maybeRunUht();
      }
    }
  }

  /** Clear retry/cooldown state (success, fresh headers, dispose). */
  private resetRetryState(): void {
    this.nextUhtAttemptAt = 0;
    this.uhtFailCount = 0;
    this.failSig = null;
    this.blockedSig = null;
    if (this.uhtRetryTimer) {
      clearTimeout(this.uhtRetryTimer);
      this.uhtRetryTimer = null;
    }
  }

  /**
   * A UHT run failed. Release lastAutoSig so the drift can be retried —
   * with a cooldown plus bounded auto-retries so a persistent failure
   * (e.g. a header parse error) doesn't loop forever.
   */
  private noteUhtFailure(reason: string): void {
    this.lastAutoSig = null;
    this.nextUhtAttemptAt = Date.now() + UHT_RETRY_DELAY_MS;
    this.uhtFailCount++;
    const sig = this.staleSignature();
    if (this.uhtFailCount >= UHT_MAX_AUTO_RETRIES) {
      this.blockedSig = sig;
      this.deps.logLine(`UConnect: ${reason} — auto-retry paused after ${UHT_MAX_AUTO_RETRIES} attempts; fix the error or edit the header to retry.`);
      return;
    }
    this.deps.logLine(`UConnect: ${reason} — auto-retry in ${UHT_RETRY_DELAY_MS / 1000}s (attempt ${this.uhtFailCount + 1}/${UHT_MAX_AUTO_RETRIES}). See "UConnect Build" output.`);
    this.uhtRetryTimer = setTimeout(() => {
      this.uhtRetryTimer = null;
      this.maybeRunUht();
    }, UHT_RETRY_DELAY_MS);
    this.uhtRetryTimer.unref?.();
  }

  /** Manual trigger (command palette / tree item): force a UHT run now. */
  async runNow(): Promise<{ ran: boolean; detail: string }> {
    const snap = this.deps.getSnapshot();
    if (!snap?.project || !snap.engine) {
      return { ran: false, detail: 'no project or engine resolved' };
    }
    if (this.deps.isUbtBuilding()) {
      return { ran: false, detail: 'a UBT build is already running' };
    }
    this.reanalyzeAll();
    if (this.staleHeaders().length === 0) {
      // Everything fresh — still honor the explicit request with the editor target.
      const editor = snap.buildTargets.find((t) => t.kind === 'editor') ?? snap.buildTargets[0];
      if (!editor) return { ran: false, detail: 'no build targets discovered' };
      const config = this.deps.getConfig();
      await this.deps.saveDirtyDocs?.();
      let uhtOutput = '';
      try {
        const uhtStart = Date.now();
        const result = await runUnrealHeaderTool({
          engine: snap.engine,
          project: snap.project,
          targetNames: [editor.name],
          config,
          platform: this.deps.platform,
          output: (t) => {
            uhtOutput += t;
            this.deps.buildOutput(t);
          },
          timeoutMs: config.uhtTimeoutMs,
        });
        this.lastRunAt = Date.now();
        this.lastRunOk = result.success;
        this.lastRunDurationMs = result.durationMs;
        this.deps.reportUhtErrors?.(result.success ? [] : parseUhtErrors(uhtOutput));
        if (result.success) {
          this.refreshClangdAfterUht(uhtStart);
        }
        this.reanalyzeAll();
        return { ran: result.success, detail: result.success ? `UHT ran for ${editor.name}` : `UHT failed (exit ${result.exitCode})` };
      } catch (e) {
        return { ran: false, detail: `UHT failed to start: ${e instanceof Error ? e.message : e}` };
      }
    }
    const result = await this.runUht();
    return {
      ran: !!result?.success,
      detail: result ? `UHT ${result.success ? 'succeeded' : 'failed'} (${result.targets.join(', ')})` : 'UHT did not run',
    };
  }

  /**
   * After a successful UHT run: tell clangd which .generated.h files changed
   * so it reparses only affected TUs (didChangeWatchedFiles). Falls back to
   * the idle-gated full restart when the host can't send file events.
   */
  private refreshClangdAfterUht(sinceMs: number): void {
    const snap = this.deps.getSnapshot();
    const notify = this.deps.notifyClangdFilesChanged;
    if (snap?.project && notify) {
      const changed = collectRegeneratedHeaders(snap.project.projectDir, sinceMs - 2000);
      if (changed.length > 0) {
        notify(changed);
        this.deps.logLine(`UConnect: UHT finished — notified clangd of ${changed.length} regenerated header(s).`);
      } else {
        this.deps.logLine('UConnect: UHT finished — no generated headers changed.');
      }
      return;
    }
    this.deps.logLine('UConnect: UHT finished — will restart clangd once you are idle.');
    this.restartPending = true;
    this.scheduleClangdRestart();
  }

  /**
   * Idle-gated clangd restart: after UHT regenerates .generated.h files,
   * clangd's preamble caches are stale. Restart once the user has been idle
   * for uconnect.uhtRestartDelayMs so we never bounce clangd mid-keystroke.
   */
  private scheduleClangdRestart(): void {
    if (this.restartTimer) return; // already scheduled
    const delay = this.deps.getConfig().uhtRestartDelayMs;
    const wait = Math.max(0, delay - this.deps.idleMs());
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.restartPending) return;
      const remaining = delay - this.deps.idleMs();
      if (remaining > 0) {
        // Still typing — check again once the remaining idle time elapses.
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          if (this.restartPending) void this.finishClangdRestart();
        }, remaining + 100);
        return;
      }
      void this.finishClangdRestart();
    }, wait + 50);
  }

  private async finishClangdRestart(): Promise<void> {
    if (!this.restartPending) return;
    this.restartPending = false;
    const snap = this.deps.getSnapshot();
    if (!snap?.clangd) return;
    this.deps.logLine('UConnect: restarting clangd to pick up regenerated headers…');
    try {
      await this.deps.restartClangd();
      this.reanalyzeAll();
    } catch (e) {
      this.deps.logLine(`UConnect: clangd restart after UHT failed — ${e instanceof Error ? e.message : e}`);
    }
  }

  dispose(): void {
    for (const t of this.analyzeTimers.values()) clearTimeout(t);
    this.analyzeTimers.clear();
    this.analyzeScheduledAt.clear();
    if (this.restartTimer) clearTimeout(this.restartTimer);
    if (this.uhtRetryTimer) clearTimeout(this.uhtRetryTimer);
  }
}

/**
 * Collect *.generated.h files under <projectDir>/Intermediate modified at or
 * after sinceMs — i.e. the headers UHT just regenerated. Bounded walk; the
 * project Intermediate tree is modest compared to the engine's.
 */
function collectRegeneratedHeaders(projectDir: string, sinceMs: number): string[] {
  const root = path.join(projectDir, 'Intermediate');
  const out: string[] = [];
  const MAX_ENTRIES = 50_000;
  let visited = 0;
  const walk = (dir: string): void => {
    if (visited >= MAX_ENTRIES || out.length >= 5000) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (++visited >= MAX_ENTRIES || out.length >= 5000) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(p);
      } else if (e.isFile() && e.name.endsWith('.generated.h')) {
        try {
          if (fs.statSync(p).mtimeMs >= sinceMs) out.push(p);
        } catch { /* ignore */ }
      }
    }
  };
  walk(root);
  return out;
}

function readHeaderText(file: string): string | null {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}
