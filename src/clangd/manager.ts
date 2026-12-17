import * as vscode from 'vscode';
import path from 'path';
import { LanguageClient, LanguageClientOptions, ServerOptions, NotificationType, WorkDoneProgress } from 'vscode-languageclient/node';
import { ClangdInfo, CompDbInfo, EngineInfo } from '../core/types';
import { UConnectConfig } from '../core/config';
import { Logger } from '../core/logger';
import { resolveBundledCompiler } from '../unreal/engine';
import { engineStaticIndexFile } from '../index/engineIndex';
import { getPlatform } from '../platform/paths';
import { OverloadSwitcher } from './overloadSwitch';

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

/** clangd workDone progress snapshot (indexing, etc.). */
export interface ClangdWorkProgress {
  token: string | number;
  title?: string;
  message?: string;
  percentage?: number;
  /** Estimated ms remaining, derived from percentage samples. */
  etaMs?: number;
  kind: 'begin' | 'report' | 'end';
}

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
  private readonly progressListeners = new Set<(p: ClangdWorkProgress) => void>();
  private readonly activeProgress = new Map<string | number, { title?: string; message?: string; percentage?: number }>();
  private readonly progressSamples = new Map<string | number, { at: number; pct: number }[]>();
  private lastProgressToken: string | number | null = null;
  private sigHelpRetrigger: vscode.Disposable | null = null;
  private sigHelpRetriggerAt = 0;
  private readonly overloadSwitcher = new OverloadSwitcher(
    (msg) => this.outputChannel.appendLine(`UConnect: ${msg}`));

  constructor(private readonly context: vscode.ExtensionContext) {
    this.outputChannel = vscode.window.createOutputChannel('UConnect clangd', { log: true });
    context.subscriptions.push(this.outputChannel);
    // Attached to function-call snippet completions (see the
    // provideCompletionItem middleware). Shows signature help right away,
    // then arms a one-shot listener that re-triggers it when the caret
    // lands inside the call's parens — e.g. after tabbing past a
    // `<${1:T}>` template-argument placeholder.
    context.subscriptions.push(vscode.commands.registerCommand(
      'uconnect.signatureHelpAfterSnippet', async () => {
        try {
          await vscode.commands.executeCommand('editor.action.triggerParameterHints');
        } catch { /* no provider / no call context */ }
        this.armSignatureHelpRetrigger();
      }));
  }

  /**
   * One-shot retrigger for signature help: fires when the selection next
   * lands with `(` immediately before it in call-ish context. Covers the
   * `Name<${1:T}>(${2:args})` snippet shape, where the first tab stop is
   * inside the template argument list and the parens are only reached on
   * the second tab.
   */
  private armSignatureHelpRetrigger(): void {
    this.sigHelpRetrigger?.dispose();
    this.sigHelpRetriggerAt = Date.now();
    const timer = setTimeout(() => {
      this.sigHelpRetrigger?.dispose();
      this.sigHelpRetrigger = null;
    }, 30000);
    const listener = vscode.window.onDidChangeTextEditorSelection(async (e) => {
      // Ignore the selection change produced by the completion accept
      // itself — the caret is still on the first placeholder.
      if (Date.now() - this.sigHelpRetriggerAt < 300)
        return;
      const ed = e.textEditor;
      const pos = ed.selection.start;
      if (pos.line >= ed.document.lineCount)
        return;
      const before = ed.document.lineAt(pos.line)
        .text.slice(0, pos.character).replace(/\s+$/, '');
      // Caret/placeholder must start right after '(' in call-ish context
      // (`foo(`, `a->foo(`, `Cast<AActor>(`), not control-flow `if (`.
      if (!/[~A-Za-z_][\w:<>,\[\]*&]*\($/.test(before))
        return;
      this.sigHelpRetrigger?.dispose();
      this.sigHelpRetrigger = null;
      clearTimeout(timer);
      try {
        await vscode.commands.executeCommand('editor.action.triggerParameterHints');
      } catch { /* ignore */ }
    });
    this.sigHelpRetrigger = new vscode.Disposable(() => {
      listener.dispose();
      clearTimeout(timer);
    });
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

  /** Subscribe to clangd workDone progress (indexing etc.). */
  onWorkDoneProgress(listener: (p: ClangdWorkProgress) => void): vscode.Disposable {
    this.progressListeners.add(listener);
    return new vscode.Disposable(() => this.progressListeners.delete(listener));
  }

  /** Most recently updated active progress entry, or null when idle. */
  getWorkProgress(): { title?: string; message?: string; percentage?: number; kind: string; etaMs?: number } | null {
    if (this.lastProgressToken === null) return null;
    const v = this.activeProgress.get(this.lastProgressToken);
    if (!v) return null;
    // ETA from percentage samples: elapsed * remaining / done.
    let etaMs: number | undefined;
    const pct = v.percentage;
    if (pct !== undefined && pct > 2 && pct < 100) {
      const samples = this.progressSamples.get(this.lastProgressToken) ?? [];
      const first = samples[0];
      const last = samples[samples.length - 1];
      if (first && last && last.pct > first.pct) {
        const rate = (last.pct - first.pct) / Math.max(1, last.at - first.at); // pct per ms
        if (rate > 0) etaMs = Math.round((100 - pct) / rate);
      }
    }
    return { ...v, kind: 'report', etaMs };
  }

  /** Append a UConnect-authored line to the "UConnect clangd" output channel. */
  logLine(message: string): void {
    this.outputChannel.appendLine(message);
  }

  /**
   * Forward file-change events to clangd via workspace/didChangeWatchedFiles.
   * UClangd uses these to invalidate TUs whose preamble includes the changed
   * files (e.g. .generated.h regenerated by UHT) — surgical reparse instead
   * of a full server restart. No-op when clangd isn't running.
   */
  notifyFileChanges(paths: string[]): void {
    const client = this.client;
    if (!client || this.state !== 'running' || paths.length === 0) return;
    const changes = paths.map((p) => ({
      uri: vscode.Uri.file(p).toString(),
      type: 2, // FileChangeType.Changed
    }));
    void client.sendNotification('workspace/didChangeWatchedFiles', { changes });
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
      middleware: {
        // clangd's workDone progress (background indexing etc.) is surfaced
        // through the UConnect Hub instead of VS Code's transient
        // notification progress UI — next() is intentionally not called.
        handleWorkDoneProgress: (_token, params, _next) => {
          const p = params as { kind?: string; title?: string; message?: string; percentage?: number; cancellable?: boolean };
          const token = _token as string | number;
          this.lastProgressToken = token;
          if (p.kind === 'end') {
            this.activeProgress.delete(token);
            this.progressSamples.delete(token);
            if (this.lastProgressToken === token) this.lastProgressToken = null;
          } else {
            const prev = this.activeProgress.get(token) ?? {};
            this.activeProgress.set(token, {
              title: p.title ?? prev.title,
              message: p.message ?? prev.message,
              percentage: p.percentage ?? prev.percentage,
            });
          }
          const kind = (p.kind === 'begin' ? 'begin' : p.kind === 'end' ? 'end' : 'report') as ClangdWorkProgress['kind'];
          const snap = this.activeProgress.get(token);
          if (kind !== 'end') {
            this.outputChannel.appendLine(
              `UConnect: clangd progress [${kind}] token=${String(token)} title=${p.title ?? snap?.title ?? ''} ` +
              `message=${p.message ?? snap?.message ?? ''} pct=${p.percentage ?? snap?.percentage ?? 'n/a'}`);
          }
          if (p.percentage !== undefined) {
            const samples = this.progressSamples.get(token) ?? [];
            samples.push({ at: Date.now(), pct: p.percentage });
            if (samples.length > 50) samples.shift();
            this.progressSamples.set(token, samples);
          }
          let etaMs: number | undefined;
          const effPct = p.percentage ?? snap?.percentage;
          if (effPct !== undefined && effPct > 2 && effPct < 100) {
            const samples = this.progressSamples.get(token) ?? [];
            const first = samples[0];
            const last = samples[samples.length - 1];
            if (first && last && last.pct > first.pct) {
              const rate = (last.pct - first.pct) / Math.max(1, last.at - first.at);
              if (rate > 0) etaMs = Math.round((100 - effPct) / rate);
            }
          }
          for (const l of this.progressListeners) {
            try {
              l({
                token,
                kind,
                title: p.title ?? snap?.title,
                message: p.message ?? snap?.message,
                percentage: p.percentage ?? snap?.percentage,
                etaMs,
              });
            } catch { /* ignore */ }
          }
        },
        // VS Code does not auto-trigger signature help when a completion
        // snippet drops the caret inside parens (microsoft/vscode#164310;
        // LSP has no mechanism — microsoft/language-server-protocol#274).
        // Same workaround as vscode-clangd, plus a retrigger for the
        // `Name<${1:T}>(args)` shape via uconnect.signatureHelpAfterSnippet.
        provideCompletionItem: async (document, position, context, token, next) => {
          const list = await next(document, position, context, token);
          const items = Array.isArray(list) ? list : list?.items;
          if (items) {
            for (const item of items) {
              const snip = item.insertText;
              if (snip instanceof vscode.SnippetString && !item.command &&
                  /[([{<,] ?\$\{?[01]\D/.test(snip.value))
                item.command = {
                  title: 'Signature help',
                  command: 'uconnect.signatureHelpAfterSnippet',
                };
            }
          }
          return list;
        },
        // Live overload switching: when the user arrows to a different
        // overload in the signature-help popup and then retriggers it
        // (typing `,`/`)`), rewrite the call's <tpl>(params) tail to the
        // selected overload, preserving already-typed arguments.
        provideSignatureHelp: async (document, position, context, token, next) => {
          let help = await next(document, position, context, token);
          help = OverloadSwitcher.maybeKeepAlive(document, position, context, help);
          this.overloadSwitcher.handle(document, position, context, help);
          return help;
        },
      },
    };

    const client = new LanguageClient('uconnect-clangd', 'UConnect clangd', serverOptions, clientOptions);
    // The handleWorkDoneProgress middleware only runs for tokens registered
    // via onProgress — clangd reports background indexing under this fixed
    // token. Registering a no-op handler routes it through our middleware,
    // which forwards it to the Hub and suppresses VS Code's popup.
    client.onProgress(WorkDoneProgress.type, 'backgroundIndexProgress', () => { /* handled by middleware */ });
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
