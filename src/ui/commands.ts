import * as vscode from 'vscode';
import * as fs from 'fs';
import { spawn } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import { EnvSnapshot, EngineInfo } from '../core/types';
import { getConfig, UConnectConfig } from '../core/config';
import { getWorkspaceContext, setSelectedEnginePath, workspaceFileFolderPaths } from '../core/environment';
import { getPlatform } from '../platform/paths';
import { defaultEngineSearchRoots, discoverEngines } from '../unreal/engine';
import { generateCompilationDatabase } from '../compdb/generate';
import { ClangdManager } from '../clangd/manager';
import { installManagedClangdIndexer } from '../clangd/install';
import { IndexMonitor } from '../clangd/indexMonitor';
import { probeToolVersion } from '../clangd/discovery';
import {
  detectEngineIndex,
  discardEngineIndexBuild,
  findClangdIndexer,
  findEngineIndexTarget,
  readEngineIndexBuild,
  registerEngineIndex,
  resumeEngineIndexBuild,
  startEngineIndexBuild,
  engineIndexBuildActive,
  pauseEngineIndexBuild,
  stopEngineIndexBuild,
} from '../index/engineIndex';
import { UbtRunner, pickTarget } from '../build/ubt';
import { ensureLinuxLaunchConfig } from '../unreal/launchConfig';
import { BuildDiagnostics } from '../build/diagnostics';
import { Logger } from '../core/logger';
import { StatusHub } from './hub';
import { applyEditorColorScheme, EDITOR_COLOR_SCHEMES, EditorColorScheme } from '../theme/editorColors';

const log = new Logger('commands');

export interface CommandContext {
  getSnapshot: () => EnvSnapshot | null;
  refresh: () => Promise<void>;
  clangdManager: ClangdManager;
  ubtRunner: UbtRunner;
  buildOutput: vscode.OutputChannel;
  /** The main "UConnect" log channel (Logger global sink). */
  mainLogChannel: vscode.OutputChannel;
  setLastBuildResult: (s: string | null) => void;
  setIsBuilding: (b: boolean, target?: string) => void;
  setBuildCardHidden?: (hidden: boolean) => void;
  buildDiagnostics: BuildDiagnostics;
  addBuildHistory: (entry: BuildHistoryEntry) => void;
  extensionContext: vscode.ExtensionContext;
  indexMonitor: IndexMonitor;
  managedIndexerDir: string;
  setEngineIndexProgress: (p: { done: number; total: number; paused?: boolean; phase?: string } | null) => void;
  getEngineIndexProgress?: () => { done: number; total: number; paused?: boolean; phase?: string } | null;
  regenerateGeneratedHeaders: () => Promise<{ ran: boolean; detail: string }>;
  /** Dashboard action ids currently busy — drives button spinners. */
  setActionBusy?: (id: string, busy: boolean) => void;
  /** Status aggregation hub — status bar, tooltip, and quick pick read from it. */
  hub: StatusHub;
}

export interface BuildHistoryEntry {
  target: string;
  config: string;
  result: 'success' | 'failed' | 'cancelled';
  durationMs: number;
  at: number;
}

async function ensureProjectAndEngine(ctx: CommandContext): Promise<{ snap: EnvSnapshot; config: UConnectConfig } | null> {
  const snap = ctx.getSnapshot();
  if (!snap?.project) {
    vscode.window.showWarningMessage('UConnect: no Unreal project detected in this workspace.');
    return null;
  }
  if (!snap.engine) {
    vscode.window.showWarningMessage('UConnect: no Unreal Engine resolved. Use "UConnect: Select Unreal Engine".');
    return null;
  }
  return { snap, config: getConfig() };
}

