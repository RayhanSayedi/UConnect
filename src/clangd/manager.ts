import * as vscode from 'vscode';
import path from 'path';
import { LanguageClient, LanguageClientOptions, ServerOptions, NotificationType } from 'vscode-languageclient/node';
import { ClangdInfo, CompDbInfo, EngineInfo } from '../core/types';
import { UConnectConfig } from '../core/config';
import { Logger } from '../core/logger';
import { resolveBundledCompiler } from '../unreal/engine';
import { engineStaticIndexFile } from '../index/engineIndex';
import { getPlatform } from '../platform/paths';

const log = new Logger('clangd.manager');

/** Custom notification UClangd sends after initialize to advertise UE capabilities. */
export interface UclangdServerInfo {
  name?: string;
  version?: string;
  uclangd?: boolean;
  /** Feature flags the fork supports, e.g. 'generatedHeaders', 'uhtContracts'. */
  features?: string[];
}
export const UclangdServerInfoNotification = new NotificationType<UclangdServerInfo>('uclangd/serverInfo');

export type ClangdClientState = 'stopped' | 'starting' | 'running' | 'error';

export interface ClangdStartParams {
  clangd: ClangdInfo;
  config: UConnectConfig;
  compDb: CompDbInfo | null;
  engine: EngineInfo | null;
}

/**
 * Manages the clangd LanguageClient lifecycle.
 * Exactly one client is ever active; start() is idempotent-ish (stops existing first if requested).
 */
