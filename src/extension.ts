import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { Logger } from './core/logger';
import { getConfig, onConfigChanged } from './core/config';
import { getPlatform } from './platform/paths';
import { buildEnvSnapshot, getWorkspaceContext } from './core/environment';
import { EnvSnapshot, EngineInfo } from './core/types';
import { ClangdManager } from './clangd/manager';
import { IndexMonitor } from './clangd/indexMonitor';
import { BuildDiagnostics } from './build/diagnostics';
import { BuildHistoryEntry } from './ui/commands';
import { UbtRunner } from './build/ubt';
import { UConnectTreeProvider, ViewState } from './ui/views';
import { UConnectDashboardProvider } from './ui/dashboard';
import { UConnectStatusBar } from './ui/statusbar';
import { UConnectTreeProvider as BasicTreeProvider } from './basic/ui/views';
import { UConnectDashboardProvider as BasicDashboardProvider } from './basic/ui/dashboard';
import { UConnectStatusBar as BasicStatusBar } from './basic/ui/statusbar';
import { resolveProfile } from './profile';
import { SetupWizard } from './ui/setup/wizard';
import { registerCommands } from './ui/commands';
import { UConnectCodeActionProvider } from './ui/codeActions';
import { UConnectCodeLensProvider } from './ui/codeLens';
import { DeclarationIndex } from './unreal/declarationIndex';
import { UhtService } from './unreal/uhtRunner';
import { UConnectCompletionProvider } from './ui/completion';
import { UConnectSpecifierCompletionProvider } from './ui/specifierCompletion';
import { UConnectSpecifierHoverProvider } from './ui/specifierHover';
import { UConnectSpecifierDiagnostics } from './ui/specifierDiagnostics';
import { UConnectFunctionSyncProvider, runFunctionSync } from './ui/functionSync';
import { applyTypeCompletion } from './ui/autoInclude';
import { checkRequirements, RequirementCheck } from './toolchain/requirements';
import { probeToolVersion } from './clangd/discovery';
import {
  discardEngineIndexBuild,
  engineIndexBuildProgress,
  finalizeEngineIndexBuild,
  findClangdIndexer,
  readEngineIndexBuild,
  startEngineIndexBuild,
} from './index/engineIndex';

