import { spawn, exec, ChildProcess } from 'child_process';
import * as vscode from 'vscode';
import { EngineInfo, BuildTargetInfo } from '../core/types';
import { UConnectConfig } from '../core/config';
import { resolveUbtLauncher } from '../unreal/engine';
import { Logger } from '../core/logger';
import { stripAnsi } from '../core/ansi';
import { getPlatform } from '../platform/paths';

const log = new Logger('ubt');

export type BuildKind = 'editor' | 'game' | 'custom';

export interface BuildRequest {
  target: BuildTargetInfo;
  engine: EngineInfo;
  projectUprojectPath: string;
  config: UConnectConfig;
  kind: BuildKind;
}

export interface BuildResult {
  success: boolean;
  exitCode: number | null;
  cancelled: boolean;
  durationMs: number;
  targetName: string;
}

type OutputSink = (channel: string, text: string) => void;

/**
 * Runs a single UBT build. Exactly one build at a time.
 * Uses argument arrays — no shell interpolation of user paths.
 */
export class UbtRunner {
  private current: ChildProcess | null = null;
  private cancelRequested = false;
  private outputChannel: vscode.OutputChannel;

  constructor() {
    this.outputChannel = vscode.window.createOutputChannel('UConnect Build');
  }

  /** The shared "UConnect Build" output channel (UBT builds + GenerateProjectFiles). */
  get channel(): vscode.OutputChannel {
    return this.outputChannel;
  }

  get isBuilding(): boolean {
    return this.current !== null;
  }

  private platformName(): string {
    const p = getPlatform();
    if (p.isWindows) return 'Win64';
    if (p.isMac) return 'Mac';
    return 'Linux';
  }

  async build(
    req: BuildRequest,
    sink?: OutputSink,
    token?: vscode.CancellationToken,
  ): Promise<BuildResult> {
    const platform = this.platformName();
    const launcher = resolveUbtLauncher(req.engine.rootPath, getPlatform());
    if (!launcher) {
      throw new Error(`UBT launcher not found for engine ${req.engine.version} at ${req.engine.rootPath}`);
    }

    const args = [
      req.target.name,
      platform,
      req.config.buildConfiguration,
      req.projectUprojectPath,
      '-waitmutex',
    ];

    const commandLine = `bash ${launcher} ${args.join(' ')}`;
    const started = Date.now();
    log.info(`Starting UBT build: ${commandLine}`);
    this.outputChannel.show(true);
    this.outputChannel.appendLine(`\n=== UConnect build: ${req.target.name} | ${platform} ${req.config.buildConfiguration} ===`);
    this.outputChannel.appendLine(`$ ${commandLine}`);

    this.cancelRequested = false;
    return new Promise<BuildResult>((resolve) => {
      const isWindows = getPlatform().isWindows;
      const proc = spawn('bash', [launcher, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env },
        // On POSIX, detached:true puts the child in a new process group so we
        // can kill the whole tree (bash + dotnet + cl.exe) with one signal.
        detached: !isWindows,
      });
      this.current = proc;

      const onCancel = () => {
        this.cancelRequested = true;
        log.warn('Build cancelled by user, terminating UBT');
        this.killProcessTree(proc, 'SIGTERM');
        // Give it a moment then SIGKILL.
        setTimeout(() => {
          try { this.killProcessTree(proc, 'SIGKILL'); } catch { /* already dead */ }
        }, 5000);
      };
      token?.onCancellationRequested(onCancel);

      const forward = (data: Buffer) => {
        // Output channels don't render ANSI colors; strip them.
        const text = stripAnsi(data.toString('utf8'));
        this.outputChannel.append(text);
        sink?.('build', text);
      };
      proc.stdout?.on('data', forward);
      proc.stderr?.on('data', forward);

      proc.on('error', (err) => {
        log.error('UBT spawn error', err);
        this.outputChannel.appendLine(`Spawn error: ${err.message}`);
        this.current = null;
        resolve({
          success: false,
          exitCode: null,
          cancelled: this.cancelRequested,
          durationMs: Date.now() - started,
          targetName: req.target.name,
        });
      });

      proc.on('close', (code) => {
        this.current = null;
        const cancelled = this.cancelRequested;
        const success = code === 0 && !cancelled;
        const durationMs = Date.now() - started;
        log.info(`UBT build finished: ${req.target.name} exit=${code} cancelled=${cancelled} ${durationMs}ms`);
        this.outputChannel.appendLine(`=== Build ${success ? 'succeeded' : cancelled ? 'cancelled' : 'failed'} in ${(durationMs / 1000).toFixed(1)}s ===`);
        resolve({ success, exitCode: code, cancelled, durationMs, targetName: req.target.name });
      });
    });
  }

  async cancel(): Promise<void> {
    if (this.current) {
      this.cancelRequested = true;
      log.info(`Cancelling UBT build (pid ${this.current.pid})`);
      this.killProcessTree(this.current, 'SIGTERM');
      setTimeout(() => {
        const proc = this.current;
        if (proc) {
          log.info(`Force-killing UBT build after grace period (pid ${proc.pid})`);
          try { this.killProcessTree(proc, 'SIGKILL'); } catch { /* already dead */ }
        }
      }, 5000);
    }
  }

  /**
   * Kill a spawned UBT process and all of its descendants.
   *
   * On POSIX we spawn with detached:true, which makes the child a process
   * group leader. Sending a signal to -pid targets the whole group, so the
   * bash launcher, dotnet host, and every cl.exe worker die together.
   *
   * On Windows there are no Unix process groups; taskkill /T walks the
   * parent/child tree instead.
   */
  private killProcessTree(proc: ChildProcess, signal: 'SIGTERM' | 'SIGKILL'): void {
    if (!proc.pid) return;
    if (getPlatform().isWindows) {
      const force = signal === 'SIGKILL' ? ' /F' : '';
      log.info(`taskkill /T${force} /PID ${proc.pid}`);
      exec(`taskkill /T${force} /PID ${proc.pid}`, (err) => {
        if (err) log.warn(`taskkill failed: ${err.message}`);
      });
      return;
    }
    try {
      // Negative PID = process group.
      log.info(`kill -${signal} -${proc.pid} (process group)`);
      process.kill(-proc.pid, signal);
    } catch (e) {
      log.warn(`process group kill failed (${e instanceof Error ? e.message : e}), trying pkill fallback`);
      // Fallback: pkill by process group, then by parent pid recursively.
      const sig = signal === 'SIGKILL' ? 'KILL' : 'TERM';
      exec(`pkill -${sig} -g ${proc.pid} 2>/dev/null || pkill -${sig} -P ${proc.pid} 2>/dev/null || true`, () => { /* ignore */ });
      try { proc.kill(signal); } catch { /* already dead */ }
    }
  }
}

/** Find target info by kind preference (editor first, then game). */
export function pickTarget(targets: BuildTargetInfo[], kind: 'editor' | 'game'): BuildTargetInfo | null {
  return targets.find((t) => t.kind === kind) ?? null;
}
