import * as vscode from 'vscode';
import { ViewState } from './state';
import { listSourceDir, sourceRoot, SourceEntry } from './sourceTree';
import { createLogger } from '../core/logger';

const log = createLogger('panel');

type PanelData =
  | { type: 'status' }
  | { type: 'source-dir'; dirPath: string }
  | { type: 'source-file'; filePath: string }
  | { type: 'source-empty' }
  | { type: 'tools' }
  | { type: 'tool'; command: string };

class PanelItem extends vscode.TreeItem {
  constructor(
    label: string,
    collapsible: vscode.TreeItemCollapsibleState,
    readonly data: PanelData,
    opts: { description?: string; tooltip?: string; icon?: vscode.ThemeIcon | { light: vscode.Uri; dark: vscode.Uri }; command?: vscode.Command } = {},
  ) {
    super(label, collapsible);
    this.data = data;
    if (opts.description !== undefined) this.description = opts.description;
    if (opts.tooltip !== undefined) this.tooltip = opts.tooltip;
    if (opts.icon) this.iconPath = opts.icon;
    if (opts.command) this.command = opts.command;
  }
}

function statusIcon(state: 'ok' | 'warn' | 'err' | 'busy'): vscode.ThemeIcon {
  switch (state) {
    case 'ok': return new vscode.ThemeIcon('pass', new vscode.ThemeColor('testing.iconPassed'));
    case 'warn': return new vscode.ThemeIcon('warning', new vscode.ThemeColor('editorWarning.foreground'));
    case 'err': return new vscode.ThemeIcon('error', new vscode.ThemeColor('errorForeground'));
    case 'busy': return new vscode.ThemeIcon('sync', new vscode.ThemeColor('progressBar.background'));
  }
}