export class ClangdManager {
  private client: LanguageClient | null = null;
  private outputChannel: vscode.LogOutputChannel;
  private state: ClangdClientState = 'stopped';
  private lastError: string | null = null;
  private uclangdInfo: UclangdServerInfo | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly context: vscode.ExtensionContext) {
    this.outputChannel = vscode.window.createOutputChannel('UConnect clangd', { log: true });
    context.subscriptions.push(this.outputChannel);
  }

  onStateChange(listener: () => void): vscode.Disposable {
    this.listeners.add(listener);
    return new vscode.Disposable(() => this.listeners.delete(listener));
  }

  private notify(): void {
    for (const l of this.listeners) {
      try { l(); } catch { /* ignore */ }
    }
  }

  getState(): { state: ClangdClientState; lastError: string | null; client: LanguageClient | null } {
    return { state: this.state, lastError: this.lastError, client: this.client };
  }

  /** Capability info advertised by UClangd via uclangd/serverInfo, if any. */
  getUclangdInfo(): UclangdServerInfo | null {
    return this.uclangdInfo;
  }

  /** Append a UConnect-authored line to the "UConnect clangd" output channel. */
  logLine(message: string): void {
    this.outputChannel.appendLine(message);
  }

  /** Build clangd CLI arguments for the current environment. */
  buildArgs(params: ClangdStartParams): string[] {
    const args: string[] = [];
    const { config, compDb, engine } = params;

    if (compDb) {
      args.push(`--compile-commands-dir=${compDb.directory}`);
    } else {
      // No DB: let clangd infer from the file's directory, but disable background index to save resources.
      args.push('--background-index=false');
    }

    if (config.clangdBackgroundIndex && compDb) {
      args.push('--background-index');
    } else if (!config.clangdBackgroundIndex) {
      args.push('--background-index=false');
    }

    if (config.clangdTidy) {
      args.push('--clang-tidy');
    }

    // IWYU header insertion breaks Unreal's ".generated.h must be last"
    // rule and duplicates headers already pulled in by CoreMinimal.h.
    // Default 'never'; users can opt back into 'iwyu' explicitly.
    args.push(`--header-insertion=${config.clangdHeaderInsertion}`);

    // Route queries for Unreal's bundled clang++ to the real driver so clangd
    // can extract system include paths and builtin headers correctly.
    if (engine) {
      const bundled = resolveBundledCompiler(engine.rootPath, getPlatform());
      if (bundled) {
        // Exact-path glob: only the driver recorded in compile_commands.json.
        args.push(`--query-driver=${bundled}`);
      }
    }

    // Shared per-engine static index (built once via clangd-indexer).
    // Coexists with the per-project background index.
    const staticIndex = engineStaticIndexFile(engine, config);
    if (staticIndex) {
      args.push(`--index-file=${staticIndex}`);
    }

    // Background-index worker threads (0 = clangd default ≈ #cores).
    if (config.clangdIndexWorkers > 0) {
      args.push(`-j=${config.clangdIndexWorkers}`);
    }

    // 'background' = minimum OS priority, runs on idle CPU only — keeps the
    // editor responsive while a large (e.g. engine-wide) index churns.
    if (config.clangdBackgroundIndex && compDb) {
      args.push(`--background-index-priority=${config.clangdIndexPriority}`);
    }

    // Keep clangd's own logging modest; full clangd logs go to this channel via LSP.
    args.push('--log=error');
    return args;
  }

  async start(params: ClangdStartParams): Promise<void> {
    if (this.state === 'starting' || this.state === 'running') {
      log.debug('clangd already active, skipping start');
      return;
    }
    await this.stop();

    this.state = 'starting';
    this.lastError = null;
    this.uclangdInfo = null;
    this.notify();

    const args = this.buildArgs(params);
    log.info(`Starting clangd: ${params.clangd.path} ${args.join(' ')}`);
    this.outputChannel.appendLine(`UConnect: starting clangd — ${params.clangd.path}`);

    const serverOptions: ServerOptions = {
      command: params.clangd.path,
      args,
      // NOTE: do NOT set transport: TransportKind.stdio — vscode-languageclient
      // then appends "--stdio" to the argv, which clangd rejects. Omitting
      // transport already spawns the server over stdio pipes.
      options: { cwd: params.compDb?.directory },
    };

    const clientOptions: LanguageClientOptions = {
      documentSelector: [
        { scheme: 'file', language: 'cpp' },
        { scheme: 'file', language: 'c' },
        { scheme: 'file', language: 'objective-c' },
        { scheme: 'file', language: 'objective-cpp' },
      ],
      synchronize: {
        configurationSection: 'uconnect',
      },
      outputChannel: this.outputChannel,
    };

    const client = new LanguageClient('uconnect-clangd', 'UConnect clangd', serverOptions, clientOptions);
    // UClangd advertises UE capabilities via a custom notification after init.
    client.onNotification(UclangdServerInfoNotification, (info) => {
      this.uclangdInfo = info;
      log.info(`uclangd/serverInfo: ${JSON.stringify(info)}`);
      this.outputChannel.appendLine(`UConnect: uclangd capabilities — ${JSON.stringify(info)}`);
      this.notify();
    });
    client.onDidChangeState((e) => {
      log.info(`clangd client state -> ${e.newState}`);
      if (e.newState === 1 /* Running */) {
        this.state = 'running';
        this.lastError = null;
      } else if (e.newState === 3 /* Stopped */) {
        if (this.state !== 'stopped') {
          this.state = 'error';
          this.lastError = 'clangd stopped unexpectedly';
        }
      }
      this.notify();
    });

    try {
      await client.start();
      this.client = client;
      this.state = 'running';
      this.notify();
      log.info('clangd started successfully');
      this.outputChannel.appendLine('UConnect: clangd started successfully.');
    } catch (e) {
      this.state = 'error';
      this.lastError = e instanceof Error ? e.message : String(e);
      log.error('Failed to start clangd', e);
      this.outputChannel.appendLine(`UConnect: clangd failed to start — ${this.lastError}`);
      try { await client.stop(); } catch { /* ignore */ }
      this.notify();
      throw e;
    }
  }

  async stop(): Promise<void> {
    const client = this.client;
    this.client = null;
    if (client) {
      try {
        await client.stop();
      } catch (e) {
        log.warn('Error stopping clangd client', e);
      }
    }
    if (this.state !== 'error') {
      this.state = 'stopped';
    }
    this.notify();
  }

  async restart(params: ClangdStartParams | null): Promise<void> {
    log.info('Restarting clangd');
    await this.stop();
    if (params) await this.start(params);
  }

  /** Send a workspace/didChangeConfiguration-ish nudge; not needed for clangd but keeps API symmetric. */
  async reload(): Promise<void> {
    await this.client?.sendRequest('workspace/didChangeConfiguration', {
      settings: { uconnect: {} },
    }).catch(() => undefined);
  }
}