export function registerCommands(ctx: CommandContext): vscode.Disposable[] {
  const disposables: vscode.Disposable[] = [];

  disposables.push(vscode.commands.registerCommand('uconnect.refreshEnvironment', async () => {
    await ctx.refresh();
    vscode.window.showInformationMessage('UConnect: environment refreshed.');
  }));

  disposables.push(vscode.commands.registerCommand('uconnect.selectEngine', async () => {
    const config = getConfig();
    const { platform } = getWorkspaceContext();
    const roots = [...workspaceFileFolderPaths(), ...defaultEngineSearchRoots(platform), ...config.engineSearchPaths];
    if (config.preferredEnginePath) roots.unshift(config.preferredEnginePath);
    const engines = discoverEngines(roots, platform);
    if (engines.length === 0) {
      vscode.window.showWarningMessage('UConnect: no Unreal Engine installations found. Add paths via "uconnect.engineSearchPaths" setting.');
      return;
    }
    const items = engines.map((e) => ({
      label: `UE ${e.version}`,
      description: e.rootPath,
      detail: `Discovery: ${e.source}`,
      engine: e,
    }));
    items.push({ label: '$(clear) Clear selection (auto-detect)', description: '', detail: '', engine: null as unknown as EngineInfo });
    const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Select Unreal Engine installation' });
    if (!picked) return;
    const engine = (picked as { engine: EngineInfo | null }).engine;
    await setSelectedEnginePath(ctx.extensionContext, engine ? engine.rootPath : null);
    await ctx.refresh();
  }));

  disposables.push(vscode.commands.registerCommand('uconnect.selectColorScheme', async () => {
    const current = getConfig().editorColorScheme;
    const picked = await vscode.window.showQuickPick(
      EDITOR_COLOR_SCHEMES.map((s) => ({
        label: s.label,
        description: s.id === current ? '(current)' : s.description,
        scheme: s.id,
      })),
      { placeHolder: 'Select editor code color scheme' });
    if (!picked) return;
    const scheme = (picked as { scheme: EditorColorScheme }).scheme;
    await vscode.workspace.getConfiguration('uconnect')
      .update('editorColorScheme', scheme, vscode.ConfigurationTarget.Global);
    await applyEditorColorScheme(ctx.extensionContext, scheme);
  }));

  disposables.push(vscode.commands.registerCommand('uconnect.generateCompilationDatabase', async () => {
    const ensured = await ensureProjectAndEngine(ctx);
    if (!ensured) return;
    const { snap, config } = ensured;
    const project = snap.project!;
    const engine = snap.engine!;
    const proceed = await vscode.window.showWarningMessage(
      `Run Unreal project file generation for "${project.name}"? This executes GenerateProjectFiles.sh and writes files under the project's .vscode/ directory.`,
      { modal: true },
      'Generate'
    );
    if (proceed !== 'Generate') return;
    try {
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'UConnect: generating project files…', cancellable: true },
        async (_progress, token) => generateCompilationDatabase(engine, project, ctx.buildOutput, token),
      );
      if (result.success) {
        vscode.window.showInformationMessage('UConnect: project files generated. Refreshing environment…');
        await ctx.refresh();
      } else {
        vscode.window.showErrorMessage(`UConnect: GenerateProjectFiles failed (exit ${result.exitCode}). See "UConnect Build" output.`);
      }
    } catch (e) {
      vscode.window.showErrorMessage(`UConnect: generation failed: ${e instanceof Error ? e.message : e}`);
    }
  }));

  disposables.push(vscode.commands.registerCommand('uconnect.restartClangd', async () => {
    const snap = ctx.getSnapshot();
    if (!snap?.clangd) {
      vscode.window.showWarningMessage('UConnect: clangd not detected.');
      return;
    }
    try {
      await ctx.clangdManager.stop();
      await maybeStartClangd(ctx);
      vscode.window.showInformationMessage('UConnect: clangd restarted.');
    } catch (e) {
      vscode.window.showErrorMessage(`UConnect: failed to restart clangd: ${e instanceof Error ? e.message : e}`);
    }
  }));

  disposables.push(vscode.commands.registerCommand('uconnect.clangdStatus', async () => {
    const snap = ctx.getSnapshot();
    const { state, lastError } = ctx.clangdManager.getState();
    const lines = [
      `State: ${state}`,
      snap?.clangd ? `Binary: ${snap.clangd.path}` : 'Binary: not detected',
      snap?.clangd ? `Version: ${snap.clangd.version}` : '',
      snap?.clangd?.managed ? 'Managed: yes' : 'Managed: no',
      lastError ? `Last error: ${lastError}` : '',
      snap?.compDb ? `Compile DB: ${snap.compDb.path}` : 'Compile DB: none',
    ].filter(Boolean).join('\n');
    vscode.window.showInformationMessage(`UConnect clangd\n${lines}`);
  }));

  disposables.push(vscode.commands.registerCommand('uconnect.buildEditor', () => runBuild(ctx, 'editor', 'build-editor')));
  disposables.push(vscode.commands.registerCommand('uconnect.buildGame', () => runBuild(ctx, 'game', 'build-game')));

  disposables.push(vscode.commands.registerCommand('uconnect.cancelBuild', async () => {
    if (!ctx.ubtRunner.isBuilding) {
      vscode.window.showInformationMessage('UConnect: no build is running.');
      return;
    }
    vscode.window.setStatusBarMessage('UConnect: cancelling build…', 3000);
    await ctx.ubtRunner.cancel();
  }));

  disposables.push(vscode.commands.registerCommand('uconnect.hideBuildCard', () => {
    ctx.setBuildCardHidden?.(true);
  }));

  disposables.push(vscode.commands.registerCommand('uconnect.openExtensionSettings', () =>
    // Derive the extension id from the running instance — the publisher was
    // renamed (uconnect-dev → rayhansayedi), hardcoding breaks the filter.
    vscode.commands.executeCommand('workbench.action.openSettings',
      `@ext:${ctx.extensionContext.extension.id}`)));

  disposables.push(vscode.commands.registerCommand('uconnect.buildAndLaunchEditor', async () => {
    ctx.setActionBusy?.('build-launch', true);
    try {
      if (await runBuild(ctx, 'editor', 'build-launch')) {
        await launchProjectEditor(ctx);
      }
    } finally {
      ctx.setActionBusy?.('build-launch', false);
    }
  }));
  disposables.push(vscode.commands.registerCommand('uconnect.launchEditor', async () => {
    ctx.setActionBusy?.('launch-editor', true);
    try {
      await launchProjectEditor(ctx);
    } finally {
      // Keep the spinner visible briefly — launch is near-instant but the
      // user asked for visible feedback on the button.
      setTimeout(() => ctx.setActionBusy?.('launch-editor', false), 1200);
    }
  }));
  // Shown in the editor title bar while a build runs (replaces the action
  // buttons via the uconnect.isBuilding when-clause).
  disposables.push(vscode.commands.registerCommand('uconnect.buildBusy', () => {
    vscode.window.showInformationMessage('UConnect: a build is already in progress.');
  }));
  disposables.push(vscode.commands.registerCommand('uconnect.buildMenu', () => showBuildMenu(ctx)));

  disposables.push(vscode.commands.registerCommand('uconnect.buildEngineIndex', async () => {
    const ensured = await ensureProjectAndEngine(ctx);
    if (!ensured) return;
    const { snap, config } = ensured;
    const engine = snap.engine!;
    const platform = getPlatform();
    const registryDir = ctx.extensionContext.globalStorageUri.fsPath;

    const existingState = readEngineIndexBuild(engine);
    if (existingState && existingState.status !== 'ready') {
      // A resumable build exists — offer Resume vs Rebuild.
      const pct = existingState.headerCount > 0
        ? ` (${Math.round((100 * existingState.doneHeaders) / existingState.headerCount)}% done)`
        : '';
      const pick = await vscode.window.showWarningMessage(
        `An engine index build already exists${pct}.\n\n` +
        `Status: ${existingState.status} — ${existingState.doneHeaders}/${existingState.headerCount} headers committed in ${existingState.doneChunks}/${existingState.totalChunks} chunks.\n\n` +
        'Resume continues from the last committed chunk — it does NOT start over.',
        { modal: true },
        'Resume', 'Rebuild', 'Cancel',
      );
      if (pick === 'Cancel' || !pick) return;
      if (pick === 'Resume') {
        const res = await resumeEngineIndexBuild(engine, {
          resolveIndexer: () => findClangdIndexer(
            snap.clangd?.path ?? null, config.clangdIndexerPath, ctx.managedIndexerDir, platform,
          ),
        });
        if (res.ok) {
          vscode.window.showInformationMessage(`UConnect: ${res.message}`);
        } else {
          vscode.window.showErrorMessage(`UConnect: ${res.message}`);
        }
        return;
      }
      // Rebuild: discard all committed chunks and start fresh.
      discardEngineIndexBuild(engine);
    } else if (engineIndexBuildActive(engine)) {
      vscode.window.showInformationMessage('UConnect: an engine index build is already running — track it in the Indexing panel.');
      return;
    }

    const indexer = findClangdIndexer(
      snap.clangd?.path ?? null, config.clangdIndexerPath, ctx.managedIndexerDir, platform,
    );
    if (!indexer) {
      const install = await vscode.window.showWarningMessage(
        'UConnect: clangd-indexer not found — it is required to build the engine index. Install it now?',
        'Install clangd-indexer', 'Cancel',
      );
      if (install === 'Install clangd-indexer') {
        await vscode.commands.executeCommand('uconnect.installClangdIndexer');
      }
      return;
    }

    const existing = detectEngineIndex(engine);
    const proceed = await vscode.window.showWarningMessage(
      `Build the shared engine index for UE ${engine.version}?\n\n` +
      'This runs clangd-indexer over ~28k engine headers in resumable chunks — ' +
      'it can take HOURS on first build. It runs at low priority and the result ' +
      'is shared by every project on this engine.\n\n' +
      'For faster builds, open Settings and increase "UConnect › Clangd Index Workers" ' +
      '(uconnect.clangdIndexWorkers) to match your CPU cores.\n\n' +
      'Progress is checkpointed per chunk: pausing, VS Code restarts, PC ' +
      'reboots and crashes all resume from the last committed chunk.',
      { modal: true },
      existing.state === 'ready' ? 'Rebuild' : 'Build',
    );
    if (!proceed) return;

    const indexerVersion = await probeToolVersion(indexer).catch(() => null);
    ctx.clangdManager.logLine(`UConnect: building engine index for ${engine.rootPath} (UE ${engine.version})`);
    ctx.clangdManager.logLine(`UConnect: indexer — ${indexer} (${indexerVersion ?? 'unknown version'})`);
    log.info(`Building engine index for ${engine.rootPath} (UE ${engine.version})`);

    try {
      registerEngineIndex(engine, registryDir);
      // Detached chunked build — survives VS Code restarts and resumes
      // from committed chunks; a watcher in extension.ts tracks progress.
      startEngineIndexBuild(engine, indexer, indexerVersion, platform, config, snap.project?.projectDir ?? null, { registryDir });
      ctx.clangdManager.logLine('UConnect: engine index build started — resumable across restarts; progress in the Indexing panel.');
      log.info('Engine index build started (detached, chunked)');
      vscode.window.showInformationMessage('UConnect: engine index build started (resumable, runs in background).');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      vscode.window.showErrorMessage(`UConnect: engine index build failed to start: ${msg}`);
    }
  }));

  // Resolve the engine that owns an index build WITHOUT depending on the
  // env snapshot — after a cold VS Code restart getSnapshot() is null until
  // buildEnvSnapshot() finishes, which is what made Resume silently no-op.
  const indexControlEngine = () =>
    findEngineIndexTarget(ctx.getSnapshot()?.engine ?? null, ctx.extensionContext.globalStorageUri.fsPath);

  const resolveIndexerForResume = (engine: EngineInfo) => {
    const snap = ctx.getSnapshot();
    const platform = getPlatform();
    return findClangdIndexer(
      snap?.clangd?.path ?? null, getConfig().clangdIndexerPath, ctx.managedIndexerDir, platform,
    );
  };

  disposables.push(vscode.commands.registerCommand('uconnect.pauseEngineIndex', async () => {
    const engine = indexControlEngine();
    if (!engine) {
      vscode.window.showWarningMessage('UConnect: no engine index build found.');
      return;
    }
    const res = await pauseEngineIndexBuild(engine);
    if (res.ok) {
      vscode.window.setStatusBarMessage(`UConnect: ${res.message}`, 3000);
    } else {
      vscode.window.showWarningMessage(`UConnect: ${res.message}`);
    }
  }));

  disposables.push(vscode.commands.registerCommand('uconnect.resumeEngineIndex', async () => {
    const engine = indexControlEngine();
    if (!engine) {
      vscode.window.showWarningMessage('UConnect: no engine index build found.');
      return;
    }
    const res = await resumeEngineIndexBuild(engine, { resolveIndexer: () => resolveIndexerForResume(engine) });
    if (res.ok) {
      vscode.window.setStatusBarMessage(`UConnect: ${res.message}`, 4000);
    } else {
      vscode.window.showErrorMessage(`UConnect: ${res.message}`);
    }
  }));

  disposables.push(vscode.commands.registerCommand('uconnect.stopEngineIndex', async () => {
    const engine = indexControlEngine();
    if (!engine) {
      vscode.window.showWarningMessage('UConnect: no engine index build found.');
      return;
    }
    const st = readEngineIndexBuild(engine);
    if (!st || st.status === 'ready') return;
    const proceed = await vscode.window.showWarningMessage(
      'Stop the engine index build?\n\n' +
      `Committed chunks (${st.doneChunks}/${st.totalChunks}) are KEPT — Resume or Build continues where it stopped.\n\n` +
      'Use Rebuild (Build Engine Index → Rebuild) to discard all progress.',
      { modal: true },
      'Stop Build',
    );
    if (proceed !== 'Stop Build') return;
    const res = await stopEngineIndexBuild(engine);
    if (res.ok) {
      vscode.window.setStatusBarMessage(`UConnect: ${res.message}`, 4000);
    } else {
      vscode.window.showWarningMessage(`UConnect: ${res.message}`);
    }
  }));

  disposables.push(vscode.commands.registerCommand('uconnect.rebuildGameIndex', async () => {
    const dir = ctx.indexMonitor.getIndexDir();
    if (!dir) {
      vscode.window.showWarningMessage('UConnect: no compilation database directory to clear.');
      return;
    }
    const proceed = await vscode.window.showWarningMessage(
      'Delete all clangd index shards and restart clangd? The project index will be rebuilt from scratch (fast for game code only).',
      { modal: false },
      'Rebuild',
    );
    if (proceed !== 'Rebuild') return;
    const removed = await ctx.indexMonitor.clear();
    const snap = ctx.getSnapshot();
    if (snap?.clangd) {
      await ctx.clangdManager.restart({
        clangd: snap.clangd,
        config: getConfig(),
        compDb: snap.compDb,
        engine: snap.engine,
      }).catch((e) => log.error('clangd restart after index clear failed', e));
    }
    vscode.window.showInformationMessage(`UConnect: cleared ${removed} index shards; clangd restarted.`);
  }));

  disposables.push(vscode.commands.registerCommand('uconnect.regenerateGeneratedHeaders', async () => {
    ctx.setActionBusy?.('regen-uht', true);
    try {
      const result = await ctx.regenerateGeneratedHeaders();
      if (!result.ran) {
        ctx.hub.event('uht', 'UHT regeneration did not run', { severity: 'warn', detail: result.detail });
        vscode.window.showWarningMessage(`UConnect: UHT did not run — ${result.detail}`);
        return;
      }
      ctx.hub.event('uht', 'Generated headers regenerated (UHT)', { severity: 'ok', detail: result.detail });
      vscode.window.showInformationMessage(`UConnect: ${result.detail}. clangd will refresh once you are idle.`);
      await ctx.refresh();
    } finally {
      ctx.setActionBusy?.('regen-uht', false);
    }
  }));

  disposables.push(vscode.commands.registerCommand('uconnect.installClangdIndexer', async () => {
    const platform = getPlatform();
    interface IndexerPick extends vscode.QuickPickItem { id: string }
    const picks: IndexerPick[] = [
      {
        id: 'managed',
        label: '$(cloud-download) Managed download',
        description: 'Download indexing tools (~200 MB) into UConnect storage',
        detail: `Latest clangd release from GitHub → ${ctx.managedIndexerDir}`,
      },
      {
        id: 'user',
        label: '$(terminal-linux) Install for current user',
        description: '~/.local — no sudo required',
        detail: platform.isLinux
          ? 'Extracts to ~/.local/opt/uconnect-clangd-indexer + symlinks ~/.local/bin/clangd-indexer'
          : 'Not supported on this platform',
      },
      {
        id: 'instructions',
        label: '$(info) Install instructions',
        description: 'Use your system package manager',
      },
    ];
    const picked = await vscode.window.showQuickPick(picks, { placeHolder: 'Install clangd-indexer' });
    if (!picked) return;

    if (picked.id === 'instructions') {
      const hint = platform.isLinux
        ? 'Linux: sudo pacman -S clang-tools-extra (Arch) · sudo apt install clang-tools (Debian/Ubuntu)\nOr download clangd_indexing_tools-*.zip from https://github.com/clangd/clangd/releases'
        : platform.isMac
          ? 'macOS: brew install llvm (provides clangd-indexer)'
          : 'Windows: download LLVM/clangd binaries including clangd-indexer';
      vscode.window.showInformationMessage(`UConnect: clangd-indexer install\n\n${hint}`, { modal: true });
      return;
    }

    const targetDir = picked.id === 'managed'
      ? ctx.managedIndexerDir
      : path.join(os.homedir(), '.local', 'opt', 'uconnect-clangd-indexer');

    try {
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'UConnect: downloading clangd-indexer…', cancellable: false },
        (progress) => installManagedClangdIndexer(targetDir, undefined, (p) => {
          if (p.total) {
            const pct = Math.round((p.received / p.total) * 100);
            progress.report({ message: `${pct}%` });
          }
        }),
      );
      if (picked.id === 'user') {
        // Symlink into ~/.local/bin so PATH discovery finds it.
        const binDir = path.join(os.homedir(), '.local', 'bin');
        fs.mkdirSync(binDir, { recursive: true });
        const link = path.join(binDir, 'clangd-indexer');
        try { fs.rmSync(link, { force: true }); } catch { /* ignore */ }
        fs.symlinkSync(result.path, link);
        log.info(`Symlinked ${link} -> ${result.path}`);
      }
      vscode.window.showInformationMessage(`UConnect: clangd-indexer installed (${result.version}).`);
      await ctx.refresh();
    } catch (e) {
      vscode.window.showErrorMessage(`UConnect: clangd-indexer install failed: ${e instanceof Error ? e.message : e}`);
    }
  }));

  disposables.push(vscode.commands.registerCommand('uconnect.openLogs', (channelName?: string) => {
    // Reveal the real channel instances — creating a same-named channel can
    // produce an empty duplicate (e.g. 'UConnect clangd' is a LogOutputChannel).
    const channels: Array<{ name: string; ch: vscode.OutputChannel }> = [
      { name: 'UConnect', ch: ctx.mainLogChannel },
      { name: 'UConnect clangd', ch: ctx.clangdManager.logChannel },
      { name: 'UConnect Build', ch: ctx.ubtRunner.channel },
    ];
    if (channelName) {
      channels.find((c) => c.name === channelName)?.ch.show();
      return;
    }
    vscode.window.showQuickPick(
      channels.map((c) => ({ label: c.name })),
      { placeHolder: 'Select log channel' },
    ).then((n) => {
      if (n) channels.find((c) => c.name === n.label)?.ch.show();
    });
  }));

  disposables.push(vscode.commands.registerCommand('uconnect.showDiagnostics', async () => {
    const snap = ctx.getSnapshot();
    if (!snap) {
      vscode.window.showInformationMessage('UConnect: environment not yet computed.');
      return;
    }
    if (snap.issues.length === 0) {
      vscode.window.showInformationMessage('UConnect: no environment issues detected.');
      return;
    }
    const picks = snap.issues.map((i, idx) => ({
      label: `[${i.severity}] ${i.message}`,
      issue: i,
      idx,
    }));
    const picked = await vscode.window.showQuickPick(picks, { placeHolder: 'UConnect diagnostics' });
    if (picked?.issue.actionCommand) {
      vscode.commands.executeCommand(picked.issue.actionCommand);
    }
  }));

  disposables.push(vscode.commands.registerCommand('uconnect.showQuickPick', async () => {
    // The status-bar click opens the StatusHub overview: live entries grouped
    // by severity, recent runtime events, then the action commands.
    await ctx.hub.show([
      { label: '$(refresh) Refresh Environment', command: 'uconnect.refreshEnvironment' },
      { label: '$(folder-opened) Select Unreal Engine', command: 'uconnect.selectEngine' },
      { label: '$(database) Generate Compilation Database', command: 'uconnect.generateCompilationDatabase' },
      { label: '$(debug-restart) Restart clangd', command: 'uconnect.restartClangd' },
      { label: '$(database) Build Engine Index', command: 'uconnect.buildEngineIndex' },
      { label: '$(refresh) Rebuild Game Index', command: 'uconnect.rebuildGameIndex' },
      { label: '$(tools) Build Editor', command: 'uconnect.buildEditor' },
      { label: '$(tools) Build Game', command: 'uconnect.buildGame' },
      { label: '$(output) Open Logs', command: 'uconnect.openLogs' },
      { label: '$(list-unordered) Show Diagnostics', command: 'uconnect.showDiagnostics' },
    ]);
  }));

  return disposables;
}