function fmtTime(ts: number | null | undefined): string {
  if (!ts) return '';
  const d = new Date(ts);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

/**
 * Native (non-webview) panel — the low-resource fallback view selected by
 * uconnect.panelStyle='tree'. Renders the same Status / Source / Tools
 * information as the webview dashboard using native TreeItems, which cost
 * no webview memory.
 */
export class UConnectPanelProvider implements vscode.TreeDataProvider<PanelItem> {
  private readonly emitter = new vscode.EventEmitter<PanelItem | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private readonly getState: () => ViewState) {}

  refresh(): void {
    this.emitter.fire();
  }

  getTreeItem(el: PanelItem): vscode.TreeItem {
    return el;
  }

  getChildren(el?: PanelItem): PanelItem[] {
    if (!el) return this.rootItems();
    switch (el.data.type) {
      case 'source-dir':
        return this.sourceChildren(el.data.dirPath);
      case 'tools':
        return this.toolItems();
      default:
        return [];
    }
  }

  // ── Root: status rows + Source + Tools sections ─────────────────

  private rootItems(): PanelItem[] {
    const items: PanelItem[] = [];
    const s = this.getState();
    const snap = s.snapshot;

    // Status rows (flat — the panel IS the status list)
    if (snap?.project) {
      items.push(new PanelItem(
        'Project', vscode.TreeItemCollapsibleState.None, { type: 'status' },
        {
          description: `${snap.project.name} · UE ${snap.engine?.version ?? '?'}`,
          tooltip: `project: ${snap.project.projectDir}\nengine: ${snap.engine?.rootPath ?? 'none'}`,
          icon: statusIcon('ok'),
        },
      ));
    } else {
      items.push(new PanelItem(
        'Project', vscode.TreeItemCollapsibleState.None, { type: 'status' },
        { description: 'no project detected', tooltip: 'Open a folder containing a .uproject file.', icon: statusIcon('warn') },
      ));
    }

    const cd = snap?.clangd;
    if (cd) {
      const isUc = cd.kind === 'uclangd';
      const st = s.clangdState === 'running' ? 'ok' : s.clangdState === 'error' ? 'err' : 'busy';
      const feats = s.uclangdInfo?.features?.length ?? 0;
      items.push(new PanelItem(
        'UClangd', vscode.TreeItemCollapsibleState.None, { type: 'status' },
        {
          description: `${s.clangdState} · ${cd.version}${isUc ? ` · ${feats} UE features` : ' (not UClangd)'}`,
          tooltip: `path: ${cd.path}\nversion: ${cd.version}\nkind: ${isUc ? 'uclangd' : 'clangd (stock)'}\nstate: ${s.clangdState}${s.clangdError ? ` — ${s.clangdError}` : ''}\nfeatures: ${s.uclangdInfo?.features?.join(', ') || 'none'}`,
          icon: statusIcon(st as 'ok' | 'warn' | 'err' | 'busy'),
        },
      ));
    } else {
      items.push(new PanelItem(
        'UClangd', vscode.TreeItemCollapsibleState.None, { type: 'status' },
        { description: 'not found', tooltip: 'Run UConnect: Open Setup to build or locate UClangd.', icon: statusIcon('err') },
      ));
    }

    const cdb = snap?.compDb;
    items.push(new PanelItem(
      'Compile DB', vscode.TreeItemCollapsibleState.None, { type: 'status' },
      {
        description: cdb ? `${cdb.entryCount} TUs` : 'missing',
        tooltip: cdb ? `source: ${cdb.source}\npath: ${cdb.path}\ndirectory: ${cdb.directory}` : 'No compilation database — generate via UBT.',
        icon: statusIcon(cdb ? 'ok' : 'warn'),
      },
    ));

    const idx = s.index;
    items.push(new PanelItem(
      'Game Index', vscode.TreeItemCollapsibleState.None, { type: 'status' },
      {
        description: idx ? (idx.indexing ? `indexing… ${idx.fileCount}` : `${idx.fileCount} shards`) : '—',
        tooltip: idx ? `files: ${idx.fileCount}\nindexing: ${idx.indexing}\nlast growth: ${fmtTime(idx.lastGrowthAt)}` : 'No index data.',
        icon: statusIcon(idx?.indexing ? 'busy' : idx && idx.fileCount > 0 ? 'ok' : 'warn'),
      },
    ));

    const ei = snap?.engineIndex;
    const eiSize = ei && ei.sizeBytes > 0 ? ` (${Math.round(ei.sizeBytes / 1048576)} MB)` : '';
    items.push(new PanelItem(
      'Engine Index', vscode.TreeItemCollapsibleState.None, { type: 'status' },
      {
        description: ei ? `${ei.state}${eiSize}` : 'not built',
        tooltip: ei ? `state: ${ei.state}${eiSize}\npath: ${ei.idxPath}\nbuilt: ${fmtTime(ei.builtAt)}\nheaders: ${ei.headerCount ?? '?'}` : 'Build via Tools → Build Engine Index.',
        icon: statusIcon(ei?.state === 'ready' ? 'ok' : 'warn'),
      },
    ));

    const eib = s.engineIndexBuilding;
    if (eib) {
      const pct = eib.total > 0 ? ` ${Math.round((100 * eib.done) / eib.total)}%` : '';
      items.push(new PanelItem(
        'Engine Index Build', vscode.TreeItemCollapsibleState.None, { type: 'status' },
        {
          description: `${eib.paused ? 'paused · ' : ''}${eib.done}${eib.total ? `/${eib.total}` : ''}${pct}`,
          tooltip: 'Detached clangd-indexer build — survives VS Code restarts.',
          icon: statusIcon(eib.paused ? 'warn' : 'busy'),
        },
      ));
    }

    const gh = s.generatedHeaders;
    items.push(new PanelItem(
      'Generated Headers', vscode.TreeItemCollapsibleState.None, { type: 'status' },
      {
        description: gh ? (gh.uhtRunning ? `UHT running… ${Math.ceil(gh.uhtElapsedMs / 1000)}s` : `${gh.staleCount} stale · ${gh.trackedCount} tracked`) : '—',
        tooltip: gh
          ? `stale/missing: ${gh.staleCount}\ntracked: ${gh.trackedCount}\nuht running: ${gh.uhtRunning}\nlast run: ${gh.lastRunAt ? fmtTime(gh.lastRunAt) + (gh.lastRunOk === false ? ' (FAILED)' : gh.lastRunOk ? ' (ok)' : '') : 'never'}`
          : 'UHT status unavailable.',
        icon: statusIcon(!gh ? 'warn' : gh.staleCount > 0 ? 'warn' : 'ok'),
      },
    ));

    items.push(new PanelItem(
      'Build', vscode.TreeItemCollapsibleState.None, { type: 'status' },
      {
        description: s.isBuilding ? 'building…' : s.lastBuildResult || 'idle',
        tooltip: `UnrealBuildTool\nlast: ${s.lastBuildResult || 'no builds yet'}`,
        icon: statusIcon(s.isBuilding ? 'busy' : 'ok'),
      },
    ));

    // Issues as status rows too (error/warn severity drives the icon)
    for (const is of (snap?.issues ?? []).slice(0, 6)) {
      items.push(new PanelItem(
        is.severity === 'error' ? '$(error) Issue' : '$(warning) Issue',
        vscode.TreeItemCollapsibleState.None, { type: 'status' },
        {
          description: is.message.length > 80 ? is.message.slice(0, 77) + '…' : is.message,
          tooltip: `${is.message}${is.actionCommand ? `\nFix: ${is.actionCommand}` : ''}`,
          command: is.actionCommand ? { command: is.actionCommand, title: 'Fix' } : undefined,
        },
      ));
    }

    // Source section
    const root = sourceRoot(snap?.project?.projectDir ?? null);
    items.push(new PanelItem(
      'Source', vscode.TreeItemCollapsibleState.Collapsed,
      root ? { type: 'source-dir', dirPath: root } : { type: 'source-empty' },
      {
        description: root ?? 'no project',
        tooltip: root ?? 'No project Source directory.',
        icon: new vscode.ThemeIcon('folder'),
      },
    ));

    // Tools section
    items.push(new PanelItem(
      'Tools', vscode.TreeItemCollapsibleState.Collapsed, { type: 'tools' },
      { icon: new vscode.ThemeIcon('tools') },
    ));

    return items;
  }

  // ── Source children (lazy per directory) ────────────────────────

  private sourceChildren(dirPath: string): PanelItem[] {
    const projectDir = this.getState().snapshot?.project?.projectDir ?? null;
    const listing = listSourceDir(dirPath, projectDir);
    if (!('entries' in listing)) {
      return [new PanelItem(`$(warning) ${listing.error}`, vscode.TreeItemCollapsibleState.None, { type: 'source-empty' })];
    }
    const entries = listing.entries;
    if (!entries.length) {
      return [new PanelItem('(empty)', vscode.TreeItemCollapsibleState.None, { type: 'source-empty' })];
    }
    return entries.map((e) => {
      if (e.kind === 'dir') {
        return new PanelItem(
          `$(folder) ${e.name}`, vscode.TreeItemCollapsibleState.Collapsed,
          { type: 'source-dir', dirPath: e.path },
          { tooltip: e.path },
        );
      }
      return new PanelItem(
        `$(file) ${e.name}`, vscode.TreeItemCollapsibleState.None,
        { type: 'source-file', filePath: e.path },
        {
          tooltip: e.path,
          command: e.path ? { command: 'vscode.open', title: 'Open', arguments: [vscode.Uri.file(e.path)] } : undefined,
        },
      );
    });
  }

  // ── Tools children ──────────────────────────────────────────────

  private toolItems(): PanelItem[] {
    const s = this.getState();
    const eib = s.engineIndexBuilding;
    const items: PanelItem[] = [
      tool('$(play) Build & Launch Editor', 'uconnect.buildAndLaunchEditor', 'default'),
      tool('$(tools) Build Editor', 'uconnect.buildEditor'),
      tool('$(package) Build Game', 'uconnect.buildGame'),
      tool('$(run) Launch Editor', 'uconnect.launchEditor'),
      tool('$(sync) Regenerate Generated Headers (UHT)', 'uconnect.regenerateGeneratedHeaders'),
    ];
    if (eib) {
      items.push(tool(`$(debug-${eib.paused ? 'continue' : 'pause'}) ${eib.paused ? 'Resume' : 'Pause'} Engine Index`, eib.paused ? 'uconnect.resumeEngineIndex' : 'uconnect.pauseEngineIndex'));
      items.push(tool('$(debug-stop) Stop Engine Index', 'uconnect.stopEngineIndex'));
    } else {
      items.push(tool('$(database) Build Engine Index', 'uconnect.buildEngineIndex'));
    }
    items.push(
      tool('$(refresh) Rebuild Game Index', 'uconnect.rebuildGameIndex'),
      tool('$(refresh) Refresh Environment', 'uconnect.refreshEnvironment'),
      tool('$(gear) Open Setup', 'uconnect.openSetup'),
      tool('$(output) Open Logs', 'uconnect.openLogs'),
      tool('$(settings-gear) Open Settings', 'uconnect.openExtensionSettings'),
    );
    return items;
  }
}

function tool(label: string, command: string, description?: string): PanelItem {
  return new PanelItem(label, vscode.TreeItemCollapsibleState.None, { type: 'tool', command }, {
    description,
    command: { command, title: label.replace(/\$\([^)]*\)\s*/, '') },
  });
}
