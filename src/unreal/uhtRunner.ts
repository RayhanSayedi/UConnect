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
import {
  buildOverlayEntries,
  readTextFile,
  uhtOverlayYamlPath,
  writeOverlayFiles,
} from './uhtOverlay';
import * as crypto from 'crypto';

const log = new Logger('uht');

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
}

export interface UhtServiceStatus {
  /** Number of tracked headers currently stale or missing generated code. */
  staleCount: number;
  /** Number of tracked headers analyzed. */
  trackedCount: number;
  uhtRunning: boolean;
  lastRunAt: number | null;
  lastRunOk: boolean | null;
  /** True when the VFS thunk-bridge overlay currently covers stale headers. */
  overlayActive: boolean;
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
  /** Raw UBT output sink -> "UConnect Build" channel. */
  buildOutput: (text: string) => void;
  /** Lifecycle line sink -> "UConnect clangd" channel. */
  logLine: (text: string) => void;
  /** Called whenever tracked status changes (refresh UI). */
  onChange: () => void;
  platform: PlatformInfo;
  /**
   * Optional text resolver — lets the host prefer dirty editor buffers over
   * disk so analysis reflects what clangd actually parses. Falls back to fs.
   */
  readText?: (filePath: string) => string | null;
  /**
   * Notify clangd that files changed on disk (workspace/didChangeWatchedFiles)
   * so it reparses TUs whose .generated.h virtual content was updated.
   */
  nudgeClangd?: (paths: string[]) => void;
  /** Request a full environment refresh (e.g. first overlay creation so the
   *  -ivfsoverlay flag gets injected into the managed compile DB). */
  requestEnvRefresh?: () => void;
  /**
   * True when the header's open document still shows thunk-related clangd
   * diagnostics after an overlay nudge — used to escalate to a clangd
   * restart when didChangeWatchedFiles doesn't trigger a reparse.
   */
  hasThunkDiagnostics?: (headerPath: string) => boolean;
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
  private readonly tracked = new Set<string>();
  private uhtRunning = false;
  private rerunRequested = false;
  private lastRunAt: number | null = null;
  private lastRunOk: boolean | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private restartPending = false;
  private warnedNoTargets = false;
  /** Signature of the stale set the last auto-UHT run targeted — prevents
   *  infinite UHT respawns when regeneration can't fix the drift. */
  private lastAutoSig: string | null = null;
  /** Latest analyzed text per header — feeds the VFS overlay. */
  private readonly lastTexts = new Map<string, string>();
  private overlayActive = false;
  private overlayExisted = false;
  private lastOverlaySig: string | null = null;
  private overlayCheckTimer: NodeJS.Timeout | null = null;
  /** Real paths covered by the last overlay write — nudged when overlay empties. */
  private overlayPaths: string[] = [];
  /** Last clangd restart timestamp — cooldown for overlay-check escalation. */
  private lastRestartAt = 0;
  /** Minimum gap between overlay-escalation restarts. */
  private static readonly ESCALATION_COOLDOWN_MS = 10_000;

  constructor(deps: UhtServiceDeps) {
    this.deps = deps;
  }

