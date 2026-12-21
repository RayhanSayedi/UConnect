import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { Logger } from './core/logger';
import { getConfig, onConfigChanged } from './core/config';
import { getPlatform } from './platform/paths';
import { buildEnvSnapshot, getWorkspaceContext } from './core/environment';
import { EnvSnapshot } from './core/types';
import { ClangdManager } from './clangd/manager';
import { IndexMonitor } from './clangd/indexMonitor';
import { BuildDiagnostics } from './build/diagnostics';
import { BuildHistoryEntry } from './ui/commands';
import { UbtRunner } from './build/ubt';
import { UConnectStatusBar } from './ui/statusbar';
import { UConnectDashboardProvider } from './ui/dashboard';
import { StatusHub } from './ui/hub';
import { UConnectPanelProvider } from './ui/panel';
import { ViewState } from './ui/state';
import { SetupWizard } from './ui/setup/wizard';
import { applyEditorColorScheme } from './theme/editorColors';
import { registerCommands } from './ui/commands';
import { UhtService } from './unreal/uhtRunner';
import { ClassWizard } from './ui/classWizard';
import { registerQuickFix } from './unreal/quickFix';
import { checkUclangdUpdate, downloadUclangd } from './uclangd/binary';
import { uclangdInstallDir } from './uclangd/build/runner';
import { checkRequirements, RequirementCheck } from './toolchain/requirements';
import { probeToolVersion } from './clangd/discovery';
import {
  discardEngineIndexBuild,
  engineIndexBuildProgress,
  finalizeEngineIndexBuild,
  findClangdIndexer,
  findEngineIndexTarget,
  readEngineIndexBuild,
  registerEngineIndex,
  resumeEngineIndexBuild,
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

  // Apply the selected bundled editor color scheme. These are settings-level
  // customizations layered on top of whatever color theme the user has — they
  // only affect code text, never the workbench UI. Re-applied whenever the
  // uconnect.editorColorScheme setting changes; only our own injected rules
  // are ever removed, user rules are preserved.
  try {
    await applyEditorColorScheme(context, getConfig().editorColorScheme);
  } catch (e) {
    logger.warn(`Could not apply editor color scheme: ${e}`);
  }
  context.subscriptions.push(onConfigChanged((e) => {
    if (e.affectsConfiguration('uconnect.editorColorScheme')) {
      applyEditorColorScheme(context, getConfig().editorColorScheme).catch((err) =>
        logger.warn(`Could not apply editor color scheme: ${err}`));
    }
  }));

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
  // StatusHub — single aggregation point for the status bar, its tooltip,
  // and the click QuickPick. Subsystems push pinned entries/events here.
  const hub = new StatusHub();
  const statusBar = new UConnectStatusBar(hub);
  const managedIndexerDir = path.join(context.globalStorageUri.fsPath, 'clangd-indexer');

  let snapshot: EnvSnapshot | null = null;
  let requirements: RequirementCheck[] = [];
  let engineIndexProgress: {
    done: number; total: number; paused?: boolean; phase?: string;
    doneChunks?: number; totalChunks?: number;
    currentChunk?: string | null; chunkDone?: number; chunkTotal?: number;
  } | null = null;
  // Dedupe auto-resume attempts per dead worker — 'interrupted' is returned
  // every tick while the worker stays dead, so without this a failed resume
  // would retry (and warn) every 5s forever.
  let engineIndexAutoResumeKey: string | null = null;
  let lastBuildResult: string | null = null;
  let isBuilding = false;
  let buildingTarget: string | null = null;
  const actionBusy = new Set<string>();
  const buildHistory: BuildHistoryEntry[] = [];
  const notifiedMissingGen = new Set<string>();
  let genHeaderBuildTimer: NodeJS.Timeout | null = null;
  let missingGenTimer: NodeJS.Timeout | null = null;
  let lastGenHeaderSig: string | null = null;
  let dbRefreshRestartTimer: NodeJS.Timeout | null = null;
  let lastEditAt = 0;
  // UClangd update banner state — null unless a newer prebuilt exists and
  // the user hasn't dismissed this remote commit.
  let uclangdUpdate: { remoteCommit?: string; remoteAt?: string } | null = null;
  let uclangdUpdateBusy = false;
  const UC_UPDATE_DISMISS_KEY = 'uconnect.uclangdUpdateDismissed';

  const resolveIndexerPath = () =>
    findClangdIndexer(
      snapshot?.clangd?.path ?? null, getConfig().clangdIndexerPath, managedIndexerDir, getPlatform(),
    );

  const getState = (): ViewState => ({
    snapshot,
    clangdState: clangdManager.getState().state,
    clangdError: clangdManager.getState().lastError,
    uclangdInfo: clangdManager.getUclangdInfo(),
    engineIndexerAvailable: resolveIndexerPath() !== null,
    isBuilding,
    buildConfiguration: getConfig().buildConfiguration,
    buildingTarget,
    lastBuildResult,
    index: indexMonitor.getStatus(),
    buildHistory: [...buildHistory],
    requirements,
    engineIndexBuilding: engineIndexProgress,
    clangdProgress: clangdManager.getWorkProgress(),
    actionBusy: [...actionBusy],
    uclangdUpdate,
    generatedHeaders: uhtService.status(),
  });

  // Side-panel UI — webview dashboard (default) or native tree panel
  // (uconnect.panelStyle='tree', low-resource fallback). package.json `when`
  // clauses show only the view matching the setting.
  const dashboard = new UConnectDashboardProvider(getState, context.workspaceState);
  const panel = new UConnectPanelProvider(getState);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('uconnect.dashboard', dashboard),
    vscode.window.registerTreeDataProvider('uconnect.panel', panel),
  );
  const refreshAll = () => {
    statusBar.update(getState());
    dashboard.push(getState());
    panel.refresh();
  };

  // UClangd update check — compares the install stamp against the release
  // manifest. Result feeds the dashboard banner; dismissal is persisted per
  // remote commit so a newer build re-notifies. In-flight guard keeps the
  // startup + interval calls from stacking.
  let uclangdUpdateCheck: Promise<void> | null = null;
  const refreshUclangdUpdate = (): void => {
    if (uclangdUpdateCheck) return;
    uclangdUpdateCheck = (async () => {
      try {
        const info = await checkUclangdUpdate(uclangdInstallDir(getPlatform()));
        const dismissed = context.globalState.get<string>(UC_UPDATE_DISMISS_KEY);
        const next = info?.available && info.remoteCommit && info.remoteCommit !== dismissed
          ? { remoteCommit: info.remoteCommit, remoteAt: info.remoteAt }
          : null;
        if (JSON.stringify(next) !== JSON.stringify(uclangdUpdate)) {
          uclangdUpdate = next;
          refreshAll();
        }
      } catch { /* manifest fetch is best-effort */ }
      finally { uclangdUpdateCheck = null; }
    })();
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
    notifyClangdFilesChanged: (paths) => clangdManager.notifyFileChanges(paths),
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
  let dashboardAutoShown = false;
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
      } catch (e) {
        logger.error('Environment refresh failed', e);
        vscode.window.showErrorMessage(`UConnect: environment refresh failed: ${e instanceof Error ? e.message : e}`);
      } finally {
        refreshAll();
        statusBar.update(getState());
        refreshInFlight = null;
        // Re-focus the dashboard if it was open previously in this workspace.
        // Retried on every refresh until it fires once — project detection
        // can complete after the first snapshot.
        if (!dashboardAutoShown && snapshot?.project &&
            context.workspaceState.get('uconnect.dashboardWasVisible')) {
          dashboardAutoShown = true;
          setTimeout(() => void dashboard.show(), 600);
        }
      }
    })();
    return refreshInFlight;
  };

  const CLANGD_KEYS = ['uclangdPath', 'clangdBackgroundIndex', 'clangdTidy', 'clangdHeaderInsertion', 'clangdStandard', 'clangdExtraFlags', 'clangdIndexWorkers', 'clangdIndexPriority', 'clangdEngineIncludes', 'clangdEngineStaticIndex', 'clangdIndexerPath'];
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
  let prevClangdState: string | null = null;
  context.subscriptions.push(
    clangdManager.onStateChange(() => {
      const st = clangdManager.getState();
      if (st.state !== prevClangdState) {
        if (st.state === 'error') {
          hub.event('clangd', 'clangd error', { severity: 'error', detail: st.lastError ?? undefined, command: 'uconnect.restartClangd' });
        } else if (st.state === 'running' && prevClangdState && prevClangdState !== 'running') {
          hub.event('clangd', 'clangd started', { severity: 'ok' });
        } else if (st.state === 'stopped' && prevClangdState === 'running') {
          hub.event('clangd', 'clangd stopped', { severity: 'info' });
        }
        prevClangdState = st.state;
      }
      refreshAll();
      statusBar.update(getState());
    }),
    indexMonitor.onChange(() => {
      refreshAll();
      statusBar.update(getState());
    }),
    // clangd workDone progress (background indexing) → StatusHub pinned
    // entry + dashboard state. The built-in VS Code progress UI is
    // suppressed by the languageclient middleware — everything lives here.
    clangdManager.onWorkDoneProgress((p) => {
      const pct = p.percentage !== undefined ? ` ${Math.round(p.percentage)}%` : '';
      const eta = p.etaMs !== undefined && p.etaMs > 0 && p.etaMs < 3600000
        ? ` · ~${Math.max(1, Math.ceil(p.etaMs / 1000))}s left` : '';
      const title = (p.title ?? 'clangd').toLowerCase();
      if (p.kind === 'end') {
        hub.remove('clangd-progress');
        hub.event('clangd', `${title} finished`, { severity: 'ok', ttlMs: 15000 });
      } else {
        const msg = p.message ? ` — ${p.message}` : '';
        hub.upsert({
          id: 'clangd-progress',
          source: 'clangd',
          severity: 'busy',
          text: `${title}${pct}${eta}${msg}`.slice(0, 120),
          detail: [p.title, p.message, p.percentage !== undefined ? `${Math.round(p.percentage)}%` : '',
            p.etaMs ? `ETA ~${Math.ceil(p.etaMs / 1000)}s` : ''].filter(Boolean).join('\n'),
        });
      }
      refreshAll();
      statusBar.update(getState());
    }),
    { dispose: () => indexMonitor.stop() },    // Watch detached engine-index builds: progress + finalize on exit.
    // Runs even for builds started before a VS Code restart. The build is
    // chunked + checkpointed: pause persists desiredState before SIGSTOP,
    // resume relaunches the driver which skips committed chunks, and an
    // interrupted worker (reboot/crash) auto-resumes from the last chunk.
    (() => {
      const registryDir = context.globalStorageUri.fsPath;

      const resolveIndexer = resolveIndexerPath;

      const timer = setInterval(() => {
        void (async () => {
          try {
            // Keep the registry warm so control commands can find this
            // engine even while the env snapshot is still null.
            if (snapshot?.engine) registerEngineIndex(snapshot.engine, registryDir);
            const eng = findEngineIndexTarget(snapshot?.engine ?? null, registryDir);
            if (!eng) {
              if (engineIndexProgress) {
                engineIndexProgress = null;
                refreshAll();
                statusBar.update(getState());
              }
              return;
            }
            const st = readEngineIndexBuild(eng);
            const fin = finalizeEngineIndexBuild(eng);
            if (fin !== 'interrupted') engineIndexAutoResumeKey = null;

            if (fin === 'interrupted') {
              // Worker died while desiredState=running (reboot, crash,
              // SIGKILL). Resume from committed chunks — cheap now. Attempt
              // once per dead worker; a persistent failure waits for the
              // user instead of retrying every tick.
              const key = `${st?.pid ?? 0}:${st?.procStartTicks ?? ''}`;
              if (engineIndexAutoResumeKey === key) {
                refreshAll();
                statusBar.update(getState());
                return;
              }
              engineIndexAutoResumeKey = key;
              const res = await resumeEngineIndexBuild(eng, { resolveIndexer, auto: true });
              if (res.ok) {
                clangdManager.logLine(`UConnect: engine index worker interrupted — resumed from committed chunks (restarts ${res.state.restarts}).`);
                hub.event('engine-index', 'Engine index resumed after interruption',
                  { severity: 'warn', detail: 'continuing from last committed chunk' });
              } else {
                clangdManager.logLine(`UConnect: engine index auto-resume failed — ${res.message}`);
                hub.event('engine-index', 'Engine index auto-resume failed', { severity: 'error', detail: res.message });
                vscode.window.showWarningMessage(`UConnect: engine index could not auto-resume — ${res.message}`);
              }
              refreshAll();
              statusBar.update(getState());
              return;
            }
            if (fin === 'done') {
              engineIndexProgress = null;
              clangdManager.logLine('UConnect: engine index build finished — restarting clangd.');
              hub.event('engine-index', 'Engine index build finished', { severity: 'ok', detail: 'clangd restarting…' });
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
              clangdManager.logLine(`UConnect: engine index build failed — ${st?.error ?? 'unknown'} — full log: ${st?.paths.logPath ?? 'indexer.log'}`);
              hub.event('engine-index', 'Engine index build failed', { severity: 'error', detail: st?.error ?? st?.paths.logPath ?? 'indexer.log', command: 'uconnect.openLogs' });
              vscode.window.showWarningMessage('UConnect: engine index build failed — see UConnect clangd output for details.');
              refreshAll();
              statusBar.update(getState());
              return;
            }
            const prog = engineIndexBuildProgress(eng);
            const next = prog ? {
              done: prog.done, total: prog.total, paused: prog.paused, phase: prog.phase,
              doneChunks: prog.doneChunks, totalChunks: prog.totalChunks,
              currentChunk: prog.currentChunk, chunkDone: prog.chunkDone, chunkTotal: prog.chunkTotal,
            } : null;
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

  const commandDisposables = registerCommands({
    getSnapshot: () => snapshot,
    refresh,
    clangdManager,
    ubtRunner,
    buildOutput: ubtRunner.channel,
    mainLogChannel: outputChannel,
    setLastBuildResult: (s) => { lastBuildResult = s; refreshAll(); statusBar.update(getState()); },
    hub,
    setIsBuilding: (b: boolean, target?: string) => {
      isBuilding = b;
      buildingTarget = b ? (target ?? null) : null;
      void vscode.commands.executeCommand('setContext', 'uconnect.isBuilding', b);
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
      hub.event('build', `Build ${entry.result}: ${entry.target}`,
        {
          severity: entry.result === 'success' ? 'ok' : entry.result === 'failed' ? 'error' : 'warn',
          detail: `${entry.config} · ${Math.max(1, Math.round(entry.durationMs / 1000))}s`,
          command: 'uconnect.openLogs',
        });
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
    regenerateGeneratedHeaders: () => uhtService.runNow(),
    setActionBusy: (id, busy) => {
      if (busy) actionBusy.add(id); else actionBusy.delete(id);
      refreshAll();
      statusBar.update(getState());
    },
  });
  context.subscriptions.push(...commandDisposables, { dispose: () => buildDiagnostics.dispose() });

  context.subscriptions.push(
    vscode.commands.registerCommand('uconnect.togglePanelStyle', async () => {
      const cfg = vscode.workspace.getConfiguration('uconnect');
      const next = cfg.get<string>('panelStyle', 'webview') === 'webview' ? 'tree' : 'webview';
      await cfg.update('panelStyle', next, vscode.ConfigurationTarget.Global);
      vscode.window.showInformationMessage(
        next === 'tree'
          ? 'UConnect: switched to native panel (low resource). Reload if the view does not update.'
          : 'UConnect: switched to webview dashboard.',
      );
    }),
    vscode.commands.registerCommand('uconnect.dashboardSettings', () =>
      vscode.commands.executeCommand('uconnect.openExtensionSettings')),
  );

  indexMonitor.start();

  // First-run setup wizard: picks the clangd backend — UClangd source
  // build (default), custom path, managed download, or stock clangd.
  const setupWizard = new SetupWizard({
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
    stopClangd: async () => {
      await clangdManager.stop();
    },
  });
  context.subscriptions.push(
    vscode.commands.registerCommand('uconnect.openSetup', () => {
      setupWizard.show();
    }),
    // Dashboard banner actions: install the newer prebuilt in place, or
    // dismiss the notice for this remote commit only.
    vscode.commands.registerCommand('uconnect.updateUclangd', async () => {
      if (uclangdUpdateBusy) return;
      // A running clangd-indexer locks its binary in the same install dir.
      if (engineIndexProgress) {
        vscode.window.showWarningMessage(
          'UConnect: an engine index build is running — pause or stop it before updating UClangd.');
        return;
      }
      uclangdUpdateBusy = true;
      actionBusy.add('uclangd-update');
      refreshAll();
      const platform = getPlatform();
      const abort = new AbortController();
      let clangdStopped = false;
      let resultTag: string | null = null;
      let failure: string | null = null;
      try {
        resultTag = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'UConnect: updating UClangd', cancellable: true },
          async (progress, token) => {
            token.onCancellationRequested(() => abort.abort());
            const result = await downloadUclangd(platform, uclangdInstallDir(platform),
              (m) => progress.report({ message: m }), undefined, abort.signal,
              { onBeforeInstall: async () => { clangdStopped = true; await clangdManager.stop(); } });
            return result.tag;
          },
        );
      } catch (e) {
        failure = e instanceof Error ? e.message : String(e);
        if (failure !== 'cancelled') logger.error('uclangd update failed', e);
      }
      // clangd was stopped only for the bin/+lib/ merge — bring it back
      // whether the install succeeded, failed, or was cancelled.
      if (clangdStopped) {
        const snap = snapshot;
        if (snap?.clangd) {
          await clangdManager.restart({
            clangd: snap.clangd, config: getConfig(), compDb: snap.compDb, engine: snap.engine,
          }).catch((err) => logger.warn('clangd restart after UClangd update failed', err));
        }
      }
      if (resultTag) {
        await refresh().catch(() => undefined);
        vscode.window.showInformationMessage(`UConnect: UClangd updated (${resultTag}).`);
      } else if (failure && failure !== 'cancelled') {
        vscode.window.showErrorMessage(`UConnect: UClangd update failed — ${failure}`);
      }
      uclangdUpdateBusy = false;
      actionBusy.delete('uclangd-update');
      refreshUclangdUpdate();
      refreshAll();
    }),
    vscode.commands.registerCommand('uconnect.dismissUclangdUpdate', async () => {
      const commit = uclangdUpdate?.remoteCommit;
      if (!commit) return;
      await context.globalState.update(UC_UPDATE_DISMISS_KEY, commit);
      uclangdUpdate = null;
      refreshAll();
    }),
  );

  // Check for a newer UClangd prebuilt once shortly after activation, then
  // every 2 h — a single manifest fetch, so cheap enough to keep live.
  setTimeout(() => refreshUclangdUpdate(), 3000);
  const updateCheckTimer = setInterval(() => refreshUclangdUpdate(), 2 * 60 * 60 * 1000);
  context.subscriptions.push({ dispose: () => clearInterval(updateCheckTimer) });

  // Quick fixes for unknown type names: "Add #include" (via clangd index)
  // and "Add forward declaration" (reconstructed from the defining header).
  context.subscriptions.push(
    registerQuickFix(
      () => clangdManager.getState().client,
      () => snapshot as never,
    ),
  );

  // Add C++ Class wizard — generates real UE classes via the engine's own
  // templates. Triggered from the dashboard Source tree context menu or
  // the command palette (optional dir arg = target folder).
  const classWizard = new ClassWizard({
    getSnapshot: () => snapshot as never,
    refresh,
    onClassCreated: (headerPath, cppPath) => {
      // New UCLASS headers need UHT (.generated.h) — kick the staleness
      // watcher so regeneration starts without waiting for an edit.
      uhtService.onHeaderChanged(headerPath);
      clangdManager.notifyFileChanges([headerPath, cppPath]);
      // Refresh the dashboard Source tree so the new files appear, then
      // flash them so they're easy to spot in the tree.
      dashboard.refreshSource();
      dashboard.flashFiles([headerPath, cppPath]);
    },
  });
  context.subscriptions.push(
    vscode.commands.registerCommand('uconnect.addClass', (dirPath?: string) => {
      const snap = snapshot;
      const dir = typeof dirPath === 'string' && dirPath
        ? dirPath
        : snap?.project ? path.join(snap.project.projectDir, 'Source') : '';
      void classWizard.show(dir);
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
    // Refresh independently — a failed env scan must not suppress the setup
    // wizard (the whole point of first run is that detection may be broken).
    try {
      await refresh();
    } catch (e) {
      logger.error('initial environment refresh failed', e);
    }
    const snap = snapshot;
    try {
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
    // First run: offer the setup wizard (UClangd etc.) — but only when a
    // clangd backend is actually missing. A detected UClangd (or any
    // configured backend) means setup needs no attention, so don't
    // re-open on every reload just because the wizard was never finished.
    const needsBackend = !snap?.clangd || snap.clangd.kind !== 'uclangd';
    if (!SetupWizard.isDone(context) && needsBackend) {
      setupWizard.show();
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