async function maybeStartClangd(ctx: CommandContext): Promise<void> {
  const snap = ctx.getSnapshot();
  if (!snap?.clangd) return;
  // Only auto-start when a compile DB exists or user explicitly restarts.
  await ctx.clangdManager.start({
    clangd: snap.clangd,
    config: getConfig(),
    compDb: snap.compDb,
    engine: snap.engine,
  });
}

async function runBuild(ctx: CommandContext, kind: 'editor' | 'game', actionId?: string): Promise<boolean> {
  const snap = ctx.getSnapshot();
  if (!snap?.project || !snap.engine) {
    vscode.window.showWarningMessage('UConnect: project or engine not resolved.');
    return false;
  }
  if (ctx.ubtRunner.isBuilding) {
    vscode.window.showWarningMessage('UConnect: a build is already running.');
    return false;
  }
  const config = getConfig();
  const target = pickTarget(snap.buildTargets, kind);
  if (!target) {
    vscode.window.showWarningMessage(`UConnect: no ${kind} build target discovered for this project.`);
    return false;
  }

  ctx.setIsBuilding(true, target.name);
  if (actionId) ctx.setActionBusy?.(actionId, true);
  ctx.buildDiagnostics.clear();
  try {
    const result = await ctx.ubtRunner.build(
      {
        target,
        engine: snap.engine!,
        projectUprojectPath: snap.project!.uprojectPath,
        config,
        kind,
      },
      (_channel, text) => ctx.buildDiagnostics.feed(text),
    );
    ctx.buildDiagnostics.publish();
    const outcome = result.success ? 'success' : result.cancelled ? 'cancelled' : 'failed';
    ctx.addBuildHistory({
      target: target.name,
      config: config.buildConfiguration,
      result: outcome,
      durationMs: result.durationMs,
      at: Date.now(),
    });

    // UBT builds generate .generated.h / .gen.cpp files that clangd's
    // preamble may have cached as missing — restart so it picks them up.
    if (result.success && getConfig().restartClangdAfterBuild) {
      const st = ctx.clangdManager.getState();
      const snapNow = ctx.getSnapshot();
      if (snapNow?.clangd && (st.state === 'running' || st.state === 'error')) {
        ctx.hub.event('clangd-restart', 'Restarting clangd', {
          severity: 'busy',
          detail: 'to pick up generated headers',
        });
        void ctx.clangdManager.restart({
          clangd: snapNow.clangd,
          config: getConfig(),
          compDb: snapNow.compDb,
          engine: snapNow.engine,
        }).catch((e) => log.error('post-build clangd restart failed', e));
      }
    }
    const summary = result.success
      ? `Build succeeded (${(result.durationMs / 1000).toFixed(1)}s)`
      : result.cancelled
        ? 'Build cancelled'
        : `Build failed (exit ${result.exitCode})`;
    ctx.setLastBuildResult(summary);
    if (result.success) {
      vscode.window.showInformationMessage(`UConnect: ${summary}`);
    } else if (!result.cancelled) {
      vscode.window.showErrorMessage(`UConnect: ${summary}. See "UConnect Build" output.`);
    }
    return result.success;
  } catch (e) {
    ctx.setLastBuildResult(`Build error: ${e instanceof Error ? e.message : e}`);
    vscode.window.showErrorMessage(`UConnect: build failed to start: ${e instanceof Error ? e.message : e}`);
    return false;
  } finally {
    ctx.setIsBuilding(false);
    if (actionId) ctx.setActionBusy?.(actionId, false);
  }
}