  /** Debounced entry point for document change/save events. */
  onHeaderChanged(headerPath: string): void {
    this.tracked.add(headerPath);
    const existing = this.analyzeTimers.get(headerPath);
    if (existing) clearTimeout(existing);
    this.analyzeTimers.set(headerPath, setTimeout(() => {
      this.analyzeTimers.delete(headerPath);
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
      this.lastTexts.delete(headerPath);
      this.deps.onChange();
      this.rebuildOverlay();
      return;
    }
    this.lastTexts.set(headerPath, headerText);
    const candidates = findGeneratedHeaders(headerPath, project.projectDir, platformDir);
    const result = analyzeHeader(headerText, candidates);
    const prev = this.statuses.get(headerPath);
    const status: UhtHeaderStatus = {
      path: headerPath,
      verdict: result.verdict,
      staleCount: result.staleSites.length,
      staleKeys: result.staleSites.map((s) => s.expectedKey).sort(),
    };
    this.statuses.set(headerPath, status);
    if (prev?.verdict !== status.verdict || prev?.staleCount !== status.staleCount) {
      log.debug(`${path.basename(headerPath)}: ${status.verdict} (${status.staleCount} stale sites)`);
      this.deps.onChange();
    }
    this.rebuildOverlay();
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
    return {
      staleCount,
      trackedCount: this.tracked.size,
      uhtRunning: this.uhtRunning,
      lastRunAt: this.lastRunAt,
      lastRunOk: this.lastRunOk,
      overlayActive: this.overlayActive,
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
      .map((s) => `${s.path}:${s.verdict}:${s.staleKeys.join(',')}`)
      .sort()
      .join('|');
  }

  /** Kick a UHT run if anything is stale and preconditions hold. */
  maybeRunUht(): void {
    const config = this.deps.getConfig();
    if (!config.autoRefreshGeneratedHeaders) return;
    if (this.staleHeaders().length === 0) {
      this.lastAutoSig = null;
      return;
    }
    const sig = this.staleSignature();
    if (sig === this.lastAutoSig) return; // already ran UHT for exactly this drift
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
    this.deps.onChange();
    this.deps.logLine(`UConnect: refreshing generated headers via UHT (${targets.map((t) => t.name).join(', ')})…`);
    const config = this.deps.getConfig();
    let succeeded = false;
    try {
      const result = await runUnrealHeaderTool({
        engine: snap.engine,
        project: snap.project,
        targetNames: targets.map((t) => t.name),
        config,
        platform: this.deps.platform,
        output: this.deps.buildOutput,
        timeoutMs: config.uhtTimeoutMs,
      });
      this.lastRunAt = Date.now();
      this.lastRunOk = result.success;
      succeeded = result.success;
      if (!result.success) {
        this.deps.logLine(`UConnect: UHT failed (exit ${result.exitCode}) — see "UConnect Build" output.`);
      }
      return result;
    } catch (e) {
      this.lastRunAt = Date.now();
      this.lastRunOk = false;
      this.deps.logLine(`UConnect: UHT failed to start — ${e instanceof Error ? e.message : e}`);
      return null;
    } finally {
      this.uhtRunning = false;
      this.deps.onChange();
      // Re-analyze so statuses reflect regenerated files, then decide
      // whether clangd actually still needs a restart.
      this.reanalyzeAll();
      if (succeeded) {
        this.deps.logLine('UConnect: UHT finished.');
        this.maybeRestartAfterUht();
      }
      if (this.rerunRequested) {
        this.rerunRequested = false;
        this.maybeRunUht();
      }
    }
  }

  /**
   * After a successful UHT run, restart clangd only if it's actually still
   * showing thunk errors. When the VFS overlay is active and clangd already
   * parses clean (nudge worked or an escalation restart already happened),
   * the restart would be pure churn — skip it.
   */
  private maybeRestartAfterUht(): void {
    const overlayOn = this.deps.getConfig().generatedHeaderOverlay;
    if (overlayOn && this.staleHeaders().length === 0 && !this.thunkDiagnosticsPresent()) {
      log.debug('UHT done and clangd already clean — skipping restart');
      return;
    }
    this.restartPending = true;
    this.scheduleClangdRestart();
  }

  /** True when any analyzed header's open document still shows thunk errors. */
  private thunkDiagnosticsPresent(): boolean {
    if (!this.deps.hasThunkDiagnostics) return false;
    for (const p of this.statuses.keys()) {
      if (this.deps.hasThunkDiagnostics(p)) return true;
    }
    return false;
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
      try {
        const result = await runUnrealHeaderTool({
          engine: snap.engine,
          project: snap.project,
          targetNames: [editor.name],
          config,
          platform: this.deps.platform,
          output: this.deps.buildOutput,
          timeoutMs: config.uhtTimeoutMs,
        });
        this.lastRunAt = Date.now();
        this.lastRunOk = result.success;
        if (result.success) {
          this.restartPending = true;
          this.scheduleClangdRestart();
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
    this.lastRestartAt = Date.now();
    this.deps.logLine('UConnect: restarting clangd to pick up regenerated headers…');
    try {
      await this.deps.restartClangd();
      this.reanalyzeAll();
    } catch (e) {
      this.deps.logLine(`UConnect: clangd restart after UHT failed — ${e instanceof Error ? e.message : e}`);
    }
  }

  /**
   * Rebuild the clangd VFS overlay (Phase 2 thunk bridge) from currently
   * stale headers. Only 'stale' verdicts qualify — 'missing' has no
   * generated.h to alias and 'unverifiable' can't be matched safely.
   * Signature-guarded so identical inputs don't rewrite files.
   */
  private rebuildOverlay(): void {
    const config = this.deps.getConfig();
    const snap = this.deps.getSnapshot();
    const projectDir = snap?.project?.projectDir ?? null;
    if (!projectDir) return;
    const enabled = config.generatedHeaderOverlay;

    // Collect stale headers with their latest texts.
    const texts = new Map<string, string>();
    if (enabled) {
      for (const s of this.statuses.values()) {
        if (s.verdict !== 'stale') continue;
        const text = this.lastTexts.get(s.path);
        if (text !== undefined) texts.set(s.path, text);
      }
    }

    const platformDir = platformDirName(this.deps.platform);
    const { entries, skipped } = buildOverlayEntries(
      projectDir,
      texts,
      (headerPath) => {
        const c = findGeneratedHeaders(headerPath, projectDir, platformDir);
        return c.map((m) => ({ path: m.path, fileId: m.fileId }));
      },
      (p) => readTextFile(p),
    );

    // Signature: content hash of all virtual copies + covered paths.
    const sig = crypto.createHash('sha1')
      .update(entries.map((e) => `${e.realPath}\0${e.virtualContent}`).join('\0'))
      .digest('hex');
    const wasActive = this.overlayActive;
    const yamlPath = uhtOverlayYamlPath(projectDir);
    const existedBefore = this.overlayExisted || fs.existsSync(yamlPath);
    if (sig === this.lastOverlaySig) {
      // Content unchanged — but overlayActive may need updating if the
      // enabled flag flipped with identical (empty) content.
      this.overlayActive = entries.length > 0;
      return;
    }
    this.lastOverlaySig = sig;

    writeOverlayFiles(projectDir, entries);
    this.overlayExisted = true;
    this.overlayActive = entries.length > 0;
    const coveredPaths = entries.map((e) => e.realPath);
    if (entries.length > 0) {
      log.debug(`UHT overlay: ${entries.length} generated headers bridged, ${skipped.length} skipped`);
      // First creation -> the managed compile DB needs the -ivfsoverlay flag.
      if (!existedBefore) this.deps.requestEnvRefresh?.();
      // Nudge clangd so it reparses TUs whose virtual .generated.h changed.
      this.deps.nudgeClangd?.(coveredPaths);
      this.scheduleOverlayCheck();
    } else if (wasActive) {
      log.debug('UHT overlay: no stale headers left — overlay emptied');
      // clangd may still hold the virtual preamble — nudge it to re-read
      // the now-fresh real .generated.h files.
      const emptied = this.overlayPaths.filter((p) => !coveredPaths.includes(p));
      if (emptied.length > 0) this.deps.nudgeClangd?.(emptied);
    }
    this.overlayPaths = coveredPaths;
    if (this.overlayActive !== wasActive) this.deps.onChange();
  }

  /**
   * After an overlay rewrite, clangd may not reparse on its own
   * (didChangeWatchedFiles doesn't reliably cover Intermediate/ files).
   * Check shortly after: if thunk diagnostics persist on any stale header,
   * escalate to the idle-gated clangd restart so squiggles still clear.
   */
  private scheduleOverlayCheck(): void {
    if (!this.deps.hasThunkDiagnostics) return;
    if (this.overlayCheckTimer) clearTimeout(this.overlayCheckTimer);
    this.overlayCheckTimer = setTimeout(() => {
      this.overlayCheckTimer = null;
      // A restart is already scheduled or just happened — don't pile on.
      // The cooldown also prevents thrash when the overlay can't fix a
      // drift (ambiguous match, 'missing' generated.h, etc.).
      if (this.restartPending) return;
      if (Date.now() - this.lastRestartAt < UhtService.ESCALATION_COOLDOWN_MS) return;
      const stillStale = [...this.statuses.values()].filter(
        (s) => s.verdict === 'stale' && this.deps.hasThunkDiagnostics!(s.path),
      );
      if (stillStale.length > 0) {
        log.debug(`UHT overlay: ${stillStale.length} header(s) still show thunk errors — scheduling clangd restart`);
        this.restartPending = true;
        this.scheduleClangdRestart();
      }
    }, 1500);
  }

  dispose(): void {
    for (const t of this.analyzeTimers.values()) clearTimeout(t);
    this.analyzeTimers.clear();
    if (this.restartTimer) clearTimeout(this.restartTimer);
    if (this.overlayCheckTimer) clearTimeout(this.overlayCheckTimer);
  }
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
