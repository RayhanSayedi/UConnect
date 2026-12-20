import { spawn, ChildProcess } from 'child_process';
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

    return new Promise<BuildResult>((resolve) => {
      const proc = spawn('bash', [launcher, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env },
      });
      this.current = proc;

      let cancelled = false;
      const onCancel = () => {
        cancelled = true;
        log.warn('Build cancelled by user, terminating UBT');
        proc.kill('SIGTERM');
        // Give it a moment then SIGKILL.
        setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch { /* already dead */ }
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
          cancelled,
          durationMs: Date.now() - started,
          targetName: req.target.name,
        });
      });

      proc.on('close', (code) => {
        this.current = null;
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
      try { this.current.kill('SIGTERM'); } catch { /* ignore */ }
    }
  }
}

/** Find target info by kind preference (editor first, then game). */
export function pickTarget(targets: BuildTargetInfo[], kind: 'editor' | 'game'): BuildTargetInfo | null {
  return targets.find((t) => t.kind === kind) ?? null;
}
