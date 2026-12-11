import * as vscode from 'vscode';
import { EnvSnapshot, EngineInfo } from '../core/types';
import { getConfig, UConnectConfig } from '../core/config';
import { getWorkspaceContext, setSelectedEnginePath } from '../core/environment';
import { defaultEngineSearchRoots, discoverEngines } from '../unreal/engine';
import { generateCompilationDatabase } from '../compdb/generate';
import { ClangdManager } from '../clangd/manager';
import { installManagedClangd } from '../clangd/install';
import * as path from 'path';
import { UbtRunner, pickTarget } from '../build/ubt';
import { BuildDiagnostics } from '../build/diagnostics';
import { Logger } from '../core/logger';

const log = new Logger('commands');

export interface CommandContext {
  getSnapshot: () => EnvSnapshot | null;
  refresh: () => Promise<void>;
  clangdManager: ClangdManager;
  ubtRunner: UbtRunner;
  genOutput: vscode.OutputChannel;
  buildOutput: vscode.OutputChannel;
  setLastBuildResult: (s: string | null) => void;
  setIsBuilding: (b: boolean) => void;
  buildDiagnostics: BuildDiagnostics;
  addBuildHistory: (entry: BuildHistoryEntry) => void;
  extensionContext: vscode.ExtensionContext;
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
    const roots = [...defaultEngineSearchRoots(platform), ...config.engineSearchPaths];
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
        async (_progress, token) => generateCompilationDatabase(engine, project, ctx.genOutput, token),
      );
      if (result.success) {
        vscode.window.showInformationMessage('UConnect: project files generated. Refreshing environment…');
        await ctx.refresh();
      } else {
        vscode.window.showErrorMessage(`UConnect: GenerateProjectFiles failed (exit ${result.exitCode}). See "UConnect GenerateProjectFiles" output.`);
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

  disposables.push(vscode.commands.registerCommand('uconnect.installManagedClangd', async () => {
    const ok = await vscode.window.showWarningMessage(
      'Download the latest clangd release binary (~120 MB) from GitHub into UConnect global storage?',
      { modal: true },
      'Download'
    );
    if (ok !== 'Download') return;
    const target = path.join(ctx.extensionContext.globalStorageUri.fsPath, 'clangd');
    try {
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'UConnect: downloading clangd…', cancellable: false },
        (progress) => installManagedClangd(target, undefined, (p) => {
          if (p.total) {
            const pct = Math.round((p.received / p.total) * 100);
            progress.report({ message: `${pct}% (${(p.received / 1024 / 1024).toFixed(0)} / ${(p.total / 1024 / 1024).toFixed(0)} MB)` });
          } else {
            progress.report({ message: `${(p.received / 1024 / 1024).toFixed(0)} MB downloaded` });
          }
        }),
      );
      const enable = await vscode.window.showInformationMessage(
        `Installed managed clangd (${result.version}). Enable it in UConnect settings?`,
        'Enable', 'Later'
      );
      if (enable === 'Enable') {
        await vscode.workspace.getConfiguration('uconnect').update('clangdManaged', true, vscode.ConfigurationTarget.Global);
      }
      await ctx.refresh();
    } catch (e) {
      vscode.window.showErrorMessage(`UConnect: clangd install failed: ${e instanceof Error ? e.message : e}`);
    }
  }));

  disposables.push(vscode.commands.registerCommand('uconnect.buildEditor', () => runBuild(ctx, 'editor')));
  disposables.push(vscode.commands.registerCommand('uconnect.buildGame', () => runBuild(ctx, 'game')));

  disposables.push(vscode.commands.registerCommand('uconnect.openLogs', (channelName?: string) => {
    if (channelName) {
      const ch = vscode.window.createOutputChannel(channelName);
      ch.show();
      // Note: createOutputChannel with an existing name returns the same channel.
    } else {
      // show quick pick of known channels
      const names = ['UConnect', 'UConnect clangd', 'UConnect Build', 'UConnect GenerateProjectFiles'];
      vscode.window.showQuickPick(names, { placeHolder: 'Select log channel' }).then((n) => {
        if (n) vscode.window.createOutputChannel(n).show();
      });
    }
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
    const snap = ctx.getSnapshot();
    interface QuickPickCommandItem extends vscode.QuickPickItem { command: string }
    const picks: QuickPickCommandItem[] = [
      { label: '$(refresh) Refresh Environment', command: 'uconnect.refreshEnvironment' },
      { label: '$(folder-opened) Select Unreal Engine', command: 'uconnect.selectEngine' },
      { label: '$(database) Generate Compilation Database', command: 'uconnect.generateCompilationDatabase' },
      { label: '$(debug-restart) Restart clangd', command: 'uconnect.restartClangd' },
      { label: '$(tools) Build Editor', command: 'uconnect.buildEditor' },
      { label: '$(tools) Build Game', command: 'uconnect.buildGame' },
      { label: '$(output) Open Logs', command: 'uconnect.openLogs' },
      { label: '$(list-unordered) Show Diagnostics', command: 'uconnect.showDiagnostics' },
    ];
    const picked = await vscode.window.showQuickPick(picks, { placeHolder: 'UConnect' });
    if (picked) {
      vscode.commands.executeCommand(picked.command);
    }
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

async function runBuild(ctx: CommandContext, kind: 'editor' | 'game'): Promise<void> {
  const snap = ctx.getSnapshot();
  if (!snap?.project || !snap.engine) {
    vscode.window.showWarningMessage('UConnect: project or engine not resolved.');
    return;
  }
  if (ctx.ubtRunner.isBuilding) {
    vscode.window.showWarningMessage('UConnect: a build is already running.');
    return;
  }
  const config = getConfig();
  const target = pickTarget(snap.buildTargets, kind);
  if (!target) {
    vscode.window.showWarningMessage(`UConnect: no ${kind} build target discovered for this project.`);
    return;
  }

  const confirm = await vscode.window.showWarningMessage(
    `Build ${target.name} (${config.buildConfiguration})?`,
    { modal: false },
    'Build'
  );
  if (confirm !== 'Build') return;

  ctx.setIsBuilding(true);
  ctx.buildDiagnostics.clear();
  try {
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `UConnect: building ${target.name}…`,
        cancellable: true,
      },
      async (_p, token) => {
        return ctx.ubtRunner.build(
          {
            target,
            engine: snap.engine!,
            projectUprojectPath: snap.project!.uprojectPath,
            config,
            kind,
          },
          (_channel, text) => ctx.buildDiagnostics.feed(text),
          token,
        );
      },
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
        vscode.window.setStatusBarMessage('UConnect: restarting clangd to pick up generated headers…', 4000);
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
  } catch (e) {
    ctx.setLastBuildResult(`Build error: ${e instanceof Error ? e.message : e}`);
    vscode.window.showErrorMessage(`UConnect: build failed to start: ${e instanceof Error ? e.message : e}`);
  } finally {
    ctx.setIsBuilding(false);
  }
}