let outputChannel: vscode.OutputChannel;
let logger: Logger;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  outputChannel = vscode.window.createOutputChannel('UConnect');
  context.subscriptions.push(outputChannel);

  logger = new Logger('uconnect');
  logger.setLevel(getConfig().logLevel);
  // Route every module logger (env, compdb, clangd, ubt, ...) to the channel.
  Logger.addGlobalSink({
    append: (level, message, data) => {
      const prefix = level === 'error' ? '$(error)' : level === 'warn' ? '$(warning)' : '';
      let line = `${prefix} ${message}`;
      if (data !== undefined) {
        if (data instanceof Error) {
          line += ` — ${data.message}\n${data.stack ?? ''}`;
        } else {
          try { line += ` — ${JSON.stringify(data)}`; } catch { line += ` — ${String(data)}`; }
        }
      }
      outputChannel.appendLine(line);
    },
  });

  logger.info('UConnect activating');

  // Warn about the standalone clangd extension conflict (read-only check).
  const clangdExt = vscode.extensions.getExtension('llvm-vs-code-extensions.vscode-clangd');
  if (clangdExt?.isActive) {
    logger.warn('The standalone "clangd" extension is active and may compete with UConnect for C/C++ files. Consider disabling it.');
    vscode.window.showWarningMessage(
      'UConnect: the standalone clangd extension is enabled and may conflict. Disable it in the Extensions view for best results.',
      'Open Extensions',
    ).then((choice) => {
      if (choice === 'Open Extensions') {
        vscode.commands.executeCommand('workbench.extensions.action.showExtensionsWithIds', ['llvm-vs-code-extensions.vscode-clangd']);
      }
    });
  }

  const clangdManager = new ClangdManager(context);
  const indexMonitor = new IndexMonitor();
  const ubtRunner = new UbtRunner();
  const buildDiagnostics = new BuildDiagnostics();
  // Profile split: 'basic' uses the frozen legacy UI module (src/basic/ui),
  // 'full' (default) uses src/ui — which is free to evolve (UClangd etc.).
  const isBasic = resolveProfile() === 'basic';
  const statusBar = isBasic ? new BasicStatusBar() : new UConnectStatusBar();
  const managedIndexerDir = path.join(context.globalStorageUri.fsPath, 'clangd-indexer');

  let snapshot: EnvSnapshot | null = null;
  let indexedEngineRoot: string | null = null;
  let indexedProjectDir: string | null = null;
  let declIndex = new DeclarationIndex(null, null, null);
  const declIndexStoragePath = path.join(context.globalStorageUri.fsPath, 'type_index.json');
  let declIndexStats: { count: number } | null = null;
  let requirements: RequirementCheck[] = [];
  let engineIndexProgress: { done: number; total: number; paused?: boolean } | null = null;
  let lastBuildResult: string | null = null;
  let isBuilding = false;
  const buildHistory: BuildHistoryEntry[] = [];
  const notifiedMissingGen = new Set<string>();
  let genHeaderBuildTimer: NodeJS.Timeout | null = null;
  let missingGenTimer: NodeJS.Timeout | null = null;
  let lastGenHeaderSig: string | null = null;
  let dbRefreshRestartTimer: NodeJS.Timeout | null = null;
  let lastEditAt = 0;

  const getState = (): ViewState => ({
    snapshot,
    clangdState: clangdManager.getState().state,
    clangdError: clangdManager.getState().lastError,
    uclangdInfo: clangdManager.getUclangdInfo(),
    isBuilding,
    lastBuildResult,
    index: indexMonitor.getStatus(),
    buildHistory: [...buildHistory],
    requirements,
    engineIndexBuilding: engineIndexProgress,
    declIndexStats,
    generatedHeaders: uhtService.status(),
  });

  // Both panel implementations are registered; package.json `when` clauses on
  // the contributed views show only the one matching uconnect.panelStyle.
  // The provider class itself is chosen by uconnect.profile (basic vs full).
  const treeProvider = isBasic ? new BasicTreeProvider(getState) : new UConnectTreeProvider(getState);
  const dashboard = isBasic ? new BasicDashboardProvider(getState) : new UConnectDashboardProvider(getState);
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('uconnect.panel', treeProvider),
    vscode.window.registerWebviewViewProvider('uconnect.dashboard', dashboard),
  );

  const refreshAll = () => {
    treeProvider.refresh();
    dashboard.refresh();
  };

  // UHT staleness service: watches project Source headers for reflection-thunk
  // line drift, runs UHT-only regeneration, and idle-gates the clangd restart.
  // UHT parse errors -> editor squiggles, so a failed regen shows exactly
  // which lines to fix. Editing those lines re-triggers staleness analysis
  // and UHT retries automatically once the drift signature changes.
  const uhtErrorDiags = vscode.languages.createDiagnosticCollection('uconnect-uht-errors');
  const uhtDiagUris = new Set<string>();
  let lastUhtErrorNotifyKey = '';
  context.subscriptions.push({ dispose: () => uhtErrorDiags.dispose() });

  const uhtService = new UhtService({
    getSnapshot: () => snapshot,
    getConfig: () => getConfig(),
    isUbtBuilding: () => ubtRunner.isBuilding || isBuilding,
    idleMs: () => (lastEditAt === 0 ? Number.MAX_SAFE_INTEGER : Date.now() - lastEditAt),
    restartClangd: async () => {
      const snap = snapshot;
      if (!snap?.clangd) return;
      await clangdManager.restart({
        clangd: snap.clangd,
        config: getConfig(),
        compDb: snap.compDb,
        engine: snap.engine,
      });
    },
    buildOutput: (text) => ubtRunner.channel.append(text),
    logLine: (text) => clangdManager.logLine(text),
    reportUhtErrors: (errors) => {
      const byFile = new Map<string, vscode.Diagnostic[]>();
      for (const e of errors) {
        const key = vscode.Uri.file(e.filePath).toString();
        const pos = new vscode.Position(Math.max(0, e.line - 1), Math.max(0, e.column - 1));
        const diag = new vscode.Diagnostic(
          new vscode.Range(pos, pos),
          e.message,
          vscode.DiagnosticSeverity.Error,
        );
        diag.source = 'UConnect UHT';
        const arr = byFile.get(key) ?? [];
        arr.push(diag);
        byFile.set(key, arr);
      }
      for (const u of uhtDiagUris) {
        if (!byFile.has(u)) uhtErrorDiags.delete(vscode.Uri.parse(u));
      }
      uhtDiagUris.clear();
      for (const [u, diags] of byFile) {
        uhtErrorDiags.set(vscode.Uri.parse(u), diags);
        uhtDiagUris.add(u);
      }
      if (errors.length === 0) {
        lastUhtErrorNotifyKey = '';
        return;
      }
      const key = errors.map((e) => `${e.filePath}:${e.line}:${e.message}`).join('|');
      if (key !== lastUhtErrorNotifyKey) {
        lastUhtErrorNotifyKey = key;
        void vscode.window.showWarningMessage(
          `UConnect: UHT failed — ${errors.length} error(s) squiggled in the editor. ` +
          'Fix them and UHT retries automatically.',
        );
      }
    },
    onChange: () => {
      refreshAll();
      statusBar.update(getState());
    },
    platform: getPlatform(),
    // UHT reads headers from disk — flush dirty project buffers first or
    // it regenerates from stale content (and re-reports the same errors).
    saveDirtyDocs: async () => {
      const projectDir = snapshot?.project?.projectDir;
      const docs = vscode.workspace.textDocuments.filter(
        (d) => d.isDirty && d.uri.scheme === 'file' &&
          (!projectDir || d.uri.fsPath.startsWith(projectDir)),
      );
      await Promise.all(docs.map((d) => d.save()));
    },
    readText: (p) => {
      const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === p);
      return doc ? doc.getText() : null;
    },
  });
  context.subscriptions.push({ dispose: () => uhtService.dispose() });

  let refreshInFlight: Promise<void> | null = null;
  const refresh = async (): Promise<void> => {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
      try {
        snapshot = await buildEnvSnapshot(getConfig(), context, getWorkspaceContext());
        requirements = checkRequirements(snapshot, getConfig(), getPlatform(), managedIndexerDir);
        indexMonitor.setCompileCommandsDir(snapshot?.compDb?.directory ?? null);
        // The managed compile DB was rewritten (flags or index entries changed).
        // clangd does not reliably hot-reload large CDB changes, so restart it —
        // debounced to coalesce rapid successive refreshes.
        if (snapshot?.compDbRefreshed && snapshot.clangd) {
          if (dbRefreshRestartTimer) clearTimeout(dbRefreshRestartTimer);
          dbRefreshRestartTimer = setTimeout(() => {
            dbRefreshRestartTimer = null;
            const snap = snapshot;
            if (!snap?.clangd) return;
            logger.info('Managed compile DB changed — restarting clangd');
            clangdManager.restart({
              clangd: snap.clangd,
              config: getConfig(),
              compDb: snap.compDb,
              engine: snap.engine,
            }).catch((e) => logger.warn('clangd restart after compile DB refresh failed', e));
          }, 3000);
        }
        const engineRoot = snapshot?.engine?.rootPath ?? null;
        const projectDir = snapshot?.project?.projectDir ?? null;
        if (engineRoot !== indexedEngineRoot || projectDir !== indexedProjectDir) {
          indexedEngineRoot = engineRoot;
          indexedProjectDir = projectDir;
          declIndex = new DeclarationIndex(
            engineRoot,
            projectDir,
            declIndexStoragePath,
          );
          declIndexStats = null;
          declIndex.warm();
          void declIndex.ensure()
            .then(() => {
              declIndexStats = { count: declIndex.size() };
              refreshAll();
              statusBar.update(getState());
            })
            .catch((e) => logger.warn('Declaration index build failed', e));
        }
      } catch (e) {
        logger.error('Environment refresh failed', e);
        vscode.window.showErrorMessage(`UConnect: environment refresh failed: ${e instanceof Error ? e.message : e}`);
      } finally {
        refreshAll();
        statusBar.update(getState());
        refreshInFlight = null;
      }
    })();
    return refreshInFlight;
  };

  const CLANGD_KEYS = ['clangdPath', 'clangdManaged', 'clangdBackgroundIndex', 'clangdTidy', 'clangdHeaderInsertion', 'clangdStandard', 'clangdExtraFlags', 'clangdIndexWorkers', 'clangdIndexPriority', 'clangdEngineIncludes', 'clangdEngineStaticIndex', 'clangdIndexerPath'];
  const scanMissingGen = (): Set<string> => {
    const missing = new Set<string>();
    for (const [uri, diags] of vscode.languages.getDiagnostics()) {
      for (const d of diags) {
        if (/generated\.h/i.test(d.message) && /file not found|no such file|not found/i.test(d.message)) {
          missing.add(uri.toString());
        }
      }
    }
    return missing;
  };
  context.subscriptions.push(
    clangdManager.onStateChange(() => {
      refreshAll();
      statusBar.update(getState());
    }),
    indexMonitor.onChange(() => {
      refreshAll();
      statusBar.update(getState());
    }),
    { dispose: () => indexMonitor.stop() },
    // Watch detached engine-index builds: progress + finalize on exit.
    // Runs even for builds started before a VS Code restart. If the build
    // was killed externally (PC reboot, crash — no exit code written), it
    // is auto-restarted a limited number of times.
    (() => {
      const relaunchEngineIndexBuild = async (eng: EngineInfo): Promise<boolean> => {
        const config = getConfig();
        const platform = getPlatform();
        const indexer = findClangdIndexer(
          snapshot?.clangd?.path ?? null, config.clangdIndexerPath, managedIndexerDir, platform,
        );
        if (!indexer) {
          clangdManager.logLine('UConnect: engine index auto-restart failed — clangd-indexer not found.');
          return false;
        }
        const indexerVersion = await probeToolVersion(indexer).catch(() => null);
        try {
          startEngineIndexBuild(eng, indexer, indexerVersion, platform, config, snapshot?.project?.projectDir ?? null, { autoRestart: true });
          return true;
        } catch (e) {
          clangdManager.logLine(`UConnect: engine index auto-restart failed — ${e instanceof Error ? e.message : e}`);
          logger.warn('engine index auto-restart failed', e);
          return false;
        }
      };

      const timer = setInterval(() => {
        void (async () => {
          try {
            const eng = snapshot?.engine ?? null;
            if (!eng) {
              if (engineIndexProgress) {
                engineIndexProgress = null;
                refreshAll();
                statusBar.update(getState());
              }
              return;
            }
            const st = readEngineIndexBuild(eng);
            const prog = engineIndexBuildProgress(eng);
            const fin = finalizeEngineIndexBuild(eng);
            if (fin === 'interrupted') {
              const restarts = st?.restarts ?? 0;
              if (restarts < 3 && await relaunchEngineIndexBuild(eng)) {
                clangdManager.logLine(
                  `UConnect: engine index build interrupted (e.g. by a PC restart) — auto-restarting ` +
                  `(attempt ${restarts + 1}/3). clangd-indexer cannot resume mid-build, ` +
                  'so progress restarts from 0.',
                );
                vscode.window.showInformationMessage('UConnect: engine index build interrupted — restarting automatically.');
                refreshAll();
                statusBar.update(getState());
                return;
              }
              discardEngineIndexBuild(eng);
              engineIndexProgress = null;
              clangdManager.logLine('UConnect: engine index build interrupted and auto-restart unavailable — run "UConnect: Build Engine Index" manually.');
              vscode.window.showWarningMessage('UConnect: engine index build interrupted — see UConnect clangd output for details.');
              refreshAll();
              statusBar.update(getState());
              return;
            }
            if (fin === 'done') {
              engineIndexProgress = null;
              clangdManager.logLine('UConnect: engine index build finished — restarting clangd.');
              vscode.window.showInformationMessage('UConnect: engine index built. Restarting clangd…');
              refreshAll();
              statusBar.update(getState());
              void refresh().then(async () => {
                const snapNow = snapshot;
                const st = clangdManager.getState();
                if (snapNow?.clangd && (st.state === 'running' || st.state === 'error')) {
                  await clangdManager.restart({
                    clangd: snapNow.clangd,
                    config: getConfig(),
                    compDb: snapNow.compDb,
                    engine: snapNow.engine,
                  }).catch((e) => logger.error('post-index clangd restart failed', e));
                }
              });
              return;
            }
            if (fin === 'failed') {
              engineIndexProgress = null;
              clangdManager.logLine(`UConnect: engine index build failed — full log: ${st?.logPath ?? 'indexer.log'}`);
              vscode.window.showWarningMessage('UConnect: engine index build failed — see UConnect clangd output for details.');
              refreshAll();
              statusBar.update(getState());
              return;
            }
            const next = prog ? { done: prog.done, total: prog.total, paused: prog.paused } : null;
            const changed = JSON.stringify(next) !== JSON.stringify(engineIndexProgress);
            if (changed) {
              engineIndexProgress = next;
              refreshAll();
              statusBar.update(getState());
            }
          } catch (e) {
            logger.warn('engine index watcher failed', e);
          }
        })();
      }, 5000);
      timer.unref?.();
      return { dispose: () => clearInterval(timer) };
    })(),
    onConfigChanged((e) => {
      logger.setLevel(getConfig().logLevel);
      if (e.affectsConfiguration('uconnect.profile')) {
        void vscode.window.showInformationMessage(
          'UConnect: profile changed — reload the window to apply.',
          'Reload',
        ).then((c) => { if (c === 'Reload') void vscode.commands.executeCommand('workbench.action.reloadWindow'); });
        return;
      }
      if (e.affectsConfiguration('uconnect.specifierValidation')) specifierDiags.refresh();
      void refresh().then(async () => {
        // Restart clangd only when a clangd-affecting setting changed.
        const clangdChanged = CLANGD_KEYS.some((k) => e.affectsConfiguration(`uconnect.${k}`));
        const snap = snapshot;
        if (clangdChanged && snap?.clangd) {
          try {
            await clangdManager.restart({
              clangd: snap.clangd,
              config: getConfig(),
              compDb: snap.compDb,
              engine: snap.engine,
            });
          } catch (err) {
            logger.error('clangd restart after config change failed', err);
          }
        }
      });
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void refresh()),
    // Detect missing .generated.h (new UCLASS headers before UHT has run)
    // and offer to build so reflection headers get generated.
    // Debounced: clangd can transiently report file-not-found while UHT is
    // mid-regeneration — only act on diagnostics that persist.
    vscode.languages.onDidChangeDiagnostics(() => {
      if (missingGenTimer) clearTimeout(missingGenTimer);
      missingGenTimer = setTimeout(() => {
        missingGenTimer = null;
        const missing = scanMissingGen();
        for (const key of missing) {
          if (notifiedMissingGen.has(key)) continue;
          notifiedMissingGen.add(key);
          const uri = vscode.Uri.parse(key);
          vscode.window.showWarningMessage(
            `UConnect: ${uri.path.split('/').pop()} includes a .generated.h that doesn't exist yet — UHT hasn't run for this header.`,
            'Build Editor Target',
            'Dismiss',
          ).then((choice) => {
            if (choice === 'Build Editor Target') {
              vscode.commands.executeCommand('uconnect.buildEditor');
            }
          });
        }
        // Clear notifications for files that no longer have the problem.
        for (const key of [...notifiedMissingGen]) {
          if (!missing.has(key)) notifiedMissingGen.delete(key);
        }

        // Auto-build (once per missing-file set) so UHT generates
        // .generated.h and the squiggles clear without a manual build.
        // Skipped when auto-UHT is enabled — UhtService already regenerates
        // missing headers via the editor-target fallback, and a full UBT
        // build would be redundant churn.
        if (missing.size === 0) {
          lastGenHeaderSig = null;
        } else if (
          getConfig().autoBuildOnMissingGeneratedHeader &&
          !getConfig().autoRefreshGeneratedHeaders &&
          !uhtService.status().uhtRunning &&
          !isBuilding
        ) {
          const sig = [...missing].sort().join('|');
          if (sig !== lastGenHeaderSig) {
            lastGenHeaderSig = sig;
            if (genHeaderBuildTimer) clearTimeout(genHeaderBuildTimer);
            genHeaderBuildTimer = setTimeout(() => {
              genHeaderBuildTimer = null;
              if (!isBuilding && snapshot?.buildTargets && snapshot.buildTargets.length > 0) {
                vscode.window.setStatusBarMessage(
                  'UConnect: building to generate missing .generated.h headers…', 8000,
                );
                void vscode.commands.executeCommand('uconnect.buildEditor');
              }
            }, 3000);
          }
        }
      }, 4000);
    }),
    // UHT staleness: watch project Source headers for reflection-thunk drift.
    // Buffer-based (works with autosave); analysis is debounced inside UhtService.
    vscode.workspace.onDidChangeTextDocument((e) => {
      lastEditAt = Date.now();
      const doc = e.document;
      if (doc.uri.scheme !== 'file') return;
      if (!isWatchedUeHeader(doc.uri.fsPath, snapshot?.project?.projectDir ?? null)) return;
      uhtService.onHeaderChanged(doc.uri.fsPath);
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.uri.scheme !== 'file') return;
      if (!isWatchedUeHeader(doc.uri.fsPath, snapshot?.project?.projectDir ?? null)) return;
      uhtService.onHeaderChanged(doc.uri.fsPath);
    }),
  );

  // UE specifier misspelling diagnostics — clangd can't see macro args.
  // CodeLens doesn't auto-refresh on diagnostic changes, so each scan pokes it.
  const codeLensProvider = new UConnectCodeLensProvider();
  const plat = getPlatform();
  const specifierDiags = new UConnectSpecifierDiagnostics(
    () => codeLensProvider.refresh(),
    () => snapshot?.project?.projectDir ?? null,
    plat.isWindows ? 'Windows' : plat.isMac ? 'Mac' : 'Linux',
  );
  context.subscriptions.push(
    { dispose: () => specifierDiags.dispose() },
    vscode.workspace.onDidOpenTextDocument((d) => specifierDiags.onDidOpen(d)),
    vscode.workspace.onDidChangeTextDocument((d) => specifierDiags.onDidChange(d.document)),
    vscode.workspace.onDidCloseTextDocument((d) => specifierDiags.onDidClose(d)),
    vscode.window.onDidChangeTextEditorSelection((e) => specifierDiags.onSelectionChanged(e.textEditor)),
  );
  logger.info('UE specifier diagnostics registered');

  // UE-aware quick fixes for clangd diagnostics (forward declare, module dep,
  // plugin enable, add include). Registered for cpp/c since clangd serves both.
  const codeActionProvider = new UConnectCodeActionProvider({
    getSnapshot: () => snapshot,
    getDeclIndex: () => declIndex,
  });
  if (getConfig().ueQuickFixes) {
    context.subscriptions.push(
      vscode.languages.registerCodeActionsProvider(
        // All file documents — filtered by extension inside the provider so
        // clangd diagnostics are covered regardless of language id quirks.
        [{ scheme: 'file' }],
        codeActionProvider,
      ),
    );
    logger.info('UE quick-fix code action provider registered');
  }

  // Rider-style type-name completion from the lightweight declaration index
  // (engine + project headers). Supplements clangd's semantic completions.
  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(
      [{ language: 'cpp' }, { language: 'c' }, { language: 'cuda' }, { language: 'objective-c' }, { language: 'objective-cpp' }],
      new UConnectCompletionProvider(() => declIndex),
    ),
  );
  logger.info('UE type completion provider registered');

  // UE reflection-macro specifier completion (UPROPERTY/UFUNCTION/UCLASS/
  // USTRUCT args) — clangd can't complete inside unexpanded macro arguments.
  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(
      [{ language: 'cpp' }, { language: 'c' }, { language: 'cuda' }, { language: 'objective-c' }, { language: 'objective-cpp' }],
      new UConnectSpecifierCompletionProvider(),
    ),
  );
  logger.info('UE specifier completion provider registered');

  // Hover docs for specifier names inside macro args — same blind spot as
  // completion: macro arguments aren't C++, so clangd has nothing to show.
  context.subscriptions.push(
    vscode.languages.registerHoverProvider(
      [{ language: 'cpp' }, { language: 'c' }, { language: 'cuda' }, { language: 'objective-c' }, { language: 'objective-cpp' }],
      new UConnectSpecifierHoverProvider(),
    ),
  );
  logger.info('UE specifier hover provider registered');

  // Rider-style auto-import: runs after a declaration-index completion is
  // accepted — inserts the #include and offers module/plugin fixes.
  context.subscriptions.push(
    vscode.commands.registerCommand('uconnect.acceptTypeCompletion', (info: Parameters<typeof applyTypeCompletion>[0]) =>
      applyTypeCompletion(info, { getSnapshot: () => snapshot }).catch((e) =>
        logger.warn('Auto-include failed', e))
    ),
  );

  // Inline "UConnect: fix <Type>" lenses — guaranteed-visible quick fixes.
  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider([{ scheme: 'file' }], codeLensProvider),
    vscode.commands.registerCommand('uconnect.applyTypeFix', async (uri: vscode.Uri, line: number, _typeName: string) => {
      try {
        // Open the standard quick-fix menu (Ctrl+.) at the diagnostic line —
        // shows clangd's and UConnect's fixes together, like the lightbulb.
        const doc = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(doc);
        const pos = new vscode.Position(line, 0);
        editor.selection = new vscode.Selection(pos, pos);
        // Minimal scroll — only if the line is outside the viewport.
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        await vscode.commands.executeCommand('editor.action.quickFix');
      } catch (e) {
        logger.error('applyTypeFix failed', e);
        vscode.window.showErrorMessage(`UConnect: quick fix failed: ${e instanceof Error ? e.message : e}`);
      }
    }),
  );

  // Header↔cpp function pair sync — "Implement in Foo.cpp" /
  // "Declare in Foo.h" lenses on unmatched functions. Counterpart edits
  // don't retrigger lenses for this doc, so refresh on any cpp/h change.
  const funcSyncProvider = new UConnectFunctionSyncProvider(() => snapshot);
  let funcSyncTimer: NodeJS.Timeout | undefined;
  context.subscriptions.push(
    funcSyncProvider,
    vscode.languages.registerCodeLensProvider([{ scheme: 'file' }], funcSyncProvider),
    vscode.commands.registerCommand('uconnect.functionSync', (args: Parameters<typeof runFunctionSync>[0]) =>
      runFunctionSync(args, { onHeaderChanged: (p) => uhtService.onHeaderChanged(p) })),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (!/\.(h|hh|hpp|hxx|c|cc|cpp|cxx)$/i.test(e.document.fileName)) return;
      if (funcSyncTimer) clearTimeout(funcSyncTimer);
      funcSyncTimer = setTimeout(() => funcSyncProvider.refresh(), 600);
    }),
    vscode.workspace.onDidSaveTextDocument(() => funcSyncProvider.refresh()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('uconnect.functionSync')) funcSyncProvider.refresh();
    }),
  );
  logger.info('UE function sync provider registered');

  const commandDisposables = registerCommands({
    getSnapshot: () => snapshot,
    refresh,
    clangdManager,
    ubtRunner,
    buildOutput: ubtRunner.channel,
    setLastBuildResult: (s) => { lastBuildResult = s; refreshAll(); statusBar.update(getState()); },
    setIsBuilding: (b) => {
      isBuilding = b;
      // A finished build may have regenerated .generated.h files — re-check
      // tracked headers so stale statuses clear (or trigger UHT if not).
      if (!b) uhtService.reanalyzeAll();
      refreshAll();
      statusBar.update(getState());
    },
    buildDiagnostics,
    addBuildHistory: (entry) => {
      buildHistory.unshift(entry);
      if (buildHistory.length > 5) buildHistory.length = 5;
      refreshAll();
      statusBar.update(getState());
    },
    extensionContext: context,
    indexMonitor,
    managedIndexerDir,
    setEngineIndexProgress: (p) => {
      engineIndexProgress = p;
      refreshAll();
      statusBar.update(getState());
    },
    getEngineIndexProgress: () => engineIndexProgress,
    rebuildDeclIndex: async () => {
      try { fs.rmSync(declIndexStoragePath, { force: true }); } catch { /* ignore */ }
      declIndex = new DeclarationIndex(indexedEngineRoot, indexedProjectDir, declIndexStoragePath);
      declIndexStats = null;
      await declIndex.ensure();
      declIndexStats = { count: declIndex.size() };
      refreshAll();
      statusBar.update(getState());
    },
    regenerateGeneratedHeaders: () => uhtService.runNow(),
  });
  context.subscriptions.push(...commandDisposables, { dispose: () => buildDiagnostics.dispose() });

  indexMonitor.start();

  // First-run setup wizard (Full profile only): picks the clangd backend —
  // UClangd source build (default), custom path, or stock clangd → Basic.
  const setupWizard = isBasic ? null : new SetupWizard({
    context,
    getState,
    refresh,
    restartClangd: async () => {
      const snap = snapshot;
      if (!snap?.clangd) return;
      await clangdManager.restart({
        clangd: snap.clangd,
        config: getConfig(),
        compDb: snap.compDb,
        engine: snap.engine,
      });
    },
  });
  context.subscriptions.push(
    vscode.commands.registerCommand('uconnect.openSetup', () => {
      if (isBasic) {
        void vscode.window.showInformationMessage('UConnect Setup is a Full-profile feature.');
        return;
      }
      setupWizard?.show();
    }),
  );

  // Tick the status bar once a second so the generated-header countdown
  // (debounce -> UHT -> idle-gated clangd restart) stays live.
  const statusTick = setInterval(() => {
    const gh = uhtService.status();
    if (gh.staleCount > 0 || gh.uhtRunning || gh.restartInMs !== null || gh.nextAnalyzeInMs !== null) {
      refreshAll();
      statusBar.update(getState());
    }
  }, 1000);
  context.subscriptions.push({ dispose: () => clearInterval(statusTick) });

  // Initial refresh — deferred so activation stays fast.
  setTimeout(() => void refresh(), 500);

  // Auto-start clangd once we know there's a compile DB and clangd binary.
  // clangd's own startup is async — the remaining delay is just the dominant
  // preamble build, which no setting can avoid.
  setTimeout(async () => {
    try {
      await refresh();
      const snap = snapshot;
      if (snap?.clangd && snap.compDb) {
        await clangdManager.start({
          clangd: snap.clangd,
          config: getConfig(),
          compDb: snap.compDb,
          engine: snap.engine,
        });
      } else {
        logger.info('clangd auto-start skipped', { clangd: !!snap?.clangd, compDb: !!snap?.compDb });
      }
      // First run on Full profile: offer the setup wizard (UClangd etc.).
      if (!isBasic && setupWizard && !SetupWizard.isDone(context)) {
        setupWizard.show();
      }
    } catch (e) {
      logger.error('clangd auto-start failed', e);
    }
  }, 1000);

  context.subscriptions.push({
    dispose: () => {
      logger.info('UConnect deactivating');
    },
  });

  logger.info('UConnect activated');
}

export async function deactivate(): Promise<void> {
  // LanguageClient and children are stopped via context.subscriptions disposal
  // and process cleanup handled by VS Code; nothing else needed here.
}

/**
 * True for project Source headers worth UHT-staleness tracking:
 * headers under <projectDir>/Source (any depth), excluding generated fragments.
 * Plugin/engine headers are out of scope (their .generated.h lives outside
 * the project's Intermediate/Build tree that we scan).
 */
function isWatchedUeHeader(filePath: string, projectDir: string | null): boolean {
  if (!projectDir) return false;
  if (!/\.(h|hpp)$/i.test(filePath) || filePath.endsWith('.generated.h')) return false;
  const rel = path.relative(projectDir, filePath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return rel === 'Source' || rel.startsWith(`Source${path.sep}`);
}