/** Path to the engine's UnrealEditor binary for the host platform. */
function editorBinary(engineRoot: string): string | null {
  const plat = getPlatform();
  const dir = plat.isWindows ? 'Win64' : plat.isMac ? 'Mac' : 'Linux';
  const bin = path.join(engineRoot, 'Engine', 'Binaries', dir, `UnrealEditor${plat.exeSuffix}`);
  return fs.existsSync(bin) ? bin : null;
}

async function launchProjectEditor(ctx: CommandContext): Promise<boolean> {
  const snap = ctx.getSnapshot();
  if (!snap?.project || !snap.engine) {
    vscode.window.showWarningMessage('UConnect: project or engine not resolved.');
    return false;
  }
  const bin = editorBinary(snap.engine.rootPath);
  if (!bin) {
    vscode.window.showWarningMessage(`UConnect: UnrealEditor binary not found under ${snap.engine.rootPath}/Engine/Binaries.`);
    return false;
  }
  const platform = getPlatform();
  if (platform.isLinux) {
    // UE on Linux needs X11 (Wayland unsupported) and this device skips the
    // heavy C++ debugger — enforce both in the workspace launch config.
    await ensureLinuxLaunchConfig(snap.project.projectDir, snap.engine.rootPath, snap.project.uprojectPath)
      .catch((e) => log.warn('launch config check failed', e));
  }
  const env = platform.isLinux
    ? { ...process.env, SDL_VIDEODRIVER: 'x11' }
    : process.env;
  const proc = spawn(bin, [snap.project.uprojectPath], { detached: true, stdio: 'ignore', env });
  proc.unref();
  log.info(`launched editor: ${bin} ${snap.project.uprojectPath}`);
  return true;
}

