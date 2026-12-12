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
import { UConnectStatusBar } from './ui/statusbar';
import { registerCommands } from './ui/commands';
import { UConnectCodeActionProvider } from './ui/codeActions';
import { UConnectCodeLensProvider } from './ui/codeLens';
import { DeclarationIndex } from './unreal/declarationIndex';
import { UConnectCompletionProvider } from './ui/completion';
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
  const statusBar = new UConnectStatusBar();
  const genOutput = vscode.window.createOutputChannel('UConnect GenerateProjectFiles');
  const indexOutput = vscode.window.createOutputChannel('UConnect Index');
  context.subscriptions.push(genOutput, indexOutput);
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
  let lastGenHeaderSig: string | null = null;
  let dbRefreshRestartTimer: NodeJS.Timeout | null = null;

  const getState = (): ViewState => ({
    snapshot,
    clangdState: clangdManager.getState().state,
    clangdError: clangdManager.getState().lastError,
    isBuilding,
    lastBuildResult,
    index: indexMonitor.getStatus(),
    buildHistory: [...buildHistory],
    requirements,
    engineIndexBuilding: engineIndexProgress,
    declIndexStats,
  });

  const providers: UConnectTreeProvider[] = [];
  for (const section of ['overview', 'indexing', 'engine', 'toolchain', 'build', 'logs'] as const) {
    const provider = new UConnectTreeProvider(section, getState);
    providers.push(provider);
    context.subscriptions.push(vscode.window.registerTreeDataProvider(`uconnect.${section}`, provider));
  }

  const refreshAll = () => providers.forEach((p) => p.refresh());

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
      let lastProgressLogAt = 0;

      const appendLogTail = (file: string, lines: number) => {
        try {
          const tail = fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines);
          for (const l of tail) indexOutput.appendLine(l.length > 300 ? `${l.slice(0, 300)}…` : l);
        } catch { /* log unreadable */ }
      };

      const relaunchEngineIndexBuild = async (eng: EngineInfo): Promise<boolean> => {
        const config = getConfig();
        const platform = getPlatform();
        const indexer = findClangdIndexer(
          snapshot?.clangd?.path ?? null, config.clangdIndexerPath, managedIndexerDir, platform,
        );
        if (!indexer) {
          indexOutput.appendLine('Auto-restart failed: clangd-indexer not found.');
          return false;
        }
        const indexerVersion = await probeToolVersion(indexer).catch(() => null);
        try {
          startEngineIndexBuild(eng, indexer, indexerVersion, platform, config, snapshot?.project?.projectDir ?? null, { autoRestart: true });
          return true;
        } catch (e) {
          logger.warn('engine index auto-restart failed', e);
          indexOutput.appendLine(`Auto-restart failed: ${e instanceof Error ? e.message : e}`);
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
                indexOutput.appendLine(
                  `Engine index build was interrupted (e.g. by a PC restart) — auto-restarting ` +
                  `(attempt ${restarts + 1}/3). Note: clangd-indexer cannot resume mid-build, ` +
                  'so progress restarts from 0.',
                );
                vscode.window.showInformationMessage('UConnect: engine index build interrupted — restarting automatically.');
                refreshAll();
                statusBar.update(getState());
                return;
              }
              discardEngineIndexBuild(eng);
              engineIndexProgress = null;
              indexOutput.appendLine('Engine index build was interrupted and auto-restart is unavailable — run "UConnect: Build Engine Index" manually.');
              vscode.window.showWarningMessage('UConnect: engine index build interrupted — see UConnect Index output.');
              refreshAll();
              statusBar.update(getState());
              return;
            }
            if (fin === 'done') {
              engineIndexProgress = null;
              indexOutput.appendLine('Engine index build finished — restarting clangd…');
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
              indexOutput.appendLine('Engine index build failed — last indexer log lines:');
              if (st?.logPath) appendLogTail(st.logPath, 15);
              vscode.window.showWarningMessage('UConnect: engine index build failed — see UConnect Index output.');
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
              // Mirror progress to the output channel, throttled to one
              // line per 30s — the full indexer log stays in indexer.log.
              if (next && !next.paused && next.done > 0 && Date.now() - lastProgressLogAt > 30_000) {
                lastProgressLogAt = Date.now();
                indexOutput.appendLine(`Engine index: ${next.done}/${next.total} TUs indexed (${Math.round((next.done / next.total) * 100)}%)`);
              }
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
    vscode.languages.onDidChangeDiagnostics(() => {
      const missing = new Set<string>();
      for (const [uri, diags] of vscode.languages.getDiagnostics()) {
        for (const d of diags) {
          if (/generated\.h/i.test(d.message) && /file not found|no such file|not found/i.test(d.message)) {
            missing.add(uri.toString());
          }
        }
      }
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

      // Auto-build (debounced, once per missing-file set) so UHT generates
      // .generated.h and the squiggles clear without a manual build.
      if (missing.size === 0) {
        lastGenHeaderSig = null;
      } else if (getConfig().autoBuildOnMissingGeneratedHeader && !isBuilding) {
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
    }),
  );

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
    vscode.languages.registerCodeLensProvider([{ scheme: 'file' }], new UConnectCodeLensProvider()),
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

  const commandDisposables = registerCommands({
    getSnapshot: () => snapshot,
    refresh,
    clangdManager,
    ubtRunner,
    genOutput,
    buildOutput: outputChannel,
    setLastBuildResult: (s) => { lastBuildResult = s; refreshAll(); statusBar.update(getState()); },
    setIsBuilding: (b) => { isBuilding = b; refreshAll(); statusBar.update(getState()); },
    buildDiagnostics,
    addBuildHistory: (entry) => {
      buildHistory.unshift(entry);
      if (buildHistory.length > 5) buildHistory.length = 5;
      refreshAll();
      statusBar.update(getState());
    },
    extensionContext: context,
    indexMonitor,
    indexOutput,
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
  });
  context.subscriptions.push(...commandDisposables, { dispose: () => buildDiagnostics.dispose() });

  indexMonitor.start();

  // Initial refresh — deferred so activation stays fast.
  setTimeout(() => void refresh(), 500);

  // Auto-start clangd once we know there's a compile DB and clangd binary.
  // Deferred further to keep activation snappy on a 4-thread machine.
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
    } catch (e) {
      logger.error('clangd auto-start failed', e);
    }
  }, 2500);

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