const BUILD_CONFIGURATIONS = ['Development', 'Debug', 'DebugGame', 'Test', 'Shipping'];

/** QuickPick with every build-related action — the toolbar "dropdown". */
async function showBuildMenu(ctx: CommandContext): Promise<void> {
  const current = getConfig().buildConfiguration;
  const picks: (vscode.QuickPickItem & { config?: string })[] = [
    { label: '$(play) Build & Launch Editor', description: `config: ${current}` },
    { label: '$(tools) Build Editor', description: `config: ${current}` },
    { label: '$(package) Build Game', description: `config: ${current}` },
    { label: '$(database) Build Engine Index' },
    { label: '$(sync) Regenerate Generated Headers (UHT)' },
    { label: '$(folder-opened) Launch Editor (no build)' },
    { label: '', kind: vscode.QuickPickItemKind.Separator },
    { label: '$(settings-gear) Build configuration', description: current },
    ...BUILD_CONFIGURATIONS.map((c) => ({
      label: `${c === current ? '$(check) ' : '    '}${c}`,
      description: c === current ? 'current' : 'click to switch',
      config: c,
    })),
  ];
  const sel = await vscode.window.showQuickPick(picks, { placeHolder: 'UConnect build options' });
  if (!sel) return;
  const cfg = sel.config;
  if (cfg) {
    await vscode.workspace.getConfiguration('uconnect')
      .update('buildConfiguration', cfg, vscode.ConfigurationTarget.Global);
    vscode.window.showInformationMessage(`UConnect: build configuration set to ${cfg}.`);
    return;
  }
  switch (picks.indexOf(sel)) {
    case 0: await vscode.commands.executeCommand('uconnect.buildAndLaunchEditor'); break;
    case 1: await vscode.commands.executeCommand('uconnect.buildEditor'); break;
    case 2: await vscode.commands.executeCommand('uconnect.buildGame'); break;
    case 3: await vscode.commands.executeCommand('uconnect.buildEngineIndex'); break;
    case 4: await vscode.commands.executeCommand('uconnect.regenerateGeneratedHeaders'); break;
    case 5: void launchProjectEditor(ctx); break;
  }
}
